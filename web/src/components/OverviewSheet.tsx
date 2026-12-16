import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import { buildPlanProceedPrompt, formatCountdownRemaining } from '../parityHelpers';
import { useAppStore } from '../store';
import type { ArtifactSummary, BgTaskItem, GitStatusResult } from '../types';
import { formatRelativeTime, workspaceBaseName } from '../utils';
import { ResponsiveSheet } from './ui/ResponsiveSheet';
import {
  IconAt,
  IconClock,
  IconClose,
  IconFile,
  IconGit,
  IconLayers,
  IconPlay,
  IconRestart,
  IconSpark,
  IconStop,
  IconTerm,
} from './Icons';

export interface OverviewSheetProps {
  open?: boolean;
  onClose?: () => void;
}

interface SubagentOverviewEntry {
  id: string;
  rawId: string;
  role: string;
  model?: string;
  status: 'working' | 'blocked' | 'error' | 'done';
  updatedAt?: string;
}

export function OverviewSheet({ open = true, onClose }: OverviewSheetProps = {}) {
  const {
    hosts,
    sessions,
    activeSession,
    tasksBySession,
    reviewComments,
    clearReviewComments,
    setOverlay,
    openAuxPane,
    selectSession,
    insertIntoComposer,
    sendPrompt,
    refreshSessionTasks,
    sendSessionTaskInput,
    killSessionTask,
    showToast,
  } = useAppStore();

  const handleClose = useCallback(() => {
    if (onClose) onClose();
    else setOverlay(null);
  }, [onClose, setOverlay]);

  const hostId = activeSession?.hostId || hosts[0]?.id || 'local';
  const workspace = activeSession?.workspace || hosts[0]?.defaultWorkspaces?.[0] || '~';
  const sessionId = activeSession?.id || '';

  const [artifacts, setArtifacts] = useState<ArtifactSummary[]>([]);
  const [gitStatus, setGitStatus] = useState<GitStatusResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [expandedTaskLogs, setExpandedTaskLogs] = useState<Record<string, boolean>>({});
  const [taskInputs, setTaskInputs] = useState<Record<string, string>>({});
  const [nowMs, setNowMs] = useState(() => Date.now());

  const reloadOverviewData = useCallback(async () => {
    setLoading(true);
    try {
      await Promise.all([
        sessionId
          ? api
              .listSessionArtifacts(sessionId)
              .then((list) =>
                setArtifacts(
                  list.filter(
                    (a) =>
                      !/\.metadata\.json$/i.test(a.relPath || a.name) &&
                      a.userFacing !== false &&
                      a.metadata?.userFacing !== false,
                  ),
                ),
              )
              .catch(() => setArtifacts([]))
          : Promise.resolve(setArtifacts([])),
        workspace
          ? api
              .gitStatus(hostId, workspace)
              .then((st) => setGitStatus(st))
              .catch(() => setGitStatus(null))
          : Promise.resolve(setGitStatus(null)),
        sessionId ? refreshSessionTasks(sessionId).catch(() => []) : Promise.resolve([]),
      ]);
    } finally {
      setLoading(false);
    }
  }, [sessionId, hostId, workspace, refreshSessionTasks]);

  useEffect(() => {
    if (!open) return;
    void reloadOverviewData();
  }, [open, reloadOverviewData]);

  useEffect(() => {
    if (!open) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [open]);

  const subagents = useMemo<SubagentOverviewEntry[]>(() => {
    if (!activeSession) return [];
    const map = new Map<string, SubagentOverviewEntry>();

    // 1. Child sessions linked via parentConversationId
    for (const s of sessions) {
      if (
        s.id !== activeSession.id &&
        (s.parentConversationId === activeSession.rawId ||
          s.parentConversationId === activeSession.id ||
          (activeSession.rawId && s.rootConversationId === activeSession.rawId && (s.nestingDepth ?? 0) > 0))
      ) {
        const mappedStatus: SubagentOverviewEntry['status'] =
          s.status === 'running'
            ? 'working'
            : s.status === 'approval'
              ? 'blocked'
              : s.errorNotice
                ? 'error'
                : 'done';
        map.set(s.rawId || s.id, {
          id: s.id,
          rawId: s.rawId || s.id,
          role: s.agent || s.title || 'Subagent',
          model: s.model,
          status: mappedStatus,
          updatedAt: s.updatedAt,
        });
      }
    }

    // 2. Trajectory invoke_subagent tool steps
    for (const msg of activeSession.messages || []) {
      for (const tool of msg.tools || []) {
        if (tool.subagentSessionId || tool.stepKind === 'invokeSubagent') {
          const rawKey = tool.subagentSessionId || tool.id;
          const existing = map.get(rawKey);
          const status: SubagentOverviewEntry['status'] =
            tool.subagentStatus ||
            (tool.status === 'running' ? 'working' : tool.status === 'error' ? 'error' : 'done');
          map.set(rawKey, {
            id: existing?.id || tool.subagentSessionId || tool.id,
            rawId: rawKey,
            role: tool.subagentRole || existing?.role || tool.target || 'Subagent',
            model: tool.subagentModel || existing?.model,
            status: existing?.status === 'working' || existing?.status === 'blocked' ? existing.status : status,
            updatedAt: tool.completedAt || tool.startedAt || existing?.updatedAt,
          });
        }
      }
    }

    return Array.from(map.values());
  }, [activeSession, sessions]);

  const tasks: BgTaskItem[] = sessionId ? tasksBySession[sessionId] || [] : [];

  const diffTotals = useMemo(() => {
    let adds = 0;
    let dels = 0;
    for (const f of gitStatus?.files || []) {
      adds += f.adds || 0;
      dels += f.dels || 0;
    }
    return { adds, dels };
  }, [gitStatus]);

  if (!open) return null;

  return (
    <ResponsiveSheet
      open={open}
      onClose={handleClose}
      detent="tall"
      desktopVariant="modal"
      maxWidthClass="lg:max-w-[780px]"
      stripe="cyan"
      testId="overview-sheet"
      ariaLabel="会话全局总览"
    >
      <div className="prts-halftone px-4 py-2.5 border-b g-rule flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 min-w-0 relative z-10">
            <span className="prts-inv">OVERVIEW</span>
            <span className="text-[14px] font-semibold g-ink-1 truncate">
              会话全局总览 {activeSession ? `· ${activeSession.title}` : ''}
            </span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0 relative z-10">
            {reviewComments.length > 0 && (
              <span className="px-2 py-0.5 rounded-full text-[10.5px] font-mono bg-[var(--g-cyan-soft)] g-cyan">
                {reviewComments.length} 待发批注
              </span>
            )}
            <button
              type="button"
              onClick={() => void reloadOverviewData()}
              aria-label="刷新会话总览"
              className="g-ghost w-7 h-7 flex items-center justify-center g-ink-2"
            >
              <IconRestart className={loading ? 'animate-spin w-3.5 h-3.5' : 'w-3.5 h-3.5'} />
            </button>
            <button
              type="button"
              onClick={handleClose}
              aria-label="关闭会话总览面板"
              className="g-ghost w-8 h-8 flex items-center justify-center"
            >
              <IconClose />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto phone-scroll p-3.5 space-y-4">
          {/* 1. Session Artifacts (WB-ART-06) */}
          <section className="space-y-1.5">
            <div className="flex items-center justify-between text-[11px] font-mono g-ink-3">
              <span className="flex items-center gap-1.5">
                <IconFile className="w-3.5 h-3.5 g-cyan" />
                <span>会话制品 · Artifacts ({artifacts.length})</span>
              </span>
              {artifacts.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    handleClose();
                    openAuxPane('artifacts');
                  }}
                  className="g-cyan hover:underline"
                >
                  打开制品面板 →
                </button>
              )}
            </div>

            {artifacts.length === 0 ? (
              <div className="g-card r-sm p-3.5 text-center text-[12px] g-ink-3">当前会话暂无制品</div>
            ) : (
              <div className="g-card r-sm divide-y divide-[var(--g-rule)] overflow-hidden">
                {artifacts.map((art) => {
                  const artKey = art.relPath || art.name;
                  const summary = art.summary || art.metadata?.summary;
                  const needsFeedback = Boolean(art.requestFeedback ?? art.metadata?.requestFeedback);
                  const commentCount = reviewComments.filter(
                    (c) => c.targetType === 'artifact' && c.path === artKey,
                  ).length;

                  return (
                    <div key={artKey} className="px-3 py-2 flex items-start justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          handleClose();
                          openAuxPane('artifacts', { artifactName: artKey, label: artKey });
                        }}
                        className="min-w-0 flex-1 text-left space-y-0.5"
                      >
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="text-[12.5px] font-medium g-ink-1 truncate">{artKey}</span>
                          {art.kind && <span className="prts-inv uppercase">{art.kind}</span>}
                          {needsFeedback && <span className="prts-warn-tag">待评审</span>}
                          {commentCount > 0 && (
                            <span className="px-1.5 py-0.5 rounded text-[9.5px] font-mono bg-[var(--g-cyan-soft)] g-cyan">
                              {commentCount} 批注
                            </span>
                          )}
                        </div>
                        {summary && <div className="text-[11px] g-ink-2 line-clamp-2">{summary}</div>}
                        <div className="text-[10px] font-mono g-ink-4">
                          {(art.size / 1024).toFixed(1)} KB · {formatRelativeTime(art.updatedAt)}
                        </div>
                      </button>

                      {needsFeedback && activeSession && (
                        <button
                          type="button"
                          onClick={() => {
                            const prompt = buildPlanProceedPrompt(artKey, reviewComments);
                            void sendPrompt(activeSession.id, prompt, undefined, undefined, {
                              exitPlanMode: true,
                            });
                            if (reviewComments.length > 0) clearReviewComments();
                            showToast('已触发 Proceed 执行计划');
                            handleClose();
                          }}
                          className="g-cta h-7 px-2.5 text-[10.5px] font-semibold flex items-center gap-1 shrink-0"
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
          </section>

          {/* 2. Modified Files (+adds / -dels) */}
          <section className="space-y-1.5">
            <div className="flex items-center justify-between text-[11px] font-mono g-ink-3">
              <span className="flex items-center gap-1.5">
                <IconGit className="w-3.5 h-3.5 g-cyan" />
                <span>
                  修改的文件 · Modified Files ({gitStatus?.files.length || 0})
                  {gitStatus?.branch ? ` · ${gitStatus.branch}` : ''}
                </span>
                {(diffTotals.adds > 0 || diffTotals.dels > 0) && (
                  <span className="text-[10.5px]">
                    <span style={{ color: 'var(--g-green)' }}>+{diffTotals.adds}</span>{' '}
                    <span style={{ color: 'var(--g-red)' }}>-{diffTotals.dels}</span>
                  </span>
                )}
              </span>
              {gitStatus?.isRepo && (
                <button
                  type="button"
                  onClick={() => {
                    handleClose();
                    openAuxPane('git');
                  }}
                  className="g-cyan hover:underline"
                >
                  查看 Git Diff →
                </button>
              )}
            </div>

            {!gitStatus?.isRepo ? (
              <div className="g-card r-sm p-3.5 text-center text-[12px] g-ink-3">
                当前工作区 ({workspaceBaseName(workspace)}) 未检测到 Git 仓库
              </div>
            ) : gitStatus.files.length === 0 ? (
              <div className="g-card r-sm p-3.5 text-center text-[12px] g-ink-3">工作区干净，暂无修改文件</div>
            ) : (
              <div className="g-card r-sm divide-y divide-[var(--g-rule)] overflow-hidden max-h-56 overflow-y-auto phone-scroll">
                {gitStatus.files.slice(0, 80).map((f) => (
                  <div key={f.path} className="px-3 py-1.5 flex items-center gap-2 text-[11.5px] font-mono">
                    <span className="w-5 text-center font-bold g-ochre shrink-0">{f.status}</span>
                    <button
                      type="button"
                      onClick={() => {
                        handleClose();
                        openAuxPane('files', f.path);
                      }}
                      className="truncate flex-1 text-left g-ink-1 hover:g-cyan"
                    >
                      {f.path}
                    </button>
                    <span className="text-[10.5px] shrink-0 flex items-center gap-1">
                      <span style={{ color: 'var(--g-green)' }}>+{f.adds}</span>
                      <span style={{ color: 'var(--g-red)' }}>-{f.dels}</span>
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        handleClose();
                        openAuxPane('git');
                      }}
                      className="g-ghost h-6 px-1.5 text-[10px] g-cyan shrink-0"
                    >
                      Diff
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* 3. Subagents (Clickable Drill-Down & Reference) */}
          <section className="space-y-1.5">
            <div className="flex items-center justify-between text-[11px] font-mono g-ink-3">
              <span className="flex items-center gap-1.5">
                <IconSpark className="w-3.5 h-3.5 g-cyan" />
                <span>子代理协作 · Subagents ({subagents.length})</span>
              </span>
              {activeSession?.hasSwarm && (
                <button
                  type="button"
                  onClick={() => setOverlay('swarm')}
                  className="g-cyan hover:underline"
                >
                  打开 Swarm 面板 →
                </button>
              )}
            </div>

            {subagents.length === 0 ? (
              <div className="g-card r-sm p-3.5 text-center text-[12px] g-ink-3">当前会话暂无子代理调用</div>
            ) : (
              <div className="g-card r-sm divide-y divide-[var(--g-rule)] overflow-hidden">
                {subagents.map((sub) => (
                  <div key={sub.rawId} className="px-3 py-2 flex items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        handleClose();
                        void selectSession(sub.id, true);
                      }}
                      className="min-w-0 flex-1 text-left flex items-center gap-2"
                    >
                      {sub.status === 'working' ? (
                        <span className="g-live-dot shrink-0" />
                      ) : (
                        <IconLayers className="w-3.5 h-3.5 g-cyan shrink-0" />
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="text-[12.5px] font-medium g-ink-1 truncate">{sub.role}</span>
                          {sub.model && (
                            <span className="px-1.5 py-0.5 rounded text-[9.5px] font-mono bg-[var(--g-glass-card-2)] g-ink-3">
                              {sub.model}
                            </span>
                          )}
                        </div>
                        <div className="text-[10px] font-mono g-ink-3">
                          {sub.status.toUpperCase()}
                          {sub.updatedAt ? ` · ${formatRelativeTime(sub.updatedAt)}` : ''}
                        </div>
                      </div>
                    </button>

                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        title="引用该子代理会话到输入框"
                        onClick={() => {
                          insertIntoComposer(`@conversation:${sub.rawId} `);
                          showToast('已将子代理引用插入输入框');
                          handleClose();
                        }}
                        className="g-card h-6 px-2 r-xs text-[10px] font-mono g-ink-2 flex items-center gap-1"
                      >
                        <IconAt className="w-3 h-3" />
                        <span>引用</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          handleClose();
                          void selectSession(sub.id, true);
                        }}
                        className="g-card h-6 px-2 r-xs text-[10px] font-mono g-cyan"
                      >
                        进入 →
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* 4. Background Tasks & Schedule Timers */}
          <section className="space-y-1.5">
            <div className="flex items-center justify-between text-[11px] font-mono g-ink-3">
              <span className="flex items-center gap-1.5">
                <IconClock className="w-3.5 h-3.5 g-cyan" />
                <span>后台任务与计时器 · Background Tasks &amp; Timers ({tasks.length})</span>
              </span>
              <button
                type="button"
                onClick={() => setOverlay('running')}
                className="g-cyan hover:underline"
              >
                全局任务管理 →
              </button>
            </div>

            {tasks.length === 0 ? (
              <div className="g-card r-sm p-3.5 text-center text-[12px] g-ink-3">
                当前会话暂无活跃后台命令或定时唤醒任务
              </div>
            ) : (
              <div className="g-card r-sm divide-y divide-[var(--g-rule)] overflow-hidden">
                {tasks.map((task) => {
                  const countdown =
                    task.kind === 'timer' || task.kind === 'cron'
                      ? formatCountdownRemaining(task.remainingSec, undefined, nowMs)
                      : '';
                  const showLog = Boolean(expandedTaskLogs[task.id]);

                  return (
                    <div key={task.id} className="px-3 py-2 space-y-1.5 text-[11.5px] font-mono">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 min-w-0">
                          {task.status === 'running' ? (
                            <span className="g-live-dot shrink-0" />
                          ) : (
                            <IconTerm className="w-3.5 h-3.5 g-ink-3 shrink-0" />
                          )}
                          <span className="prts-inv uppercase">{task.kind}</span>
                          {task.isDaemon && (
                            <span className="px-1 rounded text-[9.5px] bg-[var(--g-glass-card-2)] g-ink-3">
                              daemon
                            </span>
                          )}
                          <span className="g-ink-1 truncate">{task.title || task.id}</span>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          {countdown && <span className="g-cyan text-[10.5px]">{countdown}</span>}
                          {task.logTail && (
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedTaskLogs((p) => ({ ...p, [task.id]: !p[task.id] }))
                              }
                              className="g-ghost h-6 px-1.5 text-[10px] g-ink-2"
                            >
                              {showLog ? '收起日志' : '日志'}
                            </button>
                          )}
                          {task.status === 'running' && sessionId ? (
                            <button
                              type="button"
                              onClick={() => void killSessionTask(sessionId, task.id)}
                              className="h-6 px-2 rounded text-[10px] text-white flex items-center gap-1"
                              style={{ background: 'var(--g-red)' }}
                            >
                              <IconStop className="w-2.5 h-2.5" />
                              <span>Kill</span>
                            </button>
                          ) : (
                            <span className="text-[10px] g-ink-4 uppercase">{task.status}</span>
                          )}
                        </div>
                      </div>

                      {showLog && task.logTail && (
                        <pre className="p-2 r-xs g-code border g-rule text-[10.5px] g-ink-2 max-h-36 overflow-y-auto whitespace-pre-wrap">
                          {task.logTail}
                        </pre>
                      )}

                      {showLog &&
                        task.status === 'running' &&
                        sessionId &&
                        task.canSendInput !== false &&
                        task.kind !== 'timer' && (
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
                              placeholder="写入任务 stdin..."
                              className="flex-1 h-7 px-2 rounded bg-[var(--g-glass-card)] border g-rule text-[11px] g-ink-1 outline-none"
                            />
                            <button type="submit" className="g-cta h-7 px-2.5 text-[10.5px]">
                              发送
                            </button>
                          </form>
                        )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
    </ResponsiveSheet>
  );
}

export default OverviewSheet;
