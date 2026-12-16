import React, { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { useAppStore, useIsDesktop } from '../store';
import type {
  ExtendedSessionFilterMode,
  MobileSettings,
  SessionFilterMode,
  SessionSearchMatch,
  UnifiedSession,
} from '../types';
import {
  bucketOfficialSessions,
  formatBytesSize,
  formatRelativeTime,
  isTopLevelSessionVisible,
  moveItemInCustomOrder,
  reorderCustomSessionIds,
  sortAndGroupSessions,
  workspaceBaseName,
  type SessionGroupMode,
  type SessionSortMode,
} from '../utils';
import { Composer } from './Composer';
import { ResponsiveSheet } from './ui/ResponsiveSheet';
import {
  IconAgy,
  IconArchive,
  IconAt,
  IconBell,
  IconChevDown,
  IconChevRight,
  IconClock,
  IconClose,
  IconCommand,
  IconFilter,
  IconFork,
  IconMore,
  IconPin,
  IconPlay,
  IconPlugins,
  IconPlus,
  IconSearch,
  IconSettings,
  IconSidebar,
  IconStar,
  IconTrash,
} from './Icons';

type ExtendedSortBy = NonNullable<MobileSettings['sortBy']>;

export const HomeScreen: React.FC = () => {
  const {
    hosts,
    hostStates,
    wsStatus,
    sessions,
    groups,
    triggers,
    pendingApprovals,
    slashCommands,
    settings,
    prefs,
    updatePrefs,
    hostFilter,
    setHostFilter,
    sessionFilter,
    setSessionFilter,
    groupFilter,
    setGroupFilter,
    homeScrollTop,
    setHomeScrollTop,
    sidebarCollapsed,
    toggleSidebarCollapsed,
    composerPendingInsert,
    selectSession,
    setScreen,
    setPluginsTab,
    setOverlay,
    markAllRead,
    createGroup,
    deleteGroup,
    updateSession,
    updateSettings,
    deleteSession,
    forkSession,
    quickStartPrompt,
    insertIntoComposer,
    showToast,
    draftModel,
    draftThoughtLevel,
    draftMode,
  } = useAppStore();

  const isDesktop = useIsDesktop();
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [ftsMatches, setFtsMatches] = useState<Record<string, SessionSearchMatch>>({});
  const [searchingFts, setSearchingFts] = useState(false);
  const [extFilterOverride, setExtFilterOverride] = useState<'active' | 'pinned' | null>(null);
  const [showChildSubagents, setShowChildSubagents] = useState(false);
  const [sortPopoverOpen, setSortPopoverOpen] = useState(false);
  const [composerExpanded, setComposerExpanded] = useState(false);
  const [collapsed, setCollapsed] = useState<{ pinned?: boolean; unread?: boolean; idle?: boolean }>({});
  const [idleLimit, setIdleLimit] = useState(15);
  const [actionSession, setActionSession] = useState<UnifiedSession | null>(null);
  const [confirmDeleteTarget, setConfirmDeleteTarget] = useState<UnifiedSession | null>(null);
  const [renameTarget, setRenameTarget] = useState<UnifiedSession | null>(null);
  const [renameText, setRenameText] = useState('');
  const [tagsDraft, setTagsDraft] = useState('');
  const [newGroupOpen, setNewGroupOpen] = useState(false);
  const [newGroupName, setNewGroupName] = useState('');
  const [draggedSessionId, setDraggedSessionId] = useState<string | null>(null);

  const scrollListRef = useRef<HTMLDivElement | null>(null);
  const sortPopoverRef = useRef<HTMLDivElement | null>(null);

  const homeOffline =
    wsStatus !== 'connected' ||
    hosts.length === 0 ||
    !hosts.some((h) => hostStates[h.id]?.reachability !== 'offline');

  // Escape closes the custom Delete / Rename modals.
  useEffect(() => {
    if (!confirmDeleteTarget && !renameTarget) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape') return;
      ev.preventDefault();
      if (renameTarget) setRenameTarget(null);
      else if (confirmDeleteTarget) setConfirmDeleteTarget(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [confirmDeleteTarget, renameTarget]);

  // Restore Home scroll position when returning from ChatScreen (CHAT-10)
  useEffect(() => {
    const el = scrollListRef.current;
    if (el && homeScrollTop > 0) {
      el.scrollTop = homeScrollTop;
    }
  }, []);

  // Auto-expand mobile quick-ask bar when something is inserted into composer (e.g. @conversation)
  useEffect(() => {
    if (composerPendingInsert && !isDesktop) {
      setComposerExpanded(true);
    }
  }, [composerPendingInsert, isDesktop]);

  // Close Sort/Group popover on outside pointer down or Escape
  useEffect(() => {
    if (!sortPopoverOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (sortPopoverRef.current && !sortPopoverRef.current.contains(e.target as Node)) {
        setSortPopoverOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSortPopoverOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [sortPopoverOpen]);

  const effectiveFilter: ExtendedSessionFilterMode = extFilterOverride || sessionFilter;
  const sortBy: ExtendedSortBy = settings.sortBy || 'last_updated';
  const groupBy = (settings.groupBy || 'none') as SessionGroupMode;
  const customOrder = useMemo(
    () =>
      settings.customSessionOrder && settings.customSessionOrder.length > 0
        ? settings.customSessionOrder
        : prefs.customSessionOrder || [],
    [settings.customSessionOrder, prefs.customSessionOrder],
  );

  // Debounced full-text transcript & FTS5 search (CHAT-02)
  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) {
      setFtsMatches({});
      setSearchingFts(false);
      return;
    }
    let cancelled = false;
    setSearchingFts(true);
    const timer = window.setTimeout(() => {
      api
        .searchSessions(q, hostFilter)
        .then((hits) => {
          if (cancelled) return;
          const map: Record<string, SessionSearchMatch> = {};
          for (const h of hits) {
            map[h.sessionId] = h;
            if (h.rawId) map[h.rawId] = h;
          }
          setFtsMatches(map);
        })
        .catch(() => {
          if (!cancelled) setFtsMatches({});
        })
        .finally(() => {
          if (!cancelled) setSearchingFts(false);
        });
    }, 220);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [query, hostFilter]);

  const ftsMatchedIds = useMemo(() => new Set(Object.keys(ftsMatches)), [ftsMatches]);
  const triggerSessionIds = useMemo(
    () => new Set(triggers.map((t) => t.lastSessionId).filter((x): x is string => Boolean(x))),
    [triggers],
  );

  const activeHost = useMemo(
    () => (hostFilter !== 'all' ? hosts.find((h) => h.id === hostFilter) || null : null),
    [hosts, hostFilter],
  );
  const onlineCount = hosts.filter((h) => hostStates[h.id]?.reachability === 'online').length;
  const activeHostOnline = activeHost
    ? hostStates[activeHost.id]?.reachability === 'online'
    : onlineCount > 0;

  const childSessionCount = useMemo(
    () => sessions.filter((s) => Boolean(s.parentConversationId)).length,
    [sessions],
  );

  const availableGroups = useMemo(() => {
    const set = new Set<string>(groups);
    for (const s of sessions) {
      if (s.groupId) set.add(s.groupId);
    }
    return Array.from(set).sort();
  }, [sessions, groups]);

  const filteredSessions = useMemo(() => {
    const q = query.trim().toLowerCase();
    return sessions.filter((s) => {
      if (!isTopLevelSessionVisible(s, showChildSubagents)) return false;
      if (effectiveFilter === 'archived') return Boolean(s.archived);
      if (s.archived) return false;
      if (effectiveFilter === 'active' && s.status !== 'running' && s.status !== 'approval') return false;
      if (effectiveFilter === 'pinned' && !s.pinned) return false;
      if (effectiveFilter === 'unread' && !s.unread) return false;
      if (effectiveFilter === 'starred' && !s.starred) return false;
      if (effectiveFilter === 'scheduled') {
        const hasTrig = triggerSessionIds.has(s.id) || triggerSessionIds.has(s.rawId);
        const hasTag = (s.tags || []).some((t) => /sched|auto|cron/i.test(t));
        if (!hasTrig && !hasTag && !/\[cron\]|定时|auto/i.test(s.title)) return false;
      }
      if (effectiveFilter === 'plugins') {
        const hasTag = (s.tags || []).some((t) => /plugin|mcp/i.test(t));
        const hasMcpMsg = s.messages.some((m) =>
          (m.tools || []).some((t) => t.stepKind === 'mcpTool' || Boolean(t.mcpApp)),
        );
        if (!hasTag && !hasMcpMsg && !/plugin|mcp/i.test(s.title)) return false;
      }
      if (hostFilter !== 'all' && s.hostId !== hostFilter) return false;
      if (groupFilter && s.groupId !== groupFilter) return false;
      if (q) {
        if (ftsMatchedIds.has(s.id) || ftsMatchedIds.has(s.rawId)) return true;
        const hay = `${s.title} ${s.workspace || ''} ${s.groupId || ''} ${s.hostName || ''} ${(s.tags || []).join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [
    sessions,
    showChildSubagents,
    effectiveFilter,
    triggerSessionIds,
    hostFilter,
    groupFilter,
    query,
    ftsMatchedIds,
  ]);

  const sortList = (list: UnifiedSession[]): UnifiedSession[] => {
    if (sortBy === 'size') {
      return list
        .slice()
        .sort(
          (a, b) =>
            (b.sizeBytes || 0) - (a.sizeBytes || 0) ||
            Date.parse(b.updatedAt || '0') - Date.parse(a.updatedAt || '0'),
        );
    }
    return (
      sortAndGroupSessions(list, {
        sortBy: sortBy as SessionSortMode,
        groupBy: 'none',
        customOrder,
      })[0]?.sessions || []
    );
  };

  const buckets = useMemo(() => {
    if (sortBy === 'last_updated') {
      return bucketOfficialSessions(sessions, {
        filter: effectiveFilter,
        hostId: hostFilter,
        groupId: groupFilter,
        query,
        includeChildren: showChildSubagents,
        triggerSessionIds,
        extraMatchedIds: ftsMatchedIds,
      });
    }
    const sortedAll = sortList(filteredSessions);
    const pinned: UnifiedSession[] = [];
    const unread: UnifiedSession[] = [];
    const idle: UnifiedSession[] = [];
    for (const s of sortedAll) {
      if (s.pinned) pinned.push(s);
      else if (s.unread) unread.push(s);
      else idle.push(s);
    }
    return { pinned, unread, idle };
  }, [
    sortBy,
    sessions,
    effectiveFilter,
    hostFilter,
    groupFilter,
    query,
    showChildSubagents,
    triggerSessionIds,
    ftsMatchedIds,
    filteredSessions,
    customOrder,
  ]);

  const groupedLists = useMemo(() => {
    if (groupBy === 'none') return [];
    const preSorted = sortBy === 'size' ? sortList(filteredSessions) : filteredSessions;
    return sortAndGroupSessions(preSorted, {
      sortBy: (sortBy === 'size' ? 'custom' : sortBy) as SessionSortMode,
      groupBy,
      customOrder: sortBy === 'size' ? preSorted.map((s) => s.id) : customOrder,
    });
  }, [filteredSessions, sortBy, groupBy, customOrder]);

  const visibleIdle = buckets.idle.slice(0, idleLimit);
  const remainingIdle = Math.max(0, buckets.idle.length - visibleIdle.length);

  const runningCount = sessions.filter(
    (s) => !s.parentConversationId && (s.status === 'running' || s.status === 'approval'),
  ).length;
  const unreadCount = sessions.filter(
    (s) =>
      !s.archived &&
      !s.parentConversationId &&
      s.unread &&
      (hostFilter === 'all' || s.hostId === hostFilter),
  ).length;
  const pendingCount = pendingApprovals.filter((a) => a.state === 'pending').length;
  const feedBadge = pendingCount + runningCount + unreadCount;

  const visibleOrderIds = useMemo(
    () =>
      groupBy !== 'none'
        ? groupedLists.flatMap((g) => g.sessions.map((s) => s.id))
        : [...buckets.pinned, ...buckets.unread, ...buckets.idle].map((s) => s.id),
    [groupBy, groupedLists, buckets],
  );

  const persistCustomOrder = (nextOrder: string[]) => {
    updatePrefs({ customSessionOrder: nextOrder });
    void updateSettings({ customSessionOrder: nextOrder });
  };

  const handleMoveCustom = (e: React.MouseEvent, sessionId: string, dir: 'up' | 'down') => {
    e.stopPropagation();
    const next = moveItemInCustomOrder(customOrder, visibleOrderIds, sessionId, dir);
    persistCustomOrder(next);
  };

  const defaultHomeHost =
    activeHost ||
    (settings.defaultHostId ? hosts.find((h) => h.id === settings.defaultHostId) : null) ||
    hosts.find((h) => hostStates[h.id]?.reachability === 'online') ||
    hosts[0] ||
    null;
  const defaultHomeWorkspace = defaultHomeHost?.defaultWorkspaces[0] || '~';

  const handleCommitRename = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!renameTarget || !renameText.trim()) return;
    const tags = tagsDraft
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    // CHAT-06 fix: pass tags array unconditionally (including [] when cleared!)
    await updateSession(renameTarget.id, {
      title: renameText.trim(),
      tags,
    });
    setRenameTarget(null);
    setRenameText('');
    setTagsDraft('');
  };

  const handleCreateGroup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newGroupName.trim()) return;
    await createGroup(newGroupName.trim());
    setNewGroupName('');
    setNewGroupOpen(false);
  };

  const renderRow = (s: UnifiedSession) => {
    const isRunning = s.status === 'running';
    const hasApproval = pendingApprovals.some((a) => a.state === 'pending' && a.sessionId === s.id);
    const ftsHit = query.trim().length >= 2 ? ftsMatches[s.id] || ftsMatches[s.rawId] : undefined;
    const sizeLabel = formatBytesSize(s.sizeBytes);

    return (
      <div
        key={s.id}
        draggable
        onDragStart={(e) => {
          setDraggedSessionId(s.id);
          e.dataTransfer.setData('application/x-agy-conversation', s.rawId || s.id);
          e.dataTransfer.setData('text/plain', `@conversation:${s.rawId || s.id} `);
        }}
        onDragOver={(e) => {
          if (sortBy === 'custom' && draggedSessionId && draggedSessionId !== s.id) {
            e.preventDefault();
          }
        }}
        onDrop={(e) => {
          if (sortBy === 'custom' && draggedSessionId && draggedSessionId !== s.id) {
            e.preventDefault();
            const next = reorderCustomSessionIds(customOrder, visibleOrderIds, draggedSessionId, s.id);
            persistCustomOrder(next);
          }
          setDraggedSessionId(null);
        }}
        className="w-full flex items-center gap-2 safe-px-4 py-2.5 hover:bg-[var(--g-hover)] active:bg-[var(--g-hover)] transition cursor-pointer"
        onClick={() => {
          if (scrollListRef.current) setHomeScrollTop(scrollListRef.current.scrollTop);
          void selectSession(s.id, true);
        }}
      >
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-1.5 min-w-0">
            {s.starred && <IconStar className="w-[12px] h-[12px] text-amber-400 shrink-0" />}
            {s.peerHostId && (
              <span className="text-[9.5px] font-mono px-1 py-0.5 rounded bg-[var(--g-cyan-soft)] g-cyan shrink-0">
                PEER · {s.peerHostId}
              </span>
            )}
            {s.goal && s.goal.phase === 'active' && (
              <span className="text-[9.5px] font-mono px-1 py-0.5 rounded bg-emerald-500/15 text-emerald-400 shrink-0">
                GOAL
              </span>
            )}
            {s.parentConversationId && (
              <span className="text-[9.5px] font-mono px-1 py-0.5 rounded bg-[var(--g-glass-card-2)] g-ink-3 shrink-0">
                Subagent
              </span>
            )}
            <span className="text-[14.5px] font-medium g-ink-1 truncate leading-snug">{s.title}</span>
          </div>
          <div className="flex items-center gap-1.5 text-[11px] g-ink-3 truncate mt-0.5">
            <span>{s.hostName}</span>
            <span>·</span>
            <span className="truncate">
              {workspaceBaseName(s.workspace)}
              {s.additionalDirs && s.additionalDirs.length > 0 ? ` (+${s.additionalDirs.length})` : ''}
            </span>
            {sizeLabel && (
              <span className="text-[10px] font-mono g-ink-4 shrink-0">· {sizeLabel}</span>
            )}
            {s.groupId && (
              <span className="px-1.5 py-0.5 rounded bg-[var(--g-glass-card-2)] text-[9.5px] font-mono g-ink-2 shrink-0">
                #{s.groupId}
              </span>
            )}
            {(s.tags || []).slice(0, 2).map((tag) => (
              <span
                key={tag}
                className="px-1 py-0.5 rounded bg-[var(--g-cyan-soft)] text-[9.5px] font-mono g-cyan shrink-0"
              >
                {tag}
              </span>
            ))}
          </div>
          {ftsHit?.snippet && (
            <div className="text-[11px] font-mono g-ink-2 truncate mt-1 pl-2 border-l-2 border-[var(--g-cyan-ring)]">
              <span className="g-cyan mr-1">[{ftsHit.matchedIn}]</span>
              {ftsHit.snippet}
            </div>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {hasApproval ? (
            <span className="prts-warn-tag">审批</span>
          ) : isRunning ? (
            <span className="inline-flex items-center gap-1 text-[11px] font-mono g-cyan">
              <span className="w-1.5 h-1.5 rounded-full bg-[var(--g-cyan)] animate-pulse" />
              运行
            </span>
          ) : s.unread ? (
            <span className="w-2 h-2 rounded-full bg-blue-500 shadow-[0_0_6px_rgba(59,130,246,0.7)]" aria-label="未读" />
          ) : (
            <span className="text-[12px] font-mono tabular-nums g-ink-3">{formatRelativeTime(s.updatedAt)}</span>
          )}

          {sortBy === 'custom' && (
            <div className="flex items-center gap-0.5 shrink-0">
              <button
                type="button"
                title="上移 (支持拖拽排序)"
                aria-label={`上移 ${s.title}`}
                onClick={(e) => handleMoveCustom(e, s.id, 'up')}
                className="g-ghost min-w-[34px] min-h-[34px] rounded flex items-center justify-center text-[11px] font-mono g-ink-3"
              >
                ↑
              </button>
              <button
                type="button"
                title="下移 (支持拖拽排序)"
                aria-label={`下移 ${s.title}`}
                onClick={(e) => handleMoveCustom(e, s.id, 'down')}
                className="g-ghost min-w-[34px] min-h-[34px] rounded flex items-center justify-center text-[11px] font-mono g-ink-3"
              >
                ↓
              </button>
            </div>
          )}

          <button
            type="button"
            aria-label={`操作 ${s.title}`}
            onClick={(e) => {
              e.stopPropagation();
              setActionSession(s);
            }}
            className="g-ghost min-w-[34px] min-h-[34px] rounded-lg flex items-center justify-center g-ink-3 hover:g-ink-1"
          >
            <IconMore />
          </button>
        </div>
      </div>
    );
  };

  const filters: Array<{ id: ExtendedSessionFilterMode; label: string }> = [
    { id: 'all', label: '全部' },
    { id: 'active', label: '运行中' },
    { id: 'pinned', label: '置顶' },
    { id: 'unread', label: '未读' },
    { id: 'starred', label: '星标' },
    { id: 'archived', label: '已归档' },
  ];

  const hasCustomSortOrGroup =
    sortBy !== 'last_updated' || groupBy !== 'none' || showChildSubagents;

  const handleSelectFilter = (id: ExtendedSessionFilterMode) => {
    if (id === 'active' || id === 'pinned') {
      setExtFilterOverride(id);
      setSessionFilter('all');
    } else {
      setExtFilterOverride(null);
      setSessionFilter(id as SessionFilterMode);
    }
  };

  return (
    <div className="flex flex-col flex-1 min-h-0 w-full relative z-10 overflow-hidden">
      {/* PRTS Top Header Bar (46px) */}
      <header className="g-chrome-top border-b g-rule shrink-0 z-20 safe-top safe-x">
        <div className="px-3 h-[46px] flex items-center gap-1.5 relative z-10">
          {isDesktop && sidebarCollapsed && (
            <button
              type="button"
              onClick={toggleSidebarCollapsed}
              title="展开侧边栏 (⌘B)"
              aria-label="展开侧边栏"
              className="g-ghost min-w-[34px] min-h-[34px] r-sm flex items-center justify-center g-ink-2 shrink-0"
            >
              <IconSidebar />
            </button>
          )}

          <span className="g-cyan shrink-0" style={{ filter: 'drop-shadow(0 0 6px var(--g-cyan-glow-soft))' }}>
            <IconAgy />
          </span>

          <button
            type="button"
            onClick={() => setOverlay('hosts')}
            aria-label="主机管理"
            className="g-card g-press prts-corner-tri h-8 px-2.5 r-sm flex items-center gap-1.5 text-[12px] font-medium g-ink-1 border g-rule-2 min-w-0 max-w-[168px]"
          >
            <span
              className="w-1.5 h-1.5 rotate-45 shrink-0"
              style={{
                background: activeHostOnline ? 'var(--g-online)' : 'var(--g-red)',
                boxShadow: activeHostOnline ? '0 0 6px var(--g-online-glow)' : 'none',
              }}
            />
            <span className="truncate">{activeHost ? activeHost.name : `全部主机 (${onlineCount}/${hosts.length})`}</span>
            <IconChevDown className="w-[11px] h-[11px] g-ink-3 shrink-0" />
          </button>

          <div className="flex-1" />

          <button
            type="button"
            onClick={() => setOverlay('palette')}
            title="全局命令面板 (⌘K)"
            aria-label="全局命令面板"
            className="g-ghost min-w-[34px] min-h-[34px] r-sm flex items-center justify-center g-ink-2"
          >
            <IconCommand />
          </button>

          <button
            type="button"
            onClick={() => setSearchOpen((v) => !v)}
            title="全文搜索会话"
            aria-label="搜索会话"
            className={`g-ghost min-w-[34px] min-h-[34px] r-sm flex items-center justify-center ${searchOpen ? 'g-cyan' : 'g-ink-2'}`}
          >
            <IconSearch />
          </button>

          <button
            type="button"
            onClick={() => setScreen('settings')}
            title="设置"
            aria-label="设置"
            className="g-ghost min-w-[34px] min-h-[34px] r-sm flex items-center justify-center g-ink-2"
          >
            <IconSettings />
          </button>
        </div>

        {searchOpen && (
          <div className="safe-px-3 pb-2 flex items-center gap-2">
            <div className="relative flex-1">
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="全文检索会话标题、历史消息正文、工作区或标签..."
                autoFocus
                className="w-full h-8 px-3 r-sm bg-[var(--g-glass-card)] border g-rule-2 text-[13px] g-ink-1 outline-none focus:border-[var(--g-cyan-ring)]"
              />
              {searchingFts && (
                <span className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[10px] font-mono g-cyan">
                  检索中...
                </span>
              )}
            </div>
            {query && (
              <button
                type="button"
                onClick={() => setQuery('')}
                aria-label="清空搜索"
                className="g-ghost min-w-[34px] min-h-[34px] r-sm flex items-center justify-center g-ink-3"
              >
                <IconClose className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        )}
      </header>

      {/* Main Scrollable Home Overview (scroll restored via homeScrollTop) */}
      <div
        ref={scrollListRef}
        onScroll={(e) => setHomeScrollTop((e.currentTarget as HTMLDivElement).scrollTop)}
        className="flex-1 overflow-y-auto phone-scroll pb-4"
      >
        <div className={isDesktop ? 'w-full max-w-[920px] mx-auto' : 'w-full'}>
          {/* Compact 4-Column PRTS Tactical Strip: 收件箱 | 运行中 | 自动化 | 插件 */}
          <div className="safe-px-4 py-2 grid grid-cols-4 gap-1.5 border-b g-rule">
            <button
              type="button"
              onClick={() => setOverlay('feeds')}
              aria-label="收件箱动态"
              className="g-card g-press px-2 py-1.5 r-sm flex items-center justify-between gap-1 text-left min-w-0"
            >
              <span className="flex items-center gap-1 min-w-0">
                <IconBell className="w-3.5 h-3.5 g-cyan shrink-0" />
                <span className="text-[11px] font-medium g-ink-1 truncate">收件箱</span>
              </span>
              {feedBadge > 0 && (
                <span className="px-1 py-0.5 r-xs bg-[var(--g-cyan-soft)] text-[9.5px] font-mono g-cyan shrink-0 leading-none">
                  {feedBadge}
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => setOverlay('running')}
              aria-label="运行中任务"
              className="g-card g-press px-2 py-1.5 r-sm flex items-center justify-between gap-1 text-left min-w-0"
            >
              <span className="flex items-center gap-1 min-w-0">
                <IconPlay className="w-3 h-3 g-cyan shrink-0" />
                <span className="text-[11px] font-medium g-ink-1 truncate">运行中</span>
              </span>
              {runningCount > 0 && (
                <span className="px-1 py-0.5 r-xs bg-[var(--g-cyan-soft)] text-[9.5px] font-mono g-cyan shrink-0 leading-none">
                  {runningCount}
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => {
                setPluginsTab('automations');
                setScreen('plugins');
              }}
              aria-label="自动化定时任务"
              className="g-card g-press px-2 py-1.5 r-sm flex items-center justify-between gap-1 text-left min-w-0"
            >
              <span className="flex items-center gap-1 min-w-0">
                <IconClock className="w-3.5 h-3.5 g-ink-2 shrink-0" />
                <span className="text-[11px] font-medium g-ink-1 truncate">自动化</span>
              </span>
              {triggers.length > 0 && (
                <span className="text-[9.5px] font-mono g-ink-3 shrink-0 leading-none">{triggers.length}</span>
              )}
            </button>

            <button
              type="button"
              onClick={() => {
                setPluginsTab('plugins');
                setScreen('plugins');
              }}
              aria-label="打开插件与 MCP"
              className="g-card g-press px-2 py-1.5 r-sm flex items-center justify-between gap-1 text-left min-w-0"
            >
              <span className="flex items-center gap-1 min-w-0">
                <IconPlugins className="w-3.5 h-3.5 g-ink-2 shrink-0" />
                <span className="text-[11px] font-medium g-ink-1 truncate">插件</span>
              </span>
              <IconChevRight className="w-[10px] h-[10px] g-ink-3 shrink-0" />
            </button>
          </div>

          {/* Inline New Group Form */}
          {newGroupOpen && (
            <form
              onSubmit={(e) => void handleCreateGroup(e)}
              className="safe-px-4 py-2 border-b g-rule flex items-center gap-2 g-card-2"
            >
              <input
                type="text"
                value={newGroupName}
                onChange={(e) => setNewGroupName(e.target.value)}
                placeholder="新分组名（如 backend, urgent）..."
                autoFocus
                className="flex-1 h-7 px-2.5 r-xs bg-[var(--g-glass-card)] border g-rule text-[12px] g-ink-1 outline-none focus:border-[var(--g-cyan-ring)]"
              />
              <button type="submit" className="g-cta h-7 px-3 text-[11px]">
                创建
              </button>
              <button
                type="button"
                onClick={() => setNewGroupOpen(false)}
                aria-label="取消新建分组"
                className="g-ghost min-w-[34px] min-h-[34px] r-xs flex items-center justify-center g-ink-3"
              >
                <IconClose className="w-3.5 h-3.5" />
              </button>
            </form>
          )}

          {/* Unified Filter Pill Row + Pinned PRTS [⇅ 排序/分组] Popover Button */}
          <div className="safe-px-4 py-2 flex items-center gap-2 border-b g-rule relative">
            <div className="flex-1 min-w-0 flex items-center gap-1.5 overflow-x-auto no-scrollbar">
              {filters.map((f) => (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => handleSelectFilter(f.id)}
                  className={`min-h-[34px] px-2.5 r-sm text-[11.5px] font-medium shrink-0 border transition ${
                    effectiveFilter === f.id
                      ? 'border-[var(--g-cyan-ring)] bg-[var(--g-cyan-soft)] g-cyan'
                      : 'border-[var(--g-rule)] g-ink-2'
                  }`}
                >
                  {f.label}
                </button>
              ))}

              {availableGroups.map((g) => (
                <span key={g} className="inline-flex items-center gap-0.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => setGroupFilter(groupFilter === g ? '' : g)}
                    className={`min-h-[34px] px-2.5 r-sm text-[11px] font-mono shrink-0 border transition ${
                      groupFilter === g
                        ? 'border-[var(--g-cyan-ring)] bg-[var(--g-cyan-soft)] g-cyan'
                        : 'border-[var(--g-rule)] g-ink-3'
                    }`}
                  >
                    #{g}
                  </button>
                  {groups.includes(g) && (
                    <button
                      type="button"
                      title={`删除分组 #${g}`}
                      aria-label={`删除分组 #${g}`}
                      onClick={() => void deleteGroup(g)}
                      className="g-ghost min-w-[34px] min-h-[34px] flex items-center justify-center text-[10px] g-ink-4 hover:text-rose-400"
                    >
                      ×
                    </button>
                  )}
                </span>
              ))}
            </div>

            {/* Pinned PRTS [⇅ 排序/分组] Popover Trigger */}
            <div ref={sortPopoverRef} className="relative shrink-0">
              <button
                type="button"
                aria-label="排序与分组"
                aria-expanded={sortPopoverOpen}
                onClick={() => setSortPopoverOpen((v) => !v)}
                className={`h-7 px-2 r-sm text-[11px] font-mono flex items-center gap-1 border transition shrink-0 ${
                  sortPopoverOpen || hasCustomSortOrGroup
                    ? 'border-[var(--g-cyan-ring)] bg-[var(--g-cyan-soft)] g-cyan'
                    : 'g-card g-rule-2 g-ink-2'
                }`}
              >
                <IconFilter className="w-3 h-3 shrink-0" />
                <span>排序/分组</span>
              </button>

              {sortPopoverOpen && (
                <div
                  role="dialog"
                  aria-label="排序与分组选项"
                  className="absolute right-0 top-full mt-1.5 z-30 w-[248px] g-sheet border g-rule-2 r-sm p-3 shadow-2xl space-y-3"
                  style={{ boxShadow: '0 14px 36px rgba(0,0,0,0.48)' }}
                >
                  <div>
                    <div className="text-[10px] font-mono uppercase tracking-wider g-ink-4 mb-1.5">排序方式</div>
                    <div className="grid grid-cols-2 gap-1">
                      {(
                        [
                          { id: 'last_updated', label: '最近更新' },
                          { id: 'last_user_prompt', label: '最近提问' },
                          { id: 'size', label: '占用空间' },
                          { id: 'custom', label: '自定义拖拽' },
                        ] as Array<{ id: ExtendedSortBy; label: string }>
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => void updateSettings({ sortBy: opt.id })}
                          className={`h-7 px-2 r-xs text-[11px] font-mono border text-left transition ${
                            sortBy === opt.id
                              ? 'border-[var(--g-cyan-ring)] bg-[var(--g-cyan-soft)] g-cyan font-medium'
                              : 'border-[var(--g-rule)] g-ink-2 hover:bg-[var(--g-hover)]'
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div>
                    <div className="text-[10px] font-mono uppercase tracking-wider g-ink-4 mb-1.5">分组方式</div>
                    <div className="grid grid-cols-2 gap-1">
                      {(
                        [
                          { id: 'none', label: '无分组' },
                          { id: 'workspace', label: '按工作区' },
                          { id: 'host', label: '按主机' },
                          { id: 'groupId', label: '按标签组' },
                        ] as Array<{ id: SessionGroupMode; label: string }>
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => void updateSettings({ groupBy: opt.id })}
                          className={`h-7 px-2 r-xs text-[11px] font-mono border text-left transition ${
                            groupBy === opt.id
                              ? 'border-[var(--g-cyan-ring)] bg-[var(--g-cyan-soft)] g-cyan font-medium'
                              : 'border-[var(--g-rule)] g-ink-2 hover:bg-[var(--g-hover)]'
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="pt-2 border-t g-rule space-y-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        setSortPopoverOpen(false);
                        setNewGroupOpen(true);
                      }}
                      className="w-full h-7 px-2.5 r-xs g-card text-[11.5px] font-mono g-ink-1 flex items-center gap-1.5 hover:border-[var(--g-cyan-ring)]"
                    >
                      <IconPlus className="w-3 h-3 g-cyan" />
                      <span>新建会话分组</span>
                    </button>

                    {childSessionCount > 0 && (
                      <button
                        type="button"
                        onClick={() => setShowChildSubagents((v) => !v)}
                        className={`w-full h-7 px-2.5 r-xs text-[11.5px] font-mono border flex items-center justify-between ${
                          showChildSubagents
                            ? 'border-[var(--g-cyan-ring)] bg-[var(--g-cyan-soft)] g-cyan'
                            : 'g-card g-ink-2'
                        }`}
                      >
                        <span>显示子代理会话</span>
                        <span>({childSessionCount})</span>
                      </button>
                    )}

                    {unreadCount > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          setSortPopoverOpen(false);
                          void markAllRead(hostFilter);
                        }}
                        aria-label="全部标为已读"
                        className="w-full h-7 px-2.5 r-xs g-card text-[11.5px] font-mono g-cyan flex items-center justify-between hover:border-[var(--g-cyan-ring)]"
                      >
                        <span>全部标为已读</span>
                        <span>({unreadCount})</span>
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Grouped vs Official Bucketed Session List */}
          {groupBy !== 'none' ? (
            groupedLists.length === 0 ? (
              <div className="py-12 text-center text-[13px] g-ink-3 safe-px-4">没有匹配的会话</div>
            ) : (
              groupedLists.map((grp) => (
                <section key={grp.key} className="pt-2">
                  <div className="w-full safe-px-4 py-1.5 flex items-center gap-1.5 text-[12px] font-medium g-ink-3">
                    <span>{grp.label}</span>
                    <span className="font-mono text-[10.5px]">({grp.sessions.length})</span>
                  </div>
                  {grp.sessions.map(renderRow)}
                </section>
              ))
            )
          ) : (
            <>
              {buckets.pinned.length > 0 && (
                <section className="pt-2">
                  <button
                    type="button"
                    onClick={() => setCollapsed((c) => ({ ...c, pinned: !c.pinned }))}
                    className="w-full safe-px-4 py-1.5 flex items-center gap-1.5 text-[12px] font-medium g-ink-3"
                  >
                    <span>已置顶</span>
                    <span className="font-mono text-[10.5px]">({buckets.pinned.length})</span>
                    {collapsed.pinned ? <IconChevRight className="w-3 h-3" /> : <IconChevDown className="w-3 h-3" />}
                  </button>
                  {!collapsed.pinned && buckets.pinned.map(renderRow)}
                </section>
              )}

              {buckets.unread.length > 0 && (
                <section className="pt-2">
                  <button
                    type="button"
                    onClick={() => setCollapsed((c) => ({ ...c, unread: !c.unread }))}
                    className="w-full safe-px-4 py-1.5 flex items-center gap-1.5 text-[12px] font-medium g-ink-3"
                  >
                    <span>未读</span>
                    <span className="font-mono text-[10.5px]">({buckets.unread.length})</span>
                    {collapsed.unread ? <IconChevRight className="w-3 h-3" /> : <IconChevDown className="w-3 h-3" />}
                  </button>
                  {!collapsed.unread && buckets.unread.map(renderRow)}
                </section>
              )}

              {buckets.idle.length > 0 && (
                <section className="pt-2">
                  <button
                    type="button"
                    onClick={() => setCollapsed((c) => ({ ...c, idle: !c.idle }))}
                    className="w-full safe-px-4 py-1.5 flex items-center gap-1.5 text-[12px] font-medium g-ink-3"
                  >
                    <span>{effectiveFilter === 'archived' ? '已归档' : '空闲'}</span>
                    <span className="font-mono text-[10.5px]">({buckets.idle.length})</span>
                    {collapsed.idle ? <IconChevRight className="w-3 h-3" /> : <IconChevDown className="w-3 h-3" />}
                  </button>
                  {!collapsed.idle && (
                    <>
                      {visibleIdle.map(renderRow)}
                      {remainingIdle > 0 && (
                        <button
                          type="button"
                          onClick={() => setIdleLimit((n) => n + 20)}
                          className="safe-px-4 py-2.5 text-[13px] g-ink-3 hover:g-ink-1 transition"
                        >
                          展开其余 {remainingIdle} 条
                        </button>
                      )}
                    </>
                  )}
                </section>
              )}

              {buckets.pinned.length === 0 && buckets.unread.length === 0 && buckets.idle.length === 0 && (
                <div className="py-12 text-center text-[13px] g-ink-3 safe-px-4">
                  没有匹配的会话，直接在下方选择项目或输入即可发起新对话
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* Collapsible Bottom Quick-Ask Bar on Mobile / Centered Full Composer on Desktop */}
      {!isDesktop && !composerExpanded ? (
        <div className="shrink-0 g-chrome border-t g-rule safe-bottom-float safe-px-3 pt-2 z-20">
          <div
            role="button"
            tabIndex={0}
            aria-label="展开快速提问输入框"
            onClick={() => setComposerExpanded(true)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                setComposerExpanded(true);
              }
            }}
            className="g-card prts-corner-tri r-sm h-11 px-3 flex items-center gap-2 cursor-pointer border g-rule-2 hover:border-[var(--g-cyan-ring)] transition"
          >
            <span className="text-[10.5px] font-mono g-cyan shrink-0 max-w-[132px] truncate">
              {defaultHomeHost?.name || 'ENDLINK'} · {workspaceBaseName(defaultHomeWorkspace)}
            </span>
            <span className="w-px h-3.5 bg-[var(--g-rule-2)] shrink-0" />
            <span className="text-[13px] g-ink-3 truncate flex-1">新会话或发问...</span>
            <button
              type="button"
              aria-label="新建会话"
              title="新建会话"
              onClick={(e) => {
                e.stopPropagation();
                setOverlay('new-session');
              }}
              className="g-cta min-w-[34px] min-h-[34px] r-xs flex items-center justify-center shrink-0"
              style={{ clipPath: 'none' }}
            >
              <IconPlus className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      ) : (
        <div className={`shrink-0 relative z-20 ${isDesktop ? 'w-full max-w-[920px] mx-auto' : 'w-full'}`}>
          {!isDesktop && (
            <div className="flex justify-end safe-px-3 -mb-1 pt-1">
              <button
                type="button"
                aria-label="收起输入框"
                title="收起输入框"
                onClick={() => setComposerExpanded(false)}
                className="g-card border g-rule-2 min-h-[34px] px-2.5 r-xs flex items-center gap-1 text-[10.5px] font-mono g-ink-3 hover:g-ink-1"
              >
                <IconChevDown className="w-3 h-3" />
                <span>收起</span>
              </button>
            </div>
          )}
          <Composer
            session={null}
            allowQuickStart
            quickHostId={defaultHomeHost?.id}
            quickWorkspace={defaultHomeWorkspace}
            draftModel={draftModel}
            draftThoughtLevel={draftThoughtLevel}
            draftMode={draftMode}
            disabled={homeOffline}
            commands={slashCommands}
            sessions={sessions}
            onSend={async (text, images, attachments) => {
              await quickStartPrompt(text, images, attachments);
            }}
            onCancel={async () => undefined}
            onOpenModelSheet={() => setOverlay('model')}
            onOpenSideQuestion={() => showToast('请先进入一个会话再使用 /btw', 'info')}
            onOpenForkSheet={() => showToast('请先进入一个会话再使用 /fork', 'info')}
            onOpenRewindSheet={() => showToast('请先进入一个会话再使用 /rewind', 'info')}
            onOpenRenameModal={() => showToast('请先进入一个会话再重命名', 'info')}
            onCompactSession={() => showToast('请先进入一个会话再压缩上下文', 'info')}
            onToast={showToast}
          />
        </div>
      )}

      {/* Per-Session Action Sheet (host-level compact/clean removed — canonical home is Settings -> Storage) */}
      {actionSession && (
        <ResponsiveSheet
          open={Boolean(actionSession)}
          onClose={() => setActionSession(null)}
          maxWidthClass="md:max-w-[440px]"
          ariaLabel="会话操作"
        >
          <div className="safe-px-4 pt-3 pb-4 space-y-1">
            <div className="flex items-center justify-between gap-2 pb-2 border-b g-rule">
              <div className="min-w-0">
                <div className="text-[13.5px] font-semibold g-ink-1 truncate">{actionSession.title}</div>
                <div className="text-[10.5px] font-mono g-ink-3 truncate">
                  {actionSession.rawId}
                  {actionSession.sizeBytes ? ` · ${formatBytesSize(actionSession.sizeBytes)}` : ''}
                </div>
              </div>
              <button
                type="button"
                aria-label="关闭会话操作菜单"
                onClick={() => setActionSession(null)}
                className="g-ghost min-w-[34px] min-h-[34px] r-sm flex items-center justify-center g-ink-3 shrink-0"
              >
                <IconClose />
              </button>
            </div>

            <button
              type="button"
              onClick={() => {
                const s = actionSession;
                setActionSession(null);
                insertIntoComposer(`@conversation:${s.rawId || s.id} `);
                showToast('已引用会话到输入框');
              }}
              className="w-full h-10 px-2 r-sm flex items-center gap-2.5 text-[13.5px] g-ink-1 hover:bg-[var(--g-hover)]"
            >
              <IconAt className="g-cyan" />
              <span>引用到输入框 (@conversation)</span>
            </button>

            <button
              type="button"
              onClick={() => {
                const s = actionSession;
                setActionSession(null);
                void updateSession(s.id, { pinned: !s.pinned });
              }}
              className="w-full h-10 px-2 r-sm flex items-center gap-2.5 text-[13.5px] g-ink-1 hover:bg-[var(--g-hover)]"
            >
              <IconPin className={actionSession.pinned ? 'g-cyan' : 'g-ink-2'} />
              <span>{actionSession.pinned ? '取消置顶' : '置顶会话 (Pin)'}</span>
            </button>

            <button
              type="button"
              onClick={() => {
                const s = actionSession;
                setActionSession(null);
                void updateSession(s.id, { starred: !s.starred });
              }}
              className="w-full h-10 px-2 r-sm flex items-center gap-2.5 text-[13.5px] g-ink-1 hover:bg-[var(--g-hover)]"
            >
              <IconStar className={actionSession.starred ? 'text-amber-400' : 'g-ink-2'} />
              <span>{actionSession.starred ? '取消星标' : '标星收藏 (Star)'}</span>
            </button>

            <button
              type="button"
              onClick={() => {
                const s = actionSession;
                setActionSession(null);
                void updateSession(s.id, { unread: !s.unread });
              }}
              className="w-full h-10 px-2 r-sm flex items-center gap-2.5 text-[13.5px] g-ink-1 hover:bg-[var(--g-hover)]"
            >
              <span className="w-2.5 h-2.5 rounded-full bg-blue-500 ml-0.5 mr-0.5" />
              <span>{actionSession.unread ? '标为已读' : '标为未读'}</span>
            </button>

            {availableGroups.length > 0 && (
              <div className="px-2 py-2 flex items-center justify-between gap-2">
                <span className="text-[12.5px] g-ink-2">分配分组</span>
                <select
                  aria-label="分配分组"
                  value={actionSession.groupId || ''}
                  onChange={(e) => {
                    const s = actionSession;
                    setActionSession(null);
                    void updateSession(s.id, { groupId: e.target.value });
                  }}
                  className="no-ios-zoom h-8 px-2 r-xs bg-[var(--g-glass-card)] border g-rule text-[12px] font-mono g-ink-1"
                >
                  <option value="">无分组</option>
                  {availableGroups.map((g) => (
                    <option key={g} value={g}>
                      #{g}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <button
              type="button"
              onClick={() => {
                const s = actionSession;
                setActionSession(null);
                setRenameTarget(s);
                setRenameText(s.title);
                setTagsDraft((s.tags || []).join(', '));
              }}
              className="w-full h-10 px-2 r-sm flex items-center gap-2.5 text-[13.5px] g-ink-1 hover:bg-[var(--g-hover)]"
            >
              <span className="w-[13px] text-center font-mono text-[12px] g-ink-2">Aa</span>
              <span>重命名与编辑标签</span>
            </button>

            <button
              type="button"
              onClick={() => {
                const s = actionSession;
                setActionSession(null);
                void forkSession(s.id);
              }}
              className="w-full h-10 px-2 r-sm flex items-center gap-2.5 text-[13.5px] g-ink-1 hover:bg-[var(--g-hover)]"
            >
              <IconFork className="g-ink-2" />
              <span>分叉新会话 (Fork)</span>
            </button>

            <button
              type="button"
              onClick={() => {
                const s = actionSession;
                setActionSession(null);
                void updateSession(s.id, { archived: !s.archived });
              }}
              className="w-full h-10 px-2 r-sm flex items-center gap-2.5 text-[13.5px] g-ink-1 hover:bg-[var(--g-hover)]"
            >
              <IconArchive className="g-ink-2" />
              <span>{actionSession.archived ? '恢复归档 (Restore)' : '归档会话 (Archive)'}</span>
            </button>

            <button
              type="button"
              onClick={() => {
                const s = actionSession;
                setActionSession(null);
                setConfirmDeleteTarget(s);
              }}
              className="w-full h-10 px-2 r-sm flex items-center gap-2.5 text-[13.5px] text-rose-400 hover:bg-[var(--g-hover)]"
            >
              <IconTrash />
              <span>归档并移除会话...</span>
            </button>
          </div>
        </ResponsiveSheet>
      )}

      {/* Permanent Delete Confirmation Modal (CHAT-05) */}
      {confirmDeleteTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ background: 'var(--g-drawer-scrim)', backdropFilter: 'blur(6px)' }}
          onClick={() => setConfirmDeleteTarget(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="归档或移除会话"
            className="g-sheet border g-rule-2 rounded-[14px] p-4 w-full max-w-sm max-h-[85dvh] overflow-y-auto space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="text-[14px] font-semibold text-rose-400">归档并移除会话？</div>
              <button
                type="button"
                aria-label="关闭归档对话框"
                onClick={() => setConfirmDeleteTarget(null)}
                className="g-ghost min-w-[34px] min-h-[34px] flex items-center justify-center g-ink-3"
              >
                <IconClose className="w-3.5 h-3.5" />
              </button>
            </div>
            <div className="text-[12.5px] g-ink-2 leading-relaxed">
              「<span className="g-ink-1 font-medium">{confirmDeleteTarget.title}</span>」将被归档并移出当前列表。DSH 会保留完整归档记录，可随时在「已归档」筛选下恢复。
            </div>
            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setConfirmDeleteTarget(null)}
                className="g-ghost min-h-[36px] px-3 rounded-lg text-[12px] g-ink-2"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => {
                  const s = confirmDeleteTarget;
                  setConfirmDeleteTarget(null);
                  void updateSession(s.id, { archived: true });
                }}
                className="g-card min-h-[36px] px-3 rounded-lg text-[12px] g-ink-1"
              >
                仅归档
              </button>
              <button
                type="button"
                onClick={() => {
                  const id = confirmDeleteTarget.id;
                  setConfirmDeleteTarget(null);
                  void deleteSession(id);
                }}
                className="min-h-[36px] px-3.5 rounded-lg text-[12px] font-medium text-white"
                style={{ background: 'var(--g-red)' }}
              >
                归档并移除
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Rename & Tags Modal (CHAT-06: clears tags cleanly when emptied) */}
      {renameTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ background: 'var(--g-drawer-scrim)', backdropFilter: 'blur(6px)' }}
          onClick={() => setRenameTarget(null)}
        >
          <form
            onSubmit={(e) => void handleCommitRename(e)}
            role="dialog"
            aria-modal="true"
            aria-label="重命名与标签"
            className="g-sheet border g-rule-2 rounded-[14px] p-4 w-full max-w-sm max-h-[85dvh] overflow-y-auto space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="text-[14px] font-semibold g-ink-1">重命名与标签</div>
              <button
                type="button"
                aria-label="关闭重命名对话框"
                onClick={() => setRenameTarget(null)}
                className="g-ghost min-w-[34px] min-h-[34px] flex items-center justify-center g-ink-3"
              >
                <IconClose className="w-3.5 h-3.5" />
              </button>
            </div>
            <input
              type="text"
              value={renameText}
              onChange={(e) => setRenameText(e.target.value)}
              autoFocus
              aria-label="会话标题"
              className="w-full h-9 px-3 rounded-lg bg-[var(--g-glass-card)] border g-rule-2 text-[14px] g-ink-1 outline-none focus:border-[var(--g-cyan-ring)]"
            />
            <input
              type="text"
              value={tagsDraft}
              onChange={(e) => setTagsDraft(e.target.value)}
              placeholder="标签（逗号分隔，清空保存即可移除所有标签）"
              aria-label="会话标签"
              className="w-full h-9 px-3 rounded-lg bg-[var(--g-glass-card)] border g-rule-2 text-[12.5px] font-mono g-ink-1 outline-none"
            />
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setRenameTarget(null)}
                className="g-ghost min-h-[36px] px-3 rounded-lg text-[12.5px] g-ink-2"
              >
                取消
              </button>
              <button type="submit" className="g-cta min-h-[36px] px-4 rounded-lg text-[12.5px] font-medium">
                保存
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
