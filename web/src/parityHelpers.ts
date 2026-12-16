import type {
  A2UICardData,
  ChatMessage,
  ConnectionConfig,
  CortexStepKind,
  GitChangedFile,
  MentionItem,
  QueuedMessage,
  ReviewComment,
  SlashCommandItem,
  ToolCallItem,
} from './types.ts';
import { slugifyHeadingId } from './utils.ts';

export type SessionSortMode = 'last_updated' | 'last_user_prompt' | 'size' | 'custom';
export type SessionGroupMode = 'none' | 'workspace' | 'host' | 'groupId';

export interface SortableSessionLike {
  id: string;
  hostId: string;
  hostName?: string;
  title: string;
  workspace?: string;
  groupId?: string;
  pinned?: boolean;
  unread?: boolean;
  starred?: boolean;
  archived?: boolean;
  sizeBytes?: number;
  updatedAt: string;
  messages?: Array<{
    id?: string;
    role: 'user' | 'assistant';
    timestamp?: string;
    createdAt?: string;
    time?: string;
    text?: string;
  }>;
}

export interface GroupedSessions<T> {
  key: string;
  label: string;
  sessions: T[];
}

function getLastUserPromptTimestamp(session: SortableSessionLike): number {
  const msgs = session.messages || [];
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    if (msgs[i].role === 'user') {
      const rawTs = msgs[i].timestamp || msgs[i].createdAt;
      const ts = rawTs ? Date.parse(rawTs) : NaN;
      if (!Number.isNaN(ts)) return ts;
    }
  }
  const fallback = Date.parse(session.updatedAt || '0');
  return Number.isNaN(fallback) ? 0 : fallback;
}

export function sortAndGroupSessions<T extends SortableSessionLike>(
  sessions: T[],
  opts: {
    sortBy?: SessionSortMode;
    groupBy?: SessionGroupMode;
    customOrder?: string[];
  } = {},
): GroupedSessions<T>[] {
  const sortBy = opts.sortBy ?? 'last_updated';
  const groupBy = opts.groupBy ?? 'none';
  const customRank = new Map<string, number>();
  (opts.customOrder || []).forEach((id, idx) => customRank.set(id, idx));

  const sorted = sessions.slice().sort((a, b) => {
    if (sortBy === 'custom') {
      const ra = customRank.get(a.id);
      const rb = customRank.get(b.id);
      if (ra !== undefined && rb !== undefined) return ra - rb;
      if (ra !== undefined) return -1;
      if (rb !== undefined) return 1;
    }
    if (sortBy === 'size') {
      const diff = (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0);
      if (diff !== 0) return diff;
    }
    if (sortBy === 'last_user_prompt') {
      const diff = getLastUserPromptTimestamp(b) - getLastUserPromptTimestamp(a);
      if (diff !== 0) return diff;
    }
    return (Date.parse(b.updatedAt || '0') || 0) - (Date.parse(a.updatedAt || '0') || 0);
  });

  if (groupBy === 'none') {
    return [{ key: 'all', label: 'All', sessions: sorted }];
  }

  const map = new Map<string, GroupedSessions<T>>();
  for (const s of sorted) {
    let key = 'all';
    let label = 'All';
    if (groupBy === 'workspace') {
      key = s.workspace || '~';
      const cleaned = key.replace(/\/+$/, '');
      const idx = cleaned.lastIndexOf('/');
      label = idx >= 0 ? cleaned.slice(idx + 1) || cleaned : cleaned;
    } else if (groupBy === 'host') {
      key = s.hostId;
      label = s.hostName || s.hostId;
    } else if (groupBy === 'groupId') {
      key = s.groupId || '__ungrouped__';
      label = s.groupId ? `#${s.groupId}` : '未分组';
    }
    let grp = map.get(key);
    if (!grp) {
      grp = { key, label, sessions: [] };
      map.set(key, grp);
    }
    grp.sessions.push(s);
  }
  return Array.from(map.values());
}

export function markAllSessionsRead<T extends SortableSessionLike>(sessions: T[], hostId?: string): T[] {
  return sessions.map((s) => {
    if (hostId && hostId !== 'all' && s.hostId !== hostId) return s;
    return s.unread ? { ...s, unread: false } : s;
  });
}

export function assignSessionGroup<T extends SortableSessionLike>(
  sessions: T[],
  sessionId: string,
  groupId: string | undefined,
): T[] {
  return sessions.map((s) => (s.id === sessionId ? { ...s, groupId } : s));
}

export type QueueAction =
  | { type: 'enqueue'; item: QueuedMessage }
  | { type: 'update'; id: string; text: string }
  | { type: 'mark_sending'; id: string }
  | { type: 'remove'; id: string }
  | { type: 'reorder'; orderedIds: string[] }
  | { type: 'replace_all'; items: QueuedMessage[] };

export function queueReducer(state: QueuedMessage[], action: QueueAction): QueuedMessage[] {
  switch (action.type) {
    case 'enqueue':
      return [...state.filter((q) => q.id !== action.item.id), action.item];
    case 'update':
      return state.map((q) => (q.id === action.id ? { ...q, text: action.text } : q));
    case 'mark_sending':
      return state.map((q) => (q.id === action.id ? { ...q, status: 'sending' } : q));
    case 'remove':
      return state.filter((q) => q.id !== action.id);
    case 'reorder': {
      const byId = new Map(state.map((q) => [q.id, q]));
      const next: QueuedMessage[] = [];
      for (const id of action.orderedIds) {
        const item = byId.get(id);
        if (item) {
          next.push(item);
          byId.delete(id);
        }
      }
      for (const rem of byId.values()) next.push(rem);
      return next;
    }
    case 'replace_all':
      return action.items.slice();
    default:
      return state;
  }
}

