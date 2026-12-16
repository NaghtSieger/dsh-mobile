import crypto from 'node:crypto';
import https from 'node:https';
import tls from 'node:tls';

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
  /** `base64(sha256(DER SubjectPublicKeyInfo))` of the relay certificate to pin on HTTPS. */
  spkiPin?: string;
}

/** Value of `session/uploadFileBinary` and `fileUploads/upload` (harness 0.1.3+). */
export interface UploadFileResult {
  receiptId: string;
  name?: string;
  size?: number;
  mimeType?: string;
  attachmentId?: string;
  file?: { attachmentId: string; name: string; bytes: number };
}

const UNBOUNDED_READ_PATHS = new Set([
  '/api/pluginManager/installBundle',
  '/api/pluginManager/waitForInstall',
]);

/** Generous bounded timeout for slash-command execution (commands can run long, but never forever). */
const COMMANDS_EXECUTE_TIMEOUT_MS = 120_000;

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

/** Extract the structured error from a JSON RPC failure envelope (or JSON error body). */
function parseJsonErrorBody(text: string): { code: string; message: string; details?: unknown } | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const root =
      parsed.result && typeof parsed.result === 'object'
        ? (parsed.result as Record<string, unknown>)
        : parsed;
    const errRaw = root.error ?? parsed.error;
    if (errRaw && typeof errRaw === 'object') {
      const e = errRaw as Record<string, unknown>;
      return {
        code: typeof e.code === 'string' && e.code ? e.code : 'internal',
        message: typeof e.message === 'string' && e.message ? e.message : trimmed,
        details: e.details,
      };
    }
  } catch {
    // not JSON
  }
  return null;
}

export function normalizeUploadFileValue(value: unknown): UploadFileResult | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  const receiptId = typeof v.receiptId === 'string' ? v.receiptId : '';
  if (!receiptId) return null;
  const rawFile = v.file && typeof v.file === 'object' ? (v.file as Record<string, unknown>) : undefined;
  const attachmentId =
    typeof rawFile?.attachmentId === 'string'
      ? rawFile.attachmentId
      : typeof v.attachmentId === 'string'
        ? v.attachmentId
        : undefined;
  const name =
    typeof rawFile?.name === 'string'
      ? rawFile.name
      : typeof v.name === 'string'
        ? v.name
        : undefined;
  const bytes =
    typeof rawFile?.bytes === 'number'
      ? rawFile.bytes
      : typeof v.bytes === 'number'
        ? v.bytes
        : typeof v.size === 'number'
          ? v.size
          : undefined;
  const mimeType = typeof v.mimeType === 'string' ? v.mimeType : undefined;
  const file =
    attachmentId !== undefined
      ? {
          attachmentId,
          name: typeof rawFile?.name === 'string' ? rawFile.name : name ?? '',
          bytes: typeof rawFile?.bytes === 'number' ? rawFile.bytes : bytes ?? 0,
        }
      : undefined;
  return {
    receiptId,
    ...(name !== undefined ? { name } : {}),
    ...(bytes !== undefined ? { size: bytes } : {}),
    ...(mimeType ? { mimeType } : {}),
    ...(attachmentId !== undefined ? { attachmentId } : {}),
    ...(file ? { file } : {}),
  };
}

