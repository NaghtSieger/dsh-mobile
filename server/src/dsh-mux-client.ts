import WebSocket from 'ws';
import { classifyRpcError, type RpcError } from './dsh-rpc-client.js';

export const REMOTE_STREAM_MUX_PATH = '/api/remote.mux';
export const REMOTE_EVENT_STREAM_ENDPOINT = '$events';

export interface LogicalStreamHandlers {
  onItem?: (value: unknown) => void;
  onError?: (error: RpcError, carrier: boolean) => void;
  onEnd?: () => void;
}

export interface LogicalStreamHandle {
  readonly streamId: string;
  readonly endpoint: string;
  send(value: unknown): boolean;
  endUplink(): void;
  cancel(): void;
}

interface InternalStream {
  streamId: string;
  endpoint: string;
  handlers: LogicalStreamHandlers;
  retired: boolean;
}

export interface DshMuxClientOptions {
  baseUrl: string;
  cookie?: string;
  authorization?: string;
  extraHeaders?: Record<string, string>;
  connectTimeoutMs?: number;
  onSocketClose?: (code: number, reason: string) => void;
}

function toWsMuxUrl(baseUrl: string): string {
  const u = new URL(baseUrl);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  u.pathname = `${u.pathname.replace(/\/+$/, '')}${REMOTE_STREAM_MUX_PATH}`;
  u.search = '';
  u.hash = '';
  return u.toString();
}

/**
 * Multiplexed WebSocket logical-stream client for DSH `/api/remote.mux`.
 *
 * Guarantees single terminal signal per logical stream (`onEnd` OR `onError`, never both)
 * and clean tear-down of all streams when the underlying socket drops.
 */
export class DshMuxClient {
  private readonly options: DshMuxClientOptions;
  private ws: WebSocket | null = null;
  private openPromise: Promise<void> | null = null;
  private closed = false;
  private closedError: RpcError | null = null;
  private nextId = 1;
  private readonly streams = new Map<string, InternalStream>();

  constructor(options: DshMuxClientOptions) {
    this.options = options;
  }

  isOpen(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN && !this.closed;
  }

  start(): Promise<void> {
    if (this.openPromise) return this.openPromise;
    this.closed = false;
    this.closedError = null;

    this.openPromise = new Promise<void>((resolve, reject) => {
      const wsUrl = toWsMuxUrl(this.options.baseUrl);
      const origin = new URL(this.options.baseUrl).origin;
      const headers: Record<string, string> = {
        Origin: origin,
        ...(this.options.extraHeaders ?? {}),
      };
      if (this.options.cookie) headers.Cookie = this.options.cookie;
      if (this.options.authorization) headers.Authorization = this.options.authorization;

      let settled = false;
      const ws = new WebSocket(wsUrl, {
        headers,
        handshakeTimeout: this.options.connectTimeoutMs ?? 12_000,
      });
      this.ws = ws;

      ws.on('open', () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      });

      ws.on('message', (data) => {
        this.handleSocketMessage(typeof data === 'string' ? data : data.toString('utf8'));
      });

      ws.on('error', (err) => {
        const rpcErr: RpcError = {
          code: 'carrier',
          message: err instanceof Error ? err.message : String(err),
        };
        if (!settled) {
          settled = true;
          reject(err);
        }
        this.failAllStreams(rpcErr, true);
      });

      ws.on('close', (code, reasonBuf) => {
        const reason = reasonBuf?.toString('utf8') || '';
        const rpcErr: RpcError = {
          code: 'carrier',
          message: `mux socket closed (code=${code}${reason ? `, reason=${reason}` : ''})`,
        };
        if (!settled) {
          settled = true;
          reject(new Error(rpcErr.message));
        }
        this.failAllStreams(rpcErr, true);
        this.options.onSocketClose?.(code, reason);
      });
    });