export function shouldDispatchImmediately(
  isRunning: boolean,
  strategy: 'queue' | 'send_immediately' = 'queue',
): boolean {
  if (!isRunning) return true;
  return strategy === 'send_immediately';
}

export function filterMentions(items: MentionItem[], query: string): MentionItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return items;
  return items.filter(
    (item) =>
      item.label.toLowerCase().includes(q) ||
      item.value.toLowerCase().includes(q) ||
      (item.detail || '').toLowerCase().includes(q) ||
      (item.extendedKind || item.kind).toLowerCase().includes(q),
  );
}

export function mergeSlashCommands(
  globalCommands: SlashCommandItem[],
  sessionCommands: SlashCommandItem[] = [],
): SlashCommandItem[] {
  const map = new Map<string, SlashCommandItem>();
  for (const c of globalCommands) {
    const key = c.name.startsWith('/') ? c.name : `/${c.name}`;
    map.set(key, { ...c, name: key });
  }
  for (const c of sessionCommands) {
    const key = c.name.startsWith('/') ? c.name : `/${c.name}`;
    map.set(key, { ...c, name: key });
  }
  return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name));
}

export function filterSlashCommands(commands: SlashCommandItem[], query: string): SlashCommandItem[] {
  const clean = query.trim().toLowerCase().replace(/^\/+/, '');
  if (!clean) return commands;
  return commands.filter(
    (c) =>
      c.name.toLowerCase().includes(clean) ||
      c.description.toLowerCase().includes(clean) ||
      (c.pluginName || '').toLowerCase().includes(clean) ||
      c.source.toLowerCase().includes(clean),
  );
}

const VALID_STEP_KINDS: ReadonlySet<CortexStepKind> = new Set([
  'agencyToolCall',
  'askQuestion',
  'browserSubagent',
  'checkpoint',
  'clickBrowserPixel',
  'codeAction',
  'codeSearch',
  'ephemeralMessage',
  'errorMessage',
  'find',
  'generateImage',
  'generic',
  'grepSearch',
  'invokeSubagent',
  'listDirectory',
  'mcpTool',
  'openBrowserUrl',
  'plannerResponse',
  'runCommand',
  'systemMessage',
  'userInput',
  'viewFile',
]);

export function normalizeCortexStepKind(
  stepKind?: CortexStepKind | string,
  toolName = '',
  rawKind = '',
): CortexStepKind {
  if (stepKind && VALID_STEP_KINDS.has(stepKind as CortexStepKind)) {
    return stepKind as CortexStepKind;
  }
  const combined = `${stepKind || ''} ${toolName} ${rawKind}`.toLowerCase();
  if (combined.includes('ask_user') || combined.includes('askquestion') || combined.includes('a2ui_ask')) {
    return 'askQuestion';
  }
  if (combined.includes('browser_subagent') || combined.includes('browsersubagent')) return 'browserSubagent';
  if (combined.includes('click') && combined.includes('browser')) return 'clickBrowserPixel';
  if (combined.includes('open_browser') || combined.includes('navigate') || combined.includes('openbrowserurl')) {
    return 'openBrowserUrl';
  }
  if (combined.includes('subagent') || combined.includes('invoke_subagent')) return 'invokeSubagent';
  if (combined.includes('generate_image') || combined.includes('generateimage')) return 'generateImage';
  if (combined.includes('grep') || combined.includes('ripgrep')) return 'grepSearch';
  if (combined.includes('code_search') || combined.includes('codesearch')) return 'codeSearch';
  if (combined.includes('find_by_name') || /\bglob\b/.test(combined) || /\bfind\b/.test(combined)) return 'find';
  if (combined.includes('list_dir') || combined.includes('listdirectory') || /\bls\b/.test(combined)) {
    return 'listDirectory';
  }
  if (
    combined.includes('view_file') ||
    combined.includes('read_file') ||
    combined.includes('viewfile') ||
    /\bread\b/.test(combined)
  ) {
    return 'viewFile';
  }
  if (
    combined.includes('edit') ||
    combined.includes('write_to_file') ||
    combined.includes('write_file') ||
    combined.includes('replace_file') ||
    combined.includes('codeaction') ||
    combined.includes('patch')
  ) {
    return 'codeAction';
  }
  if (
    combined.includes('command') ||
    combined.includes('bash') ||
    combined.includes('shell') ||
    combined.includes('exec') ||
    combined.includes('terminal')
  ) {
    return 'runCommand';
  }
  if (combined.includes('mcp:') || combined.includes('mcp_') || /\bmcp\b/.test(combined)) return 'mcpTool';
  if (combined.includes('checkpoint')) return 'checkpoint';
  if (combined.includes('planner')) return 'plannerResponse';
  if (combined.includes('ephemeral')) return 'ephemeralMessage';
  if (combined.includes('error')) return 'errorMessage';
  if (combined.includes('system')) return 'systemMessage';
  if (combined.includes('user')) return 'userInput';
  if (combined.includes('agency')) return 'agencyToolCall';
  return 'generic';
}

