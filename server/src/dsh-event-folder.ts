import type {
  A2UICardData,
  ArtifactRef,
  ChatMessage,
  CompactionStepInfo,
  GoalSnapshot,
  ImageAttachment,
  PlanModeState,
  PlanReviewPayload,
  PlanStep,
  SessionUsageStats,
  TodoItem,
  ToolCallItem,
  TrajectorySegment,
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
}

function formatClock(ms?: number): string {
  const d = typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? new Date(ms) : new Date();
  return d.toTimeString().slice(0, 5);
}

function isoFromMs(ms?: number): string {
  const d = typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? new Date(ms) : new Date();
  return d.toISOString();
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

/**
 * Parse a settled DSH `tool/result` metadata block when `meta.kind` is `dsh-a2ui` or `dsh-a2ui-ask`.
 */
export function extractA2uiPayloadFromToolResult(
  meta: unknown,
  callId: string,
  toolName: string,
  createdAt: string,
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

  const surfaceIds = Array.isArray(m.surfaceIds)
    ? m.surfaceIds.filter((s): s is string => typeof s === 'string')
    : [];
  const isAsk = kind === 'dsh-a2ui-ask' || toolName === 'a2ui_ask';
  const askStatus =
    typeof m.status === 'string' && ['pending', 'submitted', 'skipped', 'timeout'].includes(m.status)
      ? (m.status as A2UICardData['askStatus'])
      : isAsk
        ? 'submitted'
        : undefined;

  return {
    id: `a2ui-${callId}`,
    toolCallId: callId,
    callId,
    toolName: toolName || (isAsk ? 'a2ui_ask' : 'a2ui_render'),
    renderer: placement === 'dock' ? 'app' : 'core',
    placement,
    surfaceId: surfaceIds[0],
    surfaceIds,
    title: typeof m.title === 'string' ? m.title : undefined,
    isAsk,
    askStatus,
    answered: isAsk ? askStatus !== 'pending' : undefined,
    messages,
    payload: {
      kind,
      version: m.version ?? 1,
      title: m.title,
      placement,
      surfaceIds,
      messages,
      isAsk,
      status: askStatus,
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
): A2UICardData | null {
  const lower = toolName.toLowerCase();
  if (lower !== 'a2ui_ask' && lower !== 'a2ui_render' && lower !== 'a2ui_dock') return null;
  const args = tryParseJson(rawArgs);
  if (!args || typeof args.ui !== 'string' || !args.ui.trim()) return null;

  const isAsk = lower === 'a2ui_ask';
  const rawPlacement = typeof args.placement === 'string' ? args.placement.toLowerCase() : lower === 'a2ui_dock' ? 'dock' : 'answer';
  const placement: A2UICardData['placement'] =
    rawPlacement === 'dock' || rawPlacement === 'aux_pane'
      ? 'dock'
      : rawPlacement === 'inline'
        ? 'inline'
        : 'answer';

  return {
    id: `a2ui-${callId}`,
    toolCallId: callId,
    callId,
    toolName: lower,
    renderer: placement === 'dock' ? 'app' : 'core',
    placement,
    title: typeof args.title === 'string' ? args.title : undefined,
    isAsk,
    askStatus: isAsk ? 'pending' : undefined,
    answered: false,
    expressUi: args.ui,
    payload: {
      kind: isAsk ? 'dsh-a2ui-ask' : 'dsh-a2ui',
      version: 1,
      title: args.title,
      placement,
      expressUi: args.ui,
      isAsk,
      status: isAsk ? 'pending' : undefined,
    },
    rawInput: args,
    createdAt,
  };
}

function extractTextAndMediaFromBlocks(blocks: unknown[]): {
  text: string;
  thinking: string;
  images: ImageAttachment[];
  toolCalls: Array<{ id: string; name: string; arguments: string }>;
} {
  const texts: string[] = [];
  const thinkings: string[] = [];
  const images: ImageAttachment[] = [];
  const toolCalls: Array<{ id: string; name: string; arguments: string }> = [];

  for (const raw of blocks) {
    if (!raw || typeof raw !== 'object') continue;
    const b = raw as Record<string, unknown>;
    const type = typeof b.type === 'string' ? b.type : '';
    if (type === 'text' && typeof b.text === 'string') {
      texts.push(b.text);
    } else if (type === 'reasoning' && typeof b.text === 'string') {
      thinkings.push(b.text);
    } else if (type === 'image') {
      const att = (b.attachment ?? {}) as Record<string, unknown>;
      images.push({
        mimeType: typeof att.mimeType === 'string' ? att.mimeType : 'image/png',
        name: typeof att.name === 'string' ? att.name : undefined,
        path: typeof att.id === 'string' ? att.id : typeof att.path === 'string' ? att.path : undefined,
      });
    } else if (type === 'tool-call' && typeof b.id === 'string' && typeof b.name === 'string') {
      toolCalls.push({
        id: b.id,
        name: b.name,
        arguments: typeof b.arguments === 'string' ? b.arguments : JSON.stringify(b.arguments ?? {}),
      });
    }
  }

  return {
    text: texts.join(''),
    thinking: thinkings.join('\n'),
    images,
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
  };
}

function ensureAssistantMessage(state: SessionFoldState, seq: number, timeMs?: number): ChatMessage {
  if (state.activeAssistantId) {
    const existing = state.messages.find((m) => m.id === state.activeAssistantId);
    if (existing) return existing;
  }
  const id = `dsh-ast-${seq >= 0 ? seq : Date.now()}`;
  const msg: ChatMessage = {
    id,
    role: 'assistant',
    time: formatClock(timeMs),
    timestamp: isoFromMs(timeMs),
    createdAt: isoFromMs(timeMs),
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

export function foldStreamChunkIntoAttempt(
  state: SessionFoldState,
  attemptId: string,
  chunk: Record<string, unknown>,
  timeMs?: number,
): SessionFoldDelta {
  state.activeAttemptId = attemptId;
  const msg = ensureAssistantMessage(state, state.lastSeq + 1, timeMs);
  msg.streaming = true;
  const type = typeof chunk.type === 'string' ? chunk.type : '';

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

  if (type === 'usage' && chunk.usage && typeof chunk.usage === 'object') {
    const u = chunk.usage as Record<string, unknown>;
    if (typeof u.inputTokens === 'number') state.usage.inputTokens = u.inputTokens;
    if (typeof u.outputTokens === 'number') state.usage.outputTokens = u.outputTokens;
    if (typeof u.cachedReadTokens === 'number') state.usage.cachedReadTokens = u.cachedReadTokens;
    if (typeof u.totalTokens === 'number') state.usage.totalTokens = u.totalTokens;
    return { messageId: msg.id, sessionChanged: true };
  }

  return { messageId: msg.id, sessionChanged: false };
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

  switch (ev.type) {
    case 'user/message': {
      state.activeAssistantId = null;
      const content = Array.isArray((data.message as Record<string, unknown> | undefined)?.content)
        ? ((data.message as Record<string, unknown>).content as unknown[])
        : Array.isArray(data.content)
          ? (data.content as unknown[])
          : [];
      const extracted = extractTextAndMediaFromBlocks(content);
      const fallbackText = typeof data.text === 'string' ? data.text : '';
      const msg: ChatMessage = {
        id: `dsh-usr-${ev.seq}`,
        role: 'user',
        time: formatClock(ev.time),
        timestamp: tsIso,
        createdAt: tsIso,
        startStepIndex: ev.seq,
        endStepIndex: ev.seq,
        text: extracted.text || fallbackText,
        images: extracted.images.length > 0 ? extracted.images : undefined,
      };
      state.messages.push(msg);
      return { messageId: msg.id, sessionChanged: true };
    }

    case 'assistant/message': {
      const msg = ensureAssistantMessage(state, ev.seq, ev.time);
      const rawMessage = (data.message ?? data) as Record<string, unknown>;
      const content = Array.isArray(rawMessage.content) ? rawMessage.content : [];
      const extracted = extractTextAndMediaFromBlocks(content);
      if (extracted.text) {
        msg.text = extracted.text;
      }
      if (extracted.thinking) {
        msg.thinking = extracted.thinking;
      }
      msg.endStepIndex = ev.seq;
      msg.streaming = false;
      if (data.usage && typeof data.usage === 'object') {
        const u = data.usage as Record<string, unknown>;
        if (typeof u.inputTokens === 'number') state.usage.inputTokens = u.inputTokens;
        if (typeof u.outputTokens === 'number') state.usage.outputTokens = u.outputTokens;
        if (typeof u.totalTokens === 'number') state.usage.totalTokens = u.totalTokens;
      }
      return { messageId: msg.id, sessionChanged: true };
    }

    case 'turn/end': {
      if (state.activeAssistantId) {
        const msg = state.messages.find((m) => m.id === state.activeAssistantId);
        if (msg) {
          msg.streaming = false;
          msg.endStepIndex = ev.seq;
        }
      }
      state.activeAssistantId = null;
      state.activeAttemptId = null;
      return { sessionChanged: true };
    }

    case 'tool/call': {
      const msg = ensureAssistantMessage(state, ev.seq, ev.time);
      const callId = String(data.callId ?? data.id ?? `call-${ev.seq}`);
      const toolName = String(data.name ?? data.toolName ?? 'tool');
      const rawInput = tryParseJson(data.arguments ?? data.input) ?? data.arguments ?? data.input;
      const extendedStepKind = mapDshToolToWorkStepKind(toolName);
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
        msg.tools[existingIdx] = tool;
      } else {
        msg.tools.push(tool);
        if (!msg.segments) msg.segments = [];
        msg.segments.push({ id: `seg-tool-${callId}`, kind: 'tool', toolCallId: callId });
      }
      state.toolById.set(callId, { messageId: msg.id, tool });

      const pendingA2ui = extractPendingA2uiAskCard(toolName, rawInput, callId, tsIso);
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
      const callId = String(data.callId ?? data.toolCallId ?? `call-${ev.seq}`);
      const tracked = state.toolById.get(callId);
      const msg = tracked
        ? state.messages.find((m) => m.id === tracked.messageId) ?? ensureAssistantMessage(state, ev.seq, ev.time)
        : ensureAssistantMessage(state, ev.seq, ev.time);

      const contentBlocks = Array.isArray(data.content) ? data.content : [];
      const extracted = extractTextAndMediaFromBlocks(contentBlocks);
      const outputText = extracted.text || (typeof data.output === 'string' ? data.output : '');
      const isError = Boolean(data.isError);
      const toolName = String(data.name ?? tracked?.tool.name ?? 'tool');

      if (tracked) {
        tracked.tool.status = isError ? 'error' : 'done';
        tracked.tool.output = outputText;
        tracked.tool.completedAt = tsIso;
        if (data.meta && typeof data.meta === 'object') {
          tracked.tool.meta = data.meta as Record<string, unknown>;
        }
      }

      // Check for present file artifact
      if (toolName.toLowerCase() === 'present' && tracked?.tool.rawInput && typeof tracked.tool.rawInput === 'object') {
        const p = (tracked.tool.rawInput as Record<string, unknown>).path;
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

      const settledA2ui = extractA2uiPayloadFromToolResult(data.meta, callId, toolName, tsIso);
      if (settledA2ui) {
        state.a2uiCardsByCallId.set(callId, settledA2ui);
        if (!msg.a2uiCards) msg.a2uiCards = [];
        const cardIdx = msg.a2uiCards.findIndex((c) => c.callId === callId || c.toolCallId === callId);
        if (cardIdx >= 0) msg.a2uiCards[cardIdx] = settledA2ui;
        else msg.a2uiCards.push(settledA2ui);
        return { messageId: msg.id, sessionChanged: true, a2uiCard: settledA2ui };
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
      const g = (data.goal ?? data) as Record<string, unknown>;
      const phase = typeof g.phase === 'string' ? g.phase : 'active';
      if (phase === 'cleared' || data.goal === null) {
        state.goal = null;
      } else if (typeof g.objective === 'string' || typeof g.id === 'string') {
        state.goal = {
          id: String(g.id ?? state.goal?.id ?? `goal-${ev.seq}`),
          revision: typeof g.revision === 'number' ? g.revision : (state.goal?.revision ?? 0) + 1,
          objective: typeof g.objective === 'string' ? g.objective : state.goal?.objective ?? '',
          phase: (['active', 'paused', 'completed', 'blocked', 'cleared'].includes(phase)
            ? phase
            : 'active') as GoalSnapshot['phase'],
          armed: typeof g.armed === 'boolean' ? g.armed : undefined,
          round: typeof g.round === 'number' ? g.round : undefined,
          maxGoalRounds: typeof g.maxGoalRounds === 'number' ? g.maxGoalRounds : undefined,
          blockedReason: typeof g.blockedReason === 'string' ? g.blockedReason : undefined,
          updatedAt: tsIso,
        };
      }
      return { sessionChanged: true, goalChanged: true };
    }

    case 'plan/mode': {
      const active = Boolean(data.active ?? data.enabled ?? (data.mode === 'plan'));
      state.planMode = {
        active,
        planMarkdown: typeof data.plan === 'string' ? data.plan : state.planMode?.planMarkdown,
        awaitingReview: typeof data.awaitingReview === 'boolean' ? data.awaitingReview : undefined,
        updatedAt: tsIso,
      };
      return { sessionChanged: true, planModeChanged: true };
    }

    case 'compaction/summary':
    case 'compaction/end': {
      const msg = ensureAssistantMessage(state, ev.seq, ev.time);
      const info: CompactionStepInfo = {
        summarizedSteps: typeof data.summarizedCount === 'number' ? data.summarizedCount : undefined,
        beforeTokens: typeof data.beforeTokens === 'number' ? data.beforeTokens : undefined,
        afterTokens: typeof data.afterTokens === 'number' ? data.afterTokens : undefined,
        summary: typeof data.summary === 'string' ? data.summary : undefined,
      };
      msg.compactionInfo = info;
      if (!msg.segments) msg.segments = [];
      msg.segments.push({ id: `seg-compact-${ev.seq}`, kind: 'compaction', info });
      return { messageId: msg.id, sessionChanged: true };
    }

    default:
      return { sessionChanged: false };
  }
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