/**
 * Parse a `multipart/form-data` RPC response returned by DSH (e.g. `workspaceFiles/readBytes`
 * and `officeKit/render`).
 *
 * Harness 0.1.7 sends a `metadata` part (bare JSON, no Content-Type) holding the ordinary
 * response envelope with `null` where byte arrays sat, plus one `bytes-N` part per array and an
 * `envelope.attachments` list (`[{path, codec, part}]`) saying which part fills which path.
 * Returns the JSON envelope and a map of raw attachments keyed by both `path.join('.')` (the
 * readable form callers use) and the part name.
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

  interface RawPart {
    name: string;
    headers: string;
    body: Buffer;
  }
  const parts: RawPart[] = [];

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
      if (
        content.length >= 2 &&
        content[content.length - 2] === 13 &&
        content[content.length - 1] === 10
      ) {
        content = content.subarray(0, content.length - 2);
      }
      const nameMatch = rawHeaders.match(/(?:^|;)\s*name\s*=\s*(?:"([^"]*)"|([^;\s]+))/i);
      const name = nameMatch?.[1] ?? nameMatch?.[2] ?? '';
      parts.push({ name, headers: rawHeaders, body: Buffer.from(content) });
    }
    pos = nextBoundary;
  }

  const byName = new Map<string, Buffer>();
  for (const p of parts) {
    if (p.name) byName.set(p.name, p.body);
  }

  // Locate the JSON envelope part: 0.1.7 `metadata`, legacy `envelope`/`response`, or the first
  // part declaring `application/json`.
  let envelopePart: RawPart | undefined;
  if (byName.has('metadata')) {
    envelopePart = parts.find((p) => p.name === 'metadata');
  } else if (byName.has('envelope')) {
    envelopePart = parts.find((p) => p.name === 'envelope');
  } else if (byName.has('response')) {
    envelopePart = parts.find((p) => p.name === 'response');
  } else {
    envelopePart = parts.find((p) => /content-type:\s*application\/json/i.test(p.headers));
  }

  const attachments = new Map<string, Buffer>();
  for (const p of parts) {
    if (p === envelopePart) continue;
    if (p.name) attachments.set(p.name, p.body);
  }

  let envelope: unknown = null;
  if (envelopePart) {
    const parsed = JSON.parse(envelopePart.body.toString('utf8')) as unknown;
    const maybeObj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
    const declared = maybeObj && Array.isArray(maybeObj.attachments) ? maybeObj.attachments : [];
    for (const rawAttachment of declared) {
      if (!rawAttachment || typeof rawAttachment !== 'object') continue;
      const att = rawAttachment as Record<string, unknown>;
      const partName = typeof att.part === 'string' ? att.part : '';
      const partBuf = partName ? byName.get(partName) : undefined;
      if (!partBuf) continue;
      const pathSegments = Array.isArray(att.path)
        ? att.path.map((s) => String(s))
        : typeof att.path === 'string'
          ? [att.path]
          : [];
      if (pathSegments.length > 0) {
        attachments.set(pathSegments.join('.'), partBuf);
        attachments.set(pathSegments.join('/'), partBuf);
      }
      if (partName) attachments.set(partName, partBuf);
    }
    if (maybeObj && 'attachments' in maybeObj) {
      // The metadata's own list is protocol metadata, not part of the result value.
      const { attachments: _drop, ...rest } = maybeObj;
      envelope = rest;
    } else {
      envelope = parsed;
    }
  }

  return { envelope, attachments };
}

interface SimpleHttpResponse {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

interface SimpleRequestInit {
  method: string;
  headers: Record<string, string>;
  body?: Buffer | string;
  signal?: AbortSignal;
}

function normalizeSpkiPin(raw: string): string {
  return raw.trim().replace(/^sha256\//i, '').replace(/=+$/, '');
}

/** Compute `base64(sha256(DER SubjectPublicKeyInfo))` for a DER leaf certificate. */
export function computeCertificateSpkiPin(certDer: Buffer): string {
  const cert = new crypto.X509Certificate(certDer);
  const spki = cert.publicKey.export({ type: 'spki', format: 'der' });
  return crypto.createHash('sha256').update(spki).digest('base64').replace(/=+$/, '');
}

export class DshRpcClient {
  private readonly baseUrl: string;
  private cookie?: string;
  private authorization?: string;
  private readonly peerHostId?: string;
  private readonly extraHeaders?: Record<string, string>;
  private readonly timeoutMs: number;
  private readonly spkiPin?: string;

