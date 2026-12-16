import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useAppStore } from '../store';
import type { SwarmBoardMessage, SwarmReelFrame } from '../types';
import { buildMediaUrl, formatCompactModelLabel } from '../utils';
import { ResponsiveSheet } from './ui/ResponsiveSheet';
import {
  IconAt,
  IconClose,
  IconImage,
  IconMessage,
  IconRestart,
  IconSend,
  IconSpark,
  IconTrash,
} from './Icons';
import { MarkdownBlock } from './MarkdownBlock';

type SwarmTab = 'overview' | 'board' | 'roster' | 'reel';

interface SubagentRosterItem {
  key: string;
  name: string;
  childId?: string;
  provider?: string;
  model?: string;
  effort?: string;
  mode?: string;
  description?: string;
  status: string;
  source: 'dsh' | 'swarm';
}

const SUBAGENT_STATUS_META: Record<string, { label: string; color: string; bg: string }> = {
  running: { label: '运行中', color: 'var(--g-cyan)', bg: 'var(--g-cyan-soft)' },
  working: { label: '工作中', color: 'var(--g-cyan)', bg: 'var(--g-cyan-soft)' },
  waiting: { label: '等待中', color: 'var(--g-ochre)', bg: 'var(--g-ochre-soft)' },
  inactive: { label: '未激活', color: 'var(--g-ochre)', bg: 'var(--g-ochre-soft)' },
  stopped: { label: '已停止', color: 'var(--g-ochre)', bg: 'var(--g-ochre-soft)' },
  killed: { label: '已终止', color: 'var(--g-ink-3)', bg: 'var(--g-glass-card-2)' },
  completed: { label: '已完成', color: 'var(--g-green)', bg: 'var(--g-green-soft)' },
  failed: { label: '失败', color: 'var(--g-red)', bg: 'rgba(244,63,94,0.14)' },
  error: { label: '异常', color: 'var(--g-red)', bg: 'rgba(244,63,94,0.14)' },
  corrupt: { label: '异常', color: 'var(--g-red)', bg: 'rgba(244,63,94,0.14)' },
  unavailable: { label: '不可用', color: 'var(--g-ink-3)', bg: 'var(--g-glass-card-2)' },
};

function subagentStatusMeta(status: string) {
  return SUBAGENT_STATUS_META[status] || { label: status, color: 'var(--g-ink-3)', bg: 'var(--g-glass-card-2)' };
}