const STEP_META: Record<
  CortexStepKind,
  { badge: string; label: string; category: 'exec' | 'code' | 'search' | 'browser' | 'agent' | 'meta' }
> = {
  runCommand: { badge: 'CMD', label: '执行命令', category: 'exec' },
  codeAction: { badge: 'EDIT', label: '修改代码', category: 'code' },
  viewFile: { badge: 'READ', label: '读取文件', category: 'code' },
  find: { badge: 'FIND', label: '查找文件', category: 'search' },
  grepSearch: { badge: 'GREP', label: '文本检索', category: 'search' },
  listDirectory: { badge: 'DIR', label: '列出目录', category: 'search' },
  codeSearch: { badge: 'SEARCH', label: '语义检索', category: 'search' },
  generateImage: { badge: 'IMG', label: '生成图像', category: 'code' },
  mcpTool: { badge: 'MCP', label: 'MCP 工具', category: 'agent' },
  agencyToolCall: { badge: 'TOOL', label: 'Agency 工具', category: 'agent' },
  invokeSubagent: { badge: 'AGENT', label: '子代理协作', category: 'agent' },
  browserSubagent: { badge: 'WEB', label: '浏览器代理', category: 'browser' },
  openBrowserUrl: { badge: 'URL', label: '打开网页', category: 'browser' },
  clickBrowserPixel: { badge: 'CLICK', label: '页面点击', category: 'browser' },
  askQuestion: { badge: 'ASK', label: '向用户确认', category: 'agent' },
  plannerResponse: { badge: 'PLAN', label: '规划响应', category: 'meta' },
  userInput: { badge: 'USER', label: '用户输入', category: 'meta' },
  checkpoint: { badge: 'CHKPT', label: '检查点', category: 'meta' },
  ephemeralMessage: { badge: 'NOTE', label: '临时提示', category: 'meta' },
  errorMessage: { badge: 'ERR', label: '错误信息', category: 'meta' },
  systemMessage: { badge: 'SYS', label: '系统消息', category: 'meta' },
  generic: { badge: 'STEP', label: '执行步骤', category: 'meta' },
};

export function formatCortexStepSummary(tool: ToolCallItem): {
  kind: CortexStepKind;
  badge: string;
  label: string;
  title: string;
  category: 'exec' | 'code' | 'search' | 'browser' | 'agent' | 'meta';
} {
  const kind = normalizeCortexStepKind(tool.stepKind, tool.name, tool.kind);
  const meta = STEP_META[kind];
  const targetPart = tool.target ? ` · ${tool.target}` : '';
  return {
    kind,
    badge: meta.badge,
    label: meta.label,
    category: meta.category,
    title: `${tool.name || meta.label}${targetPart}`,
  };
}

export function formatElapsedSeconds(ms?: number): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '0.0s';
  const totalSec = ms / 1000;
  if (totalSec < 60) return `${totalSec.toFixed(1)}s`;
  const mins = Math.floor(totalSec / 60);
  const rem = Math.round(totalSec % 60);
  return `${mins}m ${rem}s`;
}

export interface DiffWordToken {
  text: string;
  changed: boolean;
}

function mergeDiffTokens(tokens: DiffWordToken[]): DiffWordToken[] {
  const out: DiffWordToken[] = [];
  for (const tok of tokens) {
    if (!tok.text) continue;
    const prev = out[out.length - 1];
    if (prev && prev.changed === tok.changed) {
      prev.text += tok.text;
    } else {
      out.push({ text: tok.text, changed: tok.changed });
    }
  }
  return out;
}

function tokenizeLineForWordDiff(line: string): string[] {
  return line.match(/(\s+|[A-Za-z0-9_]+|[^\sA-Za-z0-9_])/g) || (line ? [line] : []);
}

export function computeWordDiffTokens(
  oldText: string,
  newText: string,
): { oldTokens: DiffWordToken[]; newTokens: DiffWordToken[] } {
  if (oldText === newText) {
    return {
      oldTokens: oldText ? [{ text: oldText, changed: false }] : [],
      newTokens: newText ? [{ text: newText, changed: false }] : [],
    };
  }

  const a = tokenizeLineForWordDiff(oldText);
  const b = tokenizeLineForWordDiff(newText);

  // Fast prefix/suffix fallback on very long lines so UI stays instant
  if (a.length > 140 || b.length > 140) {
    let pre = 0;
    const minLen = Math.min(oldText.length, newText.length);
    while (pre < minLen && oldText[pre] === newText[pre]) pre += 1;
    let suf = 0;
    while (
      suf < minLen - pre &&
      oldText[oldText.length - 1 - suf] === newText[newText.length - 1 - suf]
    ) {
      suf += 1;
    }
    const prefix = oldText.slice(0, pre);
    const suffix = suf > 0 ? oldText.slice(oldText.length - suf) : '';
    const midOld = oldText.slice(pre, oldText.length - suf);
    const midNew = newText.slice(pre, newText.length - suf);
    return {
      oldTokens: mergeDiffTokens([
        { text: prefix, changed: false },
        { text: midOld, changed: true },
        { text: suffix, changed: false },
      ]),
      newTokens: mergeDiffTokens([
        { text: prefix, changed: false },
        { text: midNew, changed: true },
        { text: suffix, changed: false },
      ]),
    };
  }

  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      if (a[i] === b[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
  }

  const oldRaw: DiffWordToken[] = [];
  const newRaw: DiffWordToken[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      oldRaw.push({ text: a[i], changed: false });
      newRaw.push({ text: b[j], changed: false });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      oldRaw.push({ text: a[i], changed: true });
      i += 1;
    } else {
      newRaw.push({ text: b[j], changed: true });
      j += 1;
    }
  }
  while (i < m) {
    oldRaw.push({ text: a[i], changed: true });
    i += 1;
  }
  while (j < n) {
    newRaw.push({ text: b[j], changed: true });
    j += 1;
  }

  return {
    oldTokens: mergeDiffTokens(oldRaw),
    newTokens: mergeDiffTokens(newRaw),
  };
}

