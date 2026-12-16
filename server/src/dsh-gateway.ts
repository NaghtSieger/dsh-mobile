import crypto from 'node:crypto';
import type {
  A2UICardData,
  ApprovalRequest,
  AskQuestionItem,
  AskQuestionPayload,
  BgTaskItem,
  ChatMessage,
  CreateSessionRequest,
  DshAuthMode,
  DshAuthState,
  DshPairRequest,
  DshPairResult,
  ForkSessionRequest,
  GoalSnapshot,
  HostCapabilities,
  HostConfig,
  HostRuntimeState,
  PeerHostBadge,
  PlanModeState,
  PlanStep,
  QueuedMessage,
  SendPromptRequest,
  SideQuestionThread,
  SubagentTreeState,
  TodoItem,
  UnifiedSession,
  UpdateSessionRequest,
} from '../../shared/types.js';
import {
  claimRelayPairingCode,
  exchangeDirectLaunchToken,
  parseDshPeerPairingPayload,
} from './dsh-auth.js';
import {
  createSessionFoldState,
  extractPlanReviewFromQuestion,
  foldHistoryRecordsToMessages,
  foldSessionEventIntoState,
  foldStreamChunkIntoAttempt,
  type DshSessionHistoryRecord,
  type DshSessionWireEvent,
  type SessionFoldState,
} from './dsh-event-folder.js';
import { DshMuxClient, type LogicalStreamHandle } from './dsh-mux-client.js';
import {
  decodePeerCompositeId,
  makeUnifiedSessionId,
  parseUnifiedSessionId,
} from './dsh-peer-ids.js';
import { DshRpcClient, type RpcResult } from './dsh-rpc-client.js';
import type { HostExecutor } from './ssh-exec.js';
import type { MobileStore } from './store.js';

export interface DshGatewayHooks {
  onHostState?: (state: HostRuntimeState) => void;
  onSessionUpsert?: (session: UnifiedSession) => void;
  onSessionRemove?: (sessionId: string) => void;
  onSessionDelta?: (
    sessionId: string,
    messageId: string,
    delta: { textDelta?: string; thinkingDelta?: string },
  ) => void;
  onApprovalRequired?: (approval: ApprovalRequest) => void;
  onApprovalResolved?: (approvalId: string, sessionId: string, state: ApprovalRequest['state']) => void;
  onQueueUpdated?: (sessionId: string, queue: QueuedMessage[]) => void;
  onTasksUpdated?: (sessionId: string, tasks: BgTaskItem[]) => void;
  onGoalUpdated?: (sessionId: string, goal: GoalSnapshot | null) => void;
  onPlanModeUpdated?: (sessionId: string, planMode: PlanModeState | null) => void;
  onTodosUpdated?: (sessionId: string, todos: TodoItem[]) => void;
  onA2uiSurfaceUpdated?: (sessionId: string, card: A2UICardData) => void;
  onSubagentsUpdated?: (sessionId: string, subagents: SubagentTreeState) => void;
  onSideQuestionUpsert?: (sessionId: string, thread: SideQuestionThread) => void;
  onWorkspaceChanged?: (hostId: string) => void;
  onScheduleChanged?: (hostId: string, event: unknown) => void;
  onTurnCompleted?: (session: UnifiedSession) => void;
}

interface WorkspaceRegistryState {
  workspaces: Map<string, { workspaceId: string; path: string; title: string; sessionIds: string[] }>;
  workspaceOrder: string[];
  archivedSessionIds: Set<string>;
  pinnedSessionIds: string[];
}

interface HostConnectionContext {
  host: HostConfig;
  rpc: DshRpcClient;
  mux: DshMuxClient | null;
  eventsStream: LogicalStreamHandle | null;
  controlStream: LogicalStreamHandle | null;
  workspaceStream: LogicalStreamHandle | null;
  clientId: string | null;
  hostHome?: string;
  cookie?: string;
  state: HostRuntimeState;
  workspaceRegistry: WorkspaceRegistryState;
  reconnectTimer: NodeJS.Timeout | null;
  reconnectAttempt: number;
  connectingPromise: Promise<HostConnectionContext> | null;
}

interface ActiveSessionFollow {
  sessionId: string;
  hostId: string;
  rawId: string;
  stream: LogicalStreamHandle;
  fold: SessionFoldState;
  cursor: number;
  hasMore: boolean;
}

interface PendingWaterfall {
  kind: 'approval' | 'question';
  hostId: string;
  sessionId: string;
  rawSessionId: string;
  eventId: string;
  clientId: string;
  approval?: ApprovalRequest;
  question?: AskQuestionPayload;
}

export class DshGatewayManager {
  private readonly connections = new Map<string, HostConnectionContext>();
  private readonly sessions = new Map<string, UnifiedSession>();
  private readonly follows = new Map<string, ActiveSessionFollow>();
  private readonly pendingWaterfalls = new Map<string, PendingWaterfall>();
  private readonly pendingApprovals = new Map<string, ApprovalRequest>();
  private readonly pendingQuestions = new Map<string, AskQuestionPayload>();
  private readonly sessionBgTasks = new Map<string, BgTaskItem[]>();
  private readonly sessionQueues = new Map<string, QueuedMessage[]>();
  private readonly sessionSubagents = new Map<string, SubagentTreeState>();
  private hooks: DshGatewayHooks = {};
  private shutDown = false;

  constructor(
    private readonly store: MobileStore,
    private readonly executor: HostExecutor,
    hooks?: DshGatewayHooks,
  ) {
    if (hooks) this.hooks = hooks;
  }

  setHooks(hooks: DshGatewayHooks): void {
    this.hooks = hooks;
  }

  getHostState(hostId: string): HostRuntimeState | undefined {
    return this.connections.get(hostId)?.state;
  }

  getAllHostStates(): HostRuntimeState[] {
    return this.store.getHosts().map((h) => {
      const existing = this.connections.get(h.id)?.state;
      if (existing) return existing;
      return {
        hostId: h.id,
        reachability: 'unknown',
        activeRoute: h.dshUrl || h.sshHost || 'unconfigured',
        latencyMs: null,
        dshAuthState: h.dshUrl ? 'unknown' : 'token_required',
        acpAuthState: h.dshUrl ? 'unknown' : 'token_required',
        checkedAt: new Date().toISOString(),
      };
    });
  }

  getWorkspaceRegistry(hostId: string): WorkspaceRegistryState | undefined {
    return this.connections.get(hostId)?.workspaceRegistry;
  }

