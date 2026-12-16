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
  BootstrapPayload,
  BroadcastWsEvent,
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
    this.gateway.setHooks({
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
            title: `需要审批 · ${approval.hostName}`,
            body: approval.command || approval.title,
            sessionId: approval.sessionId,
            approvalId: approval.id,
            kind: 'approval',
          });
        }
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
        const settings = this.store.getSettings();
        if (settings.pushEnabled && settings.pushOnComplete) {
          void this.pushService.sendToAll({
            title: `任务完成 · ${session.title}`,
            body: `${session.hostName} · ${session.workspace}`,
            sessionId: session.id,
            kind: 'complete',
          });
        }
      },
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
      if (k === 'dsh_mobile_ticket' || k === 'agy_mobile_ticket') {
        cookieTicket = decodeURIComponent(rest.join('='));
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
          title: 'DSH Mobile 测试通知',
          body: '推送通道连接正常',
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
        const host: HostConfig = {
          id,
          name,
          kind:
            body.kind === 'local' ||
            body.kind === 'ssh' ||
            body.kind === 'dsh-direct' ||
            body.kind === 'dsh-relay' ||
            body.kind === 'dsh-peer' ||
            body.kind === 'ssh-tunnel'
              ? body.kind
              : body.relayToken
                ? 'dsh-relay'
                : 'dsh-direct',
          platform: body.platform === 'darwin' ? 'darwin' : 'linux',
          ...(typeof body.dshUrl === 'string' && body.dshUrl.trim() ? { dshUrl: body.dshUrl.trim() } : {}),
          ...(typeof body.authMode === 'string' ? { authMode: body.authMode as HostConfig['authMode'] } : {}),
          ...(typeof body.launchToken === 'string' && body.launchToken.trim()
            ? { launchToken: body.launchToken.trim() }
            : {}),
          ...(typeof body.relayToken === 'string' && body.relayToken.trim()
            ? { relayToken: body.relayToken.trim() }
            : {}),
          ...(typeof body.sshHost === 'string' && body.sshHost.trim() ? { sshHost: body.sshHost.trim() } : {}),
          ...(typeof body.fallbackSshHost === 'string' && body.fallbackSshHost.trim()
            ? { fallbackSshHost: body.fallbackSshHost.trim() }
            : {}),
          ...(typeof body.sshPort === 'number' ? { sshPort: body.sshPort } : {}),
          ...(typeof body.sshUser === 'string' && body.sshUser.trim() ? { sshUser: body.sshUser.trim() } : {}),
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
          const updated: HostConfig = {
            ...existing,
            ...(typeof body.name === 'string' && body.name.trim() ? { name: body.name.trim() } : {}),
            ...(typeof body.dshUrl === 'string' ? { dshUrl: body.dshUrl.trim() || undefined } : {}),
            ...(typeof body.authMode === 'string' ? { authMode: body.authMode as HostConfig['authMode'] } : {}),
            ...(typeof body.launchToken === 'string' ? { launchToken: body.launchToken.trim() || undefined } : {}),
            ...(typeof body.relayToken === 'string' ? { relayToken: body.relayToken.trim() || undefined } : {}),
            ...(typeof body.sshHost === 'string' ? { sshHost: body.sshHost.trim() || undefined } : {}),
            ...(typeof body.fallbackSshHost === 'string'
              ? { fallbackSshHost: body.fallbackSshHost.trim() || undefined }
              : {}),
            ...(Array.isArray(body.defaultWorkspaces)
              ? { defaultWorkspaces: body.defaultWorkspaces.map(String).filter(Boolean) }
              : {}),
          };
          const hosts = this.store.upsertHost(updated);
          this.gateway.disconnectHost(hostId);
          if (updated.dshUrl) {
            void this.gateway.probeAndConnectHost(updated).catch(() => undefined);
          }
          this.sendJson(res, 200, { host: updated, hosts, hostStates: this.gateway.getAllHostStates() }, req);
          return;
        }
        if (method === 'DELETE') {
          this.gateway.disconnectHost(hostId);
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
        const result = await this.gateway.resolveApproval(approvalId, decision, optionId);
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
          const beforeSeq = url.searchParams.get('beforeSeq')
            ? Number.parseInt(url.searchParams.get('beforeSeq')!, 10)
            : undefined;
          const limit = Number.parseInt(url.searchParams.get('limit') || '60', 10) || 60;
          const page = await this.sessionSync.getSessionMessagesPage(sessionId, { beforeSeq, limit });
          this.sendJson(
            res,
            200,
            { messages: page.messages, total: page.messages.length, hasMore: page.hasMore, nextBeforeSeq: page.nextBeforeSeq },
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
          await this.gateway.sendPrompt(sessionId, body);
          this.sendJson(res, 200, { ok: true, session: this.gateway.getSession(sessionId) }, req);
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
            });
            this.sendJson(res, 200, { queuedMessages: this.gateway.getSessionQueue(sessionId) }, req);
            return;
          }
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
            await this.gateway.updateQueuedMessage(sessionId, qid, { kind: 'edit', text: String(body.text || '') });
            this.sendJson(res, 200, { queuedMessages: this.gateway.getSessionQueue(sessionId) }, req);
            return;
          }
          if (method === 'DELETE') {
            await this.gateway.updateQueuedMessage(sessionId, qid, { kind: 'remove' });
            this.sendJson(res, 200, { queuedMessages: this.gateway.getSessionQueue(sessionId) }, req);
            return;
          }
        }

        // Side questions (/btw)
        if (sub === 'side-questions' && method === 'POST') {
          const body = await this.readBodyJson(req);
          const thread = await this.gateway.askSideQuestion(sessionId, String(body.question || ''), {
            anchorMessageId: typeof body.anchorMessageId === 'string' ? body.anchorMessageId : undefined,
            anchorQuote: typeof body.anchorQuote === 'string' ? body.anchorQuote : undefined,
          });
          this.sendJson(res, 200, { thread }, req);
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
        const artNameMatch = sub.match(/^artifacts\/(.+)$/);
        if (artNameMatch && method === 'GET') {
          const artPath = safeDecode(artNameMatch[1]);
          const data = await this.opts.artifactWatcher.readSessionArtifact(sessionId, artPath);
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
          await this.gateway.updateSession(sessionId, { archived: true });
          this.sendJson(res, 200, { ok: true }, req);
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
    const clean = pathname === '/' ? '/index.html' : pathname;
    const candidate = path.resolve(this.webDistDir, `.${clean}`);
    if (!candidate.startsWith(path.resolve(this.webDistDir))) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    let filePath = candidate;
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(this.webDistDir, 'index.html');
    }
    if (!fs.existsSync(filePath)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('DSH Mobile web bundle not built yet. Run: npm run build:web');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const mime = STATIC_MIME[ext] || 'application/octet-stream';
    const isHtml = ext === '.html';
    res.writeHead(200, {
      'Content-Type': mime,
      'Cache-Control': isHtml ? 'no-cache' : 'public, max-age=31536000, immutable',
      ...SECURITY_HEADERS,
    });
    fs.createReadStream(filePath).pipe(res);
  }
}
