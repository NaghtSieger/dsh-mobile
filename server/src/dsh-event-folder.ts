import type {
  A2UICardData,
  ArtifactRef,
  ChatMessage,
  CompactionStepInfo,
  FileAttachment,
  GoalSnapshot,
  ImageAttachment,
  PlanModeState,
  PlanReviewPayload,
  PlanStep,
  SessionUsageStats,
  TodoItem,
  ToolCallItem,
  TrajectorySegment,
  TurnErrorNotice,
  WorkStepKind,
} from '../../shared/types.js';

export interface DshSessionWireEvent {
  type: string;
  seq: number;
  time: number;
  data?: Record<string, unknown>;
  ignorable?: boolean;
  sourceEventSeqs?: number[];
  surfaceOp?: unknown;
}

export interface DshSessionHistoryRecord {
  type: 'event' | 'chunks' | string;
  event: DshSessionWireEvent;
}

export interface SessionFoldState {
  sessionId: string;
  messages: ChatMessage[];
  goal: GoalSnapshot | null;
  todos: TodoItem[];
  planMode: PlanModeState | null;
  usage: SessionUsageStats;
  activeAssistantId: string | null;
  activeAttemptId: string | null;
  lastSeq: number;
  a2uiCardsByCallId: Map<string, A2UICardData>;
  toolById: Map<string, { messageId: string; tool: ToolCallItem }>;
  /** `${turn}.${step}` → message id of the settled/streaming assistant message for that step. */
  assistantByTurnStep: Map<string, string>;
}

export interface SessionFoldDelta {
  messageId?: string;
  textDelta?: string;
  thinkingDelta?: string;
  sessionChanged: boolean;
  goalChanged?: boolean;
  todosChanged?: boolean;
  planModeChanged?: boolean;
  a2uiCard?: A2UICardData;
  errorNotice?: TurnErrorNotice;
}

function formatClock(ms?: number): string {
  const d = typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? new Date(ms) : new Date();
  return d.toTimeString().slice(0, 5);
}

function isoFromMs(ms?: number): string {
  const d = typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? new Date(ms) : new Date();
  return d.toISOString();
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function mapDshToolToWorkStepKind(toolName: string): WorkStepKind {
  const lower = toolName.toLowerCase();
  if (lower === 'bash' || lower === 'pwsh' || lower === 'run_command' || lower.includes('terminal')) {
    return 'bash';
  }
  if (lower === 'read' || lower === 'read_image' || lower === 'view_file') return 'read';
  if (lower === 'write') return 'write';
  if (lower === 'edit') return 'edit';
  if (lower === 'apply_patch') return 'applyPatch';
  if (lower === 'glob' || lower === 'find') return 'glob';
  if (lower === 'grep') return 'grep';
  if (lower === 'web_search' || lower === 'search_web') return 'searchWeb';
  if (lower === 'web_fetch') return 'webFetch';
  if (lower.includes('subagent') || lower === 'send_message' || lower === 'wait_agent' || lower === 'list_agents') {
    return 'subagent';
  }
  if (lower === 'workflow' || lower.includes('workflow')) return 'workflow';
  if (lower === 'todo_write') return 'todoWrite';
  if (lower.includes('goal')) return 'goal';
  if (lower.includes('plan_mode') || lower === 'exit_plan_mode') return 'planMode';
  if (lower.startsWith('schedule')) return 'schedule';
  if (lower === 'a2ui_render' || lower === 'a2ui_ask' || lower === 'a2ui_dock') return 'a2ui';
  if (lower === 'ask_user_question') return 'askQuestion';
  if (lower === 'present') return 'present';
  if (lower.startsWith('mcp__') || lower.includes('mcp')) return 'mcpTool';
  if (lower.startsWith('job_')) return 'manageTask';
  return 'generic';
}

function tryParseJson(raw: unknown): Record<string, unknown> | null {
  if (!raw) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function extractDiffFromToolInput(toolName: string, rawArgs: unknown): string | undefined {
  const args = tryParseJson(rawArgs);
  if (!args) return undefined;
  const lower = toolName.toLowerCase();
  if (lower === 'apply_patch' && typeof args.input === 'string') {
    return args.input;
  }
  if (lower === 'edit' && typeof args.old_string === 'string' && typeof args.new_string === 'string') {
    const file = typeof args.file_path === 'string' ? args.file_path : 'file';
    const delLines = args.old_string.split('\n').map((l) => `-${l}`).join('\n');
    const addLines = args.new_string.split('\n').map((l) => `+${l}`).join('\n');
    return `--- a/${file}\n+++ b/${file}\n@@\n${delLines}\n${addLines}`;
  }
  if (lower === 'write' && typeof args.content === 'string') {
    const file = typeof args.file_path === 'string' ? args.file_path : 'file';
    const preview = args.content.split('\n').slice(0, 60).map((l) => `+${l}`).join('\n');
    return `--- /dev/null\n+++ b/${file}\n@@\n${preview}`;
  }
  return undefined;
}

function summarizeToolTarget(toolName: string, rawArgs: unknown): string {
  const args = tryParseJson(rawArgs);
  if (!args) return toolName;
  const candidates = [
    args.command,
    args.file_path,
    args.path,
    args.pattern,
    args.url,
    args.title,
    args.toolSummary,
    args.description,
    args.name,
    args.agent,
    Array.isArray(args.queries) ? args.queries.join(', ') : undefined,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) {
      return c.trim().slice(0, 140);
    }
  }
  return toolName;
}

export function extractPlanReviewFromQuestion(item: Record<string, unknown>): PlanReviewPayload | null {
  const intent = item.intent as Record<string, unknown> | undefined;
  if (!intent || intent.kind !== 'plan-review') return null;
  const approveOptionLabel = typeof intent.approve === 'string' ? intent.approve : 'Approve';
  const planMarkdown =
    (typeof item.detail === 'string' && item.detail) ||
    (typeof item.plan === 'string' && item.plan) ||
    (typeof item.question === 'string' && item.question) ||
    '';
  return {
    approveOptionLabel,
    planMarkdown,
    title: typeof item.header === 'string' ? item.header : undefined,
  };
}

/** FNV-1a based token `dsh-genui-a2ui` expects in `/a2ui-answer` (identical to its client). */
export function computeA2uiAskToken(expressUi: string): string {
  const t = expressUi.trim();
  let n = 2166136261;
  let r = 16777619;
  for (let i = 0; i < t.length; i += 1) {
    const c = t.charCodeAt(i);
    n ^= c;
    n = Math.imul(n, 16777619);
    r ^= c + ((i & 255) << 8);
    r = Math.imul(r, 2246822507);
  }
  return `${(n >>> 0).toString(36)}_${(r >>> 0).toString(36)}_${t.length}`;
}

function inferSurfaceIds(messages: unknown[]): string[] {
  const ids = new Set<string>();
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    for (const value of Object.values(msg as Record<string, unknown>)) {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const sid = (value as Record<string, unknown>).surfaceId;
        if (typeof sid === 'string' && sid.trim()) ids.add(sid);
      }
    }
  }
  return [...ids];
}

