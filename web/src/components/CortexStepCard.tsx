import React, { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { useAppStore } from '../store';
import {
  buildMediaUrl,
  computeWordDiffSegments,
  formatCortexStepSummary,
  formatElapsedSeconds,
  normalizeCortexStepKind,
  parseDiffForView,
  workspaceBaseName,
  type SplitDiffRow,
  type UnifiedDiffLine,
  type WordDiffSegment,
} from '../utils';
import type {
  ChatMessage,
  CompactionStepInfo,
  ExtendedCortexStepKind,
  McpAppCardInstance,
  McpAppToolBinding,
  ScheduleStepInfo,
  SourceCitation,
  ToolCallItem,
  WorkflowAgentCard,
  WorkflowRunState,
} from '../types';
import {
  IconAt,
  IconChevRight,
  IconClock,
  IconFile,
  IconGlobe,
  IconLayers,
  IconPlay,
  IconPlugins,
  IconSearch,
  IconSpark,
  IconSplit,
  IconTerm,
} from './Icons';
import { isLightThemeMode } from './RichMarkdownSegments';

export function resolveExtendedStepKind(tool: ToolCallItem): ExtendedCortexStepKind {
  if (tool.extendedStepKind) {
    // Normalize DSH-native step kinds to the extended card kinds.
    if (tool.extendedStepKind === 'subagent') return 'invokeSubagent';
    if (tool.extendedStepKind === 'workflow') return 'runWorkflow';
    return tool.extendedStepKind;
  }
  const combined = `${tool.stepKind || ''} ${tool.name || ''} ${tool.kind || ''}`.toLowerCase();
  if (/\b(?:swarm|post_message|read_board|swarm_wait)\b/.test(combined)) return 'swarm';
  if (/\b(?:run_workflow|runworkflow|workflow)\b/.test(combined)) return 'runWorkflow';
  if (/\bschedule\b/.test(combined)) return 'schedule';
  if (/\b(?:manage_task|managetask)\b/.test(combined)) return 'manageTask';
  if (/\b(?:search_web|searchweb|read_url_content)\b/.test(combined)) return 'searchWeb';
  if (/\b(?:update_steps|updatesteps)\b/.test(combined)) return 'updateSteps';
  if (/\b(?:update_focus|updatefocus)\b/.test(combined)) return 'updateFocus';
  if (/\bcompaction\b/.test(combined)) return 'compaction';
  return normalizeCortexStepKind(tool.stepKind, tool.name, tool.kind);
}

const READ_EXPLORE_KINDS: ReadonlySet<string> = new Set([
  'viewFile',
  'listDirectory',
  'find',
  'grepSearch',
  'codeSearch',
]);

function renderWordSegments(segs: WordDiffSegment[], highlightType: 'add' | 'del'): React.ReactNode {
  return segs.map((s, idx) => {
    if (s.type === highlightType) {
      return (
        <span
          key={idx}
          style={{
            background:
              highlightType === 'add' ? 'rgba(16, 185, 129, 0.34)' : 'rgba(244, 63, 94, 0.34)',
            borderRadius: '2px',
            fontWeight: 600,
          }}
        >
          {s.text}
        </span>
      );
    }
    return <span key={idx}>{s.text}</span>;
  });
}

/** Multi-hunk Unified / Split Diff Viewer with Line Numbers & Intra-Line Word Diff (CHAT-20, CHAT-28) */
export const WordDiffViewer: React.FC<{
  diff: string;
  initialLimit?: number;
  defaultSplit?: boolean;
}> = ({ diff, initialLimit = 160, defaultSplit = false }) => {
  const [splitMode, setSplitMode] = useState(defaultSplit);
  const [showAll, setShowAll] = useState(false);

  const parsed = useMemo(() => parseDiffForView(diff), [diff]);

  // Pair adjacent 1-to-1 del/add lines in unified view for word-level highlighting
  const wordDiffMap = useMemo(() => {
    const map = new Map<number, WordDiffSegment[]>();
    const lines = parsed.unified;
    let i = 0;
    while (i < lines.length) {
      if (lines[i].type === 'del') {
        const delIndices: number[] = [];
        while (i < lines.length && lines[i].type === 'del') {
          delIndices.push(i);
          i += 1;
        }
        const addIndices: number[] = [];
        while (i < lines.length && lines[i].type === 'add') {
          addIndices.push(i);
          i += 1;
        }
        const pairCount = Math.min(delIndices.length, addIndices.length);
        for (let k = 0; k < pairCount; k += 1) {
          const dIdx = delIndices[k];
          const aIdx = addIndices[k];
          const oldBody = lines[dIdx].text.slice(1);
          const newBody = lines[aIdx].text.slice(1);
          const { oldSegs, newSegs } = computeWordDiffSegments(oldBody, newBody);
          map.set(dIdx, oldSegs);
          map.set(aIdx, newSegs);
        }
        continue;
      }
      i += 1;
    }
    return map;
  }, [parsed.unified]);

  const totalRows = splitMode ? parsed.split.length : parsed.unified.length;
  const visibleUnified: UnifiedDiffLine[] = showAll ? parsed.unified : parsed.unified.slice(0, initialLimit);
  const visibleSplit: SplitDiffRow[] = showAll ? parsed.split : parsed.split.slice(0, initialLimit);
  const hiddenCount = Math.max(0, totalRows - (showAll ? totalRows : initialLimit));

  if (parsed.unified.length === 0) return null;

  const adds = parsed.unified.filter((l) => l.type === 'add').length;
  const dels = parsed.unified.filter((l) => l.type === 'del').length;

  return (
    <div className="r-sm border g-rule g-code overflow-hidden">
      <div className="px-2 py-1 border-b g-rule g-card-2 flex items-center justify-between gap-2 text-[10px] font-mono">
        <div className="flex items-center gap-2">
          <span style={{ color: 'var(--g-green)' }}>+{adds}</span>
          <span style={{ color: 'var(--g-red)' }}>−{dels}</span>
          <span className="g-ink-4">{parsed.unified.length} 行</span>
        </div>
        <button
          type="button"
          onClick={() => setSplitMode((v) => !v)}
          className="g-ghost px-2 min-w-[34px] min-h-[34px] flex items-center gap-1 g-ink-2"
        >
          <IconSplit className="w-3 h-3" />
          <span>{splitMode ? 'Unified' : 'Split'}</span>
        </button>
      </div>

      {!splitMode ? (
        <div className="overflow-x-auto max-h-72 phone-scroll text-[11px] font-mono leading-[1.48] select-text">
          {visibleUnified.map((line, idx) => {
            const segs = wordDiffMap.get(idx);
            const prefix =
              line.type === 'add' ? '+' : line.type === 'del' ? '-' : line.type === 'context' ? ' ' : '';
            const body =
              line.type === 'add' || line.type === 'del' || line.type === 'context'
                ? line.text.slice(1)
                : line.text;
            return (
              <div
                key={idx}
                className="flex min-w-max px-1.5"
                style={
                  line.type === 'add'
                    ? { color: 'var(--g-green)', background: 'var(--g-green-soft)' }
                    : line.type === 'del'
                      ? { color: 'var(--g-red)', background: 'var(--g-red-soft)' }
                      : line.type === 'hunk'
                        ? { color: 'var(--g-cyan)', background: 'rgba(34,211,238,0.06)' }
                        : line.type === 'meta'
                          ? { color: 'var(--g-ink-4)' }
                          : undefined
                }
              >
                <span className="w-8 pr-1 text-right tabular-nums opacity-55 select-none shrink-0">
                  {line.oldLine ?? ''}
                </span>
                <span className="w-8 pr-1.5 text-right tabular-nums opacity-55 select-none shrink-0">
                  {line.newLine ?? ''}
                </span>
                <span className="w-3 select-none shrink-0">{prefix}</span>
                <span className="whitespace-pre">
                  {segs && (line.type === 'add' || line.type === 'del')
                    ? renderWordSegments(segs, line.type)
                    : body || ' '}
                </span>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="overflow-x-auto max-h-72 phone-scroll text-[10.5px] font-mono leading-[1.45] select-text">
          <div className="min-w-[540px]">
            {visibleSplit.map((row, idx) => {
              if (row.kind !== 'code') {
                return (
                  <div
                    key={idx}
                    className="px-2 py-0.5 whitespace-pre"
                    style={{
                      color: row.kind === 'hunk' ? 'var(--g-cyan)' : 'var(--g-ink-4)',
                      background: row.kind === 'hunk' ? 'rgba(34,211,238,0.06)' : undefined,
                    }}
                  >
                    {row.metaText}
                  </div>
                );
              }
              const wordPair =
                row.left?.type === 'del' && row.right?.type === 'add'
                  ? computeWordDiffSegments(row.left.text, row.right.text)
                  : null;
              return (
                <div key={idx} className="grid grid-cols-2 divide-x divide-[var(--g-rule)]">
                  <div
                    className="flex px-1.5 overflow-hidden"
                    style={
                      row.left?.type === 'del'
                        ? { color: 'var(--g-red)', background: 'var(--g-red-soft)' }
                        : undefined
                    }
                  >
                    <span className="w-7 pr-1 text-right tabular-nums opacity-55 select-none shrink-0">
                      {row.left?.lineNum ?? ''}
                    </span>
                    <span className="whitespace-pre">
                      {wordPair ? renderWordSegments(wordPair.oldSegs, 'del') : row.left?.text ?? ''}
                    </span>
                  </div>
                  <div
                    className="flex px-1.5 overflow-hidden"
                    style={
                      row.right?.type === 'add'
                        ? { color: 'var(--g-green)', background: 'var(--g-green-soft)' }
                        : undefined
                    }
                  >
                    <span className="w-7 pr-1 text-right tabular-nums opacity-55 select-none shrink-0">
                      {row.right?.lineNum ?? ''}
                    </span>
                    <span className="whitespace-pre">
                      {wordPair ? renderWordSegments(wordPair.newSegs, 'add') : row.right?.text ?? ''}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {hiddenCount > 0 && (
        <button
          type="button"
          onClick={() => setShowAll(true)}
          className="w-full py-1.5 border-t g-rule g-card-2 text-[10.5px] font-mono g-cyan hover:underline"
        >
          展开全部剩余 {hiddenCount} 行 Diff
        </button>
      )}
    </div>
  );
};

export const SourcesCitationList: React.FC<{
  sources?: SourceCitation[];
  onOpenPreview?: (url: string) => void;
}> = ({ sources, onOpenPreview }) => {
  if (!sources || sources.length === 0) return null;
  return (
    <div className="pt-1 space-y-1">
      <div className="text-[10px] font-mono g-ink-4 uppercase tracking-wider">来源：</div>
      <div className="flex flex-wrap gap-1.5">
        {sources.map((src, i) => {
          let domain = src.domain || '';
          if (!domain && src.url) {
            try {
              domain = new URL(src.url).hostname.replace(/^www\./, '');
            } catch {
              domain = '';
            }
          }
          return (
            <a
              key={`${src.url}-${i}`}
              href={src.url}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => {
                if (onOpenPreview && /^https?:\/\//i.test(src.url) && e.altKey) {
                  e.preventDefault();
                  onOpenPreview(src.url);
                }
              }}
              className="g-card px-2 py-1 r-xs text-[11px] flex items-center gap-1.5 max-w-full hover:border-[var(--g-cyan-ring)] no-underline"
            >
              <IconGlobe className="w-3 h-3 g-cyan shrink-0" />
              <span className="g-ink-1 font-medium truncate max-w-[180px]">{src.title || domain || src.url}</span>
              {domain && <span className="text-[9.5px] font-mono g-ink-4 shrink-0">({domain})</span>}
            </a>
          );
        })}
      </div>
    </div>
  );
};

export const CompactionStepBanner: React.FC<{ info: CompactionStepInfo }> = ({ info }) => {
  const [open, setOpen] = useState(false);
  const savedLabel =
    typeof info.savedTokens === 'number' && info.savedTokens > 0
      ? `节省 ${(info.savedTokens / 1000).toFixed(1)}k tokens`
      : typeof info.beforeTokens === 'number' && typeof info.afterTokens === 'number'
        ? `${(info.beforeTokens / 1000).toFixed(1)}k → ${(info.afterTokens / 1000).toFixed(1)}k tokens`
        : '';

  return (
    <div className="my-1.5 r-sm border border-dashed g-rule-2 g-card px-3 py-2 space-y-1.5">
      <div className="flex items-center justify-between gap-2 text-[11px] font-mono">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="prts-inv">COMPACT</span>
          <span className="g-ink-2 truncate">
            上下文已自动压缩
            {typeof info.summarizedSteps === 'number' ? ` · 汇总 ${info.summarizedSteps} 步` : ''}
          </span>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {savedLabel && <span className="g-cyan">{savedLabel}</span>}
          {info.summary && (
            <button
              type="button"
              onClick={() => setOpen((v) => !v)}
              className="g-ghost px-2 min-w-[34px] min-h-[34px] text-[10px] g-ink-3"
            >
              {open ? '收起摘要' : '查看摘要'}
            </button>
          )}
        </div>
      </div>
      {open && info.summary && (
        <pre className="m-0 p-2 r-xs g-code border g-rule text-[11px] font-mono g-ink-2 whitespace-pre-wrap break-words max-h-44 overflow-y-auto phone-scroll">
          {info.summary}
        </pre>
      )}
    </div>
  );
};

/** Inline SEP-1865 Sandboxed MCP App Slot (VER-03: sandbox="allow-scripts allow-forms", NO allow-same-origin) */
export const InlineMcpAppSlot: React.FC<{
  binding: McpAppToolBinding;
  hostId: string;
  sessionId?: string;
  title?: string;
  toolInput?: unknown;
  toolOutput?: unknown;
}> = ({ binding, hostId, sessionId, title, toolInput, toolOutput }) => {
  const { prefs, openAuxPane, addMcpContext, sendPrompt, createSession, activeSession } = useAppStore();
  const isLight = isLightThemeMode(prefs.theme);
  const [html, setHtml] = useState<string>('');
  const [err, setErr] = useState<string | null>(null);
  const [height, setHeight] = useState(280);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .getMcpAppResource(binding.serverName, binding.resourceUri, hostId)
      .then((res) => {
        if (!cancelled) setHtml(res.html || '');
      })
      .catch((e) => {
        if (!cancelled) setErr(e instanceof Error ? e.message : '无法加载 MCP App UI');
      });
    return () => {
      cancelled = true;
    };
  }, [binding.serverName, binding.resourceUri, hostId]);

  useEffect(() => {
    const onMessage = async (ev: MessageEvent) => {
      if (!iframeRef.current || ev.source !== iframeRef.current.contentWindow) return;
      const msg = ev.data as {
        jsonrpc?: string;
        id?: string | number;
        method?: string;
        params?: Record<string, unknown>;
      } | null;
      if (!msg || typeof msg !== 'object') return;
      const win = iframeRef.current.contentWindow;
      if (!win) return;

      if (msg.method === 'ui/initialize') {
        win.postMessage(
          {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: '2025-06-18',
              hostCapabilities: { openLinks: {}, serverTools: {}, logging: {} },
              hostContext: {
                theme: isLight ? 'light' : 'dark',
                displayMode: 'inline',
              },
            },
          },
          '*',
        );
        if (toolInput !== undefined) {
          win.postMessage(
            { jsonrpc: '2.0', method: 'ui/notifications/tool-input', params: { arguments: toolInput } },
            '*',
          );
        }
        if (toolOutput !== undefined) {
          win.postMessage(
            { jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { result: toolOutput } },
            '*',
          );
        }
      } else if (msg.method === 'tools/call') {
        const toolName = String(msg.params?.name || binding.toolName);
        const args = (msg.params?.arguments as Record<string, unknown> | undefined) || {};
        try {
          const result = await api.callMcpAppTool({
            hostId,
            serverName: binding.serverName,
            toolName,
            arguments: args,
            sessionId,
          });
          win.postMessage({ jsonrpc: '2.0', id: msg.id, result }, '*');
        } catch (e) {
          win.postMessage(
            {
              jsonrpc: '2.0',
              id: msg.id,
              error: { code: -32000, message: e instanceof Error ? e.message : 'Tool call failed' },
            },
            '*',
          );
        }
      } else if (msg.method === 'ui/update-model-context') {
        addMcpContext({
          serverName: binding.serverName,
          uri: binding.resourceUri,
          title: String(msg.params?.title || title || binding.toolName),
          text: typeof msg.params?.content === 'string' ? msg.params.content : JSON.stringify(msg.params ?? {}),
        });
        if (msg.id !== undefined) win.postMessage({ jsonrpc: '2.0', id: msg.id, result: {} }, '*');
      } else if (msg.method === 'ui/message') {
        const promptText = String(msg.params?.text || msg.params?.prompt || '');
        if (promptText) {
          if (msg.params?.target === 'new' && activeSession) {
            await createSession({
              hostId: activeSession.hostId,
              workspace: activeSession.workspace,
              prompt: promptText,
            });
          } else if (sessionId) {
            await sendPrompt(sessionId, promptText);
          }
        }
        if (msg.id !== undefined) win.postMessage({ jsonrpc: '2.0', id: msg.id, result: {} }, '*');
      } else if (msg.method === 'ui/notifications/size-changed' && typeof msg.params?.height === 'number') {
        setHeight(Math.min(520, Math.max(140, Math.ceil(msg.params.height))));
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [binding, hostId, sessionId, isLight, toolInput, toolOutput, addMcpContext, title, activeSession, createSession, sendPrompt]);

  return (
    <div data-testid="mcp-app-slot" className="my-2 r-sm border g-rule-2 g-card overflow-hidden">
      <div className="px-2.5 py-1.5 border-b g-rule g-card-2 flex items-center justify-between gap-2 text-[11px] font-mono">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="prts-inv">MCP APP</span>
          <span className="g-ink-1 truncate">{title || `${binding.serverName} · ${binding.toolName}`}</span>
        </div>
        <button
          type="button"
          onClick={() =>
            openAuxPane('mcp-app', {
              mcpApp: {
                id: `${binding.serverName}:${binding.toolName}`,
                serverName: binding.serverName,
                toolName: binding.toolName,
                title: title || binding.toolName,
                resourceUri: binding.resourceUri,
                surface: 'aux_pane',
                prefersBorder: binding.prefersBorder,
                csp: binding.csp,
                hostId,
              },
            })
          }
          className="g-ghost px-2 min-h-[34px] text-[10.5px] g-cyan flex items-center gap-1 shrink-0"
        >
          <IconLayers className="w-3 h-3" />
          <span>侧栏打开</span>
        </button>
      </div>
      {err ? (
        <div className="p-2.5 text-[11px] font-mono text-rose-400">{err}</div>
      ) : !html ? (
        <div className="p-4 text-center text-[11px] font-mono g-ink-3">正在加载 MCP App...</div>
      ) : (
        <iframe
          ref={iframeRef}
          title={title || binding.toolName}
          sandbox="allow-scripts allow-forms"
          referrerPolicy="no-referrer"
          srcDoc={html}
          style={{ height: `${height}px` }}
          className="w-full border-0 block bg-transparent"
        />
      )}
    </div>
  );
};

const ScheduleStepCard: React.FC<{ tool: ToolCallItem }> = ({ tool }) => {
  const info: ScheduleStepInfo = useMemo(() => {
    if (tool.scheduleInfo) return tool.scheduleInfo;
    const raw = (tool.rawInput && typeof tool.rawInput === 'object' ? tool.rawInput : {}) as Record<string, unknown>;
    const dur = Number(raw.DurationSeconds ?? raw.durationSeconds ?? 0);
    const cron = String(raw.CronExpression ?? raw.cronExpression ?? '');
    return {
      kind: cron ? 'cron' : 'timer',
      durationSeconds: dur > 0 ? dur : undefined,
      cronExpression: cron || undefined,
      prompt: String(raw.Prompt ?? raw.prompt ?? tool.target ?? ''),
      isDaemon: Boolean(raw.IsDaemon ?? raw.isDaemon),
      exactTiming: Boolean(raw.ExactTiming ?? raw.exactTiming),
      maxIterations: typeof raw.MaxIterations === 'number' ? raw.MaxIterations : undefined,
    };
  }, [tool]);

  const [nowMs, setNowMs] = useState(() => Date.now());

  const remainingSec = useMemo(() => {
    if (info.kind !== 'timer') return undefined;
    if (info.expiresAt) {
      const diff = Math.max(0, Math.round((Date.parse(info.expiresAt) - nowMs) / 1000));
      return diff;
    }
    if (tool.startedAt && info.durationSeconds) {
      const endMs = Date.parse(tool.startedAt) + info.durationSeconds * 1000;
      return Math.max(0, Math.round((endMs - nowMs) / 1000));
    }
    return info.remainingSec ?? info.durationSeconds;
  }, [info, tool.startedAt, nowMs]);

  useEffect(() => {
    if (info.kind !== 'timer' || (remainingSec !== undefined && remainingSec <= 0)) return;
    const t = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [info.kind, remainingSec]);

  const formatCountdown = (sec?: number): string => {
    if (typeof sec !== 'number') return '';
    if (sec <= 0) return '已触发';
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    if (h > 0) return `${h}h ${m}m left`;
    if (m > 0) return `${m}m ${s}s left`;
    return `${s}s left`;
  };

  return (
    <div className="my-1 r-sm border g-rule g-card p-2.5 space-y-1">
      <div className="flex items-center justify-between gap-2 text-[11px] font-mono">
        <span className="flex items-center gap-1.5 min-w-0">
          <span className="prts-inv">{info.kind === 'cron' ? 'CRON' : 'TIMER'}</span>
          <IconClock className="w-3.5 h-3.5 g-cyan shrink-0" />
          <span className="g-ink-1 font-medium truncate">
            {info.kind === 'cron'
              ? `周期调度 ${info.cronExpression}`
              : `定时等待 ${info.durationSeconds ? `${info.durationSeconds}s` : ''}`}
          </span>
        </span>
        {info.kind === 'timer' && remainingSec !== undefined && (
          <span className="px-1.5 py-0.5 rounded bg-[var(--g-cyan-soft)] g-cyan tabular-nums shrink-0">
            {formatCountdown(remainingSec)}
          </span>
        )}
      </div>
      {(info.isDaemon || info.exactTiming || info.maxIterations) && (
        <div className="flex items-center gap-1.5 text-[9.5px] font-mono g-ink-3">
          {info.isDaemon && <span className="px-1 rounded bg-[var(--g-glass-card-2)]">Daemon</span>}
          {info.exactTiming && <span className="px-1 rounded bg-[var(--g-glass-card-2)]">ExactTiming</span>}
          {info.maxIterations && <span>Max {info.maxIterations}x</span>}
        </div>
      )}
      {info.prompt && <div className="text-[11.5px] g-ink-2 line-clamp-2">{info.prompt}</div>}
    </div>
  );
};

const SubagentStepCard: React.FC<{
  tool: ToolCallItem;
  onJumpSubagent?: (sessionId: string) => void;
  onReferenceSession?: (sessionId: string) => void;
}> = ({ tool, onJumpSubagent, onReferenceSession }) => {
  const status =
    tool.subagentStatus ||
    (tool.status === 'running'
      ? 'working'
      : tool.status === 'error'
        ? 'error'
        : 'done');

  const statusLabel =
    status === 'working'
      ? '执行中'
      : status === 'blocked'
        ? '已阻塞 · 待确认'
        : status === 'error'
          ? '出错'
          : tool.status === 'canceled'
            ? '已取消'
            : '已完成';

  const roleName = tool.subagentRole || tool.target || tool.name || 'Subagent';

  return (
    <div
      draggable={Boolean(tool.subagentSessionId)}
      onDragStart={(e) => {
        if (tool.subagentSessionId) {
          e.dataTransfer.setData('application/x-agy-conversation', tool.subagentSessionId);
          e.dataTransfer.setData('text/plain', `@conversation:${tool.subagentSessionId} `);
        }
      }}
      className="my-1 r-sm border g-rule-2 g-card p-2.5 space-y-1.5"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="prts-inv">AGENT</span>
          <span className="text-[12px] font-semibold g-ink-1 truncate">{roleName}</span>
          {tool.subagentModel && (
            <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[var(--g-glass-card-2)] g-ink-3 shrink-0">
              {tool.subagentModel}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {status === 'working' && <span className="g-live-dot" />}
          <span
            className="text-[10px] font-mono px-1.5 py-0.5 rounded"
            style={
              status === 'working'
                ? { color: 'var(--g-cyan)', background: 'var(--g-cyan-soft)' }
                : status === 'blocked'
                  ? { color: 'var(--g-ochre)', background: 'var(--g-ochre-soft)' }
                  : status === 'error'
                    ? { color: 'var(--g-red)', background: 'var(--g-red-soft)' }
                    : { color: 'var(--g-ink-3)', background: 'var(--g-glass-card-2)' }
            }
          >
            {statusLabel}
          </span>
        </div>
      </div>

      {tool.output && (
        <div className="text-[11.5px] g-ink-2 line-clamp-2 font-mono">{tool.output}</div>
      )}

      {tool.subagentSessionId && (
        <div className="flex items-center gap-1.5 pt-0.5">
          {onJumpSubagent && (
            <button
              type="button"
              onClick={() => onJumpSubagent(tool.subagentSessionId!)}
              className="g-card g-press min-h-[34px] px-2.5 r-xs text-[10.5px] font-mono g-cyan hover:border-[var(--g-cyan)]"
            >
              进入子代理对话 →
            </button>
          )}
          {onReferenceSession && (
            <button
              type="button"
              onClick={() => onReferenceSession(tool.subagentSessionId!)}
              title="引用此子代理到输入框 (@conversation)"
              className="g-ghost min-h-[34px] px-2.5 r-xs text-[10.5px] font-mono g-ink-3 flex items-center gap-1"
            >
              <IconAt className="w-3 h-3" />
              <span>引用</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
};

const WorkflowStepCard: React.FC<{
  tool: ToolCallItem;
  onJumpSubagent?: (sessionId: string) => void;
  onReferenceSession?: (sessionId: string) => void;
}> = ({ tool, onJumpSubagent, onReferenceSession }) => {
  const wf: WorkflowRunState = useMemo(() => {
    if (tool.workflowState) return tool.workflowState;
    const rawIn = (tool.rawInput && typeof tool.rawInput === 'object' ? tool.rawInput : {}) as Record<string, unknown>;
    const rawOut = (tool.rawOutput && typeof tool.rawOutput === 'object' ? tool.rawOutput : {}) as Record<string, unknown>;
    return {
      description: String(rawIn.Description ?? rawIn.description ?? tool.target ?? '子代理工作流'),
      status: tool.status === 'running' ? 'running' : tool.status === 'error' ? 'error' : 'done',
      phases: Array.isArray(rawOut.phases) ? (rawOut.phases as WorkflowRunState['phases']) : [],
      logs: Array.isArray(rawOut.logs) ? (rawOut.logs as string[]) : [],
      agents: Array.isArray(rawOut.agents) ? (rawOut.agents as WorkflowAgentCard[]) : [],
      output: tool.output || (typeof rawOut.output === 'string' ? rawOut.output : undefined),
    };
  }, [tool]);

  const [showLogs, setShowLogs] = useState(false);

  const renderAgentCard = (ag: WorkflowAgentCard, idx: number) => (
    <div
      key={ag.id || idx}
      className="g-card-2 r-xs p-2 border g-rule flex items-center justify-between gap-2 text-[11px]"
    >
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          {ag.status === 'running' && <span className="g-live-dot" />}
          <span className="font-semibold g-ink-1 truncate">{ag.role || ag.id}</span>
          {ag.model && <span className="text-[9.5px] font-mono g-ink-3">{ag.model}</span>}
          {ag.workspaceMode && (
            <span className="text-[9.5px] font-mono px-1 rounded bg-[var(--g-glass-card)] g-ink-4">
              {ag.workspaceMode}
            </span>
          )}
        </div>
        {ag.summary && <div className="text-[10.5px] g-ink-3 truncate mt-0.5">{ag.summary}</div>}
      </div>
      <div className="flex items-center gap-1 shrink-0">
        {ag.conversationId && onReferenceSession && (
          <button
            type="button"
            title="引用工作流子代理"
            aria-label="引用工作流子代理"
            onClick={() => onReferenceSession(ag.conversationId!)}
            className="g-ghost min-w-[34px] min-h-[34px] flex items-center justify-center g-ink-3"
          >
            <IconAt className="w-3 h-3" />
          </button>
        )}
        {ag.conversationId && onJumpSubagent && (
          <button
            type="button"
            onClick={() => onJumpSubagent(ag.conversationId!)}
            className="g-card px-2.5 min-h-[34px] r-xs text-[10px] font-mono g-cyan"
          >
            查看 →
          </button>
        )}
      </div>
    </div>
  );

  return (
    <div className="my-1.5 r-sm border border-[var(--g-cyan-ring)] g-card p-3 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="prts-inv">WORKFLOW</span>
          <span className="text-[12.5px] font-semibold g-ink-1 truncate">
            {wf.description || '子代理工作流'}
          </span>
        </div>
        <span
          className="text-[10px] font-mono px-1.5 py-0.5 rounded shrink-0"
          style={
            wf.status === 'running'
              ? { color: 'var(--g-cyan)', background: 'var(--g-cyan-soft)' }
              : wf.status === 'error'
                ? { color: 'var(--g-red)', background: 'var(--g-red-soft)' }
                : { color: 'var(--g-green)', background: 'var(--g-green-soft)' }
          }
        >
          {wf.status.toUpperCase()}
        </span>
      </div>

      {wf.phases.length > 0 && (
        <div className="space-y-2">
          {wf.phases.map((ph, idx) => (
            <div key={`${ph.name}-${idx}`} className="pl-2.5 border-l-2 g-rule-2 space-y-1.5">
              <div className="flex items-center justify-between text-[11px] font-mono">
                <span className="g-cyan font-semibold">Phase: {ph.name}</span>
                <span className="g-ink-3 uppercase">{ph.status}</span>
              </div>
              {ph.agents.length > 0 && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">{ph.agents.map(renderAgentCard)}</div>
              )}
              {ph.logs.length > 0 && (
                <pre className="m-0 p-1.5 r-xs g-code text-[10px] font-mono g-ink-3 max-h-24 overflow-y-auto">
                  {ph.logs.join('\n')}
                </pre>
              )}
            </div>
          ))}
        </div>
      )}

      {wf.agents.length > 0 && wf.phases.length === 0 && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">{wf.agents.map(renderAgentCard)}</div>
      )}

      {wf.logs.length > 0 && (
        <div>
          <button
            type="button"
            onClick={() => setShowLogs((v) => !v)}
            className="g-ghost text-[10.5px] font-mono g-ink-3"
          >
            {showLogs ? '收起日志' : `查看工作流日志 (${wf.logs.length})`}
          </button>
          {showLogs && (
            <pre className="mt-1 p-2 r-xs g-code border g-rule text-[10.5px] font-mono g-ink-2 max-h-40 overflow-y-auto">
              {wf.logs.join('\n')}
            </pre>
          )}
        </div>
      )}

      {wf.output && (
        <pre className="m-0 p-2 r-xs g-code border g-rule text-[11px] font-mono g-ink-2 whitespace-pre-wrap break-words max-h-48 overflow-y-auto phone-scroll select-text">
          {wf.output}
        </pre>
      )}
    </div>
  );
};

const SwarmStepCard: React.FC<{
  tool: ToolCallItem;
  onOpenSwarm?: () => void;
}> = ({ tool, onOpenSwarm }) => {
  const rawIn = (tool.rawInput && typeof tool.rawInput === 'object' ? tool.rawInput : {}) as Record<string, unknown>;
  const actionLabel =
    tool.name === 'post_message'
      ? '发布子代理消息'
      : tool.name === 'read_board'
        ? '读取子代理看板'
        : tool.name === 'swarm_wait'
          ? '等待子代理唤醒'
          : `子代理 · ${String(rawIn.action || tool.target || '操作')}`;
  const detail = String(rawIn.text || rawIn.brief || tool.output || tool.target || '').slice(0, 260);

  return (
    <div className="my-1 r-sm border g-rule-2 g-card p-2.5 space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="prts-inv">子代理</span>
          <span className="text-[11.5px] font-mono g-ink-1 truncate">
            {actionLabel}
            {rawIn.name ? ` (@${String(rawIn.name)})` : ''}
          </span>
        </div>
        {onOpenSwarm && (
          <button
            type="button"
            onClick={onOpenSwarm}
            className="g-card g-press px-2.5 min-h-[34px] r-xs text-[10.5px] font-mono g-cyan shrink-0"
          >
            打开子代理面板 →
          </button>
        )}
      </div>
      {detail && <div className="text-[11px] font-mono g-ink-3 line-clamp-2 whitespace-pre-wrap">{detail}</div>}
    </div>
  );
};

const ThoughtSegmentRow: React.FC<{
  id: string;
  text: string;
  startedAt?: string;
  durationMs?: number;
  streaming?: boolean;
  open: boolean;
  onToggle: () => void;
}> = ({ text, startedAt, durationMs, streaming, open, onToggle }) => {
  const mountTsRef = useRef<number>(Date.now());
  const [liveMs, setLiveMs] = useState<number>(() => {
    if (durationMs && durationMs > 0) return durationMs;
    if (startedAt) {
      const parsed = Date.parse(startedAt);
      if (!Number.isNaN(parsed)) return Math.max(0, Date.now() - parsed);
    }
    return 0;
  });

  useEffect(() => {
    if (!streaming) return;
    const baseMs = startedAt && !Number.isNaN(Date.parse(startedAt)) ? Date.parse(startedAt) : mountTsRef.current;
    const timer = window.setInterval(() => {
      setLiveMs(Math.max(100, Date.now() - baseMs));
    }, 100);
    return () => window.clearInterval(timer);
  }, [streaming, startedAt]);

  const effectiveMs = streaming ? liveMs : durationMs || liveMs;

  return (
    <div>
      <button
        type="button"
        onClick={onToggle}
        className="g-ghost w-full py-1.5 px-2 flex items-center gap-2 text-left"
      >
        <span className={`g-chev ${open ? 'open' : ''} g-ink-4`}>
          <IconChevRight />
        </span>
        <span className="text-[9.5px] font-mono px-1 py-0.5 rounded bg-[var(--g-cyan-soft)] g-cyan shrink-0">
          THINK
        </span>
        <IconSpark className={streaming ? 'g-cyan' : 'g-ink-3'} />
        <span className="text-[11.5px] g-ink-2 truncate flex-1 font-mono">
          {streaming
            ? `思考中... ${formatElapsedSeconds(effectiveMs)}`
            : effectiveMs > 0
              ? `已思考 ${formatElapsedSeconds(effectiveMs)}`
              : '思考推理过程'}
        </span>
        {streaming ? (
          <span className="g-live-dot" />
        ) : (
          <span className="text-[10px] font-mono g-ink-4">OK</span>
        )}
      </button>
      <div className={`g-fold ${open ? 'open' : ''}`}>
        <div>
          <pre className="my-1 ml-4 p-2.5 r-sm g-code border g-rule text-[11px] font-mono g-ink-2 whitespace-pre-wrap break-words leading-relaxed overflow-x-auto max-h-64 phone-scroll select-text">
            {text.trim()}
          </pre>
        </div>
      </div>
    </div>
  );
};

interface CortexStepListProps {
  message: ChatMessage;
  sessionId?: string;
  hostId: string;
  serverUrl: string;
  token: string;
  defaultOpen: boolean;
  verbose?: boolean;
  verbosity?: 'low' | 'medium' | 'high';
  showThinking?: boolean;
  onOpenPreview?: (url: string) => void;
  onOpenFile?: (path: string) => void;
  onJumpSubagent?: (sessionId: string) => void;
  onReferenceSession?: (sessionId: string) => void;
  onOpenSwarm?: () => void;
}

type DisplayEntry =
  | {
      kind: 'thought';
      id: string;
      text: string;
      startedAt?: string;
      durationMs?: number;
      streaming?: boolean;
    }
  | {
      kind: 'tool';
      id: string;
      tool: ToolCallItem;
      stepNum: number;
    }
  | {
      kind: 'explore_group';
      id: string;
      tools: ToolCallItem[];
      startNum: number;
    }
  | {
      kind: 'subagent_group';
      id: string;
      tools: ToolCallItem[];
    }
  | {
      kind: 'compaction';
      id: string;
      info: CompactionStepInfo;
    };

export const CortexStepList: React.FC<CortexStepListProps> = ({
  message,
  sessionId,
  hostId,
  serverUrl,
  token,
  defaultOpen,
  verbose = false,
  verbosity: propVerbosity,
  showThinking = false,
  onOpenPreview,
  onOpenFile,
  onJumpSubagent,
  onReferenceSession,
  onOpenSwarm,
}) => {
  const effectiveVerbosity: 'low' | 'medium' | 'high' =
    verbose ? 'high' : propVerbosity || 'medium';

  const tools = message.tools || [];
  const hasError = tools.some((t) => t.status === 'error');
  const [traceOpen, setTraceOpen] = useState(
    effectiveVerbosity === 'high' || showThinking || hasError || (effectiveVerbosity === 'medium' && defaultOpen),
  );
  const [openSteps, setOpenSteps] = useState<Set<string>>(new Set());

  const hasThinking = Boolean(
    (message.thinking && message.thinking.trim()) ||
      message.segments?.some((s) => s.kind === 'thought' && s.text.trim()),
  );
  const runningCount = tools.filter((t) => t.status === 'running').length;
  const isActivelyThinking = Boolean(message.streaming && !message.text && runningCount === 0 && hasThinking);

  // Build chronological interleaved entries with read/search & parallel-subagent grouping
  const displayEntries = useMemo<DisplayEntry[]>(() => {
    const rawList: Array<
      | { kind: 'thought'; id: string; text: string; startedAt?: string; durationMs?: number; streaming?: boolean }
      | { kind: 'tool'; tool: ToolCallItem }
      | { kind: 'compaction'; id: string; info: CompactionStepInfo }
    > = [];

    const toolById = new Map<string, ToolCallItem>();
    for (const t of tools) toolById.set(t.id, t);

    if (message.segments && message.segments.length > 0) {
      const seenTools = new Set<string>();
      for (const seg of message.segments) {
        if (seg.kind === 'thought' && seg.text.trim()) {
          rawList.push({
            kind: 'thought',
            id: seg.id,
            text: seg.text,
            startedAt: seg.startedAt,
            durationMs: seg.durationMs,
            streaming: seg.streaming,
          });
        } else if (seg.kind === 'tool') {
          const t = toolById.get(seg.toolCallId);
          if (t && !seenTools.has(t.id)) {
            seenTools.add(t.id);
            rawList.push({ kind: 'tool', tool: t });
          }
        } else if (seg.kind === 'compaction') {
          rawList.push({ kind: 'compaction', id: seg.id, info: seg.info });
        }
      }
      for (const t of tools) {
        if (!seenTools.has(t.id)) rawList.push({ kind: 'tool', tool: t });
      }
    } else {
      if (message.thinking && message.thinking.trim()) {
        rawList.push({
          kind: 'thought',
          id: `${message.id}-think`,
          text: message.thinking,
          durationMs: message.thoughtDurationMs,
          streaming: isActivelyThinking,
        });
      }
      for (const t of tools) {
        rawList.push({ kind: 'tool', tool: t });
      }
      if (message.compactionInfo) {
        rawList.push({
          kind: 'compaction',
          id: `${message.id}-compact`,
          info: message.compactionInfo,
        });
      }
    }

    // Group adjacent read/explore steps (in low/medium verbosity) and adjacent invokeSubagent steps (VER-08)
    const grouped: DisplayEntry[] = [];
    let stepNum = 1;
    let i = 0;

    while (i < rawList.length) {
      const cur = rawList[i];
      if (cur.kind === 'thought') {
        grouped.push(cur);
        stepNum += 1;
        i += 1;
        continue;
      }
      if (cur.kind === 'compaction') {
        grouped.push(cur);
        i += 1;
        continue;
      }

      const extKind = resolveExtendedStepKind(cur.tool);

      // 1. Consecutive parallel subagents grouping (VER-08)
      if (extKind === 'invokeSubagent') {
        const subBatch: ToolCallItem[] = [cur.tool];
        let j = i + 1;
        while (j < rawList.length) {
          const nxt = rawList[j];
          if (nxt.kind === 'tool' && resolveExtendedStepKind(nxt.tool) === 'invokeSubagent') {
            subBatch.push(nxt.tool);
            j += 1;
          } else {
            break;
          }
        }
        if (subBatch.length >= 2 && effectiveVerbosity !== 'high') {
          grouped.push({
            kind: 'subagent_group',
            id: `subgrp-${subBatch[0].id}`,
            tools: subBatch,
          });
          stepNum += subBatch.length;
          i = j;
          continue;
        }
      }

      // 2. Consecutive read/search exploration grouping in medium/low verbosity (CHAT-20)
      if (effectiveVerbosity !== 'high' && READ_EXPLORE_KINDS.has(extKind) && cur.tool.status !== 'error') {
        const readBatch: ToolCallItem[] = [cur.tool];
        let j = i + 1;
        while (j < rawList.length) {
          const nxt = rawList[j];
          if (
            nxt.kind === 'tool' &&
            READ_EXPLORE_KINDS.has(resolveExtendedStepKind(nxt.tool)) &&
            nxt.tool.status !== 'error'
          ) {
            readBatch.push(nxt.tool);
            j += 1;
          } else {
            break;
          }
        }
        if (readBatch.length >= 2) {
          grouped.push({
            kind: 'explore_group',
            id: `expgrp-${readBatch[0].id}`,
            tools: readBatch,
            startNum: stepNum,
          });
          stepNum += readBatch.length;
          i = j;
          continue;
        }
      }

      grouped.push({
        kind: 'tool',
        id: cur.tool.id,
        tool: cur.tool,
        stepNum,
      });
      stepNum += 1;
      i += 1;
    }

    return grouped;
  }, [message, tools, effectiveVerbosity, isActivelyThinking]);

  const stepCount = tools.length + (hasThinking ? 1 : 0);

  const toggleStep = (id: string) => {
    setOpenSteps((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  if (
    stepCount === 0 &&
    !message.thoughtDurationMs &&
    !message.durationMs &&
    !message.compactionInfo &&
    (!message.mcpAppCards || message.mcpAppCards.length === 0)
  ) {
    return null;
  }

  return (
    <div className="mb-2 space-y-1.5">
      {message.compactionInfo && !message.segments?.some((s) => s.kind === 'compaction') && (
        <CompactionStepBanner info={message.compactionInfo} />
      )}

      {stepCount > 0 && (
        <div>
          <button
            type="button"
            aria-expanded={traceOpen}
            onClick={() => setTraceOpen((v) => !v)}
            className="g-card g-press prts-corner-tri w-full py-1.5 px-2.5 r-sm flex items-center justify-between gap-2 text-left hover:border-[var(--g-cyan-ring)] min-w-0 overflow-hidden"
          >
            <div className="flex items-center gap-1.5 min-w-0 flex-1 overflow-hidden">
              <span className={`g-chev ${traceOpen ? 'open' : ''} g-cyan shrink-0`}>
                <IconChevRight />
              </span>
              <span className="prts-inv shrink-0">TRACE</span>
              <span className="text-[12px] g-ink-1 font-medium truncate">
                {isActivelyThinking ? '思考中' : hasThinking ? '已思考' : '执行轨迹'} · {stepCount} 步
              </span>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              {typeof message.thoughtDurationMs === 'number' && message.thoughtDurationMs > 0 && (
                <span className="hidden sm:inline-block text-[10px] font-mono px-1.5 py-0.5 r-xs bg-[var(--g-glass-card-2)] g-ink-2 tabular-nums">
                  思考 {formatElapsedSeconds(message.thoughtDurationMs)}
                </span>
              )}
              {typeof message.durationMs === 'number' && message.durationMs > 0 ? (
                <span className="text-[10px] font-mono px-1.5 py-0.5 r-xs bg-[var(--g-glass-card-2)] g-cyan tabular-nums">
                  {formatElapsedSeconds(message.durationMs)}
                </span>
              ) : (
                <span className="text-[10.5px] g-ink-3 font-mono whitespace-nowrap">
                  {runningCount > 0
                    ? `进行中 ${runningCount}`
                    : tools.length > 0
                      ? `${tools.length} 工具`
                      : '推理'}
                </span>
              )}
              {(runningCount > 0 || isActivelyThinking) && <span className="g-live-dot shrink-0" />}
            </div>
          </button>

          <div className={`g-fold ${traceOpen ? 'open' : ''}`}>
            <div>
              <div className="mt-1.5 ml-2.5 pl-2.5 border-l g-rule-2 space-y-1">
                {displayEntries.map((entry) => {
                  if (entry.kind === 'thought') {
                    const isOpen =
                      openSteps.has(entry.id) || showThinking || effectiveVerbosity === 'high';
                    return (
                      <ThoughtSegmentRow
                        key={entry.id}
                        id={entry.id}
                        text={entry.text}
                        startedAt={entry.startedAt}
                        durationMs={entry.durationMs}
                        streaming={entry.streaming}
                        open={isOpen}
                        onToggle={() => toggleStep(entry.id)}
                      />
                    );
                  }

                  if (entry.kind === 'compaction') {
                    return <CompactionStepBanner key={entry.id} info={entry.info} />;
                  }

                  if (entry.kind === 'explore_group') {
                    const grpOpen = openSteps.has(entry.id);
                    const grpRunning = entry.tools.some((t) => t.status === 'running');
                    const sampleTargets = entry.tools
                      .map((t) => (t.target ? workspaceBaseName(t.target) : t.name))
                      .filter(Boolean)
                      .slice(0, 3)
                      .join(', ');
                    return (
                      <div key={entry.id}>
                        <button
                          type="button"
                          onClick={() => toggleStep(entry.id)}
                          className="g-ghost w-full py-1.5 px-2 flex items-center gap-1.5 text-left"
                        >
                          <span className={`g-chev ${grpOpen ? 'open' : ''} g-ink-4`}>
                            <IconChevRight />
                          </span>
                          <span className="text-[9px] font-mono px-1 py-0.5 rounded bg-[var(--g-glass-card-2)] g-ink-2 shrink-0">
                            EXPLORE
                          </span>
                          <IconSearch className="w-3.5 h-3.5 g-cyan shrink-0" />
                          <span className="text-[11.5px] font-mono g-ink-2 truncate flex-1">
                            已探索 {entry.tools.length} 个文件/检索
                            {sampleTargets ? ` · ${sampleTargets}` : ''}
                          </span>
                          {grpRunning ? (
                            <span className="g-live-dot" />
                          ) : (
                            <span className="text-[10px] font-mono g-ink-4">OK</span>
                          )}
                        </button>
                        {grpOpen && (
                          <div className="ml-3 pl-2 border-l g-rule space-y-1">
                            {entry.tools.map((t, idx) => (
                              <CortexStepItem
                                key={t.id}
                                tool={t}
                                sessionId={sessionId}
                                index={entry.startNum + idx}
                                expanded={openSteps.has(t.id)}
                                onToggle={() => toggleStep(t.id)}
                                hostId={hostId}
                                serverUrl={serverUrl}
                                token={token}
                                onOpenPreview={onOpenPreview}
                                onOpenFile={onOpenFile}
                                onJumpSubagent={onJumpSubagent}
                                onReferenceSession={onReferenceSession}
                                onOpenSwarm={onOpenSwarm}
                              />
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  }

                  if (entry.kind === 'subagent_group') {
                    const grpOpen = openSteps.has(entry.id);
                    const anyRunning = entry.tools.some(
                      (t) => t.status === 'running' || t.subagentStatus === 'working',
                    );
                    return (
                      <div key={entry.id} className="r-sm border g-rule g-card p-2 space-y-1.5">
                        <button
                          type="button"
                          onClick={() => toggleStep(entry.id)}
                          className="w-full flex items-center justify-between gap-2 text-left"
                        >
                          <span className="flex items-center gap-1.5 min-w-0">
                            <span className={`g-chev ${grpOpen ? 'open' : ''} g-cyan`}>
                              <IconChevRight />
                            </span>
                            <span className="prts-inv">子代理</span>
                            <span className="text-[12px] font-semibold g-ink-1 truncate">
                              {anyRunning
                                ? `正在启动 ${entry.tools.length} 个子代理...`
                                : `已启动 ${entry.tools.length} 个子代理`}
                            </span>
                          </span>
                          {anyRunning ? (
                            <span className="g-live-dot" />
                          ) : (
                            <span className="text-[10px] font-mono g-cyan">{entry.tools.length} 完成</span>
                          )}
                        </button>
                        {grpOpen && (
                          <div className="space-y-1.5 pt-1 border-t g-rule">
                            {entry.tools.map((t) => (
                              <SubagentStepCard
                                key={t.id}
                                tool={t}
                                onJumpSubagent={onJumpSubagent}
                                onReferenceSession={onReferenceSession}
                              />
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  }

                  return (
                    <CortexStepItem
                      key={entry.tool.id}
                      tool={entry.tool}
                      sessionId={sessionId}
                      index={entry.stepNum}
                      expanded={openSteps.has(entry.tool.id) || effectiveVerbosity === 'high'}
                      onToggle={() => toggleStep(entry.tool.id)}
                      hostId={hostId}
                      serverUrl={serverUrl}
                      token={token}
                      onOpenPreview={onOpenPreview}
                      onOpenFile={onOpenFile}
                      onJumpSubagent={onJumpSubagent}
                      onReferenceSession={onReferenceSession}
                      onOpenSwarm={onOpenSwarm}
                    />
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Render message-level SEP-1865 MCP App Cards if present */}
      {message.mcpAppCards &&
        message.mcpAppCards.map((card: McpAppCardInstance) => (
          <InlineMcpAppSlot
            key={card.id}
            binding={card.binding}
            hostId={hostId}
            sessionId={sessionId}
            title={card.title}
            toolInput={card.input}
            toolOutput={card.output}
          />
        ))}
    </div>
  );
};

interface CortexStepItemProps {
  tool: ToolCallItem;
  sessionId?: string;
  index: number;
  expanded: boolean;
  onToggle: () => void;
  hostId: string;
  serverUrl: string;
  token: string;
  onOpenPreview?: (url: string) => void;
  onOpenFile?: (path: string) => void;
  onJumpSubagent?: (sessionId: string) => void;
  onReferenceSession?: (sessionId: string) => void;
  onOpenSwarm?: () => void;
}

const EXTENDED_BADGES: Partial<Record<ExtendedCortexStepKind, string>> = {
  swarm: '子代理',
  runWorkflow: 'WORKFLOW',
  subagent: 'AGENT',
  workflow: 'WORKFLOW',
  todoWrite: 'TODO',
  goal: 'GOAL',
  planMode: 'PLAN',
  a2ui: 'A2UI',
  present: 'FILE',
  webFetch: 'FETCH',
  schedule: 'TIMER',
  manageTask: 'TASK',
  searchWeb: 'WEB',
  updateSteps: 'STEPS',
  updateFocus: 'FOCUS',
  compaction: 'COMPACT',
};

const CortexStepItem: React.FC<CortexStepItemProps> = ({
  tool,
  sessionId,
  index,
  expanded,
  onToggle,
  hostId,
  serverUrl,
  token,
  onOpenPreview,
  onOpenFile,
  onJumpSubagent,
  onReferenceSession,
  onOpenSwarm,
}) => {
  const summary = useMemo(() => formatCortexStepSummary(tool), [tool]);
  const extKind = useMemo(() => resolveExtendedStepKind(tool), [tool]);
  const [fullStepText, setFullStepText] = useState<string | null>(null);
  const [loadingFull, setLoadingFull] = useState(false);

  // Render dedicated interactive cards for subagent, workflow, schedule, swarm, compaction
  if (extKind === 'invokeSubagent') {
    return (
      <SubagentStepCard
        tool={tool}
        onJumpSubagent={onJumpSubagent}
        onReferenceSession={onReferenceSession}
      />
    );
  }
  if (extKind === 'runWorkflow') {
    return (
      <WorkflowStepCard
        tool={tool}
        onJumpSubagent={onJumpSubagent}
        onReferenceSession={onReferenceSession}
      />
    );
  }
  if (extKind === 'schedule') {
    return <ScheduleStepCard tool={tool} />;
  }
  if (extKind === 'swarm') {
    return <SwarmStepCard tool={tool} onOpenSwarm={onOpenSwarm} />;
  }

  const badge = EXTENDED_BADGES[extKind] || summary.badge;

  const Icon =
    extKind === 'compaction'
      ? IconClock
      : extKind === 'manageTask'
        ? IconPlay
        : extKind === 'searchWeb' || summary.category === 'browser'
          ? IconGlobe
          : summary.category === 'exec'
            ? IconTerm
            : summary.category === 'search'
              ? IconSearch
              : summary.category === 'agent'
                ? tool.mcpApp
                  ? IconPlugins
                  : IconSpark
                : IconFile;

  const elapsedMs = useMemo(() => {
    if (tool.startedAt && tool.completedAt) {
      const diff = Date.parse(tool.completedAt) - Date.parse(tool.startedAt);
      return diff > 0 ? diff : undefined;
    }
    return undefined;
  }, [tool.startedAt, tool.completedAt]);

  const rawDetail = useMemo(() => {
    if (fullStepText) return fullStepText;
    const parts: string[] = [];
    if (tool.cwd) parts.push(`cwd: ${tool.cwd}`);
    if (tool.target) parts.push(`target: ${tool.target}`);
    const serializedRawOut =
      tool.rawOutput !== undefined && tool.rawOutput !== null
        ? typeof tool.rawOutput === 'string'
          ? tool.rawOutput
          : JSON.stringify(tool.rawOutput, null, 2)
        : '';
    if (tool.output && serializedRawOut.length > tool.output.length + 20 && tool.output.length <= 160) {
      parts.push(serializedRawOut);
    } else if (tool.output) {
      parts.push(tool.output);
    } else if (serializedRawOut) {
      parts.push(serializedRawOut);
    } else if (tool.rawInput) {
      parts.push(typeof tool.rawInput === 'string' ? tool.rawInput : JSON.stringify(tool.rawInput, null, 2));
    }
    return parts.join('\n\n') || '(无输出)';
  }, [tool, fullStepText]);

  const isCleared = Boolean(tool.meta?.cleared);
  const isUrlTarget = /^https?:\/\//i.test(tool.target || '');
  const isFileStep =
    (summary.kind === 'viewFile' || summary.kind === 'codeAction') && Boolean(tool.target) && !isUrlTarget;

  const handleLoadFullStep = async () => {
    if (!sessionId || typeof tool.fullStepIndex !== 'number' || loadingFull) return;
    setLoadingFull(true);
    try {
      const res = await api.getFullTranscriptStep(sessionId, tool.fullStepIndex);
      if (res.found && res.content) {
        setFullStepText(res.content);
      }
    } finally {
      setLoadingFull(false);
    }
  };

  return (
    <div>
      <button
        type="button"
        onClick={onToggle}
        className="g-ghost w-full py-1.5 px-2 flex items-center gap-1.5 text-left"
      >
        <span className={`g-chev ${expanded ? 'open' : ''} g-ink-4`}>
          <IconChevRight />
        </span>
        <span className="text-[10px] font-mono tabular-nums g-ink-4 shrink-0">
          {String(index).padStart(2, '0')}
        </span>
        <span className="text-[9px] font-mono px-1 py-0.5 rounded bg-[var(--g-glass-card-2)] g-ink-2 shrink-0">
          {badge}
        </span>
        <span className={expanded || tool.status === 'running' ? 'g-cyan' : 'g-ink-3'}>
          <Icon />
        </span>
        <span
          className={`text-[11.5px] truncate flex-1 font-mono ${
            tool.status === 'canceled' ? 'g-ink-4 line-through' : 'g-ink-2'
          }`}
        >
          {summary.title}
        </span>

        {typeof tool.exitCode === 'number' && (
          <span
            className="text-[9.5px] font-mono px-1 rounded shrink-0"
            style={{
              color: tool.exitCode === 0 ? 'var(--g-green)' : 'var(--g-red)',
              background: tool.exitCode === 0 ? 'var(--g-green-soft)' : 'var(--g-red-soft)',
            }}
          >
            exit {tool.exitCode}
          </span>
        )}
        {elapsedMs && <span className="text-[10px] font-mono g-ink-4 shrink-0">{formatElapsedSeconds(elapsedMs)}</span>}

        {tool.status === 'running' ? (
          <span className="g-live-dot" />
        ) : tool.status === 'canceled' ? (
          <span className="text-[9.5px] font-mono px-1 rounded bg-[var(--g-glass-card-2)] g-ink-4">
            已取消
          </span>
        ) : isCleared ? (
          <span className="text-[9.5px] font-mono px-1 rounded bg-[var(--g-glass-card-2)] g-ink-4">
            CLEARED
          </span>
        ) : tool.status === 'error' ? (
          <span className="text-[10px] font-mono" style={{ color: 'var(--g-red)' }}>
            ERR
          </span>
        ) : (
          <span className="text-[10px] font-mono g-ink-4">OK</span>
        )}
      </button>

      <div className={`g-fold ${expanded ? 'open' : ''}`}>
        <div className="min-w-0 overflow-hidden">
          <div className="my-1 ml-4 space-y-1.5 min-w-0">
            {(isFileStep || isUrlTarget || tool.locations?.length) && (
              <div className="flex flex-wrap gap-1.5 min-w-0 max-w-full">
                {isFileStep && onOpenFile && (
                  <button
                    type="button"
                    title={tool.target}
                    onClick={() => {
                      const loc = tool.locations?.[0];
                      const range =
                        loc?.line ? `#L${loc.line}${loc.endLine ? `-${loc.endLine}` : ''}` : '';
                      onOpenFile(`${tool.target}${range}`);
                    }}
                    className="g-card px-2 py-0.5 r-xs text-[10.5px] font-mono g-cyan hover:border-[var(--g-cyan)] min-w-0 max-w-full overflow-hidden text-ellipsis whitespace-nowrap block text-left"
                  >
                    打开文件: {tool.target}
                  </button>
                )}
                {isUrlTarget && onOpenPreview && (
                  <button
                    type="button"
                    title={tool.target}
                    onClick={() => onOpenPreview(tool.target)}
                    className="g-card px-2 py-0.5 r-xs text-[10.5px] font-mono g-cyan hover:border-[var(--g-cyan)] min-w-0 max-w-full overflow-hidden text-ellipsis whitespace-nowrap block text-left"
                  >
                    预览网页: {tool.target}
                  </button>
                )}
              </div>
            )}

            {tool.mcpApp && (
              <InlineMcpAppSlot
                binding={tool.mcpApp}
                hostId={hostId}
                sessionId={sessionId}
                toolInput={tool.rawInput}
                toolOutput={tool.rawOutput ?? tool.output}
              />
            )}

            {tool.mediaPaths && tool.mediaPaths.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {tool.mediaPaths.map((mp, idx) => (
                  <img
                    key={`${mp}-${idx}`}
                    src={buildMediaUrl(serverUrl, token, hostId, mp)}
                    alt={`step-media-${idx + 1}`}
                    className="max-h-36 r-sm border g-rule-2 object-contain"
                  />
                ))}
              </div>
            )}

            {tool.sources && tool.sources.length > 0 && (
              <SourcesCitationList sources={tool.sources} onOpenPreview={onOpenPreview} />
            )}

            {tool.diff ? (
              <WordDiffViewer diff={tool.diff} />
            ) : (
              <pre className="p-2.5 r-sm g-code border g-rule text-[11px] font-mono g-ink-2 whitespace-pre-wrap break-words leading-relaxed overflow-x-auto max-h-64 phone-scroll select-text">
                {rawDetail}
              </pre>
            )}

            {tool.truncated && typeof tool.fullStepIndex === 'number' && sessionId && !fullStepText && (
              <button
                type="button"
                disabled={loadingFull}
                onClick={() => void handleLoadFullStep()}
                className="g-card px-2.5 py-1 r-xs text-[10.5px] font-mono g-cyan"
              >
                {loadingFull ? '正在读取完整步骤输出...' : '加载完整未截断输出'}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
