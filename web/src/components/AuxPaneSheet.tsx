import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import hljs from 'highlight.js';
import { api } from '../api';
import { openExternalUrl } from '../native';
import { parseFilePathAndLineRange, useAppStore } from '../store';
import { ResponsiveSheet } from './ui/ResponsiveSheet';
import {
  aggregateA2uiDockSurfaces,
  buildAuthenticatedMediaSrc,
  buildBrowserPreviewWsUrl,
  buildPlanProceedPrompt,
  buildSimpleLineDiff,
  extractMarkdownHeadings,
  findTextLineMatches,
  formatCountdownRemaining,
  paginateItems,
  parseDiffForView,
  partitionGitFiles,
  rewritePreviewUrlForHost,
  type DiffWordToken,
} from '../parityHelpers';
import {
  copyToClipboard,
  formatRelativeTime,
  formatReviewCommentsPrompt,
  triggerTextDownload,
} from '../utils';
import type {
  A2UICardData,
  ArtifactRevision,
  ArtifactSummary,
  AuxFileSelection,
  AuxPaneTab,
  BgTaskItem,
  CodeSearchMatch,
  FileContentResult,
  FileTreeEntry,
  GitBranchInfo,
  GitChangedFile,
  GitCommitDetail,
  GitCommitInfo,
  GitStatusResult,
  McpAppEntrypoint,
  MentionItem,
  ReviewComment,
  ThemeMode,
} from '../types';
import { A2UICard } from './A2UICard';
import { GenUiFrame, resolveEffectiveLightDark } from './GenUiFrame';
import {
  IconBack,
  IconCheck,
  IconChevDown,
  IconChevRight,
  IconClose,
  IconCopy,
  IconDownload,
  IconEdit,
  IconFile,
  IconFolder,
  IconGit,
  IconGlobe,
  IconLayers,
  IconList,
  IconMessage,
  IconPlay,
  IconPlugins,
  IconPlus,
  IconRestart,
  IconSearch,
  IconSend,
  IconSidebar,
  IconSplit,
  IconStop,
  IconTerm,
  IconTrash,
} from './Icons';
import { MarkdownBlock } from './MarkdownBlock';
import { McpAppFrame } from './McpAppFrame';
import { XtermTerminal } from './XtermTerminal';

interface AuxPaneProps {
  mode: 'sheet' | 'dock';
  forcedCloseAriaLabel?: string;
  forcedTab?: AuxPaneTab;
}

const OFFICE_EXTENSIONS = ['docx', 'xlsx', 'pptx', 'doc', 'xls', 'ppt'];
function isSshCapabilityMessage(msg: string | null | undefined): boolean {
  if (!msg) return false;
  return /ssh|fallback|shell|not configured|no shell|capabilit/i.test(msg);
}
const BROWSER_STATUS_LABEL: Record<'connecting' | 'connected' | 'closed' | 'error', string> = {
  connecting: '连接中',
  connected: '已连接',
  closed: '已断开',
  error: '连接异常',
};

/* =========================================================================
   Shared Helpers: CSV, Balanced HLJS Per-Line Spans, Mermaid, JSON Tree, Inline Comments
   ========================================================================= */

function parseCsvRows(raw: string): string[][] {
  return raw
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
    .slice(0, 300)
    .map((line) => {
      const cells: string[] = [];
      let cur = '';
      let inQuotes = false;
      for (let i = 0; i < line.length; i += 1) {
        const ch = line[i];
        if (ch === '"') {
          inQuotes = !inQuotes;
        } else if (ch === ',' && !inQuotes) {
          cells.push(cur.trim());
          cur = '';
        } else {
          cur += ch;
        }
      }
      cells.push(cur.trim());
      return cells;
    });
}

const EXT_TO_HLJS_LANG: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  py: 'python',
  go: 'go',
  rs: 'rust',
  java: 'java',
  kt: 'kotlin',
  swift: 'swift',
  rb: 'ruby',
  php: 'php',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  cc: 'cpp',
  hpp: 'cpp',
  cs: 'csharp',
  css: 'css',
  scss: 'scss',
  html: 'xml',
  htm: 'xml',
  xml: 'xml',
  svg: 'xml',
  json: 'json',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'ini',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  sql: 'sql',
  md: 'markdown',
  markdown: 'markdown',
  dockerfile: 'dockerfile',
};

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function splitHighlightedHtmlIntoLines(html: string): string[] {
  const rawLines = html.split('\n');
  const openSpans: string[] = [];
  const tagRegex = /<\/?span\b[^>]*>/gi;
  return rawLines.map((rawLine) => {
    const prefix = openSpans.join('');
    let match: RegExpExecArray | null;
    tagRegex.lastIndex = 0;
    while ((match = tagRegex.exec(rawLine)) !== null) {
      const tag = match[0];
      if (tag.startsWith('</')) {
        openSpans.pop();
      } else if (!tag.endsWith('/>')) {
        openSpans.push(tag);
      }
    }
    const suffix = '</span>'.repeat(openSpans.length);
    return `${prefix}${rawLine}${suffix}`;
  });
}

function highlightCodeLines(content: string, ext: string, maxHighlightLines = 2500): string[] {
  const normalized = content.replace(/\r\n/g, '\n');
  const rawLines = normalized.split('\n');
  if (!normalized.trim()) return rawLines.map(() => '');

  const lang = EXT_TO_HLJS_LANG[ext.toLowerCase()];
  try {
    const headChunk =
      rawLines.length > maxHighlightLines ? rawLines.slice(0, maxHighlightLines).join('\n') : normalized;
    const highlighted =
      lang && hljs.getLanguage(lang)
        ? hljs.highlight(headChunk, { language: lang, ignoreIllegals: true }).value
        : hljs.highlightAuto(headChunk.slice(0, 40_000)).value;
    const headHtml = splitHighlightedHtmlIntoLines(highlighted);
    if (rawLines.length <= maxHighlightLines) return headHtml;
    const tailHtml = rawLines.slice(maxHighlightLines).map(escapeHtml);
    return [...headHtml, ...tailHtml];
  } catch {
    return rawLines.map(escapeHtml);
  }
}

const HLJS_THEME_STYLE = `
.agy-hljs .hljs-keyword, .agy-hljs .hljs-selector-tag, .agy-hljs .hljs-doctag { color: #c084fc; font-weight: 500; }
.t-archive .agy-hljs .hljs-keyword, .t-dsh-light .agy-hljs .hljs-keyword { color: #7c3aed; }
.agy-hljs .hljs-string, .agy-hljs .hljs-regexp, .agy-hljs .hljs-addition { color: #34d399; }
.t-archive .agy-hljs .hljs-string, .t-dsh-light .agy-hljs .hljs-string { color: #0d8a6a; }
.agy-hljs .hljs-number, .agy-hljs .hljs-literal, .agy-hljs .hljs-symbol { color: var(--g-syn-num, #fbbf24); }
.agy-hljs .hljs-comment, .agy-hljs .hljs-quote { color: var(--g-syn-cm, #64748b); font-style: italic; }
.agy-hljs .hljs-title, .agy-hljs .hljs-section, .agy-hljs .hljs-built_in { color: #38bdf8; }
.t-archive .agy-hljs .hljs-title, .t-dsh-light .agy-hljs .hljs-title { color: #0284c7; }
.agy-hljs .hljs-type, .agy-hljs .hljs-class .hljs-title { color: #fbbf24; }
.t-archive .agy-hljs .hljs-type, .t-dsh-light .agy-hljs .hljs-type { color: #b45309; }
.agy-hljs .hljs-attr, .agy-hljs .hljs-attribute, .agy-hljs .hljs-variable, .agy-hljs .hljs-template-variable { color: #67e8f9; }
.t-archive .agy-hljs .hljs-attr, .t-dsh-light .agy-hljs .hljs-attr { color: #c2410c; }
.agy-hljs .hljs-meta, .agy-hljs .hljs-deletion { color: #fb7185; }
`;

function renderWordDiffTokens(tokens: DiffWordToken[] | undefined, fallbackText: string, mode: 'add' | 'del' | 'context') {
  if (!tokens || tokens.length === 0) {
    return fallbackText || ' ';
  }
  const highlightBg =
    mode === 'add'
      ? 'rgba(16, 185, 129, 0.32)'
      : mode === 'del'
        ? 'rgba(244, 63, 94, 0.32)'
        : undefined;
  return tokens.map((tok, idx) =>
    tok.changed && highlightBg ? (
      <span key={idx} className="rounded-[2px] px-[1px]" style={{ background: highlightBg }}>
        {tok.text}
      </span>
    ) : (
      <React.Fragment key={idx}>{tok.text}</React.Fragment>
    ),
  );
}