    return this.openPromise;
  }

  openStream(
    endpoint: string,
    args: Record<string, unknown> = {},
    handlers: LogicalStreamHandlers = {},
    rawPayloadOverride?: Record<string, unknown>,
  ): LogicalStreamHandle {
    const streamId = `s-${this.nextId++}`;
    const entry: InternalStream = {
      streamId,
      endpoint,
      handlers,
      retired: false,
    };

    if (this.closed || this.closedError) {
      entry.retired = true;
      const err = this.closedError ?? { code: 'carrier', message: 'mux closed' };
      queueMicrotask(() => handlers.onError?.(err, true));
      return this.makeHandle(entry);
    }

    this.streams.set(streamId, entry);
    const payload = rawPayloadOverride ?? { args };
    const sent = this.sendRaw({
      type: 'open',
      streamId,
      endpoint,
      payload,
    });
    if (!sent) {
      this.retireStream(streamId, {
        kind: 'error',
        error: { code: 'carrier', message: 'mux socket not open' },
        carrier: true,
      });
    }
    return this.makeHandle(entry);
  }

  openEventsStream(handlers: LogicalStreamHandlers): LogicalStreamHandle {
    return this.openStream(REMOTE_EVENT_STREAM_ENDPOINT, {}, handlers, {});
  }

  sendStreamItem(streamId: string, value: unknown): boolean {
    const entry = this.streams.get(streamId);
    if (!entry || entry.retired || this.closed) return false;
    return this.sendRaw({ type: 'item', streamId, value });
  }

  endStreamUplink(streamId: string): void {
    const entry = this.streams.get(streamId);
    if (!entry || entry.retired || this.closed) return;
    this.sendRaw({ type: 'end', streamId });
  }

  cancelStream(streamId: string): void {
    const entry = this.streams.get(streamId);
    if (!entry || entry.retired) return;
    entry.retired = true;
    this.streams.delete(streamId);
    if (!this.closed) {
      this.sendRaw({ type: 'cancel', streamId });
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const err: RpcError = { code: 'carrier', message: 'remote stream mux closed' };
    this.failAllStreams(err, true);
    try {
      this.ws?.close(1000, 'client shutdown');
    } catch {
      // ignore
    }
    this.ws = null;
  }

  private makeHandle(entry: InternalStream): LogicalStreamHandle {
    return {
      streamId: entry.streamId,
      endpoint: entry.endpoint,
      send: (value: unknown) => this.sendStreamItem(entry.streamId, value),
      endUplink: () => this.endStreamUplink(entry.streamId),
      cancel: () => this.cancelStream(entry.streamId),
    };
  }

  private sendRaw(msg: Record<string, unknown>): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }

  private retireStream(
    streamId: string,
    terminal: { kind: 'end' } | { kind: 'error'; error: RpcError; carrier: boolean },
  ): void {
    const entry = this.streams.get(streamId);
    if (!entry || entry.retired) return;
    entry.retired = true;
    this.streams.delete(streamId);
    if (terminal.kind === 'end') {
      entry.handlers.onEnd?.();
    } else {
      entry.handlers.onError?.(terminal.error, terminal.carrier);
    }
  }

  private failAllStreams(error: RpcError, carrier: boolean): void {
    if (!this.closedError) {
      this.closedError = error;
    }
    this.closed = true;
    const pending = [...this.streams.values()];
    this.streams.clear();
    for (const entry of pending) {
      if (entry.retired) continue;
      entry.retired = true;
      entry.handlers.onError?.(error, carrier);
    }
  }

  private handleSocketMessage(raw: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    const type = typeof msg.type === 'string' ? msg.type : '';
    const streamId = typeof msg.streamId === 'string' ? msg.streamId : '';
    if (!streamId) return;

    if (type === 'item') {
      const entry = this.streams.get(streamId);
      if (entry && !entry.retired) {
        entry.handlers.onItem?.(msg.value);
      }
      return;
    }

    if (type === 'end') {
      this.retireStream(streamId, { kind: 'end' });
      return;
    }

    if (type === 'error') {
      const rawErr = (msg.error ?? {}) as Record<string, unknown>;
      const err = classifyRpcError({
        code: typeof rawErr.code === 'string' ? rawErr.code : 'internal',
        message: typeof rawErr.message === 'string' ? rawErr.message : 'stream error',
        details: rawErr.details,
      });
      this.retireStream(streamId, { kind: 'error', error: err, carrier: false });
    }
  }
}