export interface UnifiedDiffLine {
  type: 'meta' | 'hunk' | 'context' | 'add' | 'del';
  text: string;
  oldLine?: number;
  newLine?: number;
  tokens?: DiffWordToken[];
}

export interface SplitDiffCell {
  lineNum?: number;
  type: 'context' | 'add' | 'del';
  text: string;
  tokens?: DiffWordToken[];
}

export interface SplitDiffRow {
  kind: 'meta' | 'hunk' | 'code';
  metaText?: string;
  left: SplitDiffCell | null;
  right: SplitDiffCell | null;
}

export function parseDiffForView(rawDiff: string): {
  unified: UnifiedDiffLine[];
  split: SplitDiffRow[];
} {
  const unified: UnifiedDiffLine[] = [];
  const split: SplitDiffRow[] = [];
  if (!rawDiff) return { unified, split };

  const lines = rawDiff.replace(/\r\n/g, '\n').split('\n');
  const hasDiffStructure = lines.some(
    (l) =>
      l.startsWith('@@') ||
      l.startsWith('diff ') ||
      l.startsWith('index ') ||
      l.startsWith('--- ') ||
      l.startsWith('+++ '),
  );

  // WB-GIT-02: If backend returned raw untracked file lines without diff/hunk headers,
  // render every line as a 1-based addition rather than misparsing '-' bullets at line 0.
  if (!hasDiffStructure) {
    lines.forEach((content, idx) => {
      if (idx === lines.length - 1 && content === '' && lines.length > 1) return;
      const lineNum = idx + 1;
      unified.push({
        type: 'add',
        text: `+${content}`,
        newLine: lineNum,
      });
      split.push({
        kind: 'code',
        left: null,
        right: { lineNum, type: 'add', text: content },
      });
    });
    return { unified, split };
  }

  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  let pendingDels: Array<{ cell: SplitDiffCell; unifiedIdx: number }> = [];
  let pendingAdds: Array<{ cell: SplitDiffCell; unifiedIdx: number }> = [];

  const flushPending = () => {
    const pairCount = Math.min(pendingDels.length, pendingAdds.length);
    for (let i = 0; i < pairCount; i += 1) {
      const delEntry = pendingDels[i];
      const addEntry = pendingAdds[i];
      const { oldTokens, newTokens } = computeWordDiffTokens(delEntry.cell.text, addEntry.cell.text);
      delEntry.cell.tokens = oldTokens;
      addEntry.cell.tokens = newTokens;
      if (unified[delEntry.unifiedIdx]) {
        unified[delEntry.unifiedIdx].tokens = oldTokens;
      }
      if (unified[addEntry.unifiedIdx]) {
        unified[addEntry.unifiedIdx].tokens = newTokens;
      }
    }
    const count = Math.max(pendingDels.length, pendingAdds.length);
    for (let i = 0; i < count; i += 1) {
      split.push({
        kind: 'code',
        left: pendingDels[i]?.cell ?? null,
        right: pendingAdds[i]?.cell ?? null,
      });
    }
    pendingDels = [];
    pendingAdds = [];
  };

  for (const rawLine of lines) {
    if (rawLine.startsWith('diff ') || rawLine.startsWith('index ')) {
      flushPending();
      inHunk = false;
      unified.push({ type: 'meta', text: rawLine });
      split.push({ kind: 'meta', metaText: rawLine, left: null, right: null });
      continue;
    }
    if (!inHunk && (rawLine.startsWith('--- ') || rawLine.startsWith('+++ '))) {
      flushPending();
      unified.push({ type: 'meta', text: rawLine });
      split.push({ kind: 'meta', metaText: rawLine, left: null, right: null });
      continue;
    }
    if (rawLine.startsWith('\\')) {
      flushPending();
      unified.push({ type: 'meta', text: rawLine });
      split.push({ kind: 'meta', metaText: rawLine, left: null, right: null });
      continue;
    }
    if (rawLine.startsWith('@@')) {
      flushPending();
      inHunk = true;
      const match = rawLine.match(/^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/);
      if (match) {
        oldLine = Number.parseInt(match[1], 10);
        newLine = Number.parseInt(match[2], 10);
      }
      unified.push({ type: 'hunk', text: rawLine });
      split.push({ kind: 'hunk', metaText: rawLine, left: null, right: null });
      continue;
    }
    if (rawLine.startsWith('-')) {
      const cell: SplitDiffCell = { lineNum: oldLine, type: 'del', text: rawLine.slice(1) };
      const unifiedIdx = unified.length;
      unified.push({ type: 'del', text: rawLine, oldLine });
      pendingDels.push({ cell, unifiedIdx });
      oldLine += 1;
      continue;
    }
    if (rawLine.startsWith('+')) {
      const cell: SplitDiffCell = { lineNum: newLine, type: 'add', text: rawLine.slice(1) };
      const unifiedIdx = unified.length;
      unified.push({ type: 'add', text: rawLine, newLine });
      pendingAdds.push({ cell, unifiedIdx });
      newLine += 1;
      continue;
    }
    flushPending();
    const content = rawLine.startsWith(' ') ? rawLine.slice(1) : rawLine;
    unified.push({ type: 'context', text: rawLine, oldLine, newLine });
    split.push({
      kind: 'code',
      left: { lineNum: oldLine, type: 'context', text: content },
      right: { lineNum: newLine, type: 'context', text: content },
    });
    oldLine += 1;
    newLine += 1;
  }
  flushPending();

  return { unified, split };
}