export function SwarmSheet({
  open = true,
  onClose,
}: {
  open?: boolean;
  onClose?: () => void;
} = {}) {
  const {
    conn,
    activeSession,
    swarmBySession,
    refreshSwarm,
    subagentsBySession,
    refreshSubagents,
    promptSubagent,
    interruptSubagent,
    selectSubagentModel,
    models,
    modelsByHost,
    selectSession,
    sendPrompt,
    insertIntoComposer,
    setOverlay,
    showToast,
  } = useAppStore();

  const handleClose = useCallback(() => {
    if (onClose) onClose();
    else setOverlay(null);
  }, [onClose, setOverlay]);

  const [tab, setTab] = useState<SwarmTab>('roster');
  const [refreshing, setRefreshing] = useState(false);
  const [channelFilter, setChannelFilter] = useState<string>('main');
  const [memberFilter, setMemberFilter] = useState<string>('all');
  const [boardSearch, setBoardSearch] = useState('');
  const [highlightedSeq, setHighlightedSeq] = useState<number | null>(null);
  const [relayInput, setRelayInput] = useState('');
  const [showViewHtml, setShowViewHtml] = useState(false);
  const [confirmKillKey, setConfirmKillKey] = useState<string | null>(null);
  const [switchingModelFor, setSwitchingModelFor] = useState<string | null>(null);
  const [lightboxFrame, setLightboxFrame] = useState<SwarmReelFrame | null>(null);

  const sessionId = activeSession?.id || '';
  const hostId = activeSession?.hostId || '';
  const swarm = sessionId ? swarmBySession[sessionId] || null : null;
  const subagentTree = sessionId ? subagentsBySession[sessionId] || activeSession?.subagents || null : null;
  const [subagentMsgById, setSubagentMsgById] = useState<Record<string, string>>({});

  const doRefresh = useCallback(async () => {
    if (!sessionId) return;
    setRefreshing(true);
    try {
      await Promise.all([
        refreshSwarm(sessionId).catch(() => null),
        refreshSubagents(sessionId).catch(() => null),
      ]);
    } finally {
      setRefreshing(false);
    }
  }, [sessionId, refreshSwarm, refreshSubagents]);

  useEffect(() => {
    if (!open || !sessionId) return;
    void refreshSwarm(sessionId).catch(() => null);
    void refreshSubagents(sessionId).catch(() => null);
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void refreshSubagents(sessionId).catch(() => null);
    }, 6000);
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && !document.hidden) {
        void refreshSubagents(sessionId).catch(() => null);
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [open, sessionId, refreshSwarm, refreshSubagents]);

  const hostModels = useMemo(
    () => (hostId && modelsByHost[hostId]?.length ? modelsByHost[hostId] : models),
    [hostId, modelsByHost, models],
  );

  const allChannels = useMemo(() => {
    const set = new Set<string>(['main']);
    for (const ch of swarm?.channels || []) {
      if (ch) set.add(ch.replace(/^#/, ''));
    }
    for (const msg of swarm?.messages || []) {
      if (msg.channel) set.add(msg.channel.replace(/^#/, ''));
      const hashTags = msg.text.match(/(?:^|\s)#([a-zA-Z][a-zA-Z0-9_-]{1,24})\b/g) || [];
      for (const ht of hashTags) {
        const clean = ht.trim().slice(1);
        if (!/^\d+$/.test(clean)) set.add(clean);
      }
    }
    return Array.from(set);
  }, [swarm]);

  const filteredMessages = useMemo<SwarmBoardMessage[]>(() => {
    const list = swarm?.messages || [];
    const q = boardSearch.trim().toLowerCase();
    return list.filter((m) => {
      if (channelFilter !== 'main') {
        const msgCh = (m.channel || '').replace(/^#/, '');
        const hasTag = new RegExp(`(?:^|\\s)#${channelFilter}\\b`, 'i').test(m.text);
        if (msgCh !== channelFilter && !hasTag) return false;
      }
      if (memberFilter !== 'all') {
        const mentioned = (m.mentions || []).includes(memberFilter) || m.text.includes(`@${memberFilter}`);
        if (m.agent !== memberFilter && !mentioned) return false;
      }
      if (q) {
        const hay = `#${m.seq} ${m.agent} ${m.text}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [swarm?.messages, channelFilter, memberFilter, boardSearch]);

  const jumpToSeq = useCallback((seq: number) => {
    setTab('board');
    setChannelFilter('main');
    setMemberFilter('all');
    setBoardSearch('');
    setHighlightedSeq(seq);
    window.setTimeout(() => {
      const el = document.getElementById(`swarm-seq-${seq}`);
      el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 90);
    window.setTimeout(() => setHighlightedSeq(null), 2400);
  }, []);

  const rosterItems = useMemo<SubagentRosterItem[]>(() => {
    const items: SubagentRosterItem[] = [];
    const seen = new Set<string>();
    for (const node of subagentTree?.nodes || []) {
      const childId = node.childSessionId || node.id;
      seen.add(childId);
      items.push({
        key: `dsh:${childId}`,
        name: node.name,
        childId: node.childSessionId,
        provider: node.provider,
        model: node.model,
        effort: node.reasoningEffort,
        mode: node.mode,
        description: node.description,
        status: node.status,
        source: 'dsh',
      });
    }
    for (const member of swarm?.members || []) {
      const childId = member.sessionId || member.conversationId;
      const dedupeKey = childId || member.name;
      if (seen.has(dedupeKey)) continue;
      items.push({
        key: `swarm:${member.name}`,
        name: member.name,
        childId: member.sessionId || member.conversationId,
        model: member.model,
        description: member.nowBlurb,
        status: member.state,
        source: 'swarm',
      });
    }
    return items;
  }, [subagentTree, swarm?.members]);

  const availableTabs = useMemo<
    Array<{ id: SwarmTab; short: string; extra: string; count?: number }>
  >(() => {
    const tabs: Array<{ id: SwarmTab; short: string; extra: string; count?: number }> = [];
    if (swarm) tabs.push({ id: 'overview', short: '概览', extra: 'Overview' });
    tabs.push({ id: 'roster', short: '成员', extra: 'Roster', count: rosterItems.length });
    if (swarm && swarm.messages.length > 0) {
      tabs.push({ id: 'board', short: '黑板', extra: 'Board', count: swarm.messages.length });
    }
    if (swarm && swarm.reel.length > 0) {
      tabs.push({ id: 'reel', short: '截图', extra: 'Reel', count: swarm.reel.length });
    }
    return tabs;
  }, [swarm, rosterItems.length]);

  useEffect(() => {
    if (!availableTabs.some((t) => t.id === tab)) {
      setTab(availableTabs.some((t) => t.id === 'roster') ? 'roster' : 'overview');
    }
  }, [availableTabs, tab]);

  if (!open) return null;

  const ov = swarm?.overview;
  const tasksDone = ov?.tasksDone ?? 0;
  const tasksTotal = ov?.tasksTotal ?? 0;
  const progressPct = tasksTotal > 0 ? Math.min(100, Math.round((tasksDone / tasksTotal) * 100)) : 0;

  const handleSendRelay = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeSession || !relayInput.trim()) return;
    const msg = relayInput.trim();
    setRelayInput('');
    await sendPrompt(activeSession.id, msg);
    showToast('已发送协作指令');
  };

  const handleSwitchSubagentModel = async (item: SubagentRosterItem, rawValue: string) => {
    setSwitchingModelFor(null);
    if (!activeSession || !item.childId || !rawValue) return;
    const [provider, modelId, effort] = rawValue.split('::');
    if (!modelId) return;
    await selectSubagentModel(
      activeSession.id,
      item.childId,
      provider || item.provider || '',
      modelId,
      effort || undefined,
    );
  };

  const handleKillSubagent = async (item: SubagentRosterItem) => {
    setConfirmKillKey(null);
    if (!activeSession || !item.childId) return;
    await interruptSubagent(activeSession.id, item.childId);
  };

  const renderMessageTextWithSeqJumps = (msg: SwarmBoardMessage) => {
    const seqMatches = Array.from(new Set((msg.text.match(/#(\d+)\b/g) || []).map((s) => Number(s.slice(1)))));
    return (
      <div className="space-y-1.5">
        <MarkdownBlock
          text={msg.text}
          hostId={hostId}
          serverUrl={conn.serverUrl}
          token={conn.token}
          onCopied={(m) => showToast(m)}
        />
        {seqMatches.length > 0 && (
          <div className="flex items-center flex-wrap gap-1 pt-0.5">
            <span className="text-[10px] font-mono g-ink-4">引用跳转:</span>
            {seqMatches.slice(0, 8).map((seqNum) => (
              <button
                key={seqNum}
                type="button"
                onClick={() => jumpToSeq(seqNum)}
                className="px-1.5 py-0.5 rounded bg-[var(--g-glass-card-2)] text-[10px] font-mono g-cyan hover:underline"
              >
                #{seqNum}
              </button>
            ))}
          </div>
        )}
      </div>
    );
  };

  return (
    <>
      <ResponsiveSheet
        open={open}
        onClose={handleClose}
        detent="tall"
        desktopVariant="modal"
        maxWidthClass="lg:max-w-[840px]"
        stripe="cyan"
        ariaLabel="子代理协同面板"
        panelClassName="h-[86dvh]"
      >
        <div className="prts-halftone px-4 py-2.5 border-b g-rule flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 min-w-0 relative z-10">
            <span className="prts-inv">SUBAGENTS</span>
            <span className="text-[14px] font-semibold g-ink-1 truncate">
              子代理协同面板 <span className="font-mono text-[11px] g-ink-4">/subagents</span>
            </span>
            {swarm?.title && (
              <span className="text-[11px] font-mono g-ink-3 truncate">· {swarm.title}</span>
            )}
            {swarm?.active && <span className="g-live-dot" />}
          </div>
          <div className="flex items-center gap-1 relative z-10 shrink-0">
            <button
              type="button"
              onClick={() => void doRefresh()}
              aria-label="刷新子代理状态"
              className="g-ghost px-2.5 h-8 flex items-center gap-1 text-[11px] font-mono g-cyan"
            >
              <IconRestart className={refreshing ? 'animate-spin' : ''} />
              <span>刷新</span>
            </button>
            <button
              type="button"
              aria-label="关闭子代理面板"
              onClick={handleClose}
              className="g-ghost w-9 h-9 flex items-center justify-center"
            >
              <IconClose />
            </button>
          </div>
        </div>

        {/* Tab Bar: Overview (when swarm data exists) | Roster | Board / Reel (only when non-empty) */}
        <div className="px-3 h-10 border-b g-rule flex items-center gap-1.5 sm:gap-2 overflow-x-auto no-scrollbar shrink-0">
          {availableTabs.map((t) => {
            const on = tab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => setTab(t.id)}
                className={`relative h-full px-2 text-[12px] font-medium whitespace-nowrap transition shrink-0 ${
                  on ? 'g-cyan' : 'g-ink-3 hover:g-ink-1'
                }`}
              >
                <span>{t.short}</span>
                <span className="hidden sm:inline"> {t.extra}</span>
                {typeof t.count === 'number' && <span className="ml-1 font-mono text-[11px] opacity-85">({t.count})</span>}
                {on && <span className="g-tab-glow" />}
              </button>
            );
          })}
        </div>

        <div className="flex-1 overflow-y-auto phone-scroll p-3.5 space-y-3">
          {/* DSH Native Subagent Tree */}
          {subagentTree && subagentTree.nodes.length > 0 && tab !== 'roster' && (
            <div className="g-card r-sm p-3 space-y-2 border border-[var(--g-cyan-ring)]">
              <div className="flex items-center justify-between gap-2 text-[11px] font-mono">
                <div className="flex items-center gap-1.5">
                  <span className="prts-inv">DSH SUBAGENTS</span>
                  <span className="g-ink-1 font-semibold">
                    活跃子代理 {subagentTree.runningCount}/{subagentTree.nodes.length}
                  </span>
                </div>
                {subagentTree.concurrencyLimit && (
                  <span className="g-ink-4">并发上限 {subagentTree.concurrencyLimit}</span>
                )}
              </div>
              <div className="space-y-1.5">
                {subagentTree.nodes.map((node) => {
                  const childId = node.childSessionId || node.id;
                  const draft = subagentMsgById[childId] || '';
                  return (
                    <div key={node.id} className="g-card-2 r-xs p-2.5 space-y-1.5 text-[11.5px]">
                      <div className="flex items-center justify-between gap-2">
                        <div className="min-w-0 flex items-center gap-1.5">
                          <span className="font-mono font-semibold g-ink-1 truncate">{node.name}</span>
                          <span className="prts-native-tag uppercase">{node.mode}</span>
                          <span
                            className="text-[10px] font-mono"
                            style={{ color: subagentStatusMeta(node.status).color }}
                          >
                            {subagentStatusMeta(node.status).label}
                          </span>
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          {node.model && (
                            <span className="text-[10px] font-mono g-ink-3">{formatCompactModelLabel(node.model)}</span>
                          )}
                          {node.status === 'running' && (
                            <button
                              type="button"
                              onClick={() => void interruptSubagent(sessionId, childId)}
                              className="g-card h-6 px-2 r-xs text-[10px] font-mono text-rose-400"
                            >
                              中断
                            </button>
                          )}
                        </div>
                      </div>
                      {node.description && <div className="text-[11px] g-ink-3">{node.description}</div>}
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          if (!draft.trim()) return;
                          void promptSubagent(sessionId, childId, draft.trim());
                          setSubagentMsgById((prev) => ({ ...prev, [childId]: '' }));
                        }}
                        className="flex items-center gap-1.5"
                      >
                        <input
                          value={draft}
                          onChange={(e) => setSubagentMsgById((prev) => ({ ...prev, [childId]: e.target.value }))}
                          placeholder={`向 ${node.name} 发送消息...`}
                          className="flex-1 h-7 px-2 r-xs g-card border g-rule text-[11px] g-ink-1 outline-none"
                        />
                        <button
                          type="submit"
                          disabled={!draft.trim()}
                          className="g-cta h-7 px-2.5 text-[10.5px] font-mono disabled:opacity-40"
                        >
                          发送
                        </button>
                      </form>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {tab === 'roster' ? (
            <div className="space-y-2">
              {rosterItems.length === 0 ? (
                <div className="py-12 text-center space-y-2 text-[12.5px] g-ink-3">
                  <IconSpark className="w-6 h-6 mx-auto g-cyan opacity-75" />
                  <div>当前会话尚未检测到活跃子代理。</div>
                  <div className="text-[11px] font-mono g-ink-4">
                    通过 DSH `subagent` / `workflow` 工具委派任务后将自动显示在此处。
                  </div>
                </div>
              ) : (
                rosterItems.map((item) => {
                  const meta = subagentStatusMeta(item.status);
                  const isWorking = item.status === 'running' || item.status === 'working';
                  const isTerminal = ['completed', 'failed', 'killed', 'stopped'].includes(item.status);
                  const childId = item.childId;
                  const canAct = Boolean(childId);
                  const matchedModel = item.model
                    ? hostModels.find((m) => m.id === item.model)
                    : undefined;
                  const modelSelectValue = item.model
                    ? `${matchedModel?.provider || item.provider || ''}::${item.model}::${item.effort || matchedModel?.defaultEffort || matchedModel?.effort || ''}`
                    : '';
                  return (
                    <div key={item.key} className="g-card r-sm p-3 space-y-2">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            {isWorking && <span className="g-live-dot" />}
                            <span className="text-[13px] font-semibold font-mono g-ink-1">
                              @{item.name}
                            </span>
                            <span
                              className="text-[9.5px] font-mono px-1.5 py-0.5 rounded uppercase"
                              style={{ color: meta.color, background: meta.bg }}
                            >
                              {meta.label}
                            </span>
                            {item.mode && <span className="prts-native-tag uppercase">{item.mode}</span>}
                            {item.source === 'dsh' && (
                              <span className="text-[9.5px] font-mono px-1.5 py-0.5 rounded bg-[var(--g-glass-card-2)] g-ink-3">
                                DSH
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] font-mono g-ink-3">
                            {item.model ? formatCompactModelLabel(item.model) : '继承主模型'}
                            {item.effort ? ` · 思考档 ${item.effort}` : ''}
                          </div>
                        </div>

                        <div className="flex items-center gap-1 shrink-0">
                          {childId && (
                            <button
                              type="button"
                              onClick={() => {
                                handleClose();
                                void selectSession(childId, true);
                              }}
                              className="g-card g-press h-7 px-2.5 r-xs text-[11px] font-mono g-cyan"
                            >
                              打开会话 →
                            </button>
                          )}
                          <button
                            type="button"
                            title="引用到主输入框"
                            onClick={() => {
                              insertIntoComposer(
                                childId ? `@conversation:${childId} ` : `@${item.name} `,
                              );
                              showToast(`已引用 @${item.name}`);
                            }}
                            className="g-ghost w-7 h-7 flex items-center justify-center g-ink-3"
                          >
                            <IconAt className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>

                      {item.description && (
                        <div className="text-[11.5px] g-ink-2 border-l-2 g-rule-2 pl-2">
                          {item.description}
                        </div>
                      )}

                      {!isTerminal && (
                        <div className="pt-1 border-t g-rule flex items-center justify-between gap-2 flex-wrap">
                          {switchingModelFor === item.key ? (
                            <div className="flex items-center gap-1.5 flex-1">
                              <select
                                aria-label={`切换 @${item.name} 的模型`}
                                defaultValue={modelSelectValue}
                                disabled={!canAct}
                                onChange={(e) => void handleSwitchSubagentModel(item, e.target.value)}
                                className="flex-1 h-7 px-2 rounded bg-[var(--g-glass-card-2)] border g-rule text-[11px] font-mono g-ink-1"
                              >
                                <option value="">选择切换模型...</option>
                                {hostModels.map((m) => {
                                  const effort = m.defaultEffort || m.effort || '';
                                  return (
                                    <option
                                      key={`${m.provider || ''}:${m.id}:${effort}`}
                                      value={`${m.provider || ''}::${m.id}::${effort}`}
                                    >
                                      {m.name}
                                      {m.providerName ? ` · ${m.providerName}` : ''}
                                      {effort ? ` (${effort})` : ''}
                                    </option>
                                  );
                                })}
                              </select>
                              <button
                                type="button"
                                onClick={() => setSwitchingModelFor(null)}
                                className="g-ghost h-7 px-2 text-[10.5px] g-ink-3"
                              >
                                取消
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              disabled={!canAct}
                              title={!canAct ? '该子代理无关联子会话，无法直接切换模型' : undefined}
                              onClick={() => setSwitchingModelFor(item.key)}
                              className="g-ghost h-6 px-2 text-[10.5px] font-mono g-ink-2 disabled:opacity-40"
                            >
                              切换模型
                            </button>
                          )}

                          {confirmKillKey === item.key ? (
                            <div className="flex items-center gap-1">
                              <button
                                type="button"
                                disabled={!canAct}
                                onClick={() => void handleKillSubagent(item)}
                                className="px-2 h-6 r-xs text-[10.5px] font-mono text-white disabled:opacity-40"
                                style={{ background: 'var(--g-red)' }}
                              >
                                确认终止 @{item.name}
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmKillKey(null)}
                                className="g-ghost px-2 h-6 text-[10.5px] g-ink-3"
                              >
                                取消
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              disabled={!canAct}
                              title={!canAct ? '该子代理无关联子会话，无法直接终止' : undefined}
                              onClick={() => setConfirmKillKey(item.key)}
                              className="g-ghost h-6 px-2 text-[10.5px] font-mono text-rose-400 flex items-center gap-1 disabled:opacity-40"
                            >
                              <IconTrash className="w-3 h-3" />
                              <span>终止</span>
                            </button>
                          )}
                        </div>
                      )}

                      {canAct && childId && (
                        <form
                          onSubmit={(e) => {
                            e.preventDefault();
                            const draft = (subagentMsgById[childId] || '').trim();
                            if (!draft) return;
                            void promptSubagent(sessionId, childId, draft);
                            setSubagentMsgById((prev) => ({ ...prev, [childId]: '' }));
                          }}
                          className="flex items-center gap-1.5"
                        >
                          <input
                            value={subagentMsgById[childId] || ''}
                            onChange={(e) =>
                              setSubagentMsgById((prev) => ({ ...prev, [childId]: e.target.value }))
                            }
                            placeholder={`向 ${item.name} 发送消息...`}
                            className="flex-1 h-7 px-2 r-xs g-card border g-rule text-[11px] g-ink-1 outline-none"
                          />
                          <button
                            type="submit"
                            disabled={!(subagentMsgById[childId] || '').trim()}
                            className="g-cta h-7 px-2.5 text-[10.5px] font-mono disabled:opacity-40"
                          >
                            发送
                          </button>
                        </form>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          ) : !swarm ? (
            <div className="py-12 text-center space-y-2 text-[12.5px] g-ink-3">
              <IconSpark className="w-6 h-6 mx-auto g-cyan opacity-75" />
              <div>{subagentTree?.nodes.length ? '当前子代理以 DSH 原生树模式运行。' : '当前会话尚未检测到活跃子代理。'}</div>
              <div className="text-[11px] font-mono g-ink-4">
                通过 DSH `subagent` / `workflow` 工具委派任务后将自动显示在此处。
              </div>
            </div>
          ) : tab === 'overview' ? (
            <div className="space-y-3">
              {/* Goal & Task Progress Card */}
              <div className="g-card prts-corner-tri r-sm p-3 space-y-2">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-[10.5px] font-mono g-cyan uppercase">MISSION GOAL</div>
                    <div className="text-[13.5px] font-semibold g-ink-1">
                      {ov?.goalTitle || swarm.title || '协同目标'}
                    </div>
                    {ov?.goalLine && <div className="text-[12px] g-ink-2 mt-0.5">{ov.goalLine}</div>}
                  </div>
                  {tasksTotal > 0 && (
                    <span className="text-[11px] font-mono g-cyan shrink-0 tabular-nums">
                      {tasksDone}/{tasksTotal} 完成
                    </span>
                  )}
                </div>

                {tasksTotal > 0 && (
                  <div className="space-y-1">
                    <div className="h-1.5 rounded-full bg-[var(--g-glass-card-2)] overflow-hidden">
                      <div
                        className="h-full rounded-full transition-all"
                        style={{ width: `${progressPct}%`, background: 'var(--g-cyan)' }}
                      />
                    </div>
                    {(ov?.tasksBlocked ?? 0) > 0 && (
                      <div className="text-[10.5px] font-mono" style={{ color: 'var(--g-ochre)' }}>
                        ⚠ {ov?.tasksBlocked} 个子任务阻塞待处理
                      </div>
                    )}
                  </div>
                )}

                {ov?.runningSummary && (
                  <div className="text-[12px] g-ink-2 border-t g-rule pt-2 leading-relaxed">
                    {ov.runningSummary}
                  </div>
                )}
              </div>

              {/* Optional Sandboxed view.html */}
              {ov?.viewHtml && (
                <div className="g-card r-sm overflow-hidden">
                  <div className="px-3 py-1.5 border-b g-rule flex items-center justify-between text-[11px] font-mono">
                    <span className="g-ink-2">自定义协同视图 (view.html)</span>
                    <button
                      type="button"
                      onClick={() => setShowViewHtml((v) => !v)}
                      className="g-ghost px-2 h-6 g-cyan"
                    >
                      {showViewHtml ? '收起视图' : '展开可视化视图'}
                    </button>
                  </div>
                  {showViewHtml && (
                    <iframe
                      title="协同视图"
                      sandbox="allow-scripts"
                      referrerPolicy="no-referrer"
                      srcDoc={ov.viewHtml}
                      className="w-full h-[360px] border-0 block bg-transparent"
                    />
                  )}
                </div>
              )}

              {/* Attention Alerts */}
              {ov?.attention && ov.attention.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-[10.5px] font-mono g-ink-3 uppercase">ATTENTION · 待关注事项</div>
                  {ov.attention.map((att, i) => (
                    <div
                      key={i}
                      className="g-card r-sm p-2.5 border-l-2 space-y-0.5"
                      style={{ borderLeftColor: 'var(--g-ochre)' }}
                    >
                      <div className="flex items-center justify-between text-[12px] font-medium g-ink-1">
                        <span>{att.title}</span>
                        {att.agent && <span className="text-[10.5px] font-mono g-cyan">@{att.agent}</span>}
                      </div>
                      {att.detail && <div className="text-[11.5px] g-ink-2">{att.detail}</div>}
                    </div>
                  ))}
                </div>
              )}

              {/* Outcome Threads */}
              {ov?.threads && ov.threads.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-[10.5px] font-mono g-ink-3 uppercase">THREADS · 并行战线</div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {ov.threads.map((th, i) => (
                      <div key={th.id || i} className="g-card r-sm p-2.5 space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[12px] font-semibold g-ink-1 truncate">{th.title}</span>
                          {th.status && (
                            <span className="text-[9.5px] font-mono px-1.5 py-0.5 rounded bg-[var(--g-glass-card-2)] g-cyan shrink-0">
                              {th.status}
                            </span>
                          )}
                        </div>
                        {th.summary && <div className="text-[11.5px] g-ink-2 leading-snug">{th.summary}</div>}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Per-member Live Now Blurbs */}
              {ov?.now && Object.keys(ov.now).length > 0 && (
                <div className="g-card r-sm p-2.5 space-y-1.5">
                  <div className="text-[10.5px] font-mono g-ink-3 uppercase">NOW · 成员实时动态</div>
                  <div className="divide-y divide-[var(--g-rule)]">
                    {Object.entries(ov.now).map(([memberName, blurb]) => (
                      <div key={memberName} className="py-1.5 flex items-start gap-2 text-[11.5px]">
                        <span className="font-mono g-cyan shrink-0">@{memberName}</span>
                        <span className="g-ink-2 flex-1">{blurb}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Tasks Map & Milestones */}
              {ov?.tasks && Object.keys(ov.tasks).length > 0 && (
                <div className="g-card r-sm p-2.5 space-y-1.5">
                  <div className="text-[10.5px] font-mono g-ink-3 uppercase">PLAN TASKS (plan.json)</div>
                  <div className="divide-y divide-[var(--g-rule)] text-[11.5px]">
                    {Object.entries(ov.tasks).map(([taskKey, statusVal]) => (
                      <div key={taskKey} className="py-1 flex items-center justify-between gap-2">
                        <span className="g-ink-1 truncate">{taskKey}</span>
                        <span className="font-mono text-[10.5px] g-cyan shrink-0">{statusVal}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {ov?.milestones && ov.milestones.length > 0 && (
                <div className="g-card r-sm p-2.5 space-y-1">
                  <div className="text-[10.5px] font-mono g-ink-3 uppercase">MILESTONES</div>
                  {ov.milestones.map((ms, i) => (
                    <div key={i} className="flex items-center gap-2 text-[11.5px]">
                      <span className={ms.done ? 'g-cyan font-mono' : 'g-ink-4 font-mono'}>
                        {ms.done ? '✓' : '○'}
                      </span>
                      <span className={ms.done ? 'g-ink-2' : 'g-ink-1'}>{ms.title}</span>
                      {ms.time && <span className="ml-auto text-[10px] font-mono g-ink-4">{ms.time}</span>}
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : tab === 'board' ? (
            <div className="space-y-2.5">
              {/* Channels & Member Filters */}
              <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5">
                {allChannels.map((ch) => {
                  const active = channelFilter === ch;
                  return (
                    <button
                      key={ch}
                      type="button"
                      onClick={() => setChannelFilter(ch)}
                      className={`h-7 px-2.5 rounded-full text-[11px] font-mono border shrink-0 transition ${
                        active
                          ? 'border-[var(--g-cyan-ring)] bg-[var(--g-cyan-soft)] g-cyan font-semibold'
                          : 'g-rule g-ink-3'
                      }`}
                    >
                      #{ch}
                    </button>
                  );
                })}
              </div>

              <div className="flex items-center gap-1.5">
                <select
                  aria-label="按成员筛选黑板"
                  value={memberFilter}
                  onChange={(e) => setMemberFilter(e.target.value)}
                  className="h-8 px-2 rounded-lg bg-[var(--g-glass-card)] border g-rule text-[11.5px] font-mono g-ink-1 outline-none"
                >
                  <option value="all">全部成员</option>
                  {(swarm.members || []).map((m) => (
                    <option key={m.name} value={m.name}>
                      @{m.name}
                    </option>
                  ))}
                </select>
                <input
                  type="search"
                  value={boardSearch}
                  onChange={(e) => setBoardSearch(e.target.value)}
                  placeholder="搜索 #seq 或消息内容..."
                  className="flex-1 h-8 px-2.5 rounded-lg bg-[var(--g-glass-card)] border g-rule text-[12px] g-ink-1 outline-none focus:border-[var(--g-cyan-ring)]"
                />
              </div>

              {filteredMessages.length === 0 ? (
                <div className="py-10 text-center text-[12px] g-ink-3">暂无匹配的黑板消息</div>
              ) : (
                <div className="space-y-2">
                  {filteredMessages.map((msg) => {
                    const isDone = Boolean(msg.isDone || /\[done\]/i.test(msg.text));
                    const isStall = Boolean(msg.isStall || /\[stall\]|\[blocker\]/i.test(msg.text));
                    const highlighted = highlightedSeq === msg.seq;
                    return (
                      <div
                        key={msg.seq}
                        id={`swarm-seq-${msg.seq}`}
                        className={`g-card r-sm p-2.5 space-y-1.5 transition ${
                          highlighted ? 'ring-1 ring-[var(--g-cyan)]' : ''
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2 text-[11px] font-mono">
                          <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                            <span className="px-1.5 py-0.5 rounded bg-[var(--g-glass-card-2)] g-cyan font-semibold">
                              #{msg.seq}
                            </span>
                            <button
                              type="button"
                              onClick={() => setMemberFilter(memberFilter === msg.agent ? 'all' : msg.agent)}
                              className="font-semibold g-ink-1 hover:g-cyan"
                            >
                              @{msg.agent}
                            </button>
                            {msg.channel && msg.channel !== 'main' && (
                              <span className="text-[10px] g-ink-3">#{msg.channel.replace(/^#/, '')}</span>
                            )}
                            {isDone && (
                              <span
                                className="px-1.5 py-0.5 rounded text-[9.5px] font-semibold"
                                style={{ color: 'var(--g-green)', background: 'var(--g-green-soft)' }}
                              >
                                DONE
                              </span>
                            )}
                            {isStall && (
                              <span
                                className="px-1.5 py-0.5 rounded text-[9.5px] font-semibold"
                                style={{ color: 'var(--g-ochre)', background: 'var(--g-ochre-soft)' }}
                              >
                                STALL / BLOCKER
                              </span>
                            )}
                          </div>
                          {msg.time && <span className="text-[10px] g-ink-4 shrink-0">{msg.time}</span>}
                        </div>
                        {renderMessageTextWithSeqJumps(msg)}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          ) : (
            /* Reel: Screenshot Progress Timeline */
            <div className="space-y-2.5">
              {swarm.reel.length === 0 ? (
                <div className="py-12 text-center space-y-1.5 text-[12px] g-ink-3">
                  <IconImage className="w-5 h-5 mx-auto g-ink-4" />
                  <div>尚无截图时间轴记录 (`Screenshot: path | caption`)</div>
                </div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  {swarm.reel.map((frame) => {
                    const imgSrc = buildMediaUrl(conn.serverUrl, conn.token, hostId, frame.path);
                    return (
                      <div key={frame.id} className="g-card r-sm overflow-hidden flex flex-col">
                        <button
                          type="button"
                          onClick={() => setLightboxFrame(frame)}
                          className="p-0 border-0 bg-black/30 cursor-pointer block"
                        >
                          <img
                            src={imgSrc}
                            alt={frame.caption || frame.path}
                            loading="lazy"
                            className="w-full h-40 object-cover"
                          />
                        </button>
                        <div className="p-2.5 space-y-1">
                          <div className="flex items-center justify-between gap-2 text-[10.5px] font-mono">
                            <span className="g-cyan">{frame.agent ? `@${frame.agent}` : 'swarm'}</span>
                            <div className="flex items-center gap-1.5">
                              {typeof frame.seq === 'number' && (
                                <button
                                  type="button"
                                  onClick={() => jumpToSeq(frame.seq!)}
                                  className="g-cyan hover:underline"
                                >
                                  #{frame.seq}
                                </button>
                              )}
                              {frame.timestamp && <span className="g-ink-4">{frame.timestamp}</span>}
                            </div>
                          </div>
                          {frame.caption && <div className="text-[11.5px] g-ink-1">{frame.caption}</div>}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Bottom Coordinator Feedback Relay Input */}
        {activeSession && (
          <form onSubmit={(e) => void handleSendRelay(e)} className="p-3 border-t g-rule flex items-center gap-2 shrink-0">
            <IconMessage className="w-4 h-4 g-cyan shrink-0" />
            <input
              type="text"
              value={relayInput}
              onChange={(e) => setRelayInput(e.target.value)}
              placeholder="向主会话发送协作指令或反馈..."
              className="flex-1 h-9 px-3 rounded-lg bg-[var(--g-glass-card)] border g-rule-2 text-[13px] g-ink-1 outline-none focus:border-[var(--g-cyan-ring)]"
            />
            <button
              type="submit"
              disabled={!relayInput.trim()}
              className="g-cta h-9 px-3.5 text-[12px] font-medium flex items-center gap-1 disabled:opacity-40"
            >
              <IconSend className="w-3.5 h-3.5" />
              <span>发送</span>
            </button>
          </form>
        )}
      </ResponsiveSheet>

      {lightboxFrame && (
        <div
          onClick={() => setLightboxFrame(null)}
          className="fixed inset-0 z-50 bg-black/90 flex flex-col items-center justify-center p-4 gap-2"
        >
          <img
            src={buildMediaUrl(conn.serverUrl, conn.token, hostId, lightboxFrame.path)}
            alt={lightboxFrame.caption || 'reel'}
            className="max-w-full max-h-[80dvh] object-contain r-sm border g-rule-2"
          />
          {lightboxFrame.caption && <div className="text-[12.5px] text-white/90">{lightboxFrame.caption}</div>}
        </div>
      )}
    </>
  );
}
