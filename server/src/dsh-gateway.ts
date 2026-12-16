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
  FileAttachment,
  ForkSessionRequest,
  GoalSnapshot,
  HostCapabilities,
  HostConfig,
  HostRuntimeState,
  ImageAttachment,
  McpAppContextAttachment,
  PeerHostBadge,
  PlanModeState,
  PlanStep,
  QueuedMessage,
  SendPromptRequest,
  SessionEngine,
  SideQuestionThread,
  SubagentTreeState,
  TodoItem,
  ToolCallItem,
  TurnErrorNotice,
  UnifiedSession,
  UpdateSessionRequest,
} from '../../shared/types.js';
import {
  claimRelayPairingCode,
  exchangeDirectLaunchToken,
  parseDshPeerPairingPayload,
} from './dsh-auth.js';
import {
  computeA2uiAskToken,
  createSessionFoldState,
  extractPlanReviewFromQuestion,
  foldCompactAssistantStreamIntoState,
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

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function isPeerGatewayPort(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).port === '58942';
  } catch {
    return false;
  }
}

function readVersionField(obj: Record<string, unknown>): string | undefined {
  for (const key of ['version', 'harnessVersion', 'dshVersion', 'serverVersion']) {
    const v = obj[key];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return undefined;
}

function parseTokenUsageProjection(
  raw: Record<string, unknown>,
): Record<string, number> {
  const out: Record<string, number> = {};
  const uncached = raw.uncachedInputTokens;
  const cacheRead = raw.cacheReadTokens;
  const cacheWrite = raw.cacheWriteTokens;
  const output = raw.outputTokens;
  const cacheReadNum = typeof cacheRead === 'number' ? cacheRead : 0;
  const cacheWriteNum = typeof cacheWrite === 'number' ? cacheWrite : 0;
  if (typeof cacheRead === 'number') {
    out.cacheReadTokens = cacheRead;
    out.cachedReadTokens = cacheRead;
  }
  if (typeof cacheWrite === 'number') {
    out.cacheWriteTokens = cacheWrite;
    out.cachedWriteTokens = cacheWrite;
  }
  if (typeof output === 'number') out.outputTokens = output;
  if (typeof uncached === 'number') {
    out.inputTokens = uncached + cacheReadNum + cacheWriteNum;
  } else if (typeof cacheRead === 'number' || typeof cacheWrite === 'number') {
    out.inputTokens = cacheReadNum + cacheWriteNum;
  }
  if (typeof out.inputTokens === 'number' || typeof output === 'number') {
    out.totalTokens = (out.inputTokens ?? 0) + (typeof output === 'number' ? output : 0);
  }
  return out;
}

function mapGoalProjectionToSnapshot(
  gRaw: Record<string, unknown>,
  fallback: GoalSnapshot | null | undefined,
  updatedAt: string,
): GoalSnapshot {
  const nested = asRecord(gRaw.goal);
  const g = nested ?? gRaw;
  const rawPhase = typeof g.phase === 'string' ? g.phase : 'active';
  const phaseMap: Record<string, GoalSnapshot['phase']> = {
    active: 'active',
    paused: 'paused',
    blocked: 'blocked',
    complete: 'completed',
    completed: 'completed',
    cleared: 'cleared',
  };
  const phase = phaseMap[rawPhase] ?? 'active';
  let blockedReason: string | undefined;
  let blockedReasonCode: string | undefined;
  const br = g.blockedReason;
  if (typeof br === 'string') {
    blockedReason = br;
  } else {
    const brObj = asRecord(br);
    if (brObj) {
      if (typeof brObj.message === 'string') blockedReason = brObj.message;
      if (typeof brObj.code === 'string') blockedReasonCode = brObj.code;
    }
  }
  const roundsStarted =
    typeof g.roundsStarted === 'number'
      ? g.roundsStarted
      : typeof gRaw.roundsStarted === 'number'
        ? gRaw.roundsStarted
        : fallback?.roundsStarted;
  return {
    id: String(g.id ?? fallback?.id ?? 'goal'),
    revision: typeof g.revision === 'number' ? g.revision : fallback?.revision ?? 1,
    objective: typeof g.objective === 'string' ? g.objective : fallback?.objective ?? '',
    phase,
    armed: typeof g.armed === 'boolean' ? g.armed : undefined,
    round: typeof g.round === 'number' ? g.round : roundsStarted,
    ...(roundsStarted !== undefined ? { roundsStarted } : {}),
    maxGoalRounds:
      typeof g.maxGoalRounds === 'number' ? g.maxGoalRounds : fallback?.maxGoalRounds,
    ...(blockedReason !== undefined ? { blockedReason } : {}),
    ...(blockedReasonCode !== undefined ? { blockedReasonCode } : {}),
    updatedAt,
  };
}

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
  /** A pending user-question batch arrived (waterfall or durable projection). */
  onAskQuestion?: (sessionId: string, question: AskQuestionPayload) => void;
  /** A turn ended with an error notice (for pushOnError and UI banners). */
  onError?: (sessionId: string, notice: TurnErrorNotice) => void;
}

export interface SendPromptResult {
  ok: boolean;
  sessionId: string;
  session?: UnifiedSession;
  continuedInPlace: boolean;
  branched: boolean;
  continuedFrom?: string;
  engine: SessionEngine;
}

export interface SessionBranchResult {
  ok: true;
  session: UnifiedSession;
  sourceSessionId: string;
  branched: true;
  continuedInPlace: false;
  engine: SessionEngine;
}

export interface DeleteSessionResult {
  ok: boolean;
  sessionId: string;
  archived: boolean;
  deleted: boolean;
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
  /** True while intentionally disconnecting (suppresses reconnect storms). */
  intentionalDisconnect: boolean;
  /** Session-control frames are buffered until the initial summaries are ingested. */
  controlReady: boolean;
  controlBuffer: unknown[];
}

interface ActiveSessionFollow {
  sessionId: string;
  hostId: string;
  rawId: string;
  stream: LogicalStreamHandle;
  fold: SessionFoldState;
  cursor: number;
  hasMore: boolean;
  jobStream?: LogicalStreamHandle | null;
  snapshotResolved: boolean;
  snapshotWaiters: Array<() => void>;
}

interface ActiveEphemeralFork {
  threadId: string;
  sessionId: string;
  rawId: string;
  hostId: string;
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
  private readonly questionHostById = new Map<string, string>();
  private readonly sideQuestionForks = new Map<string, ActiveEphemeralFork>();
  private readonly modelCatalogCache = new Map<
    string,
    {
      fetchedAt: number;
      defaultProvider?: string;
      defaultModel?: string;
      groups: Array<{ provider: string; models: string[] }>;
    }
  >();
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
        hasShellAccess: this.executor.hasShellAccess(h),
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
        hasShellAccess: this.executor.hasShellAccess(host),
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
      intentionalDisconnect: false,
      controlReady: false,
      controlBuffer: [],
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
    let claimedPin: string | undefined;

