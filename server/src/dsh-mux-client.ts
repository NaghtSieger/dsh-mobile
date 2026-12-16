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
  /** True while the caller is deliberately tearing this mux down (no reconnect notification). */
  private intentionalClose = false;
  /** Guards against notifying the socket-close hook twice for one generation. */
  private closeNotified = false;
  /** Incremented on every `start()`; stale socket events from an older generation are ignored. */
  private generation = 0;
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
    this.intentionalClose = false;
    this.closeNotified = false;
    this.ws?.close();
    this.ws = null;
    const generation = ++this.generation;

    this.openPromise = new Promise<void>((resolve, reject) => {
      const wsUrl = toWsMuxUrl(this.options.baseUrl);
      // No `Origin` header: browser clients send none, and the harness Host/Origin fence treats
      // an unexpected Origin as a cross-site request (403).
      const headers: Record<string, string> = { ...(this.options.extraHeaders ?? {}) };
      if (this.options.cookie) headers.Cookie = this.options.cookie;
      if (this.options.authorization) headers.Authorization = this.options.authorization;

      let settled = false;
      const ws = new WebSocket(wsUrl, {
        headers,
        handshakeTimeout: this.options.connectTimeoutMs ?? 12_000,
      });
      this.ws = ws;

      ws.on('open', () => {
        if (generation !== this.generation) return;
        if (!settled) {
          settled = true;
          resolve();
        }
      });

      ws.on('message', (data) => {
        if (generation !== this.generation) return;
        this.handleSocketMessage(typeof data === 'string' ? data : data.toString('utf8'));
      });

      ws.on('error', (err) => {
        if (generation !== this.generation) return;
        const rpcErr: RpcError = {
          code: 'carrier',
          message: err instanceof Error ? err.message : String(err),
        };
        if (!settled) {
          settled = true;
          this.openPromise = null;
          reject(err);
        }
        this.failAllStreams(rpcErr, true);
      });

      ws.on('close', (code, reasonBuf) => {
        if (generation !== this.generation) return;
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
        if (this.ws === ws) this.ws = null;
        this.openPromise = null;
        this.notifySocketClose(code, reason);
      });
    });

    return this.openPromise;
  }

  openStream(
    endpoint: string,
    args: Record<string, unknown> = {},
    handlers: LogicalStreamHandlers = {},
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
    // The standard Remote payload shape: `{"args": {…}}` (the same slot a unary call posts).
    const payload = { args };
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
    return this.openStream(REMOTE_EVENT_STREAM_ENDPOINT, {}, handlers);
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
    this.intentionalClose = true;
    this.closed = true;
    this.openPromise = null;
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
      this.failCarrier('mux socket sent invalid JSON');
      return;
    }
    const type = typeof msg.type === 'string' ? msg.type : '';
    const streamId = typeof msg.streamId === 'string' ? msg.streamId : '';

    if (type !== 'item' && type !== 'end' && type !== 'error') {
      // The carrier's three message kinds are closed: an unknown type means this client can no
      // longer account for the socket's state, so fail the generation cleanly instead of
      // silently dropping frames.
      this.failCarrier(`unknown remote-stream server message "${type}"`);
      return;
    }
    if (!streamId) {
      this.failCarrier(`remote-stream "${type}" message carried no streamId`);
      return;
    }

    if (type === 'item') {
      const entry = this.streams.get(streamId);
      if (entry && !entry.retired) {
        // A void item omits `value`; treat it as an empty object rather than undefined.
        entry.handlers.onItem?.(msg.value === undefined ? {} : msg.value);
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

  /** A protocol/carrier failure on the socket: abort every stream and notify the socket owner. */
  private failCarrier(message: string): void {
    const err: RpcError = { code: 'carrier', message };
    this.failAllStreams(err, true);
    this.openPromise = null;
    const ws = this.ws;
    this.ws = null;
    try {
      ws?.close(1002, 'protocol error');
    } catch {
      // ignore
    }
    this.notifySocketClose(-1, message);
  }

  private notifySocketClose(code: number, reason: string): void {
    if (this.intentionalClose || this.closeNotified) return;
    this.closeNotified = true;
    this.options.onSocketClose?.(code, reason);
  }
}
