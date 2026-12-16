import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useAppStore } from '../store';
import type { SideQuestionThread, ToolCallItem } from '../types';
import { copyToClipboard, formatCompactModelLabel, formatThoughtLevelLabel } from '../utils';
import { ResponsiveSheet } from './ui/ResponsiveSheet';
import {
  IconCheck,
  IconChevRight,
  IconClose,
  IconCopy,
  IconMessage,
  IconSend,
  IconSpark,
  IconStop,
  IconTerm,
  IconTrash,
} from './Icons';
import { MarkdownBlock } from './MarkdownBlock';

interface SideQuestionPanelProps {
  sessionId: string;
  hostId: string;
  threads: SideQuestionThread[];
  open: boolean;
  initialQuote?: string;
  anchorMessageId?: string;
  onClose: () => void;
}

const SideToolTrail: React.FC<{ tools?: ToolCallItem[] }> = ({ tools }) => {
  const [expanded, setExpanded] = useState(false);
  if (!tools || tools.length === 0) return null;
  const running = tools.filter((t) => t.status === 'running').length;

  return (
    <div className="r-xs border g-rule g-card-2 overflow-hidden">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="w-full px-2 py-1 flex items-center justify-between gap-2 text-[10.5px] font-mono g-ink-2 text-left"
      >
        <span className="flex items-center gap-1.5 min-w-0">
          <span className={`g-chev ${expanded ? 'open' : ''} g-ink-4`}>
            <IconChevRight />
          </span>
          <IconTerm className="w-3 h-3 g-cyan shrink-0" />
          <span>
            Called {tools.length} tool{tools.length > 1 ? 's' : ''}
            {running > 0 ? ` (${running} running)` : ''}
          </span>
        </span>
        {running > 0 && <span className="g-live-dot" />}
      </button>
      {expanded && (
        <div className="px-2 pb-1.5 pt-1 border-t g-rule max-h-40 overflow-y-auto phone-scroll space-y-1">
          {tools.map((tool) => (
            <div key={tool.id} className="text-[10.5px] font-mono space-y-0.5">
              <div className="flex items-center justify-between gap-1.5">
                <span className="g-ink-1 truncate">
                  {tool.name}
                  {tool.target ? ` · ${tool.target}` : ''}
                </span>
                <span
                  className={
                    tool.status === 'error'
                      ? 'text-rose-400'
                      : tool.status === 'running'
                        ? 'g-cyan'
                        : 'g-ink-4'
                  }
                >
                  {tool.status.toUpperCase()}
                </span>
              </div>
              {tool.output && (
                <pre className="m-0 p-1.5 rounded g-code text-[10px] g-ink-3 whitespace-pre-wrap break-words max-h-20 overflow-y-auto">
                  {tool.output.slice(0, 600)}
                </pre>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export const SideQuestionPanel: React.FC<SideQuestionPanelProps> = ({
  sessionId,
  hostId,
  threads,
  open,
  initialQuote = '',
  anchorMessageId,
  onClose,
}) => {
  const {
    conn,
    activeSession,
    draftModel,
    draftThoughtLevel,
    askSideQuestion,
    cancelSideQuestion,
    deleteSideQuestion,
    insertIntoComposer,
    showToast,
  } = useAppStore();
  const [question, setQuestion] = useState('');
  const [followUpText, setFollowUpText] = useState<Record<string, string>>({});
  const [openThoughts, setOpenThoughts] = useState<Record<string, boolean>>({});
  const [copiedThreadId, setCopiedThreadId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [cancelingIds, setCancelingIds] = useState<Record<string, boolean>>({});
  const cancelInFlightRef = useRef<Set<string>>(new Set());

  const inheritedModel = activeSession?.model || draftModel;
  const inheritedEffort = activeSession?.thoughtLevel || draftThoughtLevel;

  const handleCancelThread = useCallback(
    async (threadId: string) => {
      if (cancelInFlightRef.current.has(threadId)) return;
      cancelInFlightRef.current.add(threadId);
      setCancelingIds((prev) => ({ ...prev, [threadId]: true }));
      try {
        await cancelSideQuestion(sessionId, threadId);
      } finally {
        cancelInFlightRef.current.delete(threadId);
        setCancelingIds((prev) => {
          if (!(threadId in prev)) return prev;
          const next = { ...prev };
          delete next[threadId];
          return next;
        });
      }
    },
    [cancelSideQuestion, sessionId],
  );

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        const runningThread = threads.find((t) => t.status === 'running');
        if (runningThread) {
          e.preventDefault();
          e.stopPropagation();
          void handleCancelThread(runningThread.id);
        } else {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, threads, handleCancelThread, onClose]);

  if (!open) return null;

  const handleAsk = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = question.trim();
    if (!q || submitting) return;
    setSubmitting(true);
    setQuestion('');
    try {
      await askSideQuestion(sessionId, {
        question: q,
        anchorMessageId,
        anchorQuote: initialQuote || undefined,
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleFollowUp = async (threadId: string) => {
    const q = (followUpText[threadId] || '').trim();
    if (!q || submitting) return;
    setSubmitting(true);
    setFollowUpText((prev) => ({ ...prev, [threadId]: '' }));
    try {
      await askSideQuestion(sessionId, { question: q, threadId });
    } finally {
      setSubmitting(false);
    }
  };

  const handleCopyAnswer = async (th: SideQuestionThread) => {
    const lastFollowUp = th.followUps && th.followUps.length > 0 ? th.followUps[th.followUps.length - 1].a : '';
    const textToCopy = lastFollowUp || th.answer || '';
    if (!textToCopy) return;
    if (await copyToClipboard(textToCopy)) {
      setCopiedThreadId(th.id);
      showToast('已复制旁白回答');
      window.setTimeout(() => setCopiedThreadId(null), 1400);
    }
  };

  return (
    <ResponsiveSheet
      open={open}
      onClose={onClose}
      detent="tall"
      desktopVariant="side"
      maxWidthClass="lg:max-w-[460px]"
      stripe="cyan"
      ariaLabel="旁白追问"
    >
      <div className="prts-halftone px-4 py-2.5 border-b g-rule flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 min-w-0 relative z-10">
            <span className="prts-inv">旁白</span>
            <span className="text-[13.5px] font-semibold g-ink-1 truncate">旁白追问 (继承主会话上下文)</span>
            {inheritedModel && (
              <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[var(--g-glass-card-2)] g-cyan shrink-0">
                {formatCompactModelLabel(inheritedModel)}
                {inheritedEffort ? ` · ${formatThoughtLevelLabel(inheritedEffort)}` : ''}
              </span>
            )}
          </div>
          <button
            type="button"
            aria-label="关闭旁白追问面板"
            onClick={onClose}
            className="g-ghost w-8 h-8 flex items-center justify-center relative z-10"
          >
            <IconClose />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto phone-scroll p-3.5 space-y-3">
          {initialQuote && (
            <div className="g-card r-sm p-2.5 border-l-2 border-l-[var(--g-cyan)] text-[11.5px] g-ink-2">
              <div className="text-[10px] font-mono g-ink-4 mb-0.5">选中引用片段</div>
              <div className="line-clamp-4 whitespace-pre-wrap">{initialQuote}</div>
            </div>
          )}

          {threads.length === 0 ? (
            <div className="py-6 text-center text-[12px] g-ink-3 space-y-1">
              <IconMessage className="w-5 h-5 mx-auto g-cyan opacity-75" />
              <div>基于当前主对话上下文创建临时旁白线程并旁路回答，不写入主对话记录，也不会打断正在运行的主对话。</div>
            </div>
          ) : (
            threads.map((th) => {
              const isRunning = th.status === 'running';
              const isCanceling = Boolean(cancelingIds[th.id]);
              const thoughtOpen = Boolean(openThoughts[th.id]);
              return (
                <div key={th.id} className="g-card r-sm p-3 space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="text-[12.5px] font-semibold g-ink-1">{th.question}</div>
                      {th.model && (
                        <div className="text-[10px] font-mono g-ink-4">
                          {formatCompactModelLabel(th.model)}
                          {th.thoughtLevel ? ` · ${formatThoughtLevelLabel(th.thoughtLevel)}` : ''}
                          {th.status === 'canceled' ? ' · 已中止' : th.status === 'error' ? ' · 异常' : ''}
                        </div>
                      )}
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      {isRunning && (
                        <button
                          type="button"
                          disabled={isCanceling}
                          onClick={() => void handleCancelThread(th.id)}
                          aria-label="中止旁白追问"
                          className="px-2 h-6 r-xs text-[10px] font-mono text-white flex items-center gap-1 disabled:opacity-50"
                          style={{ background: 'var(--g-red)' }}
                        >
                          {isCanceling ? (
                            <span className="g-live-dot" />
                          ) : (
                            <IconStop className="w-2.5 h-2.5" />
                          )}
                          <span>{isCanceling ? '中止中...' : '中止'}</span>
                        </button>
                      )}
                      {th.answer && (
                        <button
                          type="button"
                          onClick={() => void handleCopyAnswer(th)}
                          title="复制回答"
                          aria-label="复制旁白回答"
                          className="g-ghost h-6 px-1.5 flex items-center gap-1 text-[10.5px] font-mono g-ink-2"
                        >
                          {copiedThreadId === th.id ? (
                            <IconCheck className="w-3 h-3 g-cyan" />
                          ) : (
                            <IconCopy className="w-3 h-3" />
                          )}
                          <span>{copiedThreadId === th.id ? '已复制' : '复制'}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        aria-label="删除旁白线程"
                        onClick={() => void deleteSideQuestion(sessionId, th.id)}
                        className="g-ghost w-6 h-6 flex items-center justify-center g-ink-3"
                      >
                        <IconTrash className="w-3 h-3" />
                      </button>
                    </div>
                  </div>

                  {th.anchorQuote && (
                    <div className="text-[11px] font-mono g-ink-3 border-l-2 g-rule-2 pl-2 line-clamp-2">
                      {th.anchorQuote}
                    </div>
                  )}

                  {th.thinking && (
                    <div>
                      <button
                        type="button"
                        onClick={() => setOpenThoughts((p) => ({ ...p, [th.id]: !p[th.id] }))}
                        className="g-ghost px-1.5 py-0.5 text-[10.5px] font-mono g-ink-3 flex items-center gap-1"
                      >
                        <span className={`g-chev ${thoughtOpen ? 'open' : ''}`}>
                          <IconChevRight />
                        </span>
                        <IconSpark className="w-3 h-3 g-cyan" />
                        <span>{isRunning && !th.answer ? '正在思考推理...' : '查看推理过程'}</span>
                      </button>
                      {thoughtOpen && (
                        <pre className="mt-1 p-2 r-xs g-code border g-rule text-[10.5px] font-mono g-ink-3 whitespace-pre-wrap break-words max-h-36 overflow-y-auto phone-scroll">
                          {th.thinking}
                        </pre>
                      )}
                    </div>
                  )}

                  <SideToolTrail tools={th.tools} />

                  {th.answer ? (
                    <MarkdownBlock
                      text={th.answer}
                      hostId={hostId}
                      serverUrl={conn.serverUrl}
                      token={conn.token}
                      onCopied={(m) => showToast(m)}
                    />
                  ) : isRunning ? (
                    <div className="flex items-center gap-2 text-[11.5px] font-mono g-cyan">
                      <span className="g-live-dot" />
                      <span>正在流式推理响应...</span>
                    </div>
                  ) : th.status === 'canceled' ? (
                    <div className="text-[11.5px] font-mono g-ink-4">已手动中止旁白生成</div>
                  ) : (
                    <div className="text-[11.5px] font-mono text-rose-400">旁白请求未返回内容</div>
                  )}

                  {(th.followUps || []).map((fu, idx) => (
                    <div key={idx} className="pt-2 border-t g-rule space-y-1.5">
                      <div className="text-[12px] font-medium g-ink-1">追问：{fu.q}</div>
                      <SideToolTrail tools={fu.tools} />
                      <MarkdownBlock
                        text={fu.a}
                        hostId={hostId}
                        serverUrl={conn.serverUrl}
                        token={conn.token}
                        onCopied={(m) => showToast(m)}
                      />
                    </div>
                  ))}

                  {!isRunning && th.answer && (
                    <div className="pt-1.5 border-t g-rule flex items-center gap-2">
                      <input
                        type="text"
                        value={followUpText[th.id] || ''}
                        onChange={(e) => setFollowUpText((p) => ({ ...p, [th.id]: e.target.value }))}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            void handleFollowUp(th.id);
                          }
                        }}
                        placeholder="继续追问..."
                        className="flex-1 h-7 px-2 rounded bg-[var(--g-glass-card-2)] border g-rule text-[12px] g-ink-1 outline-none"
                      />
                      <button
                        type="button"
                        disabled={submitting || !(followUpText[th.id] || '').trim()}
                        onClick={() => void handleFollowUp(th.id)}
                        className="g-ghost h-7 px-2 text-[11px] font-mono g-cyan disabled:opacity-40"
                      >
                        追问
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          insertIntoComposer(`[旁白结论] ${th.answer}`);
                          showToast('已插入主对话输入框');
                          onClose();
                        }}
                        className="g-card h-7 px-2 r-xs text-[11px] font-mono g-cyan"
                      >
                        插入主对话
                      </button>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        <form onSubmit={(e) => void handleAsk(e)} className="p-3 border-t g-rule flex items-center gap-2 shrink-0">
          <input
            type="text"
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder="输入旁白追问 (按 Esc 中止运行中追问)..."
            className="flex-1 h-9 px-3 rounded-lg bg-[var(--g-glass-card)] border g-rule-2 text-[13px] g-ink-1 outline-none focus:border-[var(--g-cyan-ring)]"
          />
          <button
            type="submit"
            disabled={submitting || !question.trim()}
            aria-label="发送旁白提问"
            className="g-cta h-9 px-3.5 text-[12px] font-medium flex items-center gap-1 disabled:opacity-40"
          >
            <IconSend className="w-3.5 h-3.5" />
            <span>提问</span>
          </button>
        </form>
    </ResponsiveSheet>
  );
};
