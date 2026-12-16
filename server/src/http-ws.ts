import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { WebSocketServer, type WebSocket } from 'ws';
import type {
  AskQuestionAnswer,
  AskQuestionPayload,
  BootstrapPayload,
  BroadcastWsEvent,
  ChatMessage,
  CreateSessionRequest,
  DiagnosticsInfo,
  FeedItem,
  ForkSessionRequest,
  HostConfig,
  MobileSettings,
  PairInfo,
  ProjectItem,
  PushSubscriptionInput,
  SendPromptRequest,
  SwarmState,
  TurnErrorNotice,
  UnifiedSession,
  UpdateSessionRequest,
  WsEnvelope,
} from '../../shared/types.js';
import type { DshArtifactWatcher } from './dsh-artifact-watcher.js';
import type { DshGatewayManager } from './dsh-gateway.js';
import { BUILTIN_SLASH_COMMANDS, type DshHostInspector } from './dsh-inspector.js';
import { parseUnifiedSessionId } from './dsh-peer-ids.js';
import type { DshSessionSync } from './dsh-session-sync.js';
import type { GitInspector } from './git-inspector.js';
import { loadA2uiHostHtmlForHost, MediaProxy } from './media-proxy.js';
import type { PushService } from './push.js';
import type { DshScheduleBridge } from './schedule-bridge.js';
import type { HostExecutor } from './ssh-exec.js';
import type { MobileStore } from './store.js';
import type { SubagentInspector } from './subagent-inspector.js';
import type { TerminalManager } from './terminal-manager.js';
import {
  handleWorkbenchEcoRoutes,
  handleWorkbenchEcoUpgrade,
  type WorkbenchEcoRouteContext,
} from './workbench-eco-routes.js';
import * as WorkspaceInspectorModule from './workspace-inspector.js';

const execFileAsync = promisify(execFile);

const DEFAULT_JSON_LIMIT = 2 * 1024 * 1024;
const PROMPT_JSON_LIMIT = 24 * 1024 * 1024;
const WS_DELTA_COALESCE_MS = 25;
const MAX_WS_BUFFERED_BYTES = 2 * 1024 * 1024;
const BOOTSTRAP_MESSAGE_CAP = 40;
const AUTH_RATE_LIMIT_MAX_FAILURES = 20;
const AUTH_RATE_LIMIT_WINDOW_MS = 60_000;
const MAX_EVENT_LOG = 300;
const AUTH_TICKET_COOKIE_NAMES = new Set([
  'dsh_mobile_ticket',
  'endlink_ticket',
  'agy_mobile_ticket',
  'agy_ticket',
]);
const STATIC_ASSET_EXTENSIONS = new Set([
  '.js',
  '.css',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.svg',
  '.ico',
  '.woff',
  '.woff2',
  '.ttf',
  '.map',
  '.json',
  '.webmanifest',
]);
const HOST_KINDS: ReadonlyArray<HostConfig['kind']> = [
  'local',
  'ssh',
  'dsh-direct',
  'dsh-relay',
  'dsh-peer',
  'ssh-tunnel',
];

function pickHostKind(value: unknown): HostConfig['kind'] | undefined {
  return typeof value === 'string' && (HOST_KINDS as readonly string[]).includes(value)
    ? (value as HostConfig['kind'])
    : undefined;
}

function pickHostPlatform(value: unknown): HostConfig['platform'] | undefined {
  return value === 'darwin' || value === 'linux' ? value : undefined;
}

