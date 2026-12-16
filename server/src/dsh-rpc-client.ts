import crypto from 'node:crypto';

export interface RpcError {
  code: string;
  message: string;
  details?: unknown;
  status?: number;
  retryAfterSeconds?: number;
}

export type RpcResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: RpcError };

export interface DshRpcClientOptions {
  baseUrl: string;
  cookie?: string;
  authorization?: string;
  peerHostId?: string;
  extraHeaders?: Record<string, string>;
  timeoutMs?: number;
}

const UNBOUNDED_READ_PATHS = new Set([
  '/api/pluginManager/installBundle',
  '/api/pluginManager/waitForInstall',
  '/api/commands/execute',
]);

export function classifyRpcError(err: RpcError): RpcError {
  if (
    err.code === 'gateway/invocation-unavailable' ||
    err.code === 'gateway/definition-unavailable' ||
    err.status === 404
  ) {
    return { ...err, code: 'capability-unavailable' };
  }
  if (err.status === 401) {
    return { ...err, code: 'unauthenticated' };
  }
  if (err.status === 403) {
    return { ...err, code: 'forbidden' };
  }
  return err;
}

/**
 * Parse a `multipart/form-data` RPC response returned by DSH (e.g. `workspaceFiles/readBytes`
 * and `officeKit/render`). Extracts the JSON envelope part and raw binary attachment parts.
 */
export function parseMultipartRpcResponse(
  contentType: string,
  body: Buffer,
): { envelope: unknown; attachments: Map<string, Buffer> } {
  const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  if (!boundaryMatch) {
    throw new Error('Multipart response missing boundary');
  }
  const boundary = boundaryMatch[1] || boundaryMatch[2];
  const delimiter = Buffer.from(`--${boundary}`);
  const headerSep = Buffer.from('\r\n\r\n');
  const attachments = new Map<string, Buffer>();
  let envelope: unknown = null;

  let pos = body.indexOf(delimiter);
  while (pos >= 0) {
    pos += delimiter.length;
    if (body[pos] === 45 && body[pos + 1] === 45) break; // `--` closing boundary
    if (body[pos] === 13 && body[pos + 1] === 10) pos += 2; // skip CRLF

    const nextBoundary = body.indexOf(delimiter, pos);
    if (nextBoundary < 0) break;

    const part = body.subarray(pos, nextBoundary);
    const sepIdx = part.indexOf(headerSep);
    if (sepIdx >= 0) {
      const rawHeaders = part.subarray(0, sepIdx).toString('utf8');
      let content = part.subarray(sepIdx + 4);
      if (content.length >= 2 && content[content.length - 2] === 13 && content[content.length - 1] === 10) {
        content = content.subarray(0, content.length - 2);
      }
      const nameMatch = rawHeaders.match(/name="([^"]+)"/i);
      const name = nameMatch?.[1] || '';
      const isJson = /content-type:\s*application\/json/i.test(rawHeaders);
      if (name === 'envelope' || name === 'response' || (envelope === null && isJson)) {
        envelope = JSON.parse(content.toString('utf8'));
      } else if (name) {
        attachments.set(name, Buffer.from(content));
      }
    }
    pos = nextBoundary;
  }

  return { envelope, attachments };
}

export class DshRpcClient {
  private readonly baseUrl: string;
  private cookie?: string;
  private authorization?: string;
  private readonly peerHostId?: string;
  private readonly extraHeaders?: Record<string, string>;
  private readonly timeoutMs: number;