const StandaloneMermaidViewer: React.FC<{ code: string; theme: ThemeMode }> = ({ code, theme }) => {
  const [svg, setSvg] = useState<string>('');
  const [err, setErr] = useState<string | null>(null);
  const resolved = resolveEffectiveLightDark(theme);

  useEffect(() => {
    let cancelled = false;
    setErr(null);
    const run = async () => {
      try {
        const mod = await import('mermaid');
        const mermaid = mod.default;
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          theme: resolved === 'light' ? 'default' : 'dark',
        });
        const renderId = `agy-mmd-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const out = await mermaid.render(renderId, code.trim());
        if (!cancelled) setSvg(out.svg);
      } catch (e) {
        if (!cancelled) setErr(e instanceof Error ? e.message : 'Mermaid 语法解析失败');
      }
    };
    if (code.trim()) void run();
    return () => {
      cancelled = true;
    };
  }, [code, resolved]);

  if (err) {
    return (
      <div className="space-y-2">
        <div className="p-2.5 r-sm border border-[var(--g-red)] text-[11.5px] font-mono text-rose-400">
          Mermaid 渲染异常: {err}
        </div>
        <pre className="p-3 r-sm g-code border g-rule text-[11px] font-mono g-ink-2 overflow-x-auto">{code}</pre>
      </div>
    );
  }
  if (!svg) {
    return <div className="py-8 text-center text-xs font-mono g-ink-3">正在渲染 Mermaid 图表...</div>;
  }
  return (
    <div
      className="p-3 r-sm g-card border g-rule overflow-x-auto flex justify-center"
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
};

const JsonTreeNode: React.FC<{ name?: string; value: unknown; depth?: number }> = ({
  name,
  value,
  depth = 0,
}) => {
  const [open, setOpen] = useState(depth < 2);
  const isArray = Array.isArray(value);
  const isObj = value !== null && typeof value === 'object' && !isArray;

  if (!isArray && !isObj) {
    let color = 'var(--g-ink-1)';
    let formatted = String(value);
    if (typeof value === 'string') {
      color = 'var(--g-green)';
      formatted = `"${value}"`;
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      color = 'var(--g-ochre)';
    } else if (value === null) {
      color = 'var(--g-ink-4)';
      formatted = 'null';
    }
    return (
      <div className="py-0.5 pl-3 font-mono text-[11px] leading-relaxed break-all">
        {name !== undefined && <span className="g-cyan">{name}: </span>}
        <span style={{ color }}>{formatted}</span>
      </div>
    );
  }

  const entries = isArray
    ? (value as unknown[]).map((v, i) => [String(i), v] as const)
    : Object.entries(value as Record<string, unknown>);

  return (
    <div className={depth > 0 ? 'pl-3 border-l border-[var(--g-rule)]' : ''}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="py-0.5 flex items-center gap-1 text-left font-mono text-[11px] hover:g-cyan"
      >
        {open ? <IconChevDown className="w-2.5 h-2.5 g-ink-3" /> : <IconChevRight className="w-2.5 h-2.5 g-ink-3" />}
        {name !== undefined && <span className="g-cyan">{name}: </span>}
        <span className="g-ink-3">
          {isArray ? `Array(${entries.length})` : `{${entries.length} keys}`}
        </span>
      </button>
      {open && (
        <div>
          {entries.slice(0, 250).map(([k, v]) => (
            <JsonTreeNode key={k} name={k} value={v} depth={depth + 1} />
          ))}
          {entries.length > 250 && (
            <div className="pl-3 py-0.5 text-[10.5px] font-mono g-ink-4">
              … 省略其余 {entries.length - 250} 项
            </div>
          )}
        </div>
      )}
    </div>
  );
};

const StructuredJsonViewer: React.FC<{ content: string }> = ({ content }) => {
  const [viewMode, setViewMode] = useState<'tree' | 'table'>('tree');
  const parsed = useMemo(() => {
    try {
      return { ok: true as const, data: JSON.parse(content) as unknown };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : 'Invalid JSON' };
    }
  }, [content]);

  if (!parsed.ok) {
    return (
      <div className="space-y-2">
        <div className="text-[11px] font-mono text-rose-400">JSON 解析错误: {parsed.error}</div>
        <pre className="p-3 r-sm g-code border g-rule text-[11px] font-mono g-ink-1 overflow-x-auto">{content}</pre>
      </div>
    );
  }

  const isTableEligible =
    Array.isArray(parsed.data) &&
    parsed.data.length > 0 &&
    parsed.data.every((item) => item && typeof item === 'object' && !Array.isArray(item));

  const tableColumns = isTableEligible
    ? Array.from(
        new Set(
          (parsed.data as Array<Record<string, unknown>>)
            .slice(0, 50)
            .flatMap((row) => Object.keys(row)),
        ),
      ).slice(0, 16)
    : [];

  return (
    <div className="space-y-2">
      {isTableEligible && (
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setViewMode('tree')}
            className={`h-6 px-2 rounded text-[10.5px] font-mono ${
              viewMode === 'tree' ? 'g-card-2 g-cyan font-semibold' : 'g-ink-3'
            }`}
          >
            Tree 树状
          </button>
          <button
            type="button"
            onClick={() => setViewMode('table')}
            className={`h-6 px-2 rounded text-[10.5px] font-mono ${
              viewMode === 'table' ? 'g-card-2 g-cyan font-semibold' : 'g-ink-3'
            }`}
          >
            Table 表格 ({(parsed.data as unknown[]).length})
          </button>
        </div>
      )}

      {isTableEligible && viewMode === 'table' ? (
        <div className="overflow-x-auto border g-rule r-sm">
          <table className="w-full text-[11px] font-mono border-collapse">
            <thead>
              <tr className="g-card-2 font-semibold">
                {tableColumns.map((col) => (
                  <th key={col} className="px-2 py-1.5 border-r g-rule text-left whitespace-nowrap g-cyan">
                    {col}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {(parsed.data as Array<Record<string, unknown>>).slice(0, 200).map((row, rIdx) => (
                <tr key={rIdx} className="border-t g-rule">
                  {tableColumns.map((col) => {
                    const cell = row[col];
                    const str =
                      cell === undefined
                        ? ''
                        : typeof cell === 'object'
                          ? JSON.stringify(cell)
                          : String(cell);
                    return (
                      <td key={col} className="px-2 py-1 border-r g-rule whitespace-nowrap max-w-[260px] truncate">
                        {str}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="p-2.5 r-sm g-code border g-rule overflow-x-auto">
          <JsonTreeNode value={parsed.data} />
        </div>
      )}
    </div>
  );
};

interface InlineCommentThreadProps {
  comments: ReviewComment[];
  onEdit: (comment: ReviewComment, newText: string) => void;
  onDelete: (id: string) => void;
}

const InlineCommentThread: React.FC<InlineCommentThreadProps> = ({ comments, onEdit, onDelete }) => {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');

  if (comments.length === 0) return null;

  return (
    <div
      onClick={(e) => e.stopPropagation()}
      className="my-1 mx-2 p-2 r-xs border border-[var(--g-cyan-ring)] bg-[var(--g-glass-card-2)] space-y-1.5 text-[11.5px] font-sans"
    >
      {comments.map((c) => {
        const isEditing = editingId === c.id;
        return (
          <div key={c.id} className="space-y-1">
            <div className="flex items-center justify-between gap-2 text-[10px] font-mono g-ink-3">
              <span className="g-cyan font-semibold">
                批注 {c.line ? `L${c.line}${c.endLine && c.endLine > c.line ? `-L${c.endLine}` : ''}` : ''}{' '}
                {c.side === 'left' ? '(旧行)' : ''}
              </span>
              <div className="flex items-center gap-1.5">
                {!isEditing && (
                  <button
                    type="button"
                    onClick={() => {
                      setEditingId(c.id);
                      setDraft(c.text);
                    }}
                    className="g-ink-2 hover:g-cyan flex items-center gap-0.5"
                  >
                    <IconEdit className="w-3 h-3" />
                    <span>编辑</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onDelete(c.id)}
                  className="text-rose-400 hover:underline flex items-center gap-0.5"
                >
                  <IconTrash className="w-3 h-3" />
                  <span>删除</span>
                </button>
              </div>
            </div>

            {isEditing ? (
              <div className="space-y-1">
                <textarea
                  rows={2}
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  className="w-full p-1.5 rounded bg-[var(--g-glass-card)] border g-rule-2 text-[11.5px] g-ink-1 outline-none resize-none"
                />
                <div className="flex justify-end gap-1.5 text-[10.5px]">
                  <button
                    type="button"
                    onClick={() => setEditingId(null)}
                    className="g-ghost h-6 px-2"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (draft.trim()) {
                        onEdit(c, draft.trim());
                        setEditingId(null);
                      }
                    }}
                    className="g-cta h-6 px-2.5"
                  >
                    保存
                  </button>
                </div>
              </div>
            ) : (
              <div className="g-ink-1 whitespace-pre-wrap break-words leading-snug">{c.text}</div>
            )}
          </div>
        );
      })}
    </div>
  );
};

function vcsBadgeColor(st?: string): string {
  const code = (st || '').trim().toUpperCase();
  if (code.includes('A')) return 'var(--g-green)';
  if (code.includes('D')) return 'var(--g-red)';
  if (code.includes('?')) return 'var(--g-cyan)';
  return 'var(--g-ochre)';
}

/* =========================================================================
   Main AuxPaneContent & AuxPaneSheet
   ========================================================================= */

export const AuxPaneContent: React.FC<AuxPaneProps> = ({ mode, forcedCloseAriaLabel, forcedTab }) => {
  const {
    conn,
    hosts,
    activeSession,
    toggleSidebarCollapsed,
    auxTab: storeAuxTab,
    setAuxTab,
    previewUrl,
    setPreviewUrl,
    pendingAuxFilePath,
    setPendingAuxFilePath,
    pendingAuxFileSelection,
    setPendingAuxFileSelection,
    pendingArtifactName,
    setPendingArtifactName,
    pendingMcpApp,
    setPendingMcpApp,
    openAuxTabs,
    activateAuxTab,
    closeAuxTab,
    openAuxPane,
    setOverlay,
    settings,
    prefs,
    updatePrefs,
    reviewComments,
    addReviewComment,
    removeReviewComment,
    clearReviewComments,
    insertIntoComposer,
    sendPrompt,
    shareOrDownload,
    showToast,
  } = useAppStore();

  const rootRef = useRef<HTMLDivElement | null>(null);
  const [switchedFromForced, setSwitchedFromForced] = useState(false);
  const auxTab: AuxPaneTab = !switchedFromForced && forcedTab ? forcedTab : storeAuxTab;
  const selectTab = (next: AuxPaneTab) => {
    setSwitchedFromForced(true);
    setAuxTab(next);
  };
  const hostId = activeSession?.hostId || hosts[0]?.id || 'local';
  const workspace = activeSession?.workspace || hosts[0]?.defaultWorkspaces?.[0] || '~';
  const theme: ThemeMode = prefs.theme || 'dsh-dark';

  const [plusMenuOpen, setPlusMenuOpen] = useState(false);
  const [mcpEntrypoints, setMcpEntrypoints] = useState<McpAppEntrypoint[]>([]);
  const [activeDockedSurfaceId, setActiveDockedSurfaceId] = useState<string | null>(null);
  const [showAllCommentsDrawer, setShowAllCommentsDrawer] = useState(false);

  // Sync docked <aside> width with prefs.auxWidthPx when mounted inside ChatScreen's <aside>
  useEffect(() => {
    if (mode !== 'dock') return;
    const aside = rootRef.current?.parentElement;
    if (aside && aside.tagName === 'ASIDE') {
      if (prefs.auxMaximized) {
        aside.style.width = '100%';
      } else {
        const targetWidth = Math.max(320, Math.min(980, prefs.auxWidthPx || 420));
        aside.style.width = `${targetWidth}px`;
      }
    }
  }, [mode, prefs.auxWidthPx, prefs.auxMaximized]);

  const handleStartResize = (e: React.PointerEvent) => {
    if (mode !== 'dock') return;
    e.preventDefault();
    const startX = e.clientX;
    const aside = rootRef.current?.parentElement;
    const startWidth = aside?.getBoundingClientRect().width || prefs.auxWidthPx || 420;

    const onMove = (ev: PointerEvent) => {
      const delta = startX - ev.clientX;
      const maxAllowed = Math.max(420, window.innerWidth - 260);
      const nextWidth = Math.round(Math.max(320, Math.min(maxAllowed, startWidth + delta)));
      if (aside && aside.tagName === 'ASIDE') {
        aside.style.width = `${nextWidth}px`;
      }
      updatePrefs({ auxWidthPx: nextWidth, auxMaximized: false });
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  // Aggregate a2ui_dock surfaces across active session messages (WB-AUX-02)
  const dockedA2uiSurfaces = useMemo<A2UICardData[]>(() => {
    if (!activeSession?.messages) return [];
    const allCards: A2UICardData[] = [];
    for (const m of activeSession.messages) {
      if (m.a2uiCards?.length) allCards.push(...m.a2uiCards);
    }
    return aggregateA2uiDockSurfaces(allCards);
  }, [activeSession?.messages]);

  useEffect(() => {
    if (
      activeDockedSurfaceId &&
      !dockedA2uiSurfaces.some((s) => (s.surfaceId || s.id) === activeDockedSurfaceId)
    ) {
      setActiveDockedSurfaceId(null);
    }
  }, [dockedA2uiSurfaces, activeDockedSurfaceId]);

  // Tracks an explicit user switch away from a docked surface (Web/Dev Server button)
  // so auto-selection does not immediately steal focus back.
  const userDismissedDockRef = useRef(false);
  const handleSelectDockedSurface = useCallback((id: string | null) => {
    userDismissedDockRef.current = id === null;
    setActiveDockedSurfaceId(id);
  }, []);

  // A2UI dock cards may request opening the Preview tab on a specific docked surface.
  useEffect(() => {
    const onOpenDock = (ev: Event) => {
      const detail = (ev as CustomEvent).detail as
        | { surfaceId?: string; card?: A2UICardData }
        | undefined;
      const sid = detail?.surfaceId || detail?.card?.surfaceId || detail?.card?.id;
      userDismissedDockRef.current = false;
      if (sid) setActiveDockedSurfaceId(sid);
      setAuxTab('preview');
    };
    window.addEventListener('endlink:open-a2ui-dock', onOpenDock as EventListener);
    window.addEventListener('agy:open-a2ui-dock', onOpenDock as EventListener);
    return () => {
      window.removeEventListener('endlink:open-a2ui-dock', onOpenDock as EventListener);
      window.removeEventListener('agy:open-a2ui-dock', onOpenDock as EventListener);
    };
  }, [setAuxTab]);

  // While on Preview with no explicitly chosen docked surface, default to the last docked surface.
  useEffect(() => {
    if (auxTab !== 'preview') return;
    if (userDismissedDockRef.current) return;
    if (activeDockedSurfaceId || dockedA2uiSurfaces.length === 0) return;
    const last = dockedA2uiSurfaces[dockedA2uiSurfaces.length - 1];
    const sid = last.surfaceId || last.id;
    if (sid) setActiveDockedSurfaceId(sid);
  }, [auxTab, activeDockedSurfaceId, dockedA2uiSurfaces]);

  useEffect(() => {
    if (auxTab !== 'preview') userDismissedDockRef.current = false;
  }, [auxTab]);

  // Consume a pending docked A2UI surface left in sessionStorage while the sheet was unmounted.
  useEffect(() => {
    const PENDING_KEY = 'endlink:pendingAuxA2uiSurface';
    let raw: string | null = null;
    try {
      raw = sessionStorage.getItem(PENDING_KEY);
    } catch {
      return;
    }
    if (!raw) return;
    let parsed: { surfaceId?: string; card?: A2UICardData } | null = null;
    try {
      parsed = JSON.parse(raw) as { surfaceId?: string; card?: A2UICardData };
    } catch {
      try {
        sessionStorage.removeItem(PENDING_KEY);
      } catch {
        // ignore
      }
      return;
    }
    const wanted = parsed?.surfaceId || parsed?.card?.surfaceId || parsed?.card?.id;
    if (!wanted) {
      try {
        sessionStorage.removeItem(PENDING_KEY);
      } catch {
        // ignore
      }
      return;
    }
    const match = dockedA2uiSurfaces.find((s) => (s.surfaceId || s.id) === wanted);
    if (!match && dockedA2uiSurfaces.length === 0) return; // wait for docked surfaces projection to arrive
    const target = match || dockedA2uiSurfaces[dockedA2uiSurfaces.length - 1];
    const sid = target?.surfaceId || target?.id || wanted;
    try {
      sessionStorage.removeItem(PENDING_KEY);
    } catch {
      // ignore
    }
    setActiveDockedSurfaceId(sid);
    setAuxTab('preview');
  }, [dockedA2uiSurfaces, setAuxTab]);

  const loadLaunchers = useCallback(async () => {
    const eps = await api.listMcpAppEntrypoints(hostId, workspace).catch(() => [] as McpAppEntrypoint[]);
    setMcpEntrypoints(eps);
  }, [hostId, workspace]);

  useEffect(() => {
    if (plusMenuOpen || auxTab === 'mcp-app') {
      void loadLaunchers();
    }
  }, [plusMenuOpen, auxTab, loadLaunchers]);

  const closeAriaLabelByTab: Record<AuxPaneTab, string> = {
    files: '关闭文件面板',
    git: '关闭 Git 变更面板',
    terminal: '关闭终端面板',
    artifacts: '关闭制品面板',
    preview: '关闭预览面板',
    'mcp-app': '关闭 MCP App 面板',
  };
  const closeAriaLabel = closeAriaLabelByTab[auxTab] || forcedCloseAriaLabel || '关闭辅助面板';

  const closePane = () => {
    if (prefs.auxMaximized) {
      updatePrefs({ auxMaximized: false });
    }
    if (mode === 'dock') {
      updatePrefs({ auxDocked: false });
    } else {
      setOverlay(null);
    }
  };

  // Inline comment composer modal state (supports editing & left/right diff sides)
  const [commentTarget, setCommentTarget] = useState<{
    targetType: 'file' | 'diff' | 'artifact';
    path: string;
    line?: number;
    endLine?: number;
    side?: 'left' | 'right';
    snippet?: string;
  } | null>(null);
  const [commentInput, setCommentInput] = useState('');

  const handleSaveComment = (e: React.FormEvent) => {
    e.preventDefault();
    if (!commentTarget || !commentInput.trim()) return;
    addReviewComment({
      targetType: commentTarget.targetType,
      path: commentTarget.path,
      line: commentTarget.line,
      endLine: commentTarget.endLine,
      side: commentTarget.side,
      snippet: commentTarget.snippet,
      text: commentInput.trim(),
    });
    setCommentTarget(null);
    setCommentInput('');
  };

  const handleEditReviewComment = useCallback(
    (existing: ReviewComment, newText: string) => {
      removeReviewComment(existing.id);
      addReviewComment({
        targetType: existing.targetType,
        path: existing.path,
        line: existing.line,
        endLine: existing.endLine,
        side: existing.side,
        snippet: existing.snippet,
        text: newText,
        updatedAt: new Date().toISOString(),
      });
    },
    [removeReviewComment, addReviewComment],
  );

  const handleSendAllComments = async () => {
    const prompt = formatReviewCommentsPrompt(reviewComments);
    if (!prompt) return;
    if (activeSession) {
      await sendPrompt(activeSession.id, prompt);
      clearReviewComments();
      showToast('已发送全部评审意见给 Agent');
      if (mode === 'sheet') setOverlay(null);
    } else {
      insertIntoComposer(prompt);
      clearReviewComments();
    }
  };

  const commentCounts = useMemo(() => {
    let file = 0;
    let diff = 0;
    let artifact = 0;
    for (const c of reviewComments) {
      if (c.targetType === 'file') file += 1;
      else if (c.targetType === 'diff') diff += 1;
      else if (c.targetType === 'artifact') artifact += 1;
    }
    return { file, diff, artifact };
  }, [reviewComments]);

  const baseTabs: Array<{ id: AuxPaneTab; label: string; aria: string; badge?: number }> = [
    { id: 'files', label: 'Files', aria: 'Files 标签', badge: commentCounts.file || undefined },
    { id: 'git', label: 'Git', aria: 'Git 标签', badge: commentCounts.diff || undefined },
    { id: 'terminal', label: 'Terminal', aria: 'Terminal 标签' },
    { id: 'artifacts', label: 'Artifacts', aria: 'Artifacts 标签', badge: commentCounts.artifact || undefined },
    {
      id: 'preview',
      label: 'Preview',
      aria: 'Preview 标签',
      badge: dockedA2uiSurfaces.length || undefined,
    },
    ...(auxTab === 'mcp-app' || pendingMcpApp
      ? [{ id: 'mcp-app' as const, label: pendingMcpApp?.title || 'MCP App', aria: 'MCP App 标签' }]
      : []),
  ];

  const isMaximized = Boolean(prefs.auxMaximized);

  return (
    <div
      ref={rootRef}
      className={`flex flex-col flex-1 min-h-0 overflow-hidden relative ${
        isMaximized ? 'fixed inset-0 z-40 g-sheet safe-top safe-bottom safe-x' : ''
      }`}
    >
      {/* Left-edge drag resize handle when docked on desktop (WB-AUX-04) */}
      {mode === 'dock' && !isMaximized && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="调整辅助面板宽度"
          onPointerDown={handleStartResize}
          className="hidden lg:block absolute left-0 top-0 bottom-0 w-1.5 cursor-col-resize z-30 hover:bg-[var(--g-cyan-ring)] transition-colors"
        />
      )}

      <style>{HLJS_THEME_STYLE}</style>

      {/* Primary AuxPane Header */}
      {mode === 'dock' && <div className="prts-stripe-cyan shrink-0" />}
      <div className="prts-halftone px-2 py-2 border-b g-rule flex items-center justify-between gap-1 shrink-0">
        <div className="flex items-center gap-0.5 sm:gap-1 overflow-x-auto no-scrollbar relative z-10 min-w-0 flex-1">
          {mode === 'dock' && (
            <button
              type="button"
              onClick={toggleSidebarCollapsed}
              title="Toggle sidebar (⌘B)"
              aria-label="切换会话侧栏显示"
              className="hidden lg:flex g-ghost w-7 h-7 items-center justify-center g-ink-3 shrink-0"
            >
              <IconSidebar className="w-3.5 h-3.5" />
            </button>
          )}

          {baseTabs.map((t) => {
            const on = auxTab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                aria-label={t.aria}
                onClick={() => selectTab(t.id)}
                className={`h-8 px-2 r-xs text-[11.5px] font-mono shrink-0 border transition flex items-center gap-1 ${
                  on
                    ? 'g-card-2 border-[var(--g-cyan-ring)] g-cyan font-semibold'
                    : 'border-transparent g-ink-2 hover:bg-[var(--g-hover)]'
                }`}
              >
                <span>{t.label}</span>
                {typeof t.badge === 'number' && t.badge > 0 && (
                  <span className="px-1 rounded-full text-[9.5px] bg-[var(--g-cyan-soft)] g-cyan">
                    {t.badge}
                  </span>
                )}
              </button>
            );
          })}

          {/* "+" MCP App / Overview Launcher */}
          <button
            type="button"
            aria-label="打开 MCP App 面板菜单"
            title="Launch MCP App / Overview (+)"
            onClick={() => setPlusMenuOpen((v) => !v)}
            className={`h-8 w-8 r-xs border flex items-center justify-center shrink-0 ml-0.5 transition ${
              plusMenuOpen
                ? 'g-card-2 border-[var(--g-cyan-ring)] g-cyan'
                : 'border-[var(--g-rule)] g-ink-2 hover:bg-[var(--g-hover)]'
            }`}
          >
            <IconPlus className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="flex items-center gap-1 shrink-0 relative z-10">
          {mode === 'dock' && (
            <button
              type="button"
              onClick={() => updatePrefs({ auxMaximized: !isMaximized })}
              title={isMaximized ? '还原面板尺寸' : '最大化面板'}
              aria-label={isMaximized ? '还原辅助面板' : '最大化辅助面板'}
              className="hidden lg:inline-flex g-ghost h-8 px-2 text-[11px] font-mono g-ink-3 hover:g-cyan items-center"
            >
              {isMaximized ? '还原' : '全宽'}
            </button>
          )}
          <button
            type="button"
            onClick={closePane}
            aria-label={closeAriaLabel}
            className="g-ghost w-8 h-8 flex items-center justify-center shrink-0"
          >
            <IconClose />
          </button>
        </div>
      </div>

      {/* "+" Dropdown Menu for MCP Apps, Overview & Docked A2UI Surfaces */}
      {plusMenuOpen && (
        <div className="px-3 py-2 border-b g-rule g-card-2 space-y-2 text-[11px] font-mono shrink-0 max-h-56 overflow-y-auto phone-scroll">
          <div className="flex items-center justify-between gap-2 text-[10px] g-ink-3">
            <span className="truncate">扩展工作区 (MCP Apps · A2UI · 总览)</span>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => {
                  setPlusMenuOpen(false);
                  setOverlay('overview');
                }}
                className="g-card px-2 py-0.5 r-xs text-[10.5px] g-cyan border-[var(--g-cyan-ring)]"
              >
                会话总览 Overview
              </button>
              <button type="button" onClick={() => setPlusMenuOpen(false)} className="g-ink-3 hover:g-ink-1">
                收起
              </button>
            </div>
          </div>

          {mcpEntrypoints.length > 0 && (
            <div className="space-y-1">
              <div className="text-[10px] g-cyan">MCP Apps (ui://)</div>
              <div className="flex flex-wrap gap-1.5">
                {mcpEntrypoints.map((ep) => (
                  <button
                    key={ep.id}
                    type="button"
                    onClick={() => {
                      setPlusMenuOpen(false);
                      openAuxPane('mcp-app', { mcpApp: ep, label: ep.title });
                    }}
                    className="g-card px-2 py-1 r-xs text-[11px] g-ink-1 hover:border-[var(--g-cyan-ring)] flex items-center gap-1"
                  >
                    <IconPlugins className="w-3 h-3 g-cyan" />
                    <span>{ep.title}</span>
                    <span className="g-ink-4 text-[9.5px]">({ep.serverName})</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {dockedA2uiSurfaces.length > 0 && (
            <div className="space-y-1">
              <div className="text-[10px] g-cyan">A2UI Docked Surfaces</div>
              <div className="flex flex-wrap gap-1.5">
                {dockedA2uiSurfaces.map((surf) => (
                  <button
                    key={surf.surfaceId || surf.id}
                    type="button"
                    onClick={() => {
                      setPlusMenuOpen(false);
                      setActiveDockedSurfaceId(surf.surfaceId || surf.id);
                      setAuxTab('preview');
                    }}
                    className="g-card px-2 py-1 r-xs text-[11px] g-ink-1 hover:border-[var(--g-cyan-ring)]"
                  >
                    A2UI: {surf.title || surf.surfaceId || surf.id}
                  </button>
                ))}
              </div>
            </div>
          )}

          {mcpEntrypoints.length === 0 && dockedA2uiSurfaces.length === 0 && (
            <div className="py-2 text-center g-ink-4 text-[11px]">
              当前主机暂未发现声明 aux_pane 入口的 MCP App 或 A2UI 面板
            </div>
          )}
        </div>
      )}

      {/* Persistent Multi-Tab Open Files / Artifacts / Docked Surfaces Bar (VER-08, WB-AUX-04) */}
      {(openAuxTabs.length > 0 || dockedA2uiSurfaces.length > 0) && (
        <div className="px-2.5 py-1 border-b g-rule g-card flex items-center gap-1 overflow-x-auto no-scrollbar shrink-0">
          {openAuxTabs.map((item) => {
            const isActiveItem =
              (item.filePath && auxTab === 'files' && pendingAuxFileSelection?.path === item.filePath) ||
              (item.artifactName && auxTab === 'artifacts' && pendingArtifactName === item.artifactName) ||
              (item.mcpApp && auxTab === 'mcp-app' && pendingMcpApp?.id === item.mcpApp.id) ||
              (item.previewUrl && auxTab === 'preview' && !activeDockedSurfaceId && previewUrl === item.previewUrl);

            return (
              <div
                key={item.id}
                className={`flex items-center gap-1 px-2 h-6 rounded text-[10.5px] font-mono shrink-0 border ${
                  isActiveItem
                    ? 'g-card-2 border-[var(--g-cyan-ring)] g-cyan'
                    : 'border-[var(--g-rule)] g-ink-3 hover:g-ink-1'
                }`}
              >
                <button
                  type="button"
                  onClick={() => {
                    setActiveDockedSurfaceId(null);
                    activateAuxTab(item.id);
                  }}
                  className="truncate max-w-[140px]"
                  title={item.filePath || item.artifactName || item.previewUrl || item.label}
                >
                  {item.label}
                </button>
                <button
                  type="button"
                  aria-label={`关闭打开项 ${item.label}`}
                  onClick={() => closeAuxTab(item.id)}
                  className="hover:text-rose-400"
                >
                  <IconClose className="w-2.5 h-2.5" />
                </button>
              </div>
            );
          })}

          {dockedA2uiSurfaces.map((surf) => {
            const sid = surf.surfaceId || surf.id;
            const on = auxTab === 'preview' && activeDockedSurfaceId === sid;
            return (
              <button
                key={`a2ui-dock:${sid}`}
                type="button"
                onClick={() => {
                  setActiveDockedSurfaceId(sid);
                  setAuxTab('preview');
                }}
                className={`px-2 h-6 rounded text-[10.5px] font-mono shrink-0 border flex items-center gap-1 ${
                  on
                    ? 'g-card-2 border-[var(--g-cyan-ring)] g-cyan font-semibold'
                    : 'border-[var(--g-rule)] g-ink-2'
                }`}
              >
                <span className="prts-inv text-[8.5px]">DOCK</span>
                <span className="truncate max-w-[130px]">{surf.title || sid}</span>
              </button>
            );
          })}
        </div>
      )}

      {/* Pending Inline Review Comments Batch Bar (WB-ART-03) */}
      {reviewComments.length > 0 && (
        <div className="border-b g-rule shrink-0" style={{ background: 'var(--g-cyan-soft)' }}>
          <div className="px-3 py-1.5 flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => setShowAllCommentsDrawer((v) => !v)}
              className="text-[11px] font-mono g-cyan truncate flex items-center gap-1 text-left"
            >
              {showAllCommentsDrawer ? <IconChevDown /> : <IconChevRight />}
              <span>{reviewComments.length} 条行内评审批注待发送</span>
            </button>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={clearReviewComments}
                className="g-ghost h-6 px-2 text-[10.5px] g-ink-2"
              >
                清空
              </button>
              <button
                type="button"
                onClick={() => void handleSendAllComments()}
                className="g-cta h-6 px-2.5 text-[10.5px] font-medium"
              >
                发送给 Agent
              </button>
            </div>
          </div>
          {showAllCommentsDrawer && (
            <div className="px-2 pb-2 max-h-48 overflow-y-auto phone-scroll">
              <InlineCommentThread
                comments={reviewComments}
                onEdit={handleEditReviewComment}
                onDelete={removeReviewComment}
              />
            </div>
          )}
        </div>
      )}

      {/* Active Tab Content */}
      <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
        {auxTab === 'files' && (
          <FilesAndSearchTab
            hostId={hostId}
            workspace={workspace}
            sessionId={activeSession?.id}
            pendingFilePath={pendingAuxFilePath}
            pendingSelection={pendingAuxFileSelection}
            onClearPendingFilePath={() => {
              setPendingAuxFilePath(null);
            }}
            serverUrl={conn.serverUrl}
            token={conn.token}
            theme={theme}
            reviewComments={reviewComments}
            onEditComment={handleEditReviewComment}
            onDeleteComment={removeReviewComment}
            onInsertChat={(text) => {
              insertIntoComposer(text);
              showToast('已将文件引用添加到输入框');
            }}
            onAddComment={(target) => setCommentTarget(target)}
          />
        )}

        {auxTab === 'git' && (
          <GitFullTab
            hostId={hostId}
            workspace={workspace}
            hasSession={Boolean(activeSession)}
            reviewComments={reviewComments}
            onEditComment={handleEditReviewComment}
            onDeleteComment={removeReviewComment}
            onAddComment={(target) => setCommentTarget(target)}
            onSendPrompt={activeSession ? (text) => sendPrompt(activeSession.id, text) : undefined}
          />
        )}

        {auxTab === 'terminal' && (
          <TerminalTabPanel
            hostId={hostId}
            cwd={workspace}
            sessionId={activeSession?.id}
            serverUrl={conn.serverUrl}
            token={conn.token}
            theme={theme}
            sessionTerminalLog={activeSession?.terminalLog || []}
            onSendToAgent={(text) => {
              insertIntoComposer(text);
              showToast('已发送终端输出到对话输入框');
            }}
          />
        )}

        {auxTab === 'artifacts' && (
          <ArtifactsFullTab
            sessionId={activeSession?.id || ''}
            hostId={hostId}
            serverUrl={conn.serverUrl}
            token={conn.token}
            theme={theme}
            artifactWidth={settings.artifactWidth}
            pendingArtifactName={pendingArtifactName}
            onConsumePendingArtifact={() => setPendingArtifactName(null)}
            reviewComments={reviewComments}
            onEditComment={handleEditReviewComment}
            onDeleteComment={removeReviewComment}
            onShareOrDownload={shareOrDownload}
            onProceedPlan={
              activeSession
                ? async (name) => {
                    const bundledPrompt = buildPlanProceedPrompt(name, reviewComments);
                    await sendPrompt(activeSession.id, bundledPrompt, undefined, undefined, {
                      exitPlanMode: true,
                    });
                    if (reviewComments.length > 0) clearReviewComments();
                    showToast('已触发 Proceed 执行计划并退出 Plan 模式');
                    if (mode === 'sheet') setOverlay(null);
                  }
                : undefined
            }
            onAddComment={(target) => setCommentTarget(target)}
          />
        )}

        {auxTab === 'preview' && (
          <WebPreviewTab
            hostId={hostId}
            sessionId={activeSession?.id}
            serverUrl={conn.serverUrl}
            token={conn.token}
            theme={theme}
            initialUrl={previewUrl}
            onUrlChange={setPreviewUrl}
            dockedSurfaces={dockedA2uiSurfaces}
            activeDockedSurfaceId={activeDockedSurfaceId}
            onSelectDockedSurface={handleSelectDockedSurface}
            recentBrowserScreenshots={
              activeSession?.messages
                .flatMap((m) => m.tools || [])
                .flatMap((t) => t.mediaPaths || [])
                .slice(-6) || []
            }
            onA2uiAction={(actionPrompt) => {
              if (activeSession) {
                void sendPrompt(activeSession.id, actionPrompt);
              } else {
                insertIntoComposer(actionPrompt);
              }
            }}
          />
        )}

        {auxTab === 'mcp-app' && (
          <McpAppAuxTab
            hostId={hostId}
            workspace={workspace}
            sessionId={activeSession?.id}
            theme={theme}
            activeEntrypoint={pendingMcpApp}
            entrypoints={mcpEntrypoints}
            onSelectEntrypoint={(ep) => {
              setPendingMcpApp(ep);
              openAuxPane('mcp-app', { mcpApp: ep, label: ep.title });
            }}
          />
        )}
      </div>

      {/* Inline Review Comment Composer Modal */}
      {commentTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ background: 'var(--g-drawer-scrim)' }}
          onClick={() => setCommentTarget(null)}
        >
          <form
            onSubmit={handleSaveComment}
            onClick={(e) => e.stopPropagation()}
            className="g-sheet border g-rule-2 rounded-[14px] p-4 w-full max-w-sm space-y-2.5"
          >
            <div className="flex items-center justify-between">
              <span className="text-[12.5px] font-semibold g-ink-1 font-mono truncate">
                批注 {commentTarget.path}
                {commentTarget.line ? `:${commentTarget.line}` : ''}
                {commentTarget.endLine && commentTarget.endLine > (commentTarget.line || 0)
                  ? `-${commentTarget.endLine}`
                  : ''}
                {commentTarget.side === 'left' ? ' (旧行)' : ''}
              </span>
              <button
                type="button"
                onClick={() => setCommentTarget(null)}
                className="g-ghost w-7 h-7 flex items-center justify-center"
              >
                <IconClose className="w-3.5 h-3.5" />
              </button>
            </div>
            {commentTarget.snippet && (
              <pre className="p-2 r-xs g-code border g-rule text-[10.5px] font-mono g-ink-3 truncate">
                {commentTarget.snippet}
              </pre>
            )}
            <textarea
              rows={3}
              value={commentInput}
              onChange={(e) => setCommentInput(e.target.value)}
              placeholder="输入评审建议或修改要求..."
              autoFocus
              className="w-full p-2.5 rounded-lg bg-[var(--g-glass-card)] border g-rule-2 text-[12.5px] g-ink-1 outline-none resize-none"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setCommentTarget(null)}
                className="g-ghost h-8 px-3 text-[12px]"
              >
                取消
              </button>
              <button type="submit" className="g-cta h-8 px-4 text-[12px] font-medium">
                添加批注
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};

export const AuxPaneSheet: React.FC<{ forcedCloseAriaLabel?: string; forcedTab?: AuxPaneTab }> = ({
  forcedCloseAriaLabel,
  forcedTab,
}) => {
  const { setOverlay } = useAppStore();
  const ariaLabel =
    forcedTab === 'git'
      ? 'Git 变更面板'
      : forcedTab === 'artifacts'
        ? '制品面板'
        : forcedTab === 'terminal'
          ? '终端面板'
          : forcedTab === 'preview'
            ? '预览面板'
            : '工作区辅助面板';
  return (
    <ResponsiveSheet
      open
      onClose={() => setOverlay(null)}
      detent="tall"
      desktopVariant="modal"
      maxWidthClass="lg:max-w-[920px]"
      stripe="cyan"
      ariaLabel={ariaLabel}
      panelClassName="h-[88dvh]"
    >
      <AuxPaneContent mode="sheet" forcedCloseAriaLabel={forcedCloseAriaLabel} forcedTab={forcedTab} />
    </ResponsiveSheet>
  );
};

/* =========================================================================
   Tab 1: Files, Expandable Tree, Quick Finder, Regex/Glob Code Search & File CRUD/Editor
   ========================================================================= */

const FilesAndSearchTab: React.FC<{
  hostId: string;
  workspace: string;
  sessionId?: string;
  pendingFilePath?: string | null;
  pendingSelection?: AuxFileSelection | null;
  onClearPendingFilePath?: () => void;
  serverUrl: string;
  token: string;
  theme: ThemeMode;
  reviewComments: ReviewComment[];
  onEditComment: (c: ReviewComment, text: string) => void;
  onDeleteComment: (id: string) => void;
  onInsertChat: (text: string) => void;
  onAddComment: (target: {
    targetType: 'file';
    path: string;
    line?: number;
    endLine?: number;
    snippet?: string;
  }) => void;
}> = ({
  hostId,
  workspace,
  sessionId,
  pendingFilePath,
  pendingSelection,
  onClearPendingFilePath,
  serverUrl,
  token,
  theme,
  reviewComments,
  onEditComment,
  onDeleteComment,
  onInsertChat,
  onAddComment,
}) => {
  const { showToast, registerOpenAuxTab } = useAppStore();
  const [relPath, setRelPath] = useState('');
  const [entries, setEntries] = useState<FileTreeEntry[]>([]);
  const [expandedDirs, setExpandedDirs] = useState<Record<string, FileTreeEntry[]>>({});
  const [filter, setFilter] = useState('');
  const [quickResults, setQuickResults] = useState<MentionItem[]>([]);
  const [subView, setSubView] = useState<'tree' | 'quick' | 'search'>('tree');

  // Code search options (WB-FILE-02)
  const [searchQuery, setSearchQuery] = useState('');
  const [searchRegex, setSearchRegex] = useState(false);
  const [searchCase, setSearchCase] = useState(false);
  const [searchWholeWord, setSearchWholeWord] = useState(false);
  const [searchGlob, setSearchGlob] = useState('');
  const [matches, setMatches] = useState<CodeSearchMatch[]>([]);
  const [searching, setSearching] = useState(false);

  const [loadingTree, setLoadingTree] = useState(false);
  const [openedFile, setOpenedFile] = useState<FileContentResult | null>(null);
  const [highlightRange, setHighlightRange] = useState<{ start?: number; end?: number } | null>(null);
  const [visibleLineLimit, setVisibleLineLimit] = useState(600);
  const [loadingMoreBytes, setLoadingMoreBytes] = useState(false);

  // Viewer chrome controls (WB-FILE-03 & WB-FILE-04)
  const [wordWrap, setWordWrap] = useState(false);
  const [rtl, setRtl] = useState(false);
  const [renderRich, setRenderRich] = useState(true);
  const [inFileSearchOpen, setInFileSearchOpen] = useState(false);
  const [inFileQuery, setInFileQuery] = useState('');
  const [inFileMatchIdx, setInFileMatchIdx] = useState(0);
  const [csvFilter, setCsvFilter] = useState('');
  const [mediaTicket, setMediaTicket] = useState<string | null>(null);

  // File editor & CRUD state (WB-FILE-04)
  const [editMode, setEditMode] = useState(false);
  const [editDraft, setEditDraft] = useState('');
  const [savingFile, setSavingFile] = useState(false);
  const [crudDialog, setCrudDialog] = useState<{
    kind: 'new-file' | 'new-dir' | 'rename' | 'delete';
    targetPath: string;
    inputValue: string;
  } | null>(null);

  const codeContainerRef = useRef<HTMLDivElement | null>(null);
  const uploadInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (token) {
      void api.ensureShortLivedTicket('media').then(setMediaTicket);
    }
  }, [token, serverUrl]);

  const loadTree = useCallback(
    async (dirPath: string) => {
      setLoadingTree(true);
      try {
        const res = await api.getWorkspaceTree(hostId, workspace, dirPath);
        setRelPath(res.path || '');
        setEntries(res.entries || []);
      } catch (err) {
        setEntries([]);
        showToast(err instanceof Error ? err.message : '加载目录失败', 'error');
      } finally {
        setLoadingTree(false);
      }
    },
    [hostId, workspace, showToast],
  );

  useEffect(() => {
    void loadTree('');
    setExpandedDirs({});
    setOpenedFile(null);
    setEditMode(false);
  }, [hostId, workspace, loadTree]);

  // Workspace-wide fuzzy file finder when typing in Quick Finder or filter (WB-FILE-02)
  useEffect(() => {
    const q = filter.trim();
    if (subView !== 'quick' && q.length < 2) {
      setQuickResults([]);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      api
        .listWorkspaceFiles(hostId, workspace, q, 500, sessionId)
        .then((items) => {
          if (!cancelled) setQuickResults(items.slice(0, 120));
        })
        .catch(() => {
          if (!cancelled) setQuickResults([]);
        });
    }, 140);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [filter, subView, hostId, workspace, sessionId]);

  const toggleExpandDir = async (dirPath: string) => {
    if (dirPath in expandedDirs) {
      setExpandedDirs((prev) => {
        const copy = { ...prev };
        delete copy[dirPath];
        return copy;
      });
      return;
    }
    try {
      const res = await api.getWorkspaceTree(hostId, workspace, dirPath);
      setExpandedDirs((prev) => ({ ...prev, [dirPath]: res.entries || [] }));
    } catch (err) {
      showToast(err instanceof Error ? err.message : '展开子目录失败', 'error');
    }
  };

  const normalizeWorkspaceRelPath = useCallback(
    (rawPath: string): AuxFileSelection => {
      const parsed = parseFilePathAndLineRange(rawPath);
      let clean = parsed.path;
      const cleanWs = workspace.replace(/\/+$/, '');
      if (cleanWs && cleanWs !== '~' && clean.startsWith(`${cleanWs}/`)) {
        clean = clean.slice(cleanWs.length + 1);
      } else if (cleanWs && clean === cleanWs) {
        clean = '';
      }
      return {
        path: clean,
        startLine: parsed.startLine,
        endLine: parsed.endLine,
      };
    },
    [workspace],
  );

  const handleOpenFile = useCallback(
    async (filePathInput: string, explicitRange?: { start?: number; end?: number }) => {
      const parsed = normalizeWorkspaceRelPath(filePathInput);
      const targetPath = parsed.path;
      if (!targetPath) return;

      const rangeStart = explicitRange?.start ?? parsed.startLine;
      const rangeEnd = explicitRange?.end ?? parsed.endLine ?? rangeStart;

      try {
        const res = await api.readWorkspaceFile(hostId, workspace, targetPath);
        setOpenedFile(res);
        setEditMode(false);
        setEditDraft(res.content || '');
        setHighlightRange(rangeStart ? { start: rangeStart, end: rangeEnd } : null);
        setVisibleLineLimit(rangeStart && rangeStart > 500 ? rangeStart + 250 : 600);
        // Persist the open file tab without mutating pendingAuxFilePath (prevents the reopen/re-fetch loop).
        registerOpenAuxTab('files', {
          filePath: targetPath,
          startLine: rangeStart,
          endLine: rangeEnd,
          label: targetPath.split('/').filter(Boolean).pop() || targetPath,
        });
      } catch (err) {
        showToast(err instanceof Error ? err.message : '打开文件失败', 'error');
      }
    },
    [hostId, workspace, normalizeWorkspaceRelPath, registerOpenAuxTab, showToast],
  );

  // Open pending file & jump to #Lstart-Lend range (WB-FILE-03)
  useEffect(() => {
    if (!pendingFilePath) return;
    const sel = pendingSelection && pendingSelection.path ? pendingSelection : parseFilePathAndLineRange(pendingFilePath);
    onClearPendingFilePath?.();
    void handleOpenFile(sel.path, { start: sel.startLine, end: sel.endLine });
  }, [pendingFilePath, pendingSelection, handleOpenFile, onClearPendingFilePath]);

  // Auto-scroll to highlighted line when openedFile + highlightRange resolves
  useEffect(() => {
    if (!openedFile || !highlightRange?.start) return;
    const timer = window.setTimeout(() => {
      const el = codeContainerRef.current?.querySelector(
        `[data-code-line="${highlightRange.start}"]`,
      ) as HTMLElement | null;
      el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }, 60);
    return () => window.clearTimeout(timer);
  }, [openedFile?.path, highlightRange?.start]);

  const handleLoadMoreFileChunk = async () => {
    if (!openedFile) return;
    const nextOffset =
      openedFile.nextOffset ?? new TextEncoder().encode(openedFile.content || '').byteLength;
    setLoadingMoreBytes(true);
    try {
      const chunk = await api.readWorkspaceFile(hostId, workspace, openedFile.path, {
        offset: nextOffset,
        length: 262_144,
      });
      const combined = `${openedFile.content || ''}${chunk.content || ''}`;
      setOpenedFile({
        ...openedFile,
        content: combined,
        truncated: chunk.truncated,
        nextOffset: chunk.nextOffset,
      });
      setVisibleLineLimit((prev) => prev + 1000);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '读取更多文件内容失败', 'error');
    } finally {
      setLoadingMoreBytes(false);
    }
  };

  const handleCodeSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!searchQuery.trim()) return;
    setSearching(true);
    try {
      const res = await api.searchWorkspaceCode(hostId, workspace, searchQuery.trim(), 200, {
        regex: searchRegex,
        caseSensitive: searchCase,
        wholeWord: searchWholeWord,
        glob: searchGlob.trim() || undefined,
      });
      setMatches(res.matches || []);
    } catch (err) {
      setMatches([]);
      showToast(err instanceof Error ? err.message : '代码搜索失败', 'error');
    } finally {
      setSearching(false);
    }
  };

  const handleSaveEditedFile = async () => {
    if (!openedFile) return;
    setSavingFile(true);
    try {
      await api.writeWorkspaceFile(hostId, workspace, openedFile.path, editDraft, 'utf8');
      setOpenedFile({ ...openedFile, content: editDraft, truncated: false });
      setEditMode(false);
      showToast(`已保存 ${openedFile.path}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '保存文件失败', 'error');
    } finally {
      setSavingFile(false);
    }
  };

  const handleCrudSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!crudDialog) return;
    const val = crudDialog.inputValue.trim();
    try {
      if (crudDialog.kind === 'new-file') {
        if (!val) return;
        const target = relPath ? `${relPath}/${val}` : val;
        await api.writeWorkspaceFile(hostId, workspace, target, '', 'utf8');
        setCrudDialog(null);
        await loadTree(relPath);
        await handleOpenFile(target);
        setEditMode(true);
        showToast(`已新建文件 ${target}`);
      } else if (crudDialog.kind === 'new-dir') {
        if (!val) return;
        const target = relPath ? `${relPath}/${val}` : val;
        await api.createWorkspaceDir(hostId, workspace, target);
        setCrudDialog(null);
        await loadTree(relPath);
        showToast(`已新建目录 ${target}`);
      } else if (crudDialog.kind === 'rename') {
        if (!val || val === crudDialog.targetPath) return;
        await api.renameWorkspacePath(hostId, workspace, crudDialog.targetPath, val);
        setCrudDialog(null);
        if (openedFile?.path === crudDialog.targetPath) {
          await handleOpenFile(val);
        }
        await loadTree(relPath);
        showToast(`已重命名为 ${val}`);
      } else if (crudDialog.kind === 'delete') {
        await api.deleteWorkspacePath(hostId, workspace, crudDialog.targetPath);
        if (openedFile?.path === crudDialog.targetPath) {
          setOpenedFile(null);
        }
        setCrudDialog(null);
        await loadTree(relPath);
        showToast(`已删除 ${crudDialog.targetPath}`);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '文件操作失败', 'error');
    }
  };

  const handleUploadWorkspaceFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    for (const file of Array.from(files)) {
      try {
        const buf = await file.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let bin = '';
        for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
        const base64 = btoa(bin);
        const dest = relPath ? `${relPath}/${file.name}` : file.name;
        await api.writeWorkspaceFile(hostId, workspace, dest, base64, 'base64');
        showToast(`已上传 ${dest}`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : `上传 ${file.name} 失败`, 'error');
      }
    }
    await loadTree(relPath);
  };

  const handleDownloadFile = async (targetPath: string) => {
    const ticket = await api.ensureShortLivedTicket('media');
    const dlUrl = api.getWorkspaceDownloadUrl(hostId, workspace, targetPath, ticket || undefined);
    void openExternalUrl(dlUrl);
  };

  const fileCommentsByLine = useMemo(() => {
    const map = new Map<number, ReviewComment[]>();
    if (!openedFile) return map;
    for (const c of reviewComments) {
      if (c.targetType === 'file' && c.path === openedFile.path) {
        const key = c.line || 1;
        const arr = map.get(key) || [];
        arr.push(c);
        map.set(key, arr);
      }
    }
    return map;
  }, [reviewComments, openedFile]);

  const inFileHits = useMemo(
    () => (openedFile?.content && inFileQuery ? findTextLineMatches(openedFile.content, inFileQuery) : []),
    [openedFile?.content, inFileQuery],
  );

  const highlightedLines = useMemo(() => {
    if (!openedFile?.content || openedFile.binary) return [];
    const ext = openedFile.name.split('.').pop()?.toLowerCase() || '';
    return highlightCodeLines(openedFile.content, ext);
  }, [openedFile?.content, openedFile?.name, openedFile?.binary]);

  const jumpInFileHit = (nextIdx: number) => {
    if (inFileHits.length === 0) return;
    const wrapped = ((nextIdx % inFileHits.length) + inFileHits.length) % inFileHits.length;
    setInFileMatchIdx(wrapped);
    const hit = inFileHits[wrapped];
    if (hit.line > visibleLineLimit) setVisibleLineLimit(hit.line + 200);
    setHighlightRange({ start: hit.line, end: hit.line });
  };

  /* ---------- Opened File Viewer / Editor ---------- */
  if (openedFile) {
    const ext = openedFile.name.split('.').pop()?.toLowerCase() || '';
    const isImage = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif', 'svg', 'bmp'].includes(ext);
    const isAudio = ['mp3', 'wav', 'ogg', 'm4a', 'aac', 'flac'].includes(ext);
    const isVideo = ['mp4', 'webm', 'mov', 'm4v'].includes(ext);
    const isPdf = ext === 'pdf';
    const isOffice = OFFICE_EXTENSIONS.includes(ext);
    const isCsv = ext === 'csv';
    const isJson = ext === 'json';
    const isMd = ext === 'md' || ext === 'markdown';
    const isTxt = ext === 'txt';
    const isHtml = ext === 'html' || ext === 'htm';
    const rawLines = (openedFile.content || '').replace(/\r\n/g, '\n').split('\n');
    const csvRows = isCsv && openedFile.content ? parseCsvRows(openedFile.content) : [];
    const fullPathForMedia =
      openedFile.path.startsWith('/') || workspace === '~'
        ? openedFile.path
        : `${workspace.replace(/\/+$/, '')}/${openedFile.path}`;

    const authMediaSrc = openedFile.mediaUrl
      ? buildAuthenticatedMediaSrc(api.getServerUrl(), api.getToken(), openedFile.mediaUrl, mediaTicket)
      : api.getMediaUrl(hostId, fullPathForMedia, mediaTicket || undefined);
    const officeRenderUrl =
      isOffice && sessionId
        ? api.getOfficeRenderUrl(sessionId, openedFile.path, mediaTicket || undefined)
        : null;

    const hasRichPreview = isMd || isHtml || isCsv || isJson;

    return (
      <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
        {/* File Header & Action Toolbar */}
        <div className="px-2.5 py-1.5 border-b g-rule flex items-center gap-1.5 flex-wrap shrink-0">
          <button
            type="button"
            onClick={() => {
              setOpenedFile(null);
              setEditMode(false);
            }}
            aria-label="返回文件列表"
            className="g-ghost w-7 h-7 flex items-center justify-center shrink-0"
          >
            <IconBack />
          </button>
          <span className="text-[11.5px] font-mono g-ink-1 truncate flex-1 min-w-[120px]" title={openedFile.path}>
            {openedFile.path}
            {highlightRange?.start
              ? `#L${highlightRange.start}${
                  highlightRange.end && highlightRange.end > highlightRange.start ? `-L${highlightRange.end}` : ''
                }`
              : ''}
          </span>

          {hasRichPreview && !editMode && (
            <button
              type="button"
              onClick={() => setRenderRich((v) => !v)}
              className="g-card h-6 px-2 r-xs text-[10px] font-mono g-ink-2"
            >
              {renderRich ? '源码' : '渲染'}
            </button>
          )}

          {!openedFile.binary && (
            <>
              <button
                type="button"
                onClick={() => setWordWrap((v) => !v)}
                className={`g-card h-6 px-2 r-xs text-[10px] font-mono ${wordWrap ? 'g-cyan' : 'g-ink-3'}`}
              >
                Wrap
              </button>
              {(isMd || isTxt) && (
                <button
                  type="button"
                  onClick={() => setRtl((v) => !v)}
                  title="Switch to RTL text direction"
                  className={`g-card h-6 px-2 r-xs text-[10px] font-mono ${rtl ? 'g-cyan' : 'g-ink-3'}`}
                >
                  RTL
                </button>
              )}
              <button
                type="button"
                onClick={() => setInFileSearchOpen((v) => !v)}
                aria-label="在文件内搜索"
                className={`g-card h-6 px-2 r-xs text-[10px] font-mono flex items-center gap-1 ${
                  inFileSearchOpen ? 'g-cyan' : 'g-ink-3'
                }`}
              >
                <IconSearch className="w-3 h-3" />
                <span>/</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  void copyToClipboard(openedFile.content || '').then((ok) =>
                    showToast(ok ? '已复制完整文件内容' : '复制失败'),
                  );
                }}
                title="复制文件内容"
                className="g-card h-6 px-1.5 r-xs text-[10px] font-mono g-ink-2 flex items-center gap-1"
              >
                <IconCopy className="w-3 h-3" />
              </button>
              {!editMode ? (
                <button
                  type="button"
                  onClick={() => {
                    setEditDraft(openedFile.content || '');
                    setEditMode(true);
                  }}
                  className="g-card h-6 px-2 r-xs text-[10px] font-mono g-ink-1 flex items-center gap-1"
                >
                  <IconEdit className="w-3 h-3" />
                  <span>编辑</span>
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    disabled={savingFile}
                    onClick={() => void handleSaveEditedFile()}
                    className="g-cta h-6 px-2.5 text-[10px] font-semibold"
                  >
                    {savingFile ? '保存中' : '保存'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setEditMode(false)}
                    className="g-ghost h-6 px-2 text-[10px]"
                  >
                    取消
                  </button>
                </>
              )}
            </>
          )}

          <button
            type="button"
            onClick={() => void handleDownloadFile(openedFile.path)}
            title="下载文件"
            className="g-card h-6 px-1.5 r-xs text-[10px] font-mono g-ink-2"
          >
            <IconDownload className="w-3 h-3" />
          </button>

          <button
            type="button"
            onClick={() =>
              setCrudDialog({
                kind: 'rename',
                targetPath: openedFile.path,
                inputValue: openedFile.path,
              })
            }
            className="g-card h-6 px-1.5 r-xs text-[10px] font-mono g-ink-3"
          >
            重命名
          </button>

          <button
            type="button"
            onClick={() =>
              onInsertChat(
                `@${openedFile.path}${
                  highlightRange?.start
                    ? `#L${highlightRange.start}${
                        highlightRange.end && highlightRange.end > highlightRange.start
                          ? `-L${highlightRange.end}`
                          : ''
                      }`
                    : ''
                } `,
              )
            }
            className="g-card h-6 px-2 r-xs text-[10px] font-mono g-cyan shrink-0"
          >
            + 对话
          </button>
        </div>

        {/* In-File Search Bar (WB-FILE-03) */}
        {inFileSearchOpen && !openedFile.binary && (
          <div className="px-3 py-1.5 border-b g-rule g-card-2 flex items-center gap-1.5 shrink-0">
            <input
              type="search"
              value={inFileQuery}
              onChange={(e) => {
                setInFileQuery(e.target.value);
                setInFileMatchIdx(0);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  jumpInFileHit(e.shiftKey ? inFileMatchIdx - 1 : inFileMatchIdx + 1);
                }
              }}
              placeholder="在当前文件内查找..."
              autoFocus
              className="flex-1 h-7 px-2 rounded bg-[var(--g-glass-card)] border g-rule text-[11.5px] font-mono g-ink-1 outline-none"
            />
            <span className="text-[10.5px] font-mono g-ink-3 tabular-nums shrink-0">
              {inFileHits.length > 0 ? `${inFileMatchIdx + 1}/${inFileHits.length}` : '0/0'}
            </span>
            <button
              type="button"
              onClick={() => jumpInFileHit(inFileMatchIdx - 1)}
              className="g-card h-6 px-1.5 r-xs text-[10.5px] font-mono"
            >
              ↑
            </button>
            <button
              type="button"
              onClick={() => jumpInFileHit(inFileMatchIdx + 1)}
              className="g-card h-6 px-1.5 r-xs text-[10.5px] font-mono"
            >
              ↓
            </button>
          </div>
        )}

        <div ref={codeContainerRef} dir={rtl ? 'rtl' : undefined} className="flex-1 overflow-auto phone-scroll p-3">
          {editMode ? (
            <textarea
              value={editDraft}
              onChange={(e) => setEditDraft(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
                  e.preventDefault();
                  void handleSaveEditedFile();
                }
              }}
              spellCheck={false}
              className="w-full h-full min-h-[360px] p-3 r-sm g-code border g-rule-2 text-[12px] font-mono g-ink-1 outline-none resize-none leading-[1.55]"
            />
          ) : isImage && authMediaSrc ? (
            <img
              src={
                ext === 'svg' && openedFile.content
                  ? `data:image/svg+xml;utf8,${encodeURIComponent(openedFile.content)}`
                  : authMediaSrc
              }
              alt={openedFile.name}
              className="max-w-full max-h-[65dvh] mx-auto object-contain r-sm border g-rule-2"
            />
          ) : isAudio && authMediaSrc ? (
            <div className="py-8 flex flex-col items-center gap-3">
              <div className="text-xs font-mono g-ink-2">{openedFile.name}</div>
              <audio controls preload="metadata" src={authMediaSrc} className="w-full max-w-md" />
            </div>
          ) : isVideo && authMediaSrc ? (
            <video
              controls
              playsInline
              preload="metadata"
              src={authMediaSrc}
              className="w-full max-h-[65dvh] r-sm border g-rule bg-black"
            />
          ) : isOffice ? (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11px] font-mono g-ink-3">
                  {officeRenderUrl ? 'OfficeKit 渲染预览' : '当前会话不可用 OfficeKit 预览，请下载原文件查看'}
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void handleDownloadFile(openedFile.path)}
                    className="g-card h-7 px-2.5 r-xs text-[11px] font-mono g-cyan"
                  >
                    下载原文件
                  </button>
                  {officeRenderUrl && (
                    <button
                      type="button"
                      onClick={() => void openExternalUrl(officeRenderUrl)}
                      className="g-card h-7 px-2.5 r-xs text-[11px] font-mono g-ink-2"
                    >
                      新窗口打开
                    </button>
                  )}
                </div>
              </div>
              {officeRenderUrl ? (
                <iframe
                  title={openedFile.name}
                  src={officeRenderUrl}
                  className="w-full h-[62dvh] border g-rule rounded bg-white"
                />
              ) : (
                <div className="py-10 text-center text-xs g-ink-3">
                  请选择一个会话后通过 OfficeKit 渲染该 Office 文档，或直接下载查看
                </div>
              )}
            </div>
          ) : isPdf && authMediaSrc ? (
            <div className="space-y-2">
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={() => void openExternalUrl(authMediaSrc)}
                  className="g-card h-7 px-2.5 r-xs text-[11px] font-mono g-cyan"
                >
                  在外部打开 PDF
                </button>
              </div>
              <iframe title={openedFile.name} src={authMediaSrc} className="w-full h-[62dvh] border g-rule rounded bg-white" />
            </div>
          ) : isCsv && renderRich && csvRows.length > 0 ? (
            <div className="space-y-2">
              <input
                type="search"
                value={csvFilter}
                onChange={(e) => setCsvFilter(e.target.value)}
                placeholder="筛选 CSV 行..."
                className="w-full h-8 px-2.5 rounded-lg bg-[var(--g-glass-card)] border g-rule-2 text-[12px] g-ink-1 outline-none"
              />
              <div className="overflow-x-auto border g-rule r-sm">
                <table className="w-full text-[11px] font-mono border-collapse">
                  <tbody>
                    {csvRows
                      .filter((r) => !csvFilter || r.join(' ').toLowerCase().includes(csvFilter.toLowerCase()))
                      .map((row, rIdx) => (
                        <tr key={rIdx} className={rIdx === 0 ? 'g-card-2 font-semibold' : 'border-t g-rule'}>
                          {row.map((cell, cIdx) => (
                            <td key={cIdx} className="px-2 py-1 border-r g-rule whitespace-nowrap">
                              {cell}
                            </td>
                          ))}
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
            </div>
          ) : isJson && renderRich && openedFile.content ? (
            <StructuredJsonViewer content={openedFile.content} />
          ) : isHtml && renderRich && openedFile.content ? (
            <GenUiFrame
              html={openedFile.content}
              title={openedFile.name}
              theme={theme}
              mode="standalone"
              hostId={hostId}
              workspace={workspace}
            />
          ) : isMd && renderRich && openedFile.content ? (
            <MarkdownBlock
              text={openedFile.content}
              hostId={hostId}
              serverUrl={serverUrl}
              token={token}
            />
          ) : openedFile.binary ? (
            <div className="py-10 text-center space-y-3">
              <div className="text-xs font-mono g-ink-3">
                二进制文件 ({(openedFile.size / 1024).toFixed(1)} KB · {openedFile.mimeType})
              </div>
              <button
                type="button"
                onClick={() => void handleDownloadFile(openedFile.path)}
                className="g-cta h-8 px-3 text-[11.5px]"
              >
                下载此文件
              </button>
            </div>
          ) : (
            <div className="space-y-2">
              <div className="agy-hljs g-code border g-rule r-sm overflow-x-auto">
                {rawLines.slice(0, visibleLineLimit).map((line, idx) => {
                  const lineNo = idx + 1;
                  const inRange =
                    highlightRange?.start !== undefined &&
                    lineNo >= highlightRange.start &&
                    lineNo <= (highlightRange.end ?? highlightRange.start);
                  const isSearchHit = inFileHits.some((h) => h.line === lineNo);
                  const lineComments = fileCommentsByLine.get(lineNo) || [];

                  return (
                    <React.Fragment key={lineNo}>
                      <div
                        data-code-line={lineNo}
                        className="flex items-start px-2 py-0.5 hover:bg-[var(--g-hover)] group text-[11px] font-mono leading-[1.52]"
                        style={
                          inRange
                            ? { background: 'var(--g-cyan-soft)', borderLeft: '2px solid var(--g-cyan)' }
                            : isSearchHit
                              ? { background: 'var(--g-ochre-soft)' }
                              : undefined
                        }
                      >
                        <button
                          type="button"
                          title="点击行号添加行内评审意见"
                          onClick={() =>
                            onAddComment({
                              targetType: 'file',
                              path: openedFile.path,
                              line: lineNo,
                              snippet: line,
                            })
                          }
                          className="w-10 text-right pr-2.5 g-ink-4 hover:g-cyan select-none shrink-0 flex items-center justify-end gap-0.5"
                        >
                          {lineComments.length > 0 && (
                            <span className="w-1.5 h-1.5 rounded-full bg-[var(--g-cyan)] shrink-0" />
                          )}
                          <span>{lineNo}</span>
                        </button>
                        <span
                          className={`${
                            wordWrap ? 'whitespace-pre-wrap break-all' : 'whitespace-pre'
                          } g-ink-1 select-text flex-1`}
                          dangerouslySetInnerHTML={{
                            __html: highlightedLines[idx] || (line ? escapeHtml(line) : '&nbsp;'),
                          }}
                        />
                      </div>
                      {lineComments.length > 0 && (
                        <InlineCommentThread
                          comments={lineComments}
                          onEdit={onEditComment}
                          onDelete={onDeleteComment}
                        />
                      )}
                    </React.Fragment>
                  );
                })}
              </div>

              {/* Virtualization / Chunk Load Controls (>500 lines or >256KB truncated) */}
              {(rawLines.length > visibleLineLimit || openedFile.truncated) && (
                <div className="flex flex-wrap items-center justify-between gap-2 px-2 py-1.5 g-card r-xs text-[11px] font-mono g-ink-2">
                  <span>
                    已显示 {Math.min(visibleLineLimit, rawLines.length)} / {openedFile.totalLines || rawLines.length} 行
                    {openedFile.truncated ? ` (文件共 ${(openedFile.size / 1024).toFixed(1)} KB，分段加载中)` : ''}
                  </span>
                  <div className="flex items-center gap-1.5">
                    {rawLines.length > visibleLineLimit && (
                      <>
                        <button
                          type="button"
                          onClick={() => setVisibleLineLimit((v) => v + 800)}
                          className="g-card-2 h-6 px-2 r-xs g-cyan"
                        >
                          +800 行
                        </button>
                        <button
                          type="button"
                          onClick={() => setVisibleLineLimit(rawLines.length)}
                          className="g-ghost h-6 px-2 g-ink-2"
                        >
                          显示全部已载入行
                        </button>
                      </>
                    )}
                    {openedFile.truncated && (
                      <button
                        type="button"
                        disabled={loadingMoreBytes}
                        onClick={() => void handleLoadMoreFileChunk()}
                        className="g-cta h-6 px-2.5 text-[10.5px]"
                      >
                        {loadingMoreBytes ? '加载中...' : '继续读取下一段 (256 KB)'}
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* File CRUD Modal */}
        {crudDialog && (
          <FileCrudModal
            dialog={crudDialog}
            onChange={(val) => setCrudDialog((d) => (d ? { ...d, inputValue: val } : null))}
            onCancel={() => setCrudDialog(null)}
            onSubmit={handleCrudSubmit}
          />
        )}
      </div>
    );
  }

  /* ---------- Recursive Expandable Tree Renderer (WB-FILE-01) ---------- */
  const renderTreeNodes = (nodes: FileTreeEntry[], depth = 0): React.ReactNode => {
    const q = filter.trim().toLowerCase();
    const filteredNodes =
      depth === 0 && q && subView === 'tree'
        ? nodes.filter((e) => e.name.toLowerCase().includes(q))
        : nodes;

    return filteredNodes.map((entry) => {
      const isExpanded = entry.kind === 'dir' && entry.path in expandedDirs;
      const children = isExpanded ? expandedDirs[entry.path] : entry.children;
      const commentCount = reviewComments.filter(
        (c) => c.targetType === 'file' && c.path === entry.path,
      ).length;

      return (
        <React.Fragment key={entry.path}>
          <div
            style={{ paddingLeft: `${10 + depth * 14}px` }}
            className="pr-2.5 py-1.5 flex items-center gap-1.5 hover:bg-[var(--g-hover)] group"
          >
            {entry.kind === 'dir' ? (
              <button
                type="button"
                aria-label={`${isExpanded ? '折叠' : '展开'}目录 ${entry.name}`}
                onClick={() => void toggleExpandDir(entry.path)}
                className="w-5 h-5 flex items-center justify-center g-ink-3 hover:g-cyan shrink-0"
              >
                {isExpanded ? <IconChevDown /> : <IconChevRight />}
              </button>
            ) : (
              <span className="w-5 shrink-0" />
            )}

            <button
              type="button"
              onClick={() => {
                if (entry.kind === 'dir') void toggleExpandDir(entry.path);
                else void handleOpenFile(entry.path);
              }}
              onDoubleClick={() => {
                if (entry.kind === 'dir') void loadTree(entry.path);
              }}
              className="flex items-center gap-2 min-w-0 flex-1 text-left"
            >
              {entry.kind === 'dir' ? (
                <IconFolder className="g-cyan shrink-0" />
              ) : (
                <IconFile className="g-ink-2 shrink-0" />
              )}
              <span className="text-[12px] font-mono g-ink-1 truncate flex-1">{entry.name}</span>
            </button>

            {commentCount > 0 && (
              <span className="px-1 rounded text-[9.5px] font-mono bg-[var(--g-cyan-soft)] g-cyan shrink-0">
                {commentCount} 批注
              </span>
            )}

            {entry.vcsStatus && (
              <span
                className="text-[10px] font-mono font-bold px-1 rounded shrink-0"
                style={{ color: vcsBadgeColor(entry.vcsStatus) }}
              >
                {entry.vcsStatus}
              </span>
            )}

            {entry.kind === 'dir' && (
              <button
                type="button"
                onClick={() => void loadTree(entry.path)}
                title="进入该目录"
                className="opacity-0 group-hover:opacity-100 g-ghost px-1 h-5 text-[9.5px] font-mono g-ink-3 shrink-0"
              >
                进入
              </button>
            )}

            <button
              type="button"
              onClick={() =>
                setCrudDialog({
                  kind: 'rename',
                  targetPath: entry.path,
                  inputValue: entry.path,
                })
              }
              title="重命名"
              className="opacity-0 group-hover:opacity-100 g-ghost w-5 h-5 flex items-center justify-center g-ink-3 shrink-0"
            >
              <IconEdit className="w-3 h-3" />
            </button>

            <button
              type="button"
              onClick={() =>
                setCrudDialog({
                  kind: 'delete',
                  targetPath: entry.path,
                  inputValue: entry.path,
                })
              }
              title="删除"
              className="opacity-0 group-hover:opacity-100 g-ghost w-5 h-5 flex items-center justify-center text-rose-400 shrink-0"
            >
              <IconTrash className="w-3 h-3" />
            </button>

            {typeof entry.size === 'number' && entry.kind === 'file' && (
              <span className="text-[10px] font-mono g-ink-4 shrink-0">
                {entry.size >= 1048576
                  ? `${(entry.size / 1048576).toFixed(1)}M`
                  : `${(entry.size / 1024).toFixed(1)}K`}
              </span>
            )}
          </div>
          {entry.kind === 'dir' && isExpanded && children && children.length > 0 && (
            <div>{renderTreeNodes(children, depth + 1)}</div>
          )}
        </React.Fragment>
      );
    });
  };

  const breadcrumbSegments = relPath ? relPath.split('/').filter(Boolean) : [];

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
      <div className="px-3 py-2 border-b g-rule space-y-2 shrink-0">
        {/* Sub-mode switcher + File CRUD buttons */}
        <div className="flex items-center justify-between gap-1.5 flex-wrap">
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setSubView('tree')}
              className={`h-7 px-2 rounded text-[11px] font-mono ${
                subView === 'tree' ? 'g-card-2 g-cyan font-semibold' : 'g-ink-3'
              }`}
            >
              文件树
            </button>
            <button
              type="button"
              onClick={() => setSubView('quick')}
              className={`h-7 px-2 rounded text-[11px] font-mono ${
                subView === 'quick' ? 'g-card-2 g-cyan font-semibold' : 'g-ink-3'
              }`}
            >
              快速找文件
            </button>
            <button
              type="button"
              onClick={() => setSubView('search')}
              className={`h-7 px-2 rounded text-[11px] font-mono flex items-center gap-1 ${
                subView === 'search' ? 'g-card-2 g-cyan font-semibold' : 'g-ink-3'
              }`}
            >
              <IconSearch className="w-3 h-3" />
              <span>代码搜索</span>
            </button>
          </div>

          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setCrudDialog({ kind: 'new-file', targetPath: relPath, inputValue: '' })}
              title="新建文件"
              className="g-card h-6 px-2 r-xs text-[10px] font-mono g-cyan"
            >
              +文件
            </button>
            <button
              type="button"
              onClick={() => setCrudDialog({ kind: 'new-dir', targetPath: relPath, inputValue: '' })}
              title="新建文件夹"
              className="g-card h-6 px-2 r-xs text-[10px] font-mono g-ink-2"
            >
              +目录
            </button>
            <button
              type="button"
              onClick={() => uploadInputRef.current?.click()}
              title="上传文件到当前目录"
              className="g-card h-6 px-2 r-xs text-[10px] font-mono g-ink-2"
            >
              上传
            </button>
            <input
              ref={uploadInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={(e) => {
                void handleUploadWorkspaceFiles(e.target.files);
                e.target.value = '';
              }}
            />
          </div>
        </div>

        {/* Clickable Path Breadcrumbs (WB-FILE-01) */}
        {subView === 'tree' && (
          <div className="flex items-center gap-1 overflow-x-auto no-scrollbar text-[10.5px] font-mono g-ink-3">
            <button
              type="button"
              onClick={() => void loadTree('')}
              className={`hover:g-cyan shrink-0 ${!relPath ? 'g-cyan font-semibold' : ''}`}
            >
              root
            </button>
            {breadcrumbSegments.map((seg, idx) => {
              const target = breadcrumbSegments.slice(0, idx + 1).join('/');
              const isLast = idx === breadcrumbSegments.length - 1;
              return (
                <React.Fragment key={target}>
                  <span className="g-ink-4">/</span>
                  <button
                    type="button"
                    onClick={() => void loadTree(target)}
                    className={`hover:g-cyan shrink-0 ${isLast ? 'g-cyan font-semibold' : ''}`}
                  >
                    {seg}
                  </button>
                </React.Fragment>
              );
            })}
          </div>
        )}

        {subView === 'search' ? (
          <form onSubmit={(e) => void handleCodeSearch(e)} className="space-y-1.5">
            <div className="flex items-center gap-1.5">
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="grep / rg 搜索工作区代码..."
                className="flex-1 h-8 px-2.5 rounded-lg bg-[var(--g-glass-card)] border g-rule-2 text-[12px] g-ink-1 outline-none"
              />
              <button type="submit" disabled={searching} className="g-cta h-8 px-3 text-[11.5px]">
                {searching ? '搜索中' : '搜索'}
              </button>
            </div>
            <div className="flex items-center gap-1.5 flex-wrap">
              <button
                type="button"
                aria-pressed={searchRegex}
                onClick={() => setSearchRegex((v) => !v)}
                title="正则表达式 (Regex)"
                className={`h-6 px-2 rounded text-[10.5px] font-mono border ${
                  searchRegex ? 'border-[var(--g-cyan-ring)] g-cyan g-card-2' : 'border-[var(--g-rule)] g-ink-3'
                }`}
              >
                .* Regex
              </button>
              <button
                type="button"
                aria-pressed={searchCase}
                onClick={() => setSearchCase((v) => !v)}
                title="区分大小写 (Case Sensitive)"
                className={`h-6 px-2 rounded text-[10.5px] font-mono border ${
                  searchCase ? 'border-[var(--g-cyan-ring)] g-cyan g-card-2' : 'border-[var(--g-rule)] g-ink-3'
                }`}
              >
                Aa Case
              </button>
              <button
                type="button"
                aria-pressed={searchWholeWord}
                onClick={() => setSearchWholeWord((v) => !v)}
                title="全词匹配 (Whole Word)"
                className={`h-6 px-2 rounded text-[10.5px] font-mono border ${
                  searchWholeWord ? 'border-[var(--g-cyan-ring)] g-cyan g-card-2' : 'border-[var(--g-rule)] g-ink-3'
                }`}
              >
                \b Word
              </button>
              <input
                type="text"
                value={searchGlob}
                onChange={(e) => setSearchGlob(e.target.value)}
                placeholder="Glob (如 *.tsx, src/**)"
                className="flex-1 min-w-[120px] h-6 px-2 rounded bg-[var(--g-glass-card)] border g-rule text-[10.5px] font-mono g-ink-1 outline-none"
              />
            </div>
          </form>
        ) : (
          <div className="flex items-center gap-1.5">
            {subView === 'tree' && relPath && (
              <button
                type="button"
                onClick={() => {
                  const parts = relPath.split('/').filter(Boolean);
                  parts.pop();
                  void loadTree(parts.join('/'));
                }}
                className="g-card h-8 px-2.5 r-xs text-[11px] font-mono g-ink-2 shrink-0"
              >
                .. 上级
              </button>
            )}
            <input
              type="search"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder={
                subView === 'quick'
                  ? '输入文件名模糊搜索整个工作区 (含 .gitignore)...'
                  : '筛选目录或输入 >=2 字符全库找文件...'
              }
              className="flex-1 h-8 px-2.5 rounded-lg bg-[var(--g-glass-card)] border g-rule-2 text-[12px] g-ink-1 outline-none"
            />
          </div>
        )}
      </div>

      <div className="flex-1 overflow-y-auto phone-scroll divide-y divide-[var(--g-rule)]">
        {subView === 'search' ? (
          matches.length === 0 ? (
            <div className="py-10 text-center text-xs g-ink-3">
              {searching ? '正在搜索...' : '输入关键字搜索工作区文件内容（点击结果自动跳转到对应行）'}
            </div>
          ) : (
            matches.map((m, idx) => (
              <button
                key={`${m.path}:${m.line}:${idx}`}
                type="button"
                onClick={() => void handleOpenFile(m.path, { start: m.line, end: m.line })}
                className="w-full px-3 py-2 text-left hover:bg-[var(--g-hover)] space-y-0.5"
              >
                <div className="text-[11.5px] font-mono g-cyan truncate">
                  {m.path}:{m.line}
                  {m.column ? `:${m.column}` : ''}
                </div>
                <div className="text-[11px] font-mono g-ink-2 truncate">{m.preview}</div>
              </button>
            ))
          )
        ) : subView === 'quick' || filter.trim().length >= 2 ? (
          quickResults.length === 0 ? (
            <div className="py-10 text-center text-xs g-ink-3">未找到匹配文件</div>
          ) : (
            quickResults.map((item) => (
              <button
                key={`${item.kind}:${item.value}`}
                type="button"
                onClick={() => {
                  if (item.kind === 'folder') {
                    setSubView('tree');
                    setFilter('');
                    void loadTree(item.value);
                  } else {
                    void handleOpenFile(item.value, { start: item.startLine, end: item.endLine });
                  }
                }}
                className="w-full px-3 py-2 flex items-center gap-2 text-left hover:bg-[var(--g-hover)]"
              >
                {item.kind === 'folder' ? (
                  <IconFolder className="g-cyan shrink-0" />
                ) : (
                  <IconFile className="g-ink-2 shrink-0" />
                )}
                <div className="min-w-0 flex-1">
                  <div className="text-[12px] font-mono g-ink-1 truncate">{item.label}</div>
                  <div className="text-[10.5px] font-mono g-ink-3 truncate">{item.value}</div>
                </div>
              </button>
            ))
          )
        ) : loadingTree ? (
          <div className="py-10 text-center text-xs g-ink-3">正在加载目录...</div>
        ) : entries.length === 0 ? (
          <div className="py-10 text-center text-xs g-ink-3">目录为空</div>
        ) : (
          renderTreeNodes(entries, 0)
        )}
      </div>

      {crudDialog && (
        <FileCrudModal
          dialog={crudDialog}
          onChange={(val) => setCrudDialog((d) => (d ? { ...d, inputValue: val } : null))}
          onCancel={() => setCrudDialog(null)}
          onSubmit={handleCrudSubmit}
        />
      )}
    </div>
  );
};

const FileCrudModal: React.FC<{
  dialog: { kind: 'new-file' | 'new-dir' | 'rename' | 'delete'; targetPath: string; inputValue: string };
  onChange: (val: string) => void;
  onCancel: () => void;
  onSubmit: (e: React.FormEvent) => Promise<void>;
}> = ({ dialog, onChange, onCancel, onSubmit }) => {
  const titleMap = {
    'new-file': '新建工作区文件',
    'new-dir': '新建工作区目录',
    rename: '重命名 / 移动路径',
    delete: '确认删除文件或目录',
  };
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: 'var(--g-drawer-scrim)' }}
      onClick={onCancel}
    >
      <form
        onSubmit={(e) => void onSubmit(e)}
        onClick={(e) => e.stopPropagation()}
        className="g-sheet border g-rule-2 rounded-[14px] p-4 w-full max-w-sm space-y-3"
      >
        <div className="text-[13px] font-semibold g-ink-1">{titleMap[dialog.kind]}</div>
        {dialog.kind === 'delete' ? (
          <div className="text-[12px] font-mono g-ink-2 break-all">
            确定要永久删除 <span className="text-rose-400">{dialog.targetPath}</span> 吗？此操作无法撤销。
          </div>
        ) : (
          <input
            type="text"
            value={dialog.inputValue}
            onChange={(e) => onChange(e.target.value)}
            placeholder={dialog.kind === 'rename' ? '输入新路径...' : '输入相对名称 (如 src/helper.ts)...'}
            autoFocus
            className="w-full h-9 px-2.5 rounded-lg bg-[var(--g-glass-card)] border g-rule-2 text-[12px] font-mono g-ink-1 outline-none"
          />
        )}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onCancel} className="g-ghost h-8 px-3 text-[12px]">
            取消
          </button>
          <button
            type="submit"
            className={`h-8 px-4 text-[12px] font-medium rounded-lg ${
              dialog.kind === 'delete' ? 'text-white bg-[var(--g-red)]' : 'g-cta'
            }`}
          >
            {dialog.kind === 'delete' ? '确认删除' : '确定'}
          </button>
        </div>
      </form>
    </div>
  );
};

