import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { api } from '../api';
import { isNativePlatform, isNativePushAvailable, openExternalUrl } from '../native';
import { useAppStore, useIsDesktop } from '../store';
import type {
  AccountInfo,
  AgentPresetEntry,
  ChangelogEntry,
  CliVersionInfo,
  CredentialSlotInfo,
  DiagnosticsInfo,
  DshSettingsNamespaceView,
  LlmProviderInfo,
  PermissionPresetOption,
  PermissionGrantRule,
  ThemeMode,
} from '../types';
import {
  IconAlert,
  IconBack,
  IconChevRight,
  IconClose,
  IconPlus,
  IconRestart,
  IconSearch,
  IconShield,
  IconTrash,
} from './Icons';
import { formatBurnForecast, formatQuotaCountdown } from './PluginsScreen';
import { playAgentChime, unlockAudioOnGesture } from './sound';

interface SettingsScreenProps {
  onPreviewSplash: () => void;
}

interface NativePermissionStatus {
  receive?: string;
  display?: string;
}

const NativePushPermissionCheck = registerPlugin<{
  checkPermissions(): Promise<NativePermissionStatus>;
}>('PushNotifications');
const NativeLocalPermissionCheck = registerPlugin<{
  checkPermissions(): Promise<NativePermissionStatus>;
}>('LocalNotifications');

const BROWSER_DOMAIN_ALLOWLIST_KEY = 'endlink_browser_domain_allowlist';

const WS_STATUS_LABELS: Record<string, string> = {
  connected: '已连接',
  connecting: '连接中',
  disconnected: '未连接',
  unauthorized: '认证失败',
};

const HOST_REACHABILITY_LABELS: Record<string, string> = {
  online: '在线',
  offline: '离线',
  unknown: '未知',
};

const DSH_AUTH_STATE_LABELS: Record<string, string> = {
  ready: '已就绪',
  token_required: '需要 Token',
  cookie_expired: 'Cookie 已过期',
  relay_unpaired: 'Relay 未配对',
  auth_required: '需要认证',
  offline: '离线',
  unknown: '未知',
  error: '异常',
};

const THEME_LABELS: Record<ThemeMode, string> = {
  terminal: 'ENDLINK 终端暗',
  archive: 'ENDLINK 档案亮',
  'dsh-dark': 'DSH 官方暗',
  'dsh-light': 'DSH 官方亮',
  system: '自适应 (Adaptive)',
};

const THEME_BUTTON_LABELS: Record<ThemeMode, string> = {
  terminal: '终端暗',
  archive: '档案亮',
  'dsh-dark': 'DSH 暗',
  'dsh-light': 'DSH 亮',
  system: '跟随系统',
};

const INLINE_SELECT = 'h-7 px-2 r-xs g-card text-[11.5px] font-mono g-ink-1 max-w-[54%] min-w-0 shrink-0 truncate';

type SettingsCategoryId =
  | 'general'
  | 'appearance'
  | 'models'
  | 'permissions'
  | 'desktop'
  | 'notifications'
  | 'account';

const EFFORT_OPTIONS = [
  { value: 'low', label: 'Low (极速)' },
  { value: 'medium', label: 'Medium (均衡)' },
  { value: 'high', label: 'High (标准深度)' },
  { value: 'xhigh', label: 'Extra High (xhigh)' },
  { value: 'max', label: 'Max (最高推理预算)' },
] as const;