/** Build a unified diff between two artifact revisions (`WB-ART-04`). */
export function buildSimpleLineDiff(
  oldContent: string,
  newContent: string,
  oldLabel = 'a/artifact',
  newLabel = 'b/artifact',
): string {
  if (oldContent === newContent) return '';
  const a = oldContent.replace(/\r\n/g, '\n').split('\n');
  const b = newContent.replace(/\r\n/g, '\n').split('\n');

  // If huge (>900 lines combined), fall back to prefix/suffix diff hunk so browser never stalls
  if (a.length + b.length > 900) {
    let pre = 0;
    while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre += 1;
    let suf = 0;
    while (
      suf < a.length - pre &&
      suf < b.length - pre &&
      a[a.length - 1 - suf] === b[b.length - 1 - suf]
    ) {
      suf += 1;
    }
    const ctxBefore = Math.max(0, pre - 3);
    const ctxAfterA = Math.min(a.length, a.length - suf + 3);
    const ctxAfterB = Math.min(b.length, b.length - suf + 3);
    const out: string[] = [
      `--- ${oldLabel}`,
      `+++ ${newLabel}`,
      `@@ -${ctxBefore + 1},${ctxAfterA - ctxBefore} +${ctxBefore + 1},${ctxAfterB - ctxBefore} @@`,
    ];
    for (let k = ctxBefore; k < pre; k += 1) out.push(` ${a[k]}`);
    for (let k = pre; k < a.length - suf; k += 1) out.push(`-${a[k]}`);
    for (let k = pre; k < b.length - suf; k += 1) out.push(`+${b[k]}`);
    for (let k = a.length - suf; k < ctxAfterA; k += 1) out.push(` ${a[k]}`);
    return out.join('\n');
  }

  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const ops: Array<{ op: ' ' | '-' | '+'; text: string; oldLine: number; newLine: number }> = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      ops.push({ op: ' ', text: a[i], oldLine: i + 1, newLine: j + 1 });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ op: '-', text: a[i], oldLine: i + 1, newLine: j + 1 });
      i += 1;
    } else {
      ops.push({ op: '+', text: b[j], oldLine: i + 1, newLine: j + 1 });
      j += 1;
    }
  }
  while (i < m) {
    ops.push({ op: '-', text: a[i], oldLine: i + 1, newLine: j + 1 });
    i += 1;
  }
  while (j < n) {
    ops.push({ op: '+', text: b[j], oldLine: i + 1, newLine: j + 1 });
    j += 1;
  }

  const out: string[] = [`--- ${oldLabel}`, `+++ ${newLabel}`, `@@ -1,${m} +1,${n} @@`];
  for (const entry of ops) {
    out.push(`${entry.op}${entry.text}`);
  }
  return out.join('\n');
}

export function formatReviewCommentsPrompt(comments: ReviewComment[]): string {
  if (comments.length === 0) return '';
  const lines = ['请处理以下行内评审意见：', ''];
  comments.forEach((c, idx) => {
    const linePart = c.line ? (c.endLine && c.endLine > c.line ? `:${c.line}-${c.endLine}` : `:${c.line}`) : '';
    const sidePart = c.side === 'left' ? ' (old)' : '';
    const loc = `${c.path}${linePart}${sidePart}`;
    lines.push(`${idx + 1}. [${c.targetType}] \`${loc}\`: ${c.text}`);
    if (c.snippet) {
      lines.push(`   > ${c.snippet.trim().slice(0, 180)}`);
    }
  });
  return lines.join('\n');
}

export function buildPlanProceedPrompt(artifactName: string, pendingComments: ReviewComment[] = []): string {
  if (pendingComments.length === 0) {
    return `Proceed with the implementation plan (${artifactName}).`;
  }
  return [
    `Proceed with the implementation plan (${artifactName}), incorporating the following review comments:`,
    '',
    formatReviewCommentsPrompt(pendingComments),
  ].join('\n');
}

export interface HeadingTocItem {
  level: number;
  text: string;
  line: number;
  slug: string;
}

