import type { ConnectionConfig, WsEvent } from './types';

export type WsStatus = 'disconnected' | 'connecting' | 'connected' | 'unauthorized';

export interface WsClientCallbacks {
  onEvent: (ev: WsEvent) => void;
  onStatusChange: (status: WsStatus) => void;
  onAuthProbeNeeded?: () => Promise<boolean>;
  onGapDetected?: (expectedSeq: number, receivedSeq: number) => void;
  ticketProvider?: () => Promise<string | null>;
}

/**
 * Resilient WebSocket client with:
 * - Exponential backoff reconnect
 * - Monotonic seq catch-up (`?sinceSeq=N`, including `sinceSeq=0` post-bootstrap)
 * - Sequence gap detection & automatic resync
 * - Short-lived auth ticket support (`?ticket=dsht1...`) with token fallback
 * - 20s ping/pong heartbeat & instant visibilitychange resume on iOS Safari / PWA wakeup
 */
export class DshWsClient {
  private ws: WebSocket | null = null;
  private config: ConnectionConfig = { serverUrl: '', token: '' };
  private lastSeq = 0;
  private hasBootstrapped = false;
  private connectEpoch = 0;
  private reconnectTimer: number | null = null;
  private pingTimer: number | null = null;
  private pongDeadlineTimer: number | null = null;
  private reconnectAttempts = 0;
  private stopped = true;
  private callbacks: WsClientCallbacks;

  constructor(callbacks: WsClientCallbacks) {
    this.callbacks = callbacks;
    this.handleVisibility = this.handleVisibility.bind(this);
    this.handleOnline = this.handleOnline.bind(this);
  }

  getLastSeq(): number {
    return this.lastSeq;
  }

  setLastSeq(seq: number, allowReset = false) {
    if (allowReset) {
      this.lastSeq = seq;
      this.hasBootstrapped = true;
    } else if (seq > this.lastSeq) {
      this.lastSeq = seq;
      this.hasBootstrapped = true;
    }
  }

  start(config: ConnectionConfig) {
    this.config = {
      serverUrl: config.serverUrl.replace(/\/+$/, ''),
      token: config.token.trim(),
    };
    this.stopped = false;
    this.reconnectAttempts = 0;
    document.addEventListener('visibilitychange', this.handleVisibility);
    window.addEventListener('online', this.handleOnline);
    void this.connectNow();
  }