function pickTrimmedString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function pickSshPort(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number.parseInt(value, 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

function isStaticAssetRequest(pathname: string): boolean {
  return STATIC_ASSET_EXTENSIONS.has(path.extname(pathname).toLowerCase());
}

const STATIC_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

const SECURITY_HEADERS: Record<string, string> = {
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

const EXTRA_MIME: Record<string, string> = {
  '.md': 'text/markdown; charset=utf-8',
  '.pdf': 'application/pdf',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
};

function mimeFromPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return STATIC_MIME[ext] ?? EXTRA_MIME[ext] ?? 'application/octet-stream';
}

function sessionFromResult(result: unknown): UnifiedSession | undefined {
  if (!result || typeof result !== 'object') return undefined;
  const r = result as Record<string, unknown>;
  if (r.session && typeof r.session === 'object') return r.session as UnifiedSession;
  if (Array.isArray(r.messages)) return result as UnifiedSession;
  return undefined;
}

function isTailscaleIp(ip: string): boolean {
  const parts = ip.split('.').map((n) => Number.parseInt(n, 10));
  return parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

function isAllowedCorsOrigin(origin: string): boolean {
  if (!origin) return false;
  if (
    origin === 'capacitor://localhost' ||
    origin === 'ionic://localhost' ||
    origin === 'app://localhost' ||
    origin === 'http://localhost' ||
    origin === 'https://localhost'
  ) {
    return true;
  }
  const extra = (process.env.DSH_CORS_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (extra.includes('*') || extra.includes(origin)) return true;

  try {
    const parsed = new URL(origin);
    const host = parsed.hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') {
      return true;
    }
    if (parsed.protocol === 'https:' && host.endsWith('.ts.net')) return true;
    if (isTailscaleIp(host)) return true;
    const parts = host.split('.').map((n) => Number.parseInt(n, 10));
    if (parts.length === 4 && parts.every((n) => !Number.isNaN(n))) {
      if (parts[0] === 10) return true;
      if (parts[0] === 192 && parts[1] === 168) return true;
      if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    }
  } catch {
    return false;
  }
  return false;
}

function safeDecode(seg: string): string {
  try {
    return decodeURIComponent(seg);
  } catch {
    throw Object.assign(new Error('Malformed percent-encoding'), { statusCode: 400 });
  }
}

export interface MobileHttpServerOptions {
  port?: number;
  host?: string;
  webDistDir: string;
  homeDir?: string;
  terminalManager: TerminalManager;
  subagentInspector: SubagentInspector;
  scheduleBridge: DshScheduleBridge;
  artifactWatcher: DshArtifactWatcher;
}

export class MobileHttpServer {
  private readonly server: http.Server;
  private readonly wss: WebSocketServer;
  private readonly clients = new Set<WebSocket>();
  private readonly startedAtMs = Date.now();
  private readonly homeDir: string;
  private readonly webDistDir: string;
  private readonly bindHost: string;
  private bindPort: number;

  private seq = 0;
  private readonly eventLog: WsEnvelope[] = [];
  private readonly recentErrors: Array<{ ts: string; source: string; message: string }> = [];
  private readonly authFailures = new Map<string, { count: number; resetAt: number }>();
  private readonly lastErrorPushAt = new Map<string, number>();

  // Delta coalescing buffer
  private readonly pendingDeltas = new Map<
    string,
    { sessionId: string; messageId: string; textDelta: string; thinkingDelta: string }
  >();
  private deltaFlushTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly store: MobileStore,
    private readonly executor: HostExecutor,
    private readonly gateway: DshGatewayManager,
    private readonly sessionSync: DshSessionSync,
    private readonly inspector: DshHostInspector,
    private readonly gitInspector: GitInspector,
    private readonly mediaProxy: MediaProxy,
    private readonly pushService: PushService,
    private readonly opts: MobileHttpServerOptions,
  ) {
    this.homeDir = opts.homeDir ?? os.homedir();
    this.webDistDir = opts.webDistDir;
    this.bindHost = opts.host ?? process.env.DSH_MOBILE_HOST ?? '0.0.0.0';
    this.bindPort = opts.port ?? (Number.parseInt(process.env.DSH_MOBILE_PORT || '47910', 10) || 47910);

    this.wss = new WebSocketServer({ noServer: true });
    this.server = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });

    this.server.on('upgrade', (req, socket, head) => {
      this.handleUpgrade(req, socket, head);
    });

    this.bindGatewayHooks();
    opts.terminalManager.onEvent((ev) => {
      if (ev.type !== 'pong') {
        this.broadcastEvent(ev);
      }
    });
  }

  private bindGatewayHooks(): void {
    type GatewayHooks = Parameters<DshGatewayManager['setHooks']>[0] & {
      onAskQuestion?: (sessionId: string, question: AskQuestionPayload) => void;
      onError?: (sessionId: string, notice: TurnErrorNotice) => void;
    };
    const hooks: GatewayHooks = {
      onHostState: (hostState) => {
        this.broadcastEvent({ type: 'host_state', hostState });
      },
      onSessionUpsert: (session) => {
        this.broadcastEvent({ type: 'session_upsert', session: this.capSessionForBroadcast(session) });
      },
      onSessionRemove: (sessionId) => {
        this.broadcastEvent({ type: 'session_remove', sessionId });
      },
      onSessionDelta: (sessionId, messageId, delta) => {
        this.enqueueDelta(sessionId, messageId, delta.textDelta || '', delta.thinkingDelta || '');
      },
      onApprovalRequired: (approval) => {
        this.broadcastEvent({ type: 'approval_required', approval });
        const settings = this.store.getSettings();
        if (settings.pushEnabled && settings.pushOnApproval) {
          void this.pushService.sendToAll({
            title: `ENDLINK · 需要审批 · ${approval.hostName}`,
            body: approval.command || approval.title,
            sessionId: approval.sessionId,
            approvalId: approval.id,
            kind: 'approval',
          });
        }
      },
      onAskQuestion: (sessionId: string, question: AskQuestionPayload) => {
        const settings = this.store.getSettings();
        if (!(settings.pushEnabled && settings.pushOnQuestion)) return;
        const session = this.gateway.getSession(sessionId);
        void this.pushService.sendToAll({
          title: `ENDLINK · 需要回答 · ${session?.title || '会话'}`,
          body: String(question?.prompt || question?.question || 'DSH 需要一个回答').slice(0, 180),
          sessionId,
          questionId: question?.id,
          kind: 'question',
        });
      },
      onError: (sessionId: string, notice: TurnErrorNotice) => {
        this.notifyTurnError(sessionId, notice);
      },
      onApprovalResolved: (approvalId, sessionId, state) => {
        this.broadcastEvent({ type: 'approval_resolved', approvalId, sessionId, state });
      },
      onQueueUpdated: (sessionId, queuedMessages) => {
        this.broadcastEvent({ type: 'queue_updated', sessionId, queuedMessages });
      },
      onTasksUpdated: (sessionId, tasks) => {
        this.broadcastEvent({ type: 'task_updated', sessionId, tasks });
      },
      onGoalUpdated: (sessionId, goal) => {
        this.broadcastEvent({ type: 'goal_updated', sessionId, goal });
      },
      onPlanModeUpdated: (sessionId, planMode) => {
        this.broadcastEvent({ type: 'plan_mode_updated', sessionId, planMode });
      },
      onTodosUpdated: (sessionId, todos) => {
        this.broadcastEvent({ type: 'todo_updated', sessionId, todos });
      },
      onA2uiSurfaceUpdated: (sessionId, card) => {
        this.broadcastEvent({ type: 'a2ui_surface_updated', sessionId, card });
      },
      onSubagentsUpdated: (sessionId, subagents) => {
        this.broadcastEvent({ type: 'subagents_updated', sessionId, subagents });
      },
      onSideQuestionUpsert: (sessionId, thread) => {
        this.broadcastEvent({ type: 'side_question_upsert', sessionId, thread });
      },
      onTurnCompleted: (session) => {
        if (session.errorNotice) {
          this.notifyTurnError(session.id, session.errorNotice);
        }
        const settings = this.store.getSettings();
        if (settings.pushEnabled && settings.pushOnComplete) {
          void this.pushService.sendToAll({
            title: `ENDLINK · 任务完成 · ${session.title}`,
            body: `${session.hostName} · ${session.workspace}`,
            sessionId: session.id,
            kind: 'complete',
          });
        }
      },
    };
    this.gateway.setHooks(hooks as Parameters<DshGatewayManager['setHooks']>[0]);
  }

  private notifyTurnError(sessionId: string, notice?: TurnErrorNotice | null): void {
    if (!notice) return;
    const settings = this.store.getSettings();
    if (!(settings.pushEnabled && settings.pushOnError)) return;
    const key = `${sessionId}:${notice.createdAt || ''}:${notice.message || notice.title || ''}`;
    const now = Date.now();
    const prev = this.lastErrorPushAt.get(key);
    if (prev !== undefined && now - prev < 5000) return;
    this.lastErrorPushAt.set(key, now);
    if (this.lastErrorPushAt.size > 200) {
      for (const [k, ts] of this.lastErrorPushAt) {
        if (now - ts > 60_000) this.lastErrorPushAt.delete(k);
      }
    }
    const session = this.gateway.getSession(sessionId);
    void this.pushService.sendToAll({
      title: `ENDLINK · 任务出错 · ${session?.title || sessionId}`,
      body: String(notice.message || notice.title || 'DSH 回合执行失败').slice(0, 240),
      sessionId,
      kind: 'error',
    });
  }

  private enqueueDelta(sessionId: string, messageId: string, textDelta: string, thinkingDelta: string): void {
    const key = `${sessionId}::${messageId}`;
    const existing = this.pendingDeltas.get(key);
    if (existing) {
      existing.textDelta += textDelta;
      existing.thinkingDelta += thinkingDelta;
    } else {
      this.pendingDeltas.set(key, { sessionId, messageId, textDelta, thinkingDelta });
    }
    if (!this.deltaFlushTimer) {
      this.deltaFlushTimer = setTimeout(() => {
        this.deltaFlushTimer = null;
        for (const d of this.pendingDeltas.values()) {
          this.broadcastEvent({
            type: 'session_delta',
            sessionId: d.sessionId,
            messageId: d.messageId,
            ...(d.textDelta ? { textDelta: d.textDelta } : {}),
            ...(d.thinkingDelta ? { thinkingDelta: d.thinkingDelta } : {}),
          });
        }
        this.pendingDeltas.clear();
      }, WS_DELTA_COALESCE_MS);
    }
  }

  start(): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.bindPort, this.bindHost, () => {
        const addr = this.server.address();
        if (addr && typeof addr === 'object') {
          this.bindPort = addr.port;
        }
        resolve(this.bindPort);
      });
    });
  }

  close(): Promise<void> {
    if (this.deltaFlushTimer) {
      clearTimeout(this.deltaFlushTimer);
      this.deltaFlushTimer = null;
    }
    for (const ws of this.clients) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    this.clients.clear();
    return new Promise((resolve) => {
      this.server.close(() => resolve());
      this.server.closeAllConnections?.();
    });
  }

  async refreshAllHosts(): Promise<UnifiedSession[]> {
    return this.sessionSync.refreshAllHosts();
  }

  recordError(source: string, message: string): void {
    this.recentErrors.unshift({ ts: new Date().toISOString(), source, message });
    if (this.recentErrors.length > 50) this.recentErrors.length = 50;
  }

  private capSessionForBroadcast(session: UnifiedSession): UnifiedSession {
    if (session.messages.length <= BOOTSTRAP_MESSAGE_CAP) return session;
    return {
      ...session,
      totalMessages: session.messages.length,
      messages: session.messages.slice(-BOOTSTRAP_MESSAGE_CAP),
    };
  }

  broadcastEvent(ev: BroadcastWsEvent): WsEnvelope {
    this.seq += 1;
    const envelope: WsEnvelope = {
      ...ev,
      seq: this.seq,
      ts: new Date().toISOString(),
    };
    if (ev.type !== 'session_delta') {
      this.eventLog.push(envelope);
      if (this.eventLog.length > MAX_EVENT_LOG) {
        this.eventLog.shift();
      }
    }
    const raw = JSON.stringify(envelope);
    for (const ws of this.clients) {
      if (ws.readyState === ws.OPEN && ws.bufferedAmount < MAX_WS_BUFFERED_BYTES) {
        ws.send(raw);
      }
    }
    return envelope;
  }

  private getCorsHeaders(req?: http.IncomingMessage): Record<string, string> {
    const origin = req?.headers.origin || '';
    if (origin && isAllowedCorsOrigin(origin)) {
      return {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        'Access-Control-Allow-Methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
        'Access-Control-Allow-Credentials': 'true',
        Vary: 'Origin',
      };
    }
    return {};
  }

  private sendJson(res: http.ServerResponse, status: number, body: unknown, req?: http.IncomingMessage): void {
    if (res.headersSent) return;
    const payload = JSON.stringify(body);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...SECURITY_HEADERS,
      ...this.getCorsHeaders(req),
    });
    res.end(payload);
  }

  private extractAuthCandidate(req: http.IncomingMessage, url: URL): { token?: string; ticket?: string } {
    const authHeader = req.headers.authorization || '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : undefined;
    const queryToken = url.searchParams.get('token')?.trim() || undefined;
    const queryTicket = url.searchParams.get('ticket')?.trim() || undefined;
    const cookieHeader = req.headers.cookie || '';
    let cookieTicket: string | undefined;
    for (const part of cookieHeader.split(';')) {
      const [k, ...rest] = part.trim().split('=');
      if (k && AUTH_TICKET_COOKIE_NAMES.has(k)) {
        const raw = rest.join('=');
        try {
          cookieTicket = decodeURIComponent(raw);
        } catch {
          cookieTicket = raw;
        }
      }
    }
    return {
      token: bearer || queryToken,
      ticket: queryTicket || cookieTicket,
    };
  }

  private isAuthorized(req: http.IncomingMessage, url: URL): boolean {
    const expected = this.store.getToken();
    const { token, ticket } = this.extractAuthCandidate(req, url);
    if (token) {
      const a = Buffer.from(token, 'utf8');
      const b = Buffer.from(expected, 'utf8');
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) return true;
    }
    if (ticket && this.store.verifyAuthTicket(ticket, url.pathname)) {
      return true;
    }
    return false;
  }

  /**
   * Verify that the request arrived over loopback from a local `tailscale serve` proxy
   * carrying Tailscale's authenticated tailnet identity header (`Tailscale-User-Login`).
   * Plain loopback requests without Tailscale Serve headers return false so unauthenticated
   * direct access stays strictly gated.
   */
  private isTrustedTailscaleServeRequest(req: http.IncomingMessage): boolean {
    if (process.env.DSH_MOBILE_TRUST_TAILSCALE === '0') return false;
    const remote = req.socket.remoteAddress || '';
    const isLoopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
    if (!isLoopback) return false;
    const tsLogin = req.headers['tailscale-user-login'];
    return typeof tsLogin === 'string' && tsLogin.trim().length > 0;
  }

  private checkRateLimit(req: http.IncomingMessage): boolean {
    const ip = req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const rec = this.authFailures.get(ip);
    if (!rec || now > rec.resetAt) return true;
    return rec.count < AUTH_RATE_LIMIT_MAX_FAILURES;
  }

  private noteAuthFailure(req: http.IncomingMessage): void {
    const ip = req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const rec = this.authFailures.get(ip);
    if (!rec || now > rec.resetAt) {
      this.authFailures.set(ip, { count: 1, resetAt: now + AUTH_RATE_LIMIT_WINDOW_MS });
    } else {
      rec.count += 1;
    }
  }

  private readBodyJson(req: http.IncomingMessage, maxBytes = DEFAULT_JSON_LIMIT): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      req.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > maxBytes) {
          req.destroy();
          reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        if (!raw) {
          resolve({});
          return;
        }
        try {
          const parsed = JSON.parse(raw);
          resolve(parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {});
        } catch {
          reject(Object.assign(new Error('Invalid JSON body'), { statusCode: 400 }));
        }
      });
      req.on('error', reject);
    });
  }

  async getPairInfo(): Promise<PairInfo> {
    const token = this.store.getToken();
    const lanUrls: string[] = [];
    const tailscaleUrls: string[] = [];
    const nets = os.networkInterfaces();
    for (const entries of Object.values(nets)) {
      for (const info of entries ?? []) {
        if (info.family !== 'IPv4' || info.internal) continue;
        const url = `http://${info.address}:${this.bindPort}`;
        if (isTailscaleIp(info.address)) {
          tailscaleUrls.push(url);
        } else {
          lanUrls.push(url);
        }
      }
    }

    let tailscaleHttpsUrl: string | null = null;
    try {
      const { stdout } = await execFileAsync('tailscale', ['status', '--json'], { timeout: 2500 });
      const parsed = JSON.parse(stdout) as { Self?: { DNSName?: string } };
      const dnsName = parsed.Self?.DNSName?.replace(/\.$/, '');
      if (dnsName) {
        tailscaleHttpsUrl = `https://${dnsName}`;
      }
    } catch {
      // tailscale not installed or not running
    }

    return {
      token,
      localUrl: `http://127.0.0.1:${this.bindPort}`,
      lanUrls,
      tailscaleUrls,
      tailscaleHttpsUrl,
      port: this.bindPort,
    };
  }

  private buildFeeds(): FeedItem[] {
    const items: FeedItem[] = [];
    for (const a of this.gateway.getPendingApprovals()) {
      const s = this.gateway.getSession(a.sessionId);
      items.push({
        id: `feed-appr-${a.id}`,
        sessionId: a.sessionId,
        hostId: a.hostId,
        hostName: a.hostName,
        sessionTitle: s?.title || a.title,
        workspace: s?.workspace || a.cwd,
        kind: 'approval',
        summary: a.command || a.title,
        approval: a,
        unread: true,
        updatedAt: a.createdAt,
      });
    }
    for (const s of this.gateway.getSessions().slice(0, 20)) {
      if (s.status === 'running') {
        items.push({
          id: `feed-run-${s.id}`,
          sessionId: s.id,
          hostId: s.hostId,
          hostName: s.hostName,
          sessionTitle: s.title,
          workspace: s.workspace,
          kind: 'running',
          summary: s.goal?.objective || '正在执行中',
          unread: Boolean(s.unread),
          updatedAt: s.updatedAt,
        });
      }
    }
    return items.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
  }

  private async buildBootstrapPayload(): Promise<BootstrapPayload> {
    const hosts = this.store.getHosts();
    const hostStates = this.gateway.getAllHostStates();
    const sessions = this.gateway.getSessions().map((s) => this.capSessionForBroadcast(s));
    const pendingApprovals = this.gateway.getPendingApprovals();
    const settings = this.store.getSettings();
    const models = this.inspector.getCachedModels();
    const plugins = this.inspector.getCachedPlugins();
    const usage = this.inspector.getCachedUsage();
    const agentPresets = this.inspector.getCachedAgentPresets();
    const permissionPresets = this.inspector.getCachedPermissionPresets();
    const pairInfo = await this.getPairInfo();
    const triggers = await this.opts.scheduleBridge.listTriggers().catch(() => this.store.getTriggers());

    return {
      hosts,
      hostStates,
      sessions,
      pendingApprovals,
      settings,
      models,
      plugins,
      slashCommands: BUILTIN_SLASH_COMMANDS,
      usage,
      vapidPublicKey: this.pushService.getVapidPublicKey(),
      pairInfo,
      seq: this.seq,
      groups: this.store.getSessionGroups(),
      triggers,
      feeds: this.buildFeeds(),
      projects: this.store.getProjects(),
      agentPresets,
      permissionPresets,
    };
  }

  private getActiveWorkspacesForHost(hostId: string): string[] {
    const set = new Set<string>();
    const host = this.store.getHost(hostId);
    for (const w of host?.defaultWorkspaces ?? []) set.add(w);
    for (const s of this.gateway.getSessions()) {
      if (s.hostId === hostId && s.workspace) set.add(s.workspace);
    }
    for (const p of this.store.getProjects(hostId)) {
      for (const f of p.folders) set.add(f);
    }
    return [...set];
  }

  private async resolveSessionByIdOrRawId(idOrRawId: string): Promise<UnifiedSession | undefined> {
    const direct = this.gateway.getSession(idOrRawId);
    if (direct) return direct;
    for (const s of this.gateway.getSessions()) {
      if (s.rawId === idOrRawId) return s;
    }
    return undefined;
  }

  private buildEcoContext(): WorkbenchEcoRouteContext {
    return {
      store: this.store,
      executor: this.executor,
      gateway: this.gateway,
      inspector: this.inspector,
      subagentInspector: this.opts.subagentInspector,
      scheduleBridge: this.opts.scheduleBridge,
      artifactWatcher: this.opts.artifactWatcher,
      gitInspector: this.gitInspector,
      workspaceInspector: WorkspaceInspectorModule,
      terminalManager: this.opts.terminalManager,
      mediaProxy: this.mediaProxy,
      pushService: this.pushService,
      wss: this.wss,
      homeDir: this.homeDir,
      webDistDir: this.webDistDir,
      selfServerPort: this.bindPort,
      isAuthorized: (req, url) => this.isAuthorized(req, url),
      readBodyJson: (req, maxBytes) => this.readBodyJson(req, maxBytes),
      sendJson: (res, status, body, req) => this.sendJson(res, status, body, req),
      getCorsHeaders: (req) => this.getCorsHeaders(req),
      broadcastEvent: (ev) => this.broadcastEvent(ev),
      getMergedSessions: () => this.gateway.getSessions(),
      resolveSessionByIdOrRawId: (id) => this.resolveSessionByIdOrRawId(id),
      getActiveWorkspacesForHost: (hostId) => this.getActiveWorkspacesForHost(hostId),
      recordError: (src, msg) => this.recordError(src, msg),
    };
  }

  private handleUpgrade(req: http.IncomingMessage, socket: import('node:stream').Duplex, head: Buffer): void {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

    if (handleWorkbenchEcoUpgrade(this.buildEcoContext(), req, socket, head, url)) {
      return;
    }

    if (url.pathname === '/ws') {
      if (!this.isAuthorized(req, url)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      const sinceSeqRaw = Number.parseInt(url.searchParams.get('sinceSeq') || '', 10);
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.clients.add(ws);
        void this.sendInitialWsState(ws, Number.isFinite(sinceSeqRaw) ? sinceSeqRaw : null);

        ws.on('message', (raw) => {
          try {
            const msg = JSON.parse(raw.toString('utf8')) as { type?: string; sessionId?: string };
            if (msg.type === 'ping') {
              ws.send(JSON.stringify({ type: 'pong', ts: Date.now(), seq: this.seq }));
            } else if (msg.type === 'follow_session' && typeof msg.sessionId === 'string') {
              void this.gateway.followSession(msg.sessionId).catch(() => undefined);
            }
          } catch {
            // ignore
          }
        });

        ws.on('close', () => {
          this.clients.delete(ws);
        });
      });
      return;
    }

    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    socket.destroy();
  }

  private async sendInitialWsState(ws: WebSocket, sinceSeq: number | null): Promise<void> {
    if (sinceSeq !== null && this.eventLog.length > 0 && sinceSeq >= this.eventLog[0].seq - 1 && sinceSeq <= this.seq) {
      const missed = this.eventLog.filter((e) => e.seq > sinceSeq);
      ws.send(
        JSON.stringify({
          type: 'catchup',
          events: missed,
          currentSeq: this.seq,
          seq: this.seq,
          ts: new Date().toISOString(),
        }),
      );
      return;
    }
    const boot = await this.buildBootstrapPayload();
    ws.send(
      JSON.stringify({
        type: 'snapshot',
        hosts: boot.hosts,
        hostStates: boot.hostStates,
        sessions: boot.sessions,
        pendingApprovals: boot.pendingApprovals,
        settings: boot.settings,
        models: boot.models,
        plugins: boot.plugins,
        slashCommands: boot.slashCommands,
        usage: boot.usage,
        groups: boot.groups,
        triggers: boot.triggers,
        feeds: boot.feeds,
        projects: boot.projects,
        agentPresets: boot.agentPresets,
        permissionPresets: boot.permissionPresets,
        vapidPublicKey: boot.vapidPublicKey,
        seq: this.seq,
        ts: new Date().toISOString(),
      }),
    );
  }

  private async handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = req.method || 'GET';
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    if (method === 'OPTIONS') {
      res.writeHead(204, { ...SECURITY_HEADERS, ...this.getCorsHeaders(req) });
      res.end();
      return;
    }

    // Public health check
    if (pathname === '/api/health' && method === 'GET') {
      this.sendJson(res, 200, { ok: true, service: 'dsh-mobile', version: '1.0.0' }, req);
      return;
    }

    // Tailscale Serve zero-friction session bootstrap (loopback + Tailscale-User-Login only)
    if (pathname === '/api/auth/tailscale' && method === 'POST') {
      if (!this.isTrustedTailscaleServeRequest(req)) {
        this.sendJson(res, 403, { error: 'Tailscale identity header not present' }, req);
        return;
      }
      this.sendJson(
        res,
        200,
        {
          ok: true,
          token: this.store.getToken(),
          user: String(req.headers['tailscale-user-login'] || '').trim(),
        },
        req,
      );
      return;
    }

    // One-step DSH peer QR pairing (works both when already authorized and over Tailscale Serve)
    if (pathname === '/api/auth/pair-peer' && method === 'POST') {
      const authed = this.isAuthorized(req, url) || this.isTrustedTailscaleServeRequest(req);
      if (!authed) {
        this.noteAuthFailure(req);
        this.sendJson(res, 401, { error: 'Unauthorized' }, req);
        return;
      }
      try {
        const body = (await this.readBodyJson(req)) as {
          input?: string;
          name?: string;
          hostId?: string;
          pairingCode?: string;
          platform?: 'darwin' | 'linux';
          sshHost?: string;
        };
        if (!body.input || typeof body.input !== 'string') {
          this.sendJson(res, 400, { error: 'input is required (dsh-peer:// URI or launch URL)' }, req);
          return;
        }
        const result = await this.gateway.pairHost({
          input: body.input,
          name: body.name,
          hostId: body.hostId,
          pairingCode: body.pairingCode,
          platform: body.platform,
          sshHost: body.sshHost,
        });
        if (result.ok) {
          void this.inspector.getModels(result.host).catch(() => undefined);
          void this.inspector.getPlugins(result.host).catch(() => undefined);
        }
        this.sendJson(
          res,
          200,
          {
            ...result,
            token: this.store.getToken(),
            hosts: this.store.getHosts(),
            hostStates: this.gateway.getAllHostStates(),
          },
          req,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.sendJson(res, 400, { ok: false, error: msg }, req);
      }
      return;
    }

    // Meme catalog & static assets: public read-only routes served before the SPA fallback.
    // Auth is tolerated (Bearer / query token / query ticket / cookies) but not required so
    // <img src="/dsh-memes/..."> tags work without custom headers.
    if (pathname === '/dsh-memes-api' && method === 'GET') {
      try {
        const rawPackId = url.searchParams.get('packId');
        const catalog = await (this.mediaProxy as unknown as {
          getMemeCatalog?: (opts?: { q?: string; tag?: string; packId?: string }) => unknown | Promise<unknown>;
        }).getMemeCatalog?.({
          q: url.searchParams.get('q') || undefined,
          tag: url.searchParams.get('tag') || undefined,
          packId: rawPackId && rawPackId !== 'all' ? rawPackId : undefined,
        });
        if (catalog === undefined) {
          this.sendJson(res, 200, { ok: true, total: 0, tags: [], packs: [], memes: [], recentCaptionUrls: {} }, req);
          return;
        }
        const normalized =
          Array.isArray(catalog)
            ? { ok: true, total: catalog.length, tags: [], packs: [], memes: catalog, recentCaptionUrls: {} }
            : catalog;
        this.sendJson(res, 200, normalized, req);
      } catch (err) {
        this.sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) }, req);
      }
      return;
    }
    if (pathname.startsWith('/dsh-memes/') && (method === 'GET' || method === 'HEAD')) {
      const relPath = pathname.slice('/dsh-memes/'.length);
      try {
        const proxy = this.mediaProxy as unknown as {
          serveMemeAsset?: (
            relPath: string,
            res: http.ServerResponse,
            req?: http.IncomingMessage,
            opts?: { corsHeaders?: Record<string, string> },
          ) => Promise<void> | void;
        };
        if (typeof proxy.serveMemeAsset !== 'function') {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Meme asset serving is unavailable');
          return;
        }
        await proxy.serveMemeAsset(relPath, res, req, { corsHeaders: this.getCorsHeaders(req) });
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(err instanceof Error ? err.message : 'Meme asset not found');
        } else {
          res.end();
        }
      }
      return;
    }

    // Serve static frontend files for non-/api/ paths
    if (!pathname.startsWith('/api/')) {
      this.serveStaticFile(pathname, res);
      return;
    }

    // Auth guard for all /api/* routes
    if (!this.checkRateLimit(req)) {
      this.sendJson(res, 429, { error: 'Too many authentication failures, please retry later' }, req);
      return;
    }
    if (!this.isAuthorized(req, url)) {
      this.noteAuthFailure(req);
      this.sendJson(res, 401, { error: 'Unauthorized' }, req);
      return;
    }

    try {
      // 1) Auth ticket minting
      if (pathname === '/api/auth/ticket' && method === 'POST') {
        const body = await this.readBodyJson(req);
        const minted = this.store.mintAuthTicket({
          scope: typeof body.scope === 'string' ? body.scope : 'api',
          pathPrefix: typeof body.pathPrefix === 'string' ? body.pathPrefix : '',
          ttlSec: typeof body.ttlSec === 'number' ? body.ttlSec : 120,
        });
        if (body.setCookie) {
          res.setHeader('Set-Cookie', `dsh_mobile_ticket=${encodeURIComponent(minted.ticket)}; Path=/; HttpOnly; SameSite=Lax`);
        }
        this.sendJson(
          res,
          200,
          { ticket: minted.ticket, expiresAt: new Date(minted.expiresAt).toISOString() },
          req,
        );
        return;
      }

      // 2) Bootstrap, Pair Info, Token Rotate, Diagnostics
      if (pathname === '/api/bootstrap' && method === 'GET') {
        const payload = await this.buildBootstrapPayload();
        this.sendJson(res, 200, payload, req);
        return;
      }

      if (pathname === '/api/pair/info' && method === 'GET') {
        this.sendJson(res, 200, await this.getPairInfo(), req);
        return;
      }

      if (pathname === '/api/token/rotate' && method === 'POST') {
        const token = this.store.rotateToken();
        this.sendJson(res, 200, { token }, req);
        return;
      }

      if (pathname === '/api/diagnostics' && method === 'GET') {
        const info: DiagnosticsInfo = {
          uptimeSec: Math.floor((Date.now() - this.startedAtMs) / 1000),
          seq: this.seq,
          hosts: this.store.getHosts(),
          hostStates: this.gateway.getAllHostStates(),
          recentErrors: this.recentErrors.slice(0, 20),
        };
        this.sendJson(res, 200, info, req);
        return;
      }

      // 3) Settings
      if (pathname === '/api/settings') {
        if (method === 'GET') {
          this.sendJson(res, 200, { settings: this.store.getSettings() }, req);
          return;
        }
        if (method === 'PATCH' || method === 'PUT') {
          const body = (await this.readBodyJson(req)) as Partial<MobileSettings>;
          const settings = this.store.updateSettings(body);
          this.broadcastEvent({ type: 'settings_updated', settings });
          this.sendJson(res, 200, { settings }, req);
          return;
        }
      }

      // 4) Push Notifications
      if (pathname === '/api/push/subscribe' && method === 'POST') {
        const sub = (await this.readBodyJson(req)) as unknown as PushSubscriptionInput;
        this.sendJson(res, 200, { ok: true, ...this.pushService.subscribe(sub) }, req);
        return;
      }
      if (pathname === '/api/push/unsubscribe' && method === 'POST') {
        const body = await this.readBodyJson(req);
        this.sendJson(res, 200, { ok: true, ...this.pushService.unsubscribe(String(body.endpoint || '')) }, req);
        return;
      }
      if (pathname === '/api/push/register-device' && method === 'POST') {
        const body = await this.readBodyJson(req);
        this.sendJson(
          res,
          200,
          {
            ok: true,
            ...this.pushService.registerDevice({
              token: String(body.token || ''),
              platform: body.platform === 'android' ? 'android' : 'ios',
              label: typeof body.deviceName === 'string' ? body.deviceName : undefined,
            }),
          },
          req,
        );
        return;
      }
      if (pathname === '/api/push/unregister-device' && method === 'POST') {
        const body = await this.readBodyJson(req);
        this.sendJson(res, 200, { ok: true, ...this.pushService.unregisterDevice(String(body.token || '')) }, req);
        return;
      }
      if (pathname === '/api/push/test' && method === 'POST') {
        const resPush = await this.pushService.sendToAll({
          title: 'ENDLINK 测试通知',
          body: 'ENDLINK 推送通道连接正常',
          kind: 'complete',
        });
        this.sendJson(res, 200, { ok: true, ...resPush }, req);
        return;
      }

      // 5) Media Proxy & A2UI Host HTML
      if (pathname === '/api/media' && method === 'GET') {
        const hostId = url.searchParams.get('hostId') || '';
        const filePath = url.searchParams.get('path') || '';
        const host = this.store.getHost(hostId) ?? this.store.getLocalHost();
        if (!host) {
          this.sendJson(res, 404, { error: 'Host not found' }, req);
          return;
        }
        await this.mediaProxy.streamMedia(host, filePath, this.getActiveWorkspacesForHost(host.id), req, res, {
          localHomeDir: this.homeDir,
          corsHeaders: this.getCorsHeaders(req),
          sessionId: url.searchParams.get('sessionId') || undefined,
          dshGateway: this.gateway,
        });
        return;
      }

      const a2uiHostMatch = pathname.match(/^\/api\/a2ui-host\/(core\.html|app\.html)$/);
      if (a2uiHostMatch && method === 'GET') {
        const file = a2uiHostMatch[1];
        const hostId = url.searchParams.get('hostId') || '';
        const host = hostId ? this.store.getHost(hostId) : this.store.getLocalHost();
        const loaded = await loadA2uiHostHtmlForHost(this.executor, host, file, this.homeDir);
        if (!loaded) {
          this.sendJson(res, 404, { error: 'A2UI host bundle not found' }, req);
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache',
          ...SECURITY_HEADERS,
          ...this.getCorsHeaders(req),
        });
        res.end(loaded.html);
        return;
      }

      // 6) Hosts CRUD & Probe
      if (pathname === '/api/hosts' && method === 'POST') {
        const body = await this.readBodyJson(req);
        const name = String(body.name || '').trim();
        if (!name) throw Object.assign(new Error('Host name is required'), { statusCode: 400 });
        const id =
          (typeof body.id === 'string' && body.id.trim()) ||
          name
            .toLowerCase()
            .replace(/[^a-z0-9_-]+/g, '-')
            .replace(/^-+|-+$/g, '') ||
          `host-${crypto.randomBytes(3).toString('hex')}`;
        const requestedKind = pickHostKind(body.kind);
        const kind: HostConfig['kind'] =
          requestedKind ??
          (typeof body.relayToken === 'string' && body.relayToken.trim() ? 'dsh-relay' : 'dsh-direct');
        const dshUrl = pickTrimmedString(body.dshUrl);
        const authMode = pickTrimmedString(body.authMode);
        const launchToken = pickTrimmedString(body.launchToken);
        const relayToken = pickTrimmedString(body.relayToken);
        const peerHostId = pickTrimmedString(body.peerHostId);
        const spkiPin = pickTrimmedString(body.spkiPin);
        const sshHost = pickTrimmedString(body.sshHost);
        const fallbackSshHost = pickTrimmedString(body.fallbackSshHost);
        const sshPort = pickSshPort(body.sshPort);
        const sshUser = pickTrimmedString(body.sshUser);
        const sshIdentityFile = pickTrimmedString(body.sshIdentityFile);
        const remoteHome = pickTrimmedString(body.remoteHome);
        const host: HostConfig = {
          id,
          name,
          kind,
          platform: pickHostPlatform(body.platform) ?? 'linux',
          ...(dshUrl ? { dshUrl } : {}),
          ...(authMode ? { authMode: authMode as HostConfig['authMode'] } : {}),
          ...(launchToken ? { launchToken } : {}),
          ...(relayToken ? { relayToken } : {}),
          ...(peerHostId ? { peerHostId } : {}),
          ...(spkiPin ? { spkiPin } : {}),
          ...(sshHost ? { sshHost } : {}),
          ...(fallbackSshHost ? { fallbackSshHost } : {}),
          ...(sshPort !== undefined ? { sshPort } : {}),
          ...(sshUser ? { sshUser } : {}),
          ...(sshIdentityFile ? { sshIdentityFile } : {}),
          ...(remoteHome ? { remoteHome } : {}),
          defaultWorkspaces: Array.isArray(body.defaultWorkspaces)
            ? body.defaultWorkspaces.map(String).filter(Boolean)
            : [],
        };
        const hosts = this.store.upsertHost(host);
        if (host.dshUrl) {
          void this.gateway.probeAndConnectHost(host).catch(() => undefined);
        }
        this.sendJson(res, 200, { host, hosts, hostStates: this.gateway.getAllHostStates() }, req);
        return;
      }

      if (pathname === '/api/hosts/probe' && method === 'POST') {
        const body = await this.readBodyJson(req);
        const hostId = typeof body.hostId === 'string' ? body.hostId.trim() : '';
        const targets = hostId ? [this.store.getHost(hostId)].filter((h): h is HostConfig => Boolean(h)) : this.store.getHosts();
        await Promise.all(targets.map((h) => this.gateway.probeAndConnectHost(h)));
        this.sendJson(res, 200, { hostStates: this.gateway.getAllHostStates() }, req);
        return;
      }

      const hostIdMatch = pathname.match(/^\/api\/hosts\/([^/]+)$/);
      if (hostIdMatch) {
        const hostId = safeDecode(hostIdMatch[1]);
        if (method === 'PATCH') {
          const existing = this.store.getHost(hostId);
          if (!existing) throw Object.assign(new Error(`Host not found: ${hostId}`), { statusCode: 404 });
          const body = await this.readBodyJson(req);
          const updated: HostConfig = { ...existing };
          const patchTarget = updated as unknown as Record<string, unknown>;
          if (typeof body.name === 'string' && body.name.trim()) updated.name = body.name.trim();
          const kind = pickHostKind(body.kind);
          if (kind) updated.kind = kind;
          const platform = pickHostPlatform(body.platform);
          if (platform) updated.platform = platform;
          const dshUrl = pickTrimmedString(body.dshUrl);
          if (typeof body.dshUrl === 'string' || body.dshUrl === null) {
            if (dshUrl) updated.dshUrl = dshUrl;
            else delete updated.dshUrl;
          }
          if (typeof body.authMode === 'string' || body.authMode === null) {
            const authMode = pickTrimmedString(body.authMode);
            if (authMode) updated.authMode = authMode as HostConfig['authMode'];
            else delete updated.authMode;
          }
          const optionalStringFields: Array<
            'launchToken' | 'relayToken' | 'peerHostId' | 'spkiPin' | 'sshHost' | 'fallbackSshHost' | 'sshUser' | 'sshIdentityFile' | 'remoteHome'
          > = [
            'launchToken',
            'relayToken',
            'peerHostId',
            'spkiPin',
            'sshHost',
            'fallbackSshHost',
            'sshUser',
            'sshIdentityFile',
            'remoteHome',
          ];
          for (const field of optionalStringFields) {
            if (typeof body[field] !== 'string' && body[field] !== null) continue;
            const value = pickTrimmedString(body[field]);
            if (value) patchTarget[field] = value;
            else delete patchTarget[field];
          }
          if (typeof body.sshPort === 'number' || typeof body.sshPort === 'string' || body.sshPort === null) {
            const sshPort = pickSshPort(body.sshPort);
            if (sshPort !== undefined) updated.sshPort = sshPort;
            else delete updated.sshPort;
          }
          if (Array.isArray(body.defaultWorkspaces)) {
            updated.defaultWorkspaces = body.defaultWorkspaces.map(String).filter(Boolean);
          }
          const hosts = this.store.upsertHost(updated);
          this.gateway.disconnectHost(hostId);
          if (updated.dshUrl) {
            void this.gateway.probeAndConnectHost(updated).catch(() => undefined);
          }
          this.sendJson(res, 200, { host: updated, hosts, hostStates: this.gateway.getAllHostStates() }, req);
          return;
        }
        if (method === 'DELETE') {
          this.gateway.removeHost(hostId);
          const hosts = this.store.deleteHost(hostId);
          this.sendJson(res, 200, { hosts, hostStates: this.gateway.getAllHostStates() }, req);
          return;
        }
      }

      // 7) Projects, Groups & Feeds
      if (pathname === '/api/projects') {
        if (method === 'GET') {
          const hostId = url.searchParams.get('hostId') || undefined;
          this.sendJson(res, 200, { projects: this.store.getProjects(hostId) }, req);
          return;
        }
        if (method === 'POST') {
          const body = await this.readBodyJson(req);
          const project: ProjectItem = {
            id: typeof body.id === 'string' && body.id ? body.id : `proj-${crypto.randomBytes(4).toString('hex')}`,
            name: String(body.name || 'Project'),
            hostId: String(body.hostId || this.store.getLocalHost()?.id || ''),
            folders: Array.isArray(body.folders) ? body.folders.map(String).filter(Boolean) : [],
            defaultModel: typeof body.defaultModel === 'string' ? body.defaultModel : undefined,
            updatedAt: new Date().toISOString(),
          };
          const saved = this.store.upsertProject(project);
          this.sendJson(res, 200, { project: saved, projects: this.store.getProjects() }, req);
          return;
        }
      }

      const projectIdMatch = pathname.match(/^\/api\/projects\/([^/]+)$/);
      if (projectIdMatch && method === 'DELETE') {
        this.store.deleteProject(safeDecode(projectIdMatch[1]));
        this.sendJson(res, 200, { projects: this.store.getProjects() }, req);
        return;
      }

      if (pathname === '/api/groups') {
        if (method === 'GET') {
          this.sendJson(res, 200, { groups: this.store.getSessionGroups() }, req);
          return;
        }
        if (method === 'POST') {
          const body = await this.readBodyJson(req);
          const groups = this.store.addSessionGroup(String(body.name || ''));
          this.sendJson(res, 200, { groups }, req);
          return;
        }
      }

      const groupNameMatch = pathname.match(/^\/api\/groups\/([^/]+)$/);
      if (groupNameMatch && method === 'DELETE') {
        const groups = this.store.deleteSessionGroup(safeDecode(groupNameMatch[1]));
        this.sendJson(res, 200, { groups }, req);
        return;
      }

      if (pathname === '/api/feeds' && method === 'GET') {
        this.sendJson(res, 200, { items: this.buildFeeds() }, req);
        return;
      }

      // 8) Workspaces Reorder (DSH Native)
      if (pathname === '/api/workspaces/reorder' && method === 'POST') {
        const body = await this.readBodyJson(req);
        const hostId = String(body.hostId || this.store.getLocalHost()?.id || '');
        const op =
          body.kind === 'session'
            ? {
                kind: 'session' as const,
                workspaceId: String(body.workspaceId || ''),
                sessionId: String(body.sessionId || ''),
                beforeSessionId: typeof body.beforeSessionId === 'string' ? body.beforeSessionId : null,
              }
            : {
                kind: 'workspace' as const,
                workspaceId: String(body.workspaceId || ''),
                beforeWorkspaceId: typeof body.beforeWorkspaceId === 'string' ? body.beforeWorkspaceId : null,
              };
        const resOrder = await this.gateway.reorderWorkspaces(hostId, op);
        if (!resOrder.ok) throw Object.assign(new Error(resOrder.error.message), { statusCode: 400 });
        this.sendJson(res, 200, { ok: true }, req);
        return;
      }

      // 9) Approvals
      const approvalMatch = pathname.match(/^\/api\/approvals\/([^/]+)$/);
      if (approvalMatch && method === 'POST') {
        const approvalId = safeDecode(approvalMatch[1]);
        const body = await this.readBodyJson(req);
        const decision = body.decision === 'deny' ? 'deny' : 'allow';
        const optionId = typeof body.optionId === 'string' ? body.optionId : undefined;
        const resolveOpts: { editedScope?: string; feedback?: string } = {};
        if (typeof body.editedScope === 'string') resolveOpts.editedScope = body.editedScope;
        if (typeof body.feedback === 'string') resolveOpts.feedback = body.feedback;
        const result = await (this.gateway.resolveApproval as any)(approvalId, decision, optionId, resolveOpts);
        this.sendJson(res, 200, result, req);
        return;
      }

      // 10) Sessions Collection Routes
      if (pathname === '/api/sessions/search' && method === 'GET') {
        const q = url.searchParams.get('q') || '';
        const hostId = url.searchParams.get('hostId') || undefined;
        const limit = Number.parseInt(url.searchParams.get('limit') || '30', 10) || 30;
        const matches = await this.sessionSync.searchSessions(q, hostId, limit);
        this.sendJson(res, 200, { matches }, req);
        return;
      }

      if (pathname === '/api/sessions/refresh' && method === 'POST') {
        const sessions = await this.sessionSync.refreshAllHosts();
        this.sendJson(res, 200, { sessions: sessions.map((s) => this.capSessionForBroadcast(s)) }, req);
        return;
      }

      if (pathname === '/api/sessions/mark-all-read' && method === 'POST') {
        const body = await this.readBodyJson(req);
        const hostId = typeof body.hostId === 'string' ? body.hostId : undefined;
        const updatedIds: string[] = [];
        for (const s of this.gateway.getSessions()) {
          if (hostId && s.hostId !== hostId) continue;
          if (s.unread) {
            await this.gateway.markSessionRead(s.id).catch(() => undefined);
            updatedIds.push(s.id);
          }
        }
        this.sendJson(
          res,
          200,
          { updatedIds, sessions: this.gateway.getSessions().map((s) => this.capSessionForBroadcast(s)) },
          req,
        );
        return;
      }

      if (pathname === '/api/sessions' && method === 'POST') {
        const body = (await this.readBodyJson(req, PROMPT_JSON_LIMIT)) as unknown as CreateSessionRequest;
        const session = await this.gateway.createSession(body);
        this.sendJson(res, 200, { session }, req);
        return;
      }

      // 11) Session Sub-Routes
      const sessSubMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/(.+)$/);
      if (sessSubMatch) {
        const sessionId = safeDecode(sessSubMatch[1]);
        const sub = sessSubMatch[2];

        if (sub === 'messages' && method === 'GET') {
          const parseOptionalInt = (key: string): number | undefined => {
            const raw = url.searchParams.get(key);
            if (raw === null || raw.trim() === '') return undefined;
            const parsed = Number.parseInt(raw, 10);
            return Number.isFinite(parsed) ? parsed : undefined;
          };
          const beforeSeqParam = parseOptionalInt('beforeSeq');
          const beforeStepIndexParam = parseOptionalInt('beforeStepIndex');
          const offsetParam = parseOptionalInt('offset');
          const offset = offsetParam !== undefined ? Math.max(0, offsetParam) : 0;
          const limit = Math.max(1, Math.min(500, parseOptionalInt('limit') ?? 60));
          const resolveFull = url.searchParams.get('resolveFull') === '1';
          const cursorBeforeSeq = beforeSeqParam ?? beforeStepIndexParam;

          if (cursorBeforeSeq === undefined && offset > 0) {
            // DSH native pages are cursor-based; walk backwards enough to honor an
            // absolute offset from the oldest retained message.
            const collected: ChatMessage[] = [];
            let cursor: number | undefined;
            let hasMoreFromHost = false;
            let pages = 0;
            while (pages < 30) {
              const pageOpts: { beforeSeq?: number; limit: number } = { limit: 200 };
              if (cursor !== undefined) pageOpts.beforeSeq = cursor;
              const page = await this.sessionSync.getSessionMessagesPage(sessionId, pageOpts);
              pages += 1;
              if (page.messages.length > 0) collected.unshift(...page.messages);
              hasMoreFromHost = page.hasMore;
              const nextCursor =
                page.nextBeforeSeq ??
                (typeof page.messages[0]?.seq === 'number' ? page.messages[0].seq : undefined);
              if (
                nextCursor === undefined ||
                nextCursor === cursor ||
                collected.length >= offset + limit
              ) {
                cursor = nextCursor;
                break;
              }
              cursor = nextCursor;
            }
            const messages = collected.slice(offset, offset + limit);
            const sessionForTotal = this.gateway.getSession(sessionId);
            const total =
              sessionForTotal?.totalMessages ?? Math.max(collected.length, offset + messages.length);
            const hasMore =
              collected.length > offset + limit ||
              (collected.length <= offset && hasMoreFromHost);
            const nextBeforeSeq = messages.length
              ? messages[0].seq ?? cursor
              : cursor;
            this.sendJson(res, 200, { messages, total, hasMore, nextBeforeSeq }, req);
            return;
          }

          const page = await (this.sessionSync.getSessionMessagesPage as any)(sessionId, {
            ...(cursorBeforeSeq !== undefined ? { beforeSeq: cursorBeforeSeq } : {}),
            limit,
            offset,
            beforeStepIndex: beforeStepIndexParam,
            resolveFull,
          });
          const sessionForTotal = this.gateway.getSession(sessionId);
          this.sendJson(
            res,
            200,
            {
              messages: page.messages,
              total: sessionForTotal?.totalMessages ?? page.messages.length,
              hasMore: page.hasMore,
              nextBeforeSeq: page.nextBeforeSeq,
            },
            req,
          );
          return;
        }

        if (sub === 'export' && method === 'GET') {
          const format = url.searchParams.get('format') || 'md';
          if (format === 'zip') {
            const includeDescendants = url.searchParams.get('includeDescendants') === '1';
            const archive = await this.gateway.exportSessionArchive(sessionId, includeDescendants);
            if (!archive.ok) throw Object.assign(new Error(archive.error.message), { statusCode: 502 });
            res.writeHead(200, {
              'Content-Type': archive.contentType || 'application/zip',
              'Content-Disposition': archive.contentDisposition || `attachment; filename="${sessionId}.zip"`,
              'Content-Length': String(archive.body.length),
              ...this.getCorsHeaders(req),
            });
            res.end(archive.body);
            return;
          }
          const sess = await this.resolveSessionByIdOrRawId(sessionId);
          if (!sess) throw Object.assign(new Error('Session not found'), { statusCode: 404 });
          if (format === 'json') {
            this.sendJson(
              res,
              200,
              { filename: `${sess.rawId}.json`, mimeType: 'application/json', content: JSON.stringify(sess, null, 2) },
              req,
            );
            return;
          }
          const md = sess.messages
            .map((m) => `### ${m.role === 'user' ? 'User' : 'Assistant'} (${m.time})\n\n${m.text}`)
            .join('\n\n---\n\n');
          this.sendJson(
            res,
            200,
            { filename: `${sess.rawId}.md`, mimeType: 'text/markdown', content: `# ${sess.title}\n\n${md}` },
            req,
          );
          return;
        }

        if (sub === 'prompt' && method === 'POST') {
          const body = (await this.readBodyJson(req, PROMPT_JSON_LIMIT)) as unknown as SendPromptRequest;
          const result = (await (this.gateway as any).sendPrompt(sessionId, body)) as
            | Record<string, unknown>
            | undefined;
          const r = result && typeof result === 'object' ? result : {};
          this.sendJson(
            res,
            200,
            {
              ok: true,
              session: sessionFromResult(result) ?? this.gateway.getSession(sessionId),
              continuedFrom: r.continuedFrom,
              continuedInPlace: Boolean(r.continuedInPlace),
              branched: Boolean(r.branched),
              engine: r.engine,
            },
            req,
          );
          return;
        }

        if (sub === 'retry' && method === 'POST') {
          const body = await this.readBodyJson(req, PROMPT_JSON_LIMIT);
          const retryOpts: Record<string, unknown> = {};
          if (typeof body.revertWorkspace === 'boolean') retryOpts.revertWorkspace = body.revertWorkspace;
          if (typeof body.model === 'string') retryOpts.model = body.model;
          if (typeof body.provider === 'string') retryOpts.provider = body.provider;
          if (typeof body.thoughtLevel === 'string') retryOpts.thoughtLevel = body.thoughtLevel;
          const messageId = typeof body.messageId === 'string' ? body.messageId : undefined;
          const ret = await (this.gateway as any).retryMessage(sessionId, messageId, retryOpts);
          const session = sessionFromResult(ret) ?? this.gateway.getSession(sessionId);
          this.sendJson(res, 200, { ok: true, session }, req);
          return;
        }

        if (sub === 'edit' && method === 'POST') {
          const body = await this.readBodyJson(req, PROMPT_JSON_LIMIT);
          const editOpts: Record<string, unknown> = {};
          if (Array.isArray(body.images)) editOpts.images = body.images;
          if (Array.isArray(body.attachments)) editOpts.attachments = body.attachments;
          if (Array.isArray(body.mcpContexts)) editOpts.mcpContexts = body.mcpContexts;
          if (typeof body.revertWorkspace === 'boolean') editOpts.revertWorkspace = body.revertWorkspace;
          if (typeof body.model === 'string') editOpts.model = body.model;
          if (typeof body.provider === 'string') editOpts.provider = body.provider;
          if (typeof body.thoughtLevel === 'string') editOpts.thoughtLevel = body.thoughtLevel;
          const messageId = typeof body.messageId === 'string' ? body.messageId : '';
          const ret = await (this.gateway as any).editMessage(
            sessionId,
            messageId,
            String(body.text ?? ''),
            editOpts,
          );
          const session = sessionFromResult(ret) ?? this.gateway.getSession(sessionId);
          this.sendJson(res, 200, { ok: true, session }, req);
          return;
        }

        if (sub === 'revert' && method === 'POST') {
          const body = await this.readBodyJson(req);
          const turnIndex =
            typeof body.turnIndex === 'number' && Number.isFinite(body.turnIndex)
              ? body.turnIndex
              : undefined;
          let target: number | Record<string, unknown>;
          if (turnIndex !== undefined) target = turnIndex;
          else if (typeof body.messageId === 'string' && body.messageId) target = { messageId: body.messageId };
          else if (typeof body.seq === 'number' && Number.isFinite(body.seq)) target = { seq: body.seq };
          else target = { turnIndex: 0 };
          const ret = await (this.gateway as any).revertToTurn(sessionId, target);
          const session = sessionFromResult(ret) ?? this.gateway.getSession(sessionId);
          const revertedVia =
            ret && typeof ret === 'object' && typeof (ret as Record<string, unknown>).revertedVia === 'string'
              ? String((ret as Record<string, unknown>).revertedVia)
              : 'dsh-fork';
          this.sendJson(res, 200, { ok: true, session, revertedVia }, req);
          return;
        }

        const stepFullMatch = sub.match(/^steps\/(\d+)\/full$/);
        if (stepFullMatch && method === 'GET') {
          const stepIndex = Number.parseInt(stepFullMatch[1], 10);
          let session = this.gateway.getSession(sessionId);
          if (!session) {
            session = await this.gateway.followSession(sessionId).catch(() => undefined);
          }
          let content = '';
          let found = false;
          if (session) {
            for (const msg of session.messages) {
              for (const tool of msg.tools ?? []) {
                if (tool.fullStepIndex !== stepIndex) continue;
                const candidates: unknown[] = [tool.rawOutput, tool.output, tool.diff, tool.rawInput];
                for (const candidate of candidates) {
                  if (candidate === undefined || candidate === null) continue;
                  const text =
                    typeof candidate === 'string' ? candidate : JSON.stringify(candidate, null, 2);
                  if (text) {
                    content = text;
                    found = true;
                    break;
                  }
                }
                if (found) break;
              }
              if (found) break;
              const msgStep = (msg as unknown as Record<string, unknown>).stepIndex;
              const matches =
                msgStep === stepIndex ||
                msg.startStepIndex === stepIndex ||
                (typeof msg.startStepIndex === 'number' &&
                  typeof msg.endStepIndex === 'number' &&
                  stepIndex >= msg.startStepIndex &&
                  stepIndex <= msg.endStepIndex);
              if (matches && (msg.text || msg.thinking)) {
                content = [msg.thinking ? `[thinking]\n${msg.thinking}` : '', msg.text || '']
                  .filter(Boolean)
                  .join('\n\n');
                found = Boolean(content);
              }
            }
            if (!found) {
              const allTools = session.messages.flatMap((m) => m.tools ?? []);
              const fallbackTool = allTools[stepIndex];
              if (fallbackTool) {
                const raw = fallbackTool.rawOutput ?? fallbackTool.output ?? fallbackTool.rawInput;
                if (raw !== undefined && raw !== null) {
                  content = typeof raw === 'string' ? raw : JSON.stringify(raw, null, 2);
                  found = Boolean(content);
                }
              }
            }
          }
          this.sendJson(res, 200, { stepIndex, content, found }, req);
          return;
        }

        if (sub === 'cancel' && method === 'POST') {
          await this.gateway.cancelPrompt(sessionId);
          this.sendJson(res, 200, { ok: true }, req);
          return;
        }

        if (sub === 'fork' && method === 'POST') {
          const body = (await this.readBodyJson(req)) as unknown as ForkSessionRequest;
          const forked = await this.gateway.forkSession(sessionId, body);
          this.sendJson(res, 200, { session: forked }, req);
          return;
        }

        if (sub === 'read' && method === 'POST') {
          await this.gateway.markSessionRead(sessionId);
          this.sendJson(res, 200, { session: this.gateway.getSession(sessionId) }, req);
          return;
        }

        if (sub === 'commands' && method === 'GET') {
          const parsed = parseUnifiedSessionId(sessionId);
          const host = parsed ? this.store.getHost(parsed.hostId) : this.store.getLocalHost();
          const commands = host
            ? await this.inspector.getSlashCommands(host, parsed?.rawId)
            : BUILTIN_SLASH_COMMANDS;
          this.sendJson(res, 200, { commands }, req);
          return;
        }

        // Queue operations
        if (sub === 'queue') {
          if (method === 'GET') {
            this.sendJson(res, 200, { queuedMessages: this.gateway.getSessionQueue(sessionId) }, req);
            return;
          }
          if (method === 'POST') {
            const body = await this.readBodyJson(req, PROMPT_JSON_LIMIT);
            await this.gateway.sendPrompt(sessionId, {
              text: String(body.text || ''),
              deliveryMode: 'queue',
              ...(Array.isArray(body.images) ? { images: body.images as SendPromptRequest['images'] } : {}),
              ...(Array.isArray(body.attachments)
                ? { attachments: body.attachments as SendPromptRequest['attachments'] }
                : {}),
              ...(Array.isArray(body.mcpContexts)
                ? { mcpContexts: body.mcpContexts as SendPromptRequest['mcpContexts'] }
                : {}),
            });
            const queue = this.gateway.getSessionQueue(sessionId);
            this.sendJson(res, 200, { ok: true, queuedMessages: queue, queue }, req);
            return;
          }
        }
        if (sub === 'queue/reorder' && method === 'POST') {
          const body = await this.readBodyJson(req);
          const orderedIds = Array.isArray(body.orderedIds)
            ? body.orderedIds.map(String)
            : Array.isArray(body.ids)
              ? body.ids.map(String)
              : [];
          const reordered = await (this.gateway as any).reorderSessionQueue(sessionId, orderedIds);
          const queue = Array.isArray(reordered) ? reordered : this.gateway.getSessionQueue(sessionId);
          this.sendJson(res, 200, { ok: true, queue, queuedMessages: queue }, req);
          return;
        }
        const qSteerMatch = sub.match(/^queue\/([^/]+)\/steer$/);
        if (qSteerMatch && method === 'POST') {
          await this.gateway.updateQueuedMessage(sessionId, safeDecode(qSteerMatch[1]), { kind: 'steer' });
          this.sendJson(res, 200, { queuedMessages: this.gateway.getSessionQueue(sessionId) }, req);
          return;
        }
        const qItemMatch = sub.match(/^queue\/([^/]+)$/);
        if (qItemMatch) {
          const qid = safeDecode(qItemMatch[1]);
          if (method === 'PATCH') {
            const body = await this.readBodyJson(req);
            const action: Record<string, unknown> = {
              kind: 'edit',
              text: String(body.text || ''),
            };
            if (Array.isArray(body.images)) action.images = body.images;
            if (Array.isArray(body.attachments)) action.attachments = body.attachments;
            if (Array.isArray(body.mcpContexts)) action.mcpContexts = body.mcpContexts;
            await (this.gateway.updateQueuedMessage as any)(sessionId, qid, action);
            const queue = this.gateway.getSessionQueue(sessionId);
            this.sendJson(res, 200, { ok: true, queuedMessages: queue, queue }, req);
            return;
          }
          if (method === 'DELETE') {
            await this.gateway.updateQueuedMessage(sessionId, qid, { kind: 'remove' });
            const queue = this.gateway.getSessionQueue(sessionId);
            this.sendJson(res, 200, { ok: true, queuedMessages: queue, queue }, req);
            return;
          }
        }

        // Side questions (/btw)
        if (sub === 'side-questions' && method === 'POST') {
          const body = await this.readBodyJson(req);
          const sqOpts: { anchorMessageId?: string; anchorQuote?: string; threadId?: string } = {
            anchorMessageId: typeof body.anchorMessageId === 'string' ? body.anchorMessageId : undefined,
            anchorQuote: typeof body.anchorQuote === 'string' ? body.anchorQuote : undefined,
          };
          if (typeof body.threadId === 'string' && body.threadId.trim()) {
            sqOpts.threadId = body.threadId.trim();
          }
          const thread = await (this.gateway as any).askSideQuestion(
            sessionId,
            String(body.question || ''),
            sqOpts,
          );
          this.sendJson(res, 200, { thread }, req);
          return;
        }
        const sqCancelMatch = sub.match(/^side-questions\/([^/]+)\/cancel$/);
        if (sqCancelMatch && method === 'POST') {
          const tid = safeDecode(sqCancelMatch[1]);
          const ret = await (this.gateway as any).cancelSideQuestion(sessionId, tid);
          const thread =
            ret && typeof ret === 'object' && 'thread' in ret
              ? (ret as { thread?: unknown }).thread
              : ret ?? this.gateway.getSideQuestions(sessionId).find((t) => t.id === tid);
          this.sendJson(res, 200, { ok: true, thread }, req);
          return;
        }
        const sqDelMatch = sub.match(/^side-questions\/([^/]+)$/);
        if (sqDelMatch && method === 'DELETE') {
          this.gateway.deleteSideQuestion(sessionId, safeDecode(sqDelMatch[1]));
          this.sendJson(res, 200, { ok: true }, req);
          return;
        }

        // AskUserQuestion / Plan Review answer
        const askQMatch = sub.match(/^ask-question\/([^/]+)$/);
        if (askQMatch && method === 'POST') {
          const qid = safeDecode(askQMatch[1]);
          const body = await this.readBodyJson(req);
          const dismissed = body.action === 'dismiss';
          const answers: AskQuestionAnswer[] = Array.isArray(body.answers)
            ? (body.answers as AskQuestionAnswer[])
            : [
                {
                  questionIndex: 0,
                  selectedIds: Array.isArray(body.selectedIds) ? body.selectedIds.map(String) : [],
                  writeInText: typeof body.writeInText === 'string' ? body.writeInText : undefined,
                },
              ];
          await this.gateway.resolveAskQuestion(sessionId, qid, answers, dismissed);
          this.sendJson(res, 200, { session: this.gateway.getSession(sessionId) }, req);
          return;
        }

        // A2UI interactive answer
        if (sub === 'a2ui-answer' && method === 'POST') {
          const body = await this.readBodyJson(req);
          await this.gateway.submitA2uiAnswer(sessionId, {
            callId: typeof body.callId === 'string' ? body.callId : undefined,
            surfaceId: typeof body.surfaceId === 'string' ? body.surfaceId : undefined,
            action: typeof body.action === 'string' ? body.action : undefined,
            context: body.context && typeof body.context === 'object' ? (body.context as Record<string, unknown>) : undefined,
            dataModels:
              body.dataModels && typeof body.dataModels === 'object'
                ? (body.dataModels as Record<string, unknown>)
                : undefined,
            skipped: Boolean(body.skipped),
            promptText: typeof body.promptText === 'string' ? body.promptText : undefined,
          });
          this.sendJson(res, 200, { ok: true }, req);
          return;
        }

        // DSH Goals lifecycle
        const goalVerbMatch = sub.match(/^goals\/(create|edit|pause|resume|complete|clear)$/);
        if (goalVerbMatch && method === 'POST') {
          const verb = goalVerbMatch[1] as 'create' | 'edit' | 'pause' | 'resume' | 'complete' | 'clear';
          const body = await this.readBodyJson(req);
          const result = await this.gateway.mutateGoal(sessionId, verb, {
            objective: typeof body.objective === 'string' ? body.objective : undefined,
            maxGoalRounds: typeof body.maxGoalRounds === 'number' ? body.maxGoalRounds : undefined,
            goalId: typeof body.goalId === 'string' ? body.goalId : undefined,
            revision: typeof body.revision === 'number' ? body.revision : undefined,
          });
          if (!result.ok) throw Object.assign(new Error(result.error.message), { statusCode: 400 });
          this.sendJson(res, 200, { ok: true, result: result.value, session: this.gateway.getSession(sessionId) }, req);
          return;
        }

        // Feedback
        if (sub === 'feedback' && method === 'POST') {
          const body = await this.readBodyJson(req);
          const rating = body.rating === 'positive' || body.rating === 'negative' ? body.rating : null;
          await this.gateway.setMessageFeedback(
            sessionId,
            String(body.messageId || ''),
            rating,
            typeof body.comment === 'string' ? body.comment : undefined,
            Array.isArray(body.reasons) ? body.reasons.map(String) : undefined,
          );
          this.sendJson(res, 200, { session: this.gateway.getSession(sessionId) }, req);
          return;
        }

        // Subagents & Swarm compatibility view
        if (sub === 'subagents' && method === 'GET') {
          const subagents = await this.opts.subagentInspector.listSessionSubagents(sessionId);
          this.sendJson(res, 200, { subagents }, req);
          return;
        }
        const subPromptMatch = sub.match(/^subagents\/([^/]+)\/prompt$/);
        if (subPromptMatch && method === 'POST') {
          const body = await this.readBodyJson(req);
          const resSub = await this.opts.subagentInspector.promptSubagent(
            sessionId,
            safeDecode(subPromptMatch[1]),
            String(body.message || body.text || ''),
          );
          if (!resSub.ok) throw Object.assign(new Error(resSub.error.message), { statusCode: 400 });
          this.sendJson(res, 200, { ok: true }, req);
          return;
        }
        const subIntMatch = sub.match(/^subagents\/([^/]+)\/interrupt$/);
        if (subIntMatch && method === 'POST') {
          const resSub = await this.opts.subagentInspector.interruptSubagent(sessionId, safeDecode(subIntMatch[1]));
          if (!resSub.ok) throw Object.assign(new Error(resSub.error.message), { statusCode: 400 });
          this.sendJson(res, 200, { ok: true }, req);
          return;
        }
        const subModelMatch = sub.match(/^subagents\/([^/]+)\/model$/);
        if (subModelMatch && method === 'POST') {
          const body = await this.readBodyJson(req);
          const resSub = await this.opts.subagentInspector.selectSubagentModel(
            sessionId,
            safeDecode(subModelMatch[1]),
            String(body.provider || ''),
            String(body.model || ''),
            typeof body.reasoningEffort === 'string' ? body.reasoningEffort : undefined,
          );
          if (!resSub.ok) throw Object.assign(new Error(resSub.error.message), { statusCode: 400 });
          this.sendJson(res, 200, { ok: true }, req);
          return;
        }

        if (sub === 'swarm' && method === 'GET') {
          const subagents = await this.opts.subagentInspector.listSessionSubagents(sessionId);
          const swarm: SwarmState | null = subagents.active
            ? {
                active: true,
                swarmId: sessionId,
                title: 'DSH Subagent Tree',
                backend: 'dsh-subagents',
                overview: {
                  runningSummary: `${subagents.runningCount} running / ${subagents.nodes.length} total`,
                },
                members: subagents.nodes.map((n) => ({
                  name: n.name,
                  sessionId: n.childSessionId,
                  role: n.mode,
                  state: n.status === 'running' ? 'working' : 'waiting',
                  model: n.model,
                  nowBlurb: n.description,
                })),
                messages: [],
                channels: ['all'],
                reel: [],
                updatedAt: subagents.updatedAt,
              }
            : null;
          this.sendJson(res, 200, { swarm, subagents }, req);
          return;
        }

        // Background Tasks / Jobs
        if (sub === 'tasks' && method === 'GET') {
          this.sendJson(res, 200, { tasks: this.gateway.getSessionBgTasks(sessionId) }, req);
          return;
        }
        const taskInputMatch = sub.match(/^tasks\/([^/]+)\/input$/);
        if (taskInputMatch && method === 'POST') {
          await this.readBodyJson(req).catch(() => ({}));
          this.sendJson(
            res,
            501,
            { ok: false, error: '当前 DSH 后台任务暂不支持 stdin 输入' },
            req,
          );
          return;
        }
        const taskKillMatch = sub.match(/^tasks\/([^/]+)\/kill$/);
        if (taskKillMatch && method === 'POST') {
          const killRes = await this.gateway.killJob(sessionId, safeDecode(taskKillMatch[1]));
          if (!killRes.ok) throw Object.assign(new Error(killRes.error.message), { statusCode: 400 });
          this.sendJson(res, 200, { ok: true }, req);
          return;
        }

        // Session Artifacts (Plan Mode + Present + Changed Files)
        if (sub === 'artifacts' && method === 'GET') {
          const artifacts = await this.opts.artifactWatcher.listSessionArtifacts(sessionId);
          this.sendJson(res, 200, { artifacts }, req);
          return;
        }
        const artRevMatch = sub.match(/^artifacts\/(.+)\/revisions$/);
        if (artRevMatch && method === 'GET') {
          const artPath = safeDecode(artRevMatch[1]);
          const watcher = this.opts.artifactWatcher as unknown as Record<string, unknown>;
          let revisions: unknown[] = [];
          const candidates = [
            'listSessionArtifactRevisions',
            'listArtifactRevisions',
            'getSessionArtifactRevisions',
            'listRevisions',
          ];
          for (const candidateName of candidates) {
            const fn = watcher[candidateName];
            if (typeof fn !== 'function') continue;
            try {
              const value = await (fn as (...args: unknown[]) => Promise<unknown>).call(
                this.opts.artifactWatcher,
                sessionId,
                artPath,
              );
              if (Array.isArray(value)) {
                revisions = value;
                break;
              }
              if (
                value &&
                typeof value === 'object' &&
                Array.isArray((value as { revisions?: unknown }).revisions)
              ) {
                revisions = (value as { revisions: unknown[] }).revisions;
                break;
              }
            } catch {
              // optional revision history is best-effort
            }
          }
          this.sendJson(res, 200, { revisions }, req);
          return;
        }
        const artNameMatch = sub.match(/^artifacts\/(.+)$/);
        if (artNameMatch && method === 'GET') {
          const artPath = safeDecode(artNameMatch[1]);
          const watcher = this.opts.artifactWatcher as unknown as {
            readSessionArtifact?: (
              sessionId: string,
              artifactPath: string,
              revision?: string | { revisionId?: string },
            ) => Promise<{ content?: string; mimeType?: string; binary?: boolean } | null>;
            readSessionArtifactRaw?: (
              sessionId: string,
              artifactPath: string,
            ) => Promise<{ buffer?: Buffer; mimeType?: string } | Buffer | Uint8Array | string | null>;
          };
          if (url.searchParams.get('raw') === '1') {
            let raw: unknown;
            if (typeof watcher.readSessionArtifactRaw === 'function') {
              raw = await watcher.readSessionArtifactRaw(sessionId, artPath);
            } else if (typeof watcher.readSessionArtifact === 'function') {
              raw = await watcher.readSessionArtifact(sessionId, artPath);
            } else {
              raw = null;
            }
            if (!raw) throw Object.assign(new Error('Artifact not found'), { statusCode: 404 });
            let buf: Buffer;
            let mimeType = mimeFromPath(artPath);
            if (Buffer.isBuffer(raw)) {
              buf = raw;
            } else if (raw instanceof Uint8Array) {
              buf = Buffer.from(raw);
            } else if (typeof raw === 'string') {
              buf = Buffer.from(raw, 'utf8');
            } else {
              const r = raw as Record<string, unknown>;
              if (typeof r.mimeType === 'string') mimeType = r.mimeType;
              else if (typeof r.contentType === 'string') mimeType = r.contentType;
              const b = r.buffer ?? r.data ?? r.bytes ?? r.content;
              if (Buffer.isBuffer(b)) {
                buf = b;
              } else if (b instanceof Uint8Array) {
                buf = Buffer.from(b);
              } else if (typeof b === 'string') {
                const isBase64 =
                  Boolean(r.base64) ||
                  r.encoding === 'base64' ||
                  (r.binary === true && !mimeType.startsWith('text/') && !mimeType.includes('json'));
                buf = Buffer.from(b, isBase64 ? 'base64' : 'utf8');
              } else {
                throw Object.assign(new Error('Artifact not found'), { statusCode: 404 });
              }
            }
            res.writeHead(200, {
              'Content-Type': mimeType || 'application/octet-stream',
              'Content-Length': String(buf.length),
              'Cache-Control': 'private, max-age=60',
              ...SECURITY_HEADERS,
              ...this.getCorsHeaders(req),
            });
            res.end(buf);
            return;
          }
          if (typeof watcher.readSessionArtifact !== 'function') {
            throw Object.assign(new Error('Artifact not found'), { statusCode: 404 });
          }
          const revisionId = url.searchParams.get('revisionId') || undefined;
          const data = await watcher.readSessionArtifact(
            sessionId,
            artPath,
            revisionId ? { revisionId } : undefined,
          );
          if (!data) throw Object.assign(new Error('Artifact not found'), { statusCode: 404 });
          this.sendJson(res, 200, data, req);
          return;
        }
      }

      // 12) Single Session GET / PATCH / DELETE
      const sessIdMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
      if (sessIdMatch) {
        const sessionId = safeDecode(sessIdMatch[1]);
        if (method === 'GET') {
          const session = await this.gateway.followSession(sessionId);
          if (!session) throw Object.assign(new Error(`Session not found: ${sessionId}`), { statusCode: 404 });
          this.sendJson(res, 200, { session }, req);
          return;
        }
        if (method === 'PATCH') {
          const body = (await this.readBodyJson(req)) as unknown as UpdateSessionRequest;
          const session = await this.gateway.updateSession(sessionId, body);
          this.sendJson(res, 200, { session }, req);
          return;
        }
        if (method === 'DELETE') {
          const archiveOnly = url.searchParams.get('archive') === '1';
          const gw = this.gateway as any;
          let result: unknown;
          if (typeof gw.deleteSession === 'function') {
            result = await gw.deleteSession(sessionId, { archiveOnly });
          } else {
            await this.gateway.updateSession(sessionId, { archived: true });
            result = { ok: true, sessionId, archived: true, deleted: false };
          }
          const extra = result && typeof result === 'object' ? (result as Record<string, unknown>) : {};
          this.sendJson(res, 200, { ok: true, ...extra }, req);
          return;
        }
      }

      // 13) Workbench & Ecosystem Routes
      const handled = await handleWorkbenchEcoRoutes(this.buildEcoContext(), req, res, url);
      if (handled) return;

      this.sendJson(res, 404, { error: `Unknown API route: ${method} ${pathname}` }, req);
    } catch (err) {
      const status =
        typeof err === 'object' && err !== null && 'statusCode' in err && typeof (err as { statusCode?: unknown }).statusCode === 'number'
          ? (err as { statusCode: number }).statusCode
          : typeof err === 'object' && err !== null && 'status' in err && typeof (err as { status?: unknown }).status === 'number'
            ? (err as { status: number }).status
            : 500;
      const message = err instanceof Error ? err.message : String(err);
      if (status >= 500) {
        this.recordError(`${method} ${pathname}`, message);
      }
      this.sendJson(res, status, { error: message }, req);
    }
  }

  private serveStaticFile(pathname: string, res: http.ServerResponse): void {
    const webRoot = path.resolve(this.webDistDir);
    const clean = pathname === '/' ? '/index.html' : pathname;
    const candidate = path.resolve(webRoot, `.${clean}`);
    if (!candidate.startsWith(webRoot + path.sep) && candidate !== webRoot) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    let filePath = candidate;
    const existsAsFile = fs.existsSync(filePath) && !fs.statSync(filePath).isDirectory();
    if (!existsAsFile) {
      // Never turn missing asset requests into the SPA HTML: a service worker or
      // browser cache can otherwise poison hashed/static asset URLs.
      if (isStaticAssetRequest(pathname)) {
        res.writeHead(404, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
          ...SECURITY_HEADERS,
        });
        res.end('Not Found');
        return;
      }
      filePath = path.join(this.webDistDir, 'index.html');
    }
    if (!fs.existsSync(filePath)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('ENDLINK web bundle not built yet. Run: npm run build:web');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const mime = STATIC_MIME[ext] || 'application/octet-stream';
    const normalizedPath = clean.replace(/\\/g, '/');
    const isHashedAsset =
      normalizedPath.startsWith('/assets/') &&
      existsAsFile &&
      ext !== '.html' &&
      ext !== '.webmanifest';
    const cacheControl = isHashedAsset
      ? 'public, max-age=31536000, immutable'
      : 'no-store, no-cache, must-revalidate';
    res.writeHead(200, {
      'Content-Type': mime,
      'Cache-Control': cacheControl,
      ...SECURITY_HEADERS,
    });
    fs.createReadStream(filePath).pipe(res);
  }
}