/** Fenced-code-aware Markdown heading extractor (`WB-ART-06`). */
export function extractMarkdownHeadings(markdown: string): HeadingTocItem[] {
  if (!markdown) return [];
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const headings: HeadingTocItem[] = [];
  const seenSlugs = new Map<string, number>();
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (fenceMatch) {
      const seq = fenceMatch[1];
      const ch = seq[0];
      if (!inFence) {
        inFence = true;
        fenceChar = ch;
        fenceLen = seq.length;
        continue;
      }
      if (ch === fenceChar && seq.length >= fenceLen && /^\s{0,3}(?:`{3,}|~{3,})\s*$/.test(line)) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
        continue;
      }
    }
    if (inFence) continue;

    const hMatch = line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (hMatch) {
      const level = hMatch[1].length;
      const cleanText = hMatch[2]
        .replace(/`([^`]+)`/g, '$1')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/(^|[^\w])__([^_]+)__(?=[^\w]|$)/g, '$1$2')
        .replace(/\*([^*]+)\*/g, '$1')
        .replace(/(^|[^\w])_([^_]+)_(?=[^\w]|$)/g, '$1$2')
        .replace(/~~([^~]+)~~/g, '$1')
        .trim();
      if (!cleanText) continue;
      const base = slugifyHeadingId(cleanText);
      const count = seenSlugs.get(base) || 0;
      seenSlugs.set(base, count + 1);
      const slug = count === 0 ? base : `${base}-${count}`;
      headings.push({
        level,
        text: cleanText,
        line: idx + 1,
        slug,
      });
    }
  }
  return headings;
}

export interface TextSearchHit {
  index: number;
  line: number;
  column: number;
  matchLength: number;
  preview: string;
}

export function findTextLineMatches(
  content: string,
  query: string,
  opts: { caseSensitive?: boolean; regex?: boolean; wholeWord?: boolean } = {},
): TextSearchHit[] {
  const q = query;
  if (!content || !q) return [];

  let pattern: RegExp;
  try {
    let source = opts.regex ? q : q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (opts.wholeWord) {
      source = `\\b(?:${source})\\b`;
    }
    pattern = new RegExp(source, opts.caseSensitive ? 'g' : 'gi');
  } catch {
    return [];
  }

  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const hits: TextSearchHit[] = [];
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const lineText = lines[lineIdx];
    pattern.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = pattern.exec(lineText)) !== null) {
      const matchLen = m[0].length;
      if (matchLen === 0) {
        pattern.lastIndex += 1;
        continue;
      }
      hits.push({
        index: hits.length,
        line: lineIdx + 1,
        column: m.index + 1,
        matchLength: matchLen,
        preview: lineText.trim().slice(0, 140),
      });
      if (hits.length >= 500) return hits;
    }
  }
  return hits;
}

/** Partition git changed files into Staged, Unstaged, and Untracked sections (`WB-GIT-01`). */
export function partitionGitFiles(files: GitChangedFile[]): {
  staged: GitChangedFile[];
  unstaged: GitChangedFile[];
  untracked: GitChangedFile[];
} {
  const staged: GitChangedFile[] = [];
  const unstaged: GitChangedFile[] = [];
  const untracked: GitChangedFile[] = [];

  for (const f of files) {
    const raw = f.status || '';
    const idx = f.indexStatus ?? (raw.length === 2 ? raw[0] : undefined);
    const wt = f.worktreeStatus ?? (raw.length === 2 ? raw[1] : undefined);

    const isUntracked =
      Boolean(f.untracked) ||
      raw === '??' ||
      raw === '?' ||
      (idx === '?' && wt === '?');

    if (isUntracked) {
      untracked.push(f);
      continue;
    }

    if (idx !== undefined || wt !== undefined) {
      const hasStaged = Boolean(f.staged) || Boolean(idx && idx !== ' ' && idx !== '?');
      const hasUnstaged = Boolean(wt && wt !== ' ' && wt !== '?');
      if (hasStaged) staged.push(f);
      if (hasUnstaged || (!hasStaged && !hasUnstaged)) unstaged.push(f);
    } else if (f.staged) {
      staged.push(f);
    } else {
      unstaged.push(f);
    }
  }

  return { staged, unstaged, untracked };
}

export function paginateItems<T>(items: T[], limit = 200): { visible: T[]; remaining: number } {
  const safeLimit = Math.max(1, limit);
  if (items.length <= safeLimit) {
    return { visible: items, remaining: 0 };
  }
  return {
    visible: items.slice(0, safeLimit),
    remaining: items.length - safeLimit,
  };
}

/** Parse localhost / loopback dev-server URLs for host reverse-proxy rewriting (`WB-PREV-01`). */
export function parseLocalhostPreviewTarget(rawUrl: string): {
  isLocalhost: boolean;
  port?: number;
  subPath?: string;
  normalizedUrl: string;
} {
  const trimmed = rawUrl.trim();
  if (!trimmed) return { isLocalhost: false, normalizedUrl: '' };

  // Support bare ":5173" or "localhost:3000/app"
  const portShorthand = trimmed.match(/^:(\d{2,5})(\/.*)?$/);
  if (portShorthand) {
    const port = Number.parseInt(portShorthand[1], 10);
    const subPath = portShorthand[2] || '/';
    if (port >= 1 && port <= 65535) {
      return {
        isLocalhost: true,
        port,
        subPath,
        normalizedUrl: `http://localhost:${port}${subPath}`,
      };
    }
  }

  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
    ? trimmed
    : /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?(?:\/|$)/i.test(trimmed)
      ? `http://${trimmed}`
      : `https://${trimmed}`;

  try {
    const u = new URL(withScheme);
    const host = u.hostname.toLowerCase();
    const isLoopback =
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '0.0.0.0' ||
      host === '::1' ||
      host === '[::1]';
    if (isLoopback) {
      const port = u.port ? Number.parseInt(u.port, 10) : u.protocol === 'https:' ? 443 : 80;
      const subPath = `${u.pathname || '/'}${u.search || ''}${u.hash || ''}`;
      if (port >= 1 && port <= 65535) {
        return {
          isLocalhost: true,
          port,
          subPath,
          normalizedUrl: u.toString(),
        };
      }
    }
    return { isLocalhost: false, normalizedUrl: u.toString() };
  } catch {
    return { isLocalhost: false, normalizedUrl: withScheme };
  }
}