  stop() {
    this.stopped = true;
    this.connectEpoch += 1;
    document.removeEventListener('visibilitychange', this.handleVisibility);
    window.removeEventListener('online', this.handleOnline);
    this.clearTimers();
    if (this.ws) {
      try {
        this.ws.onclose = null;
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.callbacks.onStatusChange('disconnected');
  }

  reconnectNow() {
    if (this.stopped) return;
    this.reconnectAttempts = 0;
    void this.connectNow();
  }

  sendFollowSession(sessionId: string) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    try {
      this.ws.send(JSON.stringify({ type: 'follow_session', sessionId }));
    } catch {
      // ignore
    }
  }

  private buildWsUrl(ticket?: string | null): string {
    let base: URL;
    if (this.config.serverUrl) {
      base = new URL(this.config.serverUrl);
    } else {
      base = new URL(window.location.href);
    }
    const wsProto = base.protocol === 'https:' ? 'wss:' : 'ws:';
    const qs = new URLSearchParams();
    if (ticket) {
      qs.set('ticket', ticket);
    } else if (this.config.token) {
      qs.set('token', this.config.token);
    }
    if (this.lastSeq > 0 || this.hasBootstrapped) {
      qs.set('sinceSeq', String(this.lastSeq));
    }
    return `${wsProto}//${base.host}/ws?${qs.toString()}`;
  }

  private async connectNow() {
    if (this.stopped) return;
    const epoch = ++this.connectEpoch;
    this.clearTimers();
    if (this.ws) {
      try {
        this.ws.onclose = null;
        this.ws.onerror = null;
        this.ws.onmessage = null;
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }

    this.callbacks.onStatusChange('connecting');

    let ticket: string | null = null;
    if (this.callbacks.ticketProvider && this.config.token) {
      try {
        ticket = await this.callbacks.ticketProvider();
      } catch {
        ticket = null;
      }
    }
    if (this.stopped || epoch !== this.connectEpoch) return;

    let ws: WebSocket;
    let openedOnce = false;
    try {
      ws = new WebSocket(this.buildWsUrl(ticket));
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      openedOnce = true;
      this.reconnectAttempts = 0;
      this.callbacks.onStatusChange('connected');
      this.startHeartbeat();
    };

    ws.onmessage = (evt) => {
      if (this.ws !== ws) return;
      try {
        const msg = JSON.parse(String(evt.data)) as WsEvent;
        if (msg.type === 'pong') {
          if (this.pongDeadlineTimer !== null) {
            window.clearTimeout(this.pongDeadlineTimer);
            this.pongDeadlineTimer = null;
          }
          return;
        }
        if (msg.type === 'snapshot' && typeof msg.seq === 'number') {
          // Server may have restarted and reset seq to a lower value
          this.setLastSeq(msg.seq, true);
          this.callbacks.onEvent(msg);
          return;
        }
        if (msg.type === 'catchup') {
          if (typeof msg.currentSeq === 'number') {
            this.setLastSeq(msg.currentSeq, true);
          }
          this.callbacks.onEvent(msg);
          return;
        }
        if (typeof msg.seq === 'number') {
          if (this.hasBootstrapped && msg.seq > this.lastSeq + 1) {
            const expected = this.lastSeq + 1;
            this.callbacks.onGapDetected?.(expected, msg.seq);
            // Delta events are not replayed from the server eventLog, so resetting our cursor and
            // reconnecting without `sinceSeq` forces a full snapshot/bootstrap resync.
            this.lastSeq = 0;
            this.hasBootstrapped = false;
            this.reconnectNow();
            return;
          }
          if (msg.seq > this.lastSeq) {
            this.lastSeq = msg.seq;
            this.hasBootstrapped = true;
          }
        }
        this.callbacks.onEvent(msg);
      } catch {
        // ignore malformed frames
      }
    };

    ws.onerror = () => {
      // onclose handles reconnect
    };

    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      const closeEpoch = this.connectEpoch;
      this.ws = null;
      this.clearTimers();
      if (ev.code === 4001 || ev.code === 4401) {
        this.callbacks.onStatusChange('unauthorized');
        return;
      }
      // Browser emits code 1006 when WS HTTP upgrade is rejected with 401 Unauthorized
      if (!openedOnce && ev.code === 1006 && this.callbacks.onAuthProbeNeeded) {
        void this.callbacks.onAuthProbeNeeded().then((isUnauthorized) => {
          // Abort stale auth probes if stopped or a newer connect/stop epoch began while awaiting.
          if (this.stopped || closeEpoch !== this.connectEpoch) return;
          if (isUnauthorized) {
            this.callbacks.onStatusChange('unauthorized');
          } else {
            this.callbacks.onStatusChange('disconnected');
            this.scheduleReconnect();
          }
        });
        return;
      }
      this.callbacks.onStatusChange('disconnected');
      if (!this.stopped) {
        this.scheduleReconnect();
      }
    };
  }

  private startHeartbeat() {
    this.clearTimers();
    this.pingTimer = window.setInterval(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      try {
        this.ws.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
        if (this.pongDeadlineTimer !== null) window.clearTimeout(this.pongDeadlineTimer);
        this.pongDeadlineTimer = window.setTimeout(() => {
          // Stale connection (common after iOS lock screen) -> force reconnect
          if (this.ws) {
            try {
              this.ws.close();
            } catch {
              // ignore
            }
          }
        }, 8000);
      } catch {
        // ignore
      }
    }, 20000);
  }

  private scheduleReconnect() {
    if (this.stopped) return;
    const delay = Math.min(15000, 800 * Math.pow(1.6, this.reconnectAttempts));
    this.reconnectAttempts = Math.min(this.reconnectAttempts + 1, 10);
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectNow();
    }, delay);
  }

  private clearTimers() {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.pongDeadlineTimer !== null) {
      window.clearTimeout(this.pongDeadlineTimer);
      this.pongDeadlineTimer = null;
    }
  }

  private handleVisibility() {
    if (document.visibilityState === 'visible' && !this.stopped) {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        this.reconnectNow();
      } else {
        // Immediately verify liveness on foreground resume with a short 4s pong deadline
        try {
          this.ws.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
          if (this.pongDeadlineTimer !== null) window.clearTimeout(this.pongDeadlineTimer);
          this.pongDeadlineTimer = window.setTimeout(() => {
            this.reconnectNow();
          }, 4000);
        } catch {
          this.reconnectNow();
        }
      }
    }
  }

  private handleOnline() {
    if (!this.stopped && (!this.ws || this.ws.readyState !== WebSocket.OPEN)) {
      this.reconnectNow();
    }
  }
}