    if (mode === 'relay' || mode === 'peer') {
      if (parsed.pairingCode) {
        const claimed = await claimRelayPairingCode(parsed.baseUrl, parsed.pairingCode, 12_000, {
          mode: mode === 'peer' ? 'peer' : 'relay',
        });
        if (!claimed.ok) {
          throw new Error(claimed.message);
        }
        relayToken = claimed.token;
        claimedPin = claimed.spkiPin;
      } else if (parsed.token) {
        relayToken = parsed.token;
      } else {
        throw new Error(
          mode === 'peer'
            ? 'Peer pairing requires a pairing code or direct bearer token'
            : 'Relay pairing requires a pairing code or relay token',
        );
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
      kind:
        mode === 'peer'
          ? 'dsh-peer'
          : mode === 'relay'
            ? 'dsh-relay'
            : existing?.kind === 'local'
              ? 'local'
              : 'dsh-direct',
      platform: req.platform || existing?.platform || (process.platform === 'darwin' ? 'darwin' : 'linux'),
      dshUrl: parsed.baseUrl,
      authMode: mode,
      ...(launchToken ? { launchToken } : existing?.launchToken ? { launchToken: existing.launchToken } : {}),
      ...(relayToken ? { relayToken } : existing?.relayToken ? { relayToken: existing.relayToken } : {}),
      ...(claimedPin || parsed.spkiPin
        ? { spkiPin: claimedPin || parsed.spkiPin }
        : existing?.spkiPin
          ? { spkiPin: existing.spkiPin }
          : {}),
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
    ctx.intentionalDisconnect = true;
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
    ctx.controlReady = false;
    ctx.controlBuffer = [];

    for (const [sid, follow] of this.follows.entries()) {
      if (follow.hostId === hostId) {
        follow.stream.cancel();
        follow.jobStream?.cancel();
        this.follows.delete(sid);
      }
    }
    this.clearPendingForHost(hostId);
    for (const [tid, fork] of [...this.sideQuestionForks.entries()]) {
      if (fork.hostId === hostId) this.sideQuestionForks.delete(tid);
    }
    if (ctx.state.muxConnected) {
      this.updateHostState(ctx, { muxConnected: false });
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
    for (const [qid, host] of [...this.questionHostById.entries()]) {
      if (host === hostId) {
        this.pendingQuestions.delete(qid);
        this.questionHostById.delete(qid);
      }
    }
    for (const [tid, fork] of [...this.sideQuestionForks.entries()]) {
      if (fork.hostId === hostId) this.sideQuestionForks.delete(tid);
    }
  }

  shutdownAll(): void {
    this.shutDown = true;
    for (const hostId of [...this.connections.keys()]) {
      this.disconnectHost(hostId);
    }
    this.connections.clear();
  }

  /** Drop every pending waterfall / approval / question owned by one host generation. */
  private clearPendingForHost(hostId: string): void {
    for (const [eventId, wf] of [...this.pendingWaterfalls.entries()]) {
      if (wf.hostId !== hostId) continue;
      this.pendingWaterfalls.delete(eventId);
      if (wf.kind === 'approval' && wf.approval) {
        wf.approval.state = 'cancelled';
        this.pendingApprovals.delete(wf.approval.id);
        this.hooks.onApprovalResolved?.(wf.approval.id, wf.sessionId, 'cancelled');
      } else if (wf.kind === 'question' && wf.question) {
        wf.question.state = 'dismissed';
        this.pendingQuestions.delete(wf.question.id);
        this.questionHostById.delete(wf.question.id);
      }
    }
    for (const [approvalId, approval] of [...this.pendingApprovals.entries()]) {
      if (approval.hostId !== hostId) continue;
      approval.state = 'cancelled';
      this.pendingApprovals.delete(approvalId);
      this.hooks.onApprovalResolved?.(approvalId, approval.sessionId, 'cancelled');
    }
    for (const [qid, host] of [...this.questionHostById.entries()]) {
      if (host !== hostId) continue;
      const q = this.pendingQuestions.get(qid);
      if (q) q.state = 'dismissed';
      this.pendingQuestions.delete(qid);
      this.questionHostById.delete(qid);
    }
  }

  private async connectHostInternal(ctx: HostConnectionContext): Promise<HostConnectionContext> {
    const host = ctx.host;
    ctx.intentionalDisconnect = false;
    ctx.controlReady = false;
    ctx.controlBuffer = [];
    if (!host.dshUrl) {
      this.updateHostState(ctx, {
        reachability: 'offline',
        dshAuthState: 'token_required',
        lastError: 'DSH URL not configured — paste a `dsh web` launch URL or relay code in Hosts',
        muxConnected: false,
        hasShellAccess: this.executor.hasShellAccess(host),
      });
      return ctx;
    }

    const baseUrl = host.dshUrl.replace(/\/+$/, '');
    const start = Date.now();
    const authMode = host.authMode ?? (host.relayToken ? 'relay' : 'direct');
    const isPeer = authMode === 'peer' || host.kind === 'dsh-peer' || isPeerGatewayPort(baseUrl);
    const isRelay = authMode === 'relay' || host.kind === 'dsh-relay';
    const isGatewayBearer = isPeer || isRelay;
    const gatewayHeaders = isPeer ? { 'X-DSH-Gateway-Scope': 'local' } : undefined;
    const hasShellAccess = this.executor.hasShellAccess(host);
    let effectiveBearer: string | undefined;

    // Prepare credentials. Peer hosts use a peer bearer token (never a launch-token exchange);
    // generic relays use Bearer auth WITHOUT the peer-only `X-DSH-Gateway-Scope` header.
    if (isGatewayBearer) {
      const tok = host.relayToken || host.launchToken;
      if (!tok) {
        this.updateHostState(ctx, {
          reachability: 'offline',
          dshAuthState: 'relay_unpaired',
          lastError: isPeer ? 'Peer host is unpaired' : 'Relay host is unpaired',
          muxConnected: false,
          hasShellAccess,
        });
        return ctx;
      }
      effectiveBearer = tok;
      ctx.rpc = new DshRpcClient({
        baseUrl,
        authorization: `Bearer ${tok}`,
        extraHeaders: gatewayHeaders,
        spkiPin: host.spkiPin,
      });
    } else {
      // Direct launch-token exchange only for non-peer hosts (never for `dsh-peer://direct`).
      ctx.rpc = new DshRpcClient({ baseUrl, cookie: ctx.cookie, spkiPin: host.spkiPin });
      if (!ctx.cookie && host.launchToken) {
        const ex = await exchangeDirectLaunchToken(baseUrl, host.launchToken);
        if (ex.ok) {
          ctx.cookie = ex.cookie;
          ctx.rpc.updateCredentials({ cookie: ex.cookie });
        } else if (ex.kind === 'refused' && isPeerGatewayPort(baseUrl)) {
          // The standard `:58942` gateway expects Bearer auth directly.
          effectiveBearer = host.launchToken;
          ctx.rpc = new DshRpcClient({
            baseUrl,
            authorization: `Bearer ${host.launchToken}`,
            extraHeaders: { 'X-DSH-Gateway-Scope': 'local' },
            spkiPin: host.spkiPin,
          });
        } else {
          this.updateHostState(ctx, {
            reachability: 'offline',
            activeRoute: baseUrl,
            latencyMs: null,
            dshAuthState: 'offline',
            lastError: ex.message,
            muxConnected: false,
            hasShellAccess,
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
    if (!probeRes.ok && probeRes.error.code === 'unauthenticated' && !isGatewayBearer && host.launchToken) {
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
        ? isGatewayBearer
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
        hasShellAccess,
      });
      return ctx;
    }

    // Open /api/remote.mux; the generation is not ready until `$events` yields its opening frame.
    const oldMux = ctx.mux;
    ctx.mux = null;
    oldMux?.close();
    const mux = new DshMuxClient({
      baseUrl,
      cookie: isGatewayBearer ? undefined : ctx.cookie,
      authorization: effectiveBearer ? `Bearer ${effectiveBearer}` : undefined,
      extraHeaders: isPeer ? { 'X-DSH-Gateway-Scope': 'local' } : undefined,
      onSocketClose: () => {
        if (this.shutDown || ctx.intentionalDisconnect) return;
        this.handleGenerationLost(ctx, 'mux socket closed');
      },
    });

    try {
      await mux.start();
    } catch (err) {
      this.updateHostState(ctx, {
        reachability: 'online',
        activeRoute: baseUrl,
        latencyMs,
        dshAuthState: 'error',
        muxConnected: false,
        lastError: `RPC ok, mux connect failed: ${err instanceof Error ? err.message : String(err)}`,
        hasShellAccess,
      });
      this.scheduleReconnect(ctx);
      return ctx;
    }

    ctx.mux = mux;
    const ready = await this.awaitEventsReady(ctx, mux);
    if (!ready.ok) {
      const handle = ctx.eventsStream;
      ctx.eventsStream = null;
      try {
        handle?.cancel();
      } catch {
        // ignore
      }
      const failedMux = ctx.mux;
      ctx.mux = null;
      try {
        failedMux?.close();
      } catch {
        // ignore
      }
      this.updateHostState(ctx, {
        reachability: 'online',
        activeRoute: baseUrl,
        latencyMs,
        dshAuthState: 'error',
        muxConnected: false,
        lastError: ready.error,
        hasShellAccess,
      });
      this.scheduleReconnect(ctx);
      return ctx;
    }

    ctx.reconnectAttempt = 0;

    // Seed initial sessions BEFORE opening `session/control` so its projection baseline lands on
    // existing session rows rather than being dropped for unknown sessions.
    const rawList = Array.isArray(probeRes.value?.sessions)
      ? probeRes.value.sessions
      : Array.isArray(probeRes.value?.items)
        ? probeRes.value.items
        : [];
    this.ingestSessionSummaries(ctx, rawList);

    // Open `workspace/follow` stream
    ctx.workspaceStream = mux.openStream(
      'workspace/follow',
      {},
      {
        onItem: (frame) => this.handleWorkspaceFollowFrame(ctx, frame),
      },
    );

    // Open `session/control` stream (queues, jobs, projections). Frames arriving before the
    // initial summaries are flushed through a buffer (already ingested above; kept for safety).
    ctx.controlReady = true;
    ctx.controlStream = mux.openStream(
      'session/control',
      {},
      {
        onItem: (frame) => {
          if (!ctx.controlReady) {
            ctx.controlBuffer.push(frame);
            return;
          }
          this.handleSessionControlFrame(ctx, frame);
        },
      },
    );
    if (ctx.controlBuffer.length > 0) {
      const buffered = ctx.controlBuffer.splice(0);
      for (const frame of buffered) this.handleSessionControlFrame(ctx, frame);
    }

    this.updateHostState(ctx, {
      reachability: 'online',
      activeRoute: baseUrl,
      latencyMs,
      dshAuthState: 'ready',
      muxConnected: true,
      lastError: undefined,
      hasShellAccess,
      ...(ctx.hostHome ? { hostHome: ctx.hostHome, remoteHome: ctx.hostHome } : {}),
      ...(ready.version ? { harnessVersion: ready.version } : {}),
    });

    // Light capability / version probe in background (non-blocking)
    void this.probeCapabilities(ctx);
    if (!ready.version && !ctx.state.harnessVersion) {
      void this.probeHarnessVersion(ctx);
    }

    return ctx;
  }

  /**
   * Open `$events` and wait for its opening `ready` frame (8s budget). The ready frame is what
   * proves the host installed its listeners and binds every later `$events/result` to a clientId.
   */
  private awaitEventsReady(
    ctx: HostConnectionContext,
    mux: DshMuxClient,
  ): Promise<{ ok: true; version?: string } | { ok: false; error: string }> {
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve({ ok: false, error: 'no ready frame on $events within 8000ms' });
      }, 8_000);
      const finish = (
        result: { ok: true; version?: string } | { ok: false; error: string },
      ) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const handle = mux.openEventsStream({
        onItem: (raw) => {
          const frame =
            raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : ({} as Record<string, unknown>);
          if (!settled) {
            if (frame.type === 'ready') {
              if (typeof frame.clientId === 'string') ctx.clientId = frame.clientId;
              const hostObj = asRecord(frame.host);
              const home =
                hostObj && typeof hostObj.home === 'string'
                  ? hostObj.home
                  : typeof frame.hostHome === 'string'
                    ? frame.hostHome
                    : undefined;
              if (home) {
                ctx.hostHome = home;
                this.executor.setCachedRemoteHome(ctx.host.id, home);
              }
              const version = readVersionField(frame) ?? (hostObj ? readVersionField(hostObj) : undefined);
              finish({ ok: true, ...(version ? { version } : {}) });
            } else {
              finish({
                ok: false,
                error: `$events opened with "${String(frame.type)}", not "ready"`,
              });
            }
            return;
          }
          this.handleRemoteEventFrame(ctx, frame);
        },
        onError: (err) => {
          if (!settled) {
            finish({ ok: false, error: `$events failed: ${err.message}` });
            return;
          }
          if (!ctx.intentionalDisconnect && !this.shutDown) {
            this.handleGenerationLost(ctx, `$events stream error: ${err.message}`);
          }
        },
        onEnd: () => {
          if (!settled) {
            finish({ ok: false, error: '$events ended before its ready frame' });
            return;
          }
          if (!ctx.intentionalDisconnect && !this.shutDown) {
            this.handleGenerationLost(ctx, '$events stream ended');
          }
        },
      });
      ctx.eventsStream = handle;
    });
  }

  /** Tear down one connection generation (streams, mux, clientId, pending waterfalls) and retry. */
  private handleGenerationLost(ctx: HostConnectionContext, reason: string): void {
    if (ctx.intentionalDisconnect || this.shutDown) return;
    const events = ctx.eventsStream;
    ctx.eventsStream = null;
    try {
      events?.cancel();
    } catch {
      // ignore
    }
    const control = ctx.controlStream;
    ctx.controlStream = null;
    try {
      control?.cancel();
    } catch {
      // ignore
    }
    const workspace = ctx.workspaceStream;
    ctx.workspaceStream = null;
    try {
      workspace?.cancel();
    } catch {
      // ignore
    }
    const mux = ctx.mux;
    ctx.mux = null;
    try {
      mux?.close();
    } catch {
      // ignore
    }
    ctx.clientId = null;
    ctx.controlReady = false;
    ctx.controlBuffer = [];
    for (const [sid, follow] of [...this.follows.entries()]) {
      if (follow.hostId !== ctx.host.id) continue;
      try {
        follow.stream.cancel();
      } catch {
        // ignore
      }
      try {
        follow.jobStream?.cancel();
      } catch {
        // ignore
      }
      this.follows.delete(sid);
    }
    this.clearPendingForHost(ctx.host.id);
    this.updateHostState(ctx, {
      muxConnected: false,
      ...(reason ? { lastError: reason } : {}),
      dshAuthState: 'error',
    });
    this.scheduleReconnect(ctx);
  }

  /** Best-effort harness version discovery via the host shell (`dsh --version`). */
  private async probeHarnessVersion(ctx: HostConnectionContext): Promise<void> {
    try {
      if (!this.executor.hasShellAccess(ctx.host)) return;
      const res = await this.executor.runShell(ctx.host, 'dsh --version', { timeoutMs: 4_000 });
      const text = `${res.stdout}\n${res.stderr}`;
      const match = text.match(/(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/);
      if (match) {
        this.updateHostState(ctx, { harnessVersion: match[1] });
      }
    } catch {
      // Version is informational; ignore failures.
    }
  }

  private scheduleReconnect(ctx: HostConnectionContext): void {
    if (this.shutDown || ctx.intentionalDisconnect || ctx.reconnectTimer) return;
    ctx.reconnectAttempt += 1;
    const delayMs = Math.min(30_000, 1500 * Math.pow(1.6, Math.min(ctx.reconnectAttempt, 8)));
    ctx.reconnectTimer = setTimeout(() => {
      ctx.reconnectTimer = null;
      if (this.shutDown || ctx.intentionalDisconnect) return;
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
      // Read-only (or strict-arg-validation) probes: a missing-argument validation error still
      // proves the capability exists, while \`capability-unavailable\` proves it does not.
      ['goals', 'goals/pause', {}],
      ['subagents', 'subagents/prompt', {}],
      ['workspaceFiles', 'workspaceFiles/search', {}],
      ['terminal', 'terminal/list', {}],
    ];
    await Promise.all(
      checks.map(async ([key, ep, args]) => {
        const res = await ctx.rpc.call(ep, args);
        caps[key] = res.ok || res.error.code !== 'capability-unavailable';
        if (key === 'subagents' && !caps[key]) {
          const alt = await ctx.rpc.call('subagents/list', { parentSessionId: '__probe__' });
          caps[key] = alt.ok || alt.error.code !== 'capability-unavailable';
        }
      }),
    );
    // A2UI is a plugin-provided slash command/tool, not an RPC namespace: probe commands/list on
    // an existing session for the `/a2ui` command rather than claiming it unconditionally.
    const rawSessionId = [...this.sessions.values()].find((s) => s.hostId === ctx.host.id)?.rawId;
    if (rawSessionId) {
      try {
        const cmd = await ctx.rpc.call<unknown>('commands/list', { agentId: rawSessionId });
        if (cmd.ok && Array.isArray(cmd.value)) {
          caps.a2ui = cmd.value.some((c) => asRecord(c)?.name === 'a2ui');
        } else if (!cmd.ok && cmd.error.code === 'capability-unavailable') {
          caps.a2ui = false;
        }
      } catch {
        // leave a2ui unknown/false
      }
    }
    if (caps.a2ui === undefined) caps.a2ui = false;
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
          this.questionHostById.delete(wf.question.id);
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
        this.sessionBgTasks.delete(sid);
        this.sessionQueues.delete(sid);
        this.sessionSubagents.delete(sid);
        this.hooks.onSessionRemove?.(sid);
      } else if (eventName === 'api-session/status' && typeof args[0] === 'string') {
        const sid = makeUnifiedSessionId(ctx.host.id, args[0]);
        const sess = this.sessions.get(sid);
        // The host forwards positional args: \`[sessionId, running]\` (boolean). Tolerate an
        // object form from older/custom emitters too.
        const statusArg = args[1];
        const running =
          typeof statusArg === 'boolean'
            ? statusArg
            : typeof asRecord(statusArg)?.running === 'boolean'
              ? Boolean((asRecord(statusArg) as Record<string, unknown>).running)
              : undefined;
        if (sess && running !== undefined) {
          const wasRunning = sess.status === 'running';
          sess.status = running ? 'running' : 'idle';
          const obj = asRecord(statusArg);
          if (obj && typeof obj.unread === 'boolean') {
            sess.unread = obj.unread;
          }
          sess.updatedAt = new Date().toISOString();
          this.hooks.onSessionUpsert?.(sess);
          if (wasRunning && sess.status === 'idle') {
            this.hooks.onTurnCompleted?.(sess);
          }
        }
      } else if (eventName === 'api-session/activity' && typeof args[0] === 'string') {
        const sid = makeUnifiedSessionId(ctx.host.id, args[0]);
        const sess = this.sessions.get(sid);
        if (sess) {
          const payload = asRecord(args[1]);
          if (payload && typeof payload.running === 'boolean') {
            sess.status = payload.running ? 'running' : 'idle';
          }
          sess.updatedAt = new Date().toISOString();
          this.hooks.onSessionUpsert?.(sess);
        }
      } else if (eventName === 'api-session/error' && typeof args[0] === 'string') {
        const sid = makeUnifiedSessionId(ctx.host.id, args[0]);
        const sess = this.sessions.get(sid);
        const payload = asRecord(args[1]);
        const message =
          (typeof payload?.message === 'string' && payload.message) ||
          (typeof args[1] === 'string' && args[1]) ||
          'Session error';
        const notice: TurnErrorNotice = {
          kind: 'generic',
          ...(typeof payload?.code === 'string' || typeof payload?.code === 'number'
            ? { code: payload.code as string | number }
            : {}),
          title: '会话出错',
          message,
          rawError: payload ? JSON.stringify(payload) : undefined,
          createdAt: new Date().toISOString(),
        };
        if (sess) {
          sess.errorNotice = notice;
          sess.status = 'idle';
          this.hooks.onSessionUpsert?.(sess);
        }
        this.hooks.onError?.(sid, notice);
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
      const wait = asRecord(request.wait);
      const waitCallId =
        wait && typeof wait.callId === 'string' && wait.callId.trim() ? wait.callId.trim() : undefined;
      const first = items[0];
      const payload: AskQuestionPayload = {
        id: eventId,
        eventId,
        ...(waitCallId ? { callId: waitCallId } : {}),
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
      this.questionHostById.set(payload.id, ctx.host.id);
      if (waitCallId) this.questionHostById.set(waitCallId, ctx.host.id);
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
      this.hooks.onAskQuestion?.(sessionId, payload);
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

  private applyLegacyQueue(ctx: HostConnectionContext, rawSessionId: string, items: unknown[]): void {
    const sid = makeUnifiedSessionId(ctx.host.id, rawSessionId);
    const mapped: QueuedMessage[] = items.map((itemRaw, idx) => {
      const item = asRecord(itemRaw) ?? {};
      const message = asRecord(item.message) ?? {};
      const blocks = Array.isArray(message.content) ? (message.content as unknown[]) : [];
      const text = blocks
        .map((b) => {
          const rec = asRecord(b);
          return rec && rec.type === 'text' ? String(rec.text ?? '') : '';
        })
        .join('');
      const status: QueuedMessage['status'] = item.placement === 'steering' ? 'sending' : 'queued';
      const mappedMsg = this.mapInboxMessageToQueued(rawSessionId, message, String(item.id ?? `q-${idx}`), status);
      return { ...mappedMsg, text: mappedMsg.text || text };
    });
    this.sessionQueues.set(sid, mapped);
    const sess = this.sessions.get(sid);
    if (sess) {
      sess.queuedMessages = mapped;
      this.hooks.onSessionUpsert?.(sess);
    }
    this.hooks.onQueueUpdated?.(sid, mapped);
  }

  private mapInboxMessageToQueued(
    _rawSessionId: string,
    message: Record<string, unknown>,
    fallbackId: string,
    status: QueuedMessage['status'],
  ): QueuedMessage {
    const blocks = Array.isArray(message.content) ? (message.content as unknown[]) : [];
    const texts: string[] = [];
    const images: ImageAttachment[] = [];
    const attachments: FileAttachment[] = [];
    for (const raw of blocks) {
      const b = asRecord(raw);
      if (!b) continue;
      if (b.type === 'text' && typeof b.text === 'string') {
        texts.push(b.text);
      } else if (b.type === 'image') {
        const att = asRecord(b.attachment) ?? b;
        const attachmentId =
          (typeof att.attachmentId === 'string' && att.attachmentId) ||
          (typeof att.id === 'string' && att.id) ||
          undefined;
        const mediaType =
          (typeof att.mediaType === 'string' && att.mediaType) ||
          (typeof att.mimeType === 'string' && att.mimeType) ||
          'image/png';
        const dims = asRecord(att.originalDimensions);
        images.push({
          mimeType: mediaType,
          mediaType,
          ...(attachmentId ? { attachmentId, path: attachmentId } : {}),
          ...(typeof att.bytes === 'number' ? { bytes: att.bytes } : {}),
          ...(typeof att.width === 'number' ? { width: att.width } : {}),
          ...(typeof att.height === 'number' ? { height: att.height } : {}),
          ...(dims
            ? {
                originalDimensions: {
                  width: typeof dims.width === 'number' ? dims.width : 0,
                  height: typeof dims.height === 'number' ? dims.height : 0,
                },
              }
            : {}),
          ...(typeof att.name === 'string' ? { name: att.name } : {}),
        });
      } else if (b.type === 'file') {
        const att = asRecord(b.attachment) ?? b;
        const attachmentId =
          (typeof att.attachmentId === 'string' && att.attachmentId) ||
          (typeof att.id === 'string' && att.id) ||
          undefined;
        const bytes = typeof att.bytes === 'number' ? att.bytes : 0;
        attachments.push({
          name: typeof att.name === 'string' && att.name ? att.name : 'file',
          mimeType: typeof att.mimeType === 'string' ? att.mimeType : 'application/octet-stream',
          size: bytes,
          ...(attachmentId ? { attachmentId } : {}),
          ...(bytes > 0 ? { bytes } : {}),
        });
      }
    }
    return {
      id: typeof message.id === 'string' && message.id ? message.id : fallbackId,
      text: texts.join(''),
      ...(images.length > 0 ? { images } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
      createdAt: new Date().toISOString(),
      status,
    };
  }

  private applyJobs(ctx: HostConnectionContext, rawSessionId: string, jobs: unknown[]): void {
    const sid = makeUnifiedSessionId(ctx.host.id, rawSessionId);
    const mapped: BgTaskItem[] = jobs.map((jRaw, idx) => {
      const j = asRecord(jRaw) ?? {};
      const rawStatus = String(j.status ?? 'running').toLowerCase();
      const status: BgTaskItem['status'] =
        rawStatus === 'completed'
          ? 'done'
          : rawStatus === 'killed'
            ? 'killed'
            : rawStatus === 'failed'
              ? 'error'
              : 'running';
      const kindRaw = typeof j.kind === 'string' ? String(j.kind) : '';
      const kind: BgTaskItem['kind'] =
        kindRaw === 'schedule'
          ? 'cron'
          : kindRaw.includes('timer') || kindRaw === 'reminder'
            ? 'timer'
            : kindRaw === 'daemon'
              ? 'daemon'
              : 'command';
      const startedAt =
        typeof j.startedAt === 'number'
          ? new Date(j.startedAt).toISOString()
          : typeof j.startedAt === 'string'
            ? j.startedAt
            : new Date().toISOString();
      const finishedAt =
        typeof j.finishedAt === 'number'
          ? new Date(j.finishedAt).toISOString()
          : typeof j.finishedAt === 'string'
            ? j.finishedAt
            : undefined;
      return {
        id: String(j.id ?? `job-${idx}`),
        sessionId: sid,
        hostId: ctx.host.id,
        kind,
        title: String(j.label ?? j.kind ?? 'Background job'),
        command: typeof j.detail === 'string' ? j.detail : undefined,
        status,
        startedAt,
        ...(finishedAt ? { finishedAt } : {}),
        ...(typeof j.progress === 'string' ? { logTail: j.progress } : {}),
      };
    });
    this.sessionBgTasks.set(sid, mapped);
    const sess = this.sessions.get(sid);
    if (sess) {
      sess.activeTasksCount = mapped.filter((t) => t.status === 'running').length;
      this.hooks.onSessionUpsert?.(sess);
    }
    this.hooks.onTasksUpdated?.(sid, mapped);
  }

  private applyInboxProjection(ctx: HostConnectionContext, rawSessionId: string, value: unknown): void {
    const root = asRecord(value);
    if (!root) return;
    const items: QueuedMessage[] = [];
    const addList = (list: unknown[], isStep: boolean) => {
      for (let i = 0; i < list.length; i += 1) {
        const message = asRecord(list[i]);
        if (!message) continue;
        const source = asRecord(message.source);
        const kind = typeof source?.kind === 'string' ? source.kind : '';
        // next-turn is always queued; next-step is steering only for human prompts.
        const status: QueuedMessage['status'] = isStep && kind === 'user' ? 'sending' : 'queued';
        items.push(
          this.mapInboxMessageToQueued(
            rawSessionId,
            message,
            `q-${isStep ? 'step' : 'turn'}-${i}`,
            status,
          ),
        );
      }
    };
    addList(Array.isArray(root['next-turn']) ? (root['next-turn'] as unknown[]) : [], false);
    addList(Array.isArray(root['next-step']) ? (root['next-step'] as unknown[]) : [], true);
    const sid = makeUnifiedSessionId(ctx.host.id, rawSessionId);
    this.sessionQueues.set(sid, items);
    const sess = this.sessions.get(sid);
    if (sess) {
      sess.queuedMessages = items;
      this.hooks.onSessionUpsert?.(sess);
    }
    this.hooks.onQueueUpdated?.(sid, items);
  }

  private mapAskQuestionItems(rawQuestions: unknown[]): AskQuestionItem[] {
    return rawQuestions.map((qRaw, idx) => {
      const q = asRecord(qRaw) ?? {};
      const opts = Array.isArray(q.options)
        ? q.options.map((oRaw, oIdx) => {
            const o = asRecord(oRaw) ?? {};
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
  }

  private applyUserQuestionsProjection(
    ctx: HostConnectionContext,
    rawSessionId: string,
    sid: string,
    uq: Record<string, unknown>,
  ): boolean {
    const active = Array.isArray(uq.active) ? (uq.active as unknown[]) : [];
    const settled = Array.isArray(uq.settled) ? (uq.settled as unknown[]) : [];
    const sess = this.sessions.get(sid);
    const activeCallIds = new Set<string>();
    let changed = false;
    for (const rawEntry of active) {
      const entry = asRecord(rawEntry);
      if (!entry) continue;
      const callId = typeof entry.callId === 'string' ? entry.callId.trim() : '';
      if (!callId) continue;
      activeCallIds.add(callId);
      const already = [...this.pendingQuestions.values()].some(
        (q) => q.id === callId || q.callId === callId,
      );
      if (already) continue;
      const questionsRaw = Array.isArray(entry.questions) ? (entry.questions as unknown[]) : [];
      const items = this.mapAskQuestionItems(questionsRaw);
      const firstRaw = asRecord(questionsRaw[0]) ?? {};
      const planReview = extractPlanReviewFromQuestion(firstRaw) ?? undefined;
      const first = items[0];
      const payload: AskQuestionPayload = {
        id: callId,
        eventId: callId,
        callId,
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
      this.questionHostById.set(payload.id, ctx.host.id);
      if (sess) {
        const lastMsg = sess.messages[sess.messages.length - 1];
        if (lastMsg && lastMsg.role === 'assistant' && !lastMsg.askQuestion) {
          lastMsg.askQuestion = payload;
        } else if (!sess.messages.some((m) => m.askQuestion?.id === callId)) {
          sess.messages.push({
            id: `ask-${callId}`,
            role: 'assistant',
            time: new Date().toTimeString().slice(0, 5),
            text: payload.prompt,
            askQuestion: payload,
          });
        }
        if (planReview) {
          sess.planMode = {
            active: true,
            planMarkdown: planReview.planMarkdown,
            awaitingReview: true,
            updatedAt: new Date().toISOString(),
          };
          this.hooks.onPlanModeUpdated?.(sid, sess.planMode);
        }
        changed = true;
      }
      this.hooks.onAskQuestion?.(sid, payload);
    }
    // Retire projection-only pending questions that are no longer active.
    for (const [qid, q] of [...this.pendingQuestions.entries()]) {
      if (this.questionHostById.get(qid) !== ctx.host.id) continue;
      if (q.eventId && this.pendingWaterfalls.has(q.eventId)) continue;
      const pid = q.callId ?? q.id;
      if (activeCallIds.has(pid) || activeCallIds.has(q.id)) continue;
      const wasSettled = settled.some((s) => {
        const rec = asRecord(s);
        return rec && (rec.callId === pid || rec.callId === q.id || rec.id === pid);
      });
      if (wasSettled || active.length === 0) {
        q.state = wasSettled ? 'submitted' : 'dismissed';
        this.pendingQuestions.delete(qid);
        this.questionHostById.delete(qid);
        if (sess) {
          for (const m of sess.messages) {
            if (m.askQuestion && (m.askQuestion.id === qid || m.askQuestion.callId === pid)) {
              m.askQuestion.state = wasSettled ? 'submitted' : 'dismissed';
            }
          }
          changed = true;
        }
      }
    }
    return changed;
  }

  private applySubagentCatalogProjection(
    ctx: HostConnectionContext,
    rawSessionId: string,
    sid: string,
    value: unknown,
  ): SubagentTreeState | null {
    const arr = Array.isArray(value)
      ? value
      : Array.isArray(asRecord(value)?.entries)
        ? (asRecord(value)!.entries as unknown[])
        : Array.isArray(asRecord(value)?.children)
          ? (asRecord(value)!.children as unknown[])
          : [];
    const validModes = new Set(['one-shot', 'continuable', 'external', 'diagnostic']);
    const nodes = arr.map((eRaw, i) => {
      const e = asRecord(eRaw) ?? {};
      const id = String(e.id ?? e.childSessionId ?? e.name ?? `sub-${i}`);
      const rawMode = typeof e.mode === 'string' ? e.mode : 'continuable';
      const mode = (validModes.has(rawMode)
        ? rawMode
        : rawMode === 'unknown'
          ? 'diagnostic'
          : 'continuable') as SubagentTreeState['nodes'][number]['mode'];
      const childSess = this.sessions.get(makeUnifiedSessionId(ctx.host.id, id));
      const status = childSess?.status === 'running' ? 'running' : 'inactive';
      return {
        id,
        name: String(e.label ?? e.name ?? e.id ?? `subagent-${i + 1}`),
        childSessionId: id,
        parentSessionId: rawSessionId,
        mode,
        status,
        description: typeof e.label === 'string' ? e.label : undefined,
        updatedAt:
          typeof e.createdAt === 'number' ? new Date(e.createdAt).toISOString() : undefined,
      };
    });
    return {
      active: nodes.length > 0,
      sessionId: sid,
      runningCount: nodes.filter((n) => n.status === 'running').length,
      nodes,
      updatedAt: new Date().toISOString(),
    };
  }

  private applyProjectionMap(
    ctx: HostConnectionContext,
    rawSessionId: string,
    projMap: Record<string, unknown>,
  ): void {
    const sid = makeUnifiedSessionId(ctx.host.id, rawSessionId);
    const sess = this.sessions.get(sid);
    if (!sess) {
      // Even without a session row, inbox/queue projections are useful and queue updates are
      // independent of the session list.
      if ('inbox' in projMap) this.applyInboxProjection(ctx, rawSessionId, projMap.inbox);
      return;
    }
    let changed = false;
    const now = new Date().toISOString();

    if (typeof projMap.title === 'string' && projMap.title.trim()) {
      sess.title = projMap.title.trim();
      changed = true;
    }
    if ('agentPreset' in projMap) {
      const ap = projMap.agentPreset;
      const next = typeof ap === 'string' && ap.trim() ? ap.trim() : undefined;
      if (sess.agentPresetId !== next) {
        sess.agentPresetId = next;
        changed = true;
      }
    }
    const permRaw = projMap.permissionPreset ?? projMap.permissions;
    if (permRaw !== undefined) {
      const pObj = asRecord(permRaw);
      const next = typeof permRaw === 'string'
        ? permRaw
        : typeof pObj?.current === 'string'
          ? pObj.current
          : typeof pObj?.currentValue === 'string'
            ? pObj.currentValue
            : undefined;
      if (next && sess.permissionPresetId !== next) {
        sess.permissionPresetId = next;
        changed = true;
      }
    }
    if (projMap.modelSelection && typeof projMap.modelSelection === 'object') {
      const ms = projMap.modelSelection as Record<string, unknown>;
      const active = (asRecord(ms.next) ?? asRecord(ms.lastUsed)) as Record<string, unknown> | undefined;
      if (active && typeof active.model === 'string') {
        sess.model = active.provider ? `${active.provider}/${active.model}` : active.model;
        if (typeof active.reasoningEffort === 'string') sess.thoughtLevel = active.reasoningEffort;
        changed = true;
      }
    }
    if ('goal' in projMap) {
      const g = asRecord(projMap.goal);
      if (g) {
        sess.goal = mapGoalProjectionToSnapshot(g, sess.goal, now);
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
    const planRaw = asRecord(projMap.plan);
    if (planRaw) {
      const active = Boolean(planRaw.active);
      const pending = Boolean(planRaw.pending);
      sess.planMode = {
        active,
        awaitingReview: pending,
        planMarkdown: sess.planMode?.planMarkdown,
        updatedAt: now,
      };
      this.hooks.onPlanModeUpdated?.(sid, sess.planMode);
      changed = true;
    }
    if ('subagentCatalog' in projMap) {
      const tree = this.applySubagentCatalogProjection(ctx, rawSessionId, sid, projMap.subagentCatalog);
      if (tree) {
        this.sessionSubagents.set(sid, tree);
        sess.subagents = tree;
        sess.activeSubagentsCount = tree.runningCount;
        sess.hasSwarm = tree.nodes.length > 0;
        this.hooks.onSubagentsUpdated?.(sid, tree);
        changed = true;
      }
    }
    if ('inbox' in projMap) {
      this.applyInboxProjection(ctx, rawSessionId, projMap.inbox);
      changed = true;
    }
    const tokenUsage = asRecord(projMap.tokenUsage);
    if (tokenUsage) {
      const patch = parseTokenUsageProjection(tokenUsage);
      sess.usage = { ...sess.usage, ...patch };
      changed = true;
    }
    const pressure = asRecord(projMap.contextPressure);
    if (pressure) {
      const next: Record<string, number> = {};
      if (typeof pressure.contextWindow === 'number') next.size = pressure.contextWindow;
      const used =
        typeof pressure.projectedTokens === 'number'
          ? pressure.projectedTokens
          : typeof pressure.pressureTokens === 'number'
            ? pressure.pressureTokens
            : undefined;
      if (used !== undefined) next.used = used;
      sess.usage = { ...sess.usage, ...next };
      changed = true;
    }
    const stats = asRecord(projMap.sessionStats);
    if (stats) {
      sess.usage = { ...sess.usage, ...stats } as typeof sess.usage;
      changed = true;
    }
    const userQuestions = asRecord(projMap.userQuestions);
    if (userQuestions) {
      if (this.applyUserQuestionsProjection(ctx, rawSessionId, sid, userQuestions)) changed = true;
    }
    const a2uiAsk = asRecord(projMap.a2uiAsk);
    if (a2uiAsk && Array.isArray(a2uiAsk.active)) {
      const activeIds = new Set(
        (a2uiAsk.active as unknown[])
          .map((e) => asRecord(e)?.callId)
          .filter((id): id is string => typeof id === 'string'),
      );
      for (const msg of sess.messages) {
        for (const card of msg.a2uiCards ?? []) {
          const callId = card.callId ?? card.toolCallId;
          if (callId && activeIds.has(callId) && card.isAsk && card.askStatus !== 'pending') {
            card.askStatus = 'pending';
            card.answered = false;
            changed = true;
          }
        }
      }
    }
    if (changed) {
      this.hooks.onSessionUpsert?.(sess);
    }
  }

  private handleSessionControlFrame(ctx: HostConnectionContext, raw: unknown): void {
    if (!raw || typeof raw !== 'object') return;
    const frame = raw as Record<string, unknown>;
    const type = typeof frame.type === 'string' ? frame.type : '';

    if (type === 'baseline' && frame.value && typeof frame.value === 'object') {
      const val = frame.value as Record<string, unknown>;
      const queues = asRecord(val.queues);
      if (queues) {
        for (const [rawSid, list] of Object.entries(queues)) {
          if (Array.isArray(list)) this.applyLegacyQueue(ctx, rawSid, list);
        }
      }
      const jobs = asRecord(val.jobs);
      if (jobs) {
        for (const [rawSid, list] of Object.entries(jobs)) {
          if (Array.isArray(list)) this.applyJobs(ctx, rawSid, list);
        }
      }
      const projections = asRecord(val.projections);
      if (projections) {
        for (const [rawSid, block] of Object.entries(projections)) {
          const b = asRecord(block);
          if (!b) continue;
          const values = asRecord(b.values) ?? b;
          this.applyProjectionMap(ctx, rawSid, values);
        }
      }
    } else if (type === 'queue' && typeof frame.sessionId === 'string' && Array.isArray(frame.items)) {
      this.applyLegacyQueue(ctx, frame.sessionId, frame.items);
    } else if (type === 'jobs' && typeof frame.sessionId === 'string' && Array.isArray(frame.jobs)) {
      this.applyJobs(ctx, frame.sessionId, frame.jobs);
    } else if (type === 'projection' && typeof frame.sessionId === 'string') {
      const map: Record<string, unknown> = {};
      if (Array.isArray(frame.changes)) {
        for (const ch of frame.changes) {
          const c = asRecord(ch);
          if (c && typeof c.key === 'string') map[c.key] = c.val ?? c.value;
        }
      } else if (typeof frame.key === 'string') {
        map[frame.key] = frame.value;
      }
      this.applyProjectionMap(ctx, frame.sessionId, map);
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
      const permProjRaw = proj?.permissionPreset ?? proj?.permissions;
      const permProjObj = asRecord(permProjRaw);
      const permissionFromProj =
        typeof permProjRaw === 'string'
          ? permProjRaw
          : typeof permProjObj?.current === 'string'
            ? permProjObj.current
            : typeof permProjObj?.currentValue === 'string'
              ? permProjObj.currentValue
              : undefined;
      const planProj = asRecord(proj?.plan);
      const goalProj = asRecord(proj?.goal);
      const usagePatch: Record<string, number> = {};
      const tokenProj = asRecord(proj?.tokenUsage);
      if (tokenProj) Object.assign(usagePatch, parseTokenUsageProjection(tokenProj));
      const pressureProj = asRecord(proj?.contextPressure);
      if (pressureProj) {
        if (typeof pressureProj.contextWindow === 'number') usagePatch.size = pressureProj.contextWindow;
        const used =
          typeof pressureProj.projectedTokens === 'number'
            ? pressureProj.projectedTokens
            : typeof pressureProj.pressureTokens === 'number'
              ? pressureProj.pressureTokens
              : undefined;
        if (used !== undefined) usagePatch.used = used;
      }
      const statsProj = asRecord(proj?.sessionStats);
      if (statsProj) Object.assign(usagePatch, statsProj);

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
        permissionPresetId:
          meta.permissionPresetId ?? permissionFromProj ?? existing?.permissionPresetId,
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
        goal:
          'goal' in (proj ?? {})
            ? goalProj
              ? mapGoalProjectionToSnapshot(goalProj, existing?.goal, new Date().toISOString())
              : null
            : existing?.goal,
        planMode: planProj
          ? {
              active: Boolean(planProj.active),
              awaitingReview: Boolean(planProj.pending),
              planMarkdown: existing?.planMode?.planMarkdown,
              updatedAt: new Date().toISOString(),
            }
          : existing?.planMode,
        todos: existing?.todos,
        plan: existing?.plan,
        usage: { ...(existing?.usage ?? {}), ...usagePatch },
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
    const existingFollow = this.follows.get(sessionId);
    if (existingFollow) {
      if (!existingFollow.snapshotResolved) await this.waitForFollowSnapshot(existingFollow);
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
      jobStream: null,
      snapshotResolved: false,
      snapshotWaiters: [],
    };

    const handle = ctx.mux.openStream(
      'session/follow',
      {
        request: {
          address: { kind: 'session', sessionId: parsed.rawId },
          maxMessages: 80,
          assistantStream: true,
          activate: true,
        },
      },
      {
        onItem: (frame) => this.handleSessionFollowFrame(followRecord, frame),
        onEnd: () => {
          if (this.follows.get(sessionId) === followRecord) {
            this.follows.delete(sessionId);
            followRecord.jobStream?.cancel();
          }
        },
        onError: () => {
          if (this.follows.get(sessionId) === followRecord) {
            this.follows.delete(sessionId);
            followRecord.jobStream?.cancel();
          }
        },
      },
    );
    // `session/follow` stream expects `{ request: { address, maxMessages, assistantStream, activate } }`.
    followRecord.stream = handle;
    this.follows.set(sessionId, followRecord);

    // Harness 0.1.7+: background jobs arrive on a per-session `job/list` stream.
    followRecord.jobStream = ctx.mux.openStream(
      'job/list',
      { request: { sessionId: parsed.rawId } },
      {
        onItem: (frame) => {
          const f = asRecord(frame);
          if (!f || f.type !== 'rows' || !Array.isArray(f.jobs)) return;
          this.applyJobs(ctx, parsed.rawId, f.jobs);
        },
      },
    );

    await this.waitForFollowSnapshot(followRecord);
    return this.sessions.get(sessionId);
  }

  private waitForFollowSnapshot(follow: ActiveSessionFollow): Promise<void> {
    if (follow.snapshotResolved) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      follow.snapshotWaiters.push(finish);
      setTimeout(finish, 5_000);
    });
  }

  private resolveFollowSnapshotWaiters(follow: ActiveSessionFollow): void {
    follow.snapshotResolved = true;
    const waiters = follow.snapshotWaiters.splice(0);
    for (const w of waiters) w();
  }

  unfollowSession(sessionId: string): void {
    const existing = this.follows.get(sessionId);
    if (!existing) return;
    existing.stream.cancel();
    existing.jobStream?.cancel();
    this.follows.delete(sessionId);
  }

  private handleSessionFollowFrame(follow: ActiveSessionFollow, raw: unknown): void {
    if (!raw || typeof raw !== 'object') return;
    const frame = raw as Record<string, unknown>;
    const sess = this.sessions.get(follow.sessionId);
    const ctx = this.connections.get(follow.hostId);

    if (frame.type === 'snapshot') {
      follow.cursor = typeof frame.cursor === 'number' ? frame.cursor : -1;
      follow.hasMore = Boolean(frame.hasMore);
      const records = Array.isArray(frame.records) ? (frame.records as DshSessionHistoryRecord[]) : [];
      const fresh = createSessionFoldState(follow.sessionId);
      for (const rec of records) {
        if (rec?.event) foldSessionEventIntoState(fresh, rec.event);
      }
      // Replace the follow fold with the fresh fold's state.
      follow.fold.messages = fresh.messages;
      follow.fold.goal = fresh.goal;
      follow.fold.todos = fresh.todos;
      follow.fold.planMode = fresh.planMode;
      follow.fold.usage = fresh.usage;
      follow.fold.activeAssistantId = fresh.activeAssistantId;
      follow.fold.activeAttemptId = fresh.activeAttemptId;
      follow.fold.lastSeq = fresh.lastSeq;
      follow.fold.a2uiCardsByCallId = fresh.a2uiCardsByCallId;
      follow.fold.toolById = fresh.toolById;
      follow.fold.assistantByTurnStep = fresh.assistantByTurnStep;

      const projBlock = asRecord(frame.projections);
      const projValues = (projBlock && asRecord(projBlock.values)) ?? projBlock ?? {};
      if (ctx && Object.keys(projValues).length > 0) {
        this.applyProjectionMap(ctx, follow.rawId, projValues as Record<string, unknown>);
      }

      if (sess) {
        sess.messages = fresh.messages;
        if (fresh.goal !== null && !('goal' in projValues)) sess.goal = fresh.goal;
        if (fresh.todos.length > 0 && !('todos' in projValues)) {
          sess.todos = fresh.todos;
          sess.plan = fresh.todos.map((t, i) => ({
            id: t.id ?? `s-${i}`,
            content: t.content,
            status: t.status,
          }));
        }
        if (fresh.planMode !== null && !('plan' in projValues)) sess.planMode = fresh.planMode;
        if (Object.keys(fresh.usage).length > 0) {
          sess.usage = { ...sess.usage, ...fresh.usage };
        }
        // A reconnect mid-answer carries the compact prefix this generation missed.
        const baseline = asRecord(frame.assistantStream);
        const activeAttempt = baseline ? asRecord(baseline.activeAttempt) : undefined;
        if (activeAttempt) {
          const attemptId =
            typeof activeAttempt.attemptId === 'string' ? activeAttempt.attemptId : '';
          if (attemptId) {
            foldCompactAssistantStreamIntoState(
              follow.fold,
              attemptId,
              activeAttempt.stream,
              typeof frame.time === 'number' ? (frame.time as number) : Date.now(),
            );
            sess.messages = follow.fold.messages;
            sess.status = 'running';
          }
        }
        sess.updatedAt = new Date().toISOString();
        this.hooks.onSessionUpsert?.(sess);
      }
      this.resolveFollowSnapshotWaiters(follow);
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
        if (sess) {
          sess.messages = follow.fold.messages;
          sess.status = 'running';
          if (delta.errorNotice) {
            sess.errorNotice = delta.errorNotice;
            this.hooks.onError?.(follow.sessionId, delta.errorNotice);
          }
          if (delta.messageId && (delta.textDelta || delta.thinkingDelta)) {
            this.hooks.onSessionDelta?.(follow.sessionId, delta.messageId, {
              textDelta: delta.textDelta,
              thinkingDelta: delta.thinkingDelta,
            });
          } else if (delta.sessionChanged) {
            this.hooks.onSessionUpsert?.(sess);
          }
        }
      } else if (af.type === 'start') {
        if (sess) {
          sess.status = 'running';
          this.hooks.onSessionUpsert?.(sess);
        }
      } else if (af.type === 'end') {
        if (sess) {
          sess.messages = follow.fold.messages;
          this.hooks.onSessionUpsert?.(sess);
        }
      }
      return;
    }

    // Durable history record (either a bare record or `{type:'event', event:{…}}`)
    const rawEv = frame.event ?? frame;
    const ev = (typeof rawEv === 'object' && rawEv !== null ? rawEv : undefined) as
      | DshSessionWireEvent
      | undefined;
    if (ev && typeof ev.type === 'string') {
      const delta = foldSessionEventIntoState(follow.fold, ev);
      if (sess) {
        sess.messages = follow.fold.messages;
        sess.updatedAt = new Date().toISOString();
        if (delta.goalChanged) {
          sess.goal = follow.fold.goal;
          this.hooks.onGoalUpdated?.(follow.sessionId, follow.fold.goal);
        }
        if (delta.todosChanged) {
          sess.todos = follow.fold.todos;
          sess.plan = follow.fold.todos.map((t, i) => ({
            id: t.id ?? `s-${i}`,
            content: t.content,
            status: t.status,
          }));
          this.hooks.onTodosUpdated?.(follow.sessionId, follow.fold.todos);
        }
        if (delta.planModeChanged) {
          sess.planMode = follow.fold.planMode;
          this.hooks.onPlanModeUpdated?.(follow.sessionId, follow.fold.planMode);
        }
        if (delta.a2uiCard) {
          this.hooks.onA2uiSurfaceUpdated?.(follow.sessionId, delta.a2uiCard);
        }
        if (delta.errorNotice) {
          sess.errorNotice = delta.errorNotice;
          this.hooks.onError?.(follow.sessionId, delta.errorNotice);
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
  }

  async loadSessionHistoryPage(
    sessionId: string,
    opts?: { beforeSeq?: number; limit?: number },
  ): Promise<{ messages: ChatMessage[]; hasMore: boolean; nextBeforeSeq?: number }> {
    const parsed = parseUnifiedSessionId(sessionId);
    if (!parsed) return { messages: [], hasMore: false };
    const ctx = await this.ensureHostConnection(parsed.hostId);
    let follow = this.follows.get(sessionId);
    if (!follow) {
      await this.followSession(sessionId).catch(() => undefined);
      follow = this.follows.get(sessionId);
    }
    if (follow && !follow.snapshotResolved) {
      await this.waitForFollowSnapshot(follow);
    }
    const throughSeq = follow ? follow.cursor : -1;

    const res = await ctx.rpc.callRequest<{
      records?: DshSessionHistoryRecord[];
      hasMore?: boolean;
      nextBeforeSeq?: number;
    }>('session/page', {
      address: { kind: 'session', sessionId: parsed.rawId },
      throughSeq,
      ...(typeof opts?.beforeSeq === 'number' ? { beforeSeq: opts.beforeSeq } : {}),
      maxMessages: opts?.limit ?? 80,
    });
    if (!res.ok) {
      return { messages: this.sessions.get(sessionId)?.messages ?? [], hasMore: false };
    }
    const records = Array.isArray(res.value?.records) ? res.value.records : [];
    const folded = foldHistoryRecordsToMessages(sessionId, records);
    const seqs = records
      .map((rec) => rec?.event?.seq)
      .filter((s): s is number => typeof s === 'number' && Number.isFinite(s));
    const nextBeforeSeq =
      typeof res.value?.nextBeforeSeq === 'number'
        ? res.value.nextBeforeSeq
        : seqs.length > 0
          ? Math.min(...seqs)
          : undefined;
    return {
      messages: folded.messages,
      hasMore: Boolean(res.value?.hasMore),
      ...(nextBeforeSeq !== undefined ? { nextBeforeSeq } : {}),
    };
  }

  // ======================== Session Mutations ========================

  private engineOf(sess: UnifiedSession | undefined): SessionEngine {
    return sess?.engine ?? 'dsh-live';
  }

  private normalizeDataBase64(data: string): string {
    return data.replace(/^data:[^,]+,/, '');
  }

  /** Build `session/prompt` content parts (uploading staged file bytes when needed). */
  private async buildPromptContent(
    ctx: HostConnectionContext,
    rawSessionId: string,
    req: SendPromptRequest,
  ): Promise<{
    parts: Array<Record<string, unknown>>;
    commandAttachments: Array<Record<string, unknown>>;
  }> {
    const parts: Array<Record<string, unknown>> = [];
    const commandAttachments: Array<Record<string, unknown>> = [];
    const text = (req.text || '').trim();

    if (Array.isArray(req.mcpContexts) && req.mcpContexts.length > 0) {
      const lines = req.mcpContexts.map((mcp) => {
        const title = mcp.title || mcp.serverName || 'MCP';
        const uri = mcp.resourceUri || mcp.uri;
        const header = `[MCP context: ${title}${uri ? ` (${uri})` : ''}]`;
        const body = mcp.text || '';
        return `${header}\n${body}`.trim();
      });
      const contextBlock = lines.filter(Boolean).join('\n\n');
      if (contextBlock) {
        parts.push({ type: 'text', text: text ? `${contextBlock}\n\n${text}` : contextBlock });
      } else if (text) {
        parts.push({ type: 'text', text });
      }
    } else if (text) {
      parts.push({ type: 'text', text });
    }

    if (Array.isArray(req.images)) {
      for (const img of req.images) {
        const b64 = typeof img.data === 'string' ? this.normalizeDataBase64(img.data) : '';
        if (!b64) continue;
        const mediaType = img.mimeType || img.mediaType || 'image/png';
        const filePart: Record<string, unknown> = {
          type: 'image',
          mediaType,
          data: b64,
          ...(img.name ? { name: img.name } : {}),
        };
        parts.push(filePart);
        commandAttachments.push({ ...filePart });
      }
    }

    if (Array.isArray(req.attachments)) {
      const MAX_DIRECT_UPLOAD_BYTES = 2 * 1024 * 1024;
      for (const att of req.attachments) {
        const rec = att as unknown as Record<string, unknown>;
        let receiptId = typeof rec.receiptId === 'string' ? rec.receiptId : '';
        const rawData = typeof att.data === 'string' ? this.normalizeDataBase64(att.data) : '';
        if (!receiptId && rawData) {
          const buf = Buffer.from(rawData, 'base64');
          if (buf.length > 0 && buf.length <= MAX_DIRECT_UPLOAD_BYTES) {
            const uploaded = await ctx.rpc.uploadFileBinary(
              rawSessionId,
              att.name || 'attachment',
              buf,
            );
            if (!uploaded.ok) {
              const err = new Error(uploaded.error.message || 'File upload failed');
              (err as unknown as { code?: string }).code = uploaded.error.code;
              throw err;
            }
            receiptId = uploaded.value.receiptId;
            // Keep the stored receipt on the attachment for future retries.
            (rec as { receiptId?: string }).receiptId = receiptId;
          }
        }
        if (receiptId) {
          parts.push({ type: 'file', receiptId });
          commandAttachments.push({ type: 'file', receiptId });
        } else if (att.textContent) {
          parts.push({ type: 'text', text: `\n[Attached ${att.name}]\n${att.textContent}` });
        }
      }
    }

    return { parts, commandAttachments };
  }

  /** Execute a slash command line and throw a real error when the host reports one. */
  private async runCommandLine(
    ctx: HostConnectionContext,
    rawSessionId: string,
    line: string,
    submittedAttachments: Array<Record<string, unknown>> = [],
  ): Promise<{ matched: boolean; error?: string }> {
    const res = await ctx.rpc.call<unknown>('commands/execute', {
      agentId: rawSessionId,
      line,
      submittedAttachments,
    });
    if (!res.ok) {
      const err = new Error(res.error.message || 'commands/execute failed');
      (err as unknown as { code?: string }).code = res.error.code;
      throw err;
    }
    const exec = asRecord(res.value) ?? {};
    if (exec.commandId === undefined || exec.commandId === null) {
      return { matched: false };
    }
    const result = asRecord(exec.result);
    if (result && result.kind === 'error') {
      const err = new Error(
        typeof result.text === 'string' && result.text ? result.text : `Command failed: ${line}`,
      );
      (err as unknown as { code?: string }).code = 'command-failed';
      throw err;
    }
    return { matched: true };
  }

  async createSession(req: CreateSessionRequest): Promise<UnifiedSession> {
    const ctx = await this.ensureHostConnection(req.hostId);
    // `permissionPreset` is NOT a declared `session/create` argument; it is applied afterwards.
    const createPayload: Record<string, unknown> = {
      cwd: req.workspace,
      ...(req.agentPresetId ? { agentPreset: req.agentPresetId } : {}),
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
      const renameRes = await ctx.rpc.callRequest('session/rename', {
        sessionId: rawId,
        title: req.title.trim(),
      });
      if (renameRes.ok) created.title = req.title.trim();
    }
    if (req.model || req.thoughtLevel || req.provider) {
      await this.selectSessionModel(created.id, req.model || '', req.thoughtLevel, req.provider).catch(
        () => undefined,
      );
    }
    if (req.agentPresetId) {
      await ctx.rpc
        .call('agentPresets/select', { agentId: rawId, agentPreset: req.agentPresetId })
        .catch(() => undefined);
      created.agentPresetId = req.agentPresetId;
    }
    if (req.mode === 'plan') {
      await this.runCommandLine(ctx, rawId, '/plan').catch(() => undefined);
    }
    if (req.permissionPresetId) {
      await this.runCommandLine(ctx, rawId, `/permission ${req.permissionPresetId}`).catch(
        () => undefined,
      );
      created.permissionPresetId = req.permissionPresetId;
      this.store.setSessionMeta(created.id, { permissionPresetId: req.permissionPresetId });
    }

    await this.followSession(created.id);
    this.hooks.onSessionUpsert?.(created);

    if (
      req.prompt?.trim() ||
      (req.images && req.images.length > 0) ||
      (req.attachments && req.attachments.length > 0) ||
      (req.mcpContexts && req.mcpContexts.length > 0)
    ) {
      await this.sendPrompt(created.id, {
        text: req.prompt,
        images: req.images,
        attachments: req.attachments,
        mcpContexts: req.mcpContexts,
      });
    }
    return created;
  }

  async sendPrompt(sessionId: string, req: SendPromptRequest): Promise<SendPromptResult> {
    const parsed = parseUnifiedSessionId(sessionId);
    if (!parsed) throw new Error(`Invalid sessionId: ${sessionId}`);
    const ctx = await this.ensureHostConnection(parsed.hostId);
    let sess = this.sessions.get(sessionId);
    const engine = this.engineOf(sess);

    // Leaving plan mode before sending a normal prompt.
    if (req.exitPlanMode) {
      const planActive = Boolean(sess?.planMode?.active);
      if (planActive) {
        await this.runCommandLine(ctx, parsed.rawId, '/plan off');
      }
    }

    const text = (req.text || '').trim();
    const imageCount = Array.isArray(req.images)
      ? req.images.filter((i) => typeof i.data === 'string' && i.data.length > 0).length
      : 0;
    const fileCount = Array.isArray(req.attachments)
      ? req.attachments.filter((a) => Boolean(a.data) || Boolean(a.receiptId)).length
      : 0;
    const attachmentCount = imageCount + fileCount;

    // Slash commands are adjudicated against `commands/list`; unregistered or bare-mismatched
    // lines fall through to `session/prompt` (that is how `/skill-name` works).
    if (text.startsWith('/') && !text.startsWith('//')) {
      const catalogRes = await ctx.rpc.call<unknown>('commands/list', { agentId: parsed.rawId });
      const catalog = catalogRes.ok && Array.isArray(catalogRes.value)
        ? catalogRes.value.map((r) => asRecord(r)).filter((r): r is Record<string, unknown> => Boolean(r))
        : [];
      const sepIdx = text.search(/\s/);
      const bare = sepIdx < 0;
      const name = (bare ? text : text.slice(0, sepIdx)).slice(1);
      const descriptor = name ? catalog.find((c) => c.name === name) : undefined;
      const takesArgs = descriptor ? descriptor.input !== null && descriptor.input !== undefined : false;
      if (descriptor && (takesArgs || bare)) {
        const input = asRecord(descriptor.input);
        const acceptsAttachments = Boolean(input?.attachments) || Boolean(input?.images);
        if (attachmentCount > 0 && !acceptsAttachments) {
          const err = new Error(`Command /${name} does not accept attachments`);
          (err as unknown as { code?: string }).code = 'session/attachment-invalid';
          throw err;
        }
        const { commandAttachments } = await this.buildPromptContent(ctx, parsed.rawId, req);
        const cmdRes = await ctx.rpc.call<unknown>('commands/execute', {
          agentId: parsed.rawId,
          line: text,
          submittedAttachments: commandAttachments,
        });
        if (!cmdRes.ok) {
          if (cmdRes.error.code !== 'capability-unavailable') {
            const err = new Error(cmdRes.error.message || 'commands/execute failed');
            (err as unknown as { code?: string }).code = cmdRes.error.code;
            throw err;
          }
          // Old host without a command gateway: fall through to prompt.
        } else {
          const execObj = asRecord(cmdRes.value) ?? {};
          const commandId = execObj.commandId;
          if (commandId !== undefined && commandId !== null) {
            const result = asRecord(execObj.result);
            if (result && result.kind === 'error') {
              const err = new Error(
                typeof result.text === 'string' && result.text
                  ? result.text
                  : `Command failed: /${name}`,
              );
              (err as unknown as { code?: string }).code = 'command-failed';
              throw err;
            }
            sess = this.sessions.get(sessionId);
            if (sess) {
              sess.updatedAt = new Date().toISOString();
              this.hooks.onSessionUpsert?.(sess);
            }
            return {
              ok: true,
              sessionId,
              ...(sess ? { session: sess } : {}),
              continuedInPlace: true,
              branched: false,
              engine: this.engineOf(sess),
            };
          }
          // No `commandId` claimed the line: fall through to `session/prompt`.
        }
      }
    }

    if (req.model || req.provider || req.thoughtLevel) {
      await this.selectSessionModel(sessionId, req.model || '', req.thoughtLevel, req.provider).catch(
        () => undefined,
      );
      sess = this.sessions.get(sessionId);
    }

    const { parts } = await this.buildPromptContent(ctx, parsed.rawId, req);
    if (parts.length === 0) {
      return {
        ok: true,
        sessionId,
        ...(sess ? { session: sess } : {}),
        continuedInPlace: true,
        branched: false,
        engine: this.engineOf(sess),
      };
    }

    const clientTimeZone =
      Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
    const res = await ctx.rpc.callRequest('session/prompt', {
      requestId: crypto.randomUUID(),
      sessionId: parsed.rawId,
      mode: req.deliveryMode === 'steer' ? 'steer' : 'queue',
      content: parts,
      ...(clientTimeZone ? { clientTimeZone } : {}),
    });
    if (!res.ok) {
      const err = new Error(res.error.message || 'DSH session/prompt failed');
      (err as unknown as { code?: string }).code = res.error.code;
      throw err;
    }

    sess = this.sessions.get(sessionId);
    if (sess) {
      sess.status = 'running';
      sess.errorNotice = undefined;
      sess.updatedAt = new Date().toISOString();
      this.hooks.onSessionUpsert?.(sess);
    }
    return {
      ok: true,
      sessionId,
      ...(sess ? { session: sess } : {}),
      continuedInPlace: true,
      branched: false,
      engine: this.engineOf(sess),
    };
  }

  async cancelPrompt(sessionId: string): Promise<void> {
    const parsed = parseUnifiedSessionId(sessionId);
    if (!parsed) return;
    const ctx = await this.ensureHostConnection(parsed.hostId);
    await ctx.rpc.callRequest('session/cancel', { sessionId: parsed.rawId });
  }

  private resolveTurnBoundarySeq(sessionId: string, turnIndex: number): number | undefined {
    const sess = this.sessions.get(sessionId);
    if (!sess) return undefined;
    const userMessages = sess.messages.filter((m) => m.role === 'user' && typeof m.seq === 'number');
    if (userMessages.length === 0) return undefined;
    const idx = turnIndex < 0 ? userMessages.length + turnIndex : turnIndex;
    if (idx < 0 || idx >= userMessages.length) return undefined;
    const target = userMessages[idx];
    const nextUser = userMessages[idx + 1];
    const seqs = sess.messages
      .map((m) => m.seq)
      .filter((s): s is number => typeof s === 'number');
    const inTurn = seqs.filter(
      (s) =>
        s >= (target.seq as number) &&
        (typeof nextUser?.seq !== 'number' || s < (nextUser.seq as number)),
    );
    if (inTurn.length > 0) return Math.max(...inTurn);
    return typeof target.seq === 'number' ? target.seq : undefined;
  }

  /** The nearest existing message seq strictly before [seq] (for a fork-before-message cut). */
  private previousMessageSeq(sessionId: string, seq: number): number | undefined {
    const sess = this.sessions.get(sessionId);
    if (!sess) return seq > 0 ? seq - 1 : undefined;
    const seqs = sess.messages
      .map((m) => m.seq)
      .filter((s): s is number => typeof s === 'number' && s < seq);
    if (seqs.length > 0) return Math.max(...seqs);
    return seq > 0 ? seq - 1 : undefined;
  }

  private async forkSessionAtSeq(
    ctx: HostConnectionContext,
    sourceRawId: string,
    atSeq?: number,
  ): Promise<Record<string, unknown>> {
    const res = await ctx.rpc.callRequest<Record<string, unknown>>('session/fork', {
      sessionId: sourceRawId,
      ...(typeof atSeq === 'number' && Number.isFinite(atSeq) ? { atSeq } : {}),
      allowMigration: false,
    });
    if (!res.ok) {
      const err = new Error(res.error.message || 'session/fork failed');
      (err as unknown as { code?: string }).code = res.error.code;
      throw err;
    }
    return res.value;
  }

  private async applyPostForkOptions(
    ctx: HostConnectionContext,
    forked: UnifiedSession,
    rawId: string,
    opts: {
      title?: string;
      model?: string;
      provider?: string;
      thoughtLevel?: string;
      mode?: string;
    },
  ): Promise<void> {
    if (opts.title?.trim()) {
      const r = await ctx.rpc.callRequest('session/rename', {
        sessionId: rawId,
        title: opts.title.trim(),
      });
      if (r.ok) forked.title = opts.title.trim();
    }
    if (opts.model || opts.provider || opts.thoughtLevel) {
      await this.selectSessionModel(forked.id, opts.model || '', opts.thoughtLevel, opts.provider).catch(
        () => undefined,
      );
    }
    if (opts.mode === 'plan') {
      await this.runCommandLine(ctx, rawId, '/plan').catch(() => undefined);
    }
  }

  async forkSession(sessionId: string, req: ForkSessionRequest): Promise<UnifiedSession> {
    const parsed = parseUnifiedSessionId(sessionId);
    if (!parsed) throw new Error(`Invalid sessionId: ${sessionId}`);
    const ctx = await this.ensureHostConnection(parsed.hostId);
    let atSeq: number | undefined;
    if (typeof req.throughSeq === 'number') {
      atSeq = req.throughSeq;
    } else if (typeof req.turnIndex === 'number') {
      atSeq = this.resolveTurnBoundarySeq(sessionId, req.turnIndex);
      if (atSeq === undefined) {
        throw new Error(`Invalid turnIndex: ${req.turnIndex}`);
      }
    }
    const value = await this.forkSessionAtSeq(ctx, parsed.rawId, atSeq);
    const rawSession = (value.session ?? value) as Record<string, unknown>;
    const rawId = String(rawSession.sessionId ?? value.sessionId ?? '');
    if (!rawId) throw new Error('session/fork did not return sessionId');
    const [forked] = this.ingestSessionSummaries(ctx, [
      { ...rawSession, sessionId: rawId, parentSessionId: parsed.rawId, updatedAt: Date.now() },
    ]);
    await this.applyPostForkOptions(ctx, forked, rawId, {
      title: req.title,
      model: req.model,
      provider: req.provider,
      thoughtLevel: req.thoughtLevel,
      mode: req.mode,
    });
    await this.followSession(forked.id);
    this.hooks.onSessionUpsert?.(forked);
    if (req.prompt?.trim()) {
      await this.sendPrompt(forked.id, { text: req.prompt });
    }
    return forked;
  }

  private findUserMessageForAction(sessionId: string, messageId?: string): ChatMessage | undefined {
    const sess = this.sessions.get(sessionId);
    if (!sess) return undefined;
    const userMessages = sess.messages.filter((m) => m.role === 'user');
    if (messageId) {
      const match = sess.messages.find(
        (m) => m.id === messageId || m.hostMessageId === messageId,
      );
      if (match) return match;
    }
    return userMessages[userMessages.length - 1];
  }

  async retryMessage(
    sessionId: string,
    messageId?: string,
    opts?: { model?: string; provider?: string; thoughtLevel?: string; revertWorkspace?: boolean },
  ): Promise<SessionBranchResult> {
    const parsed = parseUnifiedSessionId(sessionId);
    if (!parsed) throw new Error(`Invalid sessionId: ${sessionId}`);
    const target = this.findUserMessageForAction(sessionId, messageId);
    if (!target) throw new Error('No user message found to retry');
    const ctx = await this.ensureHostConnection(parsed.hostId);
    const atSeq =
      typeof target.seq === 'number' ? this.previousMessageSeq(sessionId, target.seq) : undefined;
    const value = await this.forkSessionAtSeq(ctx, parsed.rawId, atSeq);
    const rawSession = (value.session ?? value) as Record<string, unknown>;
    const rawId = String(rawSession.sessionId ?? value.sessionId ?? '');
    if (!rawId) throw new Error('session/fork did not return sessionId');
    const [forked] = this.ingestSessionSummaries(ctx, [
      { ...rawSession, sessionId: rawId, parentSessionId: parsed.rawId, updatedAt: Date.now() },
    ]);
    await this.applyPostForkOptions(ctx, forked, rawId, {
      model: opts?.model,
      provider: opts?.provider,
      thoughtLevel: opts?.thoughtLevel,
    });
    await this.followSession(forked.id);
    this.hooks.onSessionUpsert?.(forked);
    await this.sendPrompt(forked.id, {
      text: target.text,
      images: target.images,
      attachments: target.attachments,
      model: opts?.model,
      provider: opts?.provider,
      thoughtLevel: opts?.thoughtLevel,
    });
    const updated = this.sessions.get(forked.id) ?? forked;
    return {
      ok: true,
      session: updated,
      sourceSessionId: sessionId,
      branched: true,
      continuedInPlace: false,
      engine: this.engineOf(updated),
    };
  }

  async editMessage(
    sessionId: string,
    messageId: string,
    text: string,
    opts?: {
      images?: ImageAttachment[];
      attachments?: FileAttachment[];
      mcpContexts?: McpAppContextAttachment[];
      model?: string;
      provider?: string;
      thoughtLevel?: string;
      revertWorkspace?: boolean;
    },
  ): Promise<SessionBranchResult> {
    const parsed = parseUnifiedSessionId(sessionId);
    if (!parsed) throw new Error(`Invalid sessionId: ${sessionId}`);
    const target = this.findUserMessageForAction(sessionId, messageId);
    if (!target) throw new Error('No user message found to edit');
    const ctx = await this.ensureHostConnection(parsed.hostId);
    const atSeq =
      typeof target.seq === 'number' ? this.previousMessageSeq(sessionId, target.seq) : undefined;
    const value = await this.forkSessionAtSeq(ctx, parsed.rawId, atSeq);
    const rawSession = (value.session ?? value) as Record<string, unknown>;
    const rawId = String(rawSession.sessionId ?? value.sessionId ?? '');
    if (!rawId) throw new Error('session/fork did not return sessionId');
    const [forked] = this.ingestSessionSummaries(ctx, [
      { ...rawSession, sessionId: rawId, parentSessionId: parsed.rawId, updatedAt: Date.now() },
    ]);
    await this.applyPostForkOptions(ctx, forked, rawId, {
      model: opts?.model,
      provider: opts?.provider,
      thoughtLevel: opts?.thoughtLevel,
    });
    await this.followSession(forked.id);
    this.hooks.onSessionUpsert?.(forked);
    await this.sendPrompt(forked.id, {
      text,
      images: opts?.images ?? target.images,
      attachments: opts?.attachments ?? target.attachments,
      mcpContexts: opts?.mcpContexts,
      model: opts?.model,
      provider: opts?.provider,
      thoughtLevel: opts?.thoughtLevel,
    });
    const updated = this.sessions.get(forked.id) ?? forked;
    return {
      ok: true,
      session: updated,
      sourceSessionId: sessionId,
      branched: true,
      continuedInPlace: false,
      engine: this.engineOf(updated),
    };
  }

  async revertToTurn(
    sessionId: string,
    target: number | { turnIndex?: number; seq?: number; messageId?: string },
  ): Promise<SessionBranchResult & { revertedVia: 'dsh-fork' }> {
    const parsed = parseUnifiedSessionId(sessionId);
    if (!parsed) throw new Error(`Invalid sessionId: ${sessionId}`);
    const ctx = await this.ensureHostConnection(parsed.hostId);
    let atSeq: number | undefined;
    if (typeof target === 'number') {
      atSeq = this.resolveTurnBoundarySeq(sessionId, target);
    } else if (typeof target.seq === 'number') {
      atSeq = target.seq;
    } else if (target.turnIndex !== undefined) {
      atSeq = this.resolveTurnBoundarySeq(sessionId, target.turnIndex);
    } else if (target.messageId) {
      const msg = this.findUserMessageForAction(sessionId, target.messageId);
      if (msg && typeof msg.seq === 'number') atSeq = msg.seq;
    }
    if (atSeq === undefined) throw new Error('Unable to resolve the target turn/seq to revert to');
    const value = await this.forkSessionAtSeq(ctx, parsed.rawId, atSeq);
    const rawSession = (value.session ?? value) as Record<string, unknown>;
    const rawId = String(rawSession.sessionId ?? value.sessionId ?? '');
    if (!rawId) throw new Error('session/fork did not return sessionId');
    const [forked] = this.ingestSessionSummaries(ctx, [
      { ...rawSession, sessionId: rawId, parentSessionId: parsed.rawId, updatedAt: Date.now() },
    ]);
    await this.followSession(forked.id);
    this.hooks.onSessionUpsert?.(forked);
    const updated = this.sessions.get(forked.id) ?? forked;
    return {
      ok: true,
      session: updated,
      sourceSessionId: sessionId,
      branched: true,
      continuedInPlace: false,
      engine: this.engineOf(updated),
      revertedVia: 'dsh-fork',
    };
  }

  private async getModelCatalog(
    ctx: HostConnectionContext,
    hostId: string,
  ): Promise<{
    defaultProvider?: string;
    defaultModel?: string;
    groups: Array<{ provider: string; models: string[] }>;
  }> {
    const cached = this.modelCatalogCache.get(hostId);
    if (cached && Date.now() - cached.fetchedAt < 60_000) return cached;
    const res = await ctx.rpc.callEmpty<Record<string, unknown>>('session/modelCatalog');
    if (!res.ok || !res.value) {
      return cached ?? { groups: [] };
    }
    const val = res.value;
    const def = asRecord(val.default);
    const groups: Array<{ provider: string; models: string[] }> = [];
    if (Array.isArray(val.groups)) {
      for (const gRaw of val.groups) {
        const g = asRecord(gRaw);
        if (!g) continue;
        const provider = typeof g.id === 'string' ? g.id : typeof g.provider === 'string' ? g.provider : '';
        if (!provider) continue;
        const models = Array.isArray(g.models)
          ? g.models
              .map((m) => asRecord(m)?.id)
              .filter((id): id is string => typeof id === 'string')
          : [];
        groups.push({ provider, models });
      }
    }
    const fresh = {
      fetchedAt: Date.now(),
      ...(typeof def?.provider === 'string' ? { defaultProvider: def.provider } : {}),
      ...(typeof def?.model === 'string' ? { defaultModel: def.model } : {}),
      groups,
    };
    this.modelCatalogCache.set(hostId, fresh);
    return fresh;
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
    const sess = this.sessions.get(sessionId);

    let model = (modelSpec || '').trim();
    let provider = (explicitProvider || '').trim();

    const parseCurrent = (): { provider?: string; model?: string } => {
      const cur = (sess?.model || '').trim();
      if (!cur || cur === 'default') return {};
      const slash = cur.indexOf('/');
      if (slash > 0) return { provider: cur.slice(0, slash), model: cur.slice(slash + 1) };
      return { model: cur };
    };

    if (!model) {
      // Thought-level-only update: reuse the current session model.
      const cur = parseCurrent();
      if (!cur.model) {
        throw new Error('Cannot update reasoning effort without an active model');
      }
      model = cur.model;
      if (!provider && cur.provider) provider = cur.provider;
    }
    if (!provider && model.includes('/')) {
      const idx = model.indexOf('/');
      provider = model.slice(0, idx);
      model = model.slice(idx + 1);
    }
    if (!provider) {
      const cur = parseCurrent();
      if (cur.provider) provider = cur.provider;
    }
    if (!provider) {
      const catalog = await this.getModelCatalog(ctx, parsed.hostId);
      const holders = catalog.groups.filter((g) => g.models.includes(model));
      if (catalog.defaultProvider && holders.some((g) => g.provider === catalog.defaultProvider)) {
        provider = catalog.defaultProvider;
      } else if (holders.length > 0) {
        provider = holders[0].provider;
      } else if (catalog.defaultProvider) {
        provider = catalog.defaultProvider;
      } else if (catalog.groups.length > 0) {
        provider = catalog.groups[0].provider;
      }
    }
    if (!provider) {
      throw new Error(`Unable to resolve provider for model "${model}"`);
    }

    const res = await ctx.rpc.callRequest('session/selectModel', {
      sessionId: parsed.rawId,
      provider,
      model,
      ...(reasoningEffort !== undefined && reasoningEffort !== ''
        ? { reasoningEffort }
        : {}),
    });
    if (!res.ok) {
      const err = new Error(res.error.message || 'session/selectModel failed');
      (err as unknown as { code?: string }).code = res.error.code;
      throw err;
    }
    const updated = this.sessions.get(sessionId) ?? sess;
    if (updated) {
      updated.model = `${provider}/${model}`;
      if (reasoningEffort !== undefined) updated.thoughtLevel = reasoningEffort;
      this.hooks.onSessionUpsert?.(updated);
    }
  }

  async updateSession(sessionId: string, patch: UpdateSessionRequest): Promise<UnifiedSession | undefined> {
    const parsed = parseUnifiedSessionId(sessionId);
    const sess = this.sessions.get(sessionId);
    if (!parsed) return sess;
    const ctx = await this.ensureHostConnection(parsed.hostId);

    if (typeof patch.title === 'string' && patch.title.trim()) {
      const res = await ctx.rpc.callRequest('session/rename', {
        sessionId: parsed.rawId,
        title: patch.title.trim(),
      });
      if (!res.ok) {
        const err = new Error(res.error.message || 'session/rename failed');
        (err as unknown as { code?: string }).code = res.error.code;
        throw err;
      }
      if (sess) sess.title = patch.title.trim();
    }
    if (typeof patch.archived === 'boolean') {
      if (patch.archived) {
        const res = await ctx.rpc.callRequest<Record<string, unknown>>('workspace/archiveSession', {
          sessionId: parsed.rawId,
          // Omitted unless requested: a 0.1.6 host requires the key absent, and a 0.1.7 host
          // refuses busy sessions with `workspace/session-active` unless stopActivity is true.
          ...(patch.stopActivity === true ? { stopActivity: true } : {}),
        });
        if (!res.ok) {
          const err = new Error(res.error.message || 'workspace/archiveSession failed');
          (err as unknown as { code?: string; statusCode?: number }).code = res.error.code;
          if (res.error.code === 'workspace/session-active') {
            (err as unknown as { statusCode?: number }).statusCode = 409;
          }
          (err as unknown as { details?: unknown }).details = res.error.details;
          throw err;
        }
      } else {
        const res = await ctx.rpc.callRequest('workspace/unarchiveSession', {
          sessionId: parsed.rawId,
        });
        if (!res.ok) {
          const err = new Error(res.error.message || 'workspace/unarchiveSession failed');
          (err as unknown as { code?: string }).code = res.error.code;
          throw err;
        }
      }
      if (sess) sess.archived = patch.archived;
    }
    if (typeof patch.pinned === 'boolean') {
      const res = await ctx.rpc.callRequest(
        patch.pinned ? 'workspace/pinSession' : 'workspace/unpinSession',
        { sessionId: parsed.rawId },
      );
      if (!res.ok) {
        const err = new Error(res.error.message || 'workspace pin failed');
        (err as unknown as { code?: string }).code = res.error.code;
        throw err;
      }
      if (sess) sess.pinned = patch.pinned;
    }
    if (typeof patch.unread === 'boolean') {
      await ctx.rpc.call('sessionStatus/mark', {
        sessionId: parsed.rawId,
        action: { type: patch.unread ? 'unread' : 'read' },
      });
      if (sess) sess.unread = patch.unread;
    }
    if (patch.model || patch.provider || patch.thoughtLevel) {
      await this.selectSessionModel(sessionId, patch.model || '', patch.thoughtLevel, patch.provider);
    }
    if (typeof patch.mode === 'string' && patch.mode.trim()) {
      const planActive = Boolean(sess?.planMode?.active);
      if (patch.mode === 'plan') {
        if (!planActive) await this.runCommandLine(ctx, parsed.rawId, '/plan');
      } else if (planActive) {
        await this.runCommandLine(ctx, parsed.rawId, '/plan off');
      }
    }
    if (patch.agentPresetId) {
      const res = await ctx.rpc.call('agentPresets/select', {
        agentId: parsed.rawId,
        agentPreset: patch.agentPresetId,
      });
      if (!res.ok) {
        const err = new Error(res.error.message || 'agentPresets/select failed');
        (err as unknown as { code?: string }).code = res.error.code;
        throw err;
      }
      if (sess) sess.agentPresetId = patch.agentPresetId;
    }
    if (patch.permissionPresetId) {
      await this.runCommandLine(ctx, parsed.rawId, `/permission ${patch.permissionPresetId}`);
      if (sess) sess.permissionPresetId = patch.permissionPresetId;
    }
    if (patch.configOption && typeof patch.configOption.configId === 'string') {
      const { configId, value } = patch.configOption;
      const id = configId.toLowerCase();
      if (id.includes('permission')) {
        await this.runCommandLine(ctx, parsed.rawId, `/permission ${value}`);
        if (sess) sess.permissionPresetId = value;
        this.store.setSessionMeta(sessionId, { permissionPresetId: value });
      } else if (id.includes('model')) {
        await this.selectSessionModel(sessionId, value);
      } else if (id.includes('agentpreset') || id === 'agent') {
        const res = await ctx.rpc.call('agentPresets/select', {
          agentId: parsed.rawId,
          agentPreset: value,
        });
        if (res.ok && sess) sess.agentPresetId = value;
      } else if (id.includes('mode')) {
        const planActive = Boolean(sess?.planMode?.active);
        if (value === 'plan' && !planActive) {
          await this.runCommandLine(ctx, parsed.rawId, '/plan');
        } else if (value !== 'plan' && planActive) {
          await this.runCommandLine(ctx, parsed.rawId, '/plan off');
        }
      }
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
      sess.updatedAt = new Date().toISOString();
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

  async reorderSessionQueue(sessionId: string, orderedIds: string[]): Promise<QueuedMessage[]> {
    const current = this.getSessionQueue(sessionId);
    const byId = new Map(current.map((q) => [q.id, q]));
    const next: QueuedMessage[] = [];
    for (const id of orderedIds) {
      const item = byId.get(id);
      if (item) {
        next.push(item);
        byId.delete(id);
      }
    }
    for (const q of current) {
      if (byId.has(q.id)) next.push(q);
    }
    this.sessionQueues.set(sessionId, next);
    const sess = this.sessions.get(sessionId);
    if (sess) {
      sess.queuedMessages = next;
      this.hooks.onSessionUpsert?.(sess);
    }
    this.hooks.onQueueUpdated?.(sessionId, next);
    return next;
  }

  async deleteSession(
    sessionId: string,
    opts?: { archiveOnly?: boolean; stopActivity?: boolean } | boolean,
  ): Promise<DeleteSessionResult> {
    const options = typeof opts === 'boolean' ? { archiveOnly: opts } : opts;
    const parsed = parseUnifiedSessionId(sessionId);
    if (!parsed) throw new Error(`Invalid sessionId: ${sessionId}`);
    const ctx = await this.ensureHostConnection(parsed.hostId);
    const archiveRes = await ctx.rpc.callRequest<Record<string, unknown>>('workspace/archiveSession', {
      sessionId: parsed.rawId,
      ...(options?.stopActivity === true ? { stopActivity: true } : {}),
    });
    if (!archiveRes.ok) {
      const err = new Error(archiveRes.error.message || 'workspace/archiveSession failed');
      (err as unknown as { code?: string; statusCode?: number }).code = archiveRes.error.code;
      if (archiveRes.error.code === 'workspace/session-active') {
        (err as unknown as { statusCode?: number }).statusCode = 409;
      }
      (err as unknown as { details?: unknown }).details = archiveRes.error.details;
      throw err;
    }
    const sess = this.sessions.get(sessionId);
    if (options?.archiveOnly) {
      if (sess) {
        sess.archived = true;
        this.hooks.onSessionUpsert?.(sess);
      }
      return { ok: true, sessionId, archived: true, deleted: false };
    }
    // Permanent delete: the harness exposes archive only; mirror the removal locally.
    this.unfollowSession(sessionId);
    this.sessions.delete(sessionId);
    this.sessionBgTasks.delete(sessionId);
    this.sessionQueues.delete(sessionId);
    this.sessionSubagents.delete(sessionId);
    try {
      this.store.deleteSessionMeta(sessionId);
    } catch {
      // ignore store errors
    }
    this.hooks.onSessionRemove?.(sessionId);
    return { ok: true, sessionId, archived: true, deleted: true };
  }

  // ======================== Approvals, Questions, A2UI Ask ========================

  async resolveApproval(
    approvalId: string,
    decision: 'allow' | 'deny',
    optionId?: string,
    opts?: { editedScope?: string; feedback?: string },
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
    if (opts?.editedScope !== undefined) approval.editedScope = opts.editedScope;
    if (opts?.feedback !== undefined) {
      approval.rejectFeedback = opts.feedback;
      approval.reason = opts.feedback || approval.reason;
    }

    // $events/result is an ordinary Remote: its three fields ride inside `args`.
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
    let wf = this.pendingWaterfalls.get(questionId);
    if (!wf) {
      for (const candidate of this.pendingWaterfalls.values()) {
        if (
          candidate.kind === 'question' &&
          (candidate.eventId === questionId ||
            candidate.question?.id === questionId ||
            candidate.question?.callId === questionId)
        ) {
          wf = candidate;
          break;
        }
      }
    }
    const question =
      (wf?.kind === 'question' ? wf.question : undefined) ??
      this.pendingQuestions.get(questionId) ??
      [...this.pendingQuestions.values()].find(
        (q) => q.id === questionId || q.callId === questionId,
      );
    const parsed = parseUnifiedSessionId(sessionId);
    const hostId = wf?.hostId ?? this.questionHostById.get(question?.id ?? questionId) ?? parsed?.hostId;
    if (!hostId) throw new Error('Host not found for question');
    const ctx = await this.ensureHostConnection(hostId);

    // One answer per question, in request order, each echoing its question id. `custom` rides the
    // answer item (not the batch), and is omitted entirely when blank.
    const questions = question?.questions ?? [];
    const ordered = [...answers].sort((a, b) => a.questionIndex - b.questionIndex);
    const formattedAnswers = ordered.map((a) => {
      const q = questions[a.questionIndex];
      const id = q?.id ?? `q-${a.questionIndex}`;
      const selected = Array.isArray(a.selectedIds) ? a.selectedIds : [];
      const writeIn = typeof a.writeInText === 'string' && a.writeInText.trim() ? a.writeInText : undefined;
      return {
        id,
        selected,
        ...(writeIn ? { custom: writeIn } : {}),
      };
    });

    const finishLocalState = () => {
      if (question) {
        question.state = dismissed ? 'dismissed' : 'submitted';
        if (!dismissed) {
          question.answers = ordered.map((a) => ({
            questionIndex: a.questionIndex,
            selectedIds: a.selectedIds,
            writeInText: a.writeInText,
          }));
        }
        this.pendingQuestions.delete(question.id);
        this.questionHostById.delete(question.id);
        const sess = this.sessions.get(sessionId);
        if (sess) {
          for (const m of sess.messages) {
            if (
              m.askQuestion &&
              (m.askQuestion.id === question.id ||
                (question.callId && m.askQuestion.callId === question.callId))
            ) {
              m.askQuestion.state = question.state;
            }
          }
          this.hooks.onSessionUpsert?.(sess);
        }
      }
    };

    if (wf) {
      const outcome = dismissed
        ? {
            kind: 'rejected',
            error: {
              name: 'UserQuestionError',
              code: 'cancelled',
              message: 'the user closed this question request',
            },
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
      this.pendingWaterfalls.delete(wf.eventId);
      this.pendingQuestions.delete(wf.eventId);
      this.pendingWaterfalls.delete(questionId);
      finishLocalState();
      return;
    }

    if (dismissed) {
      finishLocalState();
      return;
    }

    // Durable fallback: `userQuestions/answer` (harness 0.2.1+ timed/continued questions).
    if (parsed) {
      const callId = question?.callId ?? question?.id ?? questionId;
      const res = await ctx.rpc.call('userQuestions/answer', {
        agentId: parsed.rawId,
        callId,
        answer: { answers: formattedAnswers },
      });
      if (!res.ok) throw new Error(res.error.message || 'userQuestions/answer failed');
      finishLocalState();
    }
  }

  private findA2uiCard(sessionId: string, callId?: string): A2UICardData | undefined {
    if (!callId) return undefined;
    const follow = this.follows.get(sessionId);
    const fromFollow = follow?.fold.a2uiCardsByCallId.get(callId);
    if (fromFollow) return fromFollow;
    const sess = this.sessions.get(sessionId);
    for (const msg of sess?.messages ?? []) {
      for (const card of msg.a2uiCards ?? []) {
        if (card.callId === callId || card.toolCallId === callId) return card;
      }
    }
    return undefined;
  }

  async submitA2uiAnswer(
    sessionId: string,
    payload: {
      callId?: string;
      token?: string;
      surfaceId?: string;
      action?: string;
      sourceComponentId?: string;
      userMessage?: string;
      context?: Record<string, unknown>;
      dataModels?: Record<string, unknown>;
      skipped?: boolean;
      promptText?: string;
    },
  ): Promise<void> {
    const parsed = parseUnifiedSessionId(sessionId);
    if (!parsed) throw new Error(`Invalid sessionId: ${sessionId}`);
    const ctx = await this.ensureHostConnection(parsed.hostId);
    const card = this.findA2uiCard(sessionId, payload.callId);
    const token =
      (typeof payload.token === 'string' && payload.token.trim()) ||
      card?.askToken ||
      (card?.expressUi ? computeA2uiAskToken(card.expressUi) : undefined);
    const callId = payload.callId ?? card?.callId ?? card?.toolCallId;

    let answerObj: Record<string, unknown>;
    if (payload.skipped) {
      answerObj = {
        ...(callId ? { callId } : {}),
        ...(token ? { token } : {}),
        skipped: true,
      };
    } else {
      const map: Record<string, unknown> = {};
      if (callId) map.callId = callId;
      if (token) map.token = token;
      if (payload.action !== undefined) map.action = payload.action;
      if (payload.surfaceId) {
        // surfaceId is only accepted when it names one of the surface's allowed surfaces.
        const allowed = card?.surfaceIds ?? [];
        if (allowed.includes(payload.surfaceId)) map.surfaceId = payload.surfaceId;
      }
      if (payload.sourceComponentId) map.sourceComponentId = payload.sourceComponentId;
      const userMessage = payload.userMessage ?? payload.promptText;
      if (userMessage) map.userMessage = userMessage;
      if (payload.context !== undefined) map.context = payload.context;
      if (payload.dataModels !== undefined) map.dataModels = payload.dataModels;
      answerObj = map;
    }

    // The A2UI plugin settles pending asks via its `/a2ui-answer <json>` command — there is no
    // `a2ui/answer` RPC. Failures propagate rather than falling back to a plain chat prompt.
    const line = `/a2ui-answer ${JSON.stringify(answerObj)}`;
    const res = await ctx.rpc.call<unknown>('commands/execute', {
      agentId: parsed.rawId,
      line,
      submittedAttachments: [],
    });
    if (!res.ok) {
      const err = new Error(res.error.message || 'A2UI answer failed');
      (err as unknown as { code?: string }).code = res.error.code;
      throw err;
    }
    const exec = asRecord(res.value) ?? {};
    if (exec.commandId === undefined || exec.commandId === null) {
      const err = new Error('A2UI answer command was not handled by the host');
      (err as unknown as { code?: string }).code = 'command-failed';
      throw err;
    }
    const result = asRecord(exec.result);
    if (result && result.kind === 'error') {
      const err = new Error(
        typeof result.text === 'string' && result.text ? result.text : 'A2UI answer rejected',
      );
      (err as unknown as { code?: string }).code = 'command-failed';
      throw err;
    }

    if (card) {
      card.askStatus = payload.skipped ? 'skipped' : 'submitted';
      card.answered = true;
      this.hooks.onA2uiSurfaceUpdated?.(sessionId, card);
    }
    const sess = this.sessions.get(sessionId);
    if (sess) {
      sess.updatedAt = new Date().toISOString();
      this.hooks.onSessionUpsert?.(sess);
    }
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
          sessionId: parsed.rawId,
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
          sessionId: parsed.rawId,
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
    const sess = this.sessions.get(sessionId);
    // Feedback addresses the host MessageData.id, not the locally minted ChatMessage.id.
    const msg = sess?.messages.find(
      (m) => m.id === messageId || m.hostMessageId === messageId,
    );
    const hostMessageId = msg?.hostMessageId ?? messageId;
    if (!hostMessageId) return;

    if (rating === null) {
      // Delete needs the current item's version (CAS).
      let version: string | undefined;
      const listRes = await ctx.rpc
        .callRequest<Record<string, unknown>>('messageFeedback/list', { sessionId: parsed.rawId })
        .catch(() => null);
      if (listRes?.ok && listRes.value) {
        const inner = asRecord(listRes.value.value) ?? listRes.value;
        const items = Array.isArray(inner.items) ? (inner.items as unknown[]) : [];
        const found = items
          .map((i) => asRecord(i))
          .find((i) => i && i.messageId === hostMessageId);
        if (found && typeof found.version === 'string') version = found.version;
      }
      if (version !== undefined) {
        await ctx.rpc
          .callRequest('messageFeedback/delete', {
            sessionId: parsed.rawId,
            messageId: hostMessageId,
            ifVersion: version,
          })
          .catch(() => undefined);
      }
      if (msg) delete msg.feedback;
    } else {
      await ctx.rpc
        .callRequest('messageFeedback/put', {
          sessionId: parsed.rawId,
          messageId: hostMessageId,
          rating,
          ifVersion: null,
          ...(comment ? { note: comment } : {}),
        })
        .catch(() => undefined);
      if (msg) msg.feedback = { rating, ...(comment ? { comment } : {}), ...(reasons ? { reasons } : {}) };
    }
    if (sess) {
      sess.feedbackByMessageId = this.store.getSessionFeedbackRatings(sessionId);
      this.hooks.onSessionUpsert?.(sess);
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

  // ======================== Side Questions (/btw) ========================

  private saveSideQuestionThread(sessionId: string, thread: SideQuestionThread): void {
    const existing = this.store.getSessionSideQuestions(sessionId);
    const idx = existing.findIndex((t) => t.id === thread.id);
    const next =
      idx >= 0
        ? existing.map((t) => (t.id === thread.id ? thread : t))
        : [thread, ...existing];
    this.store.setSessionSideQuestions(sessionId, next);
    this.hooks.onSideQuestionUpsert?.(sessionId, thread);
  }

  async askSideQuestion(
    sessionId: string,
    question: string,
    opts?: { anchorMessageId?: string; anchorQuote?: string; threadId?: string },
  ): Promise<SideQuestionThread> {
    let thread = opts?.threadId
      ? this.store.getSessionSideQuestions(sessionId).find((t) => t.id === opts.threadId)
      : undefined;
    const isFollowUp = Boolean(thread);
    if (!thread) {
      thread = {
        id: opts?.threadId || `sq-${crypto.randomUUID().slice(0, 8)}`,
        sessionId,
        anchorMessageId: opts?.anchorMessageId,
        anchorQuote: opts?.anchorQuote,
        question,
        answer: '',
        status: 'running',
        canCancel: true,
        createdAt: new Date().toISOString(),
      };
    } else {
      thread = {
        ...thread,
        status: 'running',
        canCancel: true,
        followUps: [...(thread.followUps ?? []), { q: question, a: '' }],
      };
    }
    this.saveSideQuestionThread(sessionId, thread);
    const activeThread = thread;
    const followUpIndex = isFollowUp ? (activeThread.followUps?.length ?? 1) - 1 : -1;
    const previousFork = this.sideQuestionForks.get(activeThread.id);
    if (previousFork) {
      this.sideQuestionForks.delete(activeThread.id);
      await this.cancelPrompt(previousFork.sessionId).catch(() => undefined);
    }
    const anchorPrefix =
      !isFollowUp && opts?.anchorQuote
        ? `Regarding this excerpt:\n> ${opts.anchorQuote}\n\n`
        : '';
    const promptText = `${anchorPrefix}${question}`;

    void (async () => {
      let forkSessionId: string | undefined;
      try {
        const parsed = parseUnifiedSessionId(sessionId);
        if (!parsed) throw new Error('Invalid session id');
        const forked = await this.forkSession(sessionId, {
          title: `Side Q: ${question.slice(0, 32)}`,
        });
        forkSessionId = forked.id;
        activeThread.ephemeralSessionId = forked.id;
        this.sideQuestionForks.set(activeThread.id, {
          threadId: activeThread.id,
          sessionId: forked.id,
          rawId: forked.rawId,
          hostId: parsed.hostId,
        });
        this.saveSideQuestionThread(sessionId, activeThread);
        const baselineCount = this.sessions.get(forked.id)?.messages.length ?? 0;
        await this.sendPrompt(forked.id, { text: promptText });
        let lastAnswer = '';
        let lastThinking = '';
        let lastTools: ToolCallItem[] | undefined;
        const deadline = Date.now() + 120_000;
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 350));
          const fork = this.sideQuestionForks.get(activeThread.id);
          const ephemeral = this.sessions.get(forked.id);
          if (ephemeral) {
            const freshMsgs = ephemeral.messages.slice(baselineCount);
            const assistant = [...freshMsgs].reverse().find((m) => m.role === 'assistant');
            const answerText = assistant?.text ?? '';
            const thinkingText = assistant?.thinking ?? '';
            if (assistant?.errorNotice) {
              activeThread.answer =
                answerText || assistant.errorNotice.message || 'Side question failed';
              activeThread.status = 'error';
              activeThread.canCancel = false;
              this.saveSideQuestionThread(sessionId, activeThread);
              break;
            }
            if (
              answerText !== lastAnswer ||
              thinkingText !== lastThinking ||
              assistant?.tools !== lastTools
            ) {
              lastAnswer = answerText;
              lastThinking = thinkingText;
              lastTools = assistant?.tools;
              if (isFollowUp && followUpIndex >= 0) {
                const followUps = [...(activeThread.followUps ?? [])];
                followUps[followUpIndex] = {
                  q: question,
                  a: lastAnswer,
                  ...(lastThinking ? { thinking: lastThinking } : {}),
                  ...(lastTools ? { tools: lastTools } : {}),
                };
                activeThread.followUps = followUps;
                activeThread.answer = lastAnswer;
              } else {
                activeThread.answer = lastAnswer;
                if (lastThinking) activeThread.thinking = lastThinking;
                if (lastTools) activeThread.tools = lastTools;
              }
              this.saveSideQuestionThread(sessionId, activeThread);
            }
            const settled =
              ephemeral.status === 'idle' &&
              ephemeral.messages.length > baselineCount &&
              Boolean(answerText.trim());
            if (settled) {
              activeThread.status = 'done';
              activeThread.canCancel = false;
              break;
            }
          }
          if (!fork) {
            // Cancelled from another path.
            break;
          }
        }
        if (activeThread.status === 'running') {
          activeThread.status = Date.now() >= deadline ? 'error' : 'canceled';
          if (activeThread.status === 'error' && !activeThread.answer) {
            activeThread.answer = 'Side question timed out';
          }
          activeThread.canCancel = false;
        }
      } catch (err) {
        const wasCancelled = /cancel/i.test(getErrorCodeOrMessage(err));
        activeThread.answer = activeThread.answer || (err instanceof Error ? err.message : String(err));
        activeThread.status = wasCancelled ? 'canceled' : 'error';
        activeThread.canCancel = false;
      } finally {
        if (forkSessionId) {
          const existingFork = this.sideQuestionForks.get(activeThread.id);
          if (existingFork && existingFork.sessionId === forkSessionId) {
            this.sideQuestionForks.delete(activeThread.id);
          }
          this.unfollowSession(forkSessionId);
        }
      }
      this.saveSideQuestionThread(sessionId, activeThread);
    })();

    return activeThread;
  }

  /** Cancel a running side question by cancelling its forked ephemeral session's turn. */
  async cancelSideQuestion(
    sessionId: string,
    threadId: string,
  ): Promise<SideQuestionThread | null> {
    const thread = this.store.getSessionSideQuestions(sessionId).find((t) => t.id === threadId);
    const fork = this.sideQuestionForks.get(threadId);
    if (!thread && !fork) return null;
    if (fork) {
      this.sideQuestionForks.delete(threadId);
      await this.cancelPrompt(fork.sessionId).catch(() => undefined);
    }
    const updated: SideQuestionThread = thread
      ? { ...thread, status: 'canceled', canCancel: false }
      : {
          id: threadId,
          sessionId,
          question: '',
          answer: '',
          ephemeralSessionId: fork?.sessionId,
          status: 'canceled',
          canCancel: false,
          createdAt: new Date().toISOString(),
        };
    this.saveSideQuestionThread(sessionId, updated);
    return updated;
  }

  deleteSideQuestion(sessionId: string, threadId: string): SideQuestionThread[] {
    const existingFork = this.sideQuestionForks.get(threadId);
    if (existingFork) {
      this.sideQuestionForks.delete(threadId);
      void this.cancelPrompt(existingFork.sessionId).catch(() => undefined);
    }
    const next = this.store.getSessionSideQuestions(sessionId).filter((t) => t.id !== threadId);
    return this.store.setSessionSideQuestions(sessionId, next);
  }
}

function getErrorCodeOrMessage(err: unknown): string {
  if (err && typeof err === 'object') {
    const rec = err as Record<string, unknown>;
    return `${typeof rec.code === 'string' ? rec.code : ''} ${typeof rec.message === 'string' ? rec.message : ''}`;
  }
  return String(err ?? '');
}