export function rewritePreviewUrlForHost(
  rawUrl: string,
  hostId: string,
  buildProxyUrl: (hostId: string, port: number, subPath: string) => string,
): { url: string; proxied: boolean; port?: number; originalUrl: string } {
  const parsed = parseLocalhostPreviewTarget(rawUrl);
  if (!parsed.normalizedUrl) {
    return { url: '', proxied: false, originalUrl: '' };
  }
  if (parsed.isLocalhost && parsed.port) {
    return {
      url: buildProxyUrl(hostId, parsed.port, parsed.subPath || '/'),
      proxied: true,
      port: parsed.port,
      originalUrl: parsed.normalizedUrl,
    };
  }
  return {
    url: parsed.normalizedUrl,
    proxied: false,
    originalUrl: parsed.normalizedUrl,
  };
}

/** Build `/ws/browser-preview` URL binding `sessionId` for active-session preview streaming. */
export function buildBrowserPreviewWsUrl(
  config: ConnectionConfig,
  params: {
    hostId: string;
    sessionId?: string;
    url: string;
    width?: number;
    height?: number;
    ticket?: string;
  },
  fallbackHref = 'http://localhost',
): string {
  const base = config.serverUrl ? new URL(config.serverUrl) : new URL(fallbackHref);
  const wsProto = base.protocol === 'https:' ? 'wss:' : 'ws:';
  const qs = new URLSearchParams({
    hostId: params.hostId,
    url: params.url,
    width: String(params.width || 1280),
    height: String(params.height || 800),
  });
  if (params.sessionId) {
    qs.set('sessionId', params.sessionId);
  }
  if (params.ticket) {
    qs.set('ticket', params.ticket);
  } else if (config.token) {
    qs.set('token', config.token);
  }
  return `${wsProto}//${base.host}/ws/browser-preview?${qs.toString()}`;
}

/** Reconstruct active docked A2UI surfaces with `update=true` patching & `deleteSurface` (`WB-AUX-02`). */
export function aggregateA2uiDockSurfaces(cards: A2UICardData[]): A2UICardData[] {
  const map = new Map<string, A2UICardData>();
  for (const card of cards) {
    if (card.deleteSurface) {
      map.delete(card.deleteSurface);
    }
    const isDocked =
      card.placement === 'aux_pane' || card.placement === 'dock' || card.toolName === 'a2ui_dock';
    if (!isDocked) continue;
    if (card.deleteSurface && (!card.payload || Object.keys(card.payload).length === 0)) {
      continue;
    }
    const key = card.surfaceId || card.id;
    const prev = map.get(key);
    if (prev && card.update) {
      map.set(key, {
        ...prev,
        ...card,
        id: prev.id,
        surfaceId: key,
        renderer: 'app',
        placement: 'aux_pane',
        title: card.title || prev.title,
        payload: { ...prev.payload, ...card.payload },
      });
    } else {
      map.set(key, {
        ...card,
        surfaceId: key,
        renderer: 'app',
        placement: 'aux_pane',
      });
    }
  }
  return Array.from(map.values());
}

export function formatCountdownRemaining(remainingSec?: number, expiresAt?: string, nowMs = Date.now()): string {
  let sec: number | undefined = remainingSec;
  if (expiresAt) {
    const exp = Date.parse(expiresAt);
    if (!Number.isNaN(exp)) {
      sec = Math.max(0, Math.floor((exp - nowMs) / 1000));
    }
  }
  if (typeof sec !== 'number' || !Number.isFinite(sec)) return '';
  if (sec <= 0) return '已到期';
  if (sec < 60) return `${Math.floor(sec)}s left`;
  if (sec < 3600) {
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return s > 0 ? `${m}m ${s}s left` : `${m}m left`;
  }
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return `${h}h ${String(m).padStart(2, '0')}m left`;
}

export interface CommandPaletteItem {
  id: string;
  kind: 'session' | 'file' | 'command' | 'action' | 'setting' | 'host';
  title: string;
  subtitle?: string;
}

export function fuzzyFilterCommandPalette<T extends CommandPaletteItem>(items: T[], query: string): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return items;
  const tokens = q.split(/\s+/).filter(Boolean);
  return items.filter((item) => {
    const hay = `${item.title} ${item.subtitle || ''} ${item.kind}`.toLowerCase();
    return tokens.every((tok) => hay.includes(tok));
  });
}

export type GlobalShortcutAction =
  | 'command_palette'
  | 'toggle_sidebar'
  | 'toggle_terminal'
  | 'toggle_overview'
  | 'new_session'
  | 'shortcuts_help'
  | null;