export interface TerminalWsCallbacks {
  onOutput: (data: string) => void;
  onSnapshot?: (data: string) => void;
  onMeta?: (meta: { cwd?: string; title?: string }) => void;
  onExit?: (code: number) => void;
  onStatusChange?: (status: 'connecting' | 'connected' | 'closed' | 'error') => void;
}

export class TerminalWsClient {
  private ws: WebSocket | null = null;
  private callbacks: TerminalWsCallbacks;
  private config: ConnectionConfig | null = null;
  private tabId = '';
  private cols = 80;
  private rows = 24;
  private ticket: string | undefined;
  private manualClose = false;
  private reconnectTimer: number | null = null;
  private reconnectAttempts = 0;

  constructor(callbacks: TerminalWsCallbacks) {
    this.callbacks = callbacks;
  }

  connect(config: ConnectionConfig, tabId: string, cols = 80, rows = 24, ticket?: string) {
    this.config = config;
    this.tabId = tabId;
    this.cols = cols;
    this.rows = rows;
    this.ticket = ticket;
    this.manualClose = false;
    this.reconnectAttempts = 0;
    this.clearReconnectTimer();
    this.closeSocket();
    this.openSocket();
  }

  /** Explicitly reconnect the terminal stream using the last connect() parameters. */
  reconnect() {
    if (!this.config || !this.tabId) return;
    this.manualClose = false;
    this.reconnectAttempts = 0;
    this.clearReconnectTimer();
    this.closeSocket();
    this.openSocket();
  }

  private buildWsUrl(): string {
    const config = this.config;
    const base = config?.serverUrl ? new URL(config.serverUrl) : new URL(window.location.href);
    const wsProto = base.protocol === 'https:' ? 'wss:' : 'ws:';
    const qs = new URLSearchParams();
    if (this.ticket) qs.set('ticket', this.ticket);
    else if (config?.token) qs.set('token', config.token);
    qs.set('cols', String(this.cols));
    qs.set('rows', String(this.rows));
    return `${wsProto}//${base.host}/ws/terminal/${encodeURIComponent(this.tabId)}?${qs.toString()}`;
  }

  private openSocket() {
    if (!this.config || !this.tabId) return;
    this.callbacks.onStatusChange?.('connecting');
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.buildWsUrl());
    } catch {
      this.callbacks.onStatusChange?.('error');
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.reconnectAttempts = 0;
      this.callbacks.onStatusChange?.('connected');
    };

    ws.onmessage = (evt) => {
      if (this.ws !== ws) return;
      try {
        const frame = JSON.parse(String(evt.data)) as {
          type?: string;
          data?: string;
          code?: number;
          cwd?: string;
          title?: string;
        };
        if (frame.type === 'snapshot' && typeof frame.data === 'string') {
          if (this.callbacks.onSnapshot) {
            this.callbacks.onSnapshot(frame.data);
          } else {
            this.callbacks.onOutput(frame.data);
          }
        } else if (frame.type === 'output' && typeof frame.data === 'string') {
          this.callbacks.onOutput(frame.data);
        } else if (frame.type === 'meta') {
          this.callbacks.onMeta?.({ cwd: frame.cwd, title: frame.title });
        } else if (frame.type === 'exit') {
          this.callbacks.onExit?.(typeof frame.code === 'number' ? frame.code : 0);
        }
      } catch {
        this.callbacks.onOutput(String(evt.data));
      }
    };

    ws.onerror = () => {
      if (this.ws !== ws) return;
      this.callbacks.onStatusChange?.('error');
    };

    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.callbacks.onStatusChange?.('closed');
      if (!this.manualClose) {
        this.scheduleReconnect();
      }
    };
  }

  private scheduleReconnect() {
    if (this.manualClose || !this.config || !this.tabId) return;
    if (this.reconnectTimer !== null) return;
    const delay = Math.min(10000, 500 * Math.pow(1.6, this.reconnectAttempts));
    this.reconnectAttempts = Math.min(this.reconnectAttempts + 1, 8);
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      if (this.manualClose) return;
      this.closeSocket();
      this.openSocket();
    }, delay);
  }

  private clearReconnectTimer() {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private closeSocket() {
    if (this.ws) {
      try {
        this.ws.onclose = null;
        this.ws.onerror = null;
        this.ws.onmessage = null;
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }

  sendInput(data: string) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'input', data }));
    }
  }

  resize(cols: number, rows: number) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'resize', cols, rows }));
    }
  }

  close() {
    this.manualClose = true;
    this.clearReconnectTimer();
    this.closeSocket();
  }
}