function mapHostA2uiAskStatus(
  rawStatus: unknown,
  isAsk: boolean,
): A2UICardData['askStatus'] {
  if (!isAsk) return undefined;
  const s = typeof rawStatus === 'string' ? rawStatus.toLowerCase() : '';
  switch (s) {
    case 'answered':
    case 'submitted':
      return 'submitted';
    case 'skipped':
      return 'skipped';
    case 'timed_out':
    case 'timeout':
      return 'timeout';
    case 'pending':
      return 'pending';
    default:
      // A settled `dsh-a2ui-ask` tool result without an explicit status was answered.
      return 'submitted';
  }
}

/**
 * Parse a settled DSH `tool/result` metadata block when `meta.kind` is `dsh-a2ui` or `dsh-a2ui-ask`.
 */
export function extractA2uiPayloadFromToolResult(
  meta: unknown,
  callId: string,
  toolName: string,
  createdAt: string,
  existing?: A2UICardData,
): A2UICardData | null {
  if (!meta || typeof meta !== 'object') return null;
  const m = meta as Record<string, unknown>;
  const kind = typeof m.kind === 'string' ? m.kind : '';
  if (kind !== 'dsh-a2ui' && kind !== 'dsh-a2ui-ask') return null;
  const messages = Array.isArray(m.messages) ? m.messages : [];
  if (messages.length === 0) return null;

  const rawPlacement = typeof m.placement === 'string' ? m.placement.toLowerCase() : 'answer';
  const placement: A2UICardData['placement'] =
    rawPlacement === 'dock' || rawPlacement === 'aux_pane'
      ? 'dock'
      : rawPlacement === 'inline'
        ? 'inline'
        : 'answer';

  const declaredSurfaceIds = Array.isArray(m.surfaceIds)
    ? m.surfaceIds.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    : [];
  const surfaceIds = declaredSurfaceIds.length > 0 ? declaredSurfaceIds : inferSurfaceIds(messages);
  const isAsk = kind === 'dsh-a2ui-ask' || toolName === 'a2ui_ask';
  const askStatus = mapHostA2uiAskStatus(m.status, isAsk);
  const answered = isAsk
    ? askStatus === 'submitted' || askStatus === 'answered' || askStatus === 'skipped'
    : undefined;
  const askToken =
    (typeof m.askToken === 'string' && m.askToken.trim()) ||
    (typeof m.token === 'string' && m.token.trim()) ||
    existing?.askToken;
  const expressUi =
    (typeof m.expressUi === 'string' && m.expressUi.trim() && m.expressUi) ||
    existing?.expressUi;
  const title = typeof m.title === 'string' ? m.title : existing?.title;

  return {
    id: `a2ui-${callId}`,
    toolCallId: callId,
    callId,
    toolName: toolName || (isAsk ? 'a2ui_ask' : 'a2ui_render'),
    renderer: placement === 'dock' ? 'app' : 'core',
    placement,
    surfaceId: surfaceIds[0] ?? existing?.surfaceId,
    surfaceIds,
    title,
    isAsk,
    askStatus,
    answered,
    ...(askToken ? { askToken } : {}),
    ...(expressUi ? { expressUi } : {}),
    messages,
    rawInput: existing?.rawInput,
    payload: {
      kind,
      version: m.version ?? 1,
      title,
      placement,
      surfaceIds,
      messages,
      isAsk,
      status: askStatus,
      ...(askToken ? { askToken } : {}),
      ...(expressUi ? { expressUi } : {}),
      ...(m.action !== undefined ? { action: m.action } : {}),
      ...(m.userMessage !== undefined ? { userMessage: m.userMessage } : {}),
      ...(m.context !== undefined ? { context: m.context } : {}),
    },
    createdAt,
  };
}

/**
 * Create a live pending A2UI card when `a2ui_ask` or `a2ui_render` tool/call arrives
 * before the tool settles (supports streaming Express DSL preview and blocking `a2ui_ask`).
 */
export function extractPendingA2uiAskCard(
  toolName: string,
  rawArgs: unknown,
  callId: string,
  createdAt: string,
  existing?: A2UICardData,
): A2UICardData | null {
  const lower = toolName.toLowerCase();
  if (lower !== 'a2ui_ask' && lower !== 'a2ui_render' && lower !== 'a2ui_dock') return null;
  const args = tryParseJson(rawArgs);
  if (!args || typeof args.ui !== 'string' || !args.ui.trim()) return null;

  const isAsk = lower === 'a2ui_ask';
  const rawPlacement =
    typeof args.placement === 'string' ? args.placement.toLowerCase() : lower === 'a2ui_dock' ? 'dock' : 'answer';
  const placement: A2UICardData['placement'] =
    rawPlacement === 'dock' || rawPlacement === 'aux_pane'
      ? 'dock'
      : rawPlacement === 'inline'
        ? 'inline'
        : 'answer';
  const askToken =
    (typeof args.askToken === 'string' && args.askToken.trim()) ||
    (typeof args.token === 'string' && args.token.trim()) ||
    existing?.askToken;
  const title = typeof args.title === 'string' ? args.title : existing?.title;

  return {
    id: `a2ui-${callId}`,
    toolCallId: callId,
    callId,
    toolName: lower,
    renderer: placement === 'dock' ? 'app' : 'core',
    placement,
    title,
    isAsk,
    askStatus: isAsk ? 'pending' : undefined,
    answered: isAsk ? false : undefined,
    ...(askToken ? { askToken } : {}),
    expressUi: args.ui,
    payload: {
      kind: isAsk ? 'dsh-a2ui-ask' : 'dsh-a2ui',
      version: 1,
      title,
      placement,
      expressUi: args.ui,
      isAsk,
      status: isAsk ? 'pending' : undefined,
      ...(askToken ? { askToken } : {}),
    },
    rawInput: args,
    createdAt,
  };
}

function extractImageAttachment(attRaw: Record<string, unknown>): ImageAttachment {
  const att = asRecord(attRaw.attachment) ?? attRaw;
  const attachmentId =
    (typeof att.attachmentId === 'string' && att.attachmentId) ||
    (typeof att.id === 'string' && att.id) ||
    undefined;
  const mediaType =
    (typeof att.mediaType === 'string' && att.mediaType) ||
    (typeof att.mimeType === 'string' && att.mimeType) ||
    'image/png';
  const dimensions = asRecord(att.originalDimensions);
  return {
    mimeType: mediaType,
    mediaType,
    ...(attachmentId ? { attachmentId, path: attachmentId } : typeof att.path === 'string' ? { path: att.path } : {}),
    ...(typeof att.bytes === 'number' ? { bytes: att.bytes } : {}),
    ...(typeof att.width === 'number' ? { width: att.width } : {}),
    ...(typeof att.height === 'number' ? { height: att.height } : {}),
    ...(dimensions
      ? {
          originalDimensions: {
            width: num(dimensions.width) ?? 0,
            height: num(dimensions.height) ?? 0,
          },
        }
      : {}),
    ...(typeof att.name === 'string' ? { name: att.name } : {}),
  };
}