export function matchGlobalShortcut(ev: {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey?: boolean;
}): GlobalShortcutAction {
  const mod = ev.metaKey || ev.ctrlKey;
  if (!mod) return null;
  const k = ev.key.toLowerCase();
  if (ev.altKey && (k === 'o' || ev.key === 'ø' || ev.key === 'Ø')) return 'toggle_overview';
  if (k === 'k') return 'command_palette';
  if (k === 'b') return 'toggle_sidebar';
  if (k === 'j') return 'toggle_terminal';
  if (k === 'n') return 'new_session';
  if (k === '/' || k === '?') return 'shortcuts_help';
  return null;
}

export function shouldSendOnKeyDown(opts: {
  key: string;
  shiftKey: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
  isComposing: boolean;
  isTouchDevice: boolean;
  shortcut?: 'enter' | 'modEnter';
  enterToSendOnMobile?: boolean;
}): boolean {
  if (opts.isComposing || opts.key !== 'Enter') return false;
  const mode = opts.shortcut ?? 'enter';
  if (mode === 'modEnter') {
    return Boolean(opts.metaKey || opts.ctrlKey);
  }
  if (opts.shiftKey) return false;
  if (opts.isTouchDevice && !opts.enterToSendOnMobile) return false;
  return true;
}

export interface ConversationTurnSummary {
  turnIndex: number;
  userMessageId: string;
  preview: string;
  time: string;
}

export function extractConversationTurns(
  messages: Pick<ChatMessage, 'id' | 'role' | 'text' | 'time'>[],
): ConversationTurnSummary[] {
  const turns: ConversationTurnSummary[] = [];
  let idx = 0;
  for (const m of messages) {
    if (m.role === 'user') {
      idx += 1;
      const clean = (m.text || '').replace(/\s+/g, ' ').trim();
      turns.push({
        turnIndex: idx,
        userMessageId: m.id,
        preview: clean.slice(0, 72) || '(图片/附件消息)',
        time: m.time || '',
      });
    }
  }
  return turns;
}

export interface ConversationMatchHit {
  messageId: string;
  role: 'user' | 'assistant';
  snippet: string;
}

export function findConversationMatches(
  messages: Pick<ChatMessage, 'id' | 'role' | 'text' | 'thinking'>[],
  query: string,
): ConversationMatchHit[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const hits: ConversationMatchHit[] = [];
  for (const m of messages) {
    const body = `${m.text || ''}\n${m.thinking || ''}`;
    const pos = body.toLowerCase().indexOf(q);
    if (pos >= 0) {
      const start = Math.max(0, pos - 24);
      const end = Math.min(body.length, pos + q.length + 48);
      hits.push({
        messageId: m.id,
        role: m.role,
        snippet: body.slice(start, end).replace(/\s+/g, ' ').trim(),
      });
    }
  }
  return hits;
}

export function buildAuthenticatedMediaSrc(
  serverUrl: string,
  token: string,
  mediaUrl: string,
  ticket?: string | null,
): string {
  const base = serverUrl ? serverUrl.replace(/\/+$/, '') : '';
  const trimmed = mediaUrl.trim();
  if (!trimmed) return '';
  if (/^data:/i.test(trimmed)) return trimmed;
  const full = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : `${base}${trimmed.startsWith('/') ? '' : '/'}${trimmed}`;
  if (!ticket && !token) return full;
  try {
    const u = new URL(full, 'http://localhost');
    if (ticket) {
      u.searchParams.delete('token');
      u.searchParams.set('ticket', ticket);
    } else if (token && !u.searchParams.has('token') && !u.searchParams.has('ticket')) {
      u.searchParams.set('token', token);
    }
    return /^https?:\/\//i.test(full) ? u.toString() : `${u.pathname}${u.search}${u.hash}`;
  } catch {
    const sep = full.includes('?') ? '&' : '?';
    if (ticket) return `${full}${sep}ticket=${encodeURIComponent(ticket)}`;
    return `${full}${sep}token=${encodeURIComponent(token)}`;
  }
}

export function moveItemInCustomOrder(
  currentOrder: string[],
  visibleIds: string[],
  targetId: string,
  direction: 'up' | 'down',
): string[] {
  const merged = currentOrder.filter((id) => visibleIds.includes(id));
  for (const id of visibleIds) {
    if (!merged.includes(id)) merged.push(id);
  }
  const idx = merged.indexOf(targetId);
  if (idx < 0) return merged;
  const swapIdx = direction === 'up' ? idx - 1 : idx + 1;
  if (swapIdx < 0 || swapIdx >= merged.length) return merged;
  const copy = merged.slice();
  [copy[idx], copy[swapIdx]] = [copy[swapIdx], copy[idx]];
  return copy;
}

export function parseKeyValueLines(raw: string): Record<string, string> | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(obj)) {
        if (k.trim()) out[k.trim()] = String(v ?? '');
      }
      return Object.keys(out).length > 0 ? out : undefined;
    } catch {
      // fall through to line parsing
    }
  }
  const out: Record<string, string> = {};
  for (const line of trimmed.split(/\r?\n/)) {
    const eq = line.indexOf('=');
    const colon = line.indexOf(':');
    const sep = eq > 0 ? eq : colon;
    if (sep > 0) {
      const k = line.slice(0, sep).trim();
      const v = line.slice(sep + 1).trim();
      if (k) out[k] = v;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
