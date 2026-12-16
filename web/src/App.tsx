import React, { Component, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api';
import { AppStoreProvider, useAppStore, useIsDesktop } from './store';
import {
  attachNativeAppListeners,
  isNativePlatform,
  openExternalUrl,
  registerNativeNotifications,
  scheduleNativeLocalNotification,
  syncNativeStatusBar,
} from './native';
import { matchGlobalShortcut } from './utils';
import { ArtifactsSheet } from './components/ArtifactsSheet';
import { AuxPaneSheet } from './components/AuxPaneSheet';
import { BootSplash } from './components/BootSplash';
import { ChatScreen } from './components/ChatScreen';
import { CommandPalette } from './components/CommandPalette';
import { FeedsSheet } from './components/FeedsSheet';
import { GitSheet } from './components/GitSheet';
import { HomeScreen } from './components/HomeScreen';
import { HostsSheet, RestartConfirmDialog } from './components/HostsSheet';
import { IconRestart, IconWifiOff } from './components/Icons';
import { ModelSheet, NewSessionSheet } from './components/ModelSheet';
import { OverviewSheet } from './components/OverviewSheet';
import { PluginsScreen } from './components/PluginsScreen';
import { QrSheet } from './components/QrSheet';
import { RunningTasksSheet } from './components/RunningTasksSheet';
import { SessionDrawer } from './components/SessionDrawer';
import { SettingsScreen } from './components/SettingsScreen';
import { ShortcutsModal } from './components/ShortcutsModal';
import { SwarmSheet } from './components/SwarmSheet';

interface ErrorBoundaryState {
  error: Error | null;
}

class AppErrorBoundary extends Component<{ children: React.ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  render() {
    if (this.state.error) {
      return (
        <div className="g-root t-terminal flex flex-col items-center justify-center text-center safe-p-6">
          <div className="g-card prts-corner-tri r-sm p-5 max-w-sm w-full space-y-3">
            <div className="flex items-center justify-center gap-2">
              <span className="prts-warn-tag">FATAL</span>
              <span className="text-[14px] font-semibold g-ink-1">界面渲染异常</span>
            </div>
            <div className="text-[12px] font-mono g-ink-2 break-words select-text">
              {this.state.error.message || '未知运行时错误'}
            </div>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="g-cta w-full h-10 text-[13px] font-medium"
            >
              重新加载终端
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

type ConcreteTheme = 'terminal' | 'archive' | 'dsh-dark' | 'dsh-light';

const THEME_PALETTES: Record<ConcreteTheme, { canvas: string; chrome: string; isLight: boolean; className: string }> = {
  terminal: { canvas: '#07090d', chrome: '#0b0f17', isLight: false, className: 't-terminal' },
  archive: { canvas: '#f2eee6', chrome: '#faf7f0', isLight: true, className: 't-archive' },
  'dsh-dark': { canvas: '#0e1117', chrome: '#131720', isLight: false, className: 't-dsh-dark' },
  'dsh-light': { canvas: '#f8fafc', chrome: '#ffffff', isLight: true, className: 't-dsh-light' },
};

const MODE_CYCLE = ['default', 'accept-edits', 'auto', 'plan'] as const;

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    const type = ((target as HTMLInputElement).type || 'text').toLowerCase();
    return !['button', 'checkbox', 'radio', 'submit', 'reset', 'range'].includes(type);
  }
  return target.isContentEditable;
}

const AppShell: React.FC = () => {
  const {
    conn,
    wsStatus,
    loading,
    lastError,
    prefs,
    settings,
    screen,
    drawerOpen,
    sidebarCollapsed,
    overlay,
    authRequired,
    toast,
    activeSession,
    splitSessionId,
    pendingApprovals,
    draftMode,
    setScreen,
    goBackScreen,
    setDrawerOpen,
    toggleSidebarCollapsed,
    setOverlay,
    openAppLink,
    setSplitSessionId,
    setDraftMode,
    setFocusedApprovalId,
    setFocusedQuestionId,
    openAuxPane,
    selectSession,
    updateSession,
    resolveApproval,
    installPlugin,
    reconnectWsNow,
    refreshBootstrap,
  } = useAppStore();

  const isDesktop = useIsDesktop();

  const [showSplash, setShowSplash] = useState<boolean>(() => prefs.bootSplashEnabled);
  const [browserOnline, setBrowserOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine !== false : true,
  );
  const [systemPrefersLight, setSystemPrefersLight] = useState<boolean>(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: light)').matches
      : false,
  );

  // Listen to OS prefers-color-scheme for Adaptive / System theme mode (ECO-SET-03)
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia('(prefers-color-scheme: light)');
    const onChange = (ev: MediaQueryListEvent) => setSystemPrefersLight(ev.matches);
    setSystemPrefersLight(mql.matches);
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, []);

  // Track browser online/offline state for global connectivity strip (PROTO-21)
  useEffect(() => {
    const onOnline = () => setBrowserOnline(true);
    const onOffline = () => setBrowserOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  const rawTheme = prefs.theme || settings.theme || 'terminal';
  const resolvedTheme = useMemo<ConcreteTheme>(() => {
    if (rawTheme === 'system') {
      return systemPrefersLight
        ? prefs.lightColorScheme || settings.lightColorScheme || 'dsh-light'
        : prefs.darkColorScheme || settings.darkColorScheme || 'dsh-dark';
    }
    if (rawTheme === 'archive' || rawTheme === 'dsh-dark' || rawTheme === 'dsh-light' || rawTheme === 'terminal') {
      return rawTheme;
    }
    return 'terminal';
  }, [
    rawTheme,
    systemPrefersLight,
    prefs.lightColorScheme,
    prefs.darkColorScheme,
    settings.lightColorScheme,
    settings.darkColorScheme,
  ]);

  const palette = THEME_PALETTES[resolvedTheme];
  const handleSplashDone = useCallback(() => setShowSplash(false), []);
  const handlePreviewSplash = useCallback(() => setShowSplash(true), []);

  useEffect(() => {
    document.documentElement.style.backgroundColor = palette.chrome;
    document.documentElement.style.colorScheme = palette.isLight ? 'light' : 'dark';
    document.documentElement.dataset.theme = resolvedTheme;
    document.body.style.backgroundColor = palette.canvas;
    document.querySelectorAll('meta[name="theme-color"]').forEach((node) => node.remove());
    const nextMeta = document.createElement('meta');
    nextMeta.name = 'theme-color';
    nextMeta.content = palette.chrome;
    document.head.appendChild(nextMeta);
    const fav = document.getElementById('endlink-favicon') as HTMLLinkElement | null;
    if (fav) {
      fav.href = palette.isLight ? './icons/icon-light-192.png?v=2' : './icons/icon-dark-192.png?v=2';
    }
    const appleIcon = document.getElementById('endlink-apple-icon') as HTMLLinkElement | null;
    if (appleIcon) {
      appleIcon.href = palette.isLight
        ? './icons/apple-touch-icon-light.png?v=2'
        : './icons/apple-touch-icon-dark.png?v=2';
    }
    void syncNativeStatusBar(resolvedTheme);
    window.dispatchEvent(
      new CustomEvent('agy:theme-changed', {
        detail: { theme: resolvedTheme, isLight: palette.isLight },
      }),
    );
  }, [palette, resolvedTheme]);

  // Sync auth config to Service Worker & handle push lock-screen approval actions (PROTO-19)
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;
    const syncAuth = () => {
      navigator.serviceWorker.controller?.postMessage({
        type: 'agy_sw_auth',
        serverUrl: conn.serverUrl,
        token: conn.token,
      });
    };
    syncAuth();
    navigator.serviceWorker.ready
      .then((reg) => {
        reg.active?.postMessage({
          type: 'agy_sw_auth',
          serverUrl: conn.serverUrl,
          token: conn.token,
        });
      })
      .catch(() => undefined);

    const onSwMessage = (event: MessageEvent) => {
      const data = event.data as {
        type?: string;
        sessionId?: string;
        approvalId?: string;
        decision?: 'allow' | 'deny';
      } | null;
      if (data?.type === 'resolve_approval_from_push' && data.approvalId && data.decision) {
        if (data.sessionId) void selectSession(data.sessionId, true);
        void resolveApproval(data.approvalId, data.decision);
      } else if (data?.type === 'approval_resolved_from_sw') {
        void refreshBootstrap();
      }
    };
    navigator.serviceWorker.addEventListener('message', onSwMessage);
    return () => navigator.serviceWorker.removeEventListener('message', onSwMessage);
  }, [conn.serverUrl, conn.token, resolveApproval, selectSession, refreshBootstrap]);

  // Capacitor native Push / Local Notifications & hardware backButton stack (PROTO-20, PROTO-24)
  const navStateRef = useRef({ overlay, drawerOpen, splitSessionId, screen, authRequired });
  navStateRef.current = { overlay, drawerOpen, splitSessionId, screen, authRequired };

  useEffect(() => {
    if (!isNativePlatform()) return;
    const detachBack = attachNativeAppListeners({
      onBackButton: () => {
        const st = navStateRef.current;
        if (st.overlay && !(st.authRequired && st.overlay === 'qr')) {
          setOverlay(null);
          return true;
        }
        if (st.drawerOpen) {
          setDrawerOpen(false);
          return true;
        }
        if (st.splitSessionId) {
          setSplitSessionId(null);
          return true;
        }
        if (st.screen === 'settings' || st.screen === 'plugins') {
          goBackScreen('chat');
          return true;
        }
        if (st.screen === 'chat') {
          setScreen('home');
          return true;
        }
        return false;
      },
    });

    let pushCleanups: Array<() => void> = [];
    if (settings.notificationsEnabled !== false) {
      void registerNativeNotifications({
        onDeviceToken: (token, platform) => {
          void api.registerDevicePush({ token, platform }).catch(() => undefined);
        },
        onNotificationAction: ({ sessionId, approvalId, questionId }) => {
          if (approvalId) setFocusedApprovalId(approvalId);
          if (questionId) setFocusedQuestionId(questionId);
          if (sessionId) void selectSession(sessionId, true);
        },
      }).then((res) => {
        pushCleanups = res.cleanups;
      });
    }

    return () => {
      detachBack();
      for (const fn of pushCleanups) fn();
    };
  }, [
    settings.notificationsEnabled,
    setOverlay,
    setDrawerOpen,
    setSplitSessionId,
    setScreen,
    goBackScreen,
    setFocusedApprovalId,
    setFocusedQuestionId,
    selectSession,
  ]);

  // Fire local native notification on new background approval when running inside Capacitor
  const seenNativeApprovalsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!isNativePlatform() || settings.notificationsEnabled === false) return;
    for (const appr of pendingApprovals) {
      if (appr.state !== 'pending' || seenNativeApprovalsRef.current.has(appr.id)) continue;
      seenNativeApprovalsRef.current.add(appr.id);
      if (typeof document !== 'undefined' && document.hidden) {
        void scheduleNativeLocalNotification({
          title: `待确认 · ${appr.hostName}`,
          body: appr.title || appr.command,
          sessionId: appr.sessionId,
          approvalId: appr.id,
        });
      }
    }
  }, [pendingApprovals, settings.notificationsEnabled]);

  // Global keyboard shortcuts (ECO-KEY-01)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;

      if (e.key === 'Escape') {
        if (overlay && !(authRequired && overlay === 'qr')) {
          setOverlay(null);
        } else if (drawerOpen) {
          setDrawerOpen(false);
        }
        return;
      }

      const mod = e.metaKey || e.ctrlKey;

      // Cmd+Option+O / Ctrl+Alt+O -> Toggle OverviewSheet (e.code === 'KeyO' handles macOS Option+O = 'ø')
      if (mod && e.altKey && (e.code === 'KeyO' || e.key.toLowerCase() === 'o')) {
        e.preventDefault();
        setOverlay(overlay === 'overview' ? null : 'overview');
        return;
      }

      // Cmd/Ctrl + , -> Open / close Settings
      if (mod && !e.altKey && !e.shiftKey && e.key === ',') {
        e.preventDefault();
        setOverlay(null);
        setScreen(screen === 'settings' ? 'chat' : 'settings');
        return;
      }

      // Cmd/Ctrl + Shift + N -> New Session
      if (mod && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        setOverlay('new-session');
        return;
      }

      // Cmd/Ctrl + F -> In-session conversation search when on chat screen with no modal overlay
      if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f' && screen === 'chat' && !overlay) {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent('agy:find-in-chat'));
        return;
      }

      // Ctrl + M (without Cmd) -> Toggle Voice Dictation
      if (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'm') {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent('agy:toggle-dictation'));
        return;
      }

      // Shift + Tab -> Cycle Execution Mode (Default -> Accept Edits -> Auto -> Plan)
      if (e.shiftKey && !mod && !e.altKey && e.key === 'Tab' && screen === 'chat' && !overlay) {
        e.preventDefault();
        const currIdx = MODE_CYCLE.indexOf((draftMode || 'default') as (typeof MODE_CYCLE)[number]);
        const nextMode = MODE_CYCLE[(currIdx + 1) % MODE_CYCLE.length];
        setDraftMode(nextMode);
        if (activeSession && (activeSession.engine === 'dsh-live' || activeSession.engine === 'dsh-peer')) {
          void updateSession(activeSession.id, { mode: nextMode });
        }
        window.dispatchEvent(new CustomEvent('agy:cycle-mode', { detail: { mode: nextMode } }));
        return;
      }

      // [ and ] -> Previous / Next User Prompt Turn Jump (when outside editable inputs)
      if (!mod && !e.altKey && !e.shiftKey && (e.key === '[' || e.key === ']') && screen === 'chat' && !overlay) {
        if (!isEditableTarget(e.target)) {
          e.preventDefault();
          window.dispatchEvent(
            new CustomEvent('agy:jump-turn', {
              detail: { direction: e.key === '[' ? 'prev' : 'next' },
            }),
          );
          return;
        }
      }

      const action = matchGlobalShortcut({
        key: e.key,
        metaKey: e.metaKey,
        ctrlKey: e.ctrlKey,
        shiftKey: e.shiftKey,
      });
      if (!action) return;

      e.preventDefault();
      if (action === 'command_palette') {
        setOverlay(overlay === 'palette' ? null : 'palette');
      } else if (action === 'toggle_sidebar') {
        if (isDesktop) {
          toggleSidebarCollapsed();
        } else {
          setDrawerOpen(!drawerOpen);
        }
      } else if (action === 'toggle_terminal') {
        openAuxPane('terminal');
      } else if (action === 'new_session') {
        setOverlay('new-session');
      } else if (action === 'shortcuts_help') {
        setOverlay(overlay === 'shortcuts' ? null : 'shortcuts');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    overlay,
    authRequired,
    drawerOpen,
    isDesktop,
    screen,
    draftMode,
    activeSession,
    setOverlay,
    setDrawerOpen,
    toggleSidebarCollapsed,
    setScreen,
    setDraftMode,
    openAuxPane,
    updateSession,
  ]);

  // Custom event bridge for <plugin-card> & sidecar pills (ECO-PLUG-02)
  useEffect(() => {
    const onOpenCust = (ev: Event) => {
      const dir = (ev as CustomEvent<{ dir?: string }>).detail?.dir || '';
      openAppLink(`customization://${encodeURIComponent(dir)}`);
    };
    const onInstallPlug = (ev: Event) => {
      const target = (ev as CustomEvent<{ catalogId?: string; hostId?: string }>).detail;
      if (target?.catalogId) {
        void installPlugin(target.catalogId, target.hostId || activeSession?.hostId);
      }
    };
    window.addEventListener('agy:open-customization', onOpenCust);
    window.addEventListener('agy:install-plugin', onInstallPlug);
    return () => {
      window.removeEventListener('agy:open-customization', onOpenCust);
      window.removeEventListener('agy:install-plugin', onInstallPlug);
    };
  }, [activeSession?.hostId, installPlugin, openAppLink]);

  // Global link interceptor: unified via openAppLink (file://, conversation://, sidecar://, customization://, #fragment, localhost & external)
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      const anchor = target?.closest('a[href]') as HTMLAnchorElement | null;
      if (!anchor) return;
      const href = (anchor.getAttribute('href') || '').trim();
      if (!href) return;

      const isAppDeepLink =
        /^file:\/\//i.test(href) ||
        /^conversation:\/\//i.test(href) ||
        /^sidecar:\/\//i.test(href) ||
        /^customization:\/\//i.test(href);

      const handled = openAppLink(href, {
        label: anchor.textContent?.trim() || undefined,
        defaultTarget: settings.defaultLinkOpenTarget,
      });
      if (handled || isAppDeepLink) {
        e.preventDefault();
        return;
      }

      if (/^https?:\/\//i.test(href) && isNativePlatform()) {
        e.preventDefault();
        void openExternalUrl(href);
      }
    };
    document.addEventListener('click', onClick);
    return () => document.removeEventListener('click', onClick);
  }, [openAppLink, settings.defaultLinkOpenTarget]);

  const showOfflineBanner =
    !loading &&
    !authRequired &&
    (!browserOnline || wsStatus === 'disconnected' || wsStatus === 'connecting' || Boolean(lastError));

  const isErrorBanner = !browserOnline || Boolean(lastError);

  return (
    <div className={`g-root ${palette.className} flex flex-col overflow-hidden select-none`}>
      <div className="g-ambient" aria-hidden="true">
        <div className="g-orb g-orb-1" />
        <div className="g-orb g-orb-2" />
        <div className="g-orb g-orb-3" />
      </div>

      {/* Single Global Offline / Reconnecting / Error Banner across ALL screens (PROTO-21) */}
      {showOfflineBanner && (
        <div
          role="status"
          data-testid="global-offline-strip"
          className="global-banner-safe-top relative z-30 shrink-0 px-3 pb-1.5 border-b flex items-center justify-between gap-2 text-[11.5px] safe-x"
          style={{
            background: isErrorBanner ? 'var(--g-red-soft)' : 'var(--g-ochre-soft)',
            borderColor: isErrorBanner ? 'var(--g-red)' : 'var(--g-ochre)',
          }}
        >
          <div className="flex items-center gap-1.5 min-w-0">
            <IconWifiOff className="w-3.5 h-3.5 shrink-0" />
            <span className="font-mono truncate g-ink-1">
              {!browserOnline
                ? '网络已断开 · 当前为离线缓存浏览模式'
                : wsStatus === 'connecting'
                  ? '正在重连 AGY 实时同步通道...'
                  : wsStatus === 'disconnected'
                    ? lastError || 'AGY 实时连接已中断 · 正在等待重连'
                    : lastError}
            </span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => {
                reconnectWsNow();
                void refreshBootstrap();
              }}
              className="g-card px-2 py-0.5 r-xs text-[10.5px] font-mono g-cyan flex items-center gap-1 shrink-0"
            >
              <IconRestart className={wsStatus === 'connecting' ? 'animate-spin w-3 h-3' : 'w-3 h-3'} />
              <span>重试</span>
            </button>
            <button
              type="button"
              onClick={() => setOverlay('qr')}
              className="g-card px-2 py-0.5 r-xs text-[10.5px] font-mono g-ink-1 shrink-0"
            >
              配对
            </button>
          </div>
        </div>
      )}

      <div className={`flex-1 min-h-0 flex relative ${showOfflineBanner ? 'has-global-banner' : ''}`}>
        {isDesktop && !sidebarCollapsed && <SessionDrawer variant="sidebar" />}
        <div className="flex-1 min-w-0 min-h-0 flex flex-col relative">
          {screen === 'settings' ? (
            <SettingsScreen onPreviewSplash={handlePreviewSplash} />
          ) : screen === 'plugins' ? (
            <PluginsScreen />
          ) : screen === 'home' ? (
            <HomeScreen />
          ) : (
            <ChatScreen />
          )}
        </div>
        {!isDesktop && <SessionDrawer variant="drawer" />}
      </div>

      {overlay === 'hosts' && <HostsSheet />}
      {overlay === 'restart' && <RestartConfirmDialog />}
      {overlay === 'git' && !(isDesktop && prefs.auxDocked) && <GitSheet />}
      {overlay === 'model' && <ModelSheet />}
      {overlay === 'new-session' && <NewSessionSheet />}
      {overlay === 'artifacts' && !(isDesktop && prefs.auxDocked) && <ArtifactsSheet />}
      {overlay === 'aux' && !(isDesktop && prefs.auxDocked) && <AuxPaneSheet />}
      {overlay === 'feeds' && <FeedsSheet />}
      {overlay === 'running' && <RunningTasksSheet />}
      {overlay === 'palette' && <CommandPalette />}
      {overlay === 'shortcuts' && <ShortcutsModal />}
      {overlay === 'overview' && <OverviewSheet open={overlay === 'overview'} onClose={() => setOverlay(null)} />}
      {overlay === 'swarm' && <SwarmSheet open={overlay === 'swarm'} onClose={() => setOverlay(null)} />}
      {(overlay === 'qr' || authRequired) && <QrSheet forceModal={authRequired && overlay !== 'qr'} />}

      {showSplash && (
        <BootSplash theme={rawTheme} resolvedTheme={resolvedTheme} onDone={handleSplashDone} />
      )}

      {toast && (
        <div
          key={toast.id}
          role="status"
          aria-live="polite"
          className="fixed bottom-[108px] left-1/2 -translate-x-1/2 z-50 px-3.5 py-2 r-sm text-xs font-medium shadow-2xl whitespace-nowrap max-w-[90vw] truncate g-sheet border g-rule-2 anim-fade pointer-events-none"
          style={{
            borderLeft: `2px solid ${
              toast.level === 'error'
                ? 'var(--g-red)'
                : toast.level === 'warning'
                  ? 'var(--g-ochre)'
                  : 'var(--g-cyan)'
            }`,
            boxShadow: '0 8px 28px rgba(0,0,0,0.45), 0 0 14px var(--g-cyan-glow-soft)',
          }}
        >
          {toast.message}
        </div>
      )}
    </div>
  );
};

export const App: React.FC = () => (
  <AppErrorBoundary>
    <AppStoreProvider>
      <AppShell />
    </AppStoreProvider>
  </AppErrorBoundary>
);

export default App;