  constructor(options: DshRpcClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.cookie = options.cookie;
    this.authorization = options.authorization;
    this.peerHostId = options.peerHostId;
    this.extraHeaders = options.extraHeaders;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  getCookie(): string | undefined {
    return this.cookie;
  }

  getAuthorization(): string | undefined {
    return this.authorization;
  }

  updateCredentials(creds: { cookie?: string; authorization?: string }): void {
    if (creds.cookie !== undefined) this.cookie = creds.cookie;
    if (creds.authorization !== undefined) this.authorization = creds.authorization;
  }

  forPeer(peerHostId: string): DshRpcClient {
    return new DshRpcClient({
      baseUrl: this.baseUrl,
      cookie: this.cookie,
      authorization: this.authorization,
      peerHostId,
      extraHeaders: this.extraHeaders,
      timeoutMs: this.timeoutMs,
    });
  }

  private buildAuthHeaders(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {
      ...(this.extraHeaders ?? {}),
      ...(extra ?? {}),
    };
    if (this.cookie) headers.Cookie = this.cookie;
    if (this.authorization) headers.Authorization = this.authorization;
    if (this.peerHostId) headers['X-DSH-Target-Host'] = this.peerHostId;
    return headers;
  }

  async callUnaryWithAttachments<T>(
    endpoint: string,
    payload: Record<string, unknown>,
    decode?: (value: unknown, attachments: Map<string, Buffer>) => T,
  ): Promise<RpcResult<T>> {
    const apiPath = `/api/${endpoint.replace(/^\/+/, '')}`;
    const url = `${this.baseUrl}${apiPath}`;
    const rpcId = `dshm-${crypto.randomUUID()}`;
    const body = JSON.stringify({
      type: 'client-request',
      rpcId,
      method: endpoint,
      payload,
    });

    const unbounded = UNBOUNDED_READ_PATHS.has(apiPath);
    const controller = new AbortController();
    const timer = unbounded ? null : setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const res = await fetch(url, {
        method: 'POST',
        redirect: 'manual',
        headers: this.buildAuthHeaders({
          'Content-Type': 'application/json; charset=utf-8',
        }),
        body,
        signal: controller.signal,
      });

      const contentType = res.headers.get('content-type') || '';
      const retryAfterHeader = res.headers.get('retry-after');
      const retryAfterSeconds = retryAfterHeader ? Number.parseInt(retryAfterHeader, 10) : undefined;

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        return {
          ok: false,
          error: classifyRpcError({
            code: 'internal',
            message: errText.trim() || `HTTP ${res.status}`,
            status: res.status,
            retryAfterSeconds: Number.isFinite(retryAfterSeconds) ? retryAfterSeconds : undefined,
          }),
        };
      }

      let envelope: Record<string, unknown> | null = null;
      let attachments = new Map<string, Buffer>();

      if (/multipart\/form-data/i.test(contentType)) {
        const rawBuf = Buffer.from(await res.arrayBuffer());
        const parsed = parseMultipartRpcResponse(contentType, rawBuf);
        envelope = (parsed.envelope as Record<string, unknown>) ?? null;
        attachments = parsed.attachments;
      } else {
        const text = await res.text();
        envelope = JSON.parse(text) as Record<string, unknown>;
      }

      if (!envelope || typeof envelope !== 'object') {
        return {
          ok: false,
          error: { code: 'not-a-harness', message: 'Response is not a valid DSH RPC envelope' },
        };
      }

      const result = (envelope.result ?? envelope) as Record<string, unknown>;
      if (result.ok === true) {
        const rawValue = result.value ?? {};
        const value = decode ? decode(rawValue, attachments) : (rawValue as T);
        return { ok: true, value };
      }

      const errObj = (result.error ?? {}) as Record<string, unknown>;
      return {
        ok: false,
        error: classifyRpcError({
          code: typeof errObj.code === 'string' ? errObj.code : 'internal',
          message: typeof errObj.message === 'string' ? errObj.message : 'DSH RPC error',
          details: errObj.details,
        }),
      };
    } catch (err) {
      return {
        ok: false,
        error: {
          code: 'transport',
          message: err instanceof Error ? err.message : String(err),
        },
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async callUnary<T>(endpoint: string, payload: Record<string, unknown>): Promise<RpcResult<T>> {
    return this.callUnaryWithAttachments<T>(endpoint, payload);
  }

  async call<T>(endpoint: string, args: Record<string, unknown> = {}): Promise<RpcResult<T>> {
    return this.callUnary<T>(endpoint, { args });
  }

  async callEmpty<T>(endpoint: string): Promise<RpcResult<T>> {
    return this.call<T>(endpoint, {});
  }

  async callRequest<T>(endpoint: string, request: unknown): Promise<RpcResult<T>> {
    return this.call<T>(endpoint, { request });
  }

  /**
   * Stream raw binary file upload to DSH `/api/session/uploadFileBinary`.
   * Falls back cleanly to `fileUploads/upload` (base64 RPC) if 404/capability-unavailable.
   */
  async uploadFileBinary(
    sessionId: string,
    name: string | undefined,
    data: Buffer,
  ): Promise<RpcResult<{ receiptId: string; name?: string; size?: number; mimeType?: string }>> {
    const qs = new URLSearchParams({ sessionId });
    if (name) qs.set('name', name);
    const url = `${this.baseUrl}/api/session/uploadFileBinary?${qs.toString()}`;
    try {
      const res = await fetch(url, {
        method: 'POST',
        redirect: 'manual',
        headers: this.buildAuthHeaders({
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(data.length),
        }),
        body: new Uint8Array(data),
      });
      if (res.status === 404) {
        return this.call('fileUploads/upload', {
          agentId: sessionId,
          request: {
            name: name || 'attachment',
            dataBase64: data.toString('base64'),
          },
        });
      }
      const text = await res.text();
      if (!res.ok) {
        return {
          ok: false,
          error: classifyRpcError({
            code: 'internal',
            message: text || `HTTP ${res.status}`,
            status: res.status,
          }),
        };
      }
      const parsed = JSON.parse(text) as Record<string, unknown>;
      if (parsed.ok === true && parsed.value && typeof parsed.value === 'object') {
        return {
          ok: true,
          value: parsed.value as { receiptId: string; name?: string; size?: number; mimeType?: string },
        };
      }
      const errObj = (parsed.error ?? {}) as Record<string, unknown>;
      return {
        ok: false,
        error: classifyRpcError({
          code: typeof errObj.code === 'string' ? errObj.code : 'internal',
          message: typeof errObj.message === 'string' ? errObj.message : 'Upload failed',
        }),
      };
    } catch (err) {
      return {
        ok: false,
        error: { code: 'transport', message: err instanceof Error ? err.message : String(err) },
      };
    }
  }

  async downloadBinary(pathWithQuery: string): Promise<
    | { ok: true; status: number; contentType: string; contentDisposition?: string; body: Buffer }
    | { ok: false; error: RpcError }
  > {
    const normalized = pathWithQuery.startsWith('/') ? pathWithQuery : `/${pathWithQuery}`;
    const url = `${this.baseUrl}${normalized}`;
    try {
      const res = await fetch(url, {
        method: 'GET',
        redirect: 'manual',
        headers: this.buildAuthHeaders(),
      });
      if (!res.ok) {
        const msg = await res.text().catch(() => `HTTP ${res.status}`);
        return {
          ok: false,
          error: classifyRpcError({ code: 'internal', message: msg, status: res.status }),
        };
      }
      const body = Buffer.from(await res.arrayBuffer());
      return {
        ok: true,
        status: res.status,
        contentType: res.headers.get('content-type') || 'application/octet-stream',
        contentDisposition: res.headers.get('content-disposition') || undefined,
        body,
      };
    } catch (err) {
      return {
        ok: false,
        error: { code: 'transport', message: err instanceof Error ? err.message : String(err) },
      };
    }
  }
}
