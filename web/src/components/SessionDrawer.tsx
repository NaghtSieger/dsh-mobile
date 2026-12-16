import React, { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { useAppStore } from '../store';
import {
  bucketOfficialSessions,
  formatBytesSize,
  formatRelativeTime,
  isTopLevelSessionVisible,
  moveItemInCustomOrder,
  reorderCustomSessionIds,
  sortAndGroupSessions,
  workspaceBaseName,
  type SessionSortMode,
} from '../utils';
import type {
  ExtendedSessionFilterMode,
  ListViewMode,
  SessionSearchMatch,
  ThemeMode,
  UnifiedSession,
} from '../types';
import { hasOpenSheet, ResponsiveSheet } from './ui/ResponsiveSheet';
import {
  IconAgy,
  IconArchive,
  IconAt,
  IconChevDown,
  IconChevRight,
  IconClose,
  IconCommand,
  IconFolder,
  IconFork,
  IconGlobe,
  IconHome,
  IconMore,
  IconPin,
  IconPlugins,
  IconPlus,
  IconRestart,
  IconRhine,
  IconSearch,
  IconSettings,
  IconSidebar,
  IconStar,
  IconThemeMoon,
  IconThemeSun,
  IconTrash,
} from './Icons';

const THEME_CYCLE: ThemeMode[] = ['terminal', 'archive', 'dsh-dark', 'dsh-light', 'system'];
const THEME_LABELS: Record<ThemeMode, string> = {
  terminal: 'ENDLINK 终端暗',
  archive: 'ENDLINK 档案亮',
  'dsh-dark': 'DSH 深色',
  'dsh-light': 'DSH 浅色',
  system: '跟随系统',
};

export interface SessionDrawerProps {
  variant?: 'drawer' | 'sidebar';
}

interface WorkspaceGroup {
  key: string;
  hostId: string;
  hostName: string;
  workspace: string;
  workspaceLabel: string;
  online: boolean;
  sessions: UnifiedSession[];
}

export const SessionDrawer: React.FC<SessionDrawerProps> = ({ variant = 'drawer' }) => {
  const isSidebar = variant === 'sidebar';
  const {
    drawerOpen,
    setDrawerOpen,
    toggleSidebarCollapsed,
    hosts,
    hostStates,
    sessions,
    groups,
    triggers,
    pendingApprovals,
    activeSessionId,
    selectSession,
    listView,
    setListView,
    hostFilter,
    setHostFilter,
    prefs,
    updatePrefs,
    setTheme,
    screen,
    setScreen,
    setPluginsTab,
    overlay,
    setOverlay,
    refreshSessions,
    createSession,
    updateSession,
    updateSettings,
    deleteSession,
    forkSession,
    insertIntoComposer,
    showToast,
    settings,
  } = useAppStore();

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [ftsMatches, setFtsMatches] = useState<Record<string, SessionSearchMatch>>({});
  const [drawerFilter, setDrawerFilter] = useState<ExtendedSessionFilterMode>('all');
  const [drawerGroup, setDrawerGroup] = useState<string>('');
  const [collapsedKeys, setCollapsedKeys] = useState<Set<string>>(new Set());
  const [refreshing, setRefreshing] = useState(false);
  const [actionSession, setActionSession] = useState<UnifiedSession | null>(null);
  const [renameTarget, setRenameTarget] = useState<UnifiedSession | null>(null);
  const [renameText, setRenameText] = useState('');
  const [tagsDraft, setTagsDraft] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const touchStart = useRef<{ x: number; y: number } | null>(null);

  const onlineCount = useMemo(
    () => hosts.filter((h) => hostStates[h.id]?.reachability === 'online').length,
    [hosts, hostStates],
  );

  const approvalSessionIds = useMemo(
    () => new Set(pendingApprovals.filter((a) => a.state === 'pending').map((a) => a.sessionId)),
    [pendingApprovals],
  );

  const triggerSessionIds = useMemo(
    () => new Set(triggers.map((t) => t.lastSessionId).filter((x): x is string => Boolean(x))),
    [triggers],
  );

  const sortBy = settings.sortBy || 'last_updated';
  const customOrder = useMemo(
    () =>
      settings.customSessionOrder && settings.customSessionOrder.length > 0
        ? settings.customSessionOrder
        : prefs.customSessionOrder || [],
    [settings.customSessionOrder, prefs.customSessionOrder],
  );

  // Debounced full-text conversation search inside SessionDrawer (CHAT-02)
  useEffect(() => {
    if (!isSidebar && !drawerOpen) return;
    const q = searchQuery.trim();
    if (q.length < 2) {
      setFtsMatches({});
      return;
    }
    let cancelled = false;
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
        });
    }, 220);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [isSidebar, drawerOpen, searchQuery, hostFilter]);

  // Let sheets and other app overlays own Escape before drawer-local dialogs.
  useEffect(() => {
    if (overlay || (isSidebar ? !renameTarget && !confirmDeleteId : !drawerOpen)) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape' || ev.defaultPrevented || hasOpenSheet()) return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      if (renameTarget) setRenameTarget(null);
      else if (confirmDeleteId) setConfirmDeleteId(null);
      else setDrawerOpen(false);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [overlay, isSidebar, drawerOpen, renameTarget, confirmDeleteId, setDrawerOpen]);

  const ftsMatchedIds = useMemo(() => new Set(Object.keys(ftsMatches)), [ftsMatches]);

  const availableGroups = useMemo(() => {
    const set = new Set<string>(groups);
    for (const s of sessions) {
      if (s.groupId) set.add(s.groupId);
    }
    return Array.from(set).sort();
  }, [sessions, groups]);

  const visibleSessions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const base = sessions.filter((s) => {
      if (!isTopLevelSessionVisible(s, false)) return false;
      if (drawerFilter === 'archived') return Boolean(s.archived);
      if (s.archived) return false;
      if (drawerFilter === 'active' && s.status !== 'running' && s.status !== 'approval') return false;
      if (drawerFilter === 'pinned' && !s.pinned) return false;
      if (drawerFilter === 'unread' && !s.unread) return false;
      if (drawerFilter === 'starred' && !s.starred) return false;
      if (drawerFilter === 'scheduled') {
        const hasTrig = triggerSessionIds.has(s.id) || triggerSessionIds.has(s.rawId);
        const hasTag = (s.tags || []).some((t) => /sched|auto|cron/i.test(t));
        if (!hasTrig && !hasTag && !/\[cron\]|定时|auto/i.test(s.title)) return false;
      }
      if (hostFilter !== 'all' && s.hostId !== hostFilter) return false;
      if (drawerGroup && s.groupId !== drawerGroup) return false;
      if (q) {
        if (ftsMatchedIds.has(s.id) || ftsMatchedIds.has(s.rawId)) return true;
        const hay = `${s.title} ${s.workspace} ${s.hostName} ${s.groupId || ''} ${(s.tags || []).join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (sortBy === 'size') {
      return base
        .slice()
        .sort(
          (a, b) =>
            (b.sizeBytes || 0) - (a.sizeBytes || 0) ||
            Date.parse(b.updatedAt || '0') - Date.parse(a.updatedAt || '0'),
        );
    }
    return (
      sortAndGroupSessions(base, {
        sortBy: sortBy as SessionSortMode,
        groupBy: 'none',
        customOrder,
      })[0]?.sessions || base
    );
  }, [
    sessions,
    drawerFilter,
    triggerSessionIds,
    hostFilter,
    drawerGroup,
    searchQuery,
    ftsMatchedIds,
    sortBy,
    customOrder,
  ]);

  const officialBuckets = useMemo(
    () =>
      bucketOfficialSessions(visibleSessions, {
        filter: drawerFilter,
        hostId: hostFilter,
        groupId: drawerGroup,
        query: searchQuery,
        triggerSessionIds,
        extraMatchedIds: ftsMatchedIds,
      }),
    [visibleSessions, drawerFilter, hostFilter, drawerGroup, searchQuery, triggerSessionIds, ftsMatchedIds],
  );

  const workspaceGroups = useMemo<WorkspaceGroup[]>(() => {
    const map = new Map<string, WorkspaceGroup>();
    for (const s of visibleSessions) {
      const key = `${s.hostId}::${s.workspace || 'default'}`;
      let grp = map.get(key);
      if (!grp) {
        grp = {
          key,
          hostId: s.hostId,
          hostName: s.hostName || s.hostId,
          workspace: s.workspace || '~',
          workspaceLabel: workspaceBaseName(s.workspace || '~'),
          online: hostStates[s.hostId]?.reachability !== 'offline',
          sessions: [],
        };
        map.set(key, grp);
      }
      grp.sessions.push(s);
    }
    return Array.from(map.values());
  }, [visibleSessions, hostStates]);

  const defaultHost = useMemo(() => {
    if (settings.defaultHostId) {
      const found = hosts.find((h) => h.id === settings.defaultHostId);
      if (found) return found;
    }
    return hosts.find((h) => hostStates[h.id]?.reachability === 'online') || hosts[0] || null;
  }, [hosts, hostStates, settings.defaultHostId]);

  if (!isSidebar && !drawerOpen) return null;

  const currentTheme: ThemeMode = prefs.theme || settings.theme || 'terminal';
  const isLightTheme = currentTheme === 'archive' || currentTheme === 'dsh-light';
  const handleCycleTheme = () => {
    const idx = THEME_CYCLE.indexOf(currentTheme);
    const next = THEME_CYCLE[(idx + 1) % THEME_CYCLE.length];
    setTheme(next);
    showToast(`主题已切换: ${THEME_LABELS[next]}`);
  };

  const rowH = prefs.compactList ? 'min-h-9' : 'min-h-[41px]';
  const visibleIds = visibleSessions.map((s) => s.id);

  const persistCustomOrder = (nextOrder: string[]) => {
    updatePrefs({ customSessionOrder: nextOrder });
    void updateSettings({ customSessionOrder: nextOrder });
  };

  const toggleWorkspace = (key: string) => {
    setCollapsedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleQuickNewInWorkspace = (e: React.MouseEvent, grp: WorkspaceGroup) => {
    e.stopPropagation();
    void createSession({
      hostId: grp.hostId,
      workspace: grp.workspace,
      model: settings.defaultModel || undefined,
      thoughtLevel: settings.defaultThoughtLevel || undefined,
      mode: settings.defaultMode || undefined,
    });
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await refreshSessions();
    } finally {
      setRefreshing(false);
    }
  };

  const handleCommitRename = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!renameTarget || !renameText.trim()) return;
    const tags = tagsDraft
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    await updateSession(renameTarget.id, { title: renameText.trim(), tags });
    setRenameTarget(null);
  };

  const renderSessionRow = (s: UnifiedSession, nested: boolean) => {
    const active = s.id === activeSessionId;
    const isRunning = s.status === 'running';
    const needsAction = s.status === 'approval' || approvalSessionIds.has(s.id);
    const ftsHit = searchQuery.trim().length >= 2 ? ftsMatches[s.id] || ftsMatches[s.rawId] : undefined;

    return (
      <div
        key={s.id}
        draggable
        onDragStart={(e) => {
          setDraggedId(s.id);
          e.dataTransfer.setData('application/x-agy-conversation', s.rawId || s.id);
          e.dataTransfer.setData('text/plain', `@conversation:${s.rawId || s.id} `);
        }}
        onDragOver={(e) => {
          if (sortBy === 'custom' && draggedId && draggedId !== s.id) e.preventDefault();
        }}
        onDrop={(e) => {
          if (sortBy === 'custom' && draggedId && draggedId !== s.id) {
            e.preventDefault();
            persistCustomOrder(reorderCustomSessionIds(customOrder, visibleIds, draggedId, s.id));
          }
          setDraggedId(null);
        }}
        onClick={() => void selectSession(s.id, !isSidebar)}
        className={`g-srow ${active ? 'active' : ''} flex flex-col justify-center ${
          nested ? 'pl-[26px] pr-2.5' : 'px-3'
        } ${rowH} py-1 cursor-pointer select-none`}
      >
        <div className="flex items-center gap-2 w-full">
          {nested && <span className="prts-tree-tick" />}

          {isRunning ? (
            <span className="g-live-dot" />
          ) : needsAction ? (
            <span
              className="w-1.5 h-1.5 rotate-45 shrink-0"
              style={{ background: 'var(--g-ochre)', boxShadow: '0 0 6px rgba(250,204,21,0.55)' }}
            />
          ) : !nested ? (
            <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: 'var(--g-ink-4)' }} />
          ) : null}

          {s.pinned && <IconPin className="w-[11px] h-[11px] g-cyan shrink-0" />}
          {s.starred && <IconStar className="w-[11px] h-[11px] text-amber-400 shrink-0" />}

          <span
            className={`text-[13px] truncate flex-1 tracking-[-0.005em] ${
              active ? 'font-medium g-ink-1' : 'g-ink-2'
            }`}
          >
            {s.title || '未命名会话'}
          </span>

          {needsAction && <span className="prts-warn-tag shrink-0">待确认</span>}
          {!needsAction && s.unread && (
            <span className="w-1.5 h-1.5 rounded-full bg-blue-500 shrink-0" aria-label="未读" />
          )}

          {confirmDeleteId === s.id ? (
            <span className="inline-flex items-center gap-1 shrink-0" onClick={(e) => e.stopPropagation()}>
              <button
                type="button"
                aria-label={`归档并移除 ${s.title}`}
                onClick={() => {
                  setConfirmDeleteId(null);
                  void deleteSession(s.id);
                }}
                className="px-1.5 h-6 r-xs text-[10px] font-mono text-white"
                style={{ background: 'var(--g-red)' }}
              >
                归档
              </button>
              <button
                type="button"
                onClick={() => setConfirmDeleteId(null)}
                className="g-ghost px-1.5 h-6 text-[10px] font-mono g-ink-3"
              >
                取消
              </button>
            </span>
          ) : (
            <>
              {sortBy === 'size' && s.sizeBytes ? (
                <span className="text-[10px] font-mono g-ink-4 shrink-0">{formatBytesSize(s.sizeBytes)}</span>
              ) : !nested ? (
                <span className="text-[11px] g-ink-3 truncate max-w-[68px] shrink-0">
                  {workspaceBaseName(s.workspace)}
                </span>
              ) : null}

              {sortBy === 'custom' && (
                <span className="inline-flex items-center shrink-0" onClick={(e) => e.stopPropagation()}>
                  <button
                    type="button"
                    aria-label={`上移 ${s.title}`}
                    onClick={() =>
                      persistCustomOrder(moveItemInCustomOrder(customOrder, visibleIds, s.id, 'up'))
                    }
                    className="g-ghost w-5 h-5 text-[10px] font-mono g-ink-3"
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    aria-label={`下移 ${s.title}`}
                    onClick={() =>
                      persistCustomOrder(moveItemInCustomOrder(customOrder, visibleIds, s.id, 'down'))
                    }
                    className="g-ghost w-5 h-5 text-[10px] font-mono g-ink-3"
                  >
                    ↓
                  </button>
                </span>
              )}

              <button
                type="button"
                title="会话操作"
                aria-label={`操作会话 ${s.title}`}
                onClick={(e) => {
                  e.stopPropagation();
                  setActionSession(s);
                }}
                className="g-ghost w-6 h-6 flex items-center justify-center shrink-0 opacity-75 hover:opacity-100"
              >
                <IconMore className="w-3.5 h-3.5" />
              </button>
            </>
          )}

          <span className="text-[11px] g-ink-3 font-mono tabular-nums shrink-0">
            {formatRelativeTime(s.updatedAt)}
          </span>
        </div>

        {ftsHit?.snippet && (
          <div className="text-[10.5px] font-mono g-cyan truncate mt-0.5 pl-4">
            [{ftsHit.matchedIn}] {ftsHit.snippet}
          </div>
        )}
      </div>
    );
  };

  const panelContent = (
    <div
      className={
        isSidebar
          ? 'w-[260px] shrink-0 h-full g-drawer border-r g-rule-2 relative flex flex-col overflow-hidden'
          : 'w-[86%] max-w-[calc(360px+env(safe-area-inset-left,0px))] h-full g-drawer border-r g-rule-2 relative flex flex-col overflow-hidden anim-drawer'
      }
    >
      {/* Top Frosted PRTS Chrome */}
      <div className={`g-chrome prts-halftone border-b g-rule shrink-0 z-10 ${isSidebar ? '' : 'safe-top safe-left'}`}>
        {isSidebar ? (
          <div className="px-2.5 h-[46px] flex items-center gap-1.5 relative z-10">
            <span className="g-cyan shrink-0" style={{ filter: 'drop-shadow(0 0 6px var(--g-cyan-glow-soft))' }}>
              <IconAgy />
            </span>

            <button
              type="button"
              onClick={() => setOverlay('hosts')}
              title="切换或管理主机"
              className="g-press g-card prts-corner-tri h-7 px-2 r-sm flex items-center gap-1.5 text-[11.5px] font-medium g-ink-1 hover:border-[var(--g-cyan-ring)] min-w-0 flex-1"
            >
              <span
                className="w-1.5 h-1.5 rotate-45 shrink-0"
                style={{
                  background: onlineCount > 0 ? 'var(--g-online)' : 'var(--g-ink-4)',
                  boxShadow: onlineCount > 0 ? '0 0 7px var(--g-online-glow)' : 'none',
                }}
              />
              <span className="font-mono tabular-nums shrink-0">
                {onlineCount}/{hosts.length}
              </span>
              <span className="truncate">{hostFilter === 'all' ? '主机' : hosts.find((h) => h.id === hostFilter)?.name || '主机'}</span>
              <IconChevDown className="w-[10px] h-[10px] g-ink-3 shrink-0 ml-auto" />
            </button>

            <button
              type="button"
              onClick={() => setOverlay('new-session')}
              title="新建会话 (⌘N)"
              aria-label="新建会话"
              className="g-ghost w-7 h-7 r-sm flex items-center justify-center g-cyan shrink-0"
            >
              <IconPlus />
            </button>

            <button
              type="button"
              onClick={toggleSidebarCollapsed}
              title="收起侧边栏 (⌘B)"
              aria-label="收起侧边栏"
              className="g-ghost w-7 h-7 r-sm flex items-center justify-center g-ink-2 shrink-0"
            >
              <IconSidebar />
            </button>
          </div>
        ) : (
          <div className="px-2.5 h-[46px] flex items-center gap-1 relative z-10">
            <span className="g-cyan mr-0.5 shrink-0" style={{ filter: 'drop-shadow(0 0 6px var(--g-cyan-glow-soft))' }}>
              <IconAgy />
            </span>

            <button
              type="button"
              onClick={() => setOverlay('hosts')}
              className="g-press g-card prts-corner-tri h-7 px-2 r-sm flex items-center gap-1.5 text-[12px] font-medium g-ink-1 hover:border-[var(--g-cyan-ring)] shrink-0"
            >
              <span
                className="w-1.5 h-1.5 rotate-45 shrink-0"
                style={{
                  background: onlineCount > 0 ? 'var(--g-online)' : 'var(--g-ink-4)',
                  boxShadow: onlineCount > 0 ? '0 0 7px var(--g-online-glow)' : 'none',
                }}
              />
              <span className="font-mono tabular-nums">
                {onlineCount}/{hosts.length}
              </span>
              <span>在线</span>
              <span className="g-ink-3">
                <IconChevDown />
              </span>
            </button>

            {currentTheme === 'archive' ? (
              <span className="inline-flex items-center gap-1 ml-0.5 shrink-0">
                <span className="g-cyan">
                  <IconRhine />
                </span>
                <span className="prts-inv">ENDLINK</span>
              </span>
            ) : (
              <span className="prts-inv ml-0.5 shrink-0">ENDLINK</span>
            )}

            <div className="flex-1" />

            <button
              type="button"
              onClick={handleCycleTheme}
              title={`切换主题（当前: ${THEME_LABELS[currentTheme]}）`}
              aria-label="切换主题"
              className="g-ghost w-7 h-7 r-sm flex items-center justify-center"
            >
              {isLightTheme ? <IconThemeSun /> : <IconThemeMoon />}
            </button>

            <button
              type="button"
              onClick={() => setSearchOpen((v) => !v)}
            title="搜索会话"
            aria-label="搜索会话"
              className={`g-ghost w-7 h-7 r-sm flex items-center justify-center ${searchOpen ? 'g-cyan' : ''}`}
            >
              <IconSearch />
            </button>

            <button
              type="button"
              onClick={() => {
                setDrawerOpen(false);
                setScreen('settings');
              }}
              title="设置"
              aria-label="设置"
              className="g-ghost w-7 h-7 r-sm flex items-center justify-center"
            >
              <IconSettings />
            </button>
          </div>
        )}

        {/* Compact Pinned Navigation Links (首页 / 收件箱 & 插件 & MCP) */}
        <div className="px-2 py-1.5 border-t g-rule flex items-center gap-1 relative z-10">
          <button
            type="button"
            onClick={() => {
              if (!isSidebar) setDrawerOpen(false);
              setScreen('home');
            }}
            className={`flex-1 h-7 px-2 r-xs flex items-center gap-1.5 text-[11.5px] font-medium border transition min-w-0 ${
              screen === 'home'
                ? 'border-[var(--g-cyan-ring)] bg-[var(--g-cyan-soft)] g-cyan'
                : 'border-transparent hover:bg-[var(--g-hover)] g-ink-2'
            }`}
          >
            <IconHome className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">首页 / 收件箱</span>
          </button>
          <button
            type="button"
            onClick={() => {
              if (!isSidebar) setDrawerOpen(false);
              setPluginsTab('plugins');
              setScreen('plugins');
            }}
            className={`flex-1 h-7 px-2 r-xs flex items-center gap-1.5 text-[11.5px] font-medium border transition min-w-0 ${
              screen === 'plugins'
                ? 'border-[var(--g-cyan-ring)] bg-[var(--g-cyan-soft)] g-cyan'
                : 'border-transparent hover:bg-[var(--g-hover)] g-ink-2'
            }`}
          >
            <IconPlugins className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">插件 &amp; MCP</span>
          </button>
        </div>

        {/* Always-accessible inline search on Desktop Sidebar, toggleable on Mobile Drawer */}
        {(isSidebar || searchOpen) && (
          <div className="px-2.5 py-1.5 border-t g-rule flex items-center gap-1.5 relative z-10">
            <div className="relative flex-1 min-w-0">
              <input
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={isSidebar ? '检索会话...' : '全文搜索会话标题与消息内容...'}
                autoFocus={!isSidebar}
                className="w-full h-7 px-2.5 r-xs g-card text-[12px] g-ink-1 placeholder:text-[var(--g-ink-3)] outline-none focus:border-[var(--g-cyan-ring)]"
              />
            </div>
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label="清空搜索"
                className="g-ghost w-6 h-6 r-xs flex items-center justify-center shrink-0 g-ink-3"
              >
                <IconClose className="w-3 h-3" />
              </button>
            )}
            <button
              type="button"
              onClick={() => void handleRefresh()}
              title="同步会话列表"
              aria-label="同步会话列表"
              className="g-ghost w-7 h-7 r-xs flex items-center justify-center shrink-0"
            >
              <IconRestart className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin g-cyan' : ''}`} />
            </button>
          </div>
        )}

        {/* Host Tabs (non-clipping flex-1 min-w-0) + 3-Way ListView Mode */}
        <div data-host-tabs="1" className="px-2.5 h-9 flex items-center justify-between gap-2 border-t g-rule relative z-10">
          <div className="flex-1 min-w-0 flex items-center h-full gap-2.5 overflow-x-auto no-scrollbar">
            <button
              type="button"
              onClick={() => setHostFilter('all')}
              className={`relative h-full shrink-0 text-[12px] whitespace-nowrap transition ${
                hostFilter === 'all' ? 'font-medium g-ink-1' : 'g-ink-3 hover:opacity-80'
              }`}
            >
              全部
              {hostFilter === 'all' && <span className="g-tab-glow" />}
            </button>
            {hosts.map((h) => {
              const on = hostFilter === h.id;
              return (
                <button
                  key={h.id}
                  type="button"
                  onClick={() => setHostFilter(h.id)}
                  className={`relative h-full shrink-0 text-[12px] whitespace-nowrap transition ${
                    on ? 'font-medium g-ink-1' : 'g-ink-3 hover:opacity-80'
                  }`}
                >
                  {h.name}
                  {on && <span className="g-tab-glow" />}
                </button>
              );
            })}
          </div>

          <div className="flex items-center r-xs border g-rule g-card p-0.5 text-[10px] shrink-0">
            {(
              [
                { id: 'official', label: '分桶' },
                { id: 'project', label: '项目' },
                { id: 'recent', label: '时间' },
              ] as Array<{ id: ListViewMode; label: string }>
            ).map((v) => (
              <button
                key={v.id}
                type="button"
                onClick={() => setListView(v.id)}
                className={`px-1.5 py-0.5 r-xs transition ${
                  listView === v.id ? 'g-card-2 g-cyan font-semibold' : 'g-ink-3'
                }`}
              >
                {v.label}
              </button>
            ))}
          </div>
        </div>

        {/* Filter Pills Strip (All / Active / Pinned / Unread / Starred / Archived + Groups, CHAT-03) */}
        <div data-host-tabs="1" className="px-2.5 py-1.5 border-t g-rule flex items-center flex-wrap gap-1 relative z-10">
          {(
            [
              { id: 'all', label: '全部' },
              { id: 'active', label: '运行中' },
              { id: 'pinned', label: '置顶' },
              { id: 'unread', label: '未读' },
              { id: 'starred', label: '星标' },
              { id: 'archived', label: '归档' },
            ] as Array<{ id: ExtendedSessionFilterMode; label: string }>
          ).map((f) => (
            <button
              key={f.id}
              type="button"
              onClick={() => setDrawerFilter(f.id)}
              className={`h-6 px-1.5 r-xs text-[10.5px] shrink-0 border transition ${
                drawerFilter === f.id
                  ? 'border-[var(--g-cyan-ring)] bg-[var(--g-cyan-soft)] g-cyan font-medium'
                  : 'border-[var(--g-rule)] g-ink-3'
              }`}
            >
              {f.label}
            </button>
          ))}
          {availableGroups.map((g) => (
            <button
              key={g}
              type="button"
              onClick={() => setDrawerGroup(drawerGroup === g ? '' : g)}
              className={`h-6 px-2 r-xs text-[10.5px] font-mono shrink-0 border transition ${
                drawerGroup === g
                  ? 'border-[var(--g-cyan-ring)] bg-[var(--g-cyan-soft)] g-cyan'
                  : 'border-[var(--g-rule)] g-ink-3'
              }`}
            >
              #{g}
            </button>
          ))}
        </div>

        <div className="prts-stripe-band" />
      </div>

      {/* Scrolling Session List */}
      <div className={`flex-1 overflow-y-auto phone-scroll ${isSidebar ? 'pb-2' : 'pb-24 safe-left'}`}>
        {visibleSessions.length === 0 ? (
          <div className="py-14 px-5 text-center space-y-2.5">
            <div className="text-xs g-ink-3">暂无匹配会话</div>
            <button
              type="button"
              onClick={() => void handleRefresh()}
              className="g-ghost px-3 py-1.5 border g-rule text-[11.5px] font-mono inline-flex items-center gap-1.5"
            >
              <IconRestart className={refreshing ? 'animate-spin' : ''} />
              <span>刷新工作区会话</span>
            </button>
          </div>
        ) : listView === 'official' ? (
          <div className="space-y-2 pt-1.5">
            {officialBuckets.pinned.length > 0 && (
              <div>
                <div className="px-3.5 py-1 text-[10.5px] font-mono g-ink-4 uppercase">
                  已置顶 ({officialBuckets.pinned.length})
                </div>
                {officialBuckets.pinned.map((s) => renderSessionRow(s, false))}
              </div>
            )}
            {officialBuckets.unread.length > 0 && (
              <div>
                <div className="px-3.5 py-1 text-[10.5px] font-mono g-cyan uppercase">
                  未读 ({officialBuckets.unread.length})
                </div>
                {officialBuckets.unread.map((s) => renderSessionRow(s, false))}
              </div>
            )}
            {officialBuckets.idle.length > 0 && (
              <div>
                <div className="px-3.5 py-1 text-[10.5px] font-mono g-ink-4 uppercase">
                  {drawerFilter === 'archived' ? '已归档' : '最近'} ({officialBuckets.idle.length})
                </div>
                {officialBuckets.idle.map((s) => renderSessionRow(s, false))}
              </div>
            )}
          </div>
        ) : listView === 'project' ? (
          workspaceGroups.map((grp, wsIdx) => {
            const isOpen = !collapsedKeys.has(grp.key) || !!searchQuery.trim();
            return (
              <div key={grp.key} className={wsIdx > 0 ? 'mt-3 pt-2.5 border-t g-rule' : 'mt-1.5'}>
                <div
                  onClick={() => toggleWorkspace(grp.key)}
                  className="px-3 h-7 flex items-center gap-2 cursor-pointer select-none"
                >
                  <span className={`g-chev ${isOpen ? 'open' : ''} g-ink-3`}>
                    <IconChevRight />
                  </span>
                  <span className="text-[10px] font-mono tabular-nums g-ink-4 shrink-0">
                    {String(wsIdx + 1).padStart(2, '0')}
                  </span>
                  <span className="g-ink-3">
                    <IconFolder />
                  </span>
                  <span className="text-[13px] font-semibold tracking-[-0.015em] g-ink-1 truncate flex-1">
                    {grp.workspaceLabel}
                  </span>
                  <span className="text-[11px] g-ink-3 flex items-center gap-1.5 shrink-0">
                    <span className="truncate max-w-[70px]">{grp.hostName}</span>
                    <span
                      className="w-1.5 h-1.5 rotate-45"
                      style={{
                        background: grp.online ? 'var(--g-online)' : 'var(--g-ink-4)',
                        boxShadow: grp.online ? '0 0 6px var(--g-online-glow)' : 'none',
                      }}
                    />
                  </span>
                  <button
                    type="button"
                    onClick={(e) => handleQuickNewInWorkspace(e, grp)}
                    title={`在 ${grp.workspaceLabel} 新建会话`}
                    aria-label={`在 ${grp.workspaceLabel} 新建会话`}
                    className="g-ghost w-7 h-7 flex items-center justify-center ml-0.5 shrink-0"
                  >
                    <IconPlus />
                  </button>
                </div>

                <div className={`g-fold ${isOpen ? 'open' : ''}`}>
                  <div className="relative mt-1">
                    <div
                      className="absolute left-[22px] top-1 bottom-1 w-px"
                      style={{ background: 'var(--g-rule)' }}
                    />
                    {grp.sessions.map((s) => renderSessionRow(s, true))}
                  </div>
                </div>
              </div>
            );
          })
        ) : (
          <div>
            <div className="px-4 pt-3 pb-1.5 flex items-center justify-between text-[11px] g-ink-3">
              <span>近期会话</span>
              <span className="font-mono tabular-nums">{visibleSessions.length}</span>
            </div>
            {visibleSessions.map((s) => renderSessionRow(s, false))}
          </div>
        )}
      </div>

      {/* Footer: 4-Icon Utility Strip on Desktop Sidebar vs Clean New Session Bar on Mobile Drawer */}
      {isSidebar ? (
        <div className="g-chrome shrink-0 px-2 py-1.5 border-t g-rule flex items-center justify-around gap-1 z-10">
          <button
            type="button"
            onClick={() => setOverlay('hosts')}
            title="主机管理"
            aria-label="主机管理"
            className="g-ghost flex-1 h-8 r-sm flex items-center justify-center g-ink-2 hover:g-cyan"
          >
            <IconGlobe />
          </button>
          <button
            type="button"
            onClick={() => setOverlay('palette')}
            title="全局命令面板 (⌘K)"
            aria-label="全局命令面板"
            className="g-ghost flex-1 h-8 r-sm flex items-center justify-center g-ink-2 hover:g-cyan"
          >
            <IconCommand />
          </button>
          <button
            type="button"
            onClick={() => setScreen('settings')}
            title="设置 (⌘,)"
            aria-label="设置"
            className={`g-ghost flex-1 h-8 r-sm flex items-center justify-center hover:g-cyan ${
              screen === 'settings' ? 'g-cyan' : 'g-ink-2'
            }`}
          >
            <IconSettings />
          </button>
          <button
            type="button"
            onClick={handleCycleTheme}
            title={`切换主题（当前: ${THEME_LABELS[currentTheme]}）`}
            aria-label="切换主题"
            className="g-ghost flex-1 h-8 r-sm flex items-center justify-center g-ink-2 hover:g-cyan"
          >
            {isLightTheme ? <IconThemeSun /> : <IconThemeMoon />}
          </button>
        </div>
      ) : (
        <div className="g-chrome absolute left-0 right-0 bottom-0 safe-pl-3 pr-3 pt-2 border-t g-rule flex items-center gap-2 z-10 safe-bottom">
          <button
            type="button"
            onClick={() => setOverlay('new-session')}
            className="g-press g-card prts-corner-tri flex-1 h-9 px-3 r-sm hover:border-[var(--g-cyan-ring)] flex items-center justify-between text-[12.5px] g-ink-1 min-w-0"
          >
            <span className="flex items-center gap-1.5 font-medium shrink-0">
              <span className="g-cyan">
                <IconPlus />
              </span>
              <span>新会话</span>
            </span>
            <span className="text-[11px] g-ink-3 font-mono truncate ml-2">
              {defaultHost?.name || '选择主机'}
            </span>
          </button>
        </div>
      )}
    </div>
  );

  const modals = (
    <>
      {/* Context Action Sheet */}
      {actionSession && (
        <ResponsiveSheet
          open={Boolean(actionSession)}
          onClose={() => setActionSession(null)}
          maxWidthClass="md:max-w-[420px]"
          zIndexClass="z-50"
          ariaLabel="会话操作"
        >
          <div className="safe-px-4 pt-3 pb-4 space-y-1">
            <div className="flex items-center justify-between pb-2 border-b g-rule">
              <span className="text-[13.5px] font-semibold g-ink-1 truncate">{actionSession.title}</span>
              <button
                type="button"
                aria-label="关闭会话操作"
                onClick={() => setActionSession(null)}
                className="g-ghost w-7 h-7 r-sm flex items-center justify-center"
              >
                <IconClose />
              </button>
            </div>
            <button
              type="button"
              onClick={() => {
                const s = actionSession;
                setActionSession(null);
                if (!isSidebar) setDrawerOpen(false);
                insertIntoComposer(`@conversation:${s.rawId || s.id} `);
                showToast('已引用会话到输入框');
              }}
              className="w-full h-9 px-2 r-sm flex items-center gap-2.5 text-[13px] g-ink-1 hover:bg-[var(--g-hover)]"
            >
              <IconAt className="g-cyan" />
              <span>引用到当前对话 (@conversation)</span>
            </button>
            <button
              type="button"
              onClick={() => {
                const s = actionSession;
                setActionSession(null);
                void updateSession(s.id, { pinned: !s.pinned });
              }}
              className="w-full h-9 px-2 r-sm flex items-center gap-2.5 text-[13px] g-ink-1 hover:bg-[var(--g-hover)]"
            >
              <IconPin className={actionSession.pinned ? 'g-cyan' : 'g-ink-2'} />
              <span>{actionSession.pinned ? '取消置顶' : '置顶 (Pin)'}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                const s = actionSession;
                setActionSession(null);
                void updateSession(s.id, { starred: !s.starred });
              }}
              className="w-full h-9 px-2 r-sm flex items-center gap-2.5 text-[13px] g-ink-1 hover:bg-[var(--g-hover)]"
            >
              <IconStar className={actionSession.starred ? 'text-amber-400' : 'g-ink-2'} />
              <span>{actionSession.starred ? '取消星标' : '标星 (Star)'}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                const s = actionSession;
                setActionSession(null);
                void updateSession(s.id, { unread: !s.unread });
              }}
              className="w-full h-9 px-2 r-sm flex items-center gap-2.5 text-[13px] g-ink-1 hover:bg-[var(--g-hover)]"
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
                  className="h-8 px-2 r-xs bg-[var(--g-glass-card)] border g-rule text-[12px] font-mono g-ink-1"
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
              className="w-full h-9 px-2 r-sm flex items-center gap-2.5 text-[13px] g-ink-1 hover:bg-[var(--g-hover)]"
            >
              <span className="w-[13px] font-mono text-[11px] g-ink-2">Aa</span>
              <span>重命名与标签</span>
            </button>
            <button
              type="button"
              onClick={() => {
                const s = actionSession;
                setActionSession(null);
                void forkSession(s.id);
              }}
              className="w-full h-9 px-2 r-sm flex items-center gap-2.5 text-[13px] g-ink-1 hover:bg-[var(--g-hover)]"
            >
              <IconFork className="g-ink-2" />
              <span>分叉会话 (Fork)</span>
            </button>
            <button
              type="button"
              onClick={() => {
                const s = actionSession;
                setActionSession(null);
                void updateSession(s.id, { archived: !s.archived });
              }}
              className="w-full h-9 px-2 r-sm flex items-center gap-2.5 text-[13px] g-ink-1 hover:bg-[var(--g-hover)]"
            >
              <IconArchive className="g-ink-2" />
              <span>{actionSession.archived ? '恢复归档 (Restore)' : '归档会话 (Archive)'}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                const s = actionSession;
                setActionSession(null);
                setConfirmDeleteId(s.id);
              }}
            className="w-full h-9 px-2 r-sm flex items-center gap-2.5 text-[13px] text-rose-400 hover:bg-[var(--g-hover)]"
          >
            <IconTrash />
            <span>归档并移除会话...</span>
          </button>
          </div>
        </ResponsiveSheet>
      )}

      {/* Rename & Tags Modal */}
      {renameTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ background: 'var(--g-drawer-scrim)' }}
          onClick={() => setRenameTarget(null)}
        >
          <form
            onSubmit={(e) => void handleCommitRename(e)}
            role="dialog"
            aria-modal="true"
            aria-label="重命名与标签"
            className="g-sheet border g-rule-2 r-sm p-4 w-full max-w-sm max-h-[85dvh] overflow-y-auto space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="text-[14px] font-semibold g-ink-1">重命名与标签</div>
              <button
                type="button"
                aria-label="关闭重命名对话框"
                onClick={() => setRenameTarget(null)}
                className="g-ghost w-7 h-7 flex items-center justify-center g-ink-3"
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
              className="w-full h-9 px-3 r-sm bg-[var(--g-glass-card)] border g-rule-2 text-[14px] g-ink-1 outline-none focus:border-[var(--g-cyan-ring)]"
            />
            <input
              type="text"
              value={tagsDraft}
              onChange={(e) => setTagsDraft(e.target.value)}
              placeholder="标签（逗号分隔，清空保存即移除）"
              aria-label="会话标签"
              className="w-full h-9 px-3 r-sm bg-[var(--g-glass-card)] border g-rule-2 text-[12.5px] font-mono g-ink-1 outline-none"
            />
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setRenameTarget(null)} className="g-ghost h-8 px-3 text-[12px]">
                取消
              </button>
              <button type="submit" className="g-cta h-8 px-4 text-[12px] font-medium">
                保存
              </button>
            </div>
          </form>
        </div>
      )}
    </>
  );

  if (isSidebar) {
    return (
      <>
        {panelContent}
        {modals}
      </>
    );
  }

  return (
    <div
      className="fixed inset-0 z-[35] flex overflow-hidden"
      onTouchStart={(e) => {
        const target = e.target as HTMLElement | null;
        if (target?.closest('[data-host-tabs]')) {
          touchStart.current = null;
          return;
        }
        const t = e.touches[0];
        touchStart.current = t ? { x: t.clientX, y: t.clientY } : null;
      }}
      onTouchCancel={() => {
        touchStart.current = null;
      }}
      onTouchEnd={(e) => {
        const start = touchStart.current;
        const end = e.changedTouches[0];
        touchStart.current = null;
        if (start && end && start.x - end.clientX > 65 && Math.abs(start.y - end.clientY) < 55) {
          setDrawerOpen(false);
        }
      }}
    >
      {panelContent}

      {/* 14% Blurred Backdrop Click-to-Close */}
      <div
        onClick={() => setDrawerOpen(false)}
        title="点击返回当前对话"
        className="flex-1 h-full cursor-pointer flex items-center justify-center anim-fade"
        style={{
          background: 'var(--g-drawer-scrim)',
          backdropFilter: 'blur(8px)',
          WebkitBackdropFilter: 'blur(8px)',
        }}
      >
        <div className="w-[3px] h-11 rounded-full" style={{ background: 'rgba(255, 255, 255, 0.56)' }} />
      </div>

      {modals}
    </div>
  );
};
