import React, { useEffect, useMemo, useState } from 'react';
import { useAppStore } from '../store';
import type { FeedItem } from '../types';
import { formatRelativeTime, workspaceBaseName } from '../utils';
import { IconAlert, IconBell, IconCheck, IconClose, IconRestart, IconSend } from './Icons';
import { ResponsiveSheet } from './ui/ResponsiveSheet';

type FeedFilterKind = 'all' | 'approval' | 'question' | 'running' | 'completed' | 'error';

const FEEDS_DISMISSED_STORAGE_KEY = 'endlink.feeds.dismissed.v1';
const FEEDS_READ_STORAGE_KEY = 'endlink.feeds.read.v1';

function readStoredRecord(key: string): Record<string, boolean> {
  try {
    if (typeof sessionStorage === 'undefined') return {};
    const raw = sessionStorage.getItem(key);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (v) out[k] = true;
    }
    return out;
  } catch {
    return {};
  }
}

export const FeedsSheet: React.FC = () => {
  const {
    feeds,
    hosts,
    sessions,
    pendingApprovals,
    approvalDrafts,
    updateApprovalDraft,
    refreshFeeds,
    markSessionRead,
    markAllRead,
    setOverlay,
    setFocusedApprovalId,
    setFocusedQuestionId,
    selectSession,
    resolveApproval,
    sendPrompt,
    showToast,
  } = useAppStore();

  const [refreshing, setRefreshing] = useState(false);
  const [kindFilter, setKindFilter] = useState<FeedFilterKind>('all');
  const [hostFilterId, setHostFilterId] = useState<string>('all');
  const [dismissedIds, setDismissedIds] = useState<Record<string, boolean>>(() =>
    readStoredRecord(FEEDS_DISMISSED_STORAGE_KEY),
  );
  const [readIds, setReadIds] = useState<Record<string, boolean>>(() =>
    readStoredRecord(FEEDS_READ_STORAGE_KEY),
  );
  const [replyBySession, setReplyBySession] = useState<Record<string, string>>({});
  const [rejectFeedbackById, setRejectFeedbackById] = useState<Record<string, string>>({});
  const [showRejectInputId, setShowRejectInputId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    void refreshFeeds();
  }, [refreshFeeds]);

  useEffect(() => {
    try {
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.setItem(FEEDS_DISMISSED_STORAGE_KEY, JSON.stringify(dismissedIds));
      }
    } catch {
      // sessionStorage may be unavailable (private mode / quota); keep in-memory only.
    }
  }, [dismissedIds]);

  useEffect(() => {
    try {
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.setItem(FEEDS_READ_STORAGE_KEY, JSON.stringify(readIds));
      }
    } catch {
      // ignore persistence failures
    }
  }, [readIds]);

  // Merge backend feeds with live session state (approvals, pending ask_question, turn errors, running, unread) (ECO-FEED-01)
  const allItems = useMemo<FeedItem[]>(() => {
    const map = new Map<string, FeedItem>();
    for (const f of feeds) {
      if (!f.dismissed && !dismissedIds[f.id]) {
        const isRead = Boolean(readIds[f.id] || readIds[f.sessionId]);
        map.set(f.id, isRead && f.unread ? { ...f, unread: false } : f);
      }
    }

    for (const s of sessions) {
      if (s.archived) continue;
      const approval = pendingApprovals.find((a) => a.state === 'pending' && a.sessionId === s.id);
      const lastMsg = s.messages[s.messages.length - 1];
      const pendingQ =
        lastMsg?.askQuestion && lastMsg.askQuestion.state === 'pending'
          ? lastMsg.askQuestion
          : s.messages.find((m) => m.askQuestion?.state === 'pending')?.askQuestion;
      const errNotice = s.errorNotice || lastMsg?.errorNotice;

      const done =
        s.plan?.filter((p) => p.status === 'completed' || p.status === 'done').length || 0;
      const total = s.plan?.length || 0;

      if (approval) {
        const id = `appr-${approval.id}`;
        if (!dismissedIds[id] && !Array.from(map.values()).some((x) => x.approval?.id === approval.id)) {
          map.set(id, {
            id,
            sessionId: s.id,
            hostId: s.hostId,
            hostName: s.hostName,
            sessionTitle: s.title,
            workspace: s.workspace,
            kind: 'approval',
            summary: approval.command || approval.title,
            planProgress: total > 0 ? { done, total } : undefined,
            approval,
            unread: !readIds[id],
            updatedAt: approval.createdAt || s.updatedAt,
          });
        }
      } else if (pendingQ) {
        const id = `q-${pendingQ.id}`;
        if (!dismissedIds[id] && !Array.from(map.values()).some((x) => x.askQuestion?.id === pendingQ.id)) {
          map.set(id, {
            id,
            sessionId: s.id,
            hostId: s.hostId,
            hostName: s.hostName,
            sessionTitle: s.title,
            workspace: s.workspace,
            kind: 'question',
            summary: pendingQ.prompt || pendingQ.question || '等待回答结构化问题',
            planProgress: total > 0 ? { done, total } : undefined,
            askQuestion: pendingQ,
            unread: !readIds[id],
            updatedAt: s.updatedAt,
          });
        }
      } else if (errNotice) {
        const id = `err-${s.id}-${errNotice.createdAt || errNotice.kind}`;
        if (!dismissedIds[id] && !Array.from(map.values()).some((x) => x.sessionId === s.id && x.kind === 'error')) {
          map.set(id, {
            id,
            sessionId: s.id,
            hostId: s.hostId,
            hostName: s.hostName,
            sessionTitle: s.title,
            workspace: s.workspace,
            kind: 'error',
            summary: `${errNotice.title}: ${errNotice.message}`,
            errorNotice: errNotice,
            unread: Boolean(s.unread) && !readIds[id] && !readIds[s.id],
            updatedAt: errNotice.createdAt || s.updatedAt,
          });
        }
      } else if (s.status === 'running' || s.unread) {
        const id = `synth-${s.id}`;
        if (!dismissedIds[id] && !Array.from(map.values()).some((x) => x.sessionId === s.id)) {
          map.set(id, {
            id,
            sessionId: s.id,
            hostId: s.hostId,
            hostName: s.hostName,
            sessionTitle: s.title,
            workspace: s.workspace,
            kind: s.status === 'running' ? 'running' : 'completed',
            summary: s.focus || lastMsg?.text?.slice(0, 160) || '会话状态已更新',
            planProgress: total > 0 ? { done, total } : undefined,
            unread: Boolean(s.unread) && !readIds[id] && !readIds[s.id],
            updatedAt: s.updatedAt,
          });
        }
      }
    }

    const rank: Record<FeedItem['kind'], number> = {
      approval: 0,
      question: 1,
      error: 2,
      running: 3,
      completed: 4,
    };

    return Array.from(map.values()).sort((a, b) => {
      if (rank[a.kind] !== rank[b.kind]) return rank[a.kind] - rank[b.kind];
      return (Date.parse(b.updatedAt || '0') || 0) - (Date.parse(a.updatedAt || '0') || 0);
    });
  }, [feeds, sessions, pendingApprovals, dismissedIds, readIds]);

  const items = useMemo(() => {
    return allItems.filter((item) => {
      if (kindFilter !== 'all' && item.kind !== kindFilter) return false;
      if (hostFilterId !== 'all' && item.hostId !== hostFilterId) return false;
      return true;
    });
  }, [allItems, kindFilter, hostFilterId]);

  const counts = useMemo(() => {
    const c = { approval: 0, question: 0, running: 0, completed: 0, error: 0 };
    for (const it of allItems) {
      c[it.kind] = (c[it.kind] || 0) + 1;
    }
    return c;
  }, [allItems]);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await refreshFeeds();
    } finally {
      setRefreshing(false);
    }
  };

  const handleInlineReply = async (sessionId: string) => {
    const text = (replyBySession[sessionId] || '').trim();
    if (!text) return;
    setBusyId(sessionId);
    try {
      await sendPrompt(sessionId, text);
      setReplyBySession((prev) => ({ ...prev, [sessionId]: '' }));
      showToast('已发送快速回复');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '发送快速回复失败', 'error');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <ResponsiveSheet
      open
      onClose={() => setOverlay(null)}
      detent="tall"
      desktopVariant="modal"
      maxWidthClass="lg:max-w-[780px]"
      stripe="cyan"
      ariaLabel="收件箱与动态"
    >
        <div className="prts-halftone px-4 py-2.5 border-b g-rule flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 relative z-10 min-w-0">
            <span className="prts-inv shrink-0">INBOX</span>
            <span className="text-[14px] font-semibold g-ink-1 truncate">收件箱与动态 ({items.length})</span>
          </div>
          <div className="flex items-center gap-1 relative z-10 shrink-0">
            <button
              type="button"
              onClick={() =>
                void markAllRead(hostFilterId !== 'all' ? hostFilterId : undefined).catch(() => {})
              }
              className="g-ghost px-2.5 h-8 text-[11.5px] font-mono g-cyan flex items-center gap-1"
            >
              <IconCheck className="w-3.5 h-3.5" />
              <span>全部已读</span>
            </button>
            <button
              type="button"
              onClick={() => void handleRefresh()}
              aria-label="刷新收件箱"
              className="g-ghost w-9 h-9 flex items-center justify-center"
            >
              <IconRestart className={refreshing ? 'animate-spin g-cyan' : ''} />
            </button>
            <button
              type="button"
              onClick={() => setOverlay(null)}
              aria-label="关闭收件箱面板"
              className="g-ghost w-9 h-9 flex items-center justify-center"
            >
              <IconClose />
            </button>
          </div>
        </div>

        {/* Category & Host Filter Strip (ECO-FEED-01) */}
        <div className="px-3.5 py-2 border-b g-rule flex flex-wrap items-center gap-1.5 shrink-0">
          {(
            [
              ['all', `全部 ${allItems.length}`],
              ['approval', `审批 ${counts.approval}`],
              ['question', `提问 ${counts.question}`],
              ['running', `运行中 ${counts.running}`],
              ['completed', `完成 ${counts.completed}`],
              ['error', `异常 ${counts.error}`],
            ] as Array<[FeedFilterKind, string]>
          ).map(([k, lbl]) => (
            <button
              key={k}
              type="button"
              onClick={() => setKindFilter(k)}
              className={`h-6 px-2 rounded-full text-[10.5px] font-mono border shrink-0 whitespace-nowrap transition ${
                kindFilter === k
                  ? 'border-[var(--g-cyan-ring)] bg-[var(--g-cyan-soft)] g-cyan font-semibold'
                  : 'border-[var(--g-rule)] g-ink-3'
              }`}
            >
              {lbl}
            </button>
          ))}
          {hosts.length > 1 && (
            <select
              aria-label="筛选收件箱主机"
              value={hostFilterId}
              onChange={(e) => setHostFilterId(e.target.value)}
              className="ml-auto h-6 px-1.5 rounded bg-[var(--g-glass-card)] border g-rule text-[10.5px] font-mono g-ink-1 shrink-0"
            >
              <option value="all">全部主机</option>
              {hosts.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.name}
                </option>
              ))}
            </select>
          )}
        </div>

        <div className="flex-1 overflow-y-auto phone-scroll p-3.5 space-y-2.5">
          {items.length === 0 ? (
            <div className="py-12 text-center space-y-2">
              <IconBell className="w-6 h-6 mx-auto g-ink-4" />
              <div className="text-[12.5px] g-ink-3">暂无匹配的审批、提问、异常或运行动态</div>
            </div>
          ) : (
            items.map((item) => {
              const appr = item.approval;
              const draft = appr ? approvalDrafts[appr.id] : undefined;
              const scopeVal =
                appr ? draft?.editedScope ?? appr.editedScope ?? appr.suggestedScope ?? '' : '';
              const allowOptions =
                appr?.options?.filter((o) => {
                  if (appr.forceAsk && /always/i.test(o.kind)) return false;
                  return /allow/i.test(o.kind);
                }) || [];

              return (
                <div
                  key={item.id}
                  className="g-card prts-corner-tri r-sm p-3 space-y-2"
                  style={
                    item.kind === 'approval' || item.kind === 'question'
                      ? { borderColor: 'var(--g-ochre)' }
                      : item.kind === 'error'
                        ? { borderColor: 'var(--g-red)' }
                        : item.kind === 'running'
                          ? { borderColor: 'var(--g-cyan-ring)' }
                          : undefined
                  }
                >
                  <div className="flex items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        if (appr) setFocusedApprovalId(appr.id);
                        if (item.askQuestion) setFocusedQuestionId(item.askQuestion.id);
                        setOverlay(null);
                        void selectSession(item.sessionId, true);
                      }}
                      className="flex items-center gap-1.5 min-w-0 flex-1 text-left"
                    >
                      <span
                        className={
                          item.kind === 'approval' || item.kind === 'question'
                            ? 'prts-warn-tag shrink-0'
                            : 'prts-inv shrink-0'
                        }
                        style={
                          item.kind === 'error'
                            ? { background: 'var(--g-red)', color: '#ffffff' }
                            : undefined
                        }
                      >
                        {item.kind === 'approval'
                          ? '审批'
                          : item.kind === 'question'
                            ? '提问'
                            : item.kind === 'running'
                              ? '运行'
                              : item.kind === 'error'
                                ? '异常'
                                : '完成'}
                      </span>
                      <span className="text-[13px] font-semibold g-ink-1 truncate">{item.sessionTitle}</span>
                    </button>
                    <div className="flex items-center gap-1 shrink-0">
                      <span className="text-[10.5px] font-mono g-ink-3 mr-1">
                        {formatRelativeTime(item.updatedAt)}
                      </span>
                      {item.unread && (
                        <button
                          type="button"
                          onClick={() => {
                            setReadIds((prev) => ({ ...prev, [item.id]: true, [item.sessionId]: true }));
                            void markSessionRead(item.sessionId).catch(() => {});
                          }}
                          className="g-ghost min-h-[32px] px-2 text-[11px] font-mono g-cyan hover:underline"
                        >
                          已读
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setDismissedIds((prev) => ({ ...prev, [item.id]: true }))}
                        title="忽略此动态"
                        className="g-ghost min-h-[32px] px-2 g-ink-3 hover:g-ink-1 text-[11px] font-mono"
                      >
                        忽略
                      </button>
                    </div>
                  </div>

                  <div className="text-[11px] font-mono g-ink-3 truncate">
                    {item.hostName} · {workspaceBaseName(item.workspace)}
                    {appr?.toolName ? ` · ${appr.toolName}` : ''}
                    {appr?.subagentTitle ? ` · 子代理:${appr.subagentTitle}` : ''}
                  </div>

                  <div className="text-[12px] g-ink-2 line-clamp-3 whitespace-pre-wrap break-words font-mono">
                    {item.summary}
                  </div>

                  {appr?.reason && (
                    <div className="text-[11px] g-ink-3">原因：{appr.reason}</div>
                  )}

                  {item.planProgress && item.planProgress.total > 0 && (
                    <div className="space-y-1">
                      <div className="flex justify-between text-[10px] font-mono g-ink-3">
                        <span>PLAN PROGRESS</span>
                        <span>
                          {item.planProgress.done}/{item.planProgress.total}
                        </span>
                      </div>
                      <div className="h-1 rounded-full bg-[var(--g-glass-card-2)] overflow-hidden">
                        <div
                          className="h-full bg-[var(--g-cyan)]"
                          style={{ width: `${Math.round((item.planProgress.done / item.planProgress.total) * 100)}%` }}
                        />
                      </div>
                    </div>
                  )}

                  {/* Granular Approval Options + Editable Scope + Reject Feedback (ECO-FEED-01, VER-06) */}
                  {appr && appr.state === 'pending' && (
                    <div className="space-y-1.5 pt-1">
                      {!appr.forceAsk && (appr.suggestedScope || allowOptions.some((o) => /always/i.test(o.kind))) && (
                        <div className="flex items-center gap-1.5 text-[10.5px] font-mono">
                          <span className="g-ink-3 shrink-0">授权范围:</span>
                          <input
                            type="text"
                            value={scopeVal}
                            onChange={(e) =>
                              updateApprovalDraft(appr.id, { editedScope: e.target.value })
                            }
                            placeholder="编辑命令前缀或路径匹配规则..."
                            className="flex-1 h-6 px-2 rounded bg-[var(--g-glass-card-2)] border g-rule text-[11px] font-mono g-ink-1 outline-none"
                          />
                        </div>
                      )}

                      <div className="flex flex-wrap items-center gap-1.5">
                        {allowOptions.length > 0 ? (
                          allowOptions.map((opt) => {
                            const isAlways = /always/i.test(opt.kind);
                            return (
                              <button
                                key={opt.optionId}
                                type="button"
                                onClick={() =>
                                  void resolveApproval(appr.id, 'allow', opt.optionId, {
                                    editedScope: isAlways && scopeVal.trim() ? scopeVal.trim() : undefined,
                                  })
                                }
                                className={`h-7 px-2.5 text-[11px] flex-1 min-w-[90px] ${
                                  isAlways
                                    ? 'g-card border-[var(--g-cyan-ring)] g-cyan font-bold'
                                    : 'g-cta font-medium'
                                }`}
                              >
                                {opt.name || (isAlways ? '始终允许' : '允许一次')}
                              </button>
                            );
                          })
                        ) : (
                          <>
                            <button
                              type="button"
                              onClick={() => void resolveApproval(appr.id, 'allow')}
                              className="g-cta h-7 px-3 text-[11.5px] font-medium flex-1"
                            >
                              允许执行
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            if (showRejectInputId === appr.id) {
                              void resolveApproval(appr.id, 'deny', undefined, {
                                feedback: (rejectFeedbackById[appr.id] || '').trim() || undefined,
                              });
                              setShowRejectInputId(null);
                            } else {
                              setShowRejectInputId(appr.id);
                            }
                          }}
                          className="g-press prts-cut h-7 px-3 text-[11.5px] font-medium text-white"
                          style={{ background: 'var(--g-red)' }}
                        >
                          {showRejectInputId === appr.id ? '确认拒绝' : '拒绝'}
                        </button>
                      </div>

                      {showRejectInputId === appr.id && (
                        <div className="flex items-center gap-1.5">
                          <input
                            type="text"
                            value={rejectFeedbackById[appr.id] || ''}
                            onChange={(e) =>
                              setRejectFeedbackById((prev) => ({ ...prev, [appr.id]: e.target.value }))
                            }
                            placeholder="拒绝原因或修正指示 (可选，留空直接拒绝)..."
                            className="flex-1 h-7 px-2 rounded bg-[var(--g-glass-card-2)] border g-rule text-[11.5px] g-ink-1 outline-none"
                          />
                          <button
                            type="button"
                            onClick={() => setShowRejectInputId(null)}
                            className="g-ghost h-7 px-2 text-[11px]"
                          >
                            取消
                          </button>
                        </div>
                      )}
                    </div>
                  )}

                  {/* Pending Structured AskQuestion CTA */}
                  {item.kind === 'question' && item.askQuestion && (
                    <div className="pt-1 flex items-center justify-between gap-2">
                      <span className="text-[10.5px] font-mono g-ink-3">
                        共 {item.askQuestion.questions?.length || 1} 题 ·{' '}
                        {item.askQuestion.questions?.length
                          ? item.askQuestion.questions.reduce(
                              (sum, q) => sum + (q.options?.length || 0),
                              0,
                            )
                          : item.askQuestion.options?.length || 0}{' '}
                        选项
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setFocusedQuestionId(item.askQuestion!.id);
                          setOverlay(null);
                          void selectSession(item.sessionId, true);
                        }}
                        className="g-cta h-7 px-3 text-[11px] font-medium"
                      >
                        前往回答问题 →
                      </button>
                    </div>
                  )}

                  {/* Error Notice Action Row */}
                  {item.kind === 'error' && item.errorNotice && (
                    <div className="pt-1 flex items-center justify-between gap-2 text-[11px]">
                      <span className="font-mono text-rose-400 flex items-center gap-1">
                        <IconAlert className="w-3.5 h-3.5" />
                        <span>{item.errorNotice.kind}</span>
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setOverlay(null);
                          void selectSession(item.sessionId, true);
                        }}
                        className="g-card h-7 px-2.5 r-xs text-[11px] font-mono g-cyan"
                      >
                        查看诊断与处理 →
                      </button>
                    </div>
                  )}

                  <div className="flex items-center gap-1.5 pt-1 border-t g-rule">
                    <input
                      type="text"
                      value={replyBySession[item.sessionId] || ''}
                      onChange={(e) => setReplyBySession((p) => ({ ...p, [item.sessionId]: e.target.value }))}
                      placeholder="快捷回复..."
                      className="flex-1 h-7 px-2 rounded bg-[var(--g-glass-card-2)] border g-rule text-[12px] g-ink-1 outline-none"
                    />
                    <button
                      type="button"
                      disabled={busyId === item.sessionId || !(replyBySession[item.sessionId] || '').trim()}
                      onClick={() => void handleInlineReply(item.sessionId)}
                      aria-label="快捷回复"
                      className="g-ghost h-7 px-2 g-cyan disabled:opacity-35"
                    >
                      <IconSend className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        if (appr) setFocusedApprovalId(appr.id);
                        if (item.askQuestion) setFocusedQuestionId(item.askQuestion.id);
                        setOverlay(null);
                        void selectSession(item.sessionId, true);
                      }}
                      className="g-card min-h-[34px] px-3 r-xs text-[11.5px] font-mono g-ink-2 shrink-0"
                    >
                      进入 →
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
    </ResponsiveSheet>
  );
};