/* =========================================================================
   Tab 2: Full Git Workflow (Staged/Unstaged/Untracked, 200-Row Pagination, Word Diff, AI Commit, History)
   ========================================================================= */

const GitFullTab: React.FC<{
  hostId: string;
  workspace: string;
  hasSession: boolean;
  reviewComments: ReviewComment[];
  onEditComment: (c: ReviewComment, text: string) => void;
  onDeleteComment: (id: string) => void;
  onAddComment: (target: {
    targetType: 'diff';
    path: string;
    line?: number;
    side?: 'left' | 'right';
    snippet?: string;
  }) => void;
  onSendPrompt?: (text: string) => Promise<void>;
}> = ({
  hostId,
  workspace,
  hasSession,
  reviewComments,
  onEditComment,
  onDeleteComment,
  onAddComment,
  onSendPrompt,
}) => {
  const { showToast, hostStates, hosts } = useAppStore();
  const hostNeedsSsh = useMemo(() => {
    const hs = hostStates[hostId];
    if (hs?.hasShellAccess === false) return true;
    const h = hosts.find((x) => x.id === hostId);
    if (!h) return false;
    if (h.kind === 'local' || h.kind === 'ssh') return false;
    return !h.sshHost?.trim() && !h.fallbackSshHost?.trim();
  }, [hostStates, hosts, hostId]);
  const [gitView, setGitView] = useState<'changes' | 'history'>('changes');
  const [status, setStatus] = useState<GitStatusResult | null>(null);
  const [branches, setBranches] = useState<GitBranchInfo[]>([]);
  const [branchMenuOpen, setBranchMenuOpen] = useState(false);
  const [newBranchName, setNewBranchName] = useState('');

  const [selectedFile, setSelectedFile] = useState('');
  const [selectedCached, setSelectedCached] = useState(false);
  const [diffText, setDiffText] = useState('');
  const [diffError, setDiffError] = useState<string | null>(null);
  const [splitMode, setSplitMode] = useState(false);
  const [diffWrap, setDiffWrap] = useState(false);

  const [commitMsg, setCommitMsg] = useState('');
  const [amendCommit, setAmendCommit] = useState(false);
  const [generatingAiMsg, setGeneratingAiMsg] = useState(false);
  const [rowLimit, setRowLimit] = useState(200);
  const [discardConfirm, setDiscardConfirm] = useState<{ file?: string; all?: boolean } | null>(null);
  const [branchDeleteConfirm, setBranchDeleteConfirm] = useState<string | null>(null);

  // History log & commit detail (WB-GIT-04)
  const [commits, setCommits] = useState<GitCommitInfo[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [selectedCommitSha, setSelectedCommitSha] = useState<string | null>(null);
  const [commitDetail, setCommitDetail] = useState<GitCommitDetail | null>(null);

  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [branchError, setBranchError] = useState<string | null>(null);

  const loadDiff = useCallback(
    async (file?: string, cached = false) => {
      setDiffError(null);
      try {
        const res = await api.gitDiff(hostId, workspace, file || undefined, { cached });
        setDiffText(res.diff || '');
      } catch (err) {
        setDiffText('');
        setDiffError(err instanceof Error ? err.message : '读取差异失败');
      }
    },
    [hostId, workspace],
  );

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [st, brResult] = await Promise.all([
        api.gitStatus(hostId, workspace),
        api
          .gitBranches(hostId, workspace)
          .then((branches) => ({ branches, error: null as string | null }))
          .catch((err) => ({
            branches: [] as GitBranchInfo[],
            error: err instanceof Error ? err.message : '读取 Git 分支失败',
          })),
      ]);
      setStatus(st);
      setBranches(brResult.branches);
      setBranchError(brResult.error);
      if (st.isRepo && st.files.length > 0) {
        const parts = partitionGitFiles(st.files);
        const defaultEntry = parts.staged[0]
          ? { path: parts.staged[0].path, cached: true }
          : parts.unstaged[0]
            ? { path: parts.unstaged[0].path, cached: false }
            : { path: st.files[0].path, cached: false };
        const keepCurrent = st.files.some((f) => f.path === selectedFile);
        const nextPath = keepCurrent ? selectedFile : defaultEntry.path;
        const nextCached = keepCurrent ? selectedCached : defaultEntry.cached;
        setSelectedFile(nextPath);
        setSelectedCached(nextCached);
        await loadDiff(nextPath, nextCached);
      } else {
        setSelectedFile('');
        setDiffText('');
        setDiffError(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取 Git 状态失败');
    } finally {
      setLoading(false);
    }
  }, [hostId, workspace, selectedFile, selectedCached, loadDiff]);

  useEffect(() => {
    void loadAll();
  }, [hostId, workspace]);

  const loadHistory = useCallback(async () => {
    setLoadingHistory(true);
    try {
      const list = await api.gitLog(hostId, workspace, 50);
      setCommits(list);
      if (list.length > 0 && !selectedCommitSha) {
        setSelectedCommitSha(list[0].sha);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '读取 Git 提交历史失败', 'error');
    } finally {
      setLoadingHistory(false);
    }
  }, [hostId, workspace, selectedCommitSha, showToast]);

  useEffect(() => {
    if (gitView === 'history') {
      void loadHistory();
    }
  }, [gitView, loadHistory]);

  useEffect(() => {
    if (gitView !== 'history' || !selectedCommitSha) return;
    let cancelled = false;
    api
      .gitCommitDetail(hostId, workspace, selectedCommitSha)
      .then((det) => {
        if (!cancelled) setCommitDetail(det);
      })
      .catch(() => {
        if (!cancelled) setCommitDetail(null);
      });
    return () => {
      cancelled = true;
    };
  }, [gitView, selectedCommitSha, hostId, workspace]);

  const activeRawDiff = gitView === 'history' ? commitDetail?.diff || '' : diffText;
  const parsedDiff = useMemo(() => parseDiffForView(activeRawDiff), [activeRawDiff]);

  const partitioned = useMemo(
    () => partitionGitFiles(status?.files || []),
    [status?.files],
  );

  const currentBranchInfo = useMemo(
    () => branches.find((b) => b.current),
    [branches],
  );
  const aheadCount = status?.ahead ?? currentBranchInfo?.ahead ?? 0;
  const behindCount = status?.behind ?? currentBranchInfo?.behind ?? 0;

  const runGitAction = async (fn: () => Promise<GitStatusResult | void>, okMsg: string) => {
    setBusy(true);
    try {
      const next = await fn();
      if (next) {
        setStatus(next);
        if (selectedFile) await loadDiff(selectedFile, selectedCached);
      } else {
        await loadAll();
      }
      showToast(okMsg);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Git 操作失败', 'error');
    } finally {
      setBusy(false);
    }
  };

  // Commit message generation (local heuristic analyzer, WB-GIT-03)
  const handleGenerateCommitMsg = async () => {
    if (!status || (status.files.length === 0 && !amendCommit)) return;
    setGeneratingAiMsg(true);
    try {
      const res = await api.gitGenerateCommitMessage(hostId, workspace);
      if (res.message?.trim()) {
        setCommitMsg(res.message.trim());
        showToast('已生成提交说明');
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '生成提交说明失败', 'error');
    } finally {
      setGeneratingAiMsg(false);
    }
  };

  const diffCommentsForLine = useCallback(
    (lineNum?: number, side: 'left' | 'right' = 'right') => {
      if (!lineNum || !selectedFile || gitView === 'history') return [];
      return reviewComments.filter(
        (c) =>
          c.targetType === 'diff' &&
          c.path === selectedFile &&
          c.line === lineNum &&
          (c.side || 'right') === side,
      );
    },
    [reviewComments, selectedFile, gitView],
  );

  if (loading) {
    return (
      <div className="flex-1 flex items-center justify-center text-xs font-mono g-ink-3">
        正在读取 Git 仓库状态...
      </div>
    );
  }
  if (error) {
    if (hostNeedsSsh || isSshCapabilityMessage(error)) {
      return (
        <div className="flex-1 flex flex-col items-center justify-center gap-2 p-6 text-center">
          <div
            className="g-card r-sm p-4 text-[12px] font-medium max-w-md"
            style={{ borderColor: 'var(--g-ochre)', color: 'var(--g-ochre)' }}
          >
            当前 DSH 远端节点未配置 SSH，Git 壳层操作需配置 SSH 回退地址
          </div>
          {error && <div className="text-[11px] font-mono g-ink-3 break-words max-w-md">{error}</div>}
        </div>
      );
    }
    return (
      <div
        className="flex-1 flex items-center justify-center p-6 text-xs font-mono text-center"
        style={{ color: 'var(--g-red)' }}
      >
        {error}
      </div>
    );
  }
  if (!status?.isRepo) {
    if (hostNeedsSsh) {
      return (
        <div className="flex-1 flex flex-col items-center justify-center gap-2 p-6 text-center">
          <div
            className="g-card r-sm p-4 text-[12px] font-medium max-w-md"
            style={{ borderColor: 'var(--g-ochre)', color: 'var(--g-ochre)' }}
          >
            当前 DSH 远端节点未配置 SSH，Git 壳层操作需配置 SSH 回退地址
          </div>
          <div className="text-[11px] font-mono g-ink-3">
            在主机设置中为该节点补充 SSH 回退地址后即可读取 Git 状态、Diff 与提交历史。
          </div>
        </div>
      );
    }
    return (
      <div className="flex-1 flex items-center justify-center p-6 text-xs g-ink-3">
        当前工作区不是 Git 仓库
      </div>
    );
  }

  const renderFileSection = (
    sectionTitle: string,
    list: GitChangedFile[],
    sectionKind: 'staged' | 'unstaged' | 'untracked',
  ) => {
    if (list.length === 0) return null;
    const { visible, remaining } = paginateItems(list, rowLimit);
    return (
      <div>
        <div className="px-3 py-1 g-card-2 border-b g-rule flex items-center justify-between text-[10px] font-mono g-ink-3">
          <span className="font-semibold">
            {sectionTitle} ({list.length})
          </span>
          <div className="flex items-center gap-2">
            {sectionKind === 'staged' ? (
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void runGitAction(() => api.gitUnstage(hostId, workspace, { all: true }), '已取消全部暂存')
                }
                className="g-ink-2 hover:underline"
              >
                Unstage All
              </button>
            ) : (
              <>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void runGitAction(() => api.gitStage(hostId, workspace, { all: true }), '已全部暂存')
                  }
                  className="g-cyan hover:underline"
                >
                  Stage All
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setDiscardConfirm({ all: true })}
                  className="text-rose-400 hover:underline"
                >
                  Discard All
                </button>
              </>
            )}
          </div>
        </div>
        <div className="divide-y divide-[var(--g-rule)]">
          {visible.map((f) => {
            const isCached = sectionKind === 'staged';
            const active = selectedFile === f.path && selectedCached === isCached;
            const codeBadge =
              sectionKind === 'staged'
                ? f.indexStatus || f.status
                : sectionKind === 'untracked'
                  ? '?'
                  : f.worktreeStatus || f.status;

            return (
              <div
                key={`${sectionKind}:${f.path}`}
                onClick={() => {
                  setSelectedFile(f.path);
                  setSelectedCached(isCached);
                  void loadDiff(f.path, isCached);
                }}
                className={`px-3 py-1.5 flex items-center gap-1.5 text-[11.5px] font-mono cursor-pointer ${
                  active ? 'g-card-2 g-ink-1' : 'g-ink-2 hover:bg-[var(--g-hover)]'
                }`}
              >
                <span className="w-5 text-center font-bold shrink-0" style={{ color: vcsBadgeColor(codeBadge) }}>
                  {codeBadge}
                </span>
                <span className="truncate flex-1" title={f.origPath ? `${f.origPath} -> ${f.path}` : f.path}>
                  {f.path}
                </span>
                {(f.adds > 0 || f.dels > 0) && (
                  <span className="text-[10px] shrink-0 flex items-center gap-1">
                    {f.adds > 0 && <span style={{ color: 'var(--g-green)' }}>+{f.adds}</span>}
                    {f.dels > 0 && <span style={{ color: 'var(--g-red)' }}>-{f.dels}</span>}
                  </span>
                )}
                {sectionKind !== 'staged' && (
                  <button
                    type="button"
                    title="暂存 (Stage)"
                    onClick={(e) => {
                      e.stopPropagation();
                      void runGitAction(() => api.gitStage(hostId, workspace, { file: f.path }), `已暂存 ${f.path}`);
                    }}
                    className="g-ghost px-1.5 h-6 text-[10px] g-cyan"
                  >
                    +
                  </button>
                )}
                {sectionKind === 'staged' && (
                  <button
                    type="button"
                    title="取消暂存 (Unstage)"
                    onClick={(e) => {
                      e.stopPropagation();
                      void runGitAction(
                        () => api.gitUnstage(hostId, workspace, { file: f.path }),
                        `已取消暂存 ${f.path}`,
                      );
                    }}
                    className="g-ghost px-1.5 h-6 text-[10px] g-ink-2"
                  >
                    -
                  </button>
                )}
                {sectionKind !== 'staged' && (
                  <button
                    type="button"
                    title="丢弃修改 (Discard)"
                    onClick={(e) => {
                      e.stopPropagation();
                      setDiscardConfirm({ file: f.path });
                    }}
                    className="g-ghost px-1.5 h-6 text-[10px] text-rose-400"
                  >
                    ↺
                  </button>
                )}
              </div>
            );
          })}
          {remaining > 0 && (
            <button
              type="button"
              onClick={() => setRowLimit((prev) => prev + 200)}
              className="w-full py-1.5 text-center text-[11px] font-mono g-cyan hover:bg-[var(--g-hover)]"
            >
              Show {remaining} more
            </button>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
      {/* Top Bar: Branch + Ahead/Behind + Fetch / Pull / Push + Changes|History + Unified/Split */}
      <div className="px-2.5 py-1.5 border-b g-rule flex items-center gap-1.5 flex-wrap shrink-0">
        <button
          type="button"
          onClick={() => setBranchMenuOpen((v) => !v)}
          className="g-card px-2.5 h-7 rounded-full flex items-center gap-1.5 text-[11.5px] font-mono g-cyan"
        >
          <IconGit className="w-3.5 h-3.5" />
          <span>{status.branch || 'HEAD'}</span>
          {(aheadCount > 0 || behindCount > 0) && (
            <span className="text-[10px] px-1 rounded bg-[var(--g-glass-card-2)] g-ink-1">
              {aheadCount > 0 ? `↑${aheadCount}` : ''}
              {aheadCount > 0 && behindCount > 0 ? ' ' : ''}
              {behindCount > 0 ? `↓${behindCount}` : ''}
            </span>
          )}
        </button>

        <button
          type="button"
          disabled={busy}
          onClick={() =>
            void runGitAction(async () => {
              const res = await api.gitFetch(hostId, workspace);
              return res.status;
            }, 'Git Fetch 完成')
          }
          className="g-card h-7 px-2 r-xs text-[10.5px] font-mono g-ink-2"
        >
          Fetch
        </button>

        <button
          type="button"
          disabled={busy}
          onClick={() =>
            void runGitAction(async () => {
              await api.gitPull(hostId, workspace);
              await loadAll();
            }, 'Git Pull 完成')
          }
          className="g-card h-7 px-2 r-xs text-[10.5px] font-mono g-ink-2"
        >
          Pull
        </button>

        <button
          type="button"
          disabled={busy}
          onClick={() =>
            void runGitAction(async () => {
              await api.gitPush(hostId, workspace);
              await loadAll();
            }, 'Git Push 完成')
          }
          className="g-card h-7 px-2 r-xs text-[10.5px] font-mono g-ink-2"
        >
          Push
        </button>

        {/* Changes | History Toggle (WB-GIT-04) */}
        <div className="flex items-center rounded-md border g-rule overflow-hidden text-[10.5px] font-mono">
          <button
            type="button"
            onClick={() => setGitView('changes')}
            className={`h-6 px-2 ${gitView === 'changes' ? 'g-card-2 g-cyan font-semibold' : 'g-ink-3'}`}
          >
            Changes
          </button>
          <button
            type="button"
            onClick={() => setGitView('history')}
            className={`h-6 px-2 ${gitView === 'history' ? 'g-card-2 g-cyan font-semibold' : 'g-ink-3'}`}
          >
            History
          </button>
        </div>

        <div className="flex-1" />

        {hasSession && onSendPrompt && gitView === 'changes' && (
          <button
            type="button"
            onClick={() => void onSendPrompt('请评审当前工作区的 Git 变更。')}
            className="g-card h-7 px-2 r-xs text-[10.5px] font-mono g-cyan"
          >
            评审变更
          </button>
        )}

        <button
          type="button"
          onClick={() => setDiffWrap((v) => !v)}
          className={`g-card h-7 px-2 r-xs text-[10.5px] font-mono ${diffWrap ? 'g-cyan' : 'g-ink-3'}`}
        >
          Wrap
        </button>

        <button
          type="button"
          onClick={() => setSplitMode((v) => !v)}
          aria-label="切换 Unified/Split Diff 视图"
          className={`g-card h-7 px-2 r-xs text-[10.5px] font-mono flex items-center gap-1 ${
            splitMode ? 'g-cyan border-[var(--g-cyan-ring)]' : 'g-ink-2'
          }`}
        >
          <IconSplit className="w-3 h-3" />
          <span>{splitMode ? 'Split' : 'Unified'}</span>
        </button>

        <button
          type="button"
          onClick={() => (gitView === 'history' ? void loadHistory() : void loadAll())}
          aria-label="刷新 Git 状态"
          className="g-ghost w-7 h-7 flex items-center justify-center"
        >
          <IconRestart className="w-3.5 h-3.5" />
        </button>
      </div>

      {branchError && !hostNeedsSsh && (
        <div
          className="px-3 py-1.5 border-b g-rule text-[11px] font-mono"
          style={{ background: 'var(--g-ochre-soft)', color: 'var(--g-ochre)' }}
        >
          读取 Git 分支失败：{branchError}
        </div>
      )}

      {hostNeedsSsh && (
        <div
          className="px-3 py-1.5 border-b g-rule text-[11px] font-mono"
          style={{ background: 'var(--g-ochre-soft)', color: 'var(--g-ochre)' }}
        >
          当前 DSH 远端节点未配置 SSH，Git 壳层操作需配置 SSH 回退地址
        </div>
      )}

      {/* Branch Switcher + Create + Delete Drawer (WB-GIT-03) */}
      {branchMenuOpen && (
        <div className="px-3 py-2 border-b g-rule g-card-2 space-y-2 shrink-0">
          <div className="flex items-center gap-1.5">
            <input
              type="text"
              value={newBranchName}
              onChange={(e) => setNewBranchName(e.target.value)}
              placeholder="新建分支名..."
              className="flex-1 h-7 px-2 rounded bg-[var(--g-glass-card)] border g-rule text-[11.5px] font-mono g-ink-1 outline-none"
            />
            <button
              type="button"
              disabled={!newBranchName.trim() || busy}
              onClick={() =>
                void runGitAction(async () => {
                  const res = await api.gitCheckout(hostId, workspace, newBranchName.trim(), true);
                  setNewBranchName('');
                  setBranchMenuOpen(false);
                  return res.status;
                }, `已创建并切换分支 ${newBranchName.trim()}`)
              }
              className="g-cta h-7 px-2.5 text-[11px]"
            >
              创建切换
            </button>
          </div>
          <div className="max-h-32 overflow-y-auto phone-scroll flex flex-wrap gap-1.5">
            {branches.map((b) => (
              <div
                key={b.name}
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-mono border ${
                  b.current ? 'border-[var(--g-cyan-ring)] g-cyan g-card' : 'g-rule g-ink-2'
                }`}
              >
                <button
                  type="button"
                  disabled={b.current || busy}
                  onClick={() =>
                    void runGitAction(async () => {
                      const res = await api.gitCheckout(hostId, workspace, b.name, false);
                      setBranchMenuOpen(false);
                      return res.status;
                    }, `已切换分支 ${b.name}`)
                  }
                >
                  {b.current ? `* ${b.name}` : b.name}
                  {(b.ahead || b.behind) ? (
                    <span className="ml-1 text-[9.5px] g-ink-3">
                      {b.ahead ? `↑${b.ahead}` : ''}
                      {b.behind ? `↓${b.behind}` : ''}
                    </span>
                  ) : null}
                </button>
                {!b.current && !b.name.startsWith('remotes/') && (
                  <button
                    type="button"
                    aria-label={`删除分支 ${b.name}`}
                    onClick={() => setBranchDeleteConfirm(b.name)}
                    className="hover:text-rose-400 pl-0.5"
                  >
                    <IconClose className="w-2.5 h-2.5" />
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* ---------- HISTORY VIEW (WB-GIT-04) ---------- */}
      {gitView === 'history' ? (
        <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
          <div className="border-b g-rule max-h-48 overflow-y-auto phone-scroll divide-y divide-[var(--g-rule)] shrink-0">
            {loadingHistory ? (
              <div className="py-6 text-center text-xs g-ink-3">正在读取提交历史...</div>
            ) : commits.length === 0 ? (
              <div className="py-6 text-center text-xs g-ink-3">暂无提交历史</div>
            ) : (
              commits.map((c) => {
                const active = selectedCommitSha === c.sha;
                return (
                  <button
                    key={c.sha}
                    type="button"
                    onClick={() => setSelectedCommitSha(c.sha)}
                    className={`w-full px-3 py-1.5 text-left flex items-center gap-2 text-[11px] font-mono ${
                      active ? 'g-card-2 g-ink-1' : 'g-ink-2 hover:bg-[var(--g-hover)]'
                    }`}
                  >
                    {c.graphPrefix && <span className="g-cyan whitespace-pre shrink-0">{c.graphPrefix}</span>}
                    <span className="px-1.5 py-0.5 rounded bg-[var(--g-glass-card-2)] g-cyan shrink-0">
                      {c.shortSha || c.sha.slice(0, 7)}
                    </span>
                    <span className="truncate flex-1 font-sans text-[12px] g-ink-1">{c.subject}</span>
                    {c.refs && c.refs.length > 0 && (
                      <span className="px-1 rounded text-[9.5px] bg-[var(--g-ochre-soft)] g-ochre shrink-0 max-w-[110px] truncate">
                        {c.refs.join(', ')}
                      </span>
                    )}
                    <span className="text-[10px] g-ink-4 shrink-0">{formatRelativeTime(c.date)}</span>
                  </button>
                );
              })
            )}
          </div>

          <div className="flex-1 min-h-0 overflow-auto phone-scroll p-2.5 space-y-2 g-code">
            {commitDetail ? (
              <>
                <div className="p-2.5 r-sm g-card border g-rule space-y-1 text-[11px] font-mono">
                  <div className="flex items-center justify-between gap-2">
                    <span className="g-cyan font-semibold">{commitDetail.commit.sha}</span>
                    <span className="g-ink-3">
                      {commitDetail.commit.author} · {formatRelativeTime(commitDetail.commit.date)}
                    </span>
                  </div>
                  <div className="text-[12px] font-sans g-ink-1 whitespace-pre-wrap">
                    {commitDetail.commit.message || commitDetail.commit.subject}
                  </div>
                  {commitDetail.files.length > 0 && (
                    <div className="pt-1 border-t g-rule flex flex-wrap gap-1.5 text-[10px]">
                      {commitDetail.files.map((f) => (
                        <span key={f.path} className="px-1.5 py-0.5 rounded bg-[var(--g-glass-card-2)] g-ink-2">
                          {f.path}{' '}
                          {f.adds > 0 && <span style={{ color: 'var(--g-green)' }}>+{f.adds}</span>}{' '}
                          {f.dels > 0 && <span style={{ color: 'var(--g-red)' }}>-{f.dels}</span>}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
                <DiffCodeRenderer
                  parsedDiff={parsedDiff}
                  splitMode={splitMode}
                  diffWrap={diffWrap}
                  selectedFile=""
                  getCommentsForLine={() => []}
                  onEditComment={onEditComment}
                  onDeleteComment={onDeleteComment}
                />
              </>
            ) : (
              <div className="py-8 text-center text-xs g-ink-3">选择上方任一提交查看变更详情与 Diff</div>
            )}
          </div>
        </div>
      ) : (
        /* ---------- WORKING TREE CHANGES VIEW (WB-GIT-01..03) ---------- */
        <>
          {(status.files.length > 0 || amendCommit) && (
            <div className="px-3 py-2 border-b g-rule space-y-1.5 shrink-0">
              <textarea
                rows={2}
                value={commitMsg}
                onChange={(e) => setCommitMsg(e.target.value)}
                placeholder="输入多行 Commit message (第一行为标题)..."
                className="w-full p-2 rounded-lg bg-[var(--g-glass-card)] border g-rule-2 text-[12px] font-mono g-ink-1 outline-none resize-y"
              />
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-2.5 text-[10.5px] font-mono g-ink-3">
                  <label className="flex items-center gap-1 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={amendCommit}
                      onChange={(e) => setAmendCommit(e.target.checked)}
                      className="accent-[var(--g-cyan)]"
                    />
                    <span>Amend (--amend)</span>
                  </label>
                  <span>
                    已暂存 {partitioned.staged.length} / 共 {status.files.length}
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={generatingAiMsg || busy}
                    onClick={() => void handleGenerateCommitMsg()}
                    className="g-card h-7 px-2.5 r-xs text-[10.5px] font-mono g-cyan shrink-0"
                  >
                    {generatingAiMsg ? '生成中...' : '智能摘要'}
                  </button>
                  <button
                    type="button"
                    disabled={busy || !commitMsg.trim() || (partitioned.staged.length === 0 && !amendCommit)}
                    title={
                      partitioned.staged.length === 0 && !amendCommit
                        ? '请先暂存 (Stage) 至少一个文件后再 Commit'
                        : '提交暂存区变更'
                    }
                    onClick={() =>
                      void runGitAction(async () => {
                        const res = await api.gitCommit(hostId, workspace, commitMsg.trim(), {
                          amend: amendCommit,
                        });
                        setCommitMsg('');
                        setAmendCommit(false);
                        return res.status;
                      }, amendCommit ? '已完成 Commit --amend' : '已提交 Commit')
                    }
                    className="g-cta h-7 px-3 text-[11px] font-medium shrink-0 disabled:opacity-45"
                  >
                    {amendCommit ? 'Amend Commit' : `Commit (${partitioned.staged.length})`}
                  </button>
                </div>
              </div>
            </div>
          )}

          {status.files.length === 0 ? (
            <div className="flex-1 flex items-center justify-center p-6 text-xs g-ink-3">
              工作区干净，暂无未提交改动
            </div>
          ) : (
            <>
              <div className="border-b g-rule max-h-48 overflow-y-auto phone-scroll shrink-0">
                {renderFileSection('Staged Changes · 已暂存', partitioned.staged, 'staged')}
                {renderFileSection('Changes · 未暂存修改', partitioned.unstaged, 'unstaged')}
                {renderFileSection('Untracked · 未跟踪新文件', partitioned.untracked, 'untracked')}
              </div>

              {selectedFile && (
                <div className="px-3 py-1 border-b g-rule g-card text-[10.5px] font-mono flex items-center justify-between shrink-0">
                  <span className="g-ink-2 truncate">
                    {selectedFile}{' '}
                    <span className="g-cyan">({selectedCached ? 'Staged --cached' : 'Working Tree'})</span>
                  </span>
                  <span className="g-ink-4">点击任意代码行添加评审意见</span>
                </div>
              )}

              <div className="flex-1 min-h-0 overflow-auto phone-scroll g-code p-2">
                {diffError ? (
                  <div
                    className="p-3 r-sm g-card border text-[11.5px] font-mono"
                    style={{
                      borderColor: hostNeedsSsh || isSshCapabilityMessage(diffError) ? 'var(--g-ochre)' : 'var(--g-red)',
                      color: hostNeedsSsh || isSshCapabilityMessage(diffError) ? 'var(--g-ochre)' : 'var(--g-red)',
                    }}
                  >
                    {hostNeedsSsh || isSshCapabilityMessage(diffError)
                      ? '当前 DSH 远端节点未配置 SSH，Git 壳层操作需配置 SSH 回退地址'
                      : `读取差异失败：${diffError}`}
                  </div>
                ) : !diffText ? (
                  <div className="py-8 text-center text-xs font-mono g-ink-3">(无文本差异)</div>
                ) : (
                  <DiffCodeRenderer
                    parsedDiff={parsedDiff}
                    splitMode={splitMode}
                    diffWrap={diffWrap}
                    selectedFile={selectedFile}
                    onAddComment={onAddComment}
                    getCommentsForLine={diffCommentsForLine}
                    onEditComment={onEditComment}
                    onDeleteComment={onDeleteComment}
                  />
                )}
              </div>
            </>
          )}
        </>
      )}

      {/* Destructive Discard Confirmation Modal (WB-GIT-01) */}
      {discardConfirm && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ background: 'var(--g-drawer-scrim)' }}
          onClick={() => setDiscardConfirm(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="g-sheet border g-rule-2 rounded-[14px] p-4 w-full max-w-sm space-y-3"
          >
            <div className="text-[13.5px] font-semibold g-ink-1">确认丢弃未提交更改？</div>
            <div className="text-[12px] font-mono g-ink-2 break-all">
              {discardConfirm.all
                ? '将永久丢弃所有未暂存修改及未跟踪新文件 (Discard All)，此操作不可撤销！'
                : `将永久丢弃 ${discardConfirm.file} 的未提交更改，此操作不可撤销！`}
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setDiscardConfirm(null)}
                className="g-ghost h-8 px-3 text-[12px]"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => {
                  const target = discardConfirm;
                  setDiscardConfirm(null);
                  void runGitAction(
                    () => api.gitDiscard(hostId, workspace, target),
                    target.all ? '已丢弃全部未暂存更改' : `已丢弃 ${target.file}`,
                  );
                }}
                className="h-8 px-4 rounded-lg text-[12px] font-semibold text-white"
                style={{ background: 'var(--g-red)' }}
              >
                确认丢弃
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Branch Delete Confirmation Modal (WB-GIT-03) */}
      {branchDeleteConfirm && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ background: 'var(--g-drawer-scrim)' }}
          onClick={() => setBranchDeleteConfirm(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="g-sheet border g-rule-2 rounded-[14px] p-4 w-full max-w-sm space-y-3"
          >
            <div className="text-[13.5px] font-semibold g-ink-1">删除 Git 分支</div>
            <div className="text-[12px] font-mono g-ink-2 break-all">
              确认删除本地分支 <span className="text-rose-400">{branchDeleteConfirm}</span>？
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setBranchDeleteConfirm(null)}
                className="g-ghost h-8 px-3 text-[12px]"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => {
                  const br = branchDeleteConfirm;
                  setBranchDeleteConfirm(null);
                  void runGitAction(async () => {
                    await api.gitDeleteBranch(hostId, workspace, br, false);
                    await loadAll();
                  }, `已删除分支 ${br}`);
                }}
                className="h-8 px-4 rounded-lg text-[12px] font-semibold text-white"
                style={{ background: 'var(--g-red)' }}
              >
                删除分支
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

const DiffCodeRenderer: React.FC<{
  parsedDiff: ReturnType<typeof parseDiffForView>;
  splitMode: boolean;
  diffWrap: boolean;
  selectedFile: string;
  onAddComment?: (target: {
    targetType: 'diff';
    path: string;
    line?: number;
    side?: 'left' | 'right';
    snippet?: string;
  }) => void;
  getCommentsForLine: (lineNum?: number, side?: 'left' | 'right') => ReviewComment[];
  onEditComment: (c: ReviewComment, text: string) => void;
  onDeleteComment: (id: string) => void;
}> = ({
  parsedDiff,
  splitMode,
  diffWrap,
  selectedFile,
  onAddComment,
  getCommentsForLine,
  onEditComment,
  onDeleteComment,
}) => {
  if (splitMode) {
    return (
      <div className={`${diffWrap ? 'w-full' : 'min-w-[560px]'} text-[10.5px] font-mono`}>
        {parsedDiff.split.map((row, idx) => {
          if (row.kind !== 'code') {
            return (
              <div
                key={idx}
                className="px-2 py-0.5 g-ink-3 bg-[var(--g-glass-card)]"
                style={row.kind === 'hunk' ? { color: 'var(--g-cyan)', background: 'var(--g-cyan-soft)' } : undefined}
              >
                {row.metaText}
              </div>
            );
          }

          const leftComments = getCommentsForLine(row.left?.lineNum, 'left');
          const rightComments = getCommentsForLine(row.right?.lineNum, 'right');

          return (
            <React.Fragment key={idx}>
              <div className="grid grid-cols-2 border-b border-[var(--g-rule)]">
                {/* Left Column (Old / Deletion) — Horizontally scrollable or wrapped + Clickable for Left-Side Comments (WB-GIT-02) */}
                <div
                  onClick={() => {
                    if (row.left?.lineNum && selectedFile && onAddComment) {
                      onAddComment({
                        targetType: 'diff',
                        path: selectedFile,
                        line: row.left.lineNum,
                        side: 'left',
                        snippet: row.left.text,
                      });
                    }
                  }}
                  className={`px-1.5 py-0.5 flex gap-1.5 border-r g-rule ${
                    diffWrap ? '' : 'overflow-x-auto no-scrollbar'
                  } ${row.left?.lineNum && onAddComment ? 'cursor-pointer hover:bg-[var(--g-hover)]' : ''}`}
                  style={
                    row.left?.type === 'del'
                      ? { background: 'var(--g-red-soft)', color: 'var(--g-red)' }
                      : undefined
                  }
                >
                  <span className="w-7 text-right g-ink-4 shrink-0 select-none">
                    {row.left?.lineNum ?? ''}
                  </span>
                  <span className={diffWrap ? 'whitespace-pre-wrap break-all' : 'whitespace-pre'}>
                    {row.left ? renderWordDiffTokens(row.left.tokens, row.left.text, row.left.type) : ''}
                  </span>
                </div>

                {/* Right Column (New / Addition) */}
                <div
                  onClick={() => {
                    if (row.right?.lineNum && selectedFile && onAddComment) {
                      onAddComment({
                        targetType: 'diff',
                        path: selectedFile,
                        line: row.right.lineNum,
                        side: 'right',
                        snippet: row.right.text,
                      });
                    }
                  }}
                  className={`px-1.5 py-0.5 flex gap-1.5 ${
                    diffWrap ? '' : 'overflow-x-auto no-scrollbar'
                  } ${row.right?.lineNum && onAddComment ? 'cursor-pointer hover:bg-[var(--g-hover)]' : ''}`}
                  style={
                    row.right?.type === 'add'
                      ? { background: 'var(--g-green-soft)', color: 'var(--g-green)' }
                      : undefined
                  }
                >
                  <span className="w-7 text-right g-ink-4 shrink-0 select-none">
                    {row.right?.lineNum ?? ''}
                  </span>
                  <span className={diffWrap ? 'whitespace-pre-wrap break-all' : 'whitespace-pre'}>
                    {row.right ? renderWordDiffTokens(row.right.tokens, row.right.text, row.right.type) : ''}
                  </span>
                </div>
              </div>

              {(leftComments.length > 0 || rightComments.length > 0) && (
                <InlineCommentThread
                  comments={[...leftComments, ...rightComments]}
                  onEdit={onEditComment}
                  onDelete={onDeleteComment}
                />
              )}
            </React.Fragment>
          );
        })}
      </div>
    );
  }

  return (
    <div className={`text-[11px] font-mono leading-[1.52] ${diffWrap ? 'w-full' : 'min-w-max'}`}>
      {parsedDiff.unified.map((line, i) => {
        const side: 'left' | 'right' = line.type === 'del' ? 'left' : 'right';
        const targetLine = side === 'left' ? line.oldLine : line.newLine ?? line.oldLine;
        const lineComments = getCommentsForLine(targetLine, side);
        const prefixChar = line.type === 'add' || line.type === 'del' || line.type === 'context' ? line.text[0] || ' ' : '';
        const bodyText =
          line.type === 'add' || line.type === 'del' || line.type === 'context'
            ? line.text.slice(1)
            : line.text;

        return (
          <React.Fragment key={i}>
            <div
              onClick={() => {
                if (targetLine && selectedFile && onAddComment) {
                  onAddComment({
                    targetType: 'diff',
                    path: selectedFile,
                    line: targetLine,
                    side,
                    snippet: line.text,
                  });
                }
              }}
              className={`px-1.5 flex items-start gap-2 ${
                targetLine && onAddComment ? 'cursor-pointer hover:opacity-90' : ''
              }`}
              style={
                line.type === 'add'
                  ? { color: 'var(--g-green)', background: 'var(--g-green-soft)' }
                  : line.type === 'del'
                    ? { color: 'var(--g-red)', background: 'var(--g-red-soft)' }
                    : line.type === 'hunk'
                      ? { color: 'var(--g-cyan)', background: 'var(--g-cyan-soft)' }
                      : line.type === 'meta'
                        ? { color: 'var(--g-ink-3)' }
                        : undefined
              }
            >
              <span className="w-8 text-right g-ink-4 select-none shrink-0">
                {line.newLine ?? line.oldLine ?? ''}
              </span>
              <span className={`${diffWrap ? 'whitespace-pre-wrap break-all' : 'whitespace-pre'} select-text`}>
                {line.type === 'add' || line.type === 'del' ? (
                  <>
                    <span>{prefixChar}</span>
                    {renderWordDiffTokens(line.tokens, bodyText, line.type)}
                  </>
                ) : (
                  line.text || ' '
                )}
              </span>
            </div>
            {lineComments.length > 0 && (
              <InlineCommentThread
                comments={lineComments}
                onEdit={onEditComment}
                onDelete={onDeleteComment}
              />
            )}
          </React.Fragment>
        );
      })}
    </div>
  );
};

/* =========================================================================
   Tab 3: Real xterm.js Interactive Terminal + Split Panes + Agent Background Tasks & Timers
   ========================================================================= */

const TerminalTabPanel: React.FC<{
  hostId: string;
  cwd: string;
  sessionId?: string;
  serverUrl: string;
  token: string;
  theme: ThemeMode;
  sessionTerminalLog: string[];
  onSendToAgent: (text: string) => void;
}> = ({ hostId, cwd, sessionId, serverUrl, token, theme, sessionTerminalLog, onSendToAgent }) => {
  const {
    terminalTabs,
    tasksBySession,
    refreshTerminals,
    refreshSessionTasks,
    sendSessionTaskInput,
    killSessionTask,
    createTerminal,
    deleteTerminal,
  } = useAppStore();

  const [subMode, setSubMode] = useState<'interactive' | 'tasks' | 'bglog'>('interactive');
  const [activeTabId, setActiveTabId] = useState<string>('');
  const [splitTabId, setSplitTabId] = useState<string | null>(null);
  const [splitLayout, setSplitLayout] = useState<'vertical' | 'horizontal'>('vertical');
  const [liveMetaByTab, setLiveMetaByTab] = useState<Record<string, { cwd?: string; title?: string }>>({});
  const [taskInputs, setTaskInputs] = useState<Record<string, string>>({});
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    void refreshTerminals();
    if (sessionId) void refreshSessionTasks(sessionId);
  }, [refreshTerminals, refreshSessionTasks, sessionId]);

  useEffect(() => {
    if (subMode !== 'tasks') return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [subMode]);

  useEffect(() => {
    if (terminalTabs.length === 0) {
      setActiveTabId('');
      setSplitTabId(null);
      return;
    }
    if (!activeTabId || !terminalTabs.some((t) => t.id === activeTabId)) {
      setActiveTabId(terminalTabs[0].id);
    }
    if (splitTabId && !terminalTabs.some((t) => t.id === splitTabId)) {
      setSplitTabId(null);
    }
  }, [terminalTabs, activeTabId, splitTabId]);

  const handleNewTab = async () => {
    const tab = await createTerminal(hostId, cwd, undefined, sessionId);
    if (tab) setActiveTabId(tab.id);
  };

  const handleRequestSplit = async () => {
    const other = terminalTabs.find((t) => t.id !== activeTabId && t.hostId === hostId);
    if (other) {
      setSplitTabId(other.id);
      return;
    }
    const created = await createTerminal(hostId, cwd, 'Split', sessionId);
    if (created) {
      setSplitTabId(created.id);
    }
  };

  const activeTab = useMemo(
    () => terminalTabs.find((t) => t.id === activeTabId) || null,
    [terminalTabs, activeTabId],
  );
  const splitTab = useMemo(
    () => (splitTabId ? terminalTabs.find((t) => t.id === splitTabId) || null : null),
    [terminalTabs, splitTabId],
  );
  const sessionTasks: BgTaskItem[] = sessionId ? tasksBySession[sessionId] || [] : [];

  useEffect(() => {
    if (subMode === 'bglog' && sessionTerminalLog.length === 0) {
      setSubMode('interactive');
    }
  }, [subMode, sessionTerminalLog.length]);

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
      <div className="px-3 py-1.5 border-b g-rule flex items-center gap-1.5 overflow-x-auto no-scrollbar shrink-0">
        <button
          type="button"
          onClick={() => setSubMode('interactive')}
          className={`h-7 px-2 rounded text-[11px] font-mono shrink-0 ${
            subMode === 'interactive' ? 'g-card-2 g-cyan font-semibold' : 'g-ink-3'
          }`}
        >
          交互终端 ({terminalTabs.length})
        </button>
        <button
          type="button"
          onClick={() => {
            setSubMode('tasks');
            if (sessionId) void refreshSessionTasks(sessionId);
          }}
          className={`h-7 px-2 rounded text-[11px] font-mono shrink-0 ${
            subMode === 'tasks' ? 'g-card-2 g-cyan font-semibold' : 'g-ink-3'
          }`}
        >
          后台任务 ({sessionTasks.length})
        </button>
        {sessionTerminalLog.length > 0 && (
          <button
            type="button"
            onClick={() => setSubMode('bglog')}
            className={`h-7 px-2 rounded text-[11px] font-mono shrink-0 ${
              subMode === 'bglog' ? 'g-card-2 g-cyan font-semibold' : 'g-ink-3'
            }`}
          >
            工具日志 ({sessionTerminalLog.length})
          </button>
        )}
        <div className="flex-1" />
        {subMode === 'interactive' && (
          <button
            type="button"
            onClick={() => void handleNewTab()}
            className="g-card h-7 px-2 r-xs text-[10.5px] font-mono g-cyan flex items-center gap-1 shrink-0"
          >
            <IconPlus className="w-3 h-3" />
            <span>新建终端</span>
          </button>
        )}
      </div>

      {subMode === 'bglog' ? (
        <div className="flex-1 overflow-auto phone-scroll g-code p-3 space-y-2">
          {sessionTerminalLog.length === 0 ? (
            <div className="py-10 text-center text-xs g-ink-3">当前会话暂无后台命令输出日志</div>
          ) : (
            <pre className="m-0 text-[11px] font-mono g-ink-2 whitespace-pre-wrap break-words select-text">
              {sessionTerminalLog.join('\n')}
            </pre>
          )}
        </div>
      ) : subMode === 'tasks' ? (
        <div className="flex-1 overflow-y-auto phone-scroll p-3 space-y-2">
          {!sessionId ? (
            <div className="py-10 text-center text-xs g-ink-3">请先选择一个会话查看后台任务与计时器</div>
          ) : sessionTasks.length === 0 ? (
            <div className="py-10 text-center text-xs g-ink-3">
              当前会话暂无运行中的 DSH 后台任务或定时计划
            </div>
          ) : (
            sessionTasks.map((task) => {
              const countdown =
                task.kind === 'timer' || task.kind === 'cron'
                  ? formatCountdownRemaining(task.remainingSec, undefined, nowMs)
                  : '';
              return (
                <div key={task.id} className="g-card r-sm p-2.5 space-y-1.5 text-[11.5px] font-mono">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 min-w-0">
                      {task.status === 'running' && <span className="g-live-dot" />}
                      <span className="prts-inv uppercase">{task.kind}</span>
                      {task.isDaemon && (
                        <span className="px-1 rounded text-[9.5px] bg-[var(--g-glass-card-2)] g-ink-3">
                          daemon
                        </span>
                      )}
                      <span className="g-ink-1 font-semibold truncate">{task.title || task.id}</span>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {countdown && <span className="g-cyan text-[10.5px]">{countdown}</span>}
                      {task.status === 'running' ? (
                        <button
                          type="button"
                          onClick={() => void killSessionTask(sessionId, task.id)}
                          className="h-6 px-2 rounded text-[10px] text-white flex items-center gap-1"
                          style={{ background: 'var(--g-red)' }}
                        >
                          <IconStop className="w-2.5 h-2.5" />
                          <span>终止</span>
                        </button>
                      ) : (
                        <span className="text-[10px] g-ink-3 uppercase">{task.status}</span>
                      )}
                    </div>
                  </div>
                  {task.command && <div className="text-[10.5px] g-ink-3 break-all">$ {task.command}</div>}
                  {task.logTail && (
                    <pre className="p-2 r-xs g-code border g-rule text-[10.5px] g-ink-2 max-h-36 overflow-y-auto whitespace-pre-wrap">
                      {task.logTail}
                    </pre>
                  )}
                  {task.status === 'running' && task.canSendInput === true && task.kind !== 'timer' && (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        const val = taskInputs[task.id] || '';
                        if (!val) return;
                        void sendSessionTaskInput(sessionId, task.id, `${val}\n`);
                        setTaskInputs((p) => ({ ...p, [task.id]: '' }));
                      }}
                      className="flex items-center gap-1.5"
                    >
                      <input
                        type="text"
                        value={taskInputs[task.id] || ''}
                        onChange={(e) => setTaskInputs((p) => ({ ...p, [task.id]: e.target.value }))}
                        placeholder="向后台任务标准输入发送内容..."
                        className="flex-1 h-7 px-2 rounded bg-[var(--g-glass-card)] border g-rule text-[11px] g-ink-1 outline-none"
                      />
                      <button type="submit" className="g-cta h-7 px-2.5 text-[10.5px]">
                        发送
                      </button>
                    </form>
                  )}
                </div>
              );
            })
          )}
        </div>
      ) : (
        <>
          {terminalTabs.length > 0 && (
            <div className="px-3 py-1 border-b g-rule flex items-center gap-1 overflow-x-auto no-scrollbar shrink-0">
              {terminalTabs.map((tab) => {
                const live = liveMetaByTab[tab.id];
                const isPrimary = activeTabId === tab.id;
                const isSplit = splitTabId === tab.id;
                return (
                  <div
                    key={tab.id}
                    className={`flex items-center gap-1 px-2 py-1 rounded text-[11px] font-mono shrink-0 border ${
                      isPrimary
                        ? 'g-card-2 border-[var(--g-cyan-ring)] g-cyan'
                        : isSplit
                          ? 'g-card border-[var(--g-rule-2)] g-ink-1'
                          : 'g-rule g-ink-3'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => setActiveTabId(tab.id)}
                      title={live?.cwd || tab.cwd}
                    >
                      {live?.title || tab.title}
                      {isSplit ? ' [分屏]' : ''}
                    </button>
                    <button
                      type="button"
                      aria-label={`关闭终端标签 ${tab.title}`}
                      onClick={() => void deleteTerminal(tab.id)}
                      className="hover:text-rose-400"
                    >
                      <IconClose className="w-2.5 h-2.5" />
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          <XtermTerminal
            conn={{ serverUrl, token }}
            theme={theme}
            activeTab={activeTab}
            splitTab={splitTab}
            splitLayout={splitLayout}
            onToggleSplitLayout={() =>
              setSplitLayout((l) => (l === 'vertical' ? 'horizontal' : 'vertical'))
            }
            onRequestSplit={() => void handleRequestSplit()}
            onCloseSplit={() => setSplitTabId(null)}
            onSendToAgent={onSendToAgent}
            onMetaUpdate={(tabId, meta) =>
              setLiveMetaByTab((prev) => ({
                ...prev,
                [tabId]: {
                  cwd: meta.cwd || prev[tabId]?.cwd,
                  title: meta.title || prev[tabId]?.title,
                },
              }))
            }
          />
        </>
      )}
    </div>
  );
};

/* =========================================================================
   Tab 4: Full Artifacts System (Metadata, Proceed, Revisions Diff, TOC, Search, RTL, Audio/Video/Mermaid/JSON/GenUI)
   ========================================================================= */

const ArtifactsFullTab: React.FC<{
  sessionId: string;
  hostId: string;
  serverUrl: string;
  token: string;
  theme: ThemeMode;
  artifactWidth?: 'default' | 'wide' | 'fill';
  pendingArtifactName?: string | null;
  onConsumePendingArtifact?: () => void;
  reviewComments: ReviewComment[];
  onEditComment: (c: ReviewComment, text: string) => void;
  onDeleteComment: (id: string) => void;
  onShareOrDownload: (filename: string, content: string, mimeType?: string) => Promise<void>;
  onProceedPlan?: (name: string) => Promise<void>;
  onAddComment: (target: { targetType: 'artifact'; path: string; line?: number; snippet?: string }) => void;
}> = ({
  sessionId,
  hostId,
  serverUrl,
  token,
  theme,
  artifactWidth = 'default',
  pendingArtifactName,
  onConsumePendingArtifact,
  reviewComments,
  onEditComment,
  onDeleteComment,
  onShareOrDownload,
  onProceedPlan,
  onAddComment,
}) => {
  const { showToast, registerOpenAuxTab } = useAppStore();
  const [artifacts, setArtifacts] = useState<ArtifactSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<ArtifactSummary | null>(null);
  const [content, setContent] = useState('');
  const [loadedMeta, setLoadedMeta] = useState<ArtifactSummary['metadata']>(undefined);
  const [loadingContent, setLoadingContent] = useState(false);
  const [mediaTicket, setMediaTicket] = useState<string | null>(null);

  // Revisions & inter-version diff (WB-ART-04)
  const [revisions, setRevisions] = useState<ArtifactRevision[]>([]);
  const [selectedVersion, setSelectedVersion] = useState<number | 'current'>('current');
  const [diffMode, setDiffMode] = useState(false);
  const [diffBaseVersion, setDiffBaseVersion] = useState<number>(1);
  const [diffSplit, setDiffSplit] = useState(false);

  // Artifact Viewer Chrome (WB-ART-06)
  const [rawView, setRawView] = useState(false);
  const [rtl, setRtl] = useState(false);
  const [tocOpen, setTocOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchHitIdx, setSearchHitIdx] = useState(0);
  const [focusLine, setFocusLine] = useState<number | null>(null);

  const viewerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (token) {
      void api.ensureShortLivedTicket('media').then(setMediaTicket);
    }
  }, [token, serverUrl]);

  const visibleArtifacts = useMemo(
    () =>
      artifacts.filter((art) => {
        const key = art.relPath || art.name;
        if (/\.metadata\.json$/i.test(key)) return false;
        if (art.userFacing === false || art.metadata?.userFacing === false) return false;
        return true;
      }),
    [artifacts],
  );

  useEffect(() => {
    if (!sessionId) {
      setArtifacts([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    api
      .listSessionArtifacts(sessionId)
      .then((list) => setArtifacts(list))
      .catch(() => setArtifacts([]))
      .finally(() => setLoading(false));
  }, [sessionId]);

  const handleOpen = useCallback(
    async (art: ArtifactSummary) => {
      const artKey = art.relPath || art.name;
      setSelected(art);
      setLoadedMeta(art.metadata);
      setSelectedVersion('current');
      setDiffMode(false);
      setRawView(false);
      setFocusLine(null);
      registerOpenAuxTab('artifacts', { artifactName: artKey, label: artKey });

      const ext = artKey.split('.').pop()?.toLowerCase() || '';
      const isBinaryOnly = [
        'png',
        'jpg',
        'jpeg',
        'webp',
        'gif',
        'avif',
        'bmp',
        'pdf',
        'mp3',
        'wav',
        'ogg',
        'm4a',
        'aac',
        'flac',
        'mp4',
        'webm',
        'mov',
        'm4v',
        ...OFFICE_EXTENSIONS,
      ].includes(ext);

      if (isBinaryOnly) {
        setContent('');
        setRevisions([]);
        setLoadingContent(false);
        return;
      }

      setLoadingContent(true);
      try {
        const [res, revs] = await Promise.all([
          api.readSessionArtifact(sessionId, artKey),
          api.getArtifactRevisions(sessionId, artKey).catch(() => [] as ArtifactRevision[]),
        ]);
        setContent(res.content || '');
        if (res.metadata) setLoadedMeta(res.metadata);
        setRevisions(revs);
        if (revs.length >= 2) {
          setDiffBaseVersion(revs[revs.length - 2].version);
        } else if (revs.length === 1) {
          setDiffBaseVersion(revs[0].version);
        }
      } catch {
        setContent('无法读取该制品内容');
        setRevisions([]);
      } finally {
        setLoadingContent(false);
      }
    },
    [sessionId, registerOpenAuxTab],
  );

  // Direct card / tab deep-link auto-open (WB-ART-02)
  useEffect(() => {
    if (!pendingArtifactName || loading) return;
    const matched = visibleArtifacts.find(
      (a) =>
        a.name === pendingArtifactName ||
        a.relPath === pendingArtifactName ||
        a.name.endsWith(`/${pendingArtifactName}`),
    );
    if (matched) {
      onConsumePendingArtifact?.();
      void handleOpen(matched);
    } else if (sessionId) {
      onConsumePendingArtifact?.();
      void handleOpen({
        name: pendingArtifactName,
        relPath: pendingArtifactName,
        size: 0,
        updatedAt: new Date().toISOString(),
      });
    }
  }, [pendingArtifactName, loading, visibleArtifacts, sessionId, handleOpen, onConsumePendingArtifact]);

  const activeContent = useMemo(() => {
    if (selectedVersion === 'current') return content;
    const rev = revisions.find((r) => r.version === selectedVersion);
    return rev ? rev.content : content;
  }, [selectedVersion, revisions, content]);

  const tocHeadings = useMemo(() => extractMarkdownHeadings(activeContent), [activeContent]);
  const searchHits = useMemo(
    () => (searchQuery ? findTextLineMatches(activeContent, searchQuery) : []),
    [activeContent, searchQuery],
  );

  const jumpToArtifactLine = (line: number) => {
    setFocusLine(line);
    setRawView(true);
    window.setTimeout(() => {
      const el = viewerRef.current?.querySelector(`[data-art-line="${line}"]`) as HTMLElement | null;
      el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }, 50);
  };

  const jumpSearchHit = (idx: number) => {
    if (searchHits.length === 0) return;
    const wrapped = ((idx % searchHits.length) + searchHits.length) % searchHits.length;
    setSearchHitIdx(wrapped);
    jumpToArtifactLine(searchHits[wrapped].line);
  };

  if (selected) {
    const artKey = selected.relPath || selected.name;
    const ext = artKey.split('.').pop()?.toLowerCase() || '';
    const summaryText = selected.summary || loadedMeta?.summary || selected.metadata?.summary;
    const requestFeedback =
      selected.requestFeedback ??
      loadedMeta?.requestFeedback ??
      selected.metadata?.requestFeedback ??
      (selected.kind === 'plan' ||
        artKey === '__plan__.md' ||
        /(^|\/)plan\.md$/i.test(artKey));

    const isImage = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif', 'svg', 'bmp'].includes(ext);
    const isAudio = ['mp3', 'wav', 'ogg', 'm4a', 'aac', 'flac'].includes(ext);
    const isVideo = ['mp4', 'webm', 'mov', 'm4v'].includes(ext);
    const isPdf = ext === 'pdf';
    const isOffice = OFFICE_EXTENSIONS.includes(ext);
    const isHtml = ext === 'html' || ext === 'htm';
    const isCsv = ext === 'csv';
    const isJson = ext === 'json';
    const isMermaid = ext === 'mmd' || ext === 'mermaid' || selected.kind === 'mermaid';
    const isMd = ext === 'md' || ext === 'markdown' || selected.kind === 'plan' || selected.kind === 'walkthrough';
    const isTxt = ext === 'txt';
    const isBinaryMedia = isImage || isAudio || isVideo || isPdf || isOffice;

    const rawUrl = api.getArtifactRawUrl(sessionId, artKey, mediaTicket || undefined);
    const officeRenderUrl =
      isOffice && sessionId
        ? api.getOfficeRenderUrl(sessionId, artKey, mediaTicket || undefined)
        : null;
    const artComments = reviewComments.filter((c) => c.targetType === 'artifact' && c.path === artKey);
    const artCommentsByLine = new Map<number, ReviewComment[]>();
    const topLevelArtComments: ReviewComment[] = [];
    for (const c of artComments) {
      if (c.line) {
        const list = artCommentsByLine.get(c.line) || [];
        list.push(c);
        artCommentsByLine.set(c.line, list);
      } else {
        topLevelArtComments.push(c);
      }
    }

    const baseRevContent = revisions.find((r) => r.version === diffBaseVersion)?.content ?? '';
    const revisionDiffParsed = diffMode
      ? parseDiffForView(
          buildSimpleLineDiff(
            baseRevContent,
            activeContent,
            `v${diffBaseVersion}/${artKey}`,
            `${selectedVersion === 'current' ? 'current' : `v${selectedVersion}`}/${artKey}`,
          ),
        )
      : null;

    const highlightedArtLines =
      !isBinaryMedia && (rawView || (!isMd && !isHtml && !isCsv && !isJson && !isMermaid))
        ? highlightCodeLines(activeContent, ext)
        : [];
    const rawArtLines = activeContent.replace(/\r\n/g, '\n').split('\n');

    return (
      <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
        {/* Artifact Detail Header */}
        <div className="px-2.5 py-1.5 border-b g-rule flex items-center gap-1.5 flex-wrap shrink-0">
          <button
            type="button"
            onClick={() => setSelected(null)}
            aria-label="返回制品列表"
            className="g-ghost w-7 h-7 flex items-center justify-center shrink-0"
          >
            <IconBack />
          </button>
          <span className="text-[12px] font-semibold g-ink-1 truncate flex-1 min-w-[110px]" title={artKey}>
            {artKey}
          </span>

          {/* Revision Selector & Diff Toggle (WB-ART-04) */}
          {revisions.length > 0 && (
            <div className="flex items-center gap-1">
              <select
                aria-label="选择制品历史版本"
                value={String(selectedVersion)}
                onChange={(e) =>
                  setSelectedVersion(e.target.value === 'current' ? 'current' : Number(e.target.value))
                }
                className="h-6 px-1.5 rounded bg-[var(--g-glass-card)] border g-rule text-[10.5px] font-mono g-ink-1"
              >
                <option value="current">最新 (Current)</option>
                {revisions.map((r) => (
                  <option key={r.version} value={r.version}>
                    v{r.version} · {r.label || `Step ${r.stepIndex ?? r.version}`}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => setDiffMode((v) => !v)}
                className={`g-card h-6 px-2 r-xs text-[10px] font-mono ${diffMode ? 'g-cyan font-semibold' : 'g-ink-2'}`}
              >
                Diff
              </button>
            </div>
          )}

          {requestFeedback && onProceedPlan && (
            <button
              type="button"
              onClick={() => void onProceedPlan(artKey)}
              className="g-cta h-7 px-3 text-[11px] font-semibold flex items-center gap-1 shrink-0"
            >
              <IconPlay className="w-2.5 h-2.5" />
              <span>Proceed{reviewComments.length > 0 ? ` (${reviewComments.length})` : ''}</span>
            </button>
          )}
        </div>

        {/* Secondary Chrome Strip: TOC / Search / Raw-Rendered / RTL / Comment / Copy / Download / Share */}
        <div className="px-2.5 py-1 border-b g-rule g-card flex items-center gap-1 overflow-x-auto no-scrollbar shrink-0">
          {!isBinaryMedia && (
            <>
              <button
                type="button"
                onClick={() => setRawView((v) => !v)}
                className={`g-card h-6 px-2 r-xs text-[10px] font-mono shrink-0 ${rawView ? 'g-cyan' : 'g-ink-2'}`}
              >
                {rawView ? '渲染视图' : '行号源码 / 逐行批注'}
              </button>

              {tocHeadings.length > 0 && (
                <button
                  type="button"
                  onClick={() => setTocOpen((v) => !v)}
                  className={`g-card h-6 px-2 r-xs text-[10px] font-mono flex items-center gap-1 shrink-0 ${
                    tocOpen ? 'g-cyan' : 'g-ink-2'
                  }`}
                >
                  <IconList className="w-3 h-3" />
                  <span>目录 ({tocHeadings.length})</span>
                </button>
              )}

              <button
                type="button"
                onClick={() => setSearchOpen((v) => !v)}
                aria-label="在制品内查找"
                className={`g-card h-6 px-2 r-xs text-[10px] font-mono flex items-center gap-1 shrink-0 ${
                  searchOpen ? 'g-cyan' : 'g-ink-2'
                }`}
              >
                <IconSearch className="w-3 h-3" />
                <span>查找 (/)</span>
              </button>

              {(isMd || isTxt) && (
                <button
                  type="button"
                  onClick={() => setRtl((v) => !v)}
                  title="Switch to RTL text direction"
                  className={`g-card h-6 px-2 r-xs text-[10px] font-mono shrink-0 ${rtl ? 'g-cyan' : 'g-ink-3'}`}
                >
                  RTL
                </button>
              )}
            </>
          )}

          <button
            type="button"
            onClick={() => {
              const selText = typeof window !== 'undefined' ? window.getSelection()?.toString().trim() : '';
              onAddComment({
                targetType: 'artifact',
                path: artKey,
                snippet: selText || activeContent.slice(0, 120),
              });
            }}
            className="g-card h-6 px-2 r-xs text-[10px] font-mono g-cyan shrink-0"
          >
            + 批注{artComments.length > 0 ? ` (${artComments.length})` : ''}
          </button>

          {!isBinaryMedia && (
            <button
              type="button"
              onClick={() => {
                void copyToClipboard(activeContent).then((ok) =>
                  showToast(ok ? '已复制制品内容' : '复制失败'),
                );
              }}
              className="g-card h-6 px-2 r-xs text-[10px] font-mono g-ink-2 flex items-center gap-1 shrink-0"
            >
              <IconCopy className="w-3 h-3" />
              <span>复制</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              if (isBinaryMedia) {
                void openExternalUrl(rawUrl);
              } else {
                const baseName = artKey.split('/').pop() || artKey;
                triggerTextDownload(baseName, activeContent, selected.mimeType || 'text/plain;charset=utf-8');
              }
            }}
            className="g-card h-6 px-2 r-xs text-[10px] font-mono g-ink-2 flex items-center gap-1 shrink-0"
          >
            <IconDownload className="w-3 h-3" />
            <span>下载</span>
          </button>

          {!isBinaryMedia && (
            <button
              type="button"
              onClick={() => {
                const baseName = artKey.split('/').pop() || artKey;
                void onShareOrDownload(baseName, activeContent, selected.mimeType || 'text/markdown');
              }}
              className="g-card h-6 px-2 r-xs text-[10px] font-mono g-ink-2 shrink-0"
            >
              分享
            </button>
          )}
        </div>

        {/* Inter-Version Diff Bar (WB-ART-04) */}
        {diffMode && revisions.length > 0 && (
          <div className="px-3 py-1.5 border-b g-rule g-card-2 flex items-center justify-between gap-2 text-[10.5px] font-mono shrink-0">
            <div className="flex items-center gap-1.5">
              <span>对比基准:</span>
              <select
                value={diffBaseVersion}
                onChange={(e) => setDiffBaseVersion(Number(e.target.value))}
                className="h-6 px-1.5 rounded bg-[var(--g-glass-card)] border g-rule g-ink-1"
              >
                {revisions.map((r) => (
                  <option key={r.version} value={r.version}>
                    v{r.version} ({formatRelativeTime(r.createdAt)})
                  </option>
                ))}
              </select>
              <span>→ {selectedVersion === 'current' ? 'Current' : `v${selectedVersion}`}</span>
            </div>
            <button
              type="button"
              onClick={() => setDiffSplit((v) => !v)}
              className="g-card h-6 px-2 r-xs g-cyan"
            >
              {diffSplit ? 'Split' : 'Unified'}
            </button>
          </div>
        )}

        {/* Heading Outline / TOC Drawer (WB-ART-06) */}
        {tocOpen && tocHeadings.length > 0 && (
          <div className="px-3 py-2 border-b g-rule g-card-2 max-h-44 overflow-y-auto phone-scroll space-y-0.5 shrink-0">
            {tocHeadings.map((h, idx) => (
              <button
                key={`${h.slug}-${idx}`}
                type="button"
                onClick={() => {
                  setTocOpen(false);
                  if (rawView) {
                    jumpToArtifactLine(h.line);
                  } else {
                    // Try scrolling rendered heading into view, otherwise jump to line
                    const headings = viewerRef.current?.querySelectorAll('h1, h2, h3, h4, h5, h6');
                    const targetEl = headings?.[idx] as HTMLElement | undefined;
                    if (targetEl) targetEl.scrollIntoView({ block: 'start', behavior: 'smooth' });
                    else jumpToArtifactLine(h.line);
                  }
                }}
                style={{ paddingLeft: `${(h.level - 1) * 12}px` }}
                className="w-full py-0.5 text-left text-[11.5px] g-ink-2 hover:g-cyan truncate flex items-center justify-between gap-2"
              >
                <span className="truncate">{h.text}</span>
                <span className="text-[9.5px] font-mono g-ink-4 shrink-0">L{h.line}</span>
              </button>
            ))}
          </div>
        )}

        {/* In-Artifact `/` Search Bar (WB-ART-06) */}
        {searchOpen && (
          <div className="px-3 py-1.5 border-b g-rule g-card-2 flex items-center gap-1.5 shrink-0">
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                setSearchHitIdx(0);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  jumpSearchHit(e.shiftKey ? searchHitIdx - 1 : searchHitIdx + 1);
                }
              }}
              placeholder="在制品内搜索关键字 (Enter 下一个 / Shift+Enter 上一个)..."
              autoFocus
              className="flex-1 h-7 px-2 rounded bg-[var(--g-glass-card)] border g-rule text-[11.5px] font-mono g-ink-1 outline-none"
            />
            <span className="text-[10.5px] font-mono g-ink-3 tabular-nums">
              {searchHits.length > 0 ? `${searchHitIdx + 1}/${searchHits.length}` : '0/0'}
            </span>
            <button
              type="button"
              onClick={() => jumpSearchHit(searchHitIdx - 1)}
              className="g-card h-6 px-1.5 r-xs text-[10.5px] font-mono"
            >
              ↑
            </button>
            <button
              type="button"
              onClick={() => jumpSearchHit(searchHitIdx + 1)}
              className="g-card h-6 px-1.5 r-xs text-[10.5px] font-mono"
            >
              ↓
            </button>
          </div>
        )}

        {/* Artifact Body */}
        <div
          ref={viewerRef}
          dir={rtl ? 'rtl' : undefined}
          onKeyDown={(e) => {
            if (e.key === '/' && !searchOpen && document.activeElement?.tagName !== 'INPUT' && document.activeElement?.tagName !== 'TEXTAREA') {
              e.preventDefault();
              setSearchOpen(true);
            }
          }}
          tabIndex={-1}
          className="flex-1 overflow-auto phone-scroll p-3 outline-none"
        >
          <div
            className={
              artifactWidth === 'fill'
                ? 'w-full space-y-3'
                : artifactWidth === 'wide'
                  ? 'max-w-4xl mx-auto w-full space-y-3'
                  : 'max-w-2xl mx-auto w-full space-y-3'
            }
          >
            {/* ArtifactMetadata Summary Banner (WB-ART-02) */}
            {summaryText && (
              <div className="p-2.5 r-sm g-card border g-rule text-[11.5px] g-ink-2 leading-relaxed">
                <span className="prts-inv mr-1.5">SUMMARY</span>
                <span>{summaryText}</span>
              </div>
            )}

            {/* Top-level unanchored comments */}
            {topLevelArtComments.length > 0 && (
              <InlineCommentThread
                comments={topLevelArtComments}
                onEdit={onEditComment}
                onDelete={onDeleteComment}
              />
            )}

            {loadingContent ? (
              <div className="py-10 text-center text-xs g-ink-3">正在加载制品...</div>
            ) : diffMode && revisionDiffParsed ? (
              revisionDiffParsed.unified.length === 0 ? (
                <div className="py-8 text-center text-xs font-mono g-ink-3">所选版本内容一致，无差异</div>
              ) : (
                <div className="g-code border g-rule r-sm p-2 overflow-x-auto">
                  <DiffCodeRenderer
                    parsedDiff={revisionDiffParsed}
                    splitMode={diffSplit}
                    diffWrap={true}
                    selectedFile={artKey}
                    onAddComment={(t) =>
                      onAddComment({
                        targetType: 'artifact',
                        path: artKey,
                        line: t.line,
                        snippet: t.snippet,
                      })
                    }
                    getCommentsForLine={(ln) => (ln ? artCommentsByLine.get(ln) || [] : [])}
                    onEditComment={onEditComment}
                    onDeleteComment={onDeleteComment}
                  />
                </div>
              )
            ) : isImage ? (
              <img
                src={
                  ext === 'svg' && activeContent
                    ? `data:image/svg+xml;utf8,${encodeURIComponent(activeContent)}`
                    : rawUrl
                }
                alt={artKey}
                className="max-w-full max-h-[65dvh] mx-auto object-contain r-sm border g-rule-2"
              />
            ) : isAudio ? (
              <div className="py-8 flex flex-col items-center gap-3 g-card r-sm p-4">
                <div className="text-xs font-mono g-ink-2">{artKey}</div>
                <audio controls preload="metadata" src={rawUrl} className="w-full max-w-md" />
              </div>
            ) : isVideo ? (
              <video
                controls
                playsInline
                preload="metadata"
                src={rawUrl}
                className="w-full max-h-[65dvh] r-sm border g-rule bg-black"
              />
            ) : isOffice ? (
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11px] font-mono g-ink-3">
                    {officeRenderUrl
                      ? 'OfficeKit 渲染预览'
                      : '当前会话不可用 OfficeKit 预览，请下载原文件查看'}
                  </span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => void openExternalUrl(rawUrl)}
                      className="g-card h-7 px-2.5 r-xs text-[11px] font-mono g-cyan flex items-center gap-1"
                    >
                      <IconDownload className="w-3 h-3" />
                      <span>下载原文件</span>
                    </button>
                    {officeRenderUrl && (
                      <button
                        type="button"
                        onClick={() => void openExternalUrl(officeRenderUrl)}
                        className="g-card h-7 px-2.5 r-xs text-[11px] font-mono g-ink-2"
                      >
                        新窗口打开
                      </button>
                    )}
                  </div>
                </div>
                {officeRenderUrl ? (
                  <iframe
                    title={artKey}
                    src={officeRenderUrl}
                    className="w-full h-[62dvh] border g-rule rounded bg-white"
                  />
                ) : (
                  <div className="py-10 text-center text-xs g-ink-3">
                    请选择一个会话后通过 OfficeKit 渲染该 Office 文档，或直接下载查看
                  </div>
                )}
              </div>
            ) : isPdf ? (
              <div className="space-y-2">
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => void openExternalUrl(rawUrl)}
                    className="g-card h-7 px-2.5 r-xs text-[11px] font-mono g-cyan"
                  >
                    在外部浏览器打开 PDF
                  </button>
                </div>
                <iframe title={artKey} src={rawUrl} className="w-full h-[60dvh] border g-rule rounded bg-white" />
              </div>
            ) : !rawView && isHtml ? (
              <GenUiFrame
                html={activeContent}
                artifactName={artKey}
                title={artKey}
                sessionId={sessionId}
                hostId={hostId}
                theme={theme}
                mode="standalone"
              />
            ) : !rawView && isMermaid ? (
              <StandaloneMermaidViewer code={activeContent} theme={theme} />
            ) : !rawView && isJson ? (
              <StructuredJsonViewer content={activeContent} />
            ) : !rawView && isCsv ? (
              <div className="overflow-x-auto border g-rule r-sm">
                <table className="w-full text-[11px] font-mono border-collapse">
                  <tbody>
                    {parseCsvRows(activeContent).map((row, rIdx) => (
                      <tr key={rIdx} className={rIdx === 0 ? 'g-card-2 font-semibold' : 'border-t g-rule'}>
                        {row.map((cell, cIdx) => (
                          <td key={cIdx} className="px-2 py-1 border-r g-rule whitespace-nowrap">
                            {cell}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : !rawView && isMd ? (
              <div className="space-y-3">
                <MarkdownBlock text={activeContent} hostId={hostId} serverUrl={serverUrl} token={token} />
                {/* Also render any line-anchored comments at bottom of rendered view with quick jump to line */}
                {artCommentsByLine.size > 0 && (
                  <div className="pt-2 border-t g-rule space-y-1">
                    <div className="text-[10.5px] font-mono g-ink-3">
                      行内锚定批注 ({artComments.length - topLevelArtComments.length})
                    </div>
                    <InlineCommentThread
                      comments={Array.from(artCommentsByLine.values()).flat()}
                      onEdit={onEditComment}
                      onDelete={onDeleteComment}
                    />
                  </div>
                )}
              </div>
            ) : (
              /* Line-Numbered Highlighted Source & Inline Comment Gutter (WB-ART-01, WB-ART-03) */
              <div className="agy-hljs g-code border g-rule r-sm overflow-x-auto">
                {rawArtLines.map((line, idx) => {
                  const lineNo = idx + 1;
                  const lineComments = artCommentsByLine.get(lineNo) || [];
                  const isFocused = focusLine === lineNo;
                  const isHit = searchHits.some((h) => h.line === lineNo);
                  return (
                    <React.Fragment key={lineNo}>
                      <div
                        data-art-line={lineNo}
                        className="flex items-start px-2 py-0.5 hover:bg-[var(--g-hover)] text-[11px] font-mono leading-[1.52]"
                        style={
                          isFocused
                            ? { background: 'var(--g-cyan-soft)', borderLeft: '2px solid var(--g-cyan)' }
                            : isHit
                              ? { background: 'var(--g-ochre-soft)' }
                              : undefined
                        }
                      >
                        <button
                          type="button"
                          title="点击行号添加行内评审意见"
                          onClick={() =>
                            onAddComment({
                              targetType: 'artifact',
                              path: artKey,
                              line: lineNo,
                              snippet: line,
                            })
                          }
                          className="w-10 text-right pr-2.5 g-ink-4 hover:g-cyan select-none shrink-0 flex items-center justify-end gap-0.5"
                        >
                          {lineComments.length > 0 && (
                            <span className="w-1.5 h-1.5 rounded-full bg-[var(--g-cyan)] shrink-0" />
                          )}
                          <span>{lineNo}</span>
                        </button>
                        <span
                          className="whitespace-pre-wrap break-words g-ink-1 select-text flex-1"
                          dangerouslySetInnerHTML={{
                            __html: highlightedArtLines[idx] || (line ? escapeHtml(line) : '&nbsp;'),
                          }}
                        />
                      </div>
                      {lineComments.length > 0 && (
                        <InlineCommentThread
                          comments={lineComments}
                          onEdit={onEditComment}
                          onDelete={onDeleteComment}
                        />
                      )}
                    </React.Fragment>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  /* ---------- Artifacts List View ---------- */
  return (
    <div className="flex-1 overflow-y-auto phone-scroll p-3">
      {loading ? (
        <div className="py-10 text-center text-xs g-ink-3">正在扫描会话制品...</div>
      ) : visibleArtifacts.length === 0 ? (
        <div className="py-10 text-center text-xs g-ink-3">当前会话暂无制品文件</div>
      ) : (
        <div className="g-card r-sm divide-y divide-[var(--g-rule)] overflow-hidden">
          {visibleArtifacts.map((art) => {
            const artKey = art.relPath || art.name;
            const summaryText = art.summary || art.metadata?.summary;
            const needsFeedback =
              Boolean(art.requestFeedback ?? art.metadata?.requestFeedback) ||
              art.kind === 'plan' ||
              artKey === '__plan__.md' ||
              /(^|\/)plan\.md$/i.test(artKey);
            const commentCount = reviewComments.filter(
              (c) => c.targetType === 'artifact' && c.path === artKey,
            ).length;

            return (
              <div
                key={artKey}
                className="px-3 py-2.5 flex items-start gap-2.5 hover:bg-[var(--g-hover)] transition"
              >
                <button
                  type="button"
                  onClick={() => void handleOpen(art)}
                  className="flex items-start gap-2.5 min-w-0 flex-1 text-left"
                >
                  <IconFile className="g-cyan shrink-0 mt-0.5" />
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="text-[13px] font-medium g-ink-1 truncate">{artKey}</span>
                      {art.kind && <span className="prts-inv shrink-0 uppercase">{art.kind}</span>}
                      {needsFeedback && (
                        <span className="prts-warn-tag shrink-0">待评审</span>
                      )}
                      {commentCount > 0 && (
                        <span className="px-1.5 py-0.5 rounded text-[9.5px] font-mono bg-[var(--g-cyan-soft)] g-cyan">
                          {commentCount} 批注
                        </span>
                      )}
                    </div>
                    {summaryText && (
                      <div className="text-[11.5px] g-ink-2 line-clamp-2">{summaryText}</div>
                    )}
                    <div className="text-[10.5px] font-mono g-ink-3">
                      {(art.size / 1024).toFixed(1)} KB · {formatRelativeTime(art.updatedAt)}
                    </div>
                  </div>
                </button>

                {needsFeedback && onProceedPlan && (
                  <button
                    type="button"
                    onClick={() => void onProceedPlan(artKey)}
                    className="g-cta h-7 px-2.5 text-[10.5px] font-semibold flex items-center gap-1 shrink-0 mt-0.5"
                  >
                    <IconPlay className="w-2.5 h-2.5" />
                    <span>Proceed</span>
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

/* =========================================================================
   Tab 5: Web Preview (Loopback Reverse Proxy + Port Chips) + Host Browser Preview
   ========================================================================= */

interface DetectedPortItem {
  port: number;
  process?: string;
  label?: string;
}

const WebPreviewTab: React.FC<{
  hostId: string;
  sessionId?: string;
  serverUrl: string;
  token: string;
  theme: ThemeMode;
  initialUrl: string;
  onUrlChange: (url: string) => void;
  dockedSurfaces: A2UICardData[];
  activeDockedSurfaceId: string | null;
  onSelectDockedSurface: (id: string | null) => void;
  recentBrowserScreenshots: string[];
  onA2uiAction: (promptText: string) => void;
}> = ({
  hostId,
  sessionId,
  serverUrl,
  token,
  theme,
  initialUrl,
  onUrlChange,
  dockedSurfaces,
  activeDockedSurfaceId,
  onSelectDockedSurface,
  recentBrowserScreenshots,
  onA2uiAction,
}) => {
  const { showToast } = useAppStore();
  const [previewMode, setPreviewMode] = useState<'web' | 'browser'>('web');
  const [urlInput, setUrlInput] = useState(initialUrl || '');
  const [rawTargetUrl, setRawTargetUrl] = useState(initialUrl || '');
  const [frameKey, setFrameKey] = useState(0);
  const [previewTicket, setPreviewTicket] = useState<string | null>(null);
  const [detectedPorts, setDetectedPorts] = useState<DetectedPortItem[]>([]);

  // Host browser live stream / takeover (WB-PREV-02)
  const [browserUrl, setBrowserUrl] = useState(initialUrl || 'http://localhost:3000');
  const [browserFrame, setBrowserFrame] = useState<{
    src: string;
    width?: number;
    height?: number;
    url?: string;
  } | null>(null);
  const [browserMeta, setBrowserMeta] = useState<{
    url: string;
    title?: string;
    canGoBack?: boolean;
    canGoForward?: boolean;
  } | null>(null);
  const [browserStatus, setBrowserStatus] = useState<'connecting' | 'connected' | 'closed' | 'error'>('closed');
  const [takeControl, setTakeControl] = useState(false);
  const [browserKeyInput, setBrowserKeyInput] = useState('');
  const [browserConsole, setBrowserConsole] = useState<Array<{ level: string; text: string }>>([]);
  const [showConsole, setShowConsole] = useState(false);
  const browserWsRef = useRef<{
    sendAction: (action: Record<string, unknown>) => void;
    close: () => void;
  } | null>(null);
  const browserEpochRef = useRef(0);

  useEffect(() => {
    if (token) {
      void api.ensureShortLivedTicket('preview').then(setPreviewTicket);
    }
  }, [token, serverUrl]);

  useEffect(() => {
    if (initialUrl) {
      setUrlInput(initialUrl);
      setRawTargetUrl(initialUrl);
    }
  }, [initialUrl]);

  // Auto-detect listening host dev ports (`GET /api/hosts/:id/dev-ports`)
  const fetchListeningPorts = useCallback(async () => {
    try {
      const base = api.getServerUrl();
      const headers: Record<string, string> = {};
      if (api.getToken()) headers.Authorization = `Bearer ${api.getToken()}`;
      const res = await fetch(`${base}/api/hosts/${encodeURIComponent(hostId)}/dev-ports`, { headers });
      if (!res.ok) return;
      const data = (await res.json()) as {
        ports?: Array<number | DetectedPortItem>;
      };
      const normalized: DetectedPortItem[] = (data.ports || [])
        .map((item) => (typeof item === 'number' ? { port: item } : item))
        .filter((item) => item && typeof item.port === 'number' && item.port > 0);
      setDetectedPorts(normalized);
    } catch {
      // optional endpoint when host has no listening user dev servers
    }
  }, [hostId]);

  useEffect(() => {
    void fetchListeningPorts();
  }, [fetchListeningPorts]);

  // Connect live /ws/browser-preview bound to active sessionId when in 'browser' mode
  const connectBrowserStream = useCallback(
    async (targetUrl: string) => {
      const epoch = ++browserEpochRef.current;
      browserWsRef.current?.close();
      browserWsRef.current = null;
      setBrowserStatus('connecting');
      const wsTicket = await api.ensureShortLivedTicket('ws');
      // Cancelled (unmount / mode switch / newer connection) while awaiting the ticket.
      if (epoch !== browserEpochRef.current) return;
      const wsUrl = buildBrowserPreviewWsUrl(
        { serverUrl, token },
        {
          hostId,
          sessionId,
          url: targetUrl,
          ticket: wsTicket || undefined,
        },
        typeof window !== 'undefined' ? window.location.href : 'http://localhost',
      );

      let ws: WebSocket;
      try {
        ws = new WebSocket(wsUrl);
      } catch {
        if (epoch === browserEpochRef.current) setBrowserStatus('error');
        return;
      }

      const handle = {
        sendAction: (action: Record<string, unknown>) => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify(action));
          }
        },
        close: () => {
          try {
            ws.onclose = null;
            ws.onerror = null;
            ws.onmessage = null;
            ws.close();
          } catch {
            // ignore
          }
        },
      };
      if (epoch !== browserEpochRef.current) {
        handle.close();
        return;
      }
      browserWsRef.current = handle;

      ws.onopen = () => {
        if (browserWsRef.current !== handle) return;
        setBrowserStatus('connected');
      };

      ws.onmessage = (evt) => {
        if (browserWsRef.current !== handle) return;
        try {
          const msg = JSON.parse(String(evt.data)) as Record<string, unknown>;
          if (msg.type === 'frame' && typeof msg.dataBase64 === 'string') {
            const mime = typeof msg.mimeType === 'string' ? msg.mimeType : 'image/jpeg';
            const frameUrl = typeof msg.url === 'string' ? msg.url : undefined;
            setBrowserFrame({
              src: `data:${mime};base64,${msg.dataBase64}`,
              width: typeof msg.width === 'number' ? msg.width : undefined,
              height: typeof msg.height === 'number' ? msg.height : undefined,
              url: frameUrl,
            });
            if (frameUrl && /^https?:\/\//i.test(frameUrl)) setBrowserUrl(frameUrl);
          } else if (msg.type === 'meta') {
            const metaUrl = String(msg.url || '');
            setBrowserMeta({
              url: metaUrl,
              title: typeof msg.title === 'string' ? msg.title : undefined,
              canGoBack: Boolean(msg.canGoBack),
              canGoForward: Boolean(msg.canGoForward),
            });
            if (metaUrl && /^https?:\/\//i.test(metaUrl)) setBrowserUrl(metaUrl);
          } else if (msg.type === 'console') {
            setBrowserConsole((prev) => [
              ...prev.slice(-49),
              { level: String(msg.level || 'log'), text: String(msg.text || '') },
            ]);
          } else if (msg.type === 'error') {
            showToast(String(msg.message || '浏览器预览错误'), 'warning');
          }
        } catch {
          // ignore malformed frames
        }
      };

      ws.onerror = () => {
        if (browserWsRef.current !== handle) return;
        setBrowserStatus('error');
      };

      ws.onclose = () => {
        if (browserWsRef.current !== handle) return;
        browserWsRef.current = null;
        setBrowserStatus('closed');
      };
    },
    [hostId, sessionId, serverUrl, token, showToast],
  );

  useEffect(() => {
    if (previewMode !== 'browser') {
      browserEpochRef.current += 1;
      browserWsRef.current?.close();
      browserWsRef.current = null;
      setBrowserStatus('closed');
      return;
    }
    void connectBrowserStream(browserUrl);
    return () => {
      browserEpochRef.current += 1;
      browserWsRef.current?.close();
      browserWsRef.current = null;
    };
  }, [previewMode, hostId, sessionId]);

  const rewrittenPreview = useMemo(
    () =>
      rewritePreviewUrlForHost(rawTargetUrl, hostId, (hId, port, subPath) =>
        api.getPreviewProxyUrl(hId, port, subPath, previewTicket || undefined),
      ),
    [rawTargetUrl, hostId, previewTicket],
  );

  const handleLoad = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = urlInput.trim();
    if (!cleaned) return;
    onSelectDockedSurface(null);
    setRawTargetUrl(cleaned);
    onUrlChange(cleaned);
    setFrameKey((k) => k + 1);
  };

  const activeDockedCard = activeDockedSurfaceId
    ? dockedSurfaces.find((s) => (s.surfaceId || s.id) === activeDockedSurfaceId) || null
    : null;

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
      {/* Sub-mode Switcher: Dev Server/Web | Host Browser Preview | A2UI Docked Surfaces */}
      <div className="px-2.5 py-1.5 border-b g-rule flex items-center gap-1 overflow-x-auto no-scrollbar shrink-0">
        <button
          type="button"
          onClick={() => {
            onSelectDockedSurface(null);
            setPreviewMode('web');
          }}
          className={`h-6 px-2 rounded text-[10.5px] font-mono shrink-0 ${
            !activeDockedCard && previewMode === 'web' ? 'g-card-2 g-cyan font-semibold' : 'g-ink-3'
          }`}
        >
          Web / Dev Server
        </button>
        <button
          type="button"
          onClick={() => {
            onSelectDockedSurface(null);
            setPreviewMode('browser');
          }}
          className={`h-6 px-2 rounded text-[10.5px] font-mono shrink-0 ${
            !activeDockedCard && previewMode === 'browser' ? 'g-card-2 g-cyan font-semibold' : 'g-ink-3'
          }`}
        >
          浏览器预览
        </button>

        {dockedSurfaces.map((surf) => {
          const sid = surf.surfaceId || surf.id;
          const on = activeDockedCard && (activeDockedCard.surfaceId || activeDockedCard.id) === sid;
          return (
            <button
              key={sid}
              type="button"
              onClick={() => onSelectDockedSurface(sid)}
              className={`h-6 px-2 rounded text-[10.5px] font-mono shrink-0 ${
                on ? 'g-card-2 g-cyan font-semibold' : 'g-ink-3'
              }`}
            >
              A2UI: {surf.title || sid}
            </button>
          );
        })}
      </div>

      {/* Mode A: Docked A2UI Full-Height Workspace (WB-AUX-02) */}
      {activeDockedCard ? (
        <div className="flex-1 min-h-0 flex flex-col p-2 overflow-hidden">
          <A2UICard
            card={activeDockedCard}
            serverUrl={serverUrl}
            token={token}
            theme={theme}
            docked={true}
            hostId={hostId}
            sessionId={sessionId}
            onAction={onA2uiAction}
          />
        </div>
      ) : previewMode === 'browser' ? (
        /* Mode B: Host Browser Live Stream & Remote Take-Control (WB-PREV-02) */
        <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
          <div className="px-2.5 py-1.5 border-b g-rule space-y-1.5 shrink-0">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (browserWsRef.current && browserStatus === 'connected') {
                  browserWsRef.current.sendAction({ type: 'navigate', url: browserUrl });
                } else {
                  void connectBrowserStream(browserUrl);
                }
              }}
              className="flex items-center gap-1"
            >
              <button
                type="button"
                disabled={!browserMeta?.canGoBack}
                onClick={() => browserWsRef.current?.sendAction({ type: 'back' })}
                className="g-card h-7 px-2 r-xs text-[11px] font-mono disabled:opacity-40"
              >
                ←
              </button>
              <button
                type="button"
                disabled={!browserMeta?.canGoForward}
                onClick={() => browserWsRef.current?.sendAction({ type: 'forward' })}
                className="g-card h-7 px-2 r-xs text-[11px] font-mono disabled:opacity-40"
              >
                →
              </button>
              <button
                type="button"
                onClick={() => browserWsRef.current?.sendAction({ type: 'reload' })}
                className="g-card h-7 px-2 r-xs text-[11px] font-mono"
              >
                ↻
              </button>
              <input
                type="text"
                value={browserUrl}
                onChange={(e) => setBrowserUrl(e.target.value)}
                placeholder="目标页面 URL..."
                className="flex-1 h-7 px-2 rounded bg-[var(--g-glass-card)] border g-rule text-[11.5px] font-mono g-ink-1 outline-none"
              />
              <button type="submit" className="g-cta h-7 px-2.5 text-[11px]">
                前往
              </button>
            </form>

            <div className="flex items-center justify-between gap-2 text-[10.5px] font-mono">
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    const next = !takeControl;
                    setTakeControl(next);
                    browserWsRef.current?.sendAction({ type: next ? 'take_control' : 'release_control' });
                  }}
                  className={`h-6 px-2.5 rounded border font-semibold ${
                    takeControl
                      ? 'border-[var(--g-cyan-ring)] bg-[var(--g-cyan-soft)] g-cyan'
                      : 'g-card border-[var(--g-rule)] g-ink-2'
                  }`}
                >
                  {takeControl ? '接管中 (点击画面交互)' : '接管交互'}
                </button>
                <button
                  type="button"
                  onClick={() => browserWsRef.current?.sendAction({ type: 'stop' })}
                  className="g-card h-6 px-2 r-xs text-rose-400"
                >
                  停止
                </button>
                <button
                  type="button"
                  onClick={() => setShowConsole((v) => !v)}
                  className="g-card h-6 px-2 r-xs g-ink-3"
                >
                  Console ({browserConsole.length})
                </button>
              </div>
              <span
                className="g-ink-4"
                style={
                  browserStatus === 'error' || browserStatus === 'closed'
                    ? { color: 'var(--g-red)' }
                    : browserStatus === 'connected'
                      ? { color: 'var(--g-green)' }
                      : undefined
                }
              >
                {BROWSER_STATUS_LABEL[browserStatus]}
              </span>
            </div>
          </div>

          <div className="flex-1 overflow-auto phone-scroll p-2.5 flex flex-col items-center justify-center g-code">
            {browserFrame ? (
              <img
                src={browserFrame.src}
                alt="浏览器实时画面"
                onClick={(e) => {
                  if (!takeControl || !browserWsRef.current) return;
                  const rect = e.currentTarget.getBoundingClientRect();
                  const normX = (e.clientX - rect.left) / Math.max(1, rect.width);
                  const normY = (e.clientY - rect.top) / Math.max(1, rect.height);
                  const targetW = browserFrame.width || 1280;
                  const targetH = browserFrame.height || 800;
                  browserWsRef.current.sendAction({
                    type: 'click',
                    x: Math.round(normX * targetW),
                    y: Math.round(normY * targetH),
                    normalizedX: normX,
                    normalizedY: normY,
                  });
                }}
                onWheel={(e) => {
                  if (!takeControl || !browserWsRef.current) return;
                  browserWsRef.current.sendAction({
                    type: 'scroll',
                    deltaX: Math.round(e.deltaX),
                    deltaY: Math.round(e.deltaY),
                  });
                }}
                className={`max-w-full max-h-full object-contain border g-rule-2 r-sm ${
                  takeControl ? 'cursor-crosshair ring-1 ring-[var(--g-cyan-ring)]' : ''
                }`}
              />
            ) : recentBrowserScreenshots.length > 0 ? (
              <div className="w-full space-y-2">
                <div className="text-[11px] font-mono g-ink-3 text-center">
                  最近浏览器画面快照 ({recentBrowserScreenshots.length})
                </div>
                <div className="grid grid-cols-1 gap-2">
                  {recentBrowserScreenshots
                    .slice()
                    .reverse()
                    .map((mp, idx) => (
                      <img
                        key={`${mp}-${idx}`}
                        src={api.getMediaUrl(hostId, mp, previewTicket || undefined)}
                        alt={`browser-frame-${idx}`}
                        className="max-w-full mx-auto max-h-[52dvh] object-contain r-sm border g-rule-2"
                      />
                    ))}
                </div>
              </div>
            ) : (
              <div className="text-center space-y-2 p-4">
                <IconGlobe className="w-7 h-7 g-ink-4 mx-auto" />
                <div className="text-xs font-mono g-ink-3">
                  等待主机浏览器画面流...
                </div>
                <button
                  type="button"
                  onClick={() => void connectBrowserStream(browserUrl)}
                  className="g-card h-7 px-3 r-xs text-[11px] font-mono g-cyan"
                >
                  重新连接画面流
                </button>
              </div>
            )}
          </div>

          {takeControl && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!browserKeyInput) return;
                browserWsRef.current?.sendAction({ type: 'type', text: browserKeyInput });
                setBrowserKeyInput('');
              }}
              className="px-2.5 py-1.5 border-t g-rule g-card-2 flex items-center gap-1.5 shrink-0"
            >
              <input
                type="text"
                value={browserKeyInput}
                onChange={(e) => setBrowserKeyInput(e.target.value)}
                placeholder="输入/粘贴文本发送到远端浏览器..."
                className="flex-1 h-7 px-2 rounded bg-[var(--g-glass-card)] border g-rule text-[11.5px] font-mono g-ink-1 outline-none"
              />
              <button
                type="button"
                onClick={() => browserWsRef.current?.sendAction({ type: 'key', key: 'Enter' })}
                className="g-card h-7 px-2 r-xs text-[10.5px] font-mono"
              >
                Enter
              </button>
              <button type="submit" className="g-cta h-7 px-2.5 text-[10.5px]">
                发送输入
              </button>
            </form>
          )}

          {showConsole && browserConsole.length > 0 && (
            <div className="border-t g-rule max-h-28 overflow-y-auto p-2 g-code text-[10px] font-mono space-y-0.5 shrink-0">
              {browserConsole.map((c, idx) => (
                <div key={idx} className={c.level === 'error' ? 'text-rose-400' : 'g-ink-3'}>
                  [{c.level}] {c.text}
                </div>
              ))}
            </div>
          )}
        </div>
      ) : (
        /* Mode D: Host Loopback Proxy & Web Preview (WB-PREV-01) */
        <>
          <form onSubmit={handleLoad} className="px-3 py-2 border-b g-rule flex flex-wrap items-center gap-1.5 shrink-0">
            <IconGlobe className="g-cyan shrink-0" />
            <input
              type="text"
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              placeholder="http://localhost:5173 或 https://..."
              className="flex-1 min-w-[150px] h-8 px-2.5 rounded-lg bg-[var(--g-glass-card)] border g-rule-2 text-[12px] font-mono g-ink-1 outline-none"
            />
            <button type="submit" className="g-cta h-8 px-3 text-[11.5px] shrink-0">
              打开
            </button>
            {rewrittenPreview.url && (
              <button
                type="button"
                onClick={() => void openExternalUrl(rewrittenPreview.url)}
                className="g-card h-8 px-2.5 r-xs text-[11px] font-mono g-cyan shrink-0"
              >
                外部打开
              </button>
            )}
          </form>

          {/* Detected Host Listening Ports 1-Tap Chips (WB-PREV-01) */}
          {detectedPorts.length > 0 && (
            <div className="px-3 py-1 border-b g-rule g-card flex items-center gap-1.5 overflow-x-auto no-scrollbar shrink-0">
              <span className="text-[10px] font-mono g-ink-3 shrink-0">检测到的开发端口:</span>
              {detectedPorts.map((p) => {
                const target = `http://localhost:${p.port}/`;
                return (
                  <button
                    key={p.port}
                    type="button"
                    onClick={() => {
                      setUrlInput(target);
                      setRawTargetUrl(target);
                      onUrlChange(target);
                      setFrameKey((k) => k + 1);
                    }}
                    className="px-2 h-6 rounded-full text-[10.5px] font-mono g-card-2 border border-[var(--g-cyan-ring)] g-cyan shrink-0"
                  >
                    :{p.port}
                    {p.process || p.label ? ` (${p.process || p.label})` : ''}
                  </button>
                );
              })}
            </div>
          )}

          <div className="px-3 py-1 border-b g-rule text-[10.5px] g-ink-3 flex items-center justify-between gap-2 shrink-0">
            <span className="truncate">
              {rewrittenPreview.proxied
                ? `已自动通过主机 ${hostId} 反向代理端口 :${rewrittenPreview.port} (支持移动端与 HTTPS) · 代理预览运行在受限沙箱中 (脚本/表单/弹窗，无同源权限)`
                : '提示: 输入 localhost:<port> 将自动代理到目标主机开发服'}
            </span>
            {rewrittenPreview.url && (
              <button
                type="button"
                onClick={() => setFrameKey((k) => k + 1)}
                className="g-ghost h-6 px-2 text-[10.5px] font-mono g-ink-2 shrink-0"
              >
                刷新
              </button>
            )}
          </div>

          {rewrittenPreview.url ? (
            <iframe
              key={frameKey}
              src={rewrittenPreview.url}
              title="Web Preview"
              sandbox={
                rewrittenPreview.proxied
                  ? 'allow-scripts allow-forms allow-popups'
                  : 'allow-scripts allow-same-origin allow-forms allow-popups'
              }
              className="flex-1 w-full border-0 bg-white"
            />
          ) : (
            <div className="flex-1 flex flex-col items-center justify-center p-6 text-center space-y-2">
              <IconGlobe className="w-7 h-7 g-ink-4" />
              <div className="text-[12.5px] g-ink-3">
                输入开发服务器 (`http://localhost:3000`) 或点击上方检测到的端口一键内嵌预览
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
};

/* =========================================================================
   Tab 6: MCP App Aux Pane Surface (`ui://` SEP-1865)
   ========================================================================= */

const McpAppAuxTab: React.FC<{
  hostId: string;
  workspace: string;
  sessionId?: string;
  theme: ThemeMode;
  activeEntrypoint: McpAppEntrypoint | null;
  entrypoints: McpAppEntrypoint[];
  onSelectEntrypoint: (ep: McpAppEntrypoint) => void;
}> = ({ hostId, workspace, sessionId, theme, activeEntrypoint, entrypoints, onSelectEntrypoint }) => {
  const chosen = activeEntrypoint || entrypoints[0] || null;

  if (!chosen) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center p-6 text-center space-y-2">
        <IconPlugins className="w-7 h-7 g-ink-4" />
        <div className="text-xs g-ink-3">点击顶部栏「+」选择要停靠在侧栏的 MCP App</div>
      </div>
    );
  }

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
      {entrypoints.length > 1 && (
        <div className="px-2.5 py-1 border-b g-rule flex items-center gap-1 overflow-x-auto no-scrollbar shrink-0">
          {entrypoints.map((ep) => (
            <button
              key={ep.id}
              type="button"
              onClick={() => onSelectEntrypoint(ep)}
              className={`h-6 px-2 rounded text-[10.5px] font-mono shrink-0 ${
                ep.id === chosen.id ? 'g-card-2 g-cyan font-semibold' : 'g-ink-3'
              }`}
            >
              {ep.title}
            </button>
          ))}
        </div>
      )}
      <McpAppFrame
        entrypoint={chosen}
        hostId={hostId}
        workspace={workspace}
        sessionId={sessionId}
        surface="aux_pane"
        theme={theme}
      />
    </div>
  );
};