  constructor(options: DshRpcClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.cookie = options.cookie;
    this.authorization = options.authorization;
    this.peerHostId = options.peerHostId;
    this.extraHeaders = options.extraHeaders;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.spkiPin = options.spkiPin?.trim() || undefined;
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
      spkiPin: this.spkiPin,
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

  /**
   * Perform one HTTP request. Uses global `fetch` unless a certificate pin is configured on an
   * `https://` URL, in which case Node's `https` with an SPKI-checked socket performs the request.
   * A pin replaces CA validation (relays ship self-signed certificates), so the key itself is the
   * trust decision.
   */
  private async performRequest(url: string, init: SimpleRequestInit): Promise<SimpleHttpResponse> {
    if (!this.spkiPin || !/^https:\/\//i.test(url)) {
      const res = await fetch(url, {
        method: init.method,
        redirect: 'manual',
        headers: init.headers,
        ...(init.body !== undefined
          ? { body: init.body as unknown as RequestInit['body'] }
          : {}),
        signal: init.signal,
      });
      return {
        ok: res.ok,
        status: res.status,
        headers: res.headers,
        text: () => res.text(),
        arrayBuffer: () => res.arrayBuffer(),
      };
    }
    return this.pinnedHttpsRequest(url, init, this.spkiPin);
  }

  private pinnedHttpsRequest(
    url: string,
    init: SimpleRequestInit,
    expectedPin: string,
  ): Promise<SimpleHttpResponse> {
    const target = new URL(url);
    const normalizedExpected = normalizeSpkiPin(expectedPin);
    const agent = new https.Agent({ keepAlive: false, rejectUnauthorized: false });
    return new Promise<SimpleHttpResponse>((resolve, reject) => {
      let settled = false;
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      const headers: Record<string, string> = {
        ...init.headers,
        Host: target.host,
      };
      if (init.body !== undefined) {
        headers['Content-Length'] = String(
          typeof init.body === 'string' ? Buffer.byteLength(init.body) : init.body.length,
        );
      }
      const req = https.request(
        {
          protocol: target.protocol,
          hostname: target.hostname,
          port: target.port || 443,
          path: `${target.pathname}${target.search}`,
          method: init.method,
          headers,
          agent,
          servername: target.hostname,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            if (settled) return;
            settled = true;
            const bodyBuf = Buffer.concat(chunks);
            const lowerHeaders = new Map<string, string>();
            for (const [k, v] of Object.entries(res.headers)) {
              if (Array.isArray(v)) lowerHeaders.set(k.toLowerCase(), v.join(', '));
              else if (typeof v === 'string') lowerHeaders.set(k.toLowerCase(), v);
            }
            const status = res.statusCode ?? 0;
            resolve({
              ok: status >= 200 && status < 300,
              status,
              headers: { get: (name: string) => lowerHeaders.get(name.toLowerCase()) ?? null },
              text: async () => bodyBuf.toString('utf8'),
              arrayBuffer: async () =>
                bodyBuf.buffer.slice(bodyBuf.byteOffset, bodyBuf.byteOffset + bodyBuf.byteLength) as ArrayBuffer,
            });
          });
          res.on('error', fail);
        },
      );
      req.on('error', fail);
      req.on('socket', (socket) => {
        const tlsSocket = socket as tls.TLSSocket;
        const verify = () => {
          try {
            const cert = tlsSocket.getPeerCertificate?.(true);
            const raw = cert && (cert as { raw?: Buffer }).raw;
            if (!raw) throw new Error('relay presented no certificate');
            const actual = computeCertificateSpkiPin(raw);
            if (actual !== normalizedExpected) {
              throw new Error(
                `relay certificate SPKI pin mismatch (expected ${normalizedExpected}, got ${actual})`,
              );
            }
          } catch (err) {
            req.destroy(err instanceof Error ? err : new Error(String(err)));
          }
        };
        if (tlsSocket.encrypted && typeof tlsSocket.getPeerCertificate === 'function') {
          if ((tlsSocket as tls.TLSSocket & { authorized?: boolean }).authorized === false) {
            // rejectUnauthorized is false so the pin check is authoritative; hook secureConnect.
          }
          tlsSocket.once('secureConnect', verify);
        }
      });
      if (init.signal) {
        if (init.signal.aborted) {
          req.destroy(new Error('aborted'));
          return;
        }
        init.signal.addEventListener('abort', () => req.destroy(new Error('aborted')), { once: true });
      }
      if (init.body !== undefined) req.write(init.body);
      req.end();
    });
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
    const timeoutMs =
      apiPath === '/api/commands/execute' ? COMMANDS_EXECUTE_TIMEOUT_MS : this.timeoutMs;
    const controller = new AbortController();
    const timer = unbounded ? null : setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await this.performRequest(url, {
        method: 'POST',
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
        const structured = parseJsonErrorBody(errText);
        return {
          ok: false,
          error: classifyRpcError({
            code: structured?.code ?? 'internal',
            message: structured?.message ?? (errText.trim() || `HTTP ${res.status}`),
            ...(structured?.details !== undefined ? { details: structured.details } : {}),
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
        try {
          envelope = JSON.parse(text) as Record<string, unknown>;
        } catch {
          return {
            ok: false,
            error: { code: 'not-a-harness', message: 'Response is not a valid DSH RPC envelope' },
          };
        }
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
  ): Promise<RpcResult<UploadFileResult>> {
    const qs = new URLSearchParams({ sessionId });
    if (name) qs.set('name', name);
    const url = `${this.baseUrl}/api/session/uploadFileBinary?${qs.toString()}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(this.timeoutMs, 60_000));
    try {
      const res = await this.performRequest(url, {
        method: 'POST',
        headers: this.buildAuthHeaders({
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(data.length),
        }),
        body: data,
        signal: controller.signal,
      });
      if (res.status === 404) {
        const fallback = await this.call<unknown>('fileUploads/upload', {
          agentId: sessionId,
          request: {
            name: name || 'attachment',
            data: data.toString('base64'),
          },
        });
        if (!fallback.ok) return fallback;
        const normalized = normalizeUploadFileValue(fallback.value);
        if (normalized) return { ok: true, value: normalized };
        return {
          ok: false,
          error: { code: 'not-a-harness', message: 'Upload response did not include a receipt' },
        };
      }
      const text = await res.text();
      if (!res.ok) {
        const structured = parseJsonErrorBody(text);
        return {
          ok: false,
          error: classifyRpcError({
            code: structured?.code ?? 'internal',
            message: structured?.message ?? (text || `HTTP ${res.status}`),
            ...(structured?.details !== undefined ? { details: structured.details } : {}),
            status: res.status,
          }),
        };
      }
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        return {
          ok: false,
          error: { code: 'not-a-harness', message: 'Upload response was not valid JSON' },
        };
      }
      const bodyRoot =
        parsed.result && typeof parsed.result === 'object'
          ? (parsed.result as Record<string, unknown>)
          : parsed;
      if (bodyRoot.ok === true) {
        const normalized = normalizeUploadFileValue(bodyRoot.value);
        if (normalized) return { ok: true, value: normalized };
      }
      const errObj = (bodyRoot.error ?? {}) as Record<string, unknown>;
      return {
        ok: false,
        error: classifyRpcError({
          code: typeof errObj.code === 'string' ? errObj.code : 'internal',
          message: typeof errObj.message === 'string' ? errObj.message : 'Upload failed',
          details: errObj.details,
        }),
      };
    } catch (err) {
      return {
        ok: false,
        error: { code: 'transport', message: err instanceof Error ? err.message : String(err) },
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async downloadBinary(pathWithQuery: string): Promise<
    | { ok: true; status: number; contentType: string; contentDisposition?: string; body: Buffer }
    | { ok: false; error: RpcError }
  > {
    const normalized = pathWithQuery.startsWith('/') ? pathWithQuery : `/${pathWithQuery}`;
    const url = `${this.baseUrl}${normalized}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(this.timeoutMs, 10 * 60_000));
    try {
      const res = await this.performRequest(url, {
        method: 'GET',
        headers: this.buildAuthHeaders(),
        signal: controller.signal,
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
    } finally {
      clearTimeout(timer);
    }
  }
}