export const SettingsScreen: React.FC<SettingsScreenProps> = ({ onPreviewSplash }) => {
  const {
    conn,
    wsStatus,
    authRequired,
    lastError,
    hosts,
    hostStates,
    projects,
    sessions,
    activeSession,
    models,
    modelsByHost,
    plugins,
    agentPresets,
    permissionPresets,
    settingsFocusRequest,
    settings,
    usage,
    usageByHost,
    prefs,
    setTheme,
    updatePrefs,
    updateSettings,
    setScreen,
    goBackScreen,
    setOverlay,
    setRestartHostId,
    refreshUsage,
    rotateToken,
    pushSupported,
    pushSubscribed,
    enableWebPush,
    disableWebPush,
    sendTestPush,
    showToast,
  } = useAppStore();

  const nativeApp = isNativePlatform();
  const nativePushReady = isNativePushAvailable();
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  // Settings Search Bar (ECO-SET-02)
  const [searchQuery, setSearchQuery] = useState<string>(() => {
    try {
      const saved =
        sessionStorage.getItem('agy_settings_focus_query') ||
        sessionStorage.getItem('endlink_settings_focus_query');
      if (saved) {
        sessionStorage.removeItem('agy_settings_focus_query');
        sessionStorage.removeItem('endlink_settings_focus_query');
        return saved;
      }
    } catch {
      // ignore
    }
    return '';
  });

  // Target Host & Project-Level Override Scope (ECO-SET-01, ECO-SET-02, ECO-ACCT-01)
  const [settingsHostId, setSettingsHostId] = useState<string>(
    () => activeSession?.hostId || hosts[0]?.id || '',
  );
  const [projectScopeWorkspace, setProjectScopeWorkspace] = useState<string>('');

  // Never keep an invalid/stale host id (previously fell back to the bogus literal 'local')
  useEffect(() => {
    if (hosts.length === 0) return;
    if (!settingsHostId || !hosts.some((h) => h.id === settingsHostId)) {
      const nextHostId =
        activeSession?.hostId && hosts.some((h) => h.id === activeSession.hostId)
          ? activeSession.hostId
          : hosts[0].id;
      setSettingsHostId(nextHostId);
    }
  }, [hosts, settingsHostId, activeSession?.hostId]);

  // Live search focus requests from Cmd+K / CommandPalette (store event + window event + storage)
  useEffect(() => {
    const applyFocus = (query?: string, category?: string) => {
      if (typeof query === 'string') setSearchQuery(query);
      if (
        !query &&
        category &&
        ['general', 'appearance', 'models', 'permissions', 'desktop', 'notifications', 'account'].includes(
          category,
        )
      ) {
        setActiveCategory(category as SettingsCategoryId);
      }
      window.setTimeout(() => searchInputRef.current?.focus(), 0);
    };
    const onFocus = (ev: Event) => {
      const detail = (ev as CustomEvent<{ query?: string; category?: string }>).detail;
      applyFocus(detail?.query, detail?.category);
    };
    window.addEventListener('endlink:settings-focus', onFocus);
    return () => window.removeEventListener('endlink:settings-focus', onFocus);
  }, []);

  useEffect(() => {
    if (!settingsFocusRequest) return;
    setSearchQuery(settingsFocusRequest.query || '');
    window.setTimeout(() => searchInputRef.current?.focus(), 0);
  }, [settingsFocusRequest]);

  const selectedHost = useMemo(
    () => hosts.find((h) => h.id === settingsHostId) || hosts[0],
    [hosts, settingsHostId],
  );
  const selectedHostState = hostStates[settingsHostId];
  const hostModels = modelsByHost[settingsHostId] || models;
  const hostUsage = usageByHost[settingsHostId] ?? usage;

  const hostWorkspaces = useMemo(() => {
    const set = new Set<string>();
    if (activeSession?.hostId === settingsHostId && activeSession.workspace) {
      set.add(activeSession.workspace);
    }
    for (const w of selectedHost?.defaultWorkspaces || []) if (w) set.add(w);
    for (const p of projects) {
      if (p.hostId === settingsHostId) {
        for (const f of p.folders) if (f) set.add(f);
      }
    }
    for (const s of sessions) {
      if (s.hostId === settingsHostId && s.workspace) set.add(s.workspace);
    }
    return Array.from(set);
  }, [activeSession, selectedHost, settingsHostId, projects, sessions]);

  // DSH Host settings namespaces & LLM Providers live sync state
  const [dshNamespaces, setDshNamespaces] = useState<DshSettingsNamespaceView[]>([]);
  const [dshProviders, setDshProviders] = useState<LlmProviderInfo[]>([]);
  const [showUnconfigured, setShowUnconfigured] = useState(false);
  const [credSlots, setCredSlots] = useState<CredentialSlotInfo[]>([]);
  const [credError, setCredError] = useState('');
  const [credBusyRef, setCredBusyRef] = useState<string | null>(null);
  const [credRefDraft, setCredRefDraft] = useState('');
  const [credValDraft, setCredValDraft] = useState('');
  const [credSaving, setCredSaving] = useState(false);
  const [nsEditing, setNsEditing] = useState<string | null>(null);
  const [nsDraft, setNsDraft] = useState('');
  const [nsSaving, setNsSaving] = useState<string | null>(null);
  const [nsError, setNsError] = useState('');
  const [hostAgentPresets, setHostAgentPresets] = useState<AgentPresetEntry[] | null>(null);
  const [hostPermissionPresets, setHostPermissionPresets] = useState<PermissionPresetOption[] | null>(null);
  const [nativePermState, setNativePermState] = useState<'unknown' | 'granted' | 'prompt' | 'denied'>('unknown');
  const [webPermState, setWebPermState] = useState<NotificationPermission | 'unsupported'>(() =>
    typeof Notification !== 'undefined' ? Notification.permission : 'unsupported',
  );

  // Permission Grants Rule Builder (/permissions, ECO-SET-02)
  const [grantEffect, setGrantEffect] = useState<'allow' | 'ask' | 'deny'>('allow');
  const [grantTool, setGrantTool] = useState<string>('command');
  const [grantPattern, setGrantPattern] = useState<string>('');
  const [allowlistDraft, setAllowlistDraft] = useState<string>('');
  const [denylistDraft, setDenylistDraft] = useState<string>('');
  const [domainAllowlistDraft, setDomainAllowlistDraft] = useState<string>(() => {
    try {
      const raw = localStorage.getItem(BROWSER_DOMAIN_ALLOWLIST_KEY);
      if (!raw) return '';
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.map(String).join(', ');
      return raw;
    } catch {
      return '';
    }
  });

  // Account, Version, Changelog, Updater, Maintenance & Diagnostics (ECO-ACCT-01, PROTO-27)
  const [account, setAccount] = useState<AccountInfo | null>(null);
  const [versionInfo, setVersionInfo] = useState<CliVersionInfo | null>(null);
  const [changelogEntries, setChangelogEntries] = useState<ChangelogEntry[]>([]);
  const [changelogOpen, setChangelogOpen] = useState(false);
  const [updatingCli, setUpdatingCli] = useState(false);
  const [authBusy, setAuthBusy] = useState(false);

  const [maintDryRun, setMaintDryRun] = useState(true);
  const [maintKeepRecent, setMaintKeepRecent] = useState('20');
  const [maintOlderThan, setMaintOlderThan] = useState('30d');
  const [maintOutput, setMaintOutput] = useState<string | null>(null);
  const [maintBusy, setMaintBusy] = useState(false);

  const isDesktop = useIsDesktop();
  const [activeCategory, setActiveCategory] = useState<SettingsCategoryId | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [usageRefreshing, setUsageRefreshing] = useState(false);
  const [pushBusy, setPushBusy] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [confirmRotate, setConfirmRotate] = useState(false);
  const [diagOpen, setDiagOpen] = useState(false);
  const [diag, setDiag] = useState<DiagnosticsInfo | null>(null);
  const [shellScriptDraft, setShellScriptDraft] = useState(settings.shellSetupScript || '');

  useEffect(() => {
    setShellScriptDraft(settings.shellSetupScript || '');
  }, [settings.shellSetupScript]);

  useEffect(() => {
    if (!settingsHostId) {
      setHostAgentPresets(null);
      setHostPermissionPresets(null);
      return undefined;
    }
    let cancelled = false;
    Promise.all([
      api.getAgentPresets(settingsHostId).catch(() => null),
      api.getPermissionPresets(settingsHostId).catch(() => null),
    ]).then(([agentList, permissionList]) => {
      if (cancelled) return;
      setHostAgentPresets(agentList);
      setHostPermissionPresets(permissionList);
    });
    return () => {
      cancelled = true;
    };
  }, [settingsHostId]);

  useEffect(() => {
    setNsEditing(null);
    setNsError('');
  }, [settingsHostId]);

  // Reflect the real native/web notification permission state
  useEffect(() => {
    if (!nativeApp) {
      const readWeb = () =>
        setWebPermState(typeof Notification !== 'undefined' ? Notification.permission : 'unsupported');
      readWeb();
      window.addEventListener('focus', readWeb);
      return () => window.removeEventListener('focus', readWeb);
    }
    let cancelled = false;
    (async () => {
      try {
        let raw = 'prompt';
        if (Capacitor.isPluginAvailable('PushNotifications')) {
          const perm = await NativePushPermissionCheck.checkPermissions();
          raw = perm.receive || 'prompt';
        } else if (Capacitor.isPluginAvailable('LocalNotifications')) {
          const perm = await NativeLocalPermissionCheck.checkPermissions();
          raw = perm.display || 'prompt';
        }
        if (cancelled) return;
        setNativePermState(raw === 'granted' ? 'granted' : raw === 'denied' ? 'denied' : 'prompt');
      } catch {
        if (!cancelled) setNativePermState('unknown');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [nativeApp, pushSubscribed, settings.notificationsEnabled]);

  const loadHostData = useCallback(async () => {
    if (!settingsHostId) return;
    const [acc, nsList, provList, ver] = await Promise.all([
      api.getAccount(settingsHostId).catch(() => null),
      api.getHostSettings(settingsHostId).catch(() => [] as DshSettingsNamespaceView[]),
      api.listProviders(settingsHostId).catch(() => [] as LlmProviderInfo[]),
      api.getVersionChangelog(settingsHostId).catch(() => null),
    ]);
    setAccount(acc);
    setDshNamespaces(nsList);
    setDshProviders(provList);
    const credRefs = Array.from(
      new Set(provList.flatMap((prov) => prov.credentialRefs || []).filter(Boolean)),
    );
    if (credRefs.length > 0) {
      try {
        const slots = await api.getCredentials(settingsHostId, credRefs);
        setCredSlots(slots);
        setCredError('');
      } catch (err) {
        setCredSlots([]);
        setCredError(err instanceof Error ? err.message : '读取凭据槽位失败');
      }
    } else {
      setCredSlots([]);
      setCredError('');
    }
    setAllowlistDraft((settings.commandAllowlist || []).join(', '));
    setDenylistDraft((settings.commandDenylist || []).join(', '));
    if (ver) {
      setVersionInfo(ver.version);
      setChangelogEntries(ver.entries || ver.version.changelog || []);
    }
  }, [settingsHostId, projectScopeWorkspace, settings.commandAllowlist, settings.commandDenylist]);

  useEffect(() => {
    void loadHostData();
    void refreshUsage(settingsHostId);
  }, [loadHostData, refreshUsage, settingsHostId]);

  // Persists ENDLINK mobile preferences only — DSH host policies live in the real
  // Settings namespaces editor (api.updateHostSettings) below.
  const syncHostAndMobilePolicy = async (mobilePatch: Partial<typeof settings>) => {
    if (Object.keys(mobilePatch).length > 0) {
      await updateSettings(mobilePatch);
      showToast('已保存移动端偏好设置');
    }
  };

  const matchesSearch = useCallback(
    (keywords: string): boolean => {
      const q = searchQuery.trim().toLowerCase();
      if (!q) return true;
      return q
        .split(/\s+/)
        .every((tok) => keywords.toLowerCase().includes(tok));
    },
    [searchQuery],
  );

  const hasSearch = searchQuery.trim().length > 0;
  const effectiveCategory: SettingsCategoryId = activeCategory || 'general';
  const showSection = useCallback(
    (cat: SettingsCategoryId, keywords: string): boolean => {
      if (hasSearch) return matchesSearch(keywords);
      if (isDesktop) return effectiveCategory === cat;
      return activeCategory === cat;
    },
    [hasSearch, matchesSearch, isDesktop, effectiveCategory, activeCategory],
  );

  const enabledPluginCount = plugins.filter((p) => p.enabled).length;
  const shownAgentPresets = hostAgentPresets ?? agentPresets;
  const shownPermissionPresets = hostPermissionPresets ?? permissionPresets;
  const credentialRefs = useMemo(
    () =>
      Array.from(
        new Set([
          ...dshProviders.flatMap((prov) => prov.credentialRefs || []).filter(Boolean),
          ...credSlots.map((slot) => slot.ref),
        ]),
      ),
    [dshProviders, credSlots],
  );
  const hostKeywords = '05 dsh 宿主配置 settings namespace provider 提供商 credentials llm api key';
  const providerSearch = hasSearch && !matchesSearch(hostKeywords);
  const matchingProviders = providerSearch
    ? dshProviders.filter((prov) => matchesSearch(`${hostKeywords} ${prov.id} ${prov.name} ${prov.kind ?? ''}`))
    : dshProviders;
  const primaryProviders = matchingProviders.filter((prov) => prov.configured || prov.routable);
  const hiddenProviders = matchingProviders.filter((prov) => !prov.configured && !prov.routable);
  const visibleProviders = providerSearch || showUnconfigured
    ? [...primaryProviders, ...hiddenProviders]
    : primaryProviders;
  const showHostSettings = showSection('desktop', hostKeywords) || (providerSearch && matchingProviders.length > 0);
  const anySearchMatch =
    !hasSearch ||
    showHostSettings ||
    [
      '01 通用 general queue send_immediately enter shortcut vim editor auto-compact compact threshold splash browser links preview external',
      '02 外观 appearance theme dsh-dark dsh-light adaptive system terminal archive endlink verbosity showthinking font width',
      '03 模型 models effort low medium high xhigh max preset agent permission mode',
      '04 权限与沙箱 permissions sandbox execution always-proceed request-review strict internet artifact grants allow ask deny allowlist denylist browser domain telemetry turbo',
      '扩展与自动化 customizations plugins mcp skills rules agents hooks workflows',
      '06 通知 提示音 语音 notifications push sound chime dictation ask_question error',
      '07 账号 主机 诊断 额度 account quota usage balance login changelog update clean compact dry-run undo diagnostics token connection ws',
    ].some((kw) => matchesSearch(kw));
  const activeGrants: PermissionGrantRule[] = settings.permissionGrants || [];
  const activeVerbosity = settings.verbosity || (settings.verboseConversationSteps ? 'high' : 'medium');
  const activeShowThinking = settings.showThinking ?? true;
  const activeEditorMode = settings.editorMode || 'default';
  const activeAutoCompact = settings.autoCompactThreshold ?? 85;
  const activeTelemetry = settings.enableTelemetry ?? true;
  const activeExecPolicy = settings.cascadeAutoExecutionPolicy || 'request-review';
  const activeFilePolicy = settings.nonWorkspaceFileAccessPolicy || 'ask';
  const activeInternetPolicy = settings.internetAccessPolicy || 'allow';
  const activeArtifactPolicy = settings.artifactReviewPolicy || 'manual';
  const activeSandbox = settings.enableTerminalSandbox ?? false;
  const hostAuthState = selectedHostState?.dshAuthState;
  const hostAuthNeedsLogin =
    hostAuthState === 'auth_required' ||
    hostAuthState === 'token_required' ||
    hostAuthState === 'cookie_expired' ||
    hostAuthState === 'relay_unpaired';

  const handleAddGrantRule = async (e: React.FormEvent) => {
    e.preventDefault();
    const nextRule: PermissionGrantRule = {
      id: `grant-${Date.now().toString(36)}`,
      effect: grantEffect,
      tool: grantTool,
      pattern: grantPattern.trim() || '*',
      scope: projectScopeWorkspace ? 'workspace' : 'global',
      ...(projectScopeWorkspace ? { workspace: projectScopeWorkspace } : {}),
    };
    const nextGrants = [...activeGrants, nextRule];
    setGrantPattern('');
    await syncHostAndMobilePolicy({ permissionGrants: nextGrants });
  };

  const handleRemoveGrantRule = async (idx: number) => {
    const nextGrants = activeGrants.filter((_, i) => i !== idx);
    await syncHostAndMobilePolicy({ permissionGrants: nextGrants });
  };

  const handleSaveCommandAndDomainLists = async () => {
    const commandAllowlist = allowlistDraft.split(',').map((s) => s.trim()).filter(Boolean);
    const commandDenylist = denylistDraft.split(',').map((s) => s.trim()).filter(Boolean);
    const browserDomainAllowlist = domainAllowlistDraft.split(',').map((s) => s.trim()).filter(Boolean);
    try {
      localStorage.setItem(BROWSER_DOMAIN_ALLOWLIST_KEY, JSON.stringify(browserDomainAllowlist));
    } catch {
      // ignore storage errors
    }
    setDomainAllowlistDraft(browserDomainAllowlist.join(', '));
    await syncHostAndMobilePolicy({ commandAllowlist, commandDenylist });
  };

  const refreshCredentialSlots = useCallback(
    async (refsOverride?: string[]) => {
      const refs =
        refsOverride ??
        Array.from(new Set(dshProviders.flatMap((prov) => prov.credentialRefs || []).filter(Boolean)));
      if (refs.length === 0) {
        setCredSlots([]);
        return;
      }
      try {
        const slots = await api.getCredentials(settingsHostId, refs);
        setCredSlots(slots);
        setCredError('');
      } catch (err) {
        setCredError(err instanceof Error ? err.message : '读取凭据槽位失败');
      }
    },
    [dshProviders, settingsHostId],
  );

  const handleSaveCredential = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!credRefDraft.trim() || !credValDraft.trim()) return;
    setCredSaving(true);
    try {
      const ref = credRefDraft.trim();
      await api.setCredential(settingsHostId, ref, credValDraft.trim());
      const refs = Array.from(
        new Set([
          ...dshProviders.flatMap((prov) => prov.credentialRefs || []).filter(Boolean),
          ...credSlots.map((slot) => slot.ref),
          ref,
        ]),
      );
      setCredRefDraft('');
      setCredValDraft('');
      await refreshCredentialSlots(refs);
      showToast('已写入 DSH 宿主机密凭据');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '写入凭据失败', 'error');
    } finally {
      setCredSaving(false);
    }
  };

  const handleDeleteCredential = async (ref: string) => {
    setCredBusyRef(ref);
    try {
      await api.unsetCredential(settingsHostId, ref);
      await refreshCredentialSlots();
      showToast(`已删除凭据：${ref}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '删除凭据失败', 'error');
    } finally {
      setCredBusyRef(null);
    }
  };

  const startEditNamespace = (ns: DshSettingsNamespaceView) => {
    setNsEditing(ns.ns);
    setNsDraft(JSON.stringify(ns.values ?? {}, null, 2));
    setNsError('');
  };

  const handleSaveNamespace = async (ns: DshSettingsNamespaceView) => {
    setNsError('');
    let parsed: unknown;
    try {
      parsed = JSON.parse(nsDraft);
    } catch (err) {
      setNsError(`JSON 解析失败：${err instanceof Error ? err.message : '格式错误'}`);
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      setNsError('命名空间内容必须是 JSON 对象');
      return;
    }
    setNsSaving(ns.ns);
    try {
      const next = await api.updateHostSettings(
        settingsHostId,
        ns.ns,
        parsed as Record<string, unknown>,
        ns.revision,
      );
      if (Array.isArray(next)) setDshNamespaces(next);
      setNsEditing(null);
      showToast(`已保存 DSH 命名空间：${ns.title || ns.ns}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '保存命名空间失败';
      setNsError(msg);
      showToast(msg, 'error');
    } finally {
      setNsSaving(null);
    }
  };

  const handleTogglePush = async () => {
    setPushBusy(true);
    try {
      if (pushSubscribed) await disableWebPush();
      else await enableWebPush();
    } finally {
      if (!nativeApp) {
        setWebPermState(
          typeof Notification !== 'undefined' ? Notification.permission : 'unsupported',
        );
      }
      setPushBusy(false);
    }
  };

  const handleRefreshUsage = async () => {
    setUsageRefreshing(true);
    try {
      await refreshUsage(settingsHostId);
    } finally {
      setUsageRefreshing(false);
    }
  };

  const handleHostAuthLogin = async () => {
    setAuthBusy(true);
    try {
      const res = await api.triggerHostAuthLogin(settingsHostId, 'login');
      if (res.account) setAccount(res.account);
      if (res.authUrl) {
        await openExternalUrl(res.authUrl);
        showToast('已在浏览器打开 DSH 认证页面');
      } else {
        showToast(res.output || '已触发 DSH 宿主认证');
      }
      await loadHostData();
    } catch (err) {
      showToast(err instanceof Error ? err.message : '触发 DSH 认证失败', 'error');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleUpdateCli = async () => {
    setUpdatingCli(true);
    try {
      const res = await api.updateHostCli(settingsHostId);
      if (res.version) setVersionInfo(res.version);
      showToast(res.output || '已完成 DSH 宿主版本检查与更新');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '更新 DSH 宿主失败', 'error');
    } finally {
      setUpdatingCli(false);
    }
  };

  const handleRotateToken = async () => {
    setConfirmRotate(false);
    setRotating(true);
    try {
      await rotateToken();
    } finally {
      setRotating(false);
    }
  };

  const handleOpenDiagnostics = async () => {
    setDiagOpen(true);
    try {
      const info = await api.getDiagnostics(settingsHostId);
      setDiag(info);
    } catch {
      setDiag(null);
    }
  };

  const handleMaintenance = async (action: 'clean' | 'compact' | 'undo') => {
    setMaintBusy(true);
    try {
      const keepNum = Number.parseInt(maintKeepRecent, 10);
      const keepRecent = !Number.isNaN(keepNum) && keepNum > 0 ? keepNum : undefined;
      let res: { ok: boolean; output: string };
      if (action === 'undo') {
        res = await api.cleanConversations({
          hostId: settingsHostId,
          olderThan: '--undo',
          ...( { undo: true } as Record<string, unknown> ),
        });
      } else if (action === 'clean') {
        res = await api.cleanConversations({
          hostId: settingsHostId,
          dryRun: maintDryRun,
          keepRecent,
          olderThan: maintOlderThan.trim() || undefined,
        });
      } else {
        res = await api.compactConversations({
          hostId: settingsHostId,
          dryRun: maintDryRun,
          keepRecent,
        });
      }
      setMaintOutput(res.output || '操作已完成');
      showToast(
        maintDryRun && action !== 'undo'
          ? `Dry-Run 预演完成 (${action})`
          : action === 'undo'
            ? '已撤销上次清理 (--undo)'
            : action === 'clean'
              ? '已完成旧会话清理'
              : '已完成会话存储压缩',
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : '执行维护失败', 'error');
    } finally {
      setMaintBusy(false);
    }
  };

  const handleClearCache = async () => {
    try {
      if ('caches' in window) {
        const keys = await caches.keys();
        await Promise.all(keys.map((k) => caches.delete(k)));
      }
      showToast('已清理 PWA 离线缓存');
    } catch {
      showToast('清理缓存失败', 'error');
    }
  };

  const handleSelectTheme = (nextTheme: ThemeMode) => {
    setTheme(nextTheme);
    void updateSettings({ theme: nextTheme });
  };

  const displayVersion =
    selectedHostState?.harnessVersion || 'ENDLINK';

  const settingsCategories: Array<{
    id: SettingsCategoryId;
    num: string;
    title: string;
    subtitle: string;
    badge?: string;
  }> = [
    {
      id: 'general',
      num: '01',
      title: '通用、编辑器与链接',
      subtitle: '发送策略 · Vim · 自动压缩 · 默认链接打开方式',
      badge: activeEditorMode !== 'default' ? activeEditorMode.toUpperCase() : undefined,
    },
    {
      id: 'appearance',
      num: '02',
      title: '外观与轨迹展示',
      subtitle: `5 套 ENDLINK 主题 · 思考折叠 · 字体与排版宽度`,
      badge: prefs.theme ?? settings.theme,
    },
    {
      id: 'models',
      num: '03',
      title: '默认模型与预设',
      subtitle: '默认模型 · 思考强度 · 执行模式 · DSH Presets',
    },
    {
      id: 'permissions',
      num: '04',
      title: '权限、沙箱与策略',
      subtitle: '执行审批 · 终端沙箱 · /permissions 白黑名单',
      badge: activeSandbox ? 'SANDBOX' : undefined,
    },
    {
      id: 'desktop',
      num: '05',
      title: 'DSH 宿主配置与 Provider',
      subtitle: 'Settings 命名空间 · LLM 提供商 · 安全凭据库',
      badge: dshProviders.length > 0 ? `${dshProviders.length} PROV` : undefined,
    },
    {
      id: 'notifications',
      num: '06',
      title: '通知、提示音与语音',
      subtitle: nativeApp ? '原生通知 · 提示音 · 语音听写' : '锁屏 Web Push · 提示音 · 语音听写',
      badge: pushSubscribed ? 'PUSH ON' : undefined,
    },
    {
      id: 'account',
      num: '07',
      title: '账号、额度与存储维护',
      subtitle: '账号余额与配额窗口 · 宿主版本 · 存储维护与诊断',
      badge: displayVersion,
    },
  ];

  const activeCategoryMeta = settingsCategories.find((c) => c.id === activeCategory) || null;
  const handleBack = () => {
    if (!isDesktop && activeCategory && !hasSearch) {
      setActiveCategory(null);
      return;
    }
    goBackScreen('chat');
  };

  return (
    <div className="flex flex-col h-full w-full relative z-10 overflow-hidden anim-in">
      {/* Top Frosted Chrome */}
      <header className="g-chrome-top border-b g-rule shrink-0 z-20 safe-top safe-x">
        <div className="px-3 h-11 flex items-center gap-1.5 relative z-10">
          <button
            type="button"
            onClick={handleBack}
            aria-label={!isDesktop && activeCategory && !hasSearch ? '返回设置目录' : '返回上一页'}
            className="g-ghost w-7 h-7 r-sm flex items-center justify-center shrink-0"
          >
            <IconBack />
          </button>
          <span className="text-[14px] font-medium tracking-[-0.01em] flex-1 g-ink-1 truncate">
            {!isDesktop && activeCategoryMeta && !hasSearch
              ? `${activeCategoryMeta.num} ${activeCategoryMeta.title}`
              : '设置'}
          </span>
          {hosts.length > 1 && (
            <select
              aria-label="切换设置目标主机"
              value={settingsHostId}
              onChange={(e) => {
                setSettingsHostId(e.target.value);
                setShowUnconfigured(false);
                setProjectScopeWorkspace('');
                setNsEditing(null);
                setNsError('');
              }}
              className="h-7 px-2 r-xs bg-[var(--g-glass-card)] border g-rule text-[11px] font-mono g-ink-1 max-w-[120px] overflow-hidden whitespace-nowrap truncate"
            >
              {hosts.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.name}
                </option>
              ))}
            </select>
          )}
          <span className="prts-inv h-6 inline-flex items-center justify-center shrink-0">{nativeApp ? 'NATIVE' : 'PWA'}</span>
          <button
            type="button"
            onClick={() => setChangelogOpen(true)}
            title="点击查看版本更新日志"
            className="text-[11px] font-mono tabular-nums g-cyan hover:underline h-6 inline-flex items-center justify-center shrink-0"
          >
            {displayVersion}
          </button>
        </div>

        {/* Sticky Settings Search Bar + Global/Project Override Scope Picker (ECO-SET-02) */}
        <div className="px-3 pb-2 flex items-center gap-1.5 relative z-10">
          <div className="flex-1 min-w-0 h-8 px-2.5 r-sm bg-[var(--g-glass-card)] border g-rule-2 flex items-center gap-1.5">
            <IconSearch className="w-3.5 h-3.5 g-ink-3 shrink-0" />
            <input
              ref={searchInputRef}
              type="text"
              aria-label="搜索设置项"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="搜索设置、策略、快捷键或选项 (如 sandbox / adaptive / vim)..."
              className="flex-1 min-w-0 h-full bg-transparent border-0 text-[12px] g-ink-1 outline-none"
            />
            {searchQuery && (
              <button type="button" onClick={() => setSearchQuery('')} className="g-ink-3">
                <IconClose className="w-3 h-3" />
              </button>
            )}
          </div>
          {hostWorkspaces.length > 0 && (
            <select
              aria-label="配置作用域 (全局或项目覆盖)"
              value={projectScopeWorkspace}
              onChange={(e) => setProjectScopeWorkspace(e.target.value)}
              className="h-8 px-2 r-sm bg-[var(--g-glass-card)] border g-rule text-[11px] font-mono g-ink-1 max-w-[130px] truncate"
            >
              <option value="">全局 Global</option>
              {hostWorkspaces.map((ws) => (
                <option key={ws} value={ws}>
                  项目: {ws.split('/').filter(Boolean).pop() || ws}
                </option>
              ))}
            </select>
          )}
        </div>
        <div className="prts-stripe-band" />
      </header>

      <div className="flex-1 min-h-0 flex overflow-hidden">
        {/* Desktop (>=1024px) Left PRTS Category Rail */}
        {isDesktop && (
          <aside className="w-[244px] shrink-0 border-r g-rule overflow-y-auto phone-scroll p-2.5 space-y-1 bg-[var(--g-surface-2)]">
            <div className="px-2 py-1 text-[10px] font-mono tracking-wider g-ink-4 uppercase">
              SETTINGS CATEGORIES
            </div>
            {settingsCategories.map((cat) => {
              const on = !hasSearch && effectiveCategory === cat.id;
              return (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => {
                    setSearchQuery('');
                    setActiveCategory(cat.id);
                  }}
                  className={`w-full text-left px-2.5 py-2 r-xs border transition flex items-center justify-between gap-2 ${
                    on
                      ? 'g-card-2 border-[var(--g-cyan-ring)] g-cyan'
                      : 'border-transparent hover:bg-[var(--g-hover)] g-ink-2'
                  }`}
                >
                  <span className="flex items-center gap-2 min-w-0">
                    <span className={`font-mono text-[10.5px] shrink-0 ${on ? 'g-cyan' : 'g-ink-4'}`}>{cat.num}</span>
                    <span className="text-[12.5px] font-medium truncate">{cat.title}</span>
                  </span>
                  {cat.badge && (
                    <span className="text-[9.5px] font-mono px-1.5 py-0.5 r-xs g-card g-ink-3 shrink-0">
                      {cat.badge}
                    </span>
                  )}
                </button>
              );
            })}
            <div className="pt-2 mt-2 border-t g-rule space-y-1">
              <button
                type="button"
                onClick={() => setScreen('plugins')}
                className="w-full text-left px-2.5 py-2 r-xs border border-transparent hover:bg-[var(--g-hover)] flex items-center justify-between gap-2"
              >
                <span className="text-[12px] g-ink-2 truncate">扩展与自动化 · Plugins</span>
                <span className="text-[10px] font-mono g-cyan shrink-0">
                  {enabledPluginCount}/{plugins.length} →
                </span>
              </button>
              <button
                type="button"
                onClick={() => setOverlay('hosts')}
                className="w-full text-left px-2.5 py-2 r-xs border border-transparent hover:bg-[var(--g-hover)] flex items-center justify-between gap-2"
              >
                <span className="text-[12px] g-ink-2 truncate">主机与节点管理 · Hosts</span>
                <span className="text-[10px] font-mono g-ink-3 shrink-0">{hosts.length} →</span>
              </button>
            </div>
          </aside>
        )}

        <div className="flex-1 min-w-0 overflow-y-auto phone-scroll safe-px-35 py-3.5 safe-bottom">
          <div className="max-w-[700px] mx-auto space-y-4">
        {projectScopeWorkspace && (
          <div
            className="g-card r-sm p-2.5 border flex items-center justify-between gap-2 text-[11.5px]"
            style={{ borderColor: 'var(--g-cyan-ring)', background: 'var(--g-cyan-soft)' }}
          >
            <span className="font-mono g-ink-1 truncate">
              当前编辑项目级覆盖: <strong>{projectScopeWorkspace}</strong>
            </span>
            <button
              type="button"
              onClick={() => setProjectScopeWorkspace('')}
              className="text-[10.5px] font-mono g-cyan shrink-0 hover:underline"
            >
              切回全局
            </button>
          </div>
        )}

        {/* Mobile Category Index List (when no category selected & no search active) */}
        {!isDesktop && !hasSearch && activeCategory === null && (
          <div className="space-y-3">
            <div className="g-card r-sm overflow-hidden divide-y divide-[var(--g-rule)]">
              {settingsCategories.map((cat) => (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => setActiveCategory(cat.id)}
                  className="g-ghost w-full px-3.5 py-3 flex items-center justify-between gap-3 text-left rounded-none min-h-[54px]"
                >
                  <div className="flex items-start gap-2.5 min-w-0">
                    <span className="font-mono text-[11px] g-cyan pt-0.5 shrink-0">{cat.num}</span>
                    <div className="min-w-0">
                      <div className="text-[13.5px] font-medium g-ink-1 truncate">{cat.title}</div>
                      <div className="text-[11px] g-ink-3 truncate mt-0.5">{cat.subtitle}</div>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {cat.badge && (
                      <span className="text-[10px] font-mono px-1.5 py-0.5 r-xs g-card-2 g-ink-3">
                        {cat.badge}
                      </span>
                    )}
                    <IconChevRight className="w-4 h-4 g-ink-4" />
                  </div>
                </button>
              ))}
            </div>

            <div className="g-card r-sm overflow-hidden divide-y divide-[var(--g-rule)]">
              <button
                type="button"
                onClick={() => setScreen('plugins')}
                className="g-ghost w-full px-3.5 py-3 flex items-center justify-between gap-2 text-left rounded-none min-h-[48px]"
              >
                <div className="min-w-0">
                  <div className="text-[13px] font-medium g-ink-1">扩展、插件、MCP 与自动化</div>
                  <div className="text-[11px] g-ink-3">Plugins · Marketplace · MCP · Skills · Rules</div>
                </div>
                <span className="text-[11px] font-mono g-cyan shrink-0">
                  {enabledPluginCount}/{plugins.length} →
                </span>
              </button>
              <button
                type="button"
                onClick={() => setOverlay('model')}
                className="g-ghost w-full px-3.5 py-3 flex items-center justify-between gap-2 text-left rounded-none min-h-[48px]"
              >
                <div className="min-w-0">
                  <div className="text-[13px] font-medium g-ink-1">模型目录、DSH 预设与角色 Agent</div>
                  <div className="text-[11px] g-ink-3">切换会话模型、双模型编排与自定义 Agent</div>
                </div>
                <span className="text-[11px] font-mono g-cyan shrink-0">打开 →</span>
              </button>
            </div>
          </div>
        )}

        {hasSearch && !anySearchMatch && (
          <div className="g-card r-sm p-6 text-center space-y-2">
            <div className="text-[13px] g-ink-2">未找到匹配设置项</div>
            <div className="text-[11px] font-mono g-ink-3">
              尝试其他关键词（如 sandbox / theme / quota），或清空搜索查看全部分类
            </div>
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              className="g-cta h-7 px-3 text-[11px] font-mono"
            >
              清空搜索
            </button>
          </div>
        )}

        {/* 01 General & Editor (通用、输入策略、Vim、自动压缩) */}
        {showSection('general', '01 通用 general queue send_immediately enter shortcut vim editor auto-compact compact threshold splash browser links preview external') && (
          <section>
            <div className="px-0.5 pb-1.5 text-[11.5px] font-medium g-ink-3 flex items-center gap-1.5">
              <span className="font-mono g-ink-4">01</span>
              <span>通用、编辑器与链接 · General, Editor &amp; Links</span>
            </div>
            <div className="g-card r-sm overflow-hidden divide-y divide-[var(--g-rule)]">
              <div className="px-3 py-2.5 flex items-center justify-between gap-2">
                <span className="text-[13px] g-ink-1">运行中发送策略</span>
                <select
                  aria-label="运行中发送策略"
                  value={settings.queuedMessageDeliveryStrategy || 'queue'}
                  onChange={(e) =>
                    void updateSettings({
                      queuedMessageDeliveryStrategy: e.target.value as 'queue' | 'send_immediately',
                    })
                  }
                  className={INLINE_SELECT}
                >
                  <option value="queue">排队等待空闲 (Queue)</option>
                  <option value="send_immediately">立即打断发送</option>
                </select>
              </div>

              <div className="px-3 py-2.5 flex items-center justify-between gap-2">
                <span className="text-[13px] g-ink-1">桌面发送快捷键</span>
                <select
                  aria-label="发送快捷键"
                  value={settings.sendMessageShortcut || 'enter'}
                  onChange={(e) =>
                    void updateSettings({
                      sendMessageShortcut: e.target.value as 'enter' | 'modEnter',
                    })
                  }
                  className={INLINE_SELECT}
                >
                  <option value="enter">Enter 发送</option>
                  <option value="modEnter">⌘/Ctrl + Enter 发送</option>
                </select>
              </div>

              <div className="px-3 h-11 flex items-center justify-between gap-2">
                <span className="text-[13px] g-ink-1">移动端回车直接发送</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={Boolean(settings.enterToSendOnMobile)}
                  onClick={() => void updateSettings({ enterToSendOnMobile: !settings.enterToSendOnMobile })}
                  className={`g-tog ${settings.enterToSendOnMobile ? 'on' : ''}`}
                  aria-label="移动端回车直接发送"
                >
                  <span className="g-tog-knob" />
                </button>
              </div>

              <div className="px-3 h-11 flex items-center justify-between gap-2">
                <div>
                  <div className="text-[13px] g-ink-1">Vim 编辑器键位模式 (Editor Mode)</div>
                  <div className="text-[10.5px] g-ink-3 font-mono">移动端偏好 editorMode: default | vim</div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={activeEditorMode === 'vim'}
                  aria-label="Vim 键位模式开关"
                  onClick={() => {
                    const next = activeEditorMode === 'vim' ? 'default' : 'vim';
                    void syncHostAndMobilePolicy({ editorMode: next });
                  }}
                  className={`g-tog ${activeEditorMode === 'vim' ? 'on' : ''}`}
                >
                  <span className="g-tog-knob" />
                </button>
              </div>

              <div className="px-3 py-2.5 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[13px] g-ink-1">自动上下文压缩阈值 (Auto-Compact)</div>
                  <div className="text-[10.5px] g-ink-3 font-mono">达到窗口百分比时自动触发 /compact</div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <input
                    type="range"
                    min={50}
                    max={98}
                    step={1}
                    aria-label="自动上下文压缩阈值"
                    value={activeAutoCompact > 100 ? 85 : activeAutoCompact}
                    onChange={(e) => {
                      const val = Number(e.target.value);
                      void syncHostAndMobilePolicy({ autoCompactThreshold: val });
                    }}
                    className="w-24"
                  />
                  <span className="text-[11.5px] font-mono g-cyan w-10 text-right">{activeAutoCompact}%</span>
                </div>
              </div>

              {hosts.length > 0 && (
                <div className="px-3 py-2.5 flex items-center justify-between gap-2">
                  <span className="text-[13px] g-ink-1 shrink-0">默认新建主机</span>
                  <select
                    aria-label="默认新建主机"
                    value={settings.defaultHostId || ''}
                    onChange={(e) => void updateSettings({ defaultHostId: e.target.value || undefined })}
                    className={INLINE_SELECT}
                  >
                    <option value="">自动选择在线主机</option>
                    {hosts.map((h) => (
                      <option key={h.id} value={h.id}>
                        {h.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div className="px-3 h-11 flex items-center justify-between gap-2">
                <span className="text-[13px] g-ink-1">冷启动开屏动效</span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={onPreviewSplash}
                    className="g-ghost px-2.5 h-7 border g-rule text-[11px] font-mono g-ink-2"
                  >
                    ▷ 预览
                  </button>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={prefs.bootSplashEnabled}
                    onClick={() => updatePrefs({ bootSplashEnabled: !prefs.bootSplashEnabled })}
                    className={`g-tog ${prefs.bootSplashEnabled ? 'on' : ''}`}
                    aria-label="开屏动效开关"
                  >
                    <span className="g-tog-knob" />
                  </button>
                </div>
              </div>

              <div className="px-3 py-2.5 flex items-center justify-between gap-2">
                <span className="text-[13px] g-ink-1">默认链接打开方式</span>
                <select
                  aria-label="默认链接打开方式"
                  value={settings.defaultLinkOpenTarget || 'preview'}
                  onChange={(e) =>
                    void updateSettings({ defaultLinkOpenTarget: e.target.value as 'preview' | 'external' })
                  }
                  className={INLINE_SELECT}
                >
                  <option value="preview">应用内 Preview 面板</option>
                  <option value="external">外部系统浏览器</option>
                </select>
              </div>
            </div>
          </section>
        )}

        {/* 02 Appearance (ENDLINK / DSH themes + Adaptive + Verbosity + ShowThinking) */}
        {showSection('appearance', '02 外观 appearance theme dsh-dark dsh-light adaptive system terminal archive endlink verbosity showthinking font width') && (
          <section>
            <div className="px-0.5 pb-1.5 text-[11.5px] font-medium g-ink-3 flex items-center gap-1.5">
              <span className="font-mono g-ink-4">02</span>
              <span>外观与轨迹展示 · Appearance &amp; Trajectory</span>
            </div>
            <div className="g-card r-sm overflow-hidden divide-y divide-[var(--g-rule)]">
              <div className="px-3 py-2.5 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-[13px] g-ink-1">主题模式 (Theme / Color Scheme)</span>
                  <span className="text-[10.5px] font-mono g-cyan">
                    {THEME_LABELS[prefs.theme ?? settings.theme ?? 'terminal']}
                  </span>
                </div>
                <div className="grid grid-cols-5 gap-1 font-mono">
                  {(['terminal', 'archive', 'dsh-dark', 'dsh-light', 'system'] as ThemeMode[]).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      onClick={() => handleSelectTheme(mode)}
                      title={THEME_LABELS[mode]}
                      className={`whitespace-nowrap h-8 px-1 text-[11px] r-xs border text-center transition leading-tight ${
                        (prefs.theme ?? settings.theme ?? 'terminal') === mode
                          ? 'border-[var(--g-cyan-ring)] bg-[var(--g-cyan-soft)] g-cyan font-semibold'
                          : 'border-[var(--g-rule)] g-card-2 g-ink-2'
                      }`}
                    >
                      {THEME_BUTTON_LABELS[mode]}
                    </button>
                  ))}
                </div>

                {(prefs.theme ?? settings.theme) === 'system' && (
                  <div className="grid grid-cols-2 gap-2 pt-1 text-[11px] font-mono">
                    <div>
                      <label className="block text-[10px] g-ink-3 mb-0.5">系统深色时使用:</label>
                      <select
                        aria-label="系统深色配色方案"
                        value={prefs.darkColorScheme || settings.darkColorScheme || 'dsh-dark'}
                        onChange={(e) => {
                          const darkColorScheme = e.target.value as 'terminal' | 'dsh-dark';
                          updatePrefs({ darkColorScheme });
                          void updateSettings({ darkColorScheme });
                        }}
                        className="w-full h-7 px-2 r-xs g-card text-[11.5px] font-mono g-ink-1 min-w-0"
                      >
                        <option value="dsh-dark">{THEME_LABELS['dsh-dark']}</option>
                        <option value="terminal">{THEME_LABELS.terminal}</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-[10px] g-ink-3 mb-0.5">系统浅色时使用:</label>
                      <select
                        aria-label="系统浅色配色方案"
                        value={prefs.lightColorScheme || settings.lightColorScheme || 'dsh-light'}
                        onChange={(e) => {
                          const lightColorScheme = e.target.value as 'archive' | 'dsh-light';
                          updatePrefs({ lightColorScheme });
                          void updateSettings({ lightColorScheme });
                        }}
                        className="w-full h-7 px-2 r-xs g-card text-[11.5px] font-mono g-ink-1 min-w-0"
                      >
                        <option value="dsh-light">{THEME_LABELS['dsh-light']}</option>
                        <option value="archive">{THEME_LABELS.archive}</option>
                      </select>
                    </div>
                  </div>
                )}
              </div>

              <div className="px-3 py-2.5 flex items-center justify-between gap-2">
                <div>
                  <div className="text-[13px] g-ink-1">步骤详尽度 (Verbosity)</div>
                  <div className="text-[10.5px] g-ink-3 font-mono">控制只读工具步骤聚合度 (low / medium / high)</div>
                </div>
                <select
                  aria-label="步骤详尽度"
                  value={activeVerbosity}
                  onChange={(e) => {
                    const verbosity = e.target.value as 'low' | 'medium' | 'high';
                    void syncHostAndMobilePolicy({
                      verbosity,
                      verboseConversationSteps: verbosity === 'high',
                    });
                  }}
                  className={INLINE_SELECT}
                >
                  <option value="low">Low (精简折叠)</option>
                  <option value="medium">Medium (标准聚合)</option>
                  <option value="high">High (完整步骤展开)</option>
                </select>
              </div>

              <div className="px-3 h-11 flex items-center justify-between gap-2">
                <span className="text-[13px] g-ink-1">显示模型推理过程 (Show Thinking /thinking)</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={activeShowThinking}
                  aria-label="显示模型推理过程"
                  onClick={() => {
                    const next = !activeShowThinking;
                    void syncHostAndMobilePolicy({ showThinking: next });
                  }}
                  className={`g-tog ${activeShowThinking ? 'on' : ''}`}
                >
                  <span className="g-tog-knob" />
                </button>
              </div>

              <div className="px-3 h-11 flex items-center justify-between">
                <span className="text-[13px] g-ink-1">列表行高</span>
                <div className={`g-seg ${!prefs.compactList ? 'right' : ''} w-[124px] text-[11.5px]`}>
                  <div className="g-seg-glider" />
                  <button
                    type="button"
                    onClick={() => updatePrefs({ compactList: true })}
                    className={`relative z-10 py-0.5 text-center transition ${
                      prefs.compactList ? 'font-medium g-ink-1' : 'g-ink-3'
                    }`}
                  >
                    紧凑 36px
                  </button>
                  <button
                    type="button"
                    onClick={() => updatePrefs({ compactList: false })}
                    className={`relative z-10 py-0.5 text-center transition ${
                      !prefs.compactList ? 'font-medium g-ink-1' : 'g-ink-3'
                    }`}
                  >
                    标准 41px
                  </button>
                </div>
              </div>

              <div className="px-3 h-11 flex items-center justify-between">
                <span className="text-[13px] g-ink-1">对话轨迹默认折叠</span>
                <div className={`g-seg ${!prefs.foldTraceDefault ? 'right' : ''} w-[124px] text-[11.5px]`}>
                  <div className="g-seg-glider" />
                  <button
                    type="button"
                    onClick={() => updatePrefs({ foldTraceDefault: true })}
                    className={`relative z-10 py-0.5 text-center transition ${
                      prefs.foldTraceDefault ? 'font-medium g-ink-1' : 'g-ink-3'
                    }`}
                  >
                    单行折叠
                  </button>
                  <button
                    type="button"
                    onClick={() => updatePrefs({ foldTraceDefault: false })}
                    className={`relative z-10 py-0.5 text-center transition ${
                      !prefs.foldTraceDefault ? 'font-medium g-ink-1' : 'g-ink-3'
                    }`}
                  >
                    默认展开
                  </button>
                </div>
              </div>

              <div className="px-3 py-2.5 flex items-center justify-between gap-2">
                <span className="text-[13px] g-ink-1">对话栏宽度</span>
                <select
                  aria-label="对话栏宽度"
                  value={settings.conversationWidth || 'default'}
                  onChange={(e) =>
                    void updateSettings({
                      conversationWidth: e.target.value as 'narrow' | 'default' | 'wide' | 'fill',
                    })
                  }
                  className={INLINE_SELECT}
                >
                  <option value="narrow">Narrow</option>
                  <option value="default">Default</option>
                  <option value="wide">Wide</option>
                  <option value="fill">Fill</option>
                </select>
              </div>

              <div className="px-3 py-2.5 flex items-center justify-between gap-2">
                <span className="text-[13px] g-ink-1">制品文档宽度</span>
                <select
                  aria-label="制品文档宽度"
                  value={settings.artifactWidth || 'default'}
                  onChange={(e) =>
                    void updateSettings({
                      artifactWidth: e.target.value as 'default' | 'wide' | 'fill',
                    })
                  }
                  className={INLINE_SELECT}
                >
                  <option value="default">Default</option>
                  <option value="wide">Wide</option>
                  <option value="fill">Fill</option>
                </select>
              </div>

              <div className="px-3 py-2.5 flex items-center justify-between gap-2">
                <span className="text-[13px] g-ink-1">正文字号</span>
                <select
                  aria-label="正文字号"
                  value={settings.fontSize || 'md'}
                  onChange={(e) => void updateSettings({ fontSize: e.target.value as 'sm' | 'md' | 'lg' })}
                  className={INLINE_SELECT}
                >
                  <option value="sm">紧凑 (SM)</option>
                  <option value="md">标准 (MD)</option>
                  <option value="lg">舒适 (LG)</option>
                </select>
              </div>

              <div className="px-3 h-11 flex items-center justify-between gap-2">
                <span className="text-[13px] g-ink-1">显示上下文窗口用量</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={settings.contextUsageIndicatorEnabled !== false}
                  onClick={() =>
                    void updateSettings({
                      contextUsageIndicatorEnabled: settings.contextUsageIndicatorEnabled === false,
                    })
                  }
                  className={`g-tog ${settings.contextUsageIndicatorEnabled !== false ? 'on' : ''}`}
                >
                  <span className="g-tog-knob" />
                </button>
              </div>
            </div>
          </section>
        )}

        {/* 03 Models, Effort & DSH Presets */}
        {showSection('models', '03 模型 models effort low medium high xhigh max preset agent permission mode') && (
          <section>
            <div className="px-0.5 pb-1.5 text-[11.5px] font-medium g-ink-3 flex items-center gap-1.5">
              <span className="font-mono g-ink-4">03</span>
              <span>模型与 DSH 预设 · Models &amp; Presets</span>
            </div>
            <div className="g-card r-sm overflow-hidden divide-y divide-[var(--g-rule)]">
              {hostModels.length > 0 && (
                <div className="px-3 py-2.5 flex items-center justify-between gap-2">
                  <span className="text-[13px] g-ink-1 shrink-0">默认模型</span>
                  <select
                    aria-label="默认模型"
                    value={settings.defaultModel || ''}
                    onChange={(e) => {
                      const val = e.target.value || undefined;
                      void syncHostAndMobilePolicy({ defaultModel: val });
                    }}
                    className={INLINE_SELECT}
                  >
                    <option value="">服务端默认</option>
                    {hostModels.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div className="px-3 py-2.5 flex items-center justify-between gap-2">
                <span className="text-[13px] g-ink-1 shrink-0">默认思考强度 (Effort)</span>
                <select
                  aria-label="默认思考强度"
                  value={settings.defaultThoughtLevel || 'high'}
                  onChange={(e) => {
                    const val = e.target.value;
                    void syncHostAndMobilePolicy({ defaultThoughtLevel: val });
                  }}
                  className={INLINE_SELECT}
                >
                  {EFFORT_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              <div className="px-3 py-2.5 flex items-center justify-between gap-2">
                <span className="text-[13px] g-ink-1 shrink-0">默认执行模式</span>
                <select
                  aria-label="默认执行模式"
                  value={settings.defaultMode || 'default'}
                  onChange={(e) => void updateSettings({ defaultMode: e.target.value })}
                  className={INLINE_SELECT}
                >
                  <option value="default">Default (按策略确认)</option>
                  <option value="accept-edits">Accept edits (自动编辑)</option>
                  <option value="auto">Auto (安全命令自动)</option>
                  <option value="plan">Plan (先规划)</option>
                  <option value="turbo">⚡ Turbo (全自动放行)</option>
                </select>
              </div>

              {/* Direct exposure of DSH Agent & Permission Presets */}
              <div className="px-3 py-2.5 space-y-2.5">
                <div>
                  <div className="text-[12px] font-medium g-ink-1 mb-1.5">
                    DSH Agent 预设 ({shownAgentPresets.length})
                  </div>
                  {shownAgentPresets.length === 0 ? (
                    <div className="text-[10.5px] font-mono g-ink-4">
                      当前 DSH 宿主未返回 Agent 预设
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                      {shownAgentPresets.map((preset) => (
                        <div
                          key={preset.id}
                          className="px-2 py-1.5 r-xs g-card-2 border g-rule space-y-0.5"
                        >
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="text-[11.5px] font-medium g-ink-1 truncate">
                              {preset.name}
                            </span>
                            {preset.isDefault && <span className="prts-inv">默认</span>}
                            {preset.builtin && <span className="prts-native-tag">内置</span>}
                            {preset.active && <span className="prts-native-tag">ACTIVE</span>}
                            {preset.broken && <span className="prts-warn-tag">异常</span>}
                          </div>
                          {preset.description && (
                            <div className="text-[10px] font-mono g-ink-3 line-clamp-2">
                              {preset.description}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                <div>
                  <div className="text-[12px] font-medium g-ink-1 mb-1.5">
                    DSH 权限预设 ({shownPermissionPresets.length})
                  </div>
                  {shownPermissionPresets.length === 0 ? (
                    <div className="text-[10.5px] font-mono g-ink-4">
                      当前 DSH 宿主未返回权限预设
                    </div>
                  ) : (
                    <div className="flex flex-wrap gap-1.5">
                      {shownPermissionPresets.map((preset) => (
                        <span
                          key={preset.id}
                          title={preset.description || preset.id}
                          className="px-2 py-1 r-xs g-card-2 border g-rule text-[11px] font-mono g-ink-1"
                        >
                          {preset.name}
                          {preset.active ? ' · ACTIVE' : ''}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* 1-row jump link to canonical ModelSheet DSH Presets */}
              <button
                type="button"
                onClick={() => setOverlay('model')}
                className="g-ghost w-full px-3 py-3 flex items-center justify-between gap-2 text-left rounded-none"
              >
                <div className="min-w-0">
                  <div className="text-[13px] g-ink-1">DSH 代理预设与权限预设 (Agent &amp; Permission Presets)</div>
                  <div className="text-[10.5px] g-ink-3 font-mono truncate">
                    在模型面板中切换 DSH Agent Presets、权限预设与思考强度
                  </div>
                </div>
                <span className="text-[11px] font-mono g-cyan shrink-0 flex items-center gap-1">
                  <span>配置</span>
                  <IconChevRight className="w-3.5 h-3.5" />
                </span>
              </button>
            </div>
          </section>
        )}

        {/* 04 Mobile permission preferences, sandbox, /permissions grants, internet, artifact & telemetry */}
        {showSection('permissions', '04 权限与沙箱 permissions sandbox execution always-proceed request-review strict internet artifact grants allow ask deny allowlist denylist browser domain telemetry turbo') && (
          <section className="space-y-2.5">
            <div className="px-0.5 flex items-center justify-between">
              <span className="text-[11.5px] font-medium g-ink-3 flex items-center gap-1.5">
                <span className="font-mono g-ink-4">04</span>
                <span>移动端权限偏好、沙箱与 /permissions · Mobile Policies</span>
              </span>
            </div>
            <div className="text-[10.5px] font-mono g-ink-4 px-0.5">
              以下均为 ENDLINK 移动端偏好（仅保存在本机服务端）；真实 DSH 宿主策略请在 05 的 Settings 命名空间中编辑。
            </div>

            <div className="g-card r-sm overflow-hidden divide-y divide-[var(--g-rule)]">
              <div className="px-3 py-2.5 flex items-center justify-between gap-2">
                <div>
                  <div className="text-[13px] g-ink-1">命令自动放行策略 (Execution Policy)</div>
                  <div className="text-[10.5px] font-mono g-ink-3">移动端确认流偏好（不修改宿主机权限策略）</div>
                </div>
                <select
                  aria-label="命令自动放行策略"
                  value={activeExecPolicy}
                  onChange={(e) => {
                    const val = e.target.value as NonNullable<typeof settings.cascadeAutoExecutionPolicy>;
                    void syncHostAndMobilePolicy({ cascadeAutoExecutionPolicy: val });
                  }}
                  className={INLINE_SELECT}
                >
                  <option value="request-review">Request Review (默认审查)</option>
                  <option value="proceed-in-sandbox">Proceed in Sandbox (沙箱内自动)</option>
                  <option value="always-proceed">Always Proceed (自动放行)</option>
                  <option value="strict">Strict (严格每次询问)</option>
                  <option value="auto">Auto (兼容旧版)</option>
                  <option value="sandbox">Sandbox (兼容旧版)</option>
                  <option value="eager">Eager (兼容旧版)</option>
                  <option value="off">Off (兼容旧版)</option>
                </select>
              </div>

              <div className="px-3 py-2.5 flex items-center justify-between gap-2">
                <span className="text-[13px] g-ink-1">跨工作区文件访问 (File Access)</span>
                <select
                  aria-label="跨工作区文件访问"
                  value={activeFilePolicy}
                  onChange={(e) => {
                    const val = e.target.value as 'ask' | 'allow' | 'deny';
                    void syncHostAndMobilePolicy({ nonWorkspaceFileAccessPolicy: val });
                  }}
                  className={INLINE_SELECT}
                >
                  <option value="ask">Ask (询问)</option>
                  <option value="allow">Allow (允许)</option>
                  <option value="deny">Deny (禁止)</option>
                </select>
              </div>

              <div className="px-3 py-2.5 flex items-center justify-between gap-2">
                <span className="text-[13px] g-ink-1">互联网与外部 URL 访问 (Internet Policy)</span>
                <select
                  aria-label="互联网访问策略"
                  value={activeInternetPolicy}
                  onChange={(e) => {
                    const val = e.target.value as 'allow' | 'ask' | 'deny';
                    void syncHostAndMobilePolicy({ internetAccessPolicy: val });
                  }}
                  className={INLINE_SELECT}
                >
                  <option value="allow">Allow (允许)</option>
                  <option value="ask">Ask (询问)</option>
                  <option value="deny">Deny (禁止)</option>
                </select>
              </div>

              <div className="px-3 py-2.5 flex items-center justify-between gap-2">
                <span className="text-[13px] g-ink-1">制品文档评审策略 (Artifact Review)</span>
                <select
                  aria-label="制品文档评审策略"
                  value={activeArtifactPolicy}
                  onChange={(e) => {
                    const val = e.target.value as 'manual' | 'auto';
                    void syncHostAndMobilePolicy({ artifactReviewPolicy: val });
                  }}
                  className={INLINE_SELECT}
                >
                  <option value="manual">Manual (需点击 Proceed 确认)</option>
                  <option value="auto">Auto (自动继续执行)</option>
                </select>
              </div>

              <div className="px-3 h-11 flex items-center justify-between gap-2">
                <span className="text-[13px] g-ink-1">启用终端执行沙箱 (--sandbox)</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={Boolean(activeSandbox)}
                  onClick={() => {
                    const next = !activeSandbox;
                    void syncHostAndMobilePolicy({ enableTerminalSandbox: next });
                  }}
                  className={`g-tog ${activeSandbox ? 'on' : ''}`}
                >
                  <span className="g-tog-knob" />
                </button>
              </div>

              <div className="px-3 py-2.5 flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-[13px] g-ink-1 flex items-center gap-1.5">
                    <span>⚡ 全局 Turbo 无沙箱</span>
                    {settings.turboSkipPermissions && (
                      <span
                        className="text-[9.5px] font-mono px-1 py-0.5 r-xs border"
                        style={{ color: 'var(--g-ochre)', borderColor: 'var(--g-ochre)' }}
                      >
                        ON
                      </span>
                    )}
                  </div>
                  <div className="text-[10.5px] g-ink-3">
                    启用 --dangerously-skip-permissions（重连 DSH 宿主后跳过终端沙箱与审批）
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={Boolean(settings.turboSkipPermissions)}
                  onClick={() => void updateSettings({ turboSkipPermissions: !settings.turboSkipPermissions })}
                  className={`g-tog shrink-0 ${settings.turboSkipPermissions ? 'on' : ''}`}
                  aria-label="全局 Turbo 无沙箱开关"
                >
                  <span className="g-tog-knob" />
                </button>
              </div>

              <div className="px-3 h-11 flex items-center justify-between gap-2">
                <div>
                  <div className="text-[13px] g-ink-1">允许诊断遥测 (Enable Telemetry)</div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={Boolean(activeTelemetry)}
                  aria-label="诊断遥测开关"
                  onClick={() => {
                    const next = !activeTelemetry;
                    void syncHostAndMobilePolicy({ enableTelemetry: next });
                  }}
                  className={`g-tog ${activeTelemetry ? 'on' : ''} disabled:opacity-45`}
                >
                  <span className="g-tog-knob" />
                </button>
              </div>

              {/* Command Allowlist / Denylist & Browser Domain Allowlist */}
              <div className="px-3 py-2.5 space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-[12.5px] g-ink-1">命令白名单 / 黑名单 &amp; 浏览器域名白名单</span>
                  <button
                    type="button"
                    onClick={() => void handleSaveCommandAndDomainLists()}
                    className="g-card px-2.5 h-6 r-xs text-[10.5px] font-mono g-cyan"
                  >
                    保存列表
                  </button>
                </div>
                <input
                  type="text"
                  value={allowlistDraft}
                  onChange={(e) => setAllowlistDraft(e.target.value)}
                  placeholder="命令白名单 Allowlist (逗号分隔，如 git status, npm test)"
                  className="w-full h-7 px-2 r-xs g-card text-[11.5px] font-mono g-ink-1"
                />
                <input
                  type="text"
                  value={denylistDraft}
                  onChange={(e) => setDenylistDraft(e.target.value)}
                  placeholder="命令黑名单 Denylist (逗号分隔，如 rm -rf, git push --force)"
                  className="w-full h-7 px-2 r-xs g-card text-[11.5px] font-mono g-ink-1"
                />
                <input
                  type="text"
                  value={domainAllowlistDraft}
                  onChange={(e) => setDomainAllowlistDraft(e.target.value)}
                  placeholder="浏览器域名白名单 (如 localhost, *.github.com)"
                  className="w-full h-7 px-2 r-xs g-card text-[11.5px] font-mono g-ink-1"
                />
              </div>

              {/* /permissions Grants Rule Builder (ECO-SET-02) */}
              <div className="px-3 py-2.5 space-y-2">
                <div className="text-[12.5px] font-medium g-ink-1">/permissions 细粒度授权规则构建器</div>
                {activeGrants.length > 0 && (
                  <div className="space-y-1">
                    {activeGrants.map((g, idx) => (
                      <div
                        key={g.id || `${g.effect}-${g.tool}-${g.pattern}-${idx}`}
                        className="px-2 py-1 r-xs g-card-2 flex items-center justify-between gap-2 text-[11px] font-mono"
                      >
                        <div className="min-w-0 truncate">
                          <span
                            className="uppercase font-bold mr-1.5"
                            style={{
                              color:
                                g.effect === 'deny'
                                  ? 'var(--g-red)'
                                  : g.effect === 'ask'
                                    ? 'var(--g-ochre)'
                                    : 'var(--g-green)',
                            }}
                          >
                            {g.effect}
                          </span>
                          <span className="g-ink-1">
                            {g.tool}({g.pattern || '*'})
                          </span>
                          {g.scope === 'workspace' && (
                            <span className="ml-1.5 text-[9.5px] g-ink-3">[workspace]</span>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() => void handleRemoveGrantRule(idx)}
                          className="text-rose-400 hover:underline shrink-0"
                        >
                          <IconTrash className="w-3 h-3" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
                <form onSubmit={(e) => void handleAddGrantRule(e)} className="flex items-center gap-1 flex-wrap">
                  <select
                    value={grantEffect}
                    onChange={(e) => setGrantEffect(e.target.value as 'allow' | 'ask' | 'deny')}
                    className={INLINE_SELECT}
                  >
                    <option value="allow">allow</option>
                    <option value="ask">ask</option>
                    <option value="deny">deny</option>
                  </select>
                  <select
                    value={grantTool}
                    onChange={(e) => setGrantTool(e.target.value)}
                    className={INLINE_SELECT}
                  >
                    <option value="command">command</option>
                    <option value="read_file">read_file</option>
                    <option value="write_file">write_file</option>
                    <option value="mcp">mcp</option>
                    <option value="read_url">read_url</option>
                  </select>
                  <input
                    type="text"
                    value={grantPattern}
                    onChange={(e) => setGrantPattern(e.target.value)}
                    placeholder="匹配规则 (如 npm run * 或 src/**)"
                    className="flex-1 min-w-[120px] h-7 px-2 r-xs g-card text-[11.5px] font-mono g-ink-1"
                  />
                  <button
                    type="submit"
                    className="g-cta h-7 px-2.5 text-[11px] font-mono flex items-center gap-0.5 shrink-0"
                  >
                    <IconPlus className="w-3 h-3" />
                    <span>添加</span>
                  </button>
                </form>
              </div>

              <div className="px-3 py-2.5 space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[13px] g-ink-1">终端初始化脚本 (Shell Setup)</span>
                  <button
                    type="button"
                    onClick={() => void updateSettings({ shellSetupScript: shellScriptDraft })}
                    className="g-card px-2.5 h-6 r-xs text-[10.5px] font-mono g-cyan"
                  >
                    保存
                  </button>
                </div>
                <textarea
                  rows={2}
                  aria-label="终端初始化脚本"
                  value={shellScriptDraft}
                  onChange={(e) => setShellScriptDraft(e.target.value)}
                  placeholder="例如：source ~/.zshrc"
                  className="w-full p-2 r-xs bg-[var(--g-glass-card-2)] border g-rule text-[11.5px] font-mono g-ink-1 outline-none resize-none"
                />
              </div>
            </div>
          </section>
        )}

        {/* 05 DSH Host Settings Namespaces, LLM Providers & Credentials */}
        {showHostSettings && (
          <section className="space-y-2">
            <div className="px-0.5 text-[11.5px] font-medium g-ink-3 flex items-center gap-1.5">
              <span className="font-mono g-ink-4">05</span>
              <span>DSH 宿主配置与提供商 · DSH Settings &amp; Providers</span>
            </div>

            <div className="g-card r-sm overflow-hidden divide-y divide-[var(--g-rule)]">
              {/* LLM Providers */}
              <div className="px-3 py-2.5 space-y-1.5">
                <div className="text-[12px] font-medium g-ink-1 flex items-center gap-1.5">
                  <IconShield className="g-cyan" />
                  <span>LLM 提供商 ({visibleProviders.length}/{dshProviders.length})</span>
                </div>
                {dshProviders.length === 0 ? (
                  <div className="text-[11px] font-mono g-ink-4">宿主未返回独立 Provider 列表（或尚未连接 DSH）</div>
                ) : (
                  <div className="space-y-1">
                    {visibleProviders.map((prov) => {
                      const refs = prov.credentialRefs || [];
                      return (
                        <div
                          key={prov.id}
                          className="px-2 py-1.5 r-xs g-card-2 space-y-1 text-[11px] font-mono"
                        >
                          <div className="flex items-center justify-between gap-2 flex-wrap">
                            <span className="g-ink-1 truncate">
                              {prov.name}
                              {prov.kind ? <span className="g-ink-4"> · {prov.kind}</span> : null}
                            </span>
                            <span className="flex items-center gap-1.5 shrink-0">
                              <span
                                className={prov.routable ? 'text-emerald-400' : 'g-ink-3'}
                                title="Provider 是否可路由"
                              >
                                {prov.routable ? 'ROUTABLE' : 'NOT ROUTABLE'}
                              </span>
                              <span className="g-ink-4">·</span>
                              <span
                                className={prov.configured ? 'g-cyan' : 'g-ink-3'}
                                title="Provider 是否已配置"
                              >
                                {prov.configured ? 'CONFIGURED' : 'UNCONFIGURED'}
                              </span>
                              <span className="g-ink-4">·</span>
                              <span className="g-ink-3">{prov.modelsCount ?? 0} 模型</span>
                            </span>
                          </div>
                          {prov.error && (
                            <div className="text-[10px] text-rose-400 break-words">ERROR: {prov.error}</div>
                          )}
                          {refs.length > 0 && (
                            <div className="text-[10px] g-ink-3 break-words">
                              凭据槽位: {refs.join(', ')}
                            </div>
                          )}
                        </div>
                      );
                    })}
                    {!providerSearch && hiddenProviders.length > 0 && (
                      <button
                        type="button"
                        aria-expanded={showUnconfigured}
                        onClick={() => setShowUnconfigured((open) => !open)}
                        className="g-ghost w-full h-8 r-xs border g-rule text-[11.5px] g-cyan"
                      >
                        {showUnconfigured ? '收起未配置提供商' : `展开其余 ${hiddenProviders.length} 个未配置提供商`}
                      </button>
                    )}
                  </div>
                )}
              </div>

              {/* DSH Settings Namespaces */}
              <div className="px-3 py-2.5 space-y-1.5">
                <div className="text-[12px] font-medium g-ink-1">DSH Settings 命名空间 ({dshNamespaces.length})</div>
                {dshNamespaces.length === 0 ? (
                  <div className="text-[11px] font-mono g-ink-4">暂无可编辑命名空间</div>
                ) : (
                  <div className="space-y-1">
                    {dshNamespaces.map((ns) => (
                      <div key={ns.ns} className="g-card-2 r-xs px-2 py-1.5 text-[11px] font-mono space-y-1.5">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="g-ink-1 truncate">
                              {ns.title || ns.ns}
                              {ns.title && ns.title !== ns.ns ? (
                                <span className="g-ink-4"> · {ns.ns}</span>
                              ) : null}
                            </div>
                            {ns.description && (
                              <div className="text-[10px] g-ink-3 truncate">{ns.description}</div>
                            )}
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <span className="g-ink-4 text-[10px]">rev {ns.revision ?? 0}</span>
                            <button
                              type="button"
                              onClick={() => {
                                if (nsEditing === ns.ns) {
                                  setNsEditing(null);
                                  setNsError('');
                                } else {
                                  startEditNamespace(ns);
                                }
                              }}
                              className="g-card h-6 px-2 r-xs text-[10px] font-mono g-cyan"
                            >
                              {nsEditing === ns.ns ? '收起' : '编辑'}
                            </button>
                          </div>
                        </div>
                        {nsEditing === ns.ns ? (
                          <div className="space-y-1.5">
                            <textarea
                              rows={8}
                              aria-label={`编辑 DSH 命名空间 ${ns.ns} 的 JSON`}
                              value={nsDraft}
                              onChange={(e) => setNsDraft(e.target.value)}
                              spellCheck={false}
                              className="w-full p-2 r-xs g-code border g-rule text-[10.5px] g-ink-1 outline-none resize-y"
                            />
                            {nsError && (
                              <div className="text-[10.5px] font-mono text-rose-400 break-words">
                                {nsError}
                              </div>
                            )}
                            <div className="flex justify-end gap-1.5">
                              <button
                                type="button"
                                onClick={() => {
                                  setNsEditing(null);
                                  setNsError('');
                                }}
                                className="g-ghost h-6 px-2 text-[10.5px]"
                              >
                                取消
                              </button>
                              <button
                                type="button"
                                disabled={nsSaving === ns.ns}
                                onClick={() => void handleSaveNamespace(ns)}
                                className="g-cta h-6 px-2.5 text-[10.5px] font-mono disabled:opacity-50"
                              >
                                {nsSaving === ns.ns ? '保存中...' : '保存到 DSH'}
                              </button>
                            </div>
                          </div>
                        ) : (
                          <pre className="m-0 p-2 r-xs g-code border g-rule text-[10px] g-ink-2 overflow-x-auto max-h-32">
                            {JSON.stringify(ns.values ?? {}, null, 2)}
                          </pre>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* DSH Credentials Vault */}
              <div className="px-3 py-2.5 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-[12px] g-ink-1">DSH 安全凭据库 ({credentialRefs.length})</div>
                  <button
                    type="button"
                    onClick={() => void refreshCredentialSlots()}
                    className="g-card h-6 px-2 r-xs text-[10px] font-mono g-cyan"
                  >
                    刷新槽位
                  </button>
                </div>
                {credError && (
                  <div className="px-2 py-1.5 r-xs text-[10.5px] font-mono text-rose-400 border border-[var(--g-red)] bg-[var(--g-red-soft)] flex items-center justify-between gap-2">
                    <span className="break-words">读取凭据失败：{credError}</span>
                    <button
                      type="button"
                      onClick={() => void refreshCredentialSlots()}
                      className="g-card h-6 px-2 r-xs text-[10px] font-mono g-cyan shrink-0"
                    >
                      重试
                    </button>
                  </div>
                )}
                {credentialRefs.length > 0 && (
                  <div className="space-y-1">
                    {credentialRefs.map((ref) => {
                      const slot = credSlots.find((s) => s.ref === ref);
                      const configured = Boolean(slot?.configured);
                      return (
                        <div
                          key={ref}
                          className="px-2 py-1.5 r-xs g-card-2 flex items-center justify-between gap-2 text-[10.5px] font-mono"
                        >
                          <div className="min-w-0">
                            <div className="g-ink-1 truncate">{ref}</div>
                            <div className="text-[10px] g-ink-3 truncate">
                              {configured ? '已配置' : '未写入'}
                              {slot?.source ? ` · 来源 ${slot.source}` : ''}
                              {slot?.label ? ` · ${slot.label}` : ''}
                              {slot?.updatedAt ? ` · ${slot.updatedAt}` : ''}
                            </div>
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <span className={configured ? 'text-emerald-400' : 'g-ink-4'}>
                              {configured ? 'CONFIGURED' : 'EMPTY'}
                            </span>
                            {configured && (
                              <button
                                type="button"
                                disabled={credBusyRef === ref}
                                onClick={() => void handleDeleteCredential(ref)}
                                className="g-ghost px-1.5 h-6 text-[10px] font-mono text-rose-400 disabled:opacity-50"
                              >
                                {credBusyRef === ref ? '删除中...' : '删除'}
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
                <form onSubmit={(e) => void handleSaveCredential(e)} className="space-y-1.5">
                  <div className="text-[11px] font-mono g-ink-2">写入 / 更新凭据</div>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <input
                      type="text"
                      value={credRefDraft}
                      onChange={(e) => setCredRefDraft(e.target.value)}
                      placeholder="凭据 Ref (如 provider.openai.apiKey)"
                      className="flex-1 min-w-[140px] h-7 px-2 r-xs g-card text-[11.5px] font-mono g-ink-1"
                    />
                    <input
                      type="password"
                      autoComplete="off"
                      value={credValDraft}
                      onChange={(e) => setCredValDraft(e.target.value)}
                      placeholder="Secret Value"
                      className="flex-1 min-w-[120px] h-7 px-2 r-xs g-card text-[11.5px] font-mono g-ink-1"
                    />
                    <button
                      type="submit"
                      disabled={credSaving || !credRefDraft.trim() || !credValDraft.trim()}
                      className="g-card h-7 px-2.5 r-xs text-[10.5px] font-mono g-cyan shrink-0 disabled:opacity-50"
                    >
                      {credSaving ? '写入中...' : '安全保存'}
                    </button>
                  </div>
                </form>
              </div>
            </div>
          </section>
        )}

        {/* 06 Customizations — 1-row canonical jump link to PluginsScreen (shown during search) */}
        {hasSearch && matchesSearch('扩展与自动化 customizations plugins mcp skills rules agents hooks workflows') && (
          <section>
            <div className="g-card r-sm overflow-hidden">
              <button
                type="button"
                onClick={() => setScreen('plugins')}
                className="g-ghost w-full px-3.5 py-3 flex items-center justify-between gap-2 rounded-none text-left"
              >
                <div className="min-w-0">
                  <div className="text-[13px] font-medium g-ink-1">扩展与自动化 · Plugins, MCP &amp; Customizations</div>
                  <div className="text-[11px] g-ink-3 font-mono">
                    {enabledPluginCount}/{plugins.length} 已启用 · 前往管理中心统一配置
                  </div>
                </div>
                <span className="text-[11.5px] g-cyan font-mono shrink-0">管理中心 →</span>
              </button>
            </div>
          </section>
        )}

        {/* 06 Notifications, Sound & Voice (ECO-PUSH-01) */}
        {showSection('notifications', '06 通知 提示音 语音 notifications push sound chime dictation ask_question error') && (
          <section>
            <div className="px-0.5 pb-1.5 text-[11.5px] font-medium g-ink-3 flex items-center gap-1.5">
              <span className="font-mono g-ink-4">06</span>
              <span>通知、提示音与语音 · Notifications &amp; Sound</span>
            </div>
            <div className="g-card r-sm overflow-hidden divide-y divide-[var(--g-rule)]">
              <div className="px-3 py-2.5 flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-[13px] g-ink-1">
                    {nativeApp ? '原生 APNs / 本地通知提醒' : '锁屏 Web Push 推送'}
                  </div>
                  <div className="text-[10.5px] g-ink-3">
                    {nativeApp
                      ? nativePushReady
                        ? '已启用 Capacitor 原生通知与锁屏提醒'
                        : '原生 iOS/Android 实时 WebSocket + 触觉提醒'
                      : pushSupported
                        ? '权限审批、结构化提问、异常中断与任务完成时推送（支持锁屏直接批准）'
                        : 'iOS Safari 需先「添加到主屏幕」以开启 Web Push'}
                  </div>
                  <div className="text-[10.5px] font-mono g-ink-3 mt-0.5">
                    {nativeApp
                      ? `原生通知权限：${
                          nativePermState === 'granted'
                            ? '已授权'
                            : nativePermState === 'denied'
                              ? '已拒绝（请到系统设置开启）'
                              : nativePermState === 'prompt'
                                ? '未请求'
                                : '未知'
                        }`
                      : `系统通知权限：${
                          webPermState === 'granted'
                            ? '已授权'
                            : webPermState === 'denied'
                              ? '已拒绝（请到浏览器站点设置开启）'
                              : webPermState === 'default'
                                ? '尚未授权'
                                : webPermState === 'unsupported'
                                  ? '当前环境不支持'
                                  : webPermState
                        }`}
                  </div>
                </div>
                {!nativeApp ? (
                  <div className="flex items-center gap-2 shrink-0">
                    {pushSubscribed && (
                      <button
                        type="button"
                        onClick={() => void sendTestPush()}
                        className="g-ghost px-2.5 h-7 border g-rule text-[11px] font-mono g-cyan"
                      >
                        测试推送
                      </button>
                    )}
                    <button
                      type="button"
                      role="switch"
                      aria-checked={pushSubscribed}
                      disabled={pushBusy}
                      onClick={() => void handleTogglePush()}
                      className={`g-tog ${pushSubscribed ? 'on' : ''}`}
                      aria-label="锁屏推送开关"
                    >
                      <span className="g-tog-knob" />
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    role="switch"
                    aria-checked={settings.notificationsEnabled !== false}
                    onClick={() =>
                      void updateSettings({ notificationsEnabled: settings.notificationsEnabled === false })
                    }
                    className={`g-tog ${settings.notificationsEnabled !== false ? 'on' : ''}`}
                    aria-label="锁屏推送开关"
                  >
                    <span className="g-tog-knob" />
                  </button>
                )}
              </div>

              <div className="px-3 py-2 flex flex-wrap items-center gap-3 text-[11.5px] font-mono g-ink-2">
                <label className="flex items-center gap-1 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={settings.pushOnApproval !== false}
                    onChange={(e) => void updateSettings({ pushOnApproval: e.target.checked })}
                  />
                  <span>权限审批</span>
                </label>
                <label className="flex items-center gap-1 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={settings.pushOnQuestion !== false}
                    onChange={(e) => void updateSettings({ pushOnQuestion: e.target.checked })}
                  />
                  <span>结构化提问 (ask_question)</span>
                </label>
                <label className="flex items-center gap-1 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={settings.pushOnError !== false}
                    onChange={(e) => void updateSettings({ pushOnError: e.target.checked })}
                  />
                  <span>异常中断</span>
                </label>
                <label className="flex items-center gap-1 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={settings.pushOnComplete !== false}
                    onChange={(e) => void updateSettings({ pushOnComplete: e.target.checked })}
                  />
                  <span>任务完成</span>
                </label>
              </div>

              <div className="px-3 h-11 flex items-center justify-between gap-2">
                <span className="text-[13px] g-ink-1">任务完成/审批/提问提示音</span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      unlockAudioOnGesture();
                      playAgentChime('complete', settings.soundVolume ?? 0.45);
                    }}
                    className="g-ghost px-2 h-7 border g-rule text-[11px] font-mono g-cyan"
                  >
                    试听
                  </button>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={settings.soundEnabled !== false}
                    onClick={() => void updateSettings({ soundEnabled: settings.soundEnabled === false })}
                    className={`g-tog ${settings.soundEnabled !== false ? 'on' : ''}`}
                  >
                    <span className="g-tog-knob" />
                  </button>
                </div>
              </div>

              <div className="px-3 py-2.5 flex items-center justify-between gap-3">
                <span className="text-[13px] g-ink-1 shrink-0">提示音量</span>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={settings.soundVolume ?? 0.45}
                  onChange={(e) => void updateSettings({ soundVolume: Number(e.target.value) })}
                  className="flex-1 max-w-[160px]"
                />
                <span className="text-[11px] font-mono g-cyan w-9 text-right">
                  {Math.round((settings.soundVolume ?? 0.45) * 100)}%
                </span>
              </div>

              <div className="px-3 py-2.5 flex items-center justify-between gap-2">
                <span className="text-[13px] g-ink-1">语音听写语言</span>
                <select
                  value={prefs.dictationLang}
                  onChange={(e) =>
                    updatePrefs({
                      dictationLang: e.target.value as 'auto' | 'zh-CN' | 'en-US' | 'ja-JP',
                    })
                  }
                  className={INLINE_SELECT}
                >
                  <option value="auto">自动检测</option>
                  <option value="zh-CN">中文 (zh-CN)</option>
                  <option value="en-US">English (en-US)</option>
                  <option value="ja-JP">日本語 (ja-JP)</option>
                </select>
              </div>
            </div>
          </section>
        )}

        {/* 07 Account, Balance, Quota Windows, Version/Changelog & Dry-Run Maintenance */}
        {showSection('account', '07 账号 主机 诊断 额度 account quota usage balance login changelog update clean compact dry-run undo diagnostics token connection ws') && (
          <section className="space-y-2.5">
            <div className="px-0.5 flex items-center justify-between">
              <span className="text-[11.5px] font-medium g-ink-3 flex items-center gap-1.5">
                <span className="font-mono g-ink-4">07</span>
                <span>
                  账号、额度、版本与维护 · {selectedHost?.name || settingsHostId}
                </span>
              </span>
              <button
                type="button"
                onClick={() => void handleRefreshUsage()}
                className="text-[11.5px] g-cyan font-mono flex items-center gap-1"
              >
                <IconRestart className={usageRefreshing ? 'animate-spin' : ''} />
                <span>刷新额度</span>
              </button>
            </div>

            {/* DSH Account, Balance & Host Authentication Card */}
            <div className="g-card r-sm p-3 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                  <span className="prts-inv">ACCOUNT</span>
                  <span className="text-[12.5px] font-medium g-ink-1 truncate">
                    {settings.hideAccountInfo
                      ? '已隐藏账号信息'
                      : account?.signedIn
                        ? account.name || account.email || 'DSH 账户'
                        : 'DSH 账户未登录'}
                  </span>
                  {account && (
                    <span
                      className="text-[9.5px] font-mono px-1.5 py-0.5 rounded shrink-0"
                      style={{
                        color: account.signedIn ? 'var(--g-green)' : 'var(--g-ochre)',
                        background: account.signedIn ? 'var(--g-green-soft)' : 'var(--g-ochre-soft)',
                      }}
                    >
                      {account.signedIn ? '已登录' : '未登录'}
                    </span>
                  )}
                  {hostAuthState && hostAuthState !== 'ready' && (
                    <span className="text-[9.5px] font-mono px-1.5 py-0.5 rounded g-card-2 g-ink-3 shrink-0">
                      宿主认证: {DSH_AUTH_STATE_LABELS[hostAuthState] || hostAuthState}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={authBusy}
                    onClick={() => void handleHostAuthLogin()}
                    className={`g-card px-2 py-0.5 r-xs text-[10.5px] font-mono ${
                      hostAuthNeedsLogin
                        ? 'text-amber-400 border border-amber-400/60 font-semibold'
                        : 'g-cyan'
                    }`}
                  >
                    {authBusy
                      ? '认证中...'
                      : hostAuthNeedsLogin
                        ? '⚠ DSH 宿主认证'
                        : '重新认证 DSH 宿主'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void updateSettings({ hideAccountInfo: !settings.hideAccountInfo })}
                    className="text-[10.5px] font-mono g-ink-3 hover:g-cyan"
                  >
                    {settings.hideAccountInfo ? '显示' : '隐藏'}
                  </button>
                </div>
              </div>

              {account?.walletEmpty && (
                <div className="p-2 r-xs text-[11px] font-mono text-amber-400 bg-[var(--g-ochre-soft)] flex items-center gap-1.5">
                  <IconAlert className="w-3.5 h-3.5 shrink-0" />
                  <span>
                    DSH 账户余额已耗尽
                    {typeof account.balance === 'number'
                      ? `（余额 ${account.balance} ${account.currency || ''}）`
                      : ''}
                  </span>
                </div>
              )}

              {account?.authNotice && (
                <div className="text-[10.5px] font-mono text-amber-400">{account.authNotice}</div>
              )}

              {!settings.hideAccountInfo && account && (
                <div className="text-[11px] font-mono g-ink-2 flex flex-wrap gap-3 pt-0.5">
                  {account.planName && (
                    <span>
                      方案: <strong>{account.planName}</strong>
                    </span>
                  )}
                  {typeof account.balance === 'number' && (
                    <span>
                      余额:{' '}
                      <strong className="g-cyan">
                        {account.balance} {account.currency || ''}
                      </strong>
                    </span>
                  )}
                  {typeof account.grantedBalance === 'number' && (
                    <span>
                      赠送余额:{' '}
                      <strong>
                        {account.grantedBalance} {account.currency || ''}
                      </strong>
                    </span>
                  )}
                  {typeof account.toppedUpBalance === 'number' && (
                    <span>
                      充值余额:{' '}
                      <strong>
                        {account.toppedUpBalance} {account.currency || ''}
                      </strong>
                    </span>
                  )}
                  {account.hasRunningTasks && <span className="text-amber-400">有后台账户任务运行中</span>}
                </div>
              )}
              {!settings.hideAccountInfo && !account && (
                <div className="text-[10.5px] font-mono g-ink-4">宿主暂未返回 DSH 账户信息</div>
              )}
            </div>

            {/* Quota Card with Reset Timestamp, Countdown & Burn Forecast (ECO-ACCT-01) */}
            <div className="g-card prts-corner-tri r-sm p-3 space-y-2.5">
              <div className="flex items-center justify-between text-[11px] font-mono">
                <span className="flex items-center gap-1.5 g-ink-2">
                  <span className="prts-inv">QUOTA</span>
                  <span>DSH 额度与配额窗口 ({selectedHost?.name || settingsHostId})</span>
                </span>
                {hostUsage?.fetchedAt && (
                  <span className="g-ink-4">
                    {new Date(hostUsage.fetchedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                  </span>
                )}
              </div>
              {hostUsage && hostUsage.entries.length > 0 ? (
                <div className="space-y-2.5">
                  {hostUsage.entries.map((entry, idx) => {
                    const resetInfo = formatQuotaCountdown(entry.resetAt);
                    const forecast = formatBurnForecast(entry);
                    return (
                      <div key={`${entry.group}-${entry.window}-${idx}`} className="space-y-1">
                        <div className="flex items-center justify-between text-[11.5px] font-mono">
                          <span className="g-ink-1 truncate">
                            {entry.group} <span className="g-ink-3">· {entry.window}</span>
                          </span>
                          <span className="g-cyan tabular-nums shrink-0">{entry.remainingPercent}%</span>
                        </div>
                        <div className="h-[4px] w-full r-xs overflow-hidden" style={{ background: 'var(--g-rule-2)' }}>
                          <div
                            className="h-full transition-all duration-300"
                            style={{
                              width: `${Math.max(2, Math.min(100, entry.remainingPercent))}%`,
                              background: entry.remainingPercent < 20 ? 'var(--g-red)' : 'var(--g-cyan)',
                            }}
                          />
                        </div>
                        {(resetInfo || forecast) && (
                          <div className="flex items-center justify-between text-[10px] font-mono g-ink-3 gap-2">
                            <span>
                              {resetInfo
                                ? `重置: ${resetInfo.localizedReset} (${resetInfo.countdown})`
                                : ''}
                            </span>
                            {forecast && <span className="g-ink-2 shrink-0">{forecast}</span>}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="text-[11.5px] g-ink-3">点击右上角「刷新额度」读取 DSH 宿主实时配额窗口</div>
              )}
            </div>

            {/* Live CLI & Desktop Version + Changelog & Updater Card (ECO-ACCT-01, PROTO-27) */}
            <div className="g-card r-sm p-3 flex items-center justify-between gap-2 flex-wrap">
              <div className="space-y-0.5 text-[11.5px] font-mono">
                <div className="g-ink-1 font-semibold">
                  DSH 宿主版本: {displayVersion}
                  {(versionInfo?.desktopVersion || selectedHostState?.desktopVersion) && (
                    <span className="ml-2 g-ink-3">
                      Desktop: {versionInfo?.desktopVersion || selectedHostState?.desktopVersion}
                    </span>
                  )}
                </div>
                {versionInfo?.updateAvailable && versionInfo.latestVersion && (
                  <div className="text-[10.5px] text-amber-400">
                    发现新版本: {versionInfo.latestVersion}
                  </div>
                )}
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setChangelogOpen(true)}
                  className="g-card h-7 px-2.5 r-xs text-[11px] font-mono g-ink-1"
                >
                  Changelog
                </button>
                <button
                  type="button"
                  disabled={updatingCli}
                  onClick={() => void handleUpdateCli()}
                  className="g-cta h-7 px-2.5 text-[11px] font-mono"
                >
                  {updatingCli ? '更新中...' : '检查更新'}
                </button>
              </div>
            </div>

            {/* Remote Hosts */}
            <div className="g-card r-sm overflow-hidden divide-y divide-[var(--g-rule)]">
              {hosts.map((h) => {
                const st = hostStates[h.id];
                const online = st?.reachability === 'online';
                const count = sessions.filter((s) => s.hostId === h.id && !s.archived).length;
                return (
                  <div key={h.id} className="px-3 py-2.5 flex items-center gap-2.5">
                    <span
                      className="w-1.5 h-1.5 rotate-45 shrink-0"
                      style={{ background: online ? 'var(--g-online)' : 'var(--g-ink-4)' }}
                    />
                    <div className="flex-1 min-w-0">
                      <div className="text-[13px] font-medium g-ink-1 truncate">{h.name}</div>
                      <div className="text-[11px] g-ink-3 font-mono truncate">
                        {count} 会话
                        {st?.latencyMs !== null && st?.latencyMs !== undefined ? ` · ${st.latencyMs}ms` : ''}
                        {st?.harnessVersion
                          ? ` · DSH ${st.harnessVersion}`
                          : st?.cliVersion
                            ? ` · ${st.cliVersion}`
                            : ''}
                      </div>
                      <div className="text-[10px] g-ink-3 font-mono flex items-center gap-1.5 flex-wrap mt-0.5">
                        <span
                          style={{ color: online ? 'var(--g-online)' : 'var(--g-ink-4)' }}
                        >
                          {HOST_REACHABILITY_LABELS[st?.reachability || 'unknown'] || st?.reachability || '未知'}
                        </span>
                        <span className={st?.muxConnected ? 'g-cyan' : 'g-ink-4'}>
                          {st?.muxConnected ? 'MUX 实时通道' : 'MUX 未连接'}
                        </span>
                        {st?.dshAuthState && (
                          <span>认证: {DSH_AUTH_STATE_LABELS[st.dshAuthState] || st.dshAuthState}</span>
                        )}
                        {st?.lastError && (
                          <span className="text-rose-400 truncate max-w-[190px]">{st.lastError}</span>
                        )}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setRestartHostId(h.id);
                        setOverlay('restart');
                      }}
                      className="g-ghost px-2 h-7 flex items-center gap-1 text-[11.5px] g-ink-2 shrink-0"
                    >
                      <IconRestart />
                      <span>重连</span>
                    </button>
                  </div>
                );
              })}
              <button
                type="button"
                onClick={() => setOverlay('hosts')}
                className="w-full px-3 h-9 text-left text-[12px] g-cyan hover:bg-[var(--g-hover)] font-medium"
              >
                管理 DSH 主机、~/.ssh/config 导入与远程节点 →
              </button>
            </div>

            {/* Tools, Shortcuts, Diagnostics & Dry-Run/Undo Storage Maintenance */}
            <div className="g-card r-sm overflow-hidden divide-y divide-[var(--g-rule)] text-[12.5px]">
              <button
                type="button"
                aria-label="快捷键一览"
                onClick={() => setOverlay('shortcuts')}
                className="w-full px-3 h-10 flex items-center justify-between hover:bg-[var(--g-hover)] text-left"
              >
                <span className="g-ink-1">键盘快捷键一览</span>
                <span className="text-[11px] font-mono g-cyan">⌘/</span>
              </button>
              <button
                type="button"
                aria-label="诊断信息"
                onClick={() => void handleOpenDiagnostics()}
                className="w-full px-3 h-10 flex items-center justify-between hover:bg-[var(--g-hover)] text-left"
              >
                <span className="g-ink-1">主机与 DSH 诊断包 ({selectedHost?.name || settingsHostId})</span>
                <span className="text-[11px] font-mono g-cyan">Diagnostics</span>
              </button>

              <div className="px-3 py-2.5 space-y-2">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <span className="g-ink-1 font-medium">会话存储维护 (Clean / Compact)</span>
                  <label className="flex items-center gap-1 text-[11px] font-mono g-cyan cursor-pointer">
                    <input
                      type="checkbox"
                      checked={maintDryRun}
                      onChange={(e) => setMaintDryRun(e.target.checked)}
                    />
                    <span>--dry-run 预演</span>
                  </label>
                </div>
                <div className="grid grid-cols-2 gap-1.5 text-[11px] font-mono">
                  <div className="flex items-center gap-1">
                    <span className="g-ink-3 shrink-0">保留最近:</span>
                    <input
                      type="number"
                      min={1}
                      value={maintKeepRecent}
                      onChange={(e) => setMaintKeepRecent(e.target.value)}
                      className="w-full h-7 px-2 r-xs g-card text-[11.5px] font-mono g-ink-1"
                    />
                  </div>
                  <div className="flex items-center gap-1">
                    <span className="g-ink-3 shrink-0">早于:</span>
                    <input
                      type="text"
                      value={maintOlderThan}
                      onChange={(e) => setMaintOlderThan(e.target.value)}
                      placeholder="30d"
                      className="w-full h-7 px-2 r-xs g-card text-[11.5px] font-mono g-ink-1"
                    />
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={maintBusy}
                    onClick={() => void handleMaintenance('compact')}
                    className="g-card h-7 px-2.5 r-xs text-[11px] font-mono g-ink-1 flex-1"
                  >
                    {maintDryRun ? '预演 Compact' : 'Compact'}
                  </button>
                  <button
                    type="button"
                    disabled={maintBusy}
                    onClick={() => void handleMaintenance('clean')}
                    className="g-card h-7 px-2.5 r-xs text-[11px] font-mono text-rose-400 flex-1"
                  >
                    {maintDryRun ? '预演 Clean' : 'Clean'}
                  </button>
                  <button
                    type="button"
                    disabled={maintBusy}
                    onClick={() => void handleMaintenance('undo')}
                    className="g-ghost h-7 px-2.5 border g-rule text-[11px] font-mono g-cyan shrink-0"
                  >
                    --undo 撤销
                  </button>
                </div>
                {maintOutput && (
                  <pre className="m-0 p-2 r-xs g-code border g-rule text-[10.5px] font-mono g-ink-2 whitespace-pre-wrap max-h-28 overflow-y-auto">
                    {maintOutput}
                  </pre>
                )}
              </div>
            </div>

            {/* Collapsible Connection & Token */}
            <div className="g-card r-sm overflow-hidden">
              <button
                type="button"
                onClick={() => setAdvancedOpen((v) => !v)}
                className="g-ghost w-full px-3 h-11 flex items-center justify-between rounded-none"
              >
                <span className="flex items-center gap-2 text-[13px] g-ink-2">
                  <span className={`g-chev ${advancedOpen ? 'open' : ''} g-ink-3`}>
                    <IconChevRight />
                  </span>
                  <span>高级与连接</span>
                </span>
                <span className="text-[11px] g-ink-3 font-mono">Token · 缓存 · iOS PWA</span>
              </button>

              <div className={`g-fold ${advancedOpen ? 'open' : ''}`}>
                <div className="border-t g-rule divide-y divide-[var(--g-rule)] text-[12.5px]">
                  <button
                    type="button"
                    onClick={() => setOverlay('qr')}
                    className="w-full px-3 py-2.5 flex items-center justify-between gap-2 hover:bg-[var(--g-hover)] text-left"
                  >
                    <span className="g-ink-2 shrink-0">服务端地址与 Token</span>
                    <span className="text-[11px] font-mono g-ink-3 truncate max-w-[200px] text-right">
                      {conn.serverUrl || '同源直连'} · WS{' '}
                      {WS_STATUS_LABELS[wsStatus] || wsStatus}
                      {authRequired ? ' · 需认证' : ''} · {conn.token ? 'Token 已配置' : 'Token 未配置'}
                    </span>
                  </button>

                  <div className="px-3 py-2 space-y-1 text-[10.5px] font-mono">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 g-ink-2">
                      <span>
                        WS:{' '}
                        <strong
                          style={{
                            color:
                              wsStatus === 'connected'
                                ? 'var(--g-green)'
                                : wsStatus === 'unauthorized'
                                  ? 'var(--g-red)'
                                  : 'var(--g-ochre)',
                          }}
                        >
                          {WS_STATUS_LABELS[wsStatus] || wsStatus}
                        </strong>
                      </span>
                      <span>认证要求: {authRequired ? '是' : '否'}</span>
                      <span>Token: {conn.token ? '已配置' : '未配置'}</span>
                    </div>
                    {lastError && (
                      <div className="text-rose-400 break-words">最近错误: {lastError}</div>
                    )}
                  </div>

                  {confirmRotate ? (
                    <div className="px-3 py-2.5 space-y-2 g-card-2">
                      <div className="text-[11.5px] g-ink-1">
                        轮换访问令牌后，其他已配对设备需要重新扫码。确认继续？
                      </div>
                      <div className="flex justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => setConfirmRotate(false)}
                          className="g-ghost h-8 px-3 text-[11.5px]"
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          disabled={rotating}
                          onClick={() => void handleRotateToken()}
                          className="g-press prts-cut h-8 px-3 text-[11.5px] font-medium text-white"
                          style={{ background: 'var(--g-red)' }}
                        >
                          {rotating ? '轮换中...' : '确认轮换'}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <button
                      type="button"
                      disabled={rotating}
                      onClick={() => setConfirmRotate(true)}
                      className="w-full px-3 h-10 flex items-center justify-between hover:bg-[var(--g-hover)] text-left"
                    >
                      <span className="g-ink-2">轮换访问令牌 (Rotate Token)</span>
                      <span className="text-[11px] font-mono" style={{ color: 'var(--g-ochre)' }}>
                        {rotating ? '轮换中...' : '重置'}
                      </span>
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => void handleClearCache()}
                    className="w-full px-3 h-10 flex items-center justify-between hover:bg-[var(--g-hover)] text-left"
                  >
                    <span className="g-ink-2">清理离线 App Shell 缓存</span>
                    <span className="text-[11px] font-mono g-ink-3">Clear</span>
                  </button>
                </div>
              </div>
            </div>
          </section>
        )}

        <div className="h-4" />
          </div>
        </div>
      </div>

      {/* Diagnostics Modal */}
      {diagOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ background: 'var(--g-drawer-scrim)' }}
          onClick={() => setDiagOpen(false)}
        >
          <div
            className="g-sheet border g-rule-2 r-sm p-4 w-full max-w-md space-y-3 max-h-[75dvh] flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <span className="text-[14px] font-semibold g-ink-1">主机与连接诊断</span>
              <button
                type="button"
                aria-label="关闭诊断面板"
                onClick={() => setDiagOpen(false)}
                className="g-ghost w-7 h-7 flex items-center justify-center"
              >
                <IconClose />
              </button>
            </div>
            <pre className="flex-1 overflow-auto phone-scroll p-3 r-sm g-code border g-rule text-[10.5px] font-mono g-ink-2 whitespace-pre-wrap select-text">
              {diag ? JSON.stringify(diag, null, 2) : '正在收集诊断数据...'}
            </pre>
          </div>
        </div>
      )}

      {/* DSH Version Changelog Modal (ECO-ACCT-01) */}
      {changelogOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ background: 'var(--g-drawer-scrim)' }}
          onClick={() => setChangelogOpen(false)}
        >
          <div
            className="g-sheet border g-rule-2 r-sm p-4 w-full max-w-lg space-y-3 max-h-[80dvh] flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span className="prts-inv">CHANGELOG</span>
                <span className="text-[14px] font-semibold g-ink-1">
                  DSH 宿主更新日志 ({displayVersion})
                </span>
              </div>
              <button
                type="button"
                aria-label="关闭更新日志"
                onClick={() => setChangelogOpen(false)}
                className="g-ghost w-7 h-7 flex items-center justify-center"
              >
                <IconClose />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto phone-scroll space-y-2.5 pr-1">
              {changelogEntries.length === 0 ? (
                <div className="py-8 text-center text-[12px] g-ink-3">
                  暂无可读取的更新日志记录
                </div>
              ) : (
                changelogEntries.map((entry) => (
                  <div key={entry.version} className="g-card r-sm p-3 space-y-1.5">
                    <div className="flex items-center justify-between text-[12.5px] font-mono">
                      <span className="font-semibold g-cyan">{entry.version}</span>
                      {entry.date && <span className="text-[10.5px] g-ink-3">{entry.date}</span>}
                    </div>
                    {entry.title && <div className="text-[12px] font-medium g-ink-1">{entry.title}</div>}
                    {entry.items && entry.items.length > 0 ? (
                      <ul className="list-disc pl-4 space-y-1 text-[11.5px] g-ink-2">
                        {entry.items.map((line, i) => (
                          <li key={i}>{line}</li>
                        ))}
                      </ul>
                    ) : entry.raw ? (
                      <pre className="m-0 text-[11px] font-mono g-ink-2 whitespace-pre-wrap">{entry.raw}</pre>
                    ) : null}
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