  getSessions(): UnifiedSession[] {
    return [...this.sessions.values()].sort(
      (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
    );
  }

  getSession(sessionId: string): UnifiedSession | undefined {
    return this.sessions.get(sessionId);
  }

  getPendingApprovals(): ApprovalRequest[] {
    return [...this.pendingApprovals.values()].filter((a) => a.state === 'pending');
  }

  getPendingQuestions(sessionId?: string): AskQuestionPayload[] {
    const all = [...this.pendingQuestions.values()].filter((q) => q.state === 'pending');
    if (!sessionId) return all;
    const wf = [...this.pendingWaterfalls.values()].filter(
      (w) => w.kind === 'question' && w.sessionId === sessionId && w.question?.state === 'pending',
    );
    return wf.map((w) => w.question!).filter(Boolean);
  }

  getSessionQueue(sessionId: string): QueuedMessage[] {
    return this.sessionQueues.get(sessionId) ?? this.store.getSessionQueue(sessionId);
  }

  getSessionBgTasks(sessionId: string): BgTaskItem[] {
    return this.sessionBgTasks.get(sessionId) ?? [];
  }

  getSessionSubagents(sessionId: string): SubagentTreeState | undefined {
    return this.sessionSubagents.get(sessionId);
  }

  getSideQuestions(sessionId: string): SideQuestionThread[] {
    return this.store.getSessionSideQuestions(sessionId);
  }

  /**
   * Return an authenticated `DshRpcClient` for a host (optionally scoped to a peerHostId).
   */
  async getRpcClient(hostId: string, peerHostId?: string): Promise<DshRpcClient> {
    const ctx = await this.ensureHostConnection(hostId);
    return peerHostId ? ctx.rpc.forPeer(peerHostId) : ctx.rpc;
  }

  getMuxClient(hostId: string): DshMuxClient | null {
    return this.connections.get(hostId)?.mux ?? null;
  }

  isHostConnected(hostId: string): boolean {
    const ctx = this.connections.get(hostId);
    return Boolean(ctx && ctx.state.reachability === 'online' && ctx.state.dshAuthState === 'ready');
  }

  private getOrCreateContext(host: HostConfig): HostConnectionContext {
    let ctx = this.connections.get(host.id);
    if (ctx) {
      ctx.host = host;
      return ctx;
    }
    const baseUrl = (host.dshUrl || 'http://127.0.0.1:3080').replace(/\/+$/, '');
    const authorization = host.relayToken ? `Bearer ${host.relayToken}` : undefined;
    const rpc = new DshRpcClient({ baseUrl, authorization });
    ctx = {
      host,
      rpc,
      mux: null,
      eventsStream: null,
      controlStream: null,
      workspaceStream: null,
      clientId: null,
      state: {
        hostId: host.id,
        reachability: 'unknown',
        activeRoute: baseUrl,
        latencyMs: null,
        dshAuthState: 'unknown',
        acpAuthState: 'unknown',
        capabilities: {},
        checkedAt: new Date().toISOString(),
      },
      workspaceRegistry: {
        workspaces: new Map(),
        workspaceOrder: [],
        archivedSessionIds: new Set(),
        pinnedSessionIds: [],
      },
      reconnectTimer: null,
      reconnectAttempt: 0,
      connectingPromise: null,
    };
    this.connections.set(host.id, ctx);
    return ctx;
  }

  private updateHostState(ctx: HostConnectionContext, patch: Partial<HostRuntimeState>): void {
    const nextAuth = patch.dshAuthState ?? ctx.state.dshAuthState;
    ctx.state = {
      ...ctx.state,
      ...patch,
      dshAuthState: nextAuth,
      acpAuthState: nextAuth,
      checkedAt: new Date().toISOString(),
    };
    this.hooks.onHostState?.(ctx.state);
  }

  /**
   * Pair or update a DSH host from a pasted launch URL, `dsh-peer://`, or relay pairing code.
   */
  async pairHost(req: DshPairRequest): Promise<DshPairResult> {
    const parsed = parseDshPeerPairingPayload(req.input, req.pairingCode);
    if (!parsed) {
      throw new Error('Unable to parse DSH pairing URL, token, or relay payload');
    }

    const mode: DshAuthMode = parsed.mode;
    let relayToken: string | undefined;
    let launchToken: string | undefined;

    if (mode === 'relay') {
      if (parsed.pairingCode) {
        const claimed = await claimRelayPairingCode(parsed.baseUrl, parsed.pairingCode);
        if (!claimed.ok) {
          throw new Error(claimed.message);
        }
        relayToken = claimed.token;
      } else if (parsed.token) {
        relayToken = parsed.token;
      } else {
        throw new Error('Relay pairing requires a pairing code or relay token');
      }
    } else {
      launchToken = parsed.token;
    }

    const hostId = (req.hostId?.trim() || parsed.hostId || `dsh-${crypto.randomBytes(3).toString('hex')}`).replace(
      /[^a-zA-Z0-9_-]/g,
      '-',
    );
    const existing = this.store.getHost(hostId);
    const host: HostConfig = {
      id: hostId,
      name: req.name?.trim() || existing?.name || parsed.label || hostId,
      kind: mode === 'relay' ? 'dsh-relay' : existing?.kind === 'local' ? 'local' : 'dsh-direct',
      platform: req.platform || existing?.platform || (process.platform === 'darwin' ? 'darwin' : 'linux'),
      dshUrl: parsed.baseUrl,
      authMode: mode,
      ...(launchToken ? { launchToken } : existing?.launchToken ? { launchToken: existing.launchToken } : {}),
      ...(relayToken ? { relayToken } : existing?.relayToken ? { relayToken: existing.relayToken } : {}),
      ...(parsed.spkiPin ? { spkiPin: parsed.spkiPin } : {}),
      ...(req.sshHost?.trim() ? { sshHost: req.sshHost.trim() } : existing?.sshHost ? { sshHost: existing.sshHost } : {}),
      ...(existing?.fallbackSshHost ? { fallbackSshHost: existing.fallbackSshHost } : {}),
      defaultWorkspaces: existing?.defaultWorkspaces ?? [],
    };

    this.store.upsertHost(host);
    this.disconnectHost(host.id);
    const state = await this.probeAndConnectHost(host);
    return {
      ok: state.reachability === 'online' && state.dshAuthState === 'ready',
      host,
      state,
      mode,
    };
  }

  async ensureHostConnection(hostId: string): Promise<HostConnectionContext> {
    const host = this.store.getHost(hostId);
    if (!host) {
      throw new Error(`Host not found: ${hostId}`);
    }
    const ctx = this.getOrCreateContext(host);
    if (ctx.state.reachability === 'online' && ctx.state.dshAuthState === 'ready' && ctx.mux?.isOpen()) {
      return ctx;
    }
    if (ctx.connectingPromise) return ctx.connectingPromise;
    ctx.connectingPromise = this.connectHostInternal(ctx).finally(() => {
      ctx.connectingPromise = null;
    });
    return ctx.connectingPromise;
  }

  async probeAndConnectHost(host: HostConfig): Promise<HostRuntimeState> {
    const ctx = this.getOrCreateContext(host);
    try {
      await this.ensureHostConnection(host.id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.updateHostState(ctx, {
        reachability: 'offline',
        dshAuthState: ctx.state.dshAuthState === 'cookie_expired' ? 'cookie_expired' : 'error',
        lastError: msg,
        muxConnected: false,
      });
    }
    return ctx.state;
  }

  async reconnectHost(hostId: string): Promise<HostRuntimeState> {
    const host = this.store.getHost(hostId);
    if (!host) throw new Error(`Host not found: ${hostId}`);
    this.disconnectHost(hostId);
    return this.probeAndConnectHost(host);
  }

  disconnectHost(hostId: string): void {
    const ctx = this.connections.get(hostId);
    if (!ctx) return;
    if (ctx.reconnectTimer) {
      clearTimeout(ctx.reconnectTimer);
      ctx.reconnectTimer = null;
    }
    ctx.eventsStream?.cancel();
    ctx.controlStream?.cancel();
    ctx.workspaceStream?.cancel();
    ctx.eventsStream = null;
    ctx.controlStream = null;
    ctx.workspaceStream = null;
    ctx.mux?.close();
    ctx.mux = null;
    ctx.clientId = null;

    for (const [sid, follow] of this.follows.entries()) {
      if (follow.hostId === hostId) {
        follow.stream.cancel();
        this.follows.delete(sid);
      }
    }
  }

  removeHost(hostId: string): void {
    this.disconnectHost(hostId);
    this.connections.delete(hostId);
    for (const [sid, sess] of [...this.sessions.entries()]) {
      if (sess.hostId === hostId) {
        this.sessions.delete(sid);
        this.sessionBgTasks.delete(sid);
        this.sessionQueues.delete(sid);
        this.sessionSubagents.delete(sid);
        this.hooks.onSessionRemove?.(sid);
      }
    }
    for (const [aid, ap] of [...this.pendingApprovals.entries()]) {
      if (ap.hostId === hostId) {
        this.pendingApprovals.delete(aid);
        this.hooks.onApprovalResolved?.(aid, ap.sessionId, 'cancelled');
      }
    }
    for (const [wid, wf] of [...this.pendingWaterfalls.entries()]) {
      if (wf.hostId === hostId) {
        this.pendingWaterfalls.delete(wid);
        if (wf.question) this.pendingQuestions.delete(wf.question.id);
      }
    }
  }

  shutdownAll(): void {
    this.shutDown = true;
    for (const hostId of [...this.connections.keys()]) {
      this.disconnectHost(hostId);
    }
    this.connections.clear();
  }

  private async connectHostInternal(ctx: HostConnectionContext): Promise<HostConnectionContext> {
    const host = ctx.host;
    if (!host.dshUrl) {
      this.updateHostState(ctx, {
        reachability: 'offline',
        dshAuthState: 'token_required',
        lastError: 'DSH URL not configured — paste a `dsh web` launch URL or relay code in Hosts',
        muxConnected: false,
      });
      return ctx;
    }

    const baseUrl = host.dshUrl.replace(/\/+$/, '');
    const start = Date.now();
    const authMode = host.authMode ?? (host.relayToken ? 'relay' : 'direct');
    const isGatewayBearer = authMode === 'relay' || authMode === 'peer';
    const gatewayHeaders = isGatewayBearer ? { 'X-DSH-Gateway-Scope': 'local' } : undefined;
    let effectiveBearer: string | undefined;

    // Prepare credentials
    if (isGatewayBearer) {
      const tok = host.relayToken || host.launchToken;
      if (!tok) {
        this.updateHostState(ctx, {
          reachability: 'offline',
          dshAuthState: 'relay_unpaired',
          lastError: 'Relay host is unpaired',
          muxConnected: false,
        });
        return ctx;
      }
      effectiveBearer = tok;
      ctx.rpc = new DshRpcClient({
        baseUrl,
        authorization: `Bearer ${tok}`,
        extraHeaders: gatewayHeaders,
      });
    } else {
      ctx.rpc = new DshRpcClient({ baseUrl, cookie: ctx.cookie });
      if (!ctx.cookie && host.launchToken) {
        const ex = await exchangeDirectLaunchToken(baseUrl, host.launchToken);
        if (ex.ok) {
          ctx.cookie = ex.cookie;
          ctx.rpc.updateCredentials({ cookie: ex.cookie });
        } else if (ex.kind === 'refused') {
          // Fallback: host may be a `:58942` standard gateway that expects Bearer auth directly
          effectiveBearer = host.launchToken;
          ctx.rpc = new DshRpcClient({
            baseUrl,
            authorization: `Bearer ${host.launchToken}`,
            extraHeaders: { 'X-DSH-Gateway-Scope': 'local' },
          });
        } else {
          this.updateHostState(ctx, {
            reachability: 'offline',
            activeRoute: baseUrl,
            latencyMs: null,
            dshAuthState: 'offline',
            lastError: ex.message,
            muxConnected: false,
          });
          return ctx;
        }
      }
    }

    // Verify RPC liveness with `session/list`
    let probeRes = await ctx.rpc.call<{ sessions?: unknown[]; items?: unknown[] }>('session/list', {
      _request: {},
    });

    // Single automatic cookie refresh on 401 if we hold a launchToken
    if (!probeRes.ok && probeRes.error.code === 'unauthenticated' && authMode === 'direct' && host.launchToken) {
      const ex = await exchangeDirectLaunchToken(baseUrl, host.launchToken);
      if (ex.ok) {
        ctx.cookie = ex.cookie;
        ctx.rpc.updateCredentials({ cookie: ex.cookie });
        probeRes = await ctx.rpc.call<{ sessions?: unknown[]; items?: unknown[] }>('session/list', {
          _request: {},
        });
      }
    }

    const latencyMs = Date.now() - start;

    if (!probeRes.ok) {
      const isAuthErr = probeRes.error.code === 'unauthenticated' || probeRes.error.code === 'forbidden';
      const dshAuthState: DshAuthState = isAuthErr
        ? authMode === 'relay'
          ? 'relay_unpaired'
          : host.launchToken
            ? 'cookie_expired'
            : 'token_required'
        : 'offline';
      this.updateHostState(ctx, {
        reachability: isAuthErr ? 'online' : 'offline',
        activeRoute: baseUrl,
        latencyMs: isAuthErr ? latencyMs : null,
        dshAuthState,
        lastError: probeRes.error.message,
        muxConnected: false,
      });
      return ctx;
    }

    // Open /api/remote.mux
    ctx.mux?.close();
    const mux = new DshMuxClient({
      baseUrl,
      cookie: ctx.cookie,
      authorization: effectiveBearer ? `Bearer ${effectiveBearer}` : undefined,
      extraHeaders: effectiveBearer ? { 'X-DSH-Gateway-Scope': 'local' } : undefined,
      onSocketClose: () => {
        if (this.shutDown) return;
        this.updateHostState(ctx, { muxConnected: false });
        this.scheduleReconnect(ctx);
      },
    });

    try {
      await mux.start();
    } catch (err) {
      this.updateHostState(ctx, {
        reachability: 'online',
        activeRoute: baseUrl,
        latencyMs,
        dshAuthState: 'ready',
        muxConnected: false,
        lastError: `RPC ok, mux connect failed: ${err instanceof Error ? err.message : String(err)}`,
      });
      return ctx;
    }

    ctx.mux = mux;
    ctx.reconnectAttempt = 0;

    // 1) Open `$events` stream (liveness + waterfalls)
    ctx.eventsStream = mux.openEventsStream({
      onItem: (frame) => this.handleRemoteEventFrame(ctx, frame),
      onError: () => {
        this.updateHostState(ctx, { muxConnected: false });
      },
    });

    // 2) Open `workspace/follow` stream
    ctx.workspaceStream = mux.openStream(
      'workspace/follow',
      {},
      {
        onItem: (frame) => this.handleWorkspaceFollowFrame(ctx, frame),
      },
    );

    // 3) Open `session/control` stream (queues, jobs, projections)
    ctx.controlStream = mux.openStream(
      'session/control',
      {},
      {
        onItem: (frame) => this.handleSessionControlFrame(ctx, frame),
      },
    );

    // Light capability probe in background (non-blocking)
    void this.probeCapabilities(ctx);

    this.updateHostState(ctx, {
      reachability: 'online',
      activeRoute: baseUrl,
      latencyMs,
      dshAuthState: 'ready',
      muxConnected: true,
      lastError: undefined,
    });

    // Seed initial sessions from probeRes
    const rawList = Array.isArray(probeRes.value?.sessions)
      ? probeRes.value.sessions
      : Array.isArray(probeRes.value?.items)
        ? probeRes.value.items
        : [];
    this.ingestSessionSummaries(ctx, rawList);

    return ctx;
  }

  private scheduleReconnect(ctx: HostConnectionContext): void {
    if (this.shutDown || ctx.reconnectTimer) return;
    ctx.reconnectAttempt += 1;
    const delayMs = Math.min(30_000, 1500 * Math.pow(1.6, Math.min(ctx.reconnectAttempt, 8)));
    ctx.reconnectTimer = setTimeout(() => {
      ctx.reconnectTimer = null;
      if (this.shutDown) return;
      void this.ensureHostConnection(ctx.host.id).catch(() => undefined);
    }, delayMs);
  }

  private async probeCapabilities(ctx: HostConnectionContext): Promise<void> {
    const caps: HostCapabilities = { ...(ctx.state.capabilities ?? {}) };
    const checks: Array<[keyof HostCapabilities, string, Record<string, unknown>]> = [
      ['schedule', 'schedule/catalog', {}],
      ['pluginManager', 'pluginManager/listBundles', {}],
      ['pluginMarket', 'pluginMarket/listIndexes', {}],
      ['agentPresets', 'agentPresets/list', {}],
      ['permissions', 'permissionPresets/catalog', {}],
      ['settings', 'settings/describe', {}],
      ['account', 'account/getState', {}],
    ];
    await Promise.all(
      checks.map(async ([key, ep, args]) => {
        const res = await ctx.rpc.call(ep, args);
        caps[key] = res.ok || res.error.code !== 'capability-unavailable';
      }),
    );
    caps.goals = true;
    caps.subagents = true;
    caps.workspaceFiles = true;
    caps.terminal = true;
    caps.a2ui = true;
    this.updateHostState(ctx, { capabilities: caps });
  }

  private handleRemoteEventFrame(ctx: HostConnectionContext, raw: unknown): void {
    if (!raw || typeof raw !== 'object') return;
    const frame = raw as Record<string, unknown>;
    const type = typeof frame.type === 'string' ? frame.type : '';

    if (type === 'ready') {
      ctx.clientId = typeof frame.clientId === 'string' ? frame.clientId : null;
      const hostObj = frame.host as Record<string, unknown> | undefined;
      if (hostObj && typeof hostObj.home === 'string') {
        ctx.hostHome = hostObj.home;
        this.executor.setCachedRemoteHome(ctx.host.id, hostObj.home);
        this.updateHostState(ctx, { hostHome: hostObj.home, remoteHome: hostObj.home });
      }
      return;
    }

    if (type === 'waterfall') {
      this.handleWaterfallFrame(ctx, frame);
      return;
    }

    if (type === 'cancel') {
      const eventId = typeof frame.eventId === 'string' ? frame.eventId : '';
      if (!eventId) return;
      const wf = this.pendingWaterfalls.get(eventId);
      if (wf) {
        this.pendingWaterfalls.delete(eventId);
        if (wf.kind === 'approval' && wf.approval) {
          wf.approval.state = 'cancelled';
          this.pendingApprovals.delete(wf.approval.id);
          this.hooks.onApprovalResolved?.(wf.approval.id, wf.sessionId, 'cancelled');
        } else if (wf.kind === 'question' && wf.question) {
          wf.question.state = 'dismissed';
          this.pendingQuestions.delete(wf.question.id);
        }
      }
      return;
    }

    if (type === 'emit') {
      const eventName = typeof frame.event === 'string' ? frame.event : '';
      const args = Array.isArray(frame.args) ? frame.args : [];
      if (eventName === 'api-session/removed' && typeof args[0] === 'string') {
        const sid = makeUnifiedSessionId(ctx.host.id, args[0]);
        this.sessions.delete(sid);
        this.unfollowSession(sid);
        this.hooks.onSessionRemove?.(sid);
      } else if (eventName === 'api-session/status' && typeof args[0] === 'string') {
        const sid = makeUnifiedSessionId(ctx.host.id, args[0]);
        const sess = this.sessions.get(sid);
        const statusArg = args[1] as Record<string, unknown> | undefined;
        if (sess && statusArg && typeof statusArg === 'object') {
          const wasRunning = sess.status === 'running';
          if (typeof statusArg.running === 'boolean') {
            sess.status = statusArg.running ? 'running' : 'idle';
          }
          if (typeof statusArg.unread === 'boolean') {
            sess.unread = statusArg.unread;
          }
          sess.updatedAt = new Date().toISOString();
          this.hooks.onSessionUpsert?.(sess);
          if (wasRunning && sess.status === 'idle') {
            this.hooks.onTurnCompleted?.(sess);
          }
        }
      } else if (eventName.startsWith('schedule/')) {
        this.hooks.onScheduleChanged?.(ctx.host.id, frame);
      }
    }
  }

  private handleWaterfallFrame(ctx: HostConnectionContext, frame: Record<string, unknown>): void {
    const eventName = typeof frame.event === 'string' ? frame.event : '';
    const eventId = typeof frame.eventId === 'string' ? frame.eventId : '';
    const rawAgentId = typeof frame.agentId === 'string' ? frame.agentId : '';
    const request = (frame.request ?? {}) as Record<string, unknown>;
    if (!eventId || !ctx.clientId) return;

    const sessionId = makeUnifiedSessionId(ctx.host.id, rawAgentId);
    const session = this.sessions.get(sessionId);

    if (eventName === 'approval/request') {
      const toolName = String(request.toolName ?? 'command');
      const displayReason = request.displayReason as Record<string, string> | undefined;
      const reason =
        displayReason?.zh || displayReason?.en || (typeof request.reason === 'string' ? request.reason : '');
      const approval: ApprovalRequest = {
        id: eventId,
        eventId,
        clientId: ctx.clientId,
        sessionId,
        hostId: ctx.host.id,
        hostName: ctx.host.name,
        title: `${toolName} 需要授权`,
        toolName,
        command: reason || toolName,
        cwd: session?.workspace || '',
        toolCallId: typeof request.callId === 'string' ? request.callId : undefined,
        reason,
        rawInput: request,
        options: [
          { optionId: 'allowed-once', name: '允许本次', kind: 'allow_once' },
          { optionId: 'rejected', name: '拒绝', kind: 'reject_once' },
        ],
        state: 'pending',
        createdAt: new Date().toISOString(),
      };
      this.pendingApprovals.set(approval.id, approval);
      this.pendingWaterfalls.set(eventId, {
        kind: 'approval',
        hostId: ctx.host.id,
        sessionId,
        rawSessionId: rawAgentId,
        eventId,
        clientId: ctx.clientId,
        approval,
      });
      if (session) {
        session.status = 'approval';
        this.hooks.onSessionUpsert?.(session);
      }
      this.hooks.onApprovalRequired?.(approval);
      return;
    }

    if (eventName === 'user-questions/request') {
      const rawQuestions = Array.isArray(request.questions) ? request.questions : [];
      const items: AskQuestionItem[] = rawQuestions.map((qRaw, idx) => {
        const q = (qRaw ?? {}) as Record<string, unknown>;
        const opts = Array.isArray(q.options)
          ? q.options.map((oRaw, oIdx) => {
              const o = (oRaw ?? {}) as Record<string, unknown>;
              return {
                id: String(o.label ?? `opt-${oIdx}`),
                label: String(o.label ?? `Option ${oIdx + 1}`),
                description: typeof o.description === 'string' ? o.description : undefined,
              };
            })
          : [];
        return {
          id: typeof q.id === 'string' ? q.id : `q-${idx}`,
          prompt: String(q.question ?? q.header ?? '请回答'),
          question: String(q.question ?? q.header ?? ''),
          multiple: Boolean(q.multiSelect),
          isMultiSelect: Boolean(q.multiSelect),
          allowWriteIn: q.allowCustom !== false,
          options: opts,
        };
      });
      const firstRaw = (rawQuestions[0] ?? {}) as Record<string, unknown>;
      const planReview = extractPlanReviewFromQuestion(firstRaw) ?? undefined;
      const first = items[0];
      const payload: AskQuestionPayload = {
        id: eventId,
        eventId,
        prompt: first?.prompt || '代理正在等待你的回复',
        question: first?.question,
        multiple: first?.multiple,
        allowWriteIn: first?.allowWriteIn ?? true,
        options: first?.options ?? [],
        questions: items,
        planReview,
        state: 'pending',
      };
      this.pendingQuestions.set(payload.id, payload);
      this.pendingWaterfalls.set(eventId, {
        kind: 'question',
        hostId: ctx.host.id,
        sessionId,
        rawSessionId: rawAgentId,
        eventId,
        clientId: ctx.clientId,
        question: payload,
      });
      if (session) {
        const lastMsg = session.messages[session.messages.length - 1];
        if (lastMsg && lastMsg.role === 'assistant') {
          lastMsg.askQuestion = payload;
        } else {
          session.messages.push({
            id: `ask-${eventId}`,
            role: 'assistant',
            time: new Date().toTimeString().slice(0, 5),
            text: payload.prompt,
            askQuestion: payload,
          });
        }
        if (planReview) {
          session.planMode = {
            active: true,
            planMarkdown: planReview.planMarkdown,
            awaitingReview: true,
            updatedAt: new Date().toISOString(),
          };
          this.hooks.onPlanModeUpdated?.(sessionId, session.planMode);
        }
        this.hooks.onSessionUpsert?.(session);
      }
    }
  }

  private handleWorkspaceFollowFrame(ctx: HostConnectionContext, raw: unknown): void {
    if (!raw || typeof raw !== 'object') return;
    const frame = raw as Record<string, unknown>;
    const type = typeof frame.type === 'string' ? frame.type : '';
    const reg = ctx.workspaceRegistry;

    if (type === 'baseline' || type === 'replace') {
      const value = (frame.value && typeof frame.value === 'object' ? frame.value : frame) as Record<string, unknown>;
      const list = Array.isArray(value.workspaces)
        ? value.workspaces
        : Array.isArray(value.items)
          ? value.items
          : [];
      reg.workspaces.clear();
      const order: string[] = [];
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const w = item as Record<string, unknown>;
        const workspaceId = String(w.workspaceId ?? '');
        if (!workspaceId) continue;
        reg.workspaces.set(workspaceId, {
          workspaceId,
          path: String(w.path ?? ''),
          title: String(w.title ?? workspaceId),
          sessionIds: Array.isArray(w.sessionIds) ? w.sessionIds.map(String) : [],
        });
        order.push(workspaceId);
      }
      reg.workspaceOrder = Array.isArray(value.workspaceIds) ? value.workspaceIds.map(String) : order;
      reg.archivedSessionIds = new Set(
        Array.isArray(value.archivedSessionIds) ? value.archivedSessionIds.map(String) : [],
      );
      reg.pinnedSessionIds = Array.isArray(value.pinnedSessionIds) ? value.pinnedSessionIds.map(String) : [];
    } else if (type === 'upsert' && frame.workspace && typeof frame.workspace === 'object') {
      const w = frame.workspace as Record<string, unknown>;
      const workspaceId = String(w.workspaceId ?? '');
      if (workspaceId) {
        reg.workspaces.set(workspaceId, {
          workspaceId,
          path: String(w.path ?? ''),
          title: String(w.title ?? workspaceId),
          sessionIds: Array.isArray(w.sessionIds) ? w.sessionIds.map(String) : [],
        });
      }
    } else if (type === 'remove' && typeof frame.workspaceId === 'string') {
      reg.workspaces.delete(frame.workspaceId);
      reg.workspaceOrder = reg.workspaceOrder.filter((id) => id !== frame.workspaceId);
    } else if (type === 'order' && Array.isArray(frame.workspaceIds)) {
      reg.workspaceOrder = frame.workspaceIds.map(String);
    } else if (type === 'archived' && Array.isArray(frame.archivedSessionIds)) {
      reg.archivedSessionIds = new Set(frame.archivedSessionIds.map(String));
    } else if (type === 'pinned' && Array.isArray(frame.pinnedSessionIds)) {
      reg.pinnedSessionIds = frame.pinnedSessionIds.map(String);
    }

    // Reconcile existing sessions with workspace registry state
    for (const sess of this.sessions.values()) {
      if (sess.hostId !== ctx.host.id) continue;
      sess.archived = reg.archivedSessionIds.has(sess.rawId);
      sess.pinned = reg.pinnedSessionIds.includes(sess.rawId);
      for (const ws of reg.workspaces.values()) {
        if (ws.sessionIds.includes(sess.rawId)) {
          sess.workspaceId = ws.workspaceId;
          if (!sess.workspace && ws.path) sess.workspace = ws.path;
        }
      }
    }
    this.hooks.onWorkspaceChanged?.(ctx.host.id);
  }

  private handleSessionControlFrame(ctx: HostConnectionContext, raw: unknown): void {
    if (!raw || typeof raw !== 'object') return;
    const frame = raw as Record<string, unknown>;
    const type = typeof frame.type === 'string' ? frame.type : '';

    const applyQueue = (rawSessionId: string, items: unknown[]) => {
      const sid = makeUnifiedSessionId(ctx.host.id, rawSessionId);
      const mapped: QueuedMessage[] = items.map((itemRaw, idx) => {
        const item = (itemRaw ?? {}) as Record<string, unknown>;
        const message = (item.message ?? {}) as Record<string, unknown>;
        const blocks = Array.isArray(message.content) ? message.content : [];
        const text = blocks
          .map((b) => (b && typeof b === 'object' && (b as Record<string, unknown>).type === 'text' ? String((b as Record<string, unknown>).text ?? '') : ''))
          .join('');
        return {
          id: String(item.id ?? `q-${idx}`),
          text,
          createdAt: new Date().toISOString(),
          status: item.placement === 'steering' ? 'sending' : 'queued',
        };
      });
      this.sessionQueues.set(sid, mapped);
      const sess = this.sessions.get(sid);
      if (sess) sess.queuedMessages = mapped;
      this.hooks.onQueueUpdated?.(sid, mapped);
    };

    const applyJobs = (rawSessionId: string, jobs: unknown[]) => {
      const sid = makeUnifiedSessionId(ctx.host.id, rawSessionId);
      const mapped: BgTaskItem[] = jobs.map((jRaw, idx) => {
        const j = (jRaw ?? {}) as Record<string, unknown>;
        const rawStatus = String(j.status ?? 'running').toLowerCase();
        const status: BgTaskItem['status'] =
          rawStatus === 'completed'
            ? 'done'
            : rawStatus === 'killed'
              ? 'killed'
              : rawStatus === 'failed'
                ? 'error'
                : 'running';
        return {
          id: String(j.id ?? `job-${idx}`),
          sessionId: sid,
          hostId: ctx.host.id,
          kind: j.kind === 'schedule' ? 'cron' : 'command',
          title: String(j.label ?? j.kind ?? 'Background job'),
          command: typeof j.detail === 'string' ? j.detail : undefined,
          status,
          startedAt:
            typeof j.startedAt === 'number' ? new Date(j.startedAt).toISOString() : new Date().toISOString(),
          finishedAt: typeof j.finishedAt === 'number' ? new Date(j.finishedAt).toISOString() : undefined,
        };
      });
      this.sessionBgTasks.set(sid, mapped);
      const sess = this.sessions.get(sid);
      if (sess) {
        sess.activeTasksCount = mapped.filter((t) => t.status === 'running').length;
      }
      this.hooks.onTasksUpdated?.(sid, mapped);
    };

    const applyProjectionMap = (rawSessionId: string, projMap: Record<string, unknown>) => {
      const sid = makeUnifiedSessionId(ctx.host.id, rawSessionId);
      const sess = this.sessions.get(sid);
      if (!sess) return;
      let changed = false;

      if (typeof projMap.title === 'string' && projMap.title.trim()) {
        sess.title = projMap.title.trim();
        changed = true;
      }
      if (typeof projMap.agentPreset === 'string') {
        sess.agentPresetId = projMap.agentPreset;
        changed = true;
      }
      if (projMap.modelSelection && typeof projMap.modelSelection === 'object') {
        const ms = projMap.modelSelection as Record<string, unknown>;
        const active = (ms.next ?? ms.lastUsed) as Record<string, unknown> | undefined;
        if (active && typeof active.model === 'string') {
          sess.model = active.provider ? `${active.provider}/${active.model}` : active.model;
          if (typeof active.reasoningEffort === 'string') sess.thoughtLevel = active.reasoningEffort;
          changed = true;
        }
      }
      if ('goal' in projMap) {
        const g = projMap.goal as Record<string, unknown> | null;
        if (g && typeof g === 'object' && typeof g.objective === 'string') {
          sess.goal = {
            id: String(g.id ?? 'goal'),
            revision: typeof g.revision === 'number' ? g.revision : 1,
            objective: g.objective,
            phase: (typeof g.phase === 'string' ? g.phase : 'active') as GoalSnapshot['phase'],
            armed: typeof g.armed === 'boolean' ? g.armed : undefined,
            round: typeof g.round === 'number' ? g.round : undefined,
            maxGoalRounds: typeof g.maxGoalRounds === 'number' ? g.maxGoalRounds : undefined,
            blockedReason: typeof g.blockedReason === 'string' ? g.blockedReason : undefined,
            updatedAt: new Date().toISOString(),
          };
        } else {
          sess.goal = null;
        }
        this.hooks.onGoalUpdated?.(sid, sess.goal ?? null);
        changed = true;
      }
      if (Array.isArray(projMap.todos)) {
        sess.todos = (projMap.todos as Array<Record<string, unknown>>).map((t, i) => ({
          id: typeof t.id === 'string' ? t.id : `todo-${i}`,
          content: String(t.content ?? ''),
          status: t.status === 'in_progress' || t.status === 'completed' ? t.status : 'pending',
        }));
        sess.plan = sess.todos.map((t) => ({ id: t.id, content: t.content, status: t.status }));
        this.hooks.onTodosUpdated?.(sid, sess.todos);
        changed = true;
      }
      if (projMap.subagentCatalog && typeof projMap.subagentCatalog === 'object') {
        const cat = projMap.subagentCatalog as Record<string, unknown>;
        const rawEntries = Array.isArray(cat.entries) ? cat.entries : Array.isArray(cat.children) ? cat.children : [];
        const nodes = rawEntries.map((eRaw, i) => {
          const e = (eRaw ?? {}) as Record<string, unknown>;
          return {
            id: String(e.childSessionId ?? e.id ?? e.name ?? `sub-${i}`),
            name: String(e.name ?? e.label ?? e.childSessionId ?? `subagent-${i + 1}`),
            childSessionId: typeof e.childSessionId === 'string' ? e.childSessionId : undefined,
            parentSessionId: rawSessionId,
            mode: (typeof e.mode === 'string' ? e.mode : 'continuable') as SubagentTreeState['nodes'][number]['mode'],
            status: String(e.status ?? (e.running ? 'running' : 'inactive')),
            description: typeof e.description === 'string' ? e.description : undefined,
            model: typeof e.model === 'string' ? e.model : undefined,
          };
        });
        const tree: SubagentTreeState = {
          active: nodes.length > 0,
          sessionId: sid,
          runningCount: nodes.filter((n) => n.status === 'running').length,
          concurrencyLimit: typeof cat.limit === 'number' ? cat.limit : undefined,
          nodes,
          updatedAt: new Date().toISOString(),
        };
        this.sessionSubagents.set(sid, tree);
        sess.subagents = tree;
        sess.activeSubagentsCount = tree.runningCount;
        sess.hasSwarm = nodes.length > 0;
        this.hooks.onSubagentsUpdated?.(sid, tree);
        changed = true;
      }
      if (changed) {
        this.hooks.onSessionUpsert?.(sess);
      }
    };

    if (type === 'baseline' && frame.value && typeof frame.value === 'object') {
      const val = frame.value as Record<string, unknown>;
      const queues = (val.queues ?? {}) as Record<string, unknown[]>;
      for (const [sid, list] of Object.entries(queues)) {
        if (Array.isArray(list)) applyQueue(sid, list);
      }
      const jobs = (val.jobs ?? {}) as Record<string, unknown[]>;
      for (const [sid, list] of Object.entries(jobs)) {
        if (Array.isArray(list)) applyJobs(sid, list);
      }
      const projections = (val.projections ?? {}) as Record<string, Record<string, unknown>>;
      for (const [sid, p] of Object.entries(projections)) {
        if (p && typeof p === 'object') applyProjectionMap(sid, p);
      }
    } else if (type === 'queue' && typeof frame.sessionId === 'string' && Array.isArray(frame.items)) {
      applyQueue(frame.sessionId, frame.items);
    } else if (type === 'jobs' && typeof frame.sessionId === 'string' && Array.isArray(frame.jobs)) {
      applyJobs(frame.sessionId, frame.jobs);
    } else if (type === 'projection' && typeof frame.sessionId === 'string') {
      const map: Record<string, unknown> = {};
      if (Array.isArray(frame.changes)) {
        for (const ch of frame.changes) {
          if (ch && typeof ch === 'object') {
            const c = ch as Record<string, unknown>;
            if (typeof c.key === 'string') map[c.key] = c.val ?? c.value;
          }
        }
      } else if (typeof frame.key === 'string') {
        map[frame.key] = frame.value;
      }
      applyProjectionMap(frame.sessionId, map);
    }
  }

  ingestSessionSummaries(ctx: HostConnectionContext, rawList: unknown[]): UnifiedSession[] {
    const out: UnifiedSession[] = [];
    const peerBadges = new Map<string, PeerHostBadge>();
    const reg = ctx.workspaceRegistry;

    for (const item of rawList) {
      if (!item || typeof item !== 'object') continue;
      const row = item as Record<string, unknown>;
      const rawId = String(row.sessionId ?? row.id ?? '');
      if (!rawId) continue;

      const decodedPeer = decodePeerCompositeId(rawId);
      const peerHostId = decodedPeer?.hostId;
      if (peerHostId && !peerBadges.has(peerHostId)) {
        peerBadges.set(peerHostId, {
          hostId: peerHostId,
          label: peerHostId,
          state: 'connected',
        });
      }

      const unifiedId = makeUnifiedSessionId(ctx.host.id, rawId);
      const existing = this.sessions.get(unifiedId);
      const meta = this.store.getSessionMeta(unifiedId);
      const proj = (row.projections as Record<string, unknown> | undefined)?.values as
        | Record<string, unknown>
        | undefined;
      const titleFromProj = typeof proj?.title === 'string' ? proj.title : undefined;
      const modelSel = proj?.modelSelection as Record<string, unknown> | undefined;
      const activeModel = (modelSel?.next ?? modelSel?.lastUsed) as Record<string, unknown> | undefined;
      const modelStr =
        typeof activeModel?.model === 'string'
          ? activeModel.provider
            ? `${activeModel.provider}/${activeModel.model}`
            : activeModel.model
          : existing?.model || '';
      const updatedAt =
        typeof row.updatedAt === 'number'
          ? new Date(row.updatedAt).toISOString()
          : typeof row.updatedAt === 'string'
            ? row.updatedAt
            : existing?.updatedAt || new Date().toISOString();

      let workspaceId = existing?.workspaceId;
      let workspacePath = typeof row.cwd === 'string' ? row.cwd : existing?.workspace || '';
      for (const ws of reg.workspaces.values()) {
        if (ws.sessionIds.includes(rawId)) {
          workspaceId = ws.workspaceId;
          if (!workspacePath && ws.path) workspacePath = ws.path;
        }
      }

      const archived = reg.archivedSessionIds.has(rawId) || Boolean(meta.archived);
      const pinned = reg.pinnedSessionIds.includes(rawId) || Boolean(meta.pinned);

      const session: UnifiedSession = {
        id: unifiedId,
        rawId,
        hostId: ctx.host.id,
        hostName: ctx.host.name,
        ...(peerHostId ? { peerHostId } : {}),
        ...(workspaceId ? { workspaceId } : {}),
        platform: ctx.host.platform,
        engine: archived ? 'dsh-archived' : peerHostId ? 'dsh-peer' : 'dsh-live',
        title: meta.title || titleFromProj || (typeof row.title === 'string' ? row.title : '') || existing?.title || 'Untitled Session',
        workspace: workspacePath || ctx.host.defaultWorkspaces[0] || ctx.hostHome || '~',
        projectId: meta.projectId ?? existing?.projectId,
        parentConversationId:
          typeof row.parentSessionId === 'string' ? row.parentSessionId : existing?.parentConversationId,
        agentPresetId:
          (typeof row.agentPreset === 'string' ? row.agentPreset : undefined) ||
          (typeof proj?.agentPreset === 'string' ? proj.agentPreset : undefined) ||
          existing?.agentPresetId,
        permissionPresetId: meta.permissionPresetId ?? existing?.permissionPresetId,
        model: modelStr || meta.model || 'default',
        thoughtLevel:
          (typeof activeModel?.reasoningEffort === 'string' ? activeModel.reasoningEffort : undefined) ||
          meta.thoughtLevel ||
          existing?.thoughtLevel,
        status: row.running ? 'running' : this.hasPendingApprovalForSession(unifiedId) ? 'approval' : 'idle',
        archived,
        pinned,
        starred: meta.starred ?? existing?.starred,
        unread: existing?.unread ?? false,
        groupId: meta.groupId ?? existing?.groupId,
        tags: meta.tags ?? existing?.tags,
        goal: existing?.goal,
        planMode: existing?.planMode,
        todos: existing?.todos,
        plan: existing?.plan,
        usage: existing?.usage,
        subagents: this.sessionSubagents.get(unifiedId) ?? existing?.subagents,
        activeTasksCount: this.sessionBgTasks.get(unifiedId)?.filter((t) => t.status === 'running').length ?? existing?.activeTasksCount,
        activeSubagentsCount: this.sessionSubagents.get(unifiedId)?.runningCount ?? existing?.activeSubagentsCount,
        hasSwarm: Boolean(this.sessionSubagents.get(unifiedId)?.nodes.length || existing?.hasSwarm),
        updatedAt,
        messages: existing?.messages ?? [],
        queuedMessages: this.sessionQueues.get(unifiedId) ?? existing?.queuedMessages,
        sideQuestions: this.store.getSessionSideQuestions(unifiedId),
        feedbackByMessageId: this.store.getSessionFeedbackRatings(unifiedId),
        terminalLog: existing?.terminalLog ?? [],
      };
      this.sessions.set(unifiedId, session);
      out.push(session);
    }

    if (peerBadges.size > 0) {
      this.updateHostState(ctx, { peerHosts: [...peerBadges.values()] });
    }
    return out;
  }

  private hasPendingApprovalForSession(sessionId: string): boolean {
    for (const a of this.pendingApprovals.values()) {
      if (a.sessionId === sessionId && a.state === 'pending') return true;
    }
    return false;
  }

  async refreshHostSessions(hostId: string): Promise<UnifiedSession[]> {
    const ctx = await this.ensureHostConnection(hostId);
    const res = await ctx.rpc.call<{ sessions?: unknown[]; items?: unknown[] }>('session/list', {
      _request: {},
    });
    if (!res.ok) return this.getSessions().filter((s) => s.hostId === hostId);
    const list = Array.isArray(res.value?.sessions)
      ? res.value.sessions
      : Array.isArray(res.value?.items)
        ? res.value.items
        : [];
    return this.ingestSessionSummaries(ctx, list);
  }

  async followSession(sessionId: string): Promise<UnifiedSession | undefined> {
    if (this.follows.has(sessionId)) {
      return this.sessions.get(sessionId);
    }
    const parsed = parseUnifiedSessionId(sessionId);
    if (!parsed) return this.sessions.get(sessionId);
    const ctx = await this.ensureHostConnection(parsed.hostId);
    if (!ctx.mux || !ctx.mux.isOpen()) return this.sessions.get(sessionId);

    const fold = createSessionFoldState(sessionId);
    const followRecord: ActiveSessionFollow = {
      sessionId,
      hostId: parsed.hostId,
      rawId: parsed.rawId,
      stream: null as unknown as LogicalStreamHandle,
      fold,
      cursor: -1,
      hasMore: false,
    };

    const handle = ctx.mux.openStream(
      'session/follow',
      {
        request: {
          address: { kind: 'session', sessionId: parsed.rawId },
          assistantStream: true,
        },
      },
      {
        onItem: (frame) => this.handleSessionFollowFrame(followRecord, frame),
        onEnd: () => {
          this.follows.delete(sessionId);
        },
        onError: () => {
          this.follows.delete(sessionId);
        },
      },
    );
    followRecord.stream = handle;
    this.follows.set(sessionId, followRecord);
    return this.sessions.get(sessionId);
  }

  unfollowSession(sessionId: string): void {
    const existing = this.follows.get(sessionId);
    if (!existing) return;
    existing.stream.cancel();
    this.follows.delete(sessionId);
  }

  private handleSessionFollowFrame(follow: ActiveSessionFollow, raw: unknown): void {
    if (!raw || typeof raw !== 'object') return;
    const frame = raw as Record<string, unknown>;
    const sess = this.sessions.get(follow.sessionId);
    if (!sess) return;

    if (frame.type === 'snapshot') {
      follow.cursor = typeof frame.cursor === 'number' ? frame.cursor : -1;
      follow.hasMore = Boolean(frame.hasMore);
      const records = Array.isArray(frame.records) ? (frame.records as DshSessionHistoryRecord[]) : [];
      const folded = foldHistoryRecordsToMessages(follow.sessionId, records);
      follow.fold.messages = folded.messages;
      follow.fold.goal = folded.goal;
      follow.fold.todos = folded.todos;
      follow.fold.planMode = folded.planMode;
      follow.fold.usage = folded.usage;
      follow.fold.lastSeq = folded.lastSeq;
      sess.messages = folded.messages;
      if (folded.goal !== null) sess.goal = folded.goal;
      if (folded.todos.length > 0) {
        sess.todos = folded.todos;
        sess.plan = folded.planSteps;
      }
      if (folded.planMode !== null) sess.planMode = folded.planMode;
      if (Object.keys(folded.usage).length > 0) sess.usage = { ...sess.usage, ...folded.usage };
      this.hooks.onSessionUpsert?.(sess);
      return;
    }

    if (frame.type === 'assistant-stream' && frame.frame && typeof frame.frame === 'object') {
      const af = frame.frame as Record<string, unknown>;
      if (af.type === 'chunk' && af.chunk && typeof af.chunk === 'object') {
        const delta = foldStreamChunkIntoAttempt(
          follow.fold,
          String(af.attemptId ?? ''),
          af.chunk as Record<string, unknown>,
          typeof af.time === 'number' ? af.time : undefined,
        );
        sess.messages = follow.fold.messages;
        sess.status = 'running';
        if (delta.messageId && (delta.textDelta || delta.thinkingDelta)) {
          this.hooks.onSessionDelta?.(follow.sessionId, delta.messageId, {
            textDelta: delta.textDelta,
            thinkingDelta: delta.thinkingDelta,
          });
        }
      } else if (af.type === 'end') {
        this.hooks.onSessionUpsert?.(sess);
      }
      return;
    }

    // Durable history record
    const ev = (frame.event ?? frame) as DshSessionWireEvent;
    if (ev && typeof ev.type === 'string') {
      const delta = foldSessionEventIntoState(follow.fold, ev);
      sess.messages = follow.fold.messages;
      sess.updatedAt = new Date().toISOString();
      if (delta.goalChanged) {
        sess.goal = follow.fold.goal;
        this.hooks.onGoalUpdated?.(follow.sessionId, follow.fold.goal);
      }
      if (delta.todosChanged) {
        sess.todos = follow.fold.todos;
        sess.plan = follow.fold.todos.map((t, i) => ({ id: t.id ?? `s-${i}`, content: t.content, status: t.status }));
        this.hooks.onTodosUpdated?.(follow.sessionId, follow.fold.todos);
      }
      if (delta.planModeChanged) {
        sess.planMode = follow.fold.planMode;
        this.hooks.onPlanModeUpdated?.(follow.sessionId, follow.fold.planMode);
      }
      if (delta.a2uiCard) {
        this.hooks.onA2uiSurfaceUpdated?.(follow.sessionId, delta.a2uiCard);
      }
      if (ev.type === 'turn/end') {
        sess.status = 'idle';
        this.hooks.onTurnCompleted?.(sess);
      }
      if (delta.sessionChanged) {
        this.hooks.onSessionUpsert?.(sess);
      }
    }
  }

  async loadSessionHistoryPage(
    sessionId: string,
    opts?: { beforeSeq?: number; limit?: number },
  ): Promise<{ messages: ChatMessage[]; hasMore: boolean; nextBeforeSeq?: number }> {
    const parsed = parseUnifiedSessionId(sessionId);
    if (!parsed) return { messages: [], hasMore: false };
    const ctx = await this.ensureHostConnection(parsed.hostId);
    const follow = this.follows.get(sessionId);
    const throughSeq = follow && follow.cursor >= 0 ? follow.cursor : 1_000_000;

    const res = await ctx.rpc.callRequest<{
      records?: DshSessionHistoryRecord[];
      hasMore?: boolean;
      nextBeforeSeq?: number;
    }>('session/page', {
      address: { kind: 'session', sessionId: parsed.rawId },
      throughSeq,
      ...(typeof opts?.beforeSeq === 'number' ? { beforeSeq: opts.beforeSeq } : {}),
      limit: opts?.limit ?? 80,
    });
    if (!res.ok) {
      return { messages: this.sessions.get(sessionId)?.messages ?? [], hasMore: false };
    }
    const records = Array.isArray(res.value?.records) ? res.value.records : [];
    const folded = foldHistoryRecordsToMessages(sessionId, records);
    return {
      messages: folded.messages,
      hasMore: Boolean(res.value?.hasMore),
      nextBeforeSeq: res.value?.nextBeforeSeq,
    };
  }

  // ======================== Session Mutations ========================

  async createSession(req: CreateSessionRequest): Promise<UnifiedSession> {
    const ctx = await this.ensureHostConnection(req.hostId);
    const createPayload: Record<string, unknown> = {
      cwd: req.workspace,
      ...(req.agentPresetId ? { agentPreset: req.agentPresetId } : {}),
      ...(req.permissionPresetId ? { permissionPreset: req.permissionPresetId } : {}),
    };
    const res = await ctx.rpc.callRequest<Record<string, unknown>>('session/create', createPayload);
    if (!res.ok) {
      throw new Error(res.error.message || 'Failed to create DSH session');
    }
    const rawSession = (res.value.session ?? res.value) as Record<string, unknown>;
    const rawId = String(rawSession.sessionId ?? res.value.sessionId ?? '');
    if (!rawId) throw new Error('DSH session/create returned no sessionId');

    const [created] = this.ingestSessionSummaries(ctx, [
      { ...rawSession, sessionId: rawId, cwd: req.workspace, updatedAt: Date.now() },
    ]);

    if (req.title?.trim()) {
      await ctx.rpc.callRequest('session/rename', { sessionId: rawId, title: req.title.trim() }).catch(() => undefined);
      created.title = req.title.trim();
    }
    if (req.model) {
      await this.selectSessionModel(created.id, req.model, req.thoughtLevel, req.provider).catch(() => undefined);
    }
    if (req.agentPresetId) {
      await ctx.rpc
        .call('agentPresets/select', { agentId: rawId, agentPreset: req.agentPresetId })
        .catch(() => undefined);
    }

    await this.followSession(created.id);
    this.hooks.onSessionUpsert?.(created);

    if (req.prompt?.trim() || (req.images && req.images.length > 0) || (req.attachments && req.attachments.length > 0)) {
      await this.sendPrompt(created.id, {
        text: req.prompt,
        images: req.images,
        attachments: req.attachments,
        mcpContexts: req.mcpContexts,
      });
    }
    return created;
  }

  async sendPrompt(sessionId: string, req: SendPromptRequest): Promise<void> {
    const parsed = parseUnifiedSessionId(sessionId);
    if (!parsed) throw new Error(`Invalid sessionId: ${sessionId}`);
    const ctx = await this.ensureHostConnection(parsed.hostId);

    const text = (req.text || '').trim();
    // Slash commands execute via `commands/execute`
    if (text.startsWith('/') && !text.startsWith('//') && req.deliveryMode !== 'queue') {
      const cmdRes = await ctx.rpc.call('commands/execute', {
        agentId: parsed.rawId,
        line: text,
        submittedAttachments: [],
      });
      if (cmdRes.ok) return;
      if (cmdRes.error.code !== 'capability-unavailable') {
        // Fall through to normal prompt if command was not registered
      }
    }

    const parts: Array<Record<string, unknown>> = [];
    if (text) {
      parts.push({ type: 'text', text });
    }
    if (Array.isArray(req.images)) {
      for (const img of req.images) {
        const b64 = img.data;
        if (b64) {
          parts.push({
            type: 'image',
            mediaType: img.mimeType || 'image/png',
            data: b64,
            ...(img.name ? { name: img.name } : {}),
          });
        }
      }
    }
    if (Array.isArray(req.attachments)) {
      for (const att of req.attachments) {
        const receiptId = (att as unknown as Record<string, unknown>).receiptId;
        if (typeof receiptId === 'string' && receiptId) {
          parts.push({ type: 'file', receiptId });
        } else if (att.textContent) {
          parts.push({ type: 'text', text: `\n[Attached ${att.name}]\n${att.textContent}` });
        }
      }
    }

    if (parts.length === 0) return;

    if (req.model) {
      await this.selectSessionModel(sessionId, req.model, req.thoughtLevel, req.provider).catch(() => undefined);
    }

    const res = await ctx.rpc.callRequest('session/prompt', {
      sessionId: parsed.rawId,
      content: parts,
      ...(req.deliveryMode ? { delivery: req.deliveryMode } : {}),
    });
    if (!res.ok) {
      throw new Error(res.error.message || 'DSH session/prompt failed');
    }

    const sess = this.sessions.get(sessionId);
    if (sess) {
      sess.status = 'running';
      sess.updatedAt = new Date().toISOString();
      this.hooks.onSessionUpsert?.(sess);
    }
  }

  async cancelPrompt(sessionId: string): Promise<void> {
    const parsed = parseUnifiedSessionId(sessionId);
    if (!parsed) return;
    const ctx = await this.ensureHostConnection(parsed.hostId);
    await ctx.rpc.callRequest('session/cancel', { sessionId: parsed.rawId });
  }

  async forkSession(sessionId: string, req: ForkSessionRequest): Promise<UnifiedSession> {
    const parsed = parseUnifiedSessionId(sessionId);
    if (!parsed) throw new Error(`Invalid sessionId: ${sessionId}`);
    const ctx = await this.ensureHostConnection(parsed.hostId);
    const res = await ctx.rpc.callRequest<Record<string, unknown>>('session/fork', {
      sessionId: parsed.rawId,
      ...(typeof req.throughSeq === 'number' ? { throughSeq: req.throughSeq } : {}),
      ...(req.workspace ? { cwd: req.workspace } : {}),
    });
    if (!res.ok) throw new Error(res.error.message || 'session/fork failed');
    const rawSession = (res.value.session ?? res.value) as Record<string, unknown>;
    const rawId = String(rawSession.sessionId ?? res.value.sessionId ?? '');
    if (!rawId) throw new Error('session/fork did not return sessionId');
    const [forked] = this.ingestSessionSummaries(ctx, [{ ...rawSession, sessionId: rawId, updatedAt: Date.now() }]);
    if (req.title?.trim()) {
      await ctx.rpc.callRequest('session/rename', { sessionId: rawId, title: req.title.trim() }).catch(() => undefined);
      forked.title = req.title.trim();
    }
    await this.followSession(forked.id);
    this.hooks.onSessionUpsert?.(forked);
    if (req.prompt?.trim()) {
      await this.sendPrompt(forked.id, { text: req.prompt });
    }
    return forked;
  }

  async selectSessionModel(
    sessionId: string,
    modelSpec: string,
    reasoningEffort?: string,
    explicitProvider?: string,
  ): Promise<void> {
    const parsed = parseUnifiedSessionId(sessionId);
    if (!parsed) return;
    const ctx = await this.ensureHostConnection(parsed.hostId);
    let provider = explicitProvider || '';
    let model = modelSpec;
    if (!provider && modelSpec.includes('/')) {
      const idx = modelSpec.indexOf('/');
      provider = modelSpec.slice(0, idx);
      model = modelSpec.slice(idx + 1);
    }
    await ctx.rpc.callRequest('session/selectModel', {
      sessionId: parsed.rawId,
      selection: {
        ...(provider ? { provider } : {}),
        model,
        ...(reasoningEffort ? { reasoningEffort } : {}),
      },
    });
    const sess = this.sessions.get(sessionId);
    if (sess) {
      sess.model = provider ? `${provider}/${model}` : model;
      if (reasoningEffort !== undefined) sess.thoughtLevel = reasoningEffort;
      this.hooks.onSessionUpsert?.(sess);
    }
  }

  async updateSession(sessionId: string, patch: UpdateSessionRequest): Promise<UnifiedSession | undefined> {
    const parsed = parseUnifiedSessionId(sessionId);
    const sess = this.sessions.get(sessionId);
    if (!parsed) return sess;
    const ctx = await this.ensureHostConnection(parsed.hostId);

    if (typeof patch.title === 'string' && patch.title.trim()) {
      await ctx.rpc.callRequest('session/rename', { sessionId: parsed.rawId, title: patch.title.trim() });
      if (sess) sess.title = patch.title.trim();
    }
    if (typeof patch.archived === 'boolean') {
      if (patch.archived) {
        await ctx.rpc.callRequest('workspace/archiveSession', { sessionId: parsed.rawId, stopActivity: true });
      } else {
        await ctx.rpc.callRequest('workspace/unarchiveSession', { sessionId: parsed.rawId });
      }
      if (sess) sess.archived = patch.archived;
    }
    if (typeof patch.pinned === 'boolean') {
      await ctx.rpc.callRequest(patch.pinned ? 'workspace/pinSession' : 'workspace/unpinSession', {
        sessionId: parsed.rawId,
      });
      if (sess) sess.pinned = patch.pinned;
    }
    if (typeof patch.unread === 'boolean') {
      await ctx.rpc.call('sessionStatus/mark', {
        sessionId: parsed.rawId,
        action: { type: patch.unread ? 'unread' : 'read' },
      });
      if (sess) sess.unread = patch.unread;
    }
    if (patch.model) {
      await this.selectSessionModel(sessionId, patch.model, patch.thoughtLevel, patch.provider);
    }
    if (patch.agentPresetId) {
      await ctx.rpc.call('agentPresets/select', { agentId: parsed.rawId, agentPreset: patch.agentPresetId });
      if (sess) sess.agentPresetId = patch.agentPresetId;
    }

    this.store.setSessionMeta(sessionId, {
      ...(patch.starred !== undefined ? { starred: patch.starred } : {}),
      ...(patch.groupId !== undefined ? { groupId: patch.groupId } : {}),
      ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
      ...(patch.projectId !== undefined ? { projectId: patch.projectId } : {}),
      ...(patch.permissionPresetId !== undefined ? { permissionPresetId: patch.permissionPresetId } : {}),
    });

    if (sess) {
      if (patch.starred !== undefined) sess.starred = patch.starred;
      if (patch.groupId !== undefined) sess.groupId = patch.groupId;
      if (patch.tags !== undefined) sess.tags = patch.tags;
      if (patch.projectId !== undefined) sess.projectId = patch.projectId;
      if (patch.permissionPresetId !== undefined) sess.permissionPresetId = patch.permissionPresetId;
      this.hooks.onSessionUpsert?.(sess);
    }
    return sess;
  }

  async markSessionRead(sessionId: string): Promise<void> {
    await this.updateSession(sessionId, { unread: false });
  }

  async updateQueuedMessage(
    sessionId: string,
    itemId: string,
    action: { kind: 'edit'; text: string } | { kind: 'remove' } | { kind: 'steer' },
  ): Promise<void> {
    const parsed = parseUnifiedSessionId(sessionId);
    if (!parsed) return;
    const ctx = await this.ensureHostConnection(parsed.hostId);
    const wireAction =
      action.kind === 'edit'
        ? { kind: 'edit', content: [{ type: 'text', text: action.text }] }
        : { kind: action.kind };
    const res = await ctx.rpc.callRequest('session/updateQueue', {
      sessionId: parsed.rawId,
      itemId,
      action: wireAction,
    });
    if (!res.ok) throw new Error(res.error.message || 'session/updateQueue failed');
  }

  // ======================== Approvals, Questions, A2UI Ask ========================

  async resolveApproval(
    approvalId: string,
    decision: 'allow' | 'deny',
    optionId?: string,
  ): Promise<{ ok: boolean; state: ApprovalRequest['state'] }> {
    const wf = this.pendingWaterfalls.get(approvalId);
    const approval = this.pendingApprovals.get(approvalId);
    if (!wf || !approval) {
      throw new Error(`Approval not found or already resolved: ${approvalId}`);
    }
    const ctx = await this.ensureHostConnection(wf.hostId);
    const wireOutcome =
      optionId && ['allowed-once', 'rejected', 'cancelled'].includes(optionId)
        ? optionId
        : decision === 'allow'
          ? 'allowed-once'
          : 'rejected';

    const res = await ctx.rpc.call('$events/result', {
      clientId: wf.clientId,
      eventId: wf.eventId,
      outcome: { kind: 'result', value: wireOutcome },
    });
    if (!res.ok) throw new Error(res.error.message || 'Failed to answer approval waterfall');

    this.pendingWaterfalls.delete(approvalId);
    approval.state = decision === 'allow' ? 'approved' : 'rejected';
    this.pendingApprovals.delete(approvalId);
    const sess = this.sessions.get(wf.sessionId);
    if (sess && !this.hasPendingApprovalForSession(wf.sessionId)) {
      sess.status = 'running';
      this.hooks.onSessionUpsert?.(sess);
    }
    this.hooks.onApprovalResolved?.(approvalId, wf.sessionId, approval.state);
    return { ok: true, state: approval.state };
  }

  async resolveAskQuestion(
    sessionId: string,
    questionId: string,
    answers: Array<{ questionIndex: number; selectedIds?: string[]; writeInText?: string }>,
    dismissed = false,
  ): Promise<void> {
    const wf = this.pendingWaterfalls.get(questionId);
    const parsed = parseUnifiedSessionId(sessionId);
    const hostId = wf?.hostId ?? parsed?.hostId;
    if (!hostId) throw new Error('Host not found for question');
    const ctx = await this.ensureHostConnection(hostId);

    const formattedAnswers = answers.map((a) => ({
      selected: a.selectedIds ?? [],
      ...(a.writeInText ? { customText: a.writeInText } : {}),
    }));

    if (wf) {
      const outcome = dismissed
        ? {
            kind: 'rejected',
            error: { name: 'UserDismissedError', message: 'User dismissed the question' },
          }
        : {
            kind: 'result',
            value: { answers: formattedAnswers },
          };
      const res = await ctx.rpc.call('$events/result', {
        clientId: wf.clientId,
        eventId: wf.eventId,
        outcome,
      });
      if (!res.ok) throw new Error(res.error.message || 'Failed to answer question');
      this.pendingWaterfalls.delete(questionId);
      if (wf.question) {
        wf.question.state = dismissed ? 'dismissed' : 'submitted';
        wf.question.answers = answers;
        this.pendingQuestions.delete(questionId);
      }
      return;
    }

    // Fallback: DSH 0.2.1+ durable `userQuestions/answer`
    if (parsed) {
      const res = await ctx.rpc.call('userQuestions/answer', {
        agentId: parsed.rawId,
        callId: questionId,
        answer: { answers: formattedAnswers },
      });
      if (!res.ok) throw new Error(res.error.message || 'userQuestions/answer failed');
    }
  }

  async submitA2uiAnswer(
    sessionId: string,
    payload: {
      callId?: string;
      surfaceId?: string;
      action?: string;
      context?: Record<string, unknown>;
      dataModels?: Record<string, unknown>;
      skipped?: boolean;
      promptText?: string;
    },
  ): Promise<void> {
    const parsed = parseUnifiedSessionId(sessionId);
    if (!parsed) throw new Error(`Invalid sessionId: ${sessionId}`);
    const ctx = await this.ensureHostConnection(parsed.hostId);

    // Try DSH native A2UI answer RPC if exposed; gracefully fall back to prompt delivery
    if (payload.callId) {
      const nativeRes = await ctx.rpc.call('a2ui/answer', {
        agentId: parsed.rawId,
        callId: payload.callId,
        action: payload.action ?? 'submit',
        context: payload.context ?? {},
        dataModels: payload.dataModels ?? {},
        skipped: Boolean(payload.skipped),
      });
      if (nativeRes.ok) return;
    }

    const fallbackText =
      payload.promptText?.trim() ||
      (payload.skipped
        ? '[A2UI Skipped]'
        : `[A2UI Action: ${payload.action ?? 'submit'}] ${JSON.stringify(payload.context ?? payload.dataModels ?? {})}`);
    await this.sendPrompt(sessionId, { text: fallbackText });
  }

  // ======================== Goals, Jobs, Feedback, Export ========================

  async mutateGoal(
    sessionId: string,
    verb: 'create' | 'edit' | 'pause' | 'resume' | 'complete' | 'clear',
    body: { objective?: string; maxGoalRounds?: number; goalId?: string; revision?: number },
  ): Promise<RpcResult<unknown>> {
    const parsed = parseUnifiedSessionId(sessionId);
    if (!parsed) return { ok: false, error: { code: 'invalid-argument', message: 'Invalid sessionId' } };
    const ctx = await this.ensureHostConnection(parsed.hostId);
    const currentGoal = this.sessions.get(sessionId)?.goal;
    const ref = {
      id: body.goalId ?? currentGoal?.id ?? '',
      revision: body.revision ?? currentGoal?.revision ?? 1,
    };

    if (verb === 'create') {
      return ctx.rpc.call('goals/create', {
        agentId: parsed.rawId,
        request: {
          objective: body.objective || '',
          ...(typeof body.maxGoalRounds === 'number' ? { maxGoalRounds: body.maxGoalRounds } : {}),
        },
      });
    }
    if (verb === 'edit') {
      return ctx.rpc.call('goals/edit', {
        agentId: parsed.rawId,
        ref,
        request: {
          ...(body.objective !== undefined ? { objective: body.objective } : {}),
          ...(typeof body.maxGoalRounds === 'number' ? { maxGoalRounds: body.maxGoalRounds } : {}),
        },
      });
    }
    return ctx.rpc.call(`goals/${verb}`, {
      agentId: parsed.rawId,
      ref,
    });
  }

  async killJob(sessionId: string, jobId: string): Promise<RpcResult<unknown>> {
    const parsed = parseUnifiedSessionId(sessionId);
    if (!parsed) return { ok: false, error: { code: 'invalid-argument', message: 'Invalid sessionId' } };
    const ctx = await this.ensureHostConnection(parsed.hostId);
    return ctx.rpc.callRequest('job/kill', { sessionId: parsed.rawId, jobId });
  }

  async setMessageFeedback(
    sessionId: string,
    messageId: string,
    rating: 'positive' | 'negative' | null,
    comment?: string,
    reasons?: string[],
  ): Promise<void> {
    if (rating === null) {
      this.store.clearMessageFeedback(sessionId, messageId);
    } else {
      this.store.setMessageFeedback(sessionId, messageId, { rating, comment, reasons });
    }
    const parsed = parseUnifiedSessionId(sessionId);
    if (!parsed) return;
    const ctx = await this.ensureHostConnection(parsed.hostId).catch(() => null);
    if (!ctx) return;

    const seqMatch = messageId.match(/(\d+)$/);
    const seq = seqMatch ? Number.parseInt(seqMatch[1], 10) : undefined;
    if (seq !== undefined && Number.isFinite(seq)) {
      if (rating === null) {
        await ctx.rpc
          .callRequest('messageFeedback/delete', { sessionId: parsed.rawId, messageSeq: seq })
          .catch(() => undefined);
      } else {
        await ctx.rpc
          .callRequest('messageFeedback/put', {
            sessionId: parsed.rawId,
            messageSeq: seq,
            rating: rating === 'positive' ? 'up' : 'down',
            ...(comment ? { comment } : {}),
            ifVersion: null,
          })
          .catch(() => undefined);
      }
    }
  }

  async exportSessionArchive(sessionId: string, includeDescendants = false) {
    const parsed = parseUnifiedSessionId(sessionId);
    if (!parsed) throw new Error(`Invalid sessionId: ${sessionId}`);
    const ctx = await this.ensureHostConnection(parsed.hostId);
    const qs = new URLSearchParams({ sessionId: parsed.rawId });
    if (includeDescendants) qs.set('includeDescendants', 'true');
    return ctx.rpc.downloadBinary(`/api/session.export?${qs.toString()}`);
  }

  async reorderWorkspaces(
    hostId: string,
    op:
      | { kind: 'workspace'; workspaceId: string; beforeWorkspaceId?: string | null }
      | { kind: 'session'; workspaceId: string; sessionId: string; beforeSessionId?: string | null },
  ): Promise<RpcResult<unknown>> {
    const ctx = await this.ensureHostConnection(hostId);
    if (op.kind === 'workspace') {
      return ctx.rpc.callRequest('workspace/insertBefore', {
        workspaceId: op.workspaceId,
        ...(op.beforeWorkspaceId ? { beforeWorkspaceId: op.beforeWorkspaceId } : {}),
      });
    }
    const rawSessionId = parseUnifiedSessionId(op.sessionId)?.rawId ?? op.sessionId;
    const rawBeforeId = op.beforeSessionId
      ? parseUnifiedSessionId(op.beforeSessionId)?.rawId ?? op.beforeSessionId
      : undefined;
    return ctx.rpc.callRequest('workspace/insertSessionBefore', {
      workspaceId: op.workspaceId,
      sessionId: rawSessionId,
      ...(rawBeforeId ? { beforeSessionId: rawBeforeId } : {}),
    });
  }

  // Lightweight Side Question (/btw) persisted locally & answered via forked ephemeral DSH session
  async askSideQuestion(
    sessionId: string,
    question: string,
    opts?: { anchorMessageId?: string; anchorQuote?: string },
  ): Promise<SideQuestionThread> {
    const thread: SideQuestionThread = {
      id: `sq-${crypto.randomUUID().slice(0, 8)}`,
      sessionId,
      anchorMessageId: opts?.anchorMessageId,
      anchorQuote: opts?.anchorQuote,
      question,
      answer: '',
      status: 'running',
      canCancel: true,
      createdAt: new Date().toISOString(),
    };
    const list = [thread, ...this.store.getSessionSideQuestions(sessionId)];
    this.store.setSessionSideQuestions(sessionId, list);
    this.hooks.onSideQuestionUpsert?.(sessionId, thread);

    void (async () => {
      try {
        const forked = await this.forkSession(sessionId, {
          title: `Side Q: ${question.slice(0, 32)}`,
          prompt: opts?.anchorQuote
            ? `Regarding this excerpt:\n> ${opts.anchorQuote}\n\n${question}`
            : question,
        });
        thread.ephemeralSessionId = forked.id;
        thread.answer = `Started ephemeral side thread (${forked.rawId}). Open or follow stream for full response.`;
        thread.status = 'done';
        thread.canCancel = false;
      } catch (err) {
        thread.answer = err instanceof Error ? err.message : String(err);
        thread.status = 'error';
        thread.canCancel = false;
      }
      const next = this.store
        .getSessionSideQuestions(sessionId)
        .map((t) => (t.id === thread.id ? thread : t));
      this.store.setSessionSideQuestions(sessionId, next);
      this.hooks.onSideQuestionUpsert?.(sessionId, thread);
    })();

    return thread;
  }

  deleteSideQuestion(sessionId: string, threadId: string): SideQuestionThread[] {
    const next = this.store.getSessionSideQuestions(sessionId).filter((t) => t.id !== threadId);
    return this.store.setSessionSideQuestions(sessionId, next);
  }
}