function extractFileAttachment(attRaw: Record<string, unknown>): FileAttachment {
  const att = asRecord(attRaw.attachment) ?? attRaw;
  const attachmentId =
    (typeof att.attachmentId === 'string' && att.attachmentId) ||
    (typeof att.id === 'string' && att.id) ||
    undefined;
  const bytes = num(att.bytes) ?? 0;
  return {
    name: typeof att.name === 'string' && att.name ? att.name : 'file',
    mimeType: typeof att.mimeType === 'string' ? att.mimeType : 'application/octet-stream',
    size: bytes,
    ...(attachmentId ? { attachmentId } : {}),
    ...(bytes > 0 ? { bytes } : {}),
  };
}

interface ExtractedBlocks {
  text: string;
  thinking: string;
  images: ImageAttachment[];
  files: FileAttachment[];
  toolCalls: Array<{ id: string; name: string; arguments: string }>;
}

function extractTextAndMediaFromBlocks(blocks: unknown[]): ExtractedBlocks {
  const texts: string[] = [];
  const thinkings: string[] = [];
  const images: ImageAttachment[] = [];
  const files: FileAttachment[] = [];
  const toolCalls: Array<{ id: string; name: string; arguments: string }> = [];

  const visit = (list: unknown[]) => {
    for (const raw of list) {
      if (!raw || typeof raw !== 'object') continue;
      const b = raw as Record<string, unknown>;
      const type = typeof b.type === 'string' ? b.type : '';
      if (type === 'text' && typeof b.text === 'string') {
        texts.push(b.text);
      } else if (type === 'reasoning' && typeof b.text === 'string') {
        thinkings.push(b.text);
      } else if (type === 'image') {
        images.push(extractImageAttachment(b));
      } else if (type === 'file') {
        files.push(extractFileAttachment(b));
      } else if (type === 'tool-call' && typeof b.id === 'string' && typeof b.name === 'string') {
        toolCalls.push({
          id: b.id,
          name: b.name,
          arguments: typeof b.arguments === 'string' ? b.arguments : JSON.stringify(b.arguments ?? {}),
        });
      } else if (type === 'tool-result') {
        // A v3 tool-result wrapper may nest the body blocks; flatten them for text/media.
        if (Array.isArray(b.content)) visit(b.content);
      }
    }
  };
  visit(blocks);

  return {
    text: texts.join(''),
    thinking: thinkings.join('\n'),
    images,
    files,
    toolCalls,
  };
}

export function createSessionFoldState(sessionId: string): SessionFoldState {
  return {
    sessionId,
    messages: [],
    goal: null,
    todos: [],
    planMode: null,
    usage: {},
    activeAssistantId: null,
    activeAttemptId: null,
    lastSeq: -1,
    a2uiCardsByCallId: new Map(),
    toolById: new Map(),
    assistantByTurnStep: new Map(),
  };
}

function applyTokenUsage(usage: SessionUsageStats, raw: Record<string, unknown>): void {
  const input = num(raw.inputTokens);
  const output = num(raw.outputTokens);
  if (input !== undefined) usage.inputTokens = input;
  if (output !== undefined) usage.outputTokens = output;
  const cacheRead = num(raw.cacheReadTokens);
  if (cacheRead !== undefined) {
    usage.cacheReadTokens = cacheRead;
    usage.cachedReadTokens = cacheRead;
  }
  const cacheWrite = num(raw.cacheWriteTokens);
  if (cacheWrite !== undefined) {
    usage.cacheWriteTokens = cacheWrite;
    usage.cachedWriteTokens = cacheWrite;
  }
  const reasoning = num(raw.reasoningTokens);
  if (reasoning !== undefined) {
    usage.reasoningTokens = reasoning;
    usage.thoughtTokens = reasoning;
  }
  const total = num(raw.totalTokens);
  if (total !== undefined) usage.totalTokens = total;
  else if (input !== undefined || output !== undefined) {
    usage.totalTokens = (input ?? usage.inputTokens ?? 0) + (output ?? usage.outputTokens ?? 0);
  }
}

function createAssistantMessage(
  state: SessionFoldState,
  id: string,
  seq: number,
  timeMs?: number,
): ChatMessage {
  const existing = state.messages.find((m) => m.id === id);
  if (existing) return existing;
  const msg: ChatMessage = {
    id,
    role: 'assistant',
    time: formatClock(timeMs),
    timestamp: isoFromMs(timeMs),
    createdAt: isoFromMs(timeMs),
    seq: seq >= 0 ? seq : undefined,
    startStepIndex: seq >= 0 ? seq : undefined,
    text: '',
    thinking: '',
    tools: [],
    segments: [],
    a2uiCards: [],
    artifacts: [],
    streaming: true,
  };
  state.messages.push(msg);
  return msg;
}

function ensureAssistantMessage(state: SessionFoldState, seq: number, timeMs?: number): ChatMessage {
  if (state.activeAssistantId) {
    const existing = state.messages.find((m) => m.id === state.activeAssistantId);
    if (existing) return existing;
  }
  const id = `dsh-ast-${seq >= 0 ? seq : Date.now()}`;
  const msg = createAssistantMessage(state, id, seq, timeMs);
  state.activeAssistantId = id;
  return msg;
}

function ensureStreamingAssistantMessage(
  state: SessionFoldState,
  attemptId: string,
  timeMs?: number,
): ChatMessage {
  if (state.activeAssistantId) {
    const existing = state.messages.find((m) => m.id === state.activeAssistantId);
    if (existing && existing.streaming !== false) return existing;
  }
  const id = `dsh-ast-live-${attemptId || state.lastSeq + 1}`;
  const msg = createAssistantMessage(state, id, state.lastSeq + 1, timeMs);
  msg.startStepIndex = state.lastSeq + 1;
  msg.streaming = true;
  state.activeAssistantId = id;
  return msg;
}

function appendSegmentText(msg: ChatMessage, kind: 'text' | 'thought', delta: string): void {
  if (!delta) return;
  if (!msg.segments) msg.segments = [];
  const last = msg.segments[msg.segments.length - 1];
  if (last && last.kind === kind) {
    last.text += delta;
  } else {
    msg.segments.push({
      id: `seg-${kind}-${msg.segments.length + 1}`,
      kind,
      text: delta,
      ...(kind === 'thought' ? { streaming: true } : {}),
    });
  }
}

function rebuildToolIndex(state: SessionFoldState): void {
  state.toolById.clear();
  for (const msg of state.messages) {
    for (const tool of msg.tools ?? []) {
      state.toolById.set(tool.id, { messageId: msg.id, tool });
    }
  }
}

