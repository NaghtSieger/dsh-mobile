import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useAppStore } from '../store';
import type { BgTaskItem } from '../types';
import { formatRelativeTime, workspaceBaseName } from '../utils';
import { IconClock, IconClose, IconRestart, IconSend, IconStop, IconTerm, IconTrash } from './Icons';
import { ResponsiveSheet } from './ui/ResponsiveSheet';

function formatCountdownZh(remainingSec?: number): string {
  if (typeof remainingSec !== 'number' || !Number.isFinite(remainingSec)) return '';
  const sec = Math.max(0, Math.floor(remainingSec));
  if (sec <= 0) return '已到期';
  if (sec < 60) return `剩余 ${sec} 秒`;
  if (sec < 3600) {
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return s > 0 ? `剩余 ${m} 分 ${s} 秒` : `剩余 ${m} 分`;
  }
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return `剩余 ${h} 小时 ${String(m).padStart(2, '0')} 分`;
}

export const RunningTasksSheet: React.FC = () => {
  const {
    sessions,
    activeSession,
    hosts,
    terminalTabs,
    tasksBySession,
    refreshTerminals,
    refreshSessionTasks,
    sendSessionTaskInput,
    killSessionTask,
    cancelSession,
    deleteTerminal,
    selectSession,
    openAuxPane,
    setOverlay,
    showToast,
  } = useAppStore();

  const [refreshingTasks, setRefreshingTasks] = useState(false);
  const [expandedLogs, setExpandedLogs] = useState<Record<string, boolean>>({});
  const [taskInputs, setTaskInputs] = useState<Record<string, string>>({});

  const candidateTaskSessions = useMemo(() => {
    const ids = new Set<string>();
    if (activeSession?.id) ids.add(activeSession.id);
    for (const s of sessions) {
      if (s.status === 'running' || s.status === 'approval' || (s.activeTasksCount ?? 0) > 0) {
        ids.add(s.id);
      }
    }
    // Also include top 5 most recent sessions so recent background daemons/timers are discovered
    for (const s of sessions.slice(0, 5)) {
      ids.add(s.id);
    }
    return Array.from(ids);
  }, [activeSession?.id, sessions]);

  const reloadAllTasks = useCallback(async () => {
    setRefreshingTasks(true);
    try {
      await Promise.all([
        refreshTerminals(),
        ...candidateTaskSessions.map((sid) => refreshSessionTasks(sid).catch(() => [] as BgTaskItem[])),
      ]);
    } finally {
      setRefreshingTasks(false);
    }
  }, [refreshTerminals, refreshSessionTasks, candidateTaskSessions]);

  useEffect(() => {
    void reloadAllTasks();
  }, [reloadAllTasks]);

  const runningSessions = sessions.filter((s) => s.status === 'running' || s.status === 'approval');
  const activeTerminalTabs = useMemo(
    () => terminalTabs.filter((tab) => tab.status !== 'closed'),
    [terminalTabs],
  );
  const hostNameById = useMemo(() => new Map(hosts.map((h) => [h.id, h.name])), [hosts]);

  const allBgTasks = useMemo(() => {
    const items: Array<{ task: BgTaskItem; sessionTitle: string }> = [];
    const sessionTitleMap = new Map(sessions.map((s) => [s.id, s.title]));
    for (const [sid, list] of Object.entries(tasksBySession)) {
      for (const task of list || []) {
        items.push({
          task,
          sessionTitle: sessionTitleMap.get(sid) || sid,
        });
      }
    }
    return items.sort((a, b) => {
      if (a.task.status === 'running' && b.task.status !== 'running') return -1;
      if (b.task.status === 'running' && a.task.status !== 'running') return 1;
      return (Date.parse(b.task.startedAt || '0') || 0) - (Date.parse(a.task.startedAt || '0') || 0);
    });
  }, [tasksBySession, sessions]);

  const activeBgTaskCount = allBgTasks.filter((x) => x.task.status === 'running').length;

  const handleStopAll = async () => {
    for (const s of runningSessions) {
      if (s.status === 'running') {
        await cancelSession(s.id);
      }
    }
    for (const entry of allBgTasks) {
      if (entry.task.status === 'running') {
        await killSessionTask(entry.task.sessionId, entry.task.id);
      }
    }
    showToast('已对所有运行中会话与后台任务发送停止指令');
  };

  return (
    <ResponsiveSheet
      open
      onClose={() => setOverlay(null)}
      detent="tall"
      desktopVariant="modal"
      maxWidthClass="lg:max-w-[780px]"
      stripe="cyan"
      ariaLabel="运行中任务"
    >
      <div className="prts-halftone px-4 py-2.5 border-b g-rule flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 relative z-10">
            <span className="prts-inv">RUNNING</span>
            <span className="text-[14px] font-semibold g-ink-1">
              运行中任务 ({runningSessions.length + activeBgTaskCount + activeTerminalTabs.length})
            </span>
          </div>
          <div className="flex items-center gap-1.5 relative z-10">
            <button
              type="button"
              onClick={() => void reloadAllTasks()}
              aria-label="刷新任务列表"
              className="g-ghost w-7 h-7 flex items-center justify-center g-ink-2"
            >
              <IconRestart className={refreshingTasks ? 'animate-spin w-3.5 h-3.5' : 'w-3.5 h-3.5'} />
            </button>
            {(runningSessions.some((s) => s.status === 'running') || activeBgTaskCount > 0) && (
              <button
                type="button"
                onClick={() => void handleStopAll()}
                className="g-press prts-cut h-7 px-2.5 text-[11px] font-mono text-white"
                style={{ background: 'var(--g-red)' }}
              >
                全部停止
              </button>
            )}
            <button
              type="button"
              onClick={() => setOverlay(null)}
              aria-label="关闭运行中任务面板"
              className="g-ghost w-8 h-8 flex items-center justify-center"
            >
              <IconClose />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto phone-scroll p-3.5 space-y-4">
          {/* 1. Active Agent Sessions */}
          <section className="space-y-1.5">
            <div className="text-[11px] font-mono g-ink-3">活跃 Agent 会话 ({runningSessions.length})</div>
            {runningSessions.length === 0 ? (
              <div className="g-card r-sm p-4 text-center text-[12px] g-ink-3">当前无运行中的 Agent 会话</div>
            ) : (
              <div className="g-card r-sm divide-y divide-[var(--g-rule)] overflow-hidden">
                {runningSessions.map((s) => (
                  <div key={s.id} className="px-3 py-2.5 flex items-center gap-2.5">
                    <span className="g-live-dot" />
                    <button
                      type="button"
                      onClick={() => {
                        setOverlay(null);
                        void selectSession(s.id, true);
                      }}
                      className="flex-1 min-w-0 text-left"
                    >
                      <div className="text-[13px] font-medium g-ink-1 truncate">{s.title}</div>
                      <div className="text-[11px] font-mono g-ink-3 truncate">
                        {s.hostName} · {workspaceBaseName(s.workspace)} · {formatRelativeTime(s.updatedAt)}
                      </div>
                    </button>
                    {s.status === 'running' ? (
                      <button
                        type="button"
                        aria-label={`停止会话 ${s.title}`}
                        onClick={() => void cancelSession(s.id)}
                        className="g-press prts-cut h-7 px-2.5 text-[11px] font-mono text-white flex items-center gap-1 shrink-0"
                        style={{ background: 'var(--g-red)' }}
                      >
                        <IconStop className="w-2.5 h-2.5" />
                        <span>停止</span>
                      </button>
                    ) : (
                      <span className="prts-warn-tag shrink-0">待确认</span>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* 2. Agent Background Tasks & Schedule Timers (WB-TASK-01) */}
          <section className="space-y-1.5">
            <div className="text-[11px] font-mono g-ink-3">
              DSH 后台任务与定时计划 ({activeBgTaskCount} 运行中 / 共 {allBgTasks.length})
            </div>
            {allBgTasks.length === 0 ? (
              <div className="g-card r-sm p-4 text-center text-[12px] g-ink-3">
                暂无运行中的 DSH 后台任务或定时计划
              </div>
            ) : (
              <div className="g-card r-sm divide-y divide-[var(--g-rule)] overflow-hidden">
                {allBgTasks.map(({ task, sessionTitle }) => {
                  const key = `${task.sessionId}:${task.id}`;
                  const showLog = Boolean(expandedLogs[key] ?? task.status === 'running');
                  const isSchedule = task.kind === 'timer' || task.kind === 'cron';
                  const countdown = isSchedule
                    ? formatCountdownZh(task.remainingSec)
                    : '';

                  return (
                    <div key={key} className="px-3 py-2.5 space-y-2">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            {task.status === 'running' ? (
                              <span className="g-live-dot shrink-0" />
                            ) : isSchedule ? (
                              <IconClock className="w-3.5 h-3.5 g-ink-3 shrink-0" />
                            ) : (
                              <IconTerm className="w-3.5 h-3.5 g-ink-3 shrink-0" />
                            )}
                            <span className="prts-inv uppercase">{task.kind}</span>
                            {task.isDaemon ? (
                              <span className="px-1.5 py-0.5 rounded text-[9.5px] font-mono bg-[var(--g-glass-card-2)] g-ink-3">
                                daemon
                              </span>
                            ) : null}
                            <span className="text-[12.5px] font-medium g-ink-1 truncate">
                              {task.title || task.id}
                            </span>
                          </div>

                          <div className="text-[10.5px] font-mono g-ink-3 flex items-center gap-1.5 flex-wrap">
                            <button
                              type="button"
                              onClick={() => {
                                setOverlay(null);
                                void selectSession(task.sessionId, true);
                              }}
                              className="g-cyan hover:underline truncate max-w-[180px]"
                            >
                              {sessionTitle}
                            </button>
                            <span>· {hostNameById.get(task.hostId) || task.hostId}</span>
                            {task.pid ? <span>· PID {task.pid}</span> : null}
                            {task.cronExpression ? <span>· {task.cronExpression}</span> : null}
                            <span>· {formatRelativeTime(task.startedAt)}</span>
                          </div>

                          {task.command && (
                            <div className="text-[11px] font-mono g-ink-2 break-all">$ {task.command}</div>
                          )}
                        </div>

                        <div className="flex items-center gap-1.5 shrink-0">
                          {countdown && (
                            <span className="px-2 py-0.5 rounded bg-[var(--g-cyan-soft)] text-[10.5px] font-mono g-cyan tabular-nums">
                              {countdown}
                            </span>
                          )}
                          {task.logTail && (
                            <button
                              type="button"
                              onClick={() => setExpandedLogs((p) => ({ ...p, [key]: !showLog }))}
                              className="g-card h-7 px-2 r-xs text-[10.5px] font-mono g-ink-2"
                            >
                              {showLog ? '收起日志' : '日志'}
                            </button>
                          )}
                          {task.status === 'running' ? (
                            <button
                              type="button"
                              aria-label={`终止后台任务 ${task.title || task.id}`}
                              onClick={() => void killSessionTask(task.sessionId, task.id)}
                              className="g-press prts-cut h-7 px-2.5 text-[11px] font-mono text-white flex items-center gap-1"
                              style={{ background: 'var(--g-red)' }}
                            >
                              <IconStop className="w-2.5 h-2.5" />
                              <span>终止</span>
                            </button>
                          ) : (
                            <span className="text-[10.5px] font-mono g-ink-4 uppercase">{task.status}</span>
                          )}
                        </div>
                      </div>

                      {showLog && task.logTail && (
                        <pre className="p-2 r-xs g-code border g-rule text-[10.5px] font-mono g-ink-2 max-h-40 overflow-y-auto phone-scroll whitespace-pre-wrap break-words select-text">
                          {task.logTail}
                        </pre>
                      )}

                      {task.status === 'running' && task.canSendInput === true && !isSchedule && (
                        <form
                          onSubmit={(e) => {
                            e.preventDefault();
                            const val = taskInputs[key] || '';
                            if (!val) return;
                            void sendSessionTaskInput(task.sessionId, task.id, `${val}\n`);
                            setTaskInputs((p) => ({ ...p, [key]: '' }));
                          }}
                          className="flex items-center gap-1.5"
                        >
                          <input
                            type="text"
                            value={taskInputs[key] || ''}
                            onChange={(e) => setTaskInputs((p) => ({ ...p, [key]: e.target.value }))}
                            placeholder="向后台进程标准输入发送内容..."
                            className="flex-1 h-7 px-2.5 rounded bg-[var(--g-glass-card)] border g-rule-2 text-[11.5px] font-mono g-ink-1 outline-none"
                          />
                          <button
                            type="submit"
                            className="g-cta h-7 px-2.5 text-[10.5px] font-mono flex items-center gap-1 shrink-0"
                          >
                            <IconSend className="w-3 h-3" />
                            <span>发送</span>
                          </button>
                        </form>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* 3. Background Interactive PTY Terminals */}
          <section className="space-y-1.5">
            <div className="text-[11px] font-mono g-ink-3">后台交互式终端 ({activeTerminalTabs.length})</div>
            {activeTerminalTabs.length === 0 ? (
              <div className="g-card r-sm p-4 text-center text-[12px] g-ink-3">暂无后台终端标签</div>
            ) : (
              <div className="g-card r-sm divide-y divide-[var(--g-rule)] overflow-hidden">
                {activeTerminalTabs.map((tab) => (
                  <div key={tab.id} className="px-3 py-2.5 flex items-center gap-2.5">
                    <IconTerm className="g-cyan shrink-0" />
                    <button
                      type="button"
                      onClick={() => {
                        setOverlay(null);
                        openAuxPane('terminal');
                      }}
                      className="flex-1 min-w-0 text-left"
                    >
                      <div className="text-[13px] font-medium g-ink-1 truncate">{tab.title}</div>
                      <div className="text-[11px] font-mono g-ink-3 truncate">
                        {hostNameById.get(tab.hostId) || tab.hostId} · {tab.cwd}
                      </div>
                    </button>
                    <button
                      type="button"
                      aria-label={`关闭终端 ${tab.title}`}
                      onClick={() => void deleteTerminal(tab.id)}
                      className="g-ghost w-7 h-7 flex items-center justify-center text-rose-400 shrink-0"
                    >
                      <IconTrash className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
    </ResponsiveSheet>
  );
};

export default RunningTasksSheet;