function rebuildA2uiIndex(state: SessionFoldState): void {
  state.a2uiCardsByCallId.clear();
  for (const msg of state.messages) {
    for (const card of msg.a2uiCards ?? []) {
      const callId = card.callId ?? card.toolCallId;
      if (callId) state.a2uiCardsByCallId.set(callId, card);
    }
  }
}

function parseSurfaceReplacement(
  surfaceOp: unknown,
): { startSeq: number; endSeq: number } | null {
  if (!surfaceOp) return null;
  let op: Record<string, unknown> | null = null;
  if (typeof surfaceOp === 'string') {
    if (surfaceOp === 'append') return null;
    try {
      const parsed = JSON.parse(surfaceOp);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        op = parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  } else if (typeof surfaceOp === 'object' && !Array.isArray(surfaceOp)) {
    op = surfaceOp as Record<string, unknown>;
  }
  if (!op || op.op !== 'replace') return null;
  const startSeq = num(op.startSeq) ?? num(op.start);
  const endSeq = num(op.endSeq) ?? num(op.end);
  if (startSeq === undefined || endSeq === undefined) return null;
  return { startSeq, endSeq };
}

function applySurfaceReplacement(
  state: SessionFoldState,
  range: { startSeq: number; endSeq: number },
): void {
  const before = state.messages.length;
  state.messages = state.messages.filter((m) => {
    if (typeof m.seq !== 'number') return true;
    return m.seq < range.startSeq || m.seq > range.endSeq;
  });
  if (state.messages.length === before) return;
  if (state.activeAssistantId && !state.messages.some((m) => m.id === state.activeAssistantId)) {
    state.activeAssistantId = null;
  }
  rebuildToolIndex(state);
  rebuildA2uiIndex(state);
}

function buildTurnErrorNotice(
  failure: Record<string, unknown> | undefined,
  createdAt: string,
): TurnErrorNotice {
  const failureCode =
    typeof failure?.code === 'string'
      ? failure.code
      : typeof failure?.status === 'number'
        ? String(failure.status)
        : undefined;
  const status = num(failure?.status);
  const message =
    (typeof failure?.message === 'string' && failure.message.trim()) ||
    'The model request failed';
  const authCodes = new Set([
    'MISSING_CREDENTIAL',
    'INVALID_CREDENTIAL',
    'ACCOUNT_SIGN_IN_REQUIRED',
    'NO_ADAPTER',
    'auth_required',
  ]);
  const kind: TurnErrorNotice['kind'] =
    (failureCode && authCodes.has(failureCode)) || status === 401
      ? 'auth_required'
      : 'generic';
  return {
    kind,
    ...(failureCode ? { code: failureCode } : status !== undefined ? { code: status } : {}),
    title: kind === 'auth_required' ? '模型凭证无效或未登录' : '本轮执行失败',
    message,
    ...(failure ? { rawError: JSON.stringify(failure) } : {}),
    createdAt,
  };
}

export function foldStreamChunkIntoAttempt(
  state: SessionFoldState,
  attemptId: string,
  chunk: Record<string, unknown>,
  timeMs?: number,
): SessionFoldDelta {
  state.activeAttemptId = attemptId;
  const msg = ensureStreamingAssistantMessage(state, attemptId, timeMs);
  msg.streaming = true;
  const type = typeof chunk.type === 'string' ? chunk.type : '';
  const tsIso = isoFromMs(timeMs);

  if (type === 'block-start') {
    return { messageId: msg.id, sessionChanged: true };
  }

  if (type === 'text-delta' && typeof chunk.text === 'string') {
    msg.text += chunk.text;
    appendSegmentText(msg, 'text', chunk.text);
    return { messageId: msg.id, textDelta: chunk.text, sessionChanged: true };
  }

  if (type === 'reasoning-delta' && typeof chunk.text === 'string') {
    msg.thinking = (msg.thinking || '') + chunk.text;
    appendSegmentText(msg, 'thought', chunk.text);
    return { messageId: msg.id, thinkingDelta: chunk.text, sessionChanged: true };
  }

  if (type === 'tool-call-delta') {
    const id = typeof chunk.id === 'string' ? chunk.id : '';
    if (!id) return { messageId: msg.id, sessionChanged: false };
    const name = typeof chunk.name === 'string' ? chunk.name : undefined;
    const delta = typeof chunk.argumentsDelta === 'string' ? chunk.argumentsDelta : '';
    if (!msg.tools) msg.tools = [];
    let tool = msg.tools.find((t) => t.id === id);
    if (!tool) {
      tool = {
        id,
        name: name ?? 'tool',
        extendedStepKind: mapDshToolToWorkStepKind(name ?? 'tool'),
        target: name ?? 'tool',
        status: 'running',
        rawInput: '',
        fullStepIndex: state.lastSeq + 1,
        startedAt: tsIso,
      };
      msg.tools.push(tool);
      if (!msg.segments) msg.segments = [];
      if (!msg.segments.some((s) => s.kind === 'tool' && s.toolCallId === id)) {
        msg.segments.push({ id: `seg-tool-${id}`, kind: 'tool', toolCallId: id });
      }
    }
    if (name) {
      tool.name = name;
      tool.extendedStepKind = mapDshToolToWorkStepKind(name);
    }
    const prev = typeof tool.rawInput === 'string' ? tool.rawInput : '';
    const nextRaw = prev + delta;
    tool.rawInput = nextRaw;
    const parsed = tryParseJson(nextRaw);
    if (parsed) {
      tool.target = summarizeToolTarget(tool.name, parsed);
      const diff = extractDiffFromToolInput(tool.name, parsed);
      if (diff) tool.diff = diff;
    }
    state.toolById.set(id, { messageId: msg.id, tool });
    return { messageId: msg.id, sessionChanged: true };
  }

  if (type === 'block-end' && chunk.block && typeof chunk.block === 'object') {
    const block = chunk.block as Record<string, unknown>;
    const blockType = typeof block.type === 'string' ? block.type : '';
    if (blockType === 'text' && typeof block.text === 'string' && !msg.text) {
      msg.text = block.text;
    } else if (blockType === 'reasoning' && typeof block.text === 'string' && !msg.thinking) {
      msg.thinking = block.text;
    } else if (blockType === 'tool-call' && typeof block.id === 'string') {
      const id = block.id;
      const name = typeof block.name === 'string' ? block.name : 'tool';
      const rawArgs = block.arguments ?? block.input ?? '';
      const parsed = tryParseJson(rawArgs) ?? (typeof rawArgs === 'string' ? rawArgs : undefined);
      if (!msg.tools) msg.tools = [];
      let tool = msg.tools.find((t) => t.id === id);
      if (!tool) {
        tool = {
          id,
          name,
          extendedStepKind: mapDshToolToWorkStepKind(name),
          target: summarizeToolTarget(name, parsed),
          status: 'running',
          rawInput: parsed,
          diff: extractDiffFromToolInput(name, parsed),
          fullStepIndex: state.lastSeq + 1,
          startedAt: tsIso,
        };
        msg.tools.push(tool);
        if (!msg.segments) msg.segments = [];
        if (!msg.segments.some((s) => s.kind === 'tool' && s.toolCallId === id)) {
          msg.segments.push({ id: `seg-tool-${id}`, kind: 'tool', toolCallId: id });
        }
      } else {
        tool.name = name;
        tool.rawInput = parsed;
        tool.target = summarizeToolTarget(name, parsed);
        const diff = extractDiffFromToolInput(name, parsed);
        if (diff) tool.diff = diff;
      }
      state.toolById.set(id, { messageId: msg.id, tool });
    } else if (blockType === 'image') {
      if (!msg.images) msg.images = [];
      msg.images.push(extractImageAttachment(block));
    } else if (blockType === 'file') {
      if (!msg.attachments) msg.attachments = [];
      msg.attachments.push(extractFileAttachment(block));
    }
    return { messageId: msg.id, sessionChanged: true };
  }

  if (type === 'usage' && chunk.usage && typeof chunk.usage === 'object') {
    applyTokenUsage(state.usage, chunk.usage as Record<string, unknown>);
    return { messageId: msg.id, sessionChanged: true };
  }

  if (type === 'finish') {
    const reason = asRecord(chunk.reason);
    const kind = typeof reason?.kind === 'string' ? reason.kind : '';
    if (kind === 'aborted' || kind === 'interrupted') {
      msg.interrupted = true;
    }
    if (kind === 'error') {
      const notice = buildTurnErrorNotice(asRecord(reason?.failure), tsIso);
      msg.errorNotice = notice;
      return { messageId: msg.id, sessionChanged: true, errorNotice: notice };
    }
    return { messageId: msg.id, sessionChanged: true };
  }

  return { messageId: msg.id, sessionChanged: false };
}

/** Expand a compact `assistant/message.stream` / follow `activeAttempt.stream` into chunks. */
export function foldCompactAssistantStreamIntoState(
  state: SessionFoldState,
  attemptId: string,
  compactStream: unknown,
  fallbackTimeMs?: number,
): void {
  if (!Array.isArray(compactStream)) return;
  for (const recRaw of compactStream) {
    if (!recRaw || typeof recRaw !== 'object') continue;
    const rec = recRaw as Record<string, unknown>;
    const type = typeof rec.type === 'string' ? rec.type : '';
    const time0 = num(rec.time0) ?? fallbackTimeMs;
    if (type === 'text-chunks' || type === 'reasoning-chunks') {
      const index = num(rec.index) ?? 0;
      const texts = Array.isArray(rec.texts) ? rec.texts : [];
      const dt = Array.isArray(rec.dt) ? rec.dt : [];
      let t = time0;
      for (let i = 0; i < texts.length; i += 1) {
        if (i > 0 && typeof dt[i - 1] === 'number') t = (t ?? 0) + (dt[i - 1] as number);
        const text = typeof texts[i] === 'string' ? texts[i] : '';
        foldStreamChunkIntoAttempt(
          state,
          attemptId,
          { type: type === 'text-chunks' ? 'text-delta' : 'reasoning-delta', index, text },
          t,
        );
      }
    } else if (type === 'tool-call-chunks') {
      const index = num(rec.index) ?? 0;
      const id = typeof rec.id === 'string' ? rec.id : '';
      const name = typeof rec.name === 'string' ? rec.name : undefined;
      const args = Array.isArray(rec.args) ? rec.args : [];
      const dt = Array.isArray(rec.dt) ? rec.dt : [];
      let t = time0;
      for (let i = 0; i < args.length; i += 1) {
        if (i > 0 && typeof dt[i - 1] === 'number') t = (t ?? 0) + (dt[i - 1] as number);
        foldStreamChunkIntoAttempt(
          state,
          attemptId,
          {
            type: 'tool-call-delta',
            index,
            id,
            ...(i === 0 && name ? { name } : {}),
            argumentsDelta: typeof args[i] === 'string' ? args[i] : '',
          },
          t,
        );
      }
    } else if (type === 'chunk' && rec.chunk && typeof rec.chunk === 'object') {
      foldStreamChunkIntoAttempt(
        state,
        attemptId,
        rec.chunk as Record<string, unknown>,
        num(rec.time) ?? fallbackTimeMs,
      );
    }
  }
}

function findMessageByTurnStep(
  state: SessionFoldState,
  turn: unknown,
  step: unknown,
): ChatMessage | undefined {
  const t = num(turn);
  const s = num(step);
  if (t === undefined || s === undefined) return undefined;
  const id = state.assistantByTurnStep.get(`${t}.${s}`);
  if (!id) return undefined;
  return state.messages.find((m) => m.id === id);
}

export function foldSessionEventIntoState(
  state: SessionFoldState,
  ev: DshSessionWireEvent,
): SessionFoldDelta {
  if (typeof ev.seq === 'number' && ev.seq > state.lastSeq) {
    state.lastSeq = ev.seq;
  }
  const data = (ev.data ?? {}) as Record<string, unknown>;
  const tsIso = isoFromMs(ev.time);

  const replacement = parseSurfaceReplacement(ev.surfaceOp);
  if (replacement) applySurfaceReplacement(state, replacement);

  switch (ev.type) {
    case 'user/message': {
      state.activeAssistantId = null;
      state.activeAttemptId = null;
      state.assistantByTurnStep.clear();
      const message = (asRecord(data.message) ?? data) as Record<string, unknown>;
      const content = Array.isArray(message.content)
        ? (message.content as unknown[])
        : Array.isArray(data.content)
          ? (data.content as unknown[])
          : [];
      const extracted = extractTextAndMediaFromBlocks(content);
      const fallbackText = typeof data.text === 'string' ? data.text : '';
      const msg: ChatMessage = {
        id: `dsh-usr-${ev.seq}`,
        ...(typeof message.id === 'string' ? { hostMessageId: message.id } : {}),
        seq: ev.seq,
        role: 'user',
        time: formatClock(ev.time),
        timestamp: tsIso,
        createdAt: tsIso,
        startStepIndex: ev.seq,
        endStepIndex: ev.seq,
        text: extracted.text || fallbackText,
        images: extracted.images.length > 0 ? extracted.images : undefined,
        attachments: extracted.files.length > 0 ? extracted.files : undefined,
      };
      state.messages.push(msg);
      return { messageId: msg.id, sessionChanged: true };
    }

    case 'assistant/message': {
      const rawMessage = (asRecord(data.message) ?? data) as Record<string, unknown>;
      const content = Array.isArray(rawMessage.content) ? (rawMessage.content as unknown[]) : [];
      const extracted = extractTextAndMediaFromBlocks(content);
      const turn = num(data.turn);
      const step = num(data.step);

      // Pick the message this settlement belongs to: the live streaming attempt if one is open,
      // an already-created message for this turn/step, or a brand new assistant message. Never
      // overwrite a prior step's settled assistant message.
      let msg: ChatMessage | undefined;
      if (state.activeAssistantId) {
        msg = state.messages.find((m) => m.id === state.activeAssistantId);
      }
      if (!msg) {
        msg = findMessageByTurnStep(state, turn, step);
      }
      if (!msg) {
        const id = `dsh-ast-${ev.seq}`;
        msg = createAssistantMessage(state, id, ev.seq, ev.time);
      }
      if (typeof rawMessage.id === 'string' && rawMessage.id.trim()) {
        msg.hostMessageId = rawMessage.id.trim();
      }
      msg.seq = ev.seq;
      if (extracted.text) msg.text = extracted.text;
      if (extracted.thinking) msg.thinking = extracted.thinking;
      if (extracted.images.length > 0) msg.images = extracted.images;
      if (extracted.files.length > 0) msg.attachments = extracted.files;
      if (!msg.tools) msg.tools = [];
      if (!msg.segments) msg.segments = [];
      for (const tc of extracted.toolCalls) {
        let tool = msg.tools.find((t) => t.id === tc.id);
        const parsedArgs = tryParseJson(tc.arguments) ?? tc.arguments;
        if (!tool) {
          tool = {
            id: tc.id,
            name: tc.name,
            extendedStepKind: mapDshToolToWorkStepKind(tc.name),
            target: summarizeToolTarget(tc.name, parsedArgs),
            status: 'running',
            rawInput: parsedArgs,
            diff: extractDiffFromToolInput(tc.name, parsedArgs),
            fullStepIndex: ev.seq,
            startedAt: tsIso,
          };
          msg.tools.push(tool);
          if (!msg.segments.some((s) => s.kind === 'tool' && s.toolCallId === tc.id)) {
            msg.segments.push({ id: `seg-tool-${tc.id}`, kind: 'tool', toolCallId: tc.id });
          }
        } else {
          tool.name = tc.name;
          tool.rawInput = parsedArgs;
          tool.target = summarizeToolTarget(tc.name, parsedArgs);
        }
        state.toolById.set(tc.id, { messageId: msg.id, tool });
      }
      if (data.interrupted === true) msg.interrupted = true;
      msg.endStepIndex = ev.seq;
      msg.streaming = false;
      if (data.usage && typeof data.usage === 'object') {
        applyTokenUsage(state.usage, data.usage as Record<string, unknown>);
      }
      if (turn !== undefined && step !== undefined) {
        state.assistantByTurnStep.set(`${turn}.${step}`, msg.id);
      }
      state.activeAssistantId = null;
      state.activeAttemptId = null;
      return { messageId: msg.id, sessionChanged: true };
    }

    case 'assistant/attempt': {
      // One model attempt committed no surface message (retried failure / cancelled before
      // output): retire the provisional streaming message rather than keeping a phantom reply.
      if (state.activeAssistantId) {
        const msgId = state.activeAssistantId;
        const existed = state.messages.some((m) => m.id === msgId);
        state.messages = state.messages.filter((m) => m.id !== msgId);
        state.activeAssistantId = null;
        state.activeAttemptId = null;
        if (existed) {
          rebuildToolIndex(state);
          rebuildA2uiIndex(state);
          return { messageId: msgId, sessionChanged: true };
        }
      }
      state.activeAttemptId = null;
      return { sessionChanged: false };
    }

    case 'developer/message': {
      const message = (asRecord(data.message) ?? data) as Record<string, unknown>;
      const blocks = Array.isArray(message.content) ? (message.content as unknown[]) : [];
      const added: string[] = [];
      const removed: string[] = [];
      const texts: string[] = [];
      for (const raw of blocks) {
        const b = asRecord(raw);
        if (!b) continue;
        if (b.type === 'tool-addition' && typeof b.toolName === 'string') added.push(b.toolName);
        else if (b.type === 'tool-removal' && typeof b.toolName === 'string') removed.push(b.toolName);
        else if (b.type === 'text' && typeof b.text === 'string') texts.push(b.text);
      }
      const parts: string[] = [];
      if (added.length > 0) parts.push(`工具集更新：新增 ${added.join(', ')}`);
      if (removed.length > 0) parts.push(`工具集更新：移除 ${removed.join(', ')}`);
      if (parts.length === 0) parts.push(texts.join('\n'));
      const msg: ChatMessage = {
        id: `dsh-dev-${ev.seq}`,
        ...(typeof message.id === 'string' ? { hostMessageId: message.id } : {}),
        seq: ev.seq,
        role: 'assistant',
        time: formatClock(ev.time),
        timestamp: tsIso,
        createdAt: tsIso,
        startStepIndex: ev.seq,
        endStepIndex: ev.seq,
        stepKind: 'systemMessage',
        extendedStepKind: 'systemMessage',
        text: parts.join('\n'),
        streaming: false,
      };
      state.messages.push(msg);
      return { messageId: msg.id, sessionChanged: true };
    }

    case 'tool/call': {
      const callId = String(data.callId ?? data.id ?? `call-${ev.seq}`);
      const toolName = String(data.name ?? data.toolName ?? 'tool');
      const rawInput = tryParseJson(data.arguments ?? data.input) ?? data.arguments ?? data.input;
      const extendedStepKind = mapDshToolToToolKindSafe(toolName);
      const turn = num(data.turn);
      const step = num(data.step);
      let msg =
        findMessageByTurnStep(state, turn, step) ??
        (state.activeAssistantId
          ? state.messages.find((m) => m.id === state.activeAssistantId)
          : undefined);
      if (!msg) msg = ensureAssistantMessage(state, ev.seq, ev.time);
      if (turn !== undefined && step !== undefined) {
        state.assistantByTurnStep.set(`${turn}.${step}`, msg.id);
      }
      const tool: ToolCallItem = {
        id: callId,
        name: toolName,
        extendedStepKind,
        target: summarizeToolTarget(toolName, rawInput),
        status: 'running',
        rawInput,
        diff: extractDiffFromToolInput(toolName, rawInput),
        fullStepIndex: ev.seq,
        startedAt: tsIso,
      };
      if (!msg.tools) msg.tools = [];
      const existingIdx = msg.tools.findIndex((t) => t.id === callId);
      if (existingIdx >= 0) {
        // Keep prior streamed rawInput/target when the durable call carries no richer info.
        const prev = msg.tools[existingIdx];
        msg.tools[existingIdx] = {
          ...tool,
          ...(prev.diff ? { diff: prev.diff } : {}),
          status: 'running',
        };
      } else {
        msg.tools.push(tool);
        if (!msg.segments) msg.segments = [];
        if (!msg.segments.some((s) => s.kind === 'tool' && s.toolCallId === callId)) {
          msg.segments.push({ id: `seg-tool-${callId}`, kind: 'tool', toolCallId: callId });
        }
      }
      const trackedTool = msg.tools.find((t) => t.id === callId) ?? tool;
      state.toolById.set(callId, { messageId: msg.id, tool: trackedTool });

      const pendingA2ui = extractPendingA2uiAskCard(
        toolName,
        rawInput,
        callId,
        tsIso,
        state.a2uiCardsByCallId.get(callId),
      );
      if (pendingA2ui) {
        state.a2uiCardsByCallId.set(callId, pendingA2ui);
        if (!msg.a2uiCards) msg.a2uiCards = [];
        const cardIdx = msg.a2uiCards.findIndex((c) => c.callId === callId || c.toolCallId === callId);
        if (cardIdx >= 0) msg.a2uiCards[cardIdx] = pendingA2ui;
        else msg.a2uiCards.push(pendingA2ui);
        return { messageId: msg.id, sessionChanged: true, a2uiCard: pendingA2ui };
      }

      return { messageId: msg.id, sessionChanged: true };
    }

    case 'tool/result': {
      const message = asRecord(data.message);
      const rawContent = Array.isArray(message?.content)
        ? (message!.content as unknown[])
        : Array.isArray(data.content)
          ? (data.content as unknown[])
          : [];
      const wrapper = rawContent.find(
        (b) => asRecord(b)?.type === 'tool-result',
      ) as Record<string, unknown> | undefined;
      const source = asRecord(message?.source);
      const callId =
        (typeof message?.toolCallId === 'string' && message.toolCallId) ||
        (typeof source?.callId === 'string' && source.callId) ||
        (typeof wrapper?.toolCallId === 'string' && wrapper.toolCallId) ||
        (typeof data.callId === 'string' && data.callId) ||
        (typeof data.toolCallId === 'string' && data.toolCallId) ||
        `call-${ev.seq}`;
      const isError =
        typeof message?.isError === 'boolean'
          ? message.isError
          : typeof wrapper?.isError === 'boolean'
            ? wrapper.isError
            : Boolean(data.error);
      const contentBlocks = wrapper && Array.isArray(wrapper.content)
        ? (wrapper.content as unknown[])
        : rawContent;

      let tracked = state.toolById.get(callId);
      let msg = tracked
        ? state.messages.find((m) => m.id === tracked.messageId)
        : undefined;
      if (!msg) {
        msg =
          findMessageByTurnStep(state, data.turn, data.step) ??
          (state.activeAssistantId
            ? state.messages.find((m) => m.id === state.activeAssistantId)
            : undefined) ??
          [...state.messages].reverse().find((m) => m.role === 'assistant');
      }
      if (!msg) msg = ensureAssistantMessage(state, ev.seq, ev.time);
      const turn = num(data.turn);
      const step = num(data.step);
      if (turn !== undefined && step !== undefined) {
        state.assistantByTurnStep.set(`${turn}.${step}`, msg.id);
      }

      const extracted = extractTextAndMediaFromBlocks(contentBlocks);
      const errorObj = asRecord(data.error);
      const outputText =
        extracted.text ||
        (typeof data.output === 'string' ? data.output : '') ||
        (isError && typeof errorObj?.message === 'string' ? errorObj.message : '');
      const toolName = String(
        tracked?.tool.name ?? (typeof data.name === 'string' ? data.name : message?.name) ?? 'tool',
      );

      let tool = tracked?.tool ?? msg.tools?.find((t) => t.id === callId);
      if (!tool) {
        tool = {
          id: callId,
          name: toolName,
          extendedStepKind: mapDshToolToWorkStepKind(toolName),
          target: toolName,
          status: isError ? 'error' : 'done',
          fullStepIndex: ev.seq,
          startedAt: tsIso,
        };
        if (!msg.tools) msg.tools = [];
        msg.tools.push(tool);
        if (!msg.segments) msg.segments = [];
        if (!msg.segments.some((s) => s.kind === 'tool' && s.toolCallId === callId)) {
          msg.segments.push({ id: `seg-tool-${callId}`, kind: 'tool', toolCallId: callId });
        }
      }
      tool.status = isError ? 'error' : 'done';
      tool.output = outputText;
      tool.completedAt = tsIso;
      tool.content = contentBlocks;
      if (extracted.images.length > 0) {
        const paths = extracted.images
          .map((img) => img.attachmentId ?? img.path)
          .filter((p): p is string => typeof p === 'string' && p.length > 0);
        if (paths.length > 0) tool.mediaPaths = paths;
      }
      const metaObj = asRecord(data.meta);
      if (metaObj) {
        tool.meta = metaObj;
        if (typeof metaObj.exitCode === 'number') tool.exitCode = metaObj.exitCode;
        if (typeof metaObj.cwd === 'string') tool.cwd = metaObj.cwd;
        if (typeof metaObj.diff === 'string' && metaObj.diff) tool.diff = metaObj.diff;
        if (Array.isArray(metaObj.locations)) tool.locations = metaObj.locations as ToolCallItem['locations'];
      }
      tool.rawOutput = data;
      state.toolById.set(callId, { messageId: msg.id, tool });

      // Check for present file artifact
      if (toolName.toLowerCase() === 'present' && tool.rawInput && typeof tool.rawInput === 'object') {
        const p = (tool.rawInput as Record<string, unknown>).path;
        if (typeof p === 'string' && p.trim()) {
          const ref: ArtifactRef = {
            name: p.split('/').pop() || p,
            path: p,
            userFacing: true,
          };
          if (!msg.artifacts) msg.artifacts = [];
          if (!msg.artifacts.some((a) => a.path === p)) msg.artifacts.push(ref);
        }
      }

      const existingCard = state.a2uiCardsByCallId.get(callId);
      const settledA2ui = extractA2uiPayloadFromToolResult(
        data.meta,
        callId,
        toolName,
        tsIso,
        existingCard,
      );
      if (settledA2ui) {
        state.a2uiCardsByCallId.set(callId, settledA2ui);
        if (!msg.a2uiCards) msg.a2uiCards = [];
        const cardIdx = msg.a2uiCards.findIndex((c) => c.callId === callId || c.toolCallId === callId);
        if (cardIdx >= 0) msg.a2uiCards[cardIdx] = settledA2ui;
        else msg.a2uiCards.push(settledA2ui);
        return { messageId: msg.id, sessionChanged: true, a2uiCard: settledA2ui };
      }
      if (existingCard) {
        // Keep the live card's expressUi/askToken attached even when the settled result carried
        // no A2UI meta (e.g. an error settlement).
        existingCard.answered = true;
      }

      return { messageId: msg.id, sessionChanged: true };
    }

    case 'todo/write': {
      const rawTodos = Array.isArray(data.todos) ? data.todos : [];
      state.todos = rawTodos
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map((item, idx) => ({
          id: typeof item.id === 'string' ? item.id : `todo-${idx}`,
          content: String(item.content ?? ''),
          status:
            item.status === 'in_progress' || item.status === 'completed' ? item.status : 'pending',
        }));
      return { sessionChanged: true, todosChanged: true };
    }

    case 'goal/change': {
      const operation = typeof data.operation === 'string' ? data.operation : '';
      if (operation === 'clear' || data.cleared || data.goal === null) {
        state.goal = null;
        return { sessionChanged: true, goalChanged: true };
      }
      const g = (asRecord(data.goal) ?? data) as Record<string, unknown>;
      if (typeof g.objective !== 'string' && typeof g.id !== 'string' && !state.goal) {
        return { sessionChanged: false, goalChanged: false };
      }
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
      const blockedRaw = g.blockedReason;
      let blockedReason: string | undefined;
      let blockedReasonCode: string | undefined;
      if (typeof blockedRaw === 'string') {
        blockedReason = blockedRaw;
      } else if (blockedRaw && typeof blockedRaw === 'object') {
        const br = blockedRaw as Record<string, unknown>;
        if (typeof br.message === 'string') blockedReason = br.message;
        if (typeof br.code === 'string') blockedReasonCode = br.code;
      }
      const roundsStarted =
        num(data.roundsStarted) ?? num(g.roundsStarted) ?? state.goal?.roundsStarted;
      state.goal = {
        id: String(g.id ?? state.goal?.id ?? `goal-${ev.seq}`),
        revision: num(g.revision) ?? (state.goal?.revision ?? 0) + 1,
        objective:
          typeof g.objective === 'string' ? g.objective : state.goal?.objective ?? '',
        phase,
        armed: typeof g.armed === 'boolean' ? g.armed : undefined,
        round: num(g.round) ?? roundsStarted,
        ...(roundsStarted !== undefined ? { roundsStarted } : {}),
        maxGoalRounds: num(g.maxGoalRounds) ?? state.goal?.maxGoalRounds,
        ...(blockedReason !== undefined ? { blockedReason } : {}),
        ...(blockedReasonCode !== undefined ? { blockedReasonCode } : {}),
        updatedAt: tsIso,
      };
      return { sessionChanged: true, goalChanged: true };
    }

    case 'plan/mode': {
      const active = Boolean(data.active ?? data.enabled ?? (data.mode === 'plan'));
      state.planMode = {
        active,
        planMarkdown:
          typeof data.plan === 'string' ? data.plan : state.planMode?.planMarkdown,
        awaitingReview:
          typeof data.awaitingReview === 'boolean'
            ? data.awaitingReview
            : active
              ? state.planMode?.awaitingReview
              : false,
        updatedAt: tsIso,
      };
      return { sessionChanged: true, planModeChanged: true };
    }

    case 'compaction/summary': {
      const extractedSummary = Array.isArray(data.summary)
        ? extractTextAndMediaFromBlocks(data.summary as unknown[]).text
        : typeof data.summary === 'string'
          ? data.summary
          : undefined;
      const shadowedSeqs = Array.isArray(data.shadowedSeqs)
        ? (data.shadowedSeqs as unknown[]).filter((v): v is number => typeof v === 'number')
        : [];
      const range = asRecord(data.shadowedRange);
      const rangeCount =
        range && typeof range.start === 'number' && typeof range.end === 'number'
          ? Math.max(0, range.end - range.start + 1)
          : undefined;
      const info: CompactionStepInfo = {
        summarizedSteps:
          shadowedSeqs.length > 0 ? shadowedSeqs.length : rangeCount,
        savedTokens: num(data.shadowedTokenCount),
        beforeTokens: num(data.beforeTokens),
        afterTokens: num(data.afterTokens),
        summary: extractedSummary || undefined,
      };
      const id = `dsh-compact-${ev.seq}`;
      const msg = createAssistantMessage(state, id, ev.seq, ev.time);
      msg.seq = ev.seq;
      msg.streaming = false;
      msg.compactionInfo = info;
      if (!msg.segments) msg.segments = [];
      msg.segments.push({ id: `seg-compact-${ev.seq}`, kind: 'compaction', info });
      return { messageId: msg.id, sessionChanged: true };
    }

    case 'compaction/end': {
      // Release of the compaction lock: never fabricate an assistant message for it.
      return { sessionChanged: false };
    }

    case 'turn/end': {
      let kind = 'completed';
      let failure: Record<string, unknown> | undefined;
      const reasonRaw = data.reason;
      if (typeof reasonRaw === 'string') {
        kind = reasonRaw;
      } else if (reasonRaw && typeof reasonRaw === 'object') {
        const r = reasonRaw as Record<string, unknown>;
        kind = typeof r.kind === 'string' ? r.kind : 'completed';
        failure = asRecord(r.error);
      }
      let msg = state.activeAssistantId
        ? state.messages.find((m) => m.id === state.activeAssistantId)
        : undefined;
      if (!msg) {
        msg = [...state.messages].reverse().find((m) => m.role === 'assistant');
      }
      if (!msg && kind === 'error') {
        msg = createAssistantMessage(state, `dsh-ast-${ev.seq}`, ev.seq, ev.time);
      }
      if (msg) {
        msg.streaming = false;
        msg.endStepIndex = ev.seq;
        if (kind === 'aborted' || kind === 'interrupted') {
          msg.interrupted = true;
        }
      }
      let errorNotice: TurnErrorNotice | undefined;
      if (kind === 'error') {
        errorNotice = buildTurnErrorNotice(failure, tsIso);
        if (msg) msg.errorNotice = errorNotice;
      }
      state.activeAssistantId = null;
      state.activeAttemptId = null;
      return {
        ...(msg ? { messageId: msg.id } : {}),
        sessionChanged: true,
        ...(errorNotice ? { errorNotice } : {}),
      };
    }

    default:
      return { sessionChanged: false };
  }
}

/** Alias kept private to avoid a circular-looking call; maps a tool name to a step kind. */
function mapDshToolToToolKindSafe(toolName: string): WorkStepKind {
  return mapDshToolToWorkStepKind(toolName);
}

export function foldHistoryRecordsToMessages(
  sessionId: string,
  records: DshSessionHistoryRecord[],
): {
  messages: ChatMessage[];
  goal: GoalSnapshot | null;
  todos: TodoItem[];
  planMode: PlanModeState | null;
  planSteps: PlanStep[];
  usage: SessionUsageStats;
  a2uiCards: A2UICardData[];
  lastSeq: number;
} {
  const state = createSessionFoldState(sessionId);
  for (const rec of records) {
    if (!rec?.event) continue;
    foldSessionEventIntoState(state, rec.event);
  }
  for (const m of state.messages) {
    m.streaming = false;
  }
  const planSteps: PlanStep[] = state.todos.map((t, idx) => ({
    id: t.id ?? `step-${idx}`,
    content: t.content,
    status: t.status,
  }));
  return {
    messages: state.messages,
    goal: state.goal,
    todos: state.todos,
    planMode: state.planMode,
    planSteps,
    usage: state.usage,
    a2uiCards: [...state.a2uiCardsByCallId.values()],
    lastSeq: state.lastSeq,
  };
}
