import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError } from './api';
import { attachNativeAppListeners, hapticNotify, hapticTap, isNativePlatform } from './native';
import { DshWsClient, type WsStatus } from './ws';
import {
  markAllSessionsRead,
  parsePairingPayload,
  setMemeCatalog,
  shouldDispatchImmediately,
  triggerTextDownload,
  urlBase64ToUint8Array,
} from './utils';
import { installAudioUnlockListener, playAgentChime } from './components/sound';
import type {
  A2UICardData,
  AgentPresetEntry,
  ApprovalDraftState,
  ApprovalRequest,
  AskQuestionAnswer,
  AutomationTrigger,
  AuxFileSelection,
  AuxPaneTab,
  BgTaskItem,
  ChatMessage,
  ConnectionConfig,
  CreateSessionRequest,
  DshPairRequest,
  DshPairResult,
  FeedItem,
  FileAttachment,
  ForkSessionRequest,
  HostConfig,
  HostRuntimeState,
  ImageAttachment,
  ListViewMode,
  LocalUiPrefs,
  McpAppEntrypoint,
  McpResourceContext,
  McpServerInfo,
  MobileSettings,
  ModelInfo,
  OpenAuxTabItem,
  OverlayKind,
  PairInfo,
  PermissionPresetOption,
  PluginInfo,
  PluginsHubTab,
  ProjectItem,
  ReviewComment,
  ScreenKind,
  SessionFilterMode,
  SlashCommandItem,
  SubagentTreeState,
  SwarmState,
  TerminalTab,
  ThemeMode,
  ToastItem,
  UnifiedSession,
  UpdateSessionRequest,
  UsageInfo,
  WsEvent,
} from './types';

const STORAGE_CONN = 'dsh_mobile_conn_v1';
const STORAGE_PREFS = 'dsh_mobile_prefs_v1';
const STORAGE_PREFS_LEGACY = 'agy_mobile_prefs_v1';
const STORAGE_ACTIVE_SESSION = 'dsh_mobile_active_session_v1';
const STORAGE_APPROVAL_DRAFTS = 'dsh_mobile_approval_drafts_v1';
const STORAGE_OPEN_AUX_TABS = 'dsh_mobile_aux_tabs_v1';
const STORAGE_SIDEBAR_COLLAPSED = 'dsh_mobile_sidebar_collapsed_v1';

export function isDesktopViewportNow(minWidthPx = 1024): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia(`(min-width: ${minWidthPx}px)`).matches
  );
}

/** Reactive desktop breakpoint hook (`(min-width: 1024px)` by default). */
export function useIsDesktop(minWidthPx = 1024): boolean {
  const [isDesktop, setIsDesktop] = useState<boolean>(() => isDesktopViewportNow(minWidthPx));

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia(`(min-width: ${minWidthPx}px)`);
    const update = () => setIsDesktop(mql.matches);
    update();
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', update);
      return () => mql.removeEventListener('change', update);
    }
    mql.addListener(update);
    return () => mql.removeListener(update);
  }, [minWidthPx]);

  return isDesktop;
}

export type ParsedAppLinkAction =
  | { kind: 'file'; path: string; startLine?: number; endLine?: number }
  | { kind: 'conversation'; conversationId: string }
  | { kind: 'customization'; dir: string }
  | { kind: 'fragment'; fragmentId: string }
  | { kind: 'localhost'; url: string }
  | { kind: 'http'; url: string }
  | { kind: 'unknown'; href: string };

/** Unified protocol parser shared across App.tsx global link interception and MarkdownBlock. */
export function parseAppLinkAction(rawHref: string): ParsedAppLinkAction {
  const href = rawHref.trim();
  if (!href) return { kind: 'unknown', href };

  if (/^file:\/\//i.test(href)) {
    const parsed = parseFilePathAndLineRange(href);
    return { kind: 'file', path: parsed.path, startLine: parsed.startLine, endLine: parsed.endLine };
  }

  if (/^conversation:\/\//i.test(href)) {
    const conversationId = decodeURIComponent(href.replace(/^conversation:\/\/+/i, '').split(/[?#]/)[0] || '').trim();
    return conversationId ? { kind: 'conversation', conversationId } : { kind: 'unknown', href };
  }

  if (/^customization:\/\//i.test(href)) {
    const dir = decodeURIComponent(href.replace(/^customization:\/\/+/i, '').replace(/\/+$/, '')).trim();
    return { kind: 'customization', dir };
  }

  if (href.startsWith('#') && !href.startsWith('#session=') && !href.startsWith('#pair=')) {
    const fragmentId = decodeURIComponent(href.slice(1));
    return fragmentId ? { kind: 'fragment', fragmentId } : { kind: 'unknown', href };
  }

  if (/^https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::\d+)?(?:\/|$)/i.test(href)) {
    return { kind: 'localhost', url: href };
  }

  if (/^https?:\/\//i.test(href)) {
    return { kind: 'http', url: href };
  }

  return { kind: 'unknown', href };
}

const DEFAULT_PREFS: LocalUiPrefs = {
  lightColorScheme: 'archive',
  darkColorScheme: 'terminal',
  compactList: true,
  foldTraceDefault: true,
  bootSplashEnabled: false,
  dictationLang: 'auto',
  ttsVoiceSpeed: 1.0,
  auxDocked: false,
  auxWidthPx: 460,
  auxMaximized: false,
  customSessionOrder: [],
};

function loadStoredConnection(): ConnectionConfig {
  try {
    const raw = localStorage.getItem(STORAGE_CONN);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<ConnectionConfig>;
      return {
        serverUrl: typeof parsed.serverUrl === 'string' ? parsed.serverUrl : '',
        token: typeof parsed.token === 'string' ? parsed.token : '',
      };
    }
  } catch {
    // ignore
  }
  return { serverUrl: '', token: '' };
}

function loadStoredPrefs(): LocalUiPrefs {
  try {
    let raw = localStorage.getItem(STORAGE_PREFS);
    let dirty = false;
    if (!raw) {
      const legacyRaw = localStorage.getItem(STORAGE_PREFS_LEGACY);
      if (legacyRaw) {
        raw = legacyRaw;
        dirty = true;
        try {
          localStorage.removeItem(STORAGE_PREFS_LEGACY);
        } catch {
          // ignore
        }
      }
    }
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<LocalUiPrefs> & Record<string, unknown>;
      if (parsed.theme === ('agy-dark' as unknown)) {
        parsed.theme = 'dsh-dark';
        dirty = true;
      } else if (parsed.theme === ('agy-light' as unknown)) {
        parsed.theme = 'dsh-light';
        dirty = true;
      }
      if (parsed.lightColorScheme === ('agy-light' as unknown)) {
        parsed.lightColorScheme = 'dsh-light';
        dirty = true;
      }
      if (parsed.darkColorScheme === ('agy-dark' as unknown)) {
        parsed.darkColorScheme = 'dsh-dark';
        dirty = true;
      }
      const next: LocalUiPrefs = {
        ...DEFAULT_PREFS,
        ...parsed,
        customSessionOrder: Array.isArray(parsed.customSessionOrder) ? parsed.customSessionOrder : [],
      };
      if (dirty) {
        try {
          localStorage.setItem(STORAGE_PREFS, JSON.stringify(next));
        } catch {
          // ignore
        }
      }
      return next;
    }
  } catch {
    // ignore
  }
  return { ...DEFAULT_PREFS, customSessionOrder: [] };
}

function loadStoredJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (raw) {
      const parsed = JSON.parse(raw) as T;
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch {
    // ignore
  }
  return fallback;
}

export function parseFilePathAndLineRange(rawInput: string): AuxFileSelection {
  let cleaned = rawInput.trim();
  if (cleaned.startsWith('file://')) {
    try {
      const u = new URL(cleaned);
      const hash = u.hash.replace(/^#/, '');
      cleaned = decodeURIComponent(u.pathname) + (hash ? `#${hash}` : '');
    } catch {
      cleaned = cleaned.replace(/^file:\/\//, '');
    }
  }

  let startLine: number | undefined;
  let endLine: number | undefined;

  const hashMatch = cleaned.match(/^(.*?)#L(\d+)(?:-L?(\d+))?$/i);
  if (hashMatch) {
    cleaned = hashMatch[1];
    startLine = Number.parseInt(hashMatch[2], 10);
    if (hashMatch[3]) endLine = Number.parseInt(hashMatch[3], 10);
  } else {
    const colonMatch = cleaned.match(/^(.+?):(\d+)(?:-(\d+))?(?::\d+)?$/);
    if (colonMatch && !/^[a-zA-Z]$/.test(colonMatch[1])) {
      cleaned = colonMatch[1];
      startLine = Number.parseInt(colonMatch[2], 10);
      if (colonMatch[3]) endLine = Number.parseInt(colonMatch[3], 10);
    }
  }

  return {
    path: cleaned,
    ...(startLine && !Number.isNaN(startLine) ? { startLine } : {}),
    ...(endLine && !Number.isNaN(endLine) ? { endLine } : {}),
  };
}

interface ExtractedUrlNavigation {
  url?: string;
  token?: string;
  sessionId?: string;
  approvalId?: string;
  questionId?: string;
}

function extractUrlPairing(rawHref?: string): ExtractedUrlNavigation | null {
  try {
    const href = rawHref ?? window.location.href;

    // Custom Capacitor / iOS / Android deep link: dshmobile://session/<id>?approval=<aid>&question=<qid>
    // (`agymobile://` remains a legacy alias).
    if (/^(?:dshmobile|agymobile):\/\//i.test(href)) {
      const u = new URL(href);
      const hostOrAction = u.hostname || u.pathname.replace(/^\/+/, '').split('/')[0] || '';
      if (hostOrAction.toLowerCase() === 'session') {
        const segId = decodeURIComponent(u.pathname.replace(/^\/+/, '').replace(/^session\/+/, ''));
        const sessionId = segId || u.searchParams.get('id') || u.searchParams.get('session') || undefined;
        const approvalId = u.searchParams.get('approval') || u.searchParams.get('approvalId') || undefined;
        const questionId = u.searchParams.get('question') || u.searchParams.get('questionId') || undefined;
        if (sessionId) return { sessionId, approvalId, questionId };
      }
      const paired = parsePairingPayload(href);
      if (paired) return paired;
      return null;
    }

    const u = new URL(href);
    const hash = u.hash.replace(/^#/, '');
    const hashParams = new URLSearchParams(hash);
    const sessionId = hashParams.get('session') || u.searchParams.get('session') || undefined;
    const approvalId =
      hashParams.get('approval') ||
      hashParams.get('approvalId') ||
      u.searchParams.get('approval') ||
      u.searchParams.get('approvalId') ||
      undefined;
    const questionId =
      hashParams.get('question') ||
      hashParams.get('questionId') ||
      u.searchParams.get('question') ||
      u.searchParams.get('questionId') ||
      undefined;

    const hasPair =
      hashParams.has('pair') || u.searchParams.has('pair') || u.searchParams.has('token') || hashParams.has('token');

    let paired: { url?: string; token?: string } | null = null;
    if (hasPair) {
      paired = parsePairingPayload(href);
      if (!rawHref) {
        const cleanUrl = `${u.pathname}`;
        window.history.replaceState(null, '', cleanUrl);
      }
    }

    if (paired || sessionId || approvalId || questionId) {
      return { ...(paired || {}), sessionId, approvalId, questionId };
    }
  } catch {
    // ignore
  }
  return null;
}

export interface AuxPaneOpenTarget {
  previewUrl?: string;
  filePath?: string;
  startLine?: number;
  endLine?: number;
  artifactName?: string;
  sidecarUri?: string;
  mcpApp?: McpAppEntrypoint;
  a2uiCard?: A2UICardData;
  label?: string;
}

export interface AppStoreValue {
  // Connection & Auth
  conn: ConnectionConfig;
  wsStatus: WsStatus;
  authRequired: boolean;
  loading: boolean;
  lastError: string | null;
  saveConnection: (next: ConnectionConfig, reconnect?: boolean) => Promise<boolean>;
  reconnectWsNow: () => void;

  // Data
  hosts: HostConfig[];
  hostStates: Record<string, HostRuntimeState>;
  projects: ProjectItem[];
  agentPresets: AgentPresetEntry[];
  permissionPresets: PermissionPresetOption[];
  subagentsBySession: Record<string, SubagentTreeState>;
  sessions: UnifiedSession[];
  pendingApprovals: ApprovalRequest[];
  feeds: FeedItem[];
  groups: string[];
  triggers: AutomationTrigger[];
  terminalTabs: TerminalTab[];
  settings: MobileSettings;
  models: ModelInfo[];
  modelsByHost: Record<string, ModelInfo[]>;
  plugins: PluginInfo[];
  mcpServers: McpServerInfo[];
  slashCommands: SlashCommandItem[];
  usage: UsageInfo | null;
  usageByHost: Record<string, UsageInfo | null>;
  swarmBySession: Record<string, SwarmState | null>;
  tasksBySession: Record<string, BgTaskItem[]>;
  vapidPublicKey: string;
  pairInfo: PairInfo | null;

  // Navigation, Split-Pane & UI
  screen: ScreenKind;
  prevScreen: ScreenKind | null;
  setScreen: (s: ScreenKind) => void;
  goBackScreen: (fallback?: ScreenKind) => void;
  pluginsTab: PluginsHubTab;
  setPluginsTab: (t: PluginsHubTab) => void;
  drawerOpen: boolean;
  setDrawerOpen: (open: boolean) => void;
  sidebarCollapsed: boolean;
  setSidebarCollapsed: (collapsed: boolean) => void;
  toggleSidebarCollapsed: () => void;
  overlay: OverlayKind;
  setOverlay: (ov: OverlayKind) => void;
  openAppLink: (href: string, options?: { label?: string; defaultTarget?: 'external' | 'preview' }) => boolean;
  auxTab: AuxPaneTab;
  setAuxTab: (t: AuxPaneTab) => void;
  previewUrl: string;
  setPreviewUrl: (url: string) => void;
  pendingAuxFilePath: string | null;
  setPendingAuxFilePath: (path: string | null) => void;
  pendingAuxFileSelection: AuxFileSelection | null;
  setPendingAuxFileSelection: (sel: AuxFileSelection | null) => void;
  pendingArtifactName: string | null;
  setPendingArtifactName: (name: string | null) => void;
  pendingSidecarUri: string | null;
  setPendingSidecarUri: (uri: string | null) => void;
  pendingMcpApp: McpAppEntrypoint | null;
  setPendingMcpApp: (app: McpAppEntrypoint | null) => void;
  openAuxTabs: OpenAuxTabItem[];
  activateAuxTab: (tabItemId: string) => void;
  closeAuxTab: (tabItemId: string) => void;
  registerOpenAuxTab: (kind: AuxPaneTab, target?: AuxPaneOpenTarget | string) => void;
  openAuxPane: (tab: AuxPaneTab, urlOrFile?: string | AuxPaneOpenTarget) => void;
  restartHostId: string | null;
  setRestartHostId: (id: string | null) => void;
  listView: ListViewMode;
  setListView: (v: ListViewMode) => void;
  hostFilter: string;
  setHostFilter: (h: string) => void;
  sessionFilter: SessionFilterMode;
  setSessionFilter: (f: SessionFilterMode) => void;
  groupFilter: string;
  setGroupFilter: (g: string) => void;
  draftModel: string;
  setDraftModel: (m: string) => void;
  draftThoughtLevel: string;
  setDraftThoughtLevel: (t: string) => void;
  draftMode: string;
  setDraftMode: (m: string) => void;
  activeSessionId: string | null;
  activeSession: UnifiedSession | null;
  selectSession: (idOrRawId: string, closeDrawer?: boolean) => Promise<void>;
  splitSessionId: string | null;
  splitSession: UnifiedSession | null;
  setSplitSessionId: (id: string | null) => void;
  splitDirection: 'horizontal' | 'vertical';
  setSplitDirection: (dir: 'horizontal' | 'vertical') => void;
  homeScrollTop: number;
  setHomeScrollTop: (top: number) => void;
  focusedApprovalId: string | null;
  setFocusedApprovalId: (id: string | null) => void;
  focusedQuestionId: string | null;
  setFocusedQuestionId: (id: string | null) => void;

  // Persistent Approval Drafts (VER-06)
  approvalDrafts: Record<string, ApprovalDraftState>;
  updateApprovalDraft: (approvalId: string, patch: Partial<ApprovalDraftState>) => void;
  clearApprovalDraft: (approvalId: string) => void;

  // Composer bridge, MCP resource chips & Review comments
  composerPendingInsert: { id: number; text: string } | null;
  insertIntoComposer: (text: string) => void;
  clearComposerInsert: () => void;
  pendingMcpContexts: McpResourceContext[];
  addMcpContext: (ctx: McpResourceContext) => void;
  removeMcpContext: (uri: string) => void;
  clearMcpContexts: () => void;
  reviewComments: ReviewComment[];
  addReviewComment: (comment: Omit<ReviewComment, 'id' | 'createdAt'>) => void;
  removeReviewComment: (id: string) => void;
  clearReviewComments: () => void;

  // Local UI Preferences
  prefs: LocalUiPrefs;
  setTheme: (theme: ThemeMode) => void;
  updatePrefs: (patch: Partial<LocalUiPrefs>) => void;
  settingsFocusRequest: { id: number; query: string } | null;
  requestSettingsFocus: (query: string) => void;

  // Actions
  refreshBootstrap: () => Promise<boolean>;
  refreshSessions: () => Promise<void>;
  refreshFeeds: () => Promise<void>;
  markAllRead: (hostId?: string) => Promise<void>;
  createGroup: (name: string) => Promise<void>;
  deleteGroup: (name: string) => Promise<void>;
  refreshProjects: (hostId?: string) => Promise<void>;
  saveProject: (project: Partial<ProjectItem> & { name: string; folders: string[]; hostId?: string }) => Promise<ProjectItem | null>;
  deleteProject: (id: string) => Promise<void>;
  pairDshHost: (req: DshPairRequest) => Promise<DshPairResult | null>;
  mutateGoal: (
    sessionId: string,
    verb: 'create' | 'edit' | 'pause' | 'resume' | 'complete' | 'clear',
    body?: { objective?: string; maxGoalRounds?: number; goalId?: string; revision?: number },
  ) => Promise<boolean>;
  steerQueuedPrompt: (sessionId: string, qid: string) => Promise<void>;
  submitA2uiAnswer: (
    sessionId: string,
    body: {
      callId?: string;
      surfaceId?: string;
      action?: string;
      context?: Record<string, unknown>;
      sourceComponentId?: string;
      dataModels?: Record<string, unknown>;
      skipped?: boolean;
      userMessage?: string;
      token?: string;
      promptText?: string;
    },
  ) => Promise<boolean>;
  refreshSubagents: (sessionId: string) => Promise<SubagentTreeState | null>;
  promptSubagent: (sessionId: string, childSessionId: string, message: string) => Promise<void>;
  interruptSubagent: (sessionId: string, childSessionId: string) => Promise<void>;
  selectSubagentModel: (
    sessionId: string,
    childSessionId: string,
    provider: string,
    model: string,
    reasoningEffort?: string,
  ) => Promise<void>;
  refreshUsage: (hostId?: string) => Promise<void>;
  refreshModels: (hostId?: string) => Promise<void>;
  refreshMcpServers: (hostId?: string) => Promise<void>;
  refreshAutomations: () => Promise<void>;
  refreshTerminals: () => Promise<void>;
  refreshPairInfo: () => Promise<void>;
  refreshSwarm: (sessionId: string) => Promise<SwarmState | null>;
  refreshSessionTasks: (sessionId: string) => Promise<BgTaskItem[]>;
  sendSessionTaskInput: (sessionId: string, taskId: string, input: string) => Promise<void>;
  killSessionTask: (sessionId: string, taskId: string) => Promise<void>;
  createSession: (req: CreateSessionRequest) => Promise<UnifiedSession | null>;
  quickStartPrompt: (
    text: string,
    images?: ImageAttachment[],
    attachments?: FileAttachment[],
  ) => Promise<UnifiedSession | null>;
  markSessionRead: (id: string) => Promise<void>;
  loadOlderMessages: (id: string) => Promise<boolean>;
  shareOrDownload: (filename: string, content: string, mimeType?: string) => Promise<void>;
  exportSession: (id: string, format: 'md' | 'json') => Promise<void>;
  updateSession: (id: string, patch: UpdateSessionRequest) => Promise<void>;
  deleteSession: (id: string, opts?: { archiveOnly?: boolean }) => Promise<void>;
  forkSession: (id: string, opts?: ForkSessionRequest) => Promise<UnifiedSession | null>;
  sendPrompt: (
    sessionId: string,
    text: string,
    images?: ImageAttachment[],
    attachments?: FileAttachment[],
    opts?: { exitPlanMode?: boolean; confirmBranchFallback?: boolean },
  ) => Promise<void>;
  updateQueuedPrompt: (
    sessionId: string,
    qid: string,
    text: string,
    extra?: { images?: ImageAttachment[]; attachments?: FileAttachment[] },
  ) => Promise<void>;
  reorderQueuedPrompts: (sessionId: string, orderedIds: string[]) => Promise<void>;
  deleteQueuedPrompt: (sessionId: string, qid: string) => Promise<void>;
  sendQueuedNow: (sessionId: string, qid: string) => Promise<void>;
  askSideQuestion: (
    sessionId: string,
    body: { question: string; anchorMessageId?: string; anchorQuote?: string; threadId?: string },
  ) => Promise<void>;
  cancelSideQuestion: (sessionId: string, tid: string) => Promise<void>;
  deleteSideQuestion: (sessionId: string, tid: string) => Promise<void>;
  submitAskQuestion: (
    sessionId: string,
    qid: string,
    body: {
      selectedIds?: string[];
      writeInText?: string;
      answers?: AskQuestionAnswer[];
      action: 'submit' | 'dismiss';
    },
  ) => Promise<void>;
  submitFeedback: (
    sessionId: string,
    body: {
      messageId: string;
      rating: 'positive' | 'negative' | null;
      reasons?: string[];
      comment?: string;
    },
  ) => Promise<void>;
  retryMessage: (sessionId: string, messageId: string, opts?: { revertWorkspace?: boolean }) => Promise<void>;
  editMessage: (
    sessionId: string,
    messageId: string,
    text: string,
    extra?: { images?: ImageAttachment[]; attachments?: FileAttachment[]; revertWorkspace?: boolean },
  ) => Promise<void>;
  revertToTurn: (sessionId: string, turnIndex: number, revertWorkspace?: boolean) => Promise<void>;
  cancelSession: (sessionId: string) => Promise<void>;
  resolveApproval: (
    approvalId: string,
    decision: 'allow' | 'deny',
    optionId?: string,
    extra?: { editedScope?: string; feedback?: string },
  ) => Promise<void>;
  addHost: (host: Partial<HostConfig> & { name: string }) => Promise<boolean>;
  updateHost: (hostId: string, patch: Partial<HostConfig>) => Promise<boolean>;
  deleteHost: (hostId: string) => Promise<void>;
  probeHosts: (hostId?: string) => Promise<void>;
  restartHostAcp: (hostId: string) => Promise<void>;
  togglePlugin: (name: string, enabled: boolean, hostId?: string) => Promise<void>;
  refreshPlugins: (hostId?: string) => Promise<void>;
  installPlugin: (target: string, hostId?: string) => Promise<boolean>;
  importPlugins: (source?: string, hostId?: string) => Promise<void>;
  validatePlugin: (target?: string, hostId?: string, strict?: boolean) => Promise<{ ok: boolean; output?: string }>;
  uninstallPlugin: (name: string, hostId?: string) => Promise<void>;
  addMcpServer: (body: {
    hostId?: string;
    name: string;
    type: 'stdio' | 'http';
    commandOrUrl: string;
    args?: string[];
    env?: Record<string, string>;
    headers?: Record<string, string>;
  }) => Promise<boolean>;
  toggleMcpServer: (name: string, enabled: boolean, hostId?: string) => Promise<void>;
  removeMcpServer: (name: string, hostId?: string) => Promise<void>;
  createAutomation: (body: Omit<AutomationTrigger, 'id' | 'source'>) => Promise<boolean>;
  updateAutomation: (id: string, patch: Partial<AutomationTrigger>) => Promise<void>;
  deleteAutomation: (id: string, hostId?: string) => Promise<void>;
  runAutomation: (id: string) => Promise<void>;
  createTerminal: (hostId: string, cwd?: string, title?: string, sessionId?: string) => Promise<TerminalTab | null>;
  deleteTerminal: (id: string) => Promise<void>;
  updateSettings: (patch: Partial<MobileSettings>) => Promise<void>;
  rotateToken: () => Promise<string | null>;
  enableWebPush: () => Promise<boolean>;
  disableWebPush: () => Promise<void>;
  sendTestPush: () => Promise<void>;
  pushSupported: boolean;
  pushSubscribed: boolean;

  // Toast
  toast: ToastItem | null;
  showToast: (message: string, level?: 'info' | 'warning' | 'error') => void;
}

const AppStoreContext = createContext<AppStoreValue | null>(null);

export const AppStoreProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const initialUrlData = useMemo(() => extractUrlPairing(), []);
  const [conn, setConn] = useState<ConnectionConfig>(() => {
    const stored = loadStoredConnection();
    if (initialUrlData?.token) {
      const merged: ConnectionConfig = {
        serverUrl: initialUrlData.url ?? stored.serverUrl,
        token: initialUrlData.token,
      };
      if (merged.serverUrl && merged.serverUrl === window.location.origin) {
        merged.serverUrl = '';
      }
      localStorage.setItem(STORAGE_CONN, JSON.stringify(merged));
      return merged;
    }
    return stored;
  });

  const [prefs, setPrefs] = useState<LocalUiPrefs>(() => loadStoredPrefs());
  const [wsStatus, setWsStatus] = useState<WsStatus>('disconnected');
  const [authRequired, setAuthRequired] = useState(false);
  const [loading, setLoading] = useState(true);
  const [lastError, setLastError] = useState<string | null>(null);

  const [hosts, setHosts] = useState<HostConfig[]>([]);
  const [hostStates, setHostStates] = useState<Record<string, HostRuntimeState>>({});
  const [projects, setProjects] = useState<ProjectItem[]>([]);
  const [agentPresets, setAgentPresets] = useState<AgentPresetEntry[]>([]);
  const [permissionPresets, setPermissionPresets] = useState<PermissionPresetOption[]>([]);
  const [subagentsBySession, setSubagentsBySession] = useState<Record<string, SubagentTreeState>>({});
  const [sessions, setSessions] = useState<UnifiedSession[]>([]);
  const [pendingApprovals, setPendingApprovals] = useState<ApprovalRequest[]>([]);
  const [feeds, setFeeds] = useState<FeedItem[]>([]);
  const [groups, setGroups] = useState<string[]>([]);
  const [triggers, setTriggers] = useState<AutomationTrigger[]>([]);
  const [terminalTabs, setTerminalTabs] = useState<TerminalTab[]>([]);
  const [settings, setSettings] = useState<MobileSettings>({
    notificationsEnabled: true,
    pushEnabled: false,
    pushOnApproval: true,
    pushOnComplete: true,
    soundEnabled: true,
    soundVolume: 0.45,
    contextUsageIndicatorEnabled: true,
    queuedMessageDeliveryStrategy: 'queue',
    sendMessageShortcut: 'enter',
    enterToSendOnMobile: false,
    sortBy: 'last_updated',
    groupBy: 'none',
  });
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [modelsByHost, setModelsByHost] = useState<Record<string, ModelInfo[]>>({});
  const [plugins, setPlugins] = useState<PluginInfo[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServerInfo[]>([]);
  const [slashCommands, setSlashCommands] = useState<SlashCommandItem[]>([]);
  const [usage, setUsage] = useState<UsageInfo | null>(null);
  const [usageByHost, setUsageByHost] = useState<Record<string, UsageInfo | null>>({});
  const [swarmBySession, setSwarmBySession] = useState<Record<string, SwarmState | null>>({});
  const [tasksBySession, setTasksBySession] = useState<Record<string, BgTaskItem[]>>({});
  const [vapidPublicKey, setVapidPublicKey] = useState('');
  const [pairInfo, setPairInfo] = useState<PairInfo | null>(null);

  const [screen, setScreenRaw] = useState<ScreenKind>('chat');
  const [prevScreen, setPrevScreen] = useState<ScreenKind | null>(null);
  const screenRef = useRef<ScreenKind>(screen);
  screenRef.current = screen;
  const prevScreenRef = useRef<ScreenKind | null>(prevScreen);
  prevScreenRef.current = prevScreen;
  const [pluginsTab, setPluginsTab] = useState<PluginsHubTab>('plugins');
  const [sessionFilter, setSessionFilter] = useState<SessionFilterMode>('all');
  const [groupFilter, setGroupFilter] = useState<string>('');
  const [draftModel, setDraftModel] = useState<string>('');
  const [draftThoughtLevel, setDraftThoughtLevel] = useState<string>('high');
  const [draftMode, setDraftMode] = useState<string>('default');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsedRaw] = useState<boolean>(() => {
    try {
      return localStorage.getItem(STORAGE_SIDEBAR_COLLAPSED) === '1';
    } catch {
      return false;
    }
  });
  const [overlay, setOverlayRaw] = useState<OverlayKind>(null);
  const [auxTab, setAuxTab] = useState<AuxPaneTab>('files');
  const [previewUrl, setPreviewUrl] = useState<string>('');
  const [pendingAuxFilePath, setPendingAuxFilePath] = useState<string | null>(null);
  const [pendingAuxFileSelection, setPendingAuxFileSelection] = useState<AuxFileSelection | null>(null);
  const [pendingArtifactName, setPendingArtifactName] = useState<string | null>(null);
  const [pendingSidecarUri, setPendingSidecarUri] = useState<string | null>(null);
  const [pendingMcpApp, setPendingMcpApp] = useState<McpAppEntrypoint | null>(null);
  const [openAuxTabsBySession, setOpenAuxTabsBySession] = useState<Record<string, OpenAuxTabItem[]>>(() =>
    loadStoredJson<Record<string, OpenAuxTabItem[]>>(STORAGE_OPEN_AUX_TABS, {}),
  );
  const [restartHostId, setRestartHostId] = useState<string | null>(null);
  const [settingsFocusRequest, setSettingsFocusRequest] = useState<{ id: number; query: string } | null>(null);
  const [listView, setListView] = useState<ListViewMode>('project');
  const [hostFilter, setHostFilter] = useState<string>('all');
  const [activeSessionId, setActiveSessionId] = useState<string | null>(
    () => initialUrlData?.sessionId || localStorage.getItem(STORAGE_ACTIVE_SESSION),
  );
  const [splitSessionId, setSplitSessionId] = useState<string | null>(null);
  const [splitDirection, setSplitDirection] = useState<'horizontal' | 'vertical'>('horizontal');
  const [homeScrollTop, setHomeScrollTop] = useState<number>(0);
  const [focusedApprovalId, setFocusedApprovalId] = useState<string | null>(
    () => initialUrlData?.approvalId || null,
  );
  const [focusedQuestionId, setFocusedQuestionId] = useState<string | null>(
    () => initialUrlData?.questionId || null,
  );
  const [approvalDrafts, setApprovalDrafts] = useState<Record<string, ApprovalDraftState>>(() =>
    loadStoredJson<Record<string, ApprovalDraftState>>(STORAGE_APPROVAL_DRAFTS, {}),
  );

  const [composerPendingInsert, setComposerPendingInsert] = useState<{ id: number; text: string } | null>(null);
  const [pendingMcpContexts, setPendingMcpContexts] = useState<McpResourceContext[]>([]);
  const [reviewComments, setReviewComments] = useState<ReviewComment[]>([]);

  const [pushSubscribed, setPushSubscribed] = useState(false);
  const [toast, setToast] = useState<ToastItem | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const toastIdRef = useRef(0);
  const insertIdRef = useRef(0);
  const wsRef = useRef<DshWsClient | null>(null);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const activeSessionIdRef = useRef(activeSessionId);
  activeSessionIdRef.current = activeSessionId;
  const sessionStatusRef = useRef<Record<string, string>>({});
  const seenQuestionIdsRef = useRef<Set<string>>(new Set());
  const seenErrorKeysRef = useRef<Set<string>>(new Set());
  const olderCursorRef = useRef<Record<string, number | undefined>>({});

  const nativeApp = isNativePlatform();
  const pushSupported =
    !nativeApp &&
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window;

  useEffect(() => {
    return installAudioUnlockListener();
  }, []);

  const showToast = useCallback((message: string, level: 'info' | 'warning' | 'error' = 'info') => {
    toastIdRef.current += 1;
    setToast({ id: toastIdRef.current, message, level });
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
    }, 2400);
  }, []);

  const updatePrefs = useCallback((patch: Partial<LocalUiPrefs>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      localStorage.setItem(STORAGE_PREFS, JSON.stringify(next));
      return next;
    });
  }, []);

  const setTheme = useCallback(
    (theme: ThemeMode) => {
      updatePrefs({ theme });
    },
    [updatePrefs],
  );

  const requestSettingsFocus = useCallback((categoryOrQuery: string) => {
    const query = String(categoryOrQuery ?? '').trim();
    setSettingsFocusRequest((prev) => ({ id: (prev?.id ?? 0) + 1, query }));
    try {
      sessionStorage.setItem('agy_settings_focus_query', query);
    } catch {
      // ignore
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('endlink:settings-focus', { detail: { query } }));
      // Clear the sessionStorage fallback shortly afterwards so a later fresh Settings mount
      // doesn't re-apply a stale focus query once the already-mounted screen consumed the event.
      window.setTimeout(() => {
        try {
          if (sessionStorage.getItem('agy_settings_focus_query') === query) {
            sessionStorage.removeItem('agy_settings_focus_query');
          }
        } catch {
          // ignore
        }
      }, 1500);
    }
  }, []);

  const updateApprovalDraft = useCallback((approvalId: string, patch: Partial<ApprovalDraftState>) => {
    setApprovalDrafts((prev) => {
      const existing = prev[approvalId] || { approvalId };
      const next = { ...prev, [approvalId]: { ...existing, ...patch, approvalId } };
      try {
        localStorage.setItem(STORAGE_APPROVAL_DRAFTS, JSON.stringify(next));
      } catch {
        // ignore storage quota errors
      }
      return next;
    });
  }, []);

  const clearApprovalDraft = useCallback((approvalId: string) => {
    setApprovalDrafts((prev) => {
      if (!(approvalId in prev)) return prev;
      const next = { ...prev };
      delete next[approvalId];
      try {
        localStorage.setItem(STORAGE_APPROVAL_DRAFTS, JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const setScreen = useCallback((next: ScreenKind) => {
    if (next !== screenRef.current) {
      const curr = screenRef.current;
      prevScreenRef.current = curr;
      setPrevScreen(curr);
    }
    screenRef.current = next;
    setScreenRaw(next);
  }, []);

  const goBackScreen = useCallback((fallback?: ScreenKind) => {
    const prev = prevScreenRef.current;
    const curr = screenRef.current;
    const target: ScreenKind =
      prev && prev !== curr
        ? prev
        : fallback ?? (curr === 'settings' || curr === 'plugins' ? 'chat' : 'home');
    prevScreenRef.current = null;
    setPrevScreen(null);
    screenRef.current = target;
    setScreenRaw(target);
  }, []);

  const setSidebarCollapsed = useCallback((collapsed: boolean) => {
    setSidebarCollapsedRaw(collapsed);
    try {
      localStorage.setItem(STORAGE_SIDEBAR_COLLAPSED, collapsed ? '1' : '0');
    } catch {
      // ignore
    }
  }, []);

  const toggleSidebarCollapsed = useCallback(() => {
    setSidebarCollapsedRaw((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(STORAGE_SIDEBAR_COLLAPSED, next ? '1' : '0');
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const persistAuxTabs = useCallback((updater: (prev: Record<string, OpenAuxTabItem[]>) => Record<string, OpenAuxTabItem[]>) => {
    setOpenAuxTabsBySession((prev) => {
      const next = updater(prev);
      try {
        localStorage.setItem(STORAGE_OPEN_AUX_TABS, JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const openAuxPane = useCallback(
    (tab: AuxPaneTab, urlOrFile?: string | AuxPaneOpenTarget) => {
      setAuxTab(tab);

      let tabItem: OpenAuxTabItem | null = null;
      if (typeof urlOrFile === 'string' && urlOrFile.trim()) {
        if (tab === 'files') {
          const parsed = parseFilePathAndLineRange(urlOrFile);
          setPendingAuxFilePath(parsed.path);
          setPendingAuxFileSelection(parsed);
          const base = parsed.path.split('/').filter(Boolean).pop() || parsed.path;
          tabItem = {
            id: `files:${parsed.path}`,
            kind: 'files',
            label: base,
            filePath: parsed.path,
            startLine: parsed.startLine,
            endLine: parsed.endLine,
          };
        } else if (tab === 'artifacts') {
          setPendingArtifactName(urlOrFile);
          tabItem = {
            id: `artifacts:${urlOrFile}`,
            kind: 'artifacts',
            label: urlOrFile,
            artifactName: urlOrFile,
          };
        } else {
          setPreviewUrl(urlOrFile);
          tabItem = {
            id: `preview:${urlOrFile}`,
            kind: 'preview',
            label: urlOrFile.replace(/^https?:\/\//, '').slice(0, 28) || 'Preview',
            previewUrl: urlOrFile,
          };
        }
      } else if (urlOrFile && typeof urlOrFile === 'object') {
        if (urlOrFile.previewUrl) {
          setPreviewUrl(urlOrFile.previewUrl);
          tabItem = {
            id: `preview:${urlOrFile.previewUrl}`,
            kind: 'preview',
            label: urlOrFile.label || urlOrFile.previewUrl.replace(/^https?:\/\//, '').slice(0, 28) || 'Preview',
            previewUrl: urlOrFile.previewUrl,
          };
        }
        if (urlOrFile.filePath) {
          const parsed = parseFilePathAndLineRange(urlOrFile.filePath);
          const sel: AuxFileSelection = {
            path: parsed.path,
            startLine: urlOrFile.startLine ?? parsed.startLine,
            endLine: urlOrFile.endLine ?? parsed.endLine,
          };
          setPendingAuxFilePath(sel.path);
          setPendingAuxFileSelection(sel);
          const base = sel.path.split('/').filter(Boolean).pop() || sel.path;
          tabItem = {
            id: `files:${sel.path}`,
            kind: 'files',
            label: urlOrFile.label || base,
            filePath: sel.path,
            startLine: sel.startLine,
            endLine: sel.endLine,
          };
        }
        if (urlOrFile.artifactName) {
          setPendingArtifactName(urlOrFile.artifactName);
          tabItem = {
            id: `artifacts:${urlOrFile.artifactName}`,
            kind: 'artifacts',
            label: urlOrFile.label || urlOrFile.artifactName,
            artifactName: urlOrFile.artifactName,
          };
        }
        if (urlOrFile.mcpApp) {
          setPendingMcpApp(urlOrFile.mcpApp);
          tabItem = {
            id: `mcp-app:${urlOrFile.mcpApp.id}`,
            kind: 'mcp-app',
            label: urlOrFile.label || urlOrFile.mcpApp.title,
            mcpApp: urlOrFile.mcpApp,
          };
        }
        if (urlOrFile.a2uiCard) {
          const card = urlOrFile.a2uiCard;
          const sid = card.surfaceId || card.id;
          tabItem = {
            id: `a2ui:${sid}`,
            kind: 'a2ui-dock',
            label: urlOrFile.label || card.title || sid,
            a2uiCard: card,
          };
        }
      }

      if (tabItem) {
        const sid = activeSessionIdRef.current || '__global__';
        const itemToSave = tabItem;
        persistAuxTabs((prev) => {
          const list = prev[sid] || [];
          const idx = list.findIndex((t) => t.id === itemToSave.id);
          const nextList =
            idx >= 0
              ? list.map((t, i) => (i === idx ? itemToSave : t))
              : [...list.slice(-11), itemToSave];
          return { ...prev, [sid]: nextList };
        });
      }

      // WB-AUX-04: On >=1024px desktop screens, dock AuxPane cleanly and navigate to 'chat' if off-screen
      // instead of silently returning no-op or stacking a duplicate modal sheet over the workbench.
      if (isDesktopViewportNow(1024)) {
        if (!prefsRef.current.auxDocked) {
          updatePrefs({ auxDocked: true });
        }
        if (screenRef.current !== 'chat') {
          setScreen('chat');
        }
        setOverlayRaw((curr) => (curr === 'aux' || curr === 'artifacts' || curr === 'git' ? null : curr));
        return;
      }

      if (tab === 'artifacts') {
        setOverlayRaw('artifacts');
      } else if (tab === 'git') {
        setOverlayRaw('git');
      } else {
        setOverlayRaw('aux');
      }
    },
    [persistAuxTabs, setScreen, updatePrefs],
  );

  const setOverlay = useCallback(
    (next: OverlayKind) => {
      if ((next === 'git' || next === 'artifacts' || next === 'aux') && isDesktopViewportNow(1024)) {
        if (next === 'git') {
          openAuxPane('git');
          return;
        }
        if (next === 'artifacts') {
          openAuxPane('artifacts');
          return;
        }
        if (prefsRef.current.auxDocked) {
          if (screenRef.current !== 'chat') setScreen('chat');
          setOverlayRaw(null);
          return;
        }
      }
      setOverlayRaw(next);
    },
    [openAuxPane, setScreen],
  );

  const activateAuxTab = useCallback((tabItemId: string) => {
    const sid = activeSessionIdRef.current || '__global__';
    const list = openAuxTabsBySession[sid] || [];
    const found = list.find((t) => t.id === tabItemId);
    if (!found) return;
    const mappedTab: AuxPaneTab =
      found.kind === 'file'
        ? 'files'
        : found.kind === 'artifact'
          ? 'artifacts'
          : found.kind === 'a2ui-dock'
            ? 'preview'
            : found.kind;
    setAuxTab(mappedTab);
    const fPath = found.filePath || found.path;
    if (fPath) {
      setPendingAuxFilePath(fPath);
      setPendingAuxFileSelection({
        path: fPath,
        startLine: found.startLine,
        endLine: found.endLine,
      });
    }
    if (found.previewUrl) setPreviewUrl(found.previewUrl);
    if (found.artifactName) setPendingArtifactName(found.artifactName);
    if (found.sidecarUri) setPendingSidecarUri(found.sidecarUri);
    if (found.mcpApp) setPendingMcpApp(found.mcpApp);
  }, [openAuxTabsBySession]);

  const closeAuxTab = useCallback(
    (tabItemId: string) => {
      const sid = activeSessionIdRef.current || '__global__';
      persistAuxTabs((prev) => {
        const list = prev[sid] || [];
        return { ...prev, [sid]: list.filter((t) => t.id !== tabItemId) };
      });
    },
    [persistAuxTabs],
  );

  /**
   * Register an open aux tab in persistence ONLY (no pending file/artifact state, no overlay changes).
   * Used by workbench sheets after they have already fetched/rendered the file, preventing the
   * pendingAuxFilePath -> openAuxPane -> pendingAuxFilePath infinite reload loop.
   */
  const registerOpenAuxTab = useCallback(
    (kind: AuxPaneTab, target?: AuxPaneOpenTarget | string) => {
      let tabItem: OpenAuxTabItem | null = null;
      if (typeof target === 'string' && target.trim()) {
        const value = target.trim();
        if (kind === 'files') {
          const parsed = parseFilePathAndLineRange(value);
          tabItem = {
            id: `files:${parsed.path}`,
            kind: 'files',
            label: parsed.path.split('/').filter(Boolean).pop() || parsed.path,
            filePath: parsed.path,
            startLine: parsed.startLine,
            endLine: parsed.endLine,
          };
        } else if (kind === 'artifacts') {
          tabItem = {
            id: `artifacts:${value}`,
            kind: 'artifacts',
            label: value,
            artifactName: value,
          };
        } else if (kind === 'preview') {
          tabItem = {
            id: `preview:${value}`,
            kind: 'preview',
            label: value.replace(/^https?:\/\//, '').slice(0, 28) || 'Preview',
            previewUrl: value,
          };
        } else {
          tabItem = { id: `${kind}:${value}`, kind, label: value };
        }
      } else if (target && typeof target === 'object') {
        if (target.filePath) {
          const parsed = parseFilePathAndLineRange(target.filePath);
          const sel: AuxFileSelection = {
            path: parsed.path,
            startLine: target.startLine ?? parsed.startLine,
            endLine: target.endLine ?? parsed.endLine,
          };
          tabItem = {
            id: `files:${sel.path}`,
            kind: 'files',
            label: target.label || sel.path.split('/').filter(Boolean).pop() || sel.path,
            filePath: sel.path,
            startLine: sel.startLine,
            endLine: sel.endLine,
          };
        } else if (target.artifactName) {
          tabItem = {
            id: `artifacts:${target.artifactName}`,
            kind: 'artifacts',
            label: target.label || target.artifactName,
            artifactName: target.artifactName,
          };
        } else if (target.a2uiCard) {
          const card = target.a2uiCard;
          const sid = card.surfaceId || card.id;
          tabItem = {
            id: `a2ui:${sid}`,
            kind: 'a2ui-dock',
            label: target.label || card.title || sid,
            a2uiCard: card,
          };
        } else if (target.mcpApp) {
          tabItem = {
            id: `mcp-app:${target.mcpApp.id}`,
            kind: 'mcp-app',
            label: target.label || target.mcpApp.title,
            mcpApp: target.mcpApp,
          };
        } else if (target.previewUrl) {
          tabItem = {
            id: `preview:${target.previewUrl}`,
            kind: 'preview',
            label: target.label || target.previewUrl.replace(/^https?:\/\//, '').slice(0, 28) || 'Preview',
            previewUrl: target.previewUrl,
          };
        } else if (target.sidecarUri) {
          tabItem = {
            id: `sidecar:${target.sidecarUri}`,
            kind: 'preview',
            label: target.label || 'Sidecar',
            sidecarUri: target.sidecarUri,
          };
        }
      } else {
        tabItem = { id: `${kind}`, kind, label: kind };
      }
      if (!tabItem) return;
      const sid = activeSessionIdRef.current || '__global__';
      const itemToSave = tabItem;
      persistAuxTabs((prev) => {
        const list = prev[sid] || [];
        const idx = list.findIndex((t) => t.id === itemToSave.id);
        const nextList =
          idx >= 0
            ? list.map((t, i) => (i === idx ? itemToSave : t))
            : [...list.slice(-11), itemToSave];
        return { ...prev, [sid]: nextList };
      });
    },
    [persistAuxTabs],
  );

  const insertIntoComposer = useCallback((text: string) => {
    insertIdRef.current += 1;
    setComposerPendingInsert({ id: insertIdRef.current, text });
  }, []);

  const clearComposerInsert = useCallback(() => {
    setComposerPendingInsert(null);
  }, []);

  const addMcpContext = useCallback((ctx: McpResourceContext) => {
    setPendingMcpContexts((prev) => {
      const filtered = prev.filter((item) => !(item.serverName === ctx.serverName && item.uri === ctx.uri));
      return [...filtered, ctx];
    });
  }, []);

  const removeMcpContext = useCallback((uri: string) => {
    setPendingMcpContexts((prev) => prev.filter((item) => item.uri !== uri));
  }, []);

  const clearMcpContexts = useCallback(() => {
    setPendingMcpContexts([]);
  }, []);

  const addReviewComment = useCallback(
    (comment: Omit<ReviewComment, 'id' | 'createdAt'>) => {
      const next: ReviewComment = {
        ...comment,
        id: `rc-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        createdAt: new Date().toISOString(),
      };
      setReviewComments((prev) => [...prev, next]);
      showToast('已添加行内评审批注');
    },
    [showToast],
  );

  const removeReviewComment = useCallback((id: string) => {
    setReviewComments((prev) => prev.filter((c) => c.id !== id));
  }, []);

  const clearReviewComments = useCallback(() => {
    setReviewComments([]);
  }, []);

  const reconnectWsNow = useCallback(() => {
    wsRef.current?.reconnectNow();
  }, []);

  const applyWsEvent = useCallback(
    (ev: WsEvent) => {
      switch (ev.type) {
        case 'snapshot': {
          setHosts(ev.hosts || []);
          const map: Record<string, HostRuntimeState> = {};
          for (const hs of ev.hostStates || []) map[hs.hostId] = hs;
          setHostStates(map);
          setSessions(ev.sessions || []);
          const nextStatuses: Record<string, string> = {};
          for (const s of ev.sessions || []) nextStatuses[s.id] = s.status;
          sessionStatusRef.current = nextStatuses;
          setPendingApprovals(ev.pendingApprovals || []);
          if (ev.settings) setSettings(ev.settings);
          if (ev.models?.length) setModels(ev.models);
          if (ev.slashCommands?.length) setSlashCommands(ev.slashCommands);
          if (ev.vapidPublicKey) setVapidPublicKey(ev.vapidPublicKey);
          if (ev.groups) setGroups(ev.groups);
          if (ev.triggers) setTriggers(ev.triggers);
          if (ev.plugins) setPlugins(ev.plugins);
          if (ev.feeds) setFeeds(ev.feeds);
          if (ev.usage !== undefined) setUsage(ev.usage ?? null);
          if (ev.projects) setProjects(ev.projects);
          if (ev.agentPresets) setAgentPresets(ev.agentPresets);
          if (ev.permissionPresets) setPermissionPresets(ev.permissionPresets);
          break;
        }
        case 'catchup': {
          for (const inner of ev.events || []) {
            applyWsEvent(inner);
          }
          break;
        }
        case 'host_state': {
          setHostStates((prev) => ({ ...prev, [ev.hostState.hostId]: ev.hostState }));
          break;
        }
        case 'goal_updated': {
          setSessions((prev) =>
            prev.map((s) => (s.id === ev.sessionId ? { ...s, goal: ev.goal } : s)),
          );
          break;
        }
        case 'plan_mode_updated': {
          setSessions((prev) =>
            prev.map((s) => (s.id === ev.sessionId ? { ...s, planMode: ev.planMode } : s)),
          );
          break;
        }
        case 'todo_updated': {
          setSessions((prev) =>
            prev.map((s) =>
              s.id === ev.sessionId
                ? {
                    ...s,
                    todos: ev.todos,
                    plan: ev.todos.map((t, i) => ({ id: t.id ?? `t-${i}`, content: t.content, status: t.status })),
                  }
                : s,
            ),
          );
          break;
        }
        case 'subagents_updated': {
          setSubagentsBySession((prev) => ({ ...prev, [ev.sessionId]: ev.subagents }));
          setSessions((prev) =>
            prev.map((s) =>
              s.id === ev.sessionId
                ? {
                    ...s,
                    subagents: ev.subagents,
                    activeSubagentsCount: ev.subagents.runningCount,
                    hasSwarm: ev.subagents.active,
                  }
                : s,
            ),
          );
          break;
        }
        case 'a2ui_surface_updated': {
          setSessions((prev) =>
            prev.map((s) => {
              if (s.id !== ev.sessionId) return s;
              const msgs = s.messages.slice();
              const lastAstIdx = msgs.map((m) => m.role).lastIndexOf('assistant');
              if (lastAstIdx >= 0) {
                const target = msgs[lastAstIdx];
                const cards = (target.a2uiCards || []).slice();
                const cIdx = cards.findIndex((c) => c.id === ev.card.id || (ev.card.callId && c.callId === ev.card.callId));
                if (cIdx >= 0) cards[cIdx] = ev.card;
                else cards.push(ev.card);
                msgs[lastAstIdx] = { ...target, a2uiCards: cards };
                return { ...s, messages: msgs };
              }
              return s;
            }),
          );
          break;
        }
        case 'session_upsert': {
          const prevStatus = sessionStatusRef.current[ev.session.id];
          sessionStatusRef.current[ev.session.id] = ev.session.status;
          const soundOn = settingsRef.current.soundEnabled !== false;
          const vol = settingsRef.current.soundVolume ?? 0.45;

          // Chime on ask_question or turn error or turn completion (ECO-PUSH-01)
          const lastMsg = ev.session.messages[ev.session.messages.length - 1];
          const pendingQ =
            lastMsg?.askQuestion && lastMsg.askQuestion.state === 'pending' ? lastMsg.askQuestion : null;
          if (pendingQ && !seenQuestionIdsRef.current.has(pendingQ.id)) {
            seenQuestionIdsRef.current.add(pendingQ.id);
            if (soundOn) playAgentChime('approval', vol);
            showToast(`待回答：${pendingQ.prompt || pendingQ.question || '结构化问题'}`, 'warning');
          } else if (ev.session.errorNotice) {
            const errKey = `${ev.session.id}:${ev.session.errorNotice.createdAt || ''}:${ev.session.errorNotice.kind}`;
            if (!seenErrorKeysRef.current.has(errKey)) {
              seenErrorKeysRef.current.add(errKey);
              if (soundOn) playAgentChime('approval', vol);
            }
          } else if (prevStatus === 'running' && ev.session.status === 'idle' && soundOn) {
            playAgentChime('complete', vol);
          }

          setSessions((prev) => {
            const idx = prev.findIndex((s) => s.id === ev.session.id);
            if (idx === -1) return [ev.session, ...prev];
            const copy = prev.slice();
            // Preserve older paginated messages if client loaded more history than the upsert carries
            const prevSess = copy[idx];
            if (
              prevSess &&
              prevSess.messages.length > ev.session.messages.length &&
              (ev.session.totalMessages ?? 0) > ev.session.messages.length
            ) {
              const incomingIds = new Set(ev.session.messages.map((m) => m.id));
              const keptOlder = prevSess.messages.filter((m) => !incomingIds.has(m.id));
              copy[idx] = { ...ev.session, messages: [...keptOlder, ...ev.session.messages] };
            } else {
              copy[idx] = ev.session;
            }
            return copy;
          });
          break;
        }
        case 'session_remove': {
          delete sessionStatusRef.current[ev.sessionId];
          setSessions((prev) => prev.filter((s) => s.id !== ev.sessionId));
          setActiveSessionId((curr) => (curr === ev.sessionId ? null : curr));
          setSplitSessionId((curr) => (curr === ev.sessionId ? null : curr));
          break;
        }
        case 'session_delta': {
          sessionStatusRef.current[ev.sessionId] = 'running';
          setSessions((prev) =>
            prev.map((s) => {
              if (s.id !== ev.sessionId) return s;
              const msgs = s.messages ? s.messages.slice() : [];
              const mIdx = msgs.findIndex((m) => m.id === ev.messageId);
              if (mIdx >= 0) {
                const target = msgs[mIdx];
                msgs[mIdx] = {
                  ...target,
                  text: ev.textDelta ? target.text + ev.textDelta : target.text,
                  thinking: ev.thinkingDelta ? (target.thinking || '') + ev.thinkingDelta : target.thinking,
                  streaming: true,
                };
              } else {
                msgs.push({
                  id: ev.messageId,
                  role: 'assistant',
                  time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
                  createdAt: new Date().toISOString(),
                  text: ev.textDelta || '',
                  thinking: ev.thinkingDelta || '',
                  streaming: true,
                });
              }
              return { ...s, status: 'running', messages: msgs };
            }),
          );
          break;
        }
        case 'focus_updated': {
          setSessions((prev) =>
            prev.map((s) => (s.id === ev.sessionId ? { ...s, focus: ev.focus } : s)),
          );
          break;
        }
        case 'swarm_updated': {
          setSwarmBySession((prev) => ({ ...prev, [ev.sessionId]: ev.swarm }));
          setSessions((prev) =>
            prev.map((s) => (s.id === ev.sessionId ? { ...s, hasSwarm: true } : s)),
          );
          break;
        }
        case 'task_updated': {
          setTasksBySession((prev) => ({ ...prev, [ev.sessionId]: ev.tasks }));
          break;
        }
        case 'queue_updated': {
          setSessions((prev) =>
            prev.map((s) => (s.id === ev.sessionId ? { ...s, queuedMessages: ev.queuedMessages } : s)),
          );
          break;
        }
        case 'side_question_upsert': {
          setSessions((prev) =>
            prev.map((s) => {
              if (s.id !== ev.sessionId) return s;
              const existing = s.sideQuestions || [];
              const idx = existing.findIndex((t) => t.id === ev.thread.id);
              const next = idx >= 0 ? existing.map((t, i) => (i === idx ? ev.thread : t)) : [...existing, ev.thread];
              return { ...s, sideQuestions: next };
            }),
          );
          break;
        }
        case 'feed_updated': {
          setFeeds(ev.items || []);
          break;
        }
        case 'trigger_updated': {
          setTriggers((prev) => {
            const idx = prev.findIndex((t) => t.id === ev.trigger.id);
            if (idx === -1) return [ev.trigger, ...prev];
            const copy = prev.slice();
            copy[idx] = ev.trigger;
            return copy;
          });
          break;
        }
        case 'terminal_created': {
          setTerminalTabs((prev) => [...prev.filter((t) => t.id !== ev.tab.id), ev.tab]);
          break;
        }
        case 'terminal_closed': {
          setTerminalTabs((prev) => prev.filter((t) => t.id !== ev.tabId));
          break;
        }
        case 'plugin_install_progress': {
          if (ev.error) {
            showToast(`插件安装失败：${ev.error}`, 'error');
          } else if (ev.done) {
            showToast(`插件安装完成${ev.message ? `：${ev.message}` : ''}`);
          } else if (ev.message) {
            showToast(ev.message);
          }
          break;
        }
        case 'approval_required': {
          setPendingApprovals((prev) => {
            const exists = prev.some((a) => a.id === ev.approval.id);
            return exists ? prev.map((a) => (a.id === ev.approval.id ? ev.approval : a)) : [ev.approval, ...prev];
          });
          if (settingsRef.current.soundEnabled !== false) {
            playAgentChime('approval', settingsRef.current.soundVolume ?? 0.45);
          }
          showToast(`待确认：${ev.approval.title || ev.approval.command}`, 'warning');
          break;
        }
        case 'approval_resolved': {
          setPendingApprovals((prev) => prev.filter((a) => a.id !== ev.approvalId));
          clearApprovalDraft(ev.approvalId);
          break;
        }
        case 'settings_updated': {
          setSettings(ev.settings);
          break;
        }
        case 'toast': {
          showToast(ev.message, ev.level);
          break;
        }
        default:
          break;
      }
    },
    [showToast, clearApprovalDraft],
  );

  const syncDraftControlsFromSession = useCallback((sess?: UnifiedSession | null) => {
    if (!sess) return;
    if (sess.model && sess.model !== 'default') {
      setDraftModel(sess.model);
    }
    if (sess.thoughtLevel) {
      setDraftThoughtLevel(sess.thoughtLevel);
    }
    if (sess.mode) {
      setDraftMode(sess.mode);
    }
  }, []);

  const refreshBootstrap = useCallback(
    async (overrideConn?: ConnectionConfig): Promise<boolean> => {
      const initialConn = overrideConn || api.getConfig();
      if (isNativePlatform() && !initialConn.serverUrl.trim()) {
        setLoading(false);
        setAuthRequired(true);
        setLastError('请扫码或输入 ENDLINK 服务端地址与令牌以完成配对');
        return false;
      }

      const runBootstrap = async (activeConn: ConnectionConfig, allowTailscaleRetry: boolean): Promise<boolean> => {
        setLoading(true);
        setLastError(null);
        try {
          const data = await api.bootstrap();
          setHosts(data.hosts || []);
          const stateMap: Record<string, HostRuntimeState> = {};
          for (const hs of data.hostStates || []) stateMap[hs.hostId] = hs;
          setHostStates(stateMap);
          setSessions(data.sessions || []);
          const statuses: Record<string, string> = {};
          for (const s of data.sessions || []) statuses[s.id] = s.status;
          sessionStatusRef.current = statuses;
          setPendingApprovals(data.pendingApprovals || []);
          if (data.groups) setGroups(data.groups);
          if (data.triggers) setTriggers(data.triggers);
          if (data.feeds) setFeeds(data.feeds);
          if (data.projects) setProjects(data.projects);
          if (data.agentPresets) setAgentPresets(data.agentPresets);
          if (data.permissionPresets) setPermissionPresets(data.permissionPresets);
          if (data.settings) {
            setSettings(data.settings);
            if (data.settings.defaultModel) {
              setDraftModel((curr) => curr || data.settings.defaultModel || '');
            }
            if (data.settings.defaultMode) setDraftMode(data.settings.defaultMode);
            if (data.settings.defaultThoughtLevel) setDraftThoughtLevel(data.settings.defaultThoughtLevel);
          }
          const modelList = data.models || [];
          setModels(modelList);
          const localHostId = data.hosts?.find((h) => h.kind === 'local')?.id || data.hosts?.[0]?.id;
          if (localHostId) {
            setModelsByHost((prev) => ({ ...prev, [localHostId]: modelList }));
            setUsageByHost((prev) => ({ ...prev, [localHostId]: data.usage || null }));
          }
          setPlugins(data.plugins || []);
          setSlashCommands(data.slashCommands || []);
          setUsage(data.usage || null);
          setVapidPublicKey(data.vapidPublicKey || '');
          setPairInfo(data.pairInfo || null);
          if (typeof data.seq === 'number') {
            wsRef.current?.setLastSeq(data.seq, true);
          }
          setAuthRequired(false);

          let chosenSession: UnifiedSession | null = null;
          setActiveSessionId((curr) => {
            if (curr) {
              const matched = data.sessions.find((s) => s.id === curr || s.rawId === curr);
              if (matched) {
                chosenSession = matched;
                if (matched.id !== curr) localStorage.setItem(STORAGE_ACTIVE_SESSION, matched.id);
                return matched.id;
              }
            }
            const first = data.sessions[0] || null;
            chosenSession = first;
            if (first) localStorage.setItem(STORAGE_ACTIVE_SESSION, first.id);
            return first?.id || null;
          });

          if (chosenSession) {
            const sess = chosenSession as UnifiedSession;
            syncDraftControlsFromSession(sess);
            if (sess.messages.length === 0) {
              void api
                .getSession(sess.id)
                .then((fresh) => {
                  setSessions((prev) => prev.map((s) => (s.id === fresh.id ? fresh : s)));
                  syncDraftControlsFromSession(fresh);
                })
                .catch(() => undefined);
            }
          }
          return true;
        } catch (err) {
          if (err instanceof ApiError && err.status === 401) {
            if (!isNativePlatform() && allowTailscaleRetry) {
              const ts = await api.tryTailscaleAuth();
              if (ts?.ok && ts.token && ts.token !== activeConn.token) {
                const nextConn: ConnectionConfig = {
                  serverUrl: activeConn.serverUrl || '',
                  token: ts.token,
                };
                localStorage.setItem(STORAGE_CONN, JSON.stringify(nextConn));
                api.configure(nextConn);
                setConn(nextConn);
                // Retry bootstrap immediately with the fresh Tailscale token so callers
                // (e.g. saveConnection) don't treat the adoption as a failed connection.
                return runBootstrap(nextConn, false);
              }
            }
            setAuthRequired(true);
            setLastError('需要身份令牌（Token）配对连接');
          } else if (
            isNativePlatform() &&
            (!activeConn.token.trim() || (err instanceof ApiError && err.status === 404))
          ) {
            setAuthRequired(true);
            setLastError(err instanceof Error ? err.message : '请检查服务端地址与 Token');
          } else {
            setLastError(err instanceof Error ? err.message : '无法连接 ENDLINK 服务端');
          }
          return false;
        } finally {
          setLoading(false);
        }
      };
      return runBootstrap(initialConn, true);
    },
    [syncDraftControlsFromSession],
  );

  useEffect(() => {
    api.configure(conn);
    let cancelled = false;
    // Initialize the DSH meme catalog for `[表情: ...]` rendering on app boot.
    void api
      .getMemeCatalog()
      .then((items) => {
        if (Array.isArray(items)) setMemeCatalog(items);
      })
      .catch(() => undefined);

    const client = new DshWsClient({
      onEvent: (ev) => applyWsEvent(ev),
      onStatusChange: (status) => {
        setWsStatus(status);
        if (status === 'unauthorized') setAuthRequired(true);
      },
      ticketProvider: () => api.ensureShortLivedTicket('ws'),
      onAuthProbeNeeded: async () => {
        try {
          await api.bootstrap();
          return false;
        } catch (err) {
          return err instanceof ApiError && err.status === 401;
        }
      },
    });
    wsRef.current = client;

    void refreshBootstrap(conn).then((ok) => {
      if (cancelled) return;
      if (ok) {
        const effectiveConn = api.getConfig();
        client.start(effectiveConn.token && effectiveConn.token !== conn.token ? effectiveConn : conn);
        void api.ensureShortLivedTicket('media');
      }
    });

    return () => {
      cancelled = true;
      client.stop();
      wsRef.current = null;
    };
  }, [conn, applyWsEvent, refreshBootstrap]);

  const selectSession = useCallback(
    async (idOrRawId: string, closeDrawer = true) => {
      const matched = sessionsRef.current.find((s) => s.id === idOrRawId || s.rawId === idOrRawId);
      const targetId = matched?.id || idOrRawId;
      setActiveSessionId(targetId);
      localStorage.setItem(STORAGE_ACTIVE_SESSION, targetId);
      if (matched) syncDraftControlsFromSession(matched);
      setScreen('chat');
      if (closeDrawer) setDrawerOpen(false);
      wsRef.current?.sendFollowSession(targetId);
      try {
        const fresh = await api.getSession(targetId);
        if (fresh.id !== targetId) {
          setActiveSessionId(fresh.id);
          localStorage.setItem(STORAGE_ACTIVE_SESSION, fresh.id);
        }
        syncDraftControlsFromSession(fresh);
        setSessions((prev) => {
          const idx = prev.findIndex((s) => s.id === fresh.id);
          if (idx === -1) return [fresh, ...prev];
          const copy = prev.slice();
          copy[idx] = fresh;
          return copy;
        });
        if (fresh.hasSwarm) {
          void api
            .getSessionSwarm(fresh.id)
            .then((sw) => {
              if (sw) setSwarmBySession((prev) => ({ ...prev, [fresh.id]: sw }));
            })
            .catch(() => undefined);
        }
        if (fresh.unread) {
          api
            .markSessionRead(fresh.id)
            .then((readSess) => {
              setSessions((prev) => prev.map((s) => (s.id === readSess.id ? readSess : s)));
            })
            .catch(() => undefined);
        }
      } catch {
        // Keep cached session if offline
      }
    },
    [syncDraftControlsFromSession],
  );

  useEffect(() => {
    const handleInboundUrl = (rawUrl: string) => {
      const nav = extractUrlPairing(rawUrl);
      if (nav && (nav.token || nav.url)) {
        const next: ConnectionConfig = {
          serverUrl: nav.url ?? conn.serverUrl,
          token: nav.token ?? conn.token,
        };
        if (next.serverUrl && next.serverUrl === window.location.origin) {
          next.serverUrl = '';
        }
        localStorage.setItem(STORAGE_CONN, JSON.stringify(next));
        setConn(next);
        setOverlay(null);
        showToast('已通过配对链接自动连接服务端');
      }
      if (nav?.approvalId) setFocusedApprovalId(nav.approvalId);
      if (nav?.questionId) setFocusedQuestionId(nav.questionId);
      if (nav?.sessionId) {
        void selectSession(nav.sessionId, true);
      }
    };

    const detachNative = attachNativeAppListeners({
      onUrlOpen: handleInboundUrl,
      onKeyboardHeightChange: (height) => {
        window.dispatchEvent(new CustomEvent('agy:native-keyboard', { detail: { height } }));
      },
    });
    const onHashChange = () => {
      handleInboundUrl(window.location.href);
    };
    window.addEventListener('hashchange', onHashChange);
    return () => {
      detachNative();
      window.removeEventListener('hashchange', onHashChange);
    };
  }, [conn.serverUrl, conn.token, showToast, selectSession]);

  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;
    const handler = (event: MessageEvent) => {
      const data = event.data as {
        type?: string;
        sessionId?: string;
        approvalId?: string;
        questionId?: string;
      } | null;
      if (data?.type === 'focus_session' && (data.sessionId || data.approvalId || data.questionId)) {
        if (data.approvalId) setFocusedApprovalId(data.approvalId);
        if (data.questionId) setFocusedQuestionId(data.questionId);
        if (data.sessionId) void selectSession(data.sessionId, true);
      }
    };
    navigator.serviceWorker.addEventListener('message', handler);
    navigator.serviceWorker.ready
      .then((reg) => reg.pushManager?.getSubscription())
      .then((sub) => setPushSubscribed(!!sub))
      .catch(() => undefined);

    return () => navigator.serviceWorker.removeEventListener('message', handler);
  }, [selectSession]);

  const saveConnection = useCallback(
    async (next: ConnectionConfig, reconnect = true): Promise<boolean> => {
      const cleaned: ConnectionConfig = {
        serverUrl:
          !isNativePlatform() && next.serverUrl.trim().replace(/\/+$/, '') === window.location.origin
            ? ''
            : next.serverUrl.trim().replace(/\/+$/, ''),
        token: next.token.trim(),
      };
      api.configure(cleaned);
      const ok = await refreshBootstrap(cleaned);
      const effective = api.getConfig();
      const adoptedFreshTailscaleToken = Boolean(effective.token && effective.token !== cleaned.token);
      const connectionToPersist: ConnectionConfig =
        ok && adoptedFreshTailscaleToken ? effective : cleaned;
      if (ok) {
        localStorage.setItem(STORAGE_CONN, JSON.stringify(connectionToPersist));
        if (reconnect) {
          setConn(connectionToPersist);
        }
        void hapticNotify('success');
      } else {
        // Never restore the stale connection over a fresh Tailscale token adopted during bootstrap.
        if (!adoptedFreshTailscaleToken && conn.token && (conn.serverUrl || !isNativePlatform())) {
          api.configure(conn);
        }
        void hapticNotify('error');
      }
      return ok;
    },
    [conn, refreshBootstrap],
  );

  const markSessionRead = useCallback(async (id: string) => {
    try {
      const updated = await api.markSessionRead(id);
      setSessions((prev) => prev.map((s) => (s.id === id ? updated : s)));
    } catch {
      // ignore
    }
  }, []);

  const refreshFeeds = useCallback(async () => {
    try {
      const items = await api.getFeeds();
      setFeeds(items);
    } catch {
      // ignore
    }
  }, []);

  const markAllRead = useCallback(
    async (hostId?: string) => {
      setSessions((prev) => markAllSessionsRead(prev, hostId));
      try {
        const res = await api.markAllRead(hostId && hostId !== 'all' ? hostId : undefined);
        if (Array.isArray(res.sessions) && res.sessions.length > 0) {
          setSessions(res.sessions);
        }
        showToast('已全部标为已读');
      } catch (err) {
        showToast(err instanceof Error ? err.message : '全部标为已读失败', 'error');
      }
    },
    [showToast],
  );

  const createGroup = useCallback(
    async (name: string) => {
      const clean = name.trim();
      if (!clean) return;
      try {
        const list = await api.createGroup(clean);
        setGroups(list);
        showToast(`已创建分组 #${clean}`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : '创建分组失败', 'error');
      }
    },
    [showToast],
  );

  const deleteGroup = useCallback(
    async (name: string) => {
      try {
        const list = await api.deleteGroup(name);
        setGroups(list);
        setSessions((prev) => prev.map((s) => (s.groupId === name ? { ...s, groupId: undefined } : s)));
        showToast(`已删除分组 #${name}`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : '删除分组失败', 'error');
      }
    },
    [showToast],
  );

  const refreshProjects = useCallback(async (hostId?: string) => {
    try {
      const list = await api.listProjects(hostId);
      setProjects(list);
    } catch {
      // ignore
    }
  }, []);

  const saveProject = useCallback(
    async (
      project: Partial<ProjectItem> & { name: string; folders: string[]; hostId?: string },
    ): Promise<ProjectItem | null> => {
      try {
        const res = await api.saveProject(project);
        setProjects(res.projects);
        showToast(`已保存项目：${res.project.name}`);
        return res.project;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '保存项目失败', 'error');
        return null;
      }
    },
    [showToast],
  );

  const deleteProject = useCallback(
    async (id: string) => {
      try {
        const list = await api.deleteProject(id);
        setProjects(list);
        showToast('已删除项目');
      } catch (err) {
        showToast(err instanceof Error ? err.message : '删除项目失败', 'error');
      }
    },
    [showToast],
  );

  const pairDshHost = useCallback(
    async (req: DshPairRequest): Promise<DshPairResult | null> => {
      try {
        const res = await api.pairHost(req);
        if (res.hosts) setHosts(res.hosts);
        if (res.hostStates) {
          const map: Record<string, HostRuntimeState> = {};
          for (const hs of res.hostStates) map[hs.hostId] = hs;
          setHostStates(map);
        }
        if (res.ok) {
          void refreshBootstrap();
        }
        showToast(res.ok ? `已连接 DSH 宿主 ${res.host.name}` : `已保存宿主 ${res.host.name}，等待连接`, res.ok ? 'info' : 'warning');
        return res;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '配对 DSH 宿主失败', 'error');
        return null;
      }
    },
    [showToast, refreshBootstrap],
  );

  const mutateGoal = useCallback(
    async (
      sessionId: string,
      verb: 'create' | 'edit' | 'pause' | 'resume' | 'complete' | 'clear',
      body: { objective?: string; maxGoalRounds?: number; goalId?: string; revision?: number } = {},
    ): Promise<boolean> => {
      try {
        const res = await api.mutateGoal(sessionId, verb, body);
        if (res.session) {
          setSessions((prev) => prev.map((s) => (s.id === sessionId ? res.session! : s)));
        }
        const goalVerbLabels: Record<typeof verb, string> = {
          create: '已创建',
          edit: '已更新',
          pause: '已暂停',
          resume: '已恢复',
          complete: '已完成',
          clear: '已清空',
        };
        showToast(`Goal ${goalVerbLabels[verb] ?? '已更新'}`);
        return true;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '更新 Goal 失败', 'error');
        return false;
      }
    },
    [showToast],
  );

  const steerQueuedPrompt = useCallback(
    async (sessionId: string, qid: string) => {
      try {
        const next = await api.steerQueuedPrompt(sessionId, qid);
        setSessions((prev) => prev.map((s) => (s.id === sessionId ? { ...s, queuedMessages: next } : s)));
        showToast('已优先插队引导执行');
      } catch (err) {
        showToast(err instanceof Error ? err.message : '插队引导失败', 'error');
      }
    },
    [showToast],
  );

  const submitA2uiAnswer = useCallback(
    async (
      sessionId: string,
      body: {
        callId?: string;
        surfaceId?: string;
        action?: string;
        context?: Record<string, unknown>;
        sourceComponentId?: string;
        dataModels?: Record<string, unknown>;
        skipped?: boolean;
        userMessage?: string;
        token?: string;
        promptText?: string;
      },
    ): Promise<boolean> => {
      try {
        const res = await api.submitA2uiAnswer(sessionId, body);
        if (res && typeof res === 'object' && res.ok === false) {
          showToast('提交交互卡片失败', 'error');
          return false;
        }
        showToast(body.skipped ? '已跳过交互卡片' : '已提交交互卡片');
        return true;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '提交 A2UI 失败', 'error');
        return false;
      }
    },
    [showToast],
  );

  const refreshSubagents = useCallback(async (sessionId: string): Promise<SubagentTreeState | null> => {
    try {
      const tree = await api.getSubagents(sessionId);
      setSubagentsBySession((prev) => ({ ...prev, [sessionId]: tree }));
      return tree;
    } catch {
      return null;
    }
  }, []);

  const promptSubagent = useCallback(
    async (sessionId: string, childSessionId: string, message: string) => {
      try {
        await api.promptSubagent(sessionId, childSessionId, message);
        showToast('已向子代理发送指令');
        void refreshSubagents(sessionId);
      } catch (err) {
        showToast(err instanceof Error ? err.message : '子代理发送失败', 'error');
      }
    },
    [refreshSubagents, showToast],
  );

  const interruptSubagent = useCallback(
    async (sessionId: string, childSessionId: string) => {
      try {
        await api.interruptSubagent(sessionId, childSessionId);
        showToast('已请求中断子代理');
        void refreshSubagents(sessionId);
      } catch (err) {
        showToast(err instanceof Error ? err.message : '中断子代理失败', 'error');
      }
    },
    [refreshSubagents, showToast],
  );

  const selectSubagentModel = useCallback(
    async (
      sessionId: string,
      childSessionId: string,
      provider: string,
      model: string,
      reasoningEffort?: string,
    ) => {
      try {
        await api.selectSubagentModel(sessionId, childSessionId, provider, model, reasoningEffort);
        showToast('已切换子代理模型');
        void refreshSubagents(sessionId);
      } catch (err) {
        showToast(err instanceof Error ? err.message : '切换子代理模型失败', 'error');
      }
    },
    [refreshSubagents, showToast],
  );

  const refreshMcpServers = useCallback(async (hostId?: string) => {
    try {
      const list = await api.getMcpServers(hostId, true);
      setMcpServers(list);
    } catch {
      // ignore
    }
  }, []);

  const refreshAutomations = useCallback(async () => {
    try {
      const list = await api.listAutomations();
      setTriggers(list);
    } catch {
      // ignore
    }
  }, []);

  const refreshTerminals = useCallback(async () => {
    try {
      const tabs = await api.listTerminals();
      setTerminalTabs(tabs);
    } catch {
      // ignore
    }
  }, []);

  const refreshSwarm = useCallback(async (sessionId: string): Promise<SwarmState | null> => {
    try {
      const swarm = await api.getSessionSwarm(sessionId);
      setSwarmBySession((prev) => ({ ...prev, [sessionId]: swarm }));
      return swarm;
    } catch {
      return null;
    }
  }, []);

  const refreshSessionTasks = useCallback(async (sessionId: string): Promise<BgTaskItem[]> => {
    try {
      const tasks = await api.getSessionTasks(sessionId);
      setTasksBySession((prev) => ({ ...prev, [sessionId]: tasks }));
      return tasks;
    } catch {
      return [];
    }
  }, []);

  const sendSessionTaskInput = useCallback(
    async (sessionId: string, taskId: string, input: string) => {
      try {
        await api.sendSessionTaskInput(sessionId, taskId, input);
        await refreshSessionTasks(sessionId);
        showToast('已向后台任务发送输入');
      } catch (err) {
        showToast(err instanceof Error ? err.message : '发送后台任务输入失败', 'error');
      }
    },
    [refreshSessionTasks, showToast],
  );

  const killSessionTask = useCallback(
    async (sessionId: string, taskId: string) => {
      try {
        await api.killSessionTask(sessionId, taskId);
        await refreshSessionTasks(sessionId);
        showToast('已终止后台任务');
      } catch (err) {
        showToast(err instanceof Error ? err.message : '终止后台任务失败', 'error');
      }
    },
    [refreshSessionTasks, showToast],
  );

  const refreshSessions = useCallback(async () => {
    try {
      const list = await api.refreshSessions();
      setSessions(list);
      showToast('已同步所有主机工作区会话');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '同步失败', 'error');
    }
  }, [showToast]);

  const refreshUsage = useCallback(
    async (hostId?: string) => {
      try {
        const targetHostId =
          hostId || (hostFilter !== 'all' ? hostFilter : undefined) || hosts[0]?.id;
        const u = await api.getUsage(true, targetHostId);
        setUsage(u);
        if (targetHostId) {
          setUsageByHost((prev) => ({ ...prev, [targetHostId]: u }));
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : '读取额度失败', 'error');
      }
    },
    [hostFilter, hosts, showToast],
  );

  const refreshModels = useCallback(
    async (hostId?: string) => {
      try {
        const targetHostId =
          hostId || (hostFilter !== 'all' ? hostFilter : undefined) || hosts[0]?.id;
        const list = await api.getModels(true, targetHostId);
        setModels(list);
        if (targetHostId) {
          setModelsByHost((prev) => ({ ...prev, [targetHostId]: list }));
        }
        showToast(`已刷新 ${list.length} 个模型`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : '刷新模型失败', 'error');
      }
    },
    [hostFilter, hosts, showToast],
  );

  const refreshPairInfo = useCallback(async () => {
    try {
      const info = await api.getPairInfo();
      setPairInfo(info);
    } catch {
      // ignore
    }
  }, []);

  const createSession = useCallback(
    async (req: CreateSessionRequest): Promise<UnifiedSession | null> => {
      try {
        const created = await api.createSession(req);
        setSessions((prev) => [created, ...prev.filter((s) => s.id !== created.id)]);
        setActiveSessionId(created.id);
        localStorage.setItem(STORAGE_ACTIVE_SESSION, created.id);
        syncDraftControlsFromSession(created);
        setScreen('chat');
        setDrawerOpen(false);
        setOverlay(null);
        showToast(`已创建会话：${created.title}`);
        return created;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '新建会话失败', 'error');
        return null;
      }
    },
    [showToast, syncDraftControlsFromSession],
  );

  const quickStartPrompt = useCallback(
    async (
      text: string,
      images?: ImageAttachment[],
      attachments?: FileAttachment[],
    ): Promise<UnifiedSession | null> => {
      const preferredHost =
        (hostFilter !== 'all' ? hosts.find((h) => h.id === hostFilter) : null) ||
        (settings.defaultHostId ? hosts.find((h) => h.id === settings.defaultHostId) : null) ||
        hosts.find((h) => hostStates[h.id]?.reachability === 'online') ||
        hosts[0];
      if (!preferredHost) {
        showToast('暂无可用主机，请先配置或配对服务端', 'error');
        return null;
      }
      const workspace = preferredHost.defaultWorkspaces[0] || '~';
      const mcpContexts = pendingMcpContexts.length > 0 ? [...pendingMcpContexts] : undefined;
      const created = await createSession({
        hostId: preferredHost.id,
        workspace,
        model: draftModel || settings.defaultModel || undefined,
        thoughtLevel: draftThoughtLevel || settings.defaultThoughtLevel || undefined,
        mode: draftMode || settings.defaultMode || undefined,
        prompt: text.trim() || undefined,
        images: images && images.length > 0 ? images : undefined,
        attachments: attachments && attachments.length > 0 ? attachments : undefined,
        mcpContexts,
      });
      if (created && mcpContexts) {
        setPendingMcpContexts([]);
      }
      return created;
    },
    [
      hostFilter,
      hosts,
      hostStates,
      settings,
      draftModel,
      draftThoughtLevel,
      draftMode,
      pendingMcpContexts,
      createSession,
      showToast,
    ],
  );

  const loadOlderMessages = useCallback(
    async (id: string): Promise<boolean> => {
      const target = sessions.find((s) => s.id === id);
      if (!target) return false;
      try {
        const mergeOlderPage = (page: {
          messages: ChatMessage[];
          total: number;
        }) => {
          setSessions((prev) =>
            prev.map((s) => {
              if (s.id !== id) return s;
              const existingIds = new Set(s.messages.map((m) => m.id));
              const older = page.messages.filter((m) => !existingIds.has(m.id));
              if (older.length === 0) return s;
              const merged = [...older, ...s.messages];
              const preservedTotal = Math.max(
                target.totalMessages ?? 0,
                target.messages.length,
                typeof page.total === 'number' ? page.total : 0,
                s.totalMessages ?? 0,
                merged.length,
              );
              return {
                ...s,
                messages: merged,
                totalMessages: preservedTotal,
              };
            }),
          );
        };

        const earliestSeq = target.messages.find((m) => typeof m.seq === 'number')?.seq;
        const cursorSeq = olderCursorRef.current[id] ?? earliestSeq;
        if (typeof cursorSeq === 'number' && cursorSeq > 1) {
          const page = await api.getSessionMessagesPage(id, 0, 50, {
            beforeSeq: cursorSeq,
            maxMessages: 50,
          });
          if (page.messages.length === 0) {
            delete olderCursorRef.current[id];
            return false;
          }
          if (typeof page.nextBeforeSeq === 'number' && page.nextBeforeSeq > 0) {
            olderCursorRef.current[id] = page.nextBeforeSeq;
          } else if (!page.hasMore) {
            delete olderCursorRef.current[id];
          } else {
            const firstSeq = page.messages.find((m) => typeof m.seq === 'number')?.seq;
            if (typeof firstSeq === 'number' && firstSeq < cursorSeq) {
              olderCursorRef.current[id] = firstSeq;
            } else {
              delete olderCursorRef.current[id];
            }
          }
          mergeOlderPage(page);
          return page.hasMore || (typeof page.nextBeforeSeq === 'number' && page.nextBeforeSeq > 0);
        }

        const earliestStep = target.messages.find((m) => typeof m.startStepIndex === 'number')?.startStepIndex;
        if (typeof earliestStep === 'number' && earliestStep > 0) {
          const page = await api.getSessionMessagesPage(id, 0, 50, { beforeStepIndex: earliestStep });
          if (page.messages.length > 0) mergeOlderPage(page);
          return page.hasMore;
        }

        const total = target.totalMessages ?? target.messages.length;
        const loaded = target.messages.length;
        const remaining = Math.max(0, total - loaded);
        if (remaining === 0) return false;
        const start = Math.max(0, remaining - 50);
        const count = remaining - start;
        const page = await api.getSessionMessagesPage(id, start, count);
        if (page.messages.length > 0) mergeOlderPage(page);
        return start > 0;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '加载更早消息失败', 'error');
        return false;
      }
    },
    [sessions, showToast],
  );

  const shareOrDownload = useCallback(
    async (filename: string, content: string, mimeType = 'text/plain; charset=utf-8') => {
      if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
        try {
          const file = new File([content], filename, { type: mimeType.split(';')[0].trim() || 'text/plain' });
          if (typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] })) {
            await navigator.share({ title: filename, files: [file] });
            return;
          }
        } catch (err) {
          if (err instanceof DOMException && err.name === 'AbortError') return;
        }
      }
      triggerTextDownload(filename, content, mimeType);
    },
    [],
  );

  const exportSession = useCallback(
    async (id: string, format: 'md' | 'json') => {
      try {
        const res = await api.exportSession(id, format);
        await shareOrDownload(res.filename, res.content, res.mimeType);
        showToast(`已导出 ${res.filename}`);
      } catch {
        const target = sessions.find((s) => s.id === id);
        if (!target) return;
        const content =
          format === 'json'
            ? JSON.stringify(target, null, 2)
            : `# ${target.title}\n\n${target.messages
                .map((m) => `### ${m.role === 'user' ? 'User' : 'Assistant'} (${m.time})\n\n${m.text}`)
                .join('\n\n---\n\n')}`;
        await shareOrDownload(`${target.rawId || 'session'}.${format}`, content);
        showToast(`已导出本地副本 (${format.toUpperCase()})`);
      }
    },
    [sessions, shareOrDownload, showToast],
  );

  const updateSession = useCallback(
    async (id: string, patch: UpdateSessionRequest) => {
      try {
        const updated = await api.updateSession(id, patch);
        setSessions((prev) => prev.map((s) => (s.id === id || s.id === updated.id ? updated : s)));
        if (patch.model) {
          if (activeSessionIdRef.current === updated.id) setDraftModel(patch.model);
          showToast(`已切换模型：${patch.model}`);
        } else if (patch.thoughtLevel) {
          if (activeSessionIdRef.current === updated.id) setDraftThoughtLevel(patch.thoughtLevel);
          showToast(`已切换思考强度：${patch.thoughtLevel}`);
        } else if (patch.mode) {
          if (activeSessionIdRef.current === updated.id) setDraftMode(patch.mode);
          showToast(`已切换模式：${patch.mode}`);
        } else if (patch.pinned !== undefined) showToast(patch.pinned ? '已置顶会话' : '已取消置顶');
        else if (patch.starred !== undefined) showToast(patch.starred ? '已星标会话' : '已取消星标');
        else if (patch.archived !== undefined) showToast(patch.archived ? '已归档会话' : '已取消归档');
        else if (patch.title) showToast('已重命名会话');
        else if (patch.groupId !== undefined) {
          showToast(patch.groupId ? `已加入分组 #${patch.groupId}` : '已移出分组');
        } else if (patch.tags !== undefined) showToast('已更新标签');
        else if (patch.configOption) showToast(`已更新配置：${patch.configOption.value}`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : '更新会话失败', 'error');
      }
    },
    [showToast],
  );

  const deleteSession = useCallback(
    async (id: string, opts?: { archiveOnly?: boolean }) => {
      try {
        await api.deleteSession(id, opts);
        if (opts?.archiveOnly) {
          setSessions((prev) => prev.map((s) => (s.id === id ? { ...s, archived: true } : s)));
          showToast('已归档会话');
        } else {
          setSessions((prev) => prev.filter((s) => s.id !== id));
          setActiveSessionId((curr) => (curr === id ? null : curr));
          setSplitSessionId((curr) => (curr === id ? null : curr));
          showToast('已永久删除会话');
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : '删除会话失败', 'error');
      }
    },
    [showToast],
  );

  const forkSession = useCallback(
    async (id: string, opts: ForkSessionRequest = {}): Promise<UnifiedSession | null> => {
      try {
        showToast('正在 Fork 会话上下文...');
        const forked = await api.forkSession(id, opts);
        setSessions((prev) => [forked, ...prev.filter((s) => s.id !== forked.id)]);
        setActiveSessionId(forked.id);
        localStorage.setItem(STORAGE_ACTIVE_SESSION, forked.id);
        syncDraftControlsFromSession(forked);
        setScreen('chat');
        setDrawerOpen(false);
        showToast(`已 Fork：${forked.title}`);
        return forked;
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Fork 失败', 'error');
        return null;
      }
    },
    [showToast, syncDraftControlsFromSession],
  );

  const sendPrompt = useCallback(
    async (
      sessionId: string,
      text: string,
      images?: ImageAttachment[],
      attachments?: FileAttachment[],
      opts?: { exitPlanMode?: boolean; confirmBranchFallback?: boolean },
    ) => {
      void hapticTap('light');
      const target = sessions.find((s) => s.id === sessionId);
      const isRunning = target?.status === 'running';
      const strategy = settings.queuedMessageDeliveryStrategy || 'queue';
      const mcpContexts = pendingMcpContexts.length > 0 ? [...pendingMcpContexts] : undefined;

      if (!shouldDispatchImmediately(Boolean(isRunning), strategy)) {
        try {
          const queuedMessages = await api.enqueuePrompt(sessionId, {
            text: text.trim(),
            images: images && images.length > 0 ? images : undefined,
            attachments: attachments && attachments.length > 0 ? attachments : undefined,
            mcpContexts,
          });
          if (mcpContexts) setPendingMcpContexts([]);
          setSessions((prev) =>
            prev.map((s) => (s.id === sessionId ? { ...s, queuedMessages } : s)),
          );
          showToast('当前轮次运行中，已加入待发送队列');
          return;
        } catch (err) {
          showToast(err instanceof Error ? err.message : '加入队列失败', 'error');
          throw err;
        }
      }

      setSessions((prev) => prev.map((s) => (s.id === sessionId ? { ...s, status: 'running' } : s)));
      try {
        const res = await api.sendPrompt(sessionId, {
          text: text.trim() || undefined,
          images: images && images.length > 0 ? images : undefined,
          attachments: attachments && attachments.length > 0 ? attachments : undefined,
          mcpContexts,
          model: draftModel || undefined,
          mode: draftMode || undefined,
          thoughtLevel: draftThoughtLevel || undefined,
          exitPlanMode: opts?.exitPlanMode,
          confirmBranchFallback: opts?.confirmBranchFallback,
        });
        if (mcpContexts) setPendingMcpContexts([]);
        if (res?.session) {
          const live = res.session;
          setSessions((prev) => {
            if (live.id !== sessionId) {
              // If promoted in-place (same rawId, acp: replaces native:), remove old native: entry so there's no duplicate!
              return [
                live,
                ...prev.filter((s) => s.id !== live.id && !(res.continuedInPlace && s.id === sessionId)),
              ];
            }
            return prev.map((s) => (s.id === live.id ? live : s));
          });
          if (live.id !== sessionId) {
            setActiveSessionId(live.id);
            localStorage.setItem(STORAGE_ACTIVE_SESSION, live.id);
          }
          if (res.branched) {
            showToast('已在完整 48KB 上下文分支会话中继续对话');
          }
        }
      } catch (err) {
        void hapticNotify('error');
        showToast(err instanceof Error ? err.message : '发送失败', 'error');
        setSessions((prev) =>
          prev.map((s) => (s.id === sessionId ? { ...s, status: target?.status === 'readonly' ? 'readonly' : 'idle' } : s)),
        );
        throw err;
      }
    },
    [
      sessions,
      settings.queuedMessageDeliveryStrategy,
      pendingMcpContexts,
      showToast,
      draftModel,
      draftMode,
      draftThoughtLevel,
    ],
  );

  const updateQueuedPrompt = useCallback(
    async (
      sessionId: string,
      qid: string,
      text: string,
      extra?: { images?: ImageAttachment[]; attachments?: FileAttachment[] },
    ) => {
      try {
        const queuedMessages = await api.updateQueuedPrompt(sessionId, qid, text, extra);
        setSessions((prev) => prev.map((s) => (s.id === sessionId ? { ...s, queuedMessages } : s)));
      } catch (err) {
        showToast(err instanceof Error ? err.message : '编辑队列失败', 'error');
      }
    },
    [showToast],
  );

  const reorderQueuedPrompts = useCallback(
    async (sessionId: string, orderedIds: string[]) => {
      try {
        const queuedMessages = await api.reorderQueuedPrompts(sessionId, orderedIds);
        setSessions((prev) => prev.map((s) => (s.id === sessionId ? { ...s, queuedMessages } : s)));
      } catch (err) {
        showToast(err instanceof Error ? err.message : '调整队列顺序失败', 'error');
      }
    },
    [showToast],
  );

  const deleteQueuedPrompt = useCallback(
    async (sessionId: string, qid: string) => {
      try {
        const queuedMessages = await api.deleteQueuedPrompt(sessionId, qid);
        setSessions((prev) => prev.map((s) => (s.id === sessionId ? { ...s, queuedMessages } : s)));
      } catch (err) {
        showToast(err instanceof Error ? err.message : '移除队列消息失败', 'error');
      }
    },
    [showToast],
  );

  const sendQueuedNow = useCallback(
    async (sessionId: string, qid: string) => {
      const target = sessions.find((s) => s.id === sessionId);
      const item = target?.queuedMessages?.find((q) => q.id === qid);
      if (!item) return;
      try {
        await api.deleteQueuedPrompt(sessionId, qid);
        const res = await api.sendPrompt(sessionId, {
          text: item.text,
          images: item.images,
          attachments: item.attachments,
          mcpContexts: item.mcpContexts,
          bypassQueue: true,
        });
        if (res?.session && res.session.id !== sessionId) {
          const live = res.session;
          setSessions((prev) => [live, ...prev.filter((s) => s.id !== live.id)]);
          setActiveSessionId(live.id);
          localStorage.setItem(STORAGE_ACTIVE_SESSION, live.id);
        }
        showToast('已立即发送队列消息');
      } catch (err) {
        showToast(err instanceof Error ? err.message : '立即发送失败', 'error');
      }
    },
    [sessions, showToast],
  );

  const askSideQuestion = useCallback(
    async (
      sessionId: string,
      body: { question: string; anchorMessageId?: string; anchorQuote?: string; threadId?: string },
    ) => {
      try {
        const thread = await api.askSideQuestion(sessionId, body);
        setSessions((prev) =>
          prev.map((s) => {
            if (s.id !== sessionId) return s;
            const list = s.sideQuestions || [];
            const idx = list.findIndex((t) => t.id === thread.id);
            const next = idx >= 0 ? list.map((t, i) => (i === idx ? thread : t)) : [...list, thread];
            return { ...s, sideQuestions: next };
          }),
        );
      } catch (err) {
        showToast(err instanceof Error ? err.message : '旁白提问失败', 'error');
      }
    },
    [showToast],
  );

  const cancelSideQuestion = useCallback(
    async (sessionId: string, tid: string) => {
      try {
        const thread = await api.cancelSideQuestion(sessionId, tid);
        if (thread) {
          setSessions((prev) =>
            prev.map((s) =>
              s.id === sessionId
                ? {
                    ...s,
                    sideQuestions: (s.sideQuestions || []).map((t) => (t.id === tid ? thread : t)),
                  }
                : s,
            ),
          );
        }
        showToast('已中止旁白提问');
      } catch (err) {
        showToast(err instanceof Error ? err.message : '中止旁白失败', 'error');
      }
    },
    [showToast],
  );

  const deleteSideQuestion = useCallback(
    async (sessionId: string, tid: string) => {
      try {
        await api.deleteSideQuestion(sessionId, tid);
        setSessions((prev) =>
          prev.map((s) =>
            s.id === sessionId
              ? { ...s, sideQuestions: (s.sideQuestions || []).filter((t) => t.id !== tid) }
              : s,
          ),
        );
      } catch (err) {
        showToast(err instanceof Error ? err.message : '删除旁白失败', 'error');
      }
    },
    [showToast],
  );

  const submitAskQuestion = useCallback(
    async (
      sessionId: string,
      qid: string,
      body: {
        selectedIds?: string[];
        writeInText?: string;
        answers?: AskQuestionAnswer[];
        action: 'submit' | 'dismiss';
      },
    ) => {
      try {
        const updated = await api.submitAskQuestion(sessionId, qid, body);
        setSessions((prev) => prev.map((s) => (s.id === sessionId ? updated : s)));
        setFocusedQuestionId((curr) => (curr === qid ? null : curr));
      } catch (err) {
        showToast(err instanceof Error ? err.message : '提交问答响应失败', 'error');
      }
    },
    [showToast],
  );

  const submitFeedback = useCallback(
    async (
      sessionId: string,
      body: {
        messageId: string;
        rating: 'positive' | 'negative' | null;
        reasons?: string[];
        comment?: string;
      },
    ) => {
      try {
        const updated = await api.submitFeedback(sessionId, body);
        setSessions((prev) => prev.map((s) => (s.id === sessionId ? updated : s)));
        showToast(body.rating === null ? '已取消评价' : '感谢反馈，已记录评价');
      } catch (err) {
        showToast(err instanceof Error ? err.message : '提交反馈失败', 'error');
      }
    },
    [showToast],
  );

  const retryMessage = useCallback(
    async (sessionId: string, messageId: string, opts?: { revertWorkspace?: boolean }) => {
      try {
        const updated = await api.retryMessage(sessionId, messageId, opts);
        if (updated.id !== sessionId) {
          setSessions((prev) => [updated, ...prev.filter((s) => s.id !== updated.id)]);
          setActiveSessionId(updated.id);
          localStorage.setItem(STORAGE_ACTIVE_SESSION, updated.id);
        } else {
          setSessions((prev) => prev.map((s) => (s.id === sessionId ? updated : s)));
        }
        showToast('正在重新生成响应...');
      } catch (err) {
        showToast(err instanceof Error ? err.message : '重试失败', 'error');
      }
    },
    [showToast],
  );

  const editMessage = useCallback(
    async (
      sessionId: string,
      messageId: string,
      text: string,
      extra?: { images?: ImageAttachment[]; attachments?: FileAttachment[]; revertWorkspace?: boolean },
    ) => {
      try {
        const updated = await api.editMessage(sessionId, messageId, text, extra);
        if (updated.id !== sessionId) {
          setSessions((prev) => [updated, ...prev.filter((s) => s.id !== updated.id)]);
          setActiveSessionId(updated.id);
          localStorage.setItem(STORAGE_ACTIVE_SESSION, updated.id);
        } else {
          setSessions((prev) => prev.map((s) => (s.id === sessionId ? updated : s)));
        }
        showToast('已修改提示词并重新发送');
      } catch (err) {
        showToast(err instanceof Error ? err.message : '编辑重发失败', 'error');
      }
    },
    [showToast],
  );

  const revertToTurn = useCallback(
    async (sessionId: string, turnIndex: number, revertWorkspace = false) => {
      try {
        const res = await api.revertToTurn(sessionId, turnIndex, revertWorkspace);
        if (res.session.id !== sessionId) {
          setSessions((prev) => [res.session, ...prev.filter((s) => s.id !== res.session.id)]);
          setActiveSessionId(res.session.id);
          localStorage.setItem(STORAGE_ACTIVE_SESSION, res.session.id);
        } else {
          setSessions((prev) => prev.map((s) => (s.id === sessionId ? res.session : s)));
        }
        showToast(`已回退到 Turn ${turnIndex} (${res.revertedVia === 'ls' ? 'LS 检查点' : 'ACP 重放'})`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : '回退失败', 'error');
      }
    },
    [showToast],
  );

  const cancelSession = useCallback(
    async (sessionId: string) => {
      try {
        await api.cancelSession(sessionId);
        showToast('已发送中断指令');
      } catch (err) {
        showToast(err instanceof Error ? err.message : '中断失败', 'error');
      }
    },
    [showToast],
  );

  const resolveApproval = useCallback(
    async (
      approvalId: string,
      decision: 'allow' | 'deny',
      optionId?: string,
      extra?: { editedScope?: string; feedback?: string },
    ) => {
      void hapticTap('medium');
      const draft = approvalDrafts[approvalId];
      const finalOptionId = optionId ?? draft?.selectedOptionId;
      const editedScope = extra?.editedScope ?? draft?.editedScope;
      const feedback = extra?.feedback ?? draft?.rejectFeedback;
      try {
        await api.resolveApproval(approvalId, {
          decision,
          optionId: finalOptionId,
          ...(editedScope ? { editedScope } : {}),
          ...(feedback ? { feedback } : {}),
        });
        // Only clear the pending approval after the server confirms it, so a failed
        // request never silently drops an approval the user still needs to handle.
        setPendingApprovals((prev) => prev.filter((a) => a.id !== approvalId));
        clearApprovalDraft(approvalId);
        setFocusedApprovalId((curr) => (curr === approvalId ? null : curr));
        void hapticNotify('success');
        showToast(decision === 'allow' ? '已批准操作' : '已拒绝操作');
      } catch (err) {
        void hapticNotify('error');
        showToast(err instanceof Error ? err.message : '审批提交失败', 'error');
      }
    },
    [approvalDrafts, clearApprovalDraft, showToast],
  );

  const addHost = useCallback(
    async (host: Partial<HostConfig> & { name: string }): Promise<boolean> => {
      try {
        const res = await api.addHost(host);
        if (Array.isArray(res.hosts)) {
          setHosts(res.hosts);
        } else if (res.host) {
          const added = res.host;
          setHosts((prev) => [...prev.filter((h) => h.id !== added.id), added]);
        }
        if (Array.isArray(res.hostStates)) {
          const next: Record<string, HostRuntimeState> = {};
          for (const hs of res.hostStates) next[hs.hostId] = hs;
          setHostStates((prev) => ({ ...prev, ...next }));
        }
        showToast(`已保存主机：${res.host?.name || host.name}`);
        return true;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '添加主机失败', 'error');
        return false;
      }
    },
    [showToast],
  );

  const updateHost = useCallback(
    async (hostId: string, patch: Partial<HostConfig>): Promise<boolean> => {
      try {
        const res = await api.updateHost(hostId, patch);
        if (Array.isArray(res.hosts)) {
          setHosts(res.hosts);
        } else if (res.host) {
          const saved = res.host;
          setHosts((prev) => prev.map((h) => (h.id === saved.id ? saved : h)));
        }
        if (Array.isArray(res.hostStates)) {
          const next: Record<string, HostRuntimeState> = {};
          for (const hs of res.hostStates) next[hs.hostId] = hs;
          setHostStates((prev) => ({ ...prev, ...next }));
        }
        showToast('已更新主机配置');
        return true;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '更新主机失败', 'error');
        return false;
      }
    },
    [showToast],
  );

  const deleteHost = useCallback(
    async (hostId: string) => {
      try {
        const res = await api.deleteHost(hostId);
        if (Array.isArray(res.hosts)) {
          setHosts(res.hosts);
        } else {
          setHosts((prev) => prev.filter((h) => h.id !== hostId));
        }
        if (Array.isArray(res.hostStates)) {
          const next: Record<string, HostRuntimeState> = {};
          for (const hs of res.hostStates) next[hs.hostId] = hs;
          setHostStates(next);
        }
        setSessions((prev) => prev.filter((s) => s.hostId !== hostId));
        showToast('已移除主机节点');
      } catch (err) {
        showToast(err instanceof Error ? err.message : '移除主机失败', 'error');
      }
    },
    [showToast],
  );

  const probeHosts = useCallback(
    async (hostId?: string) => {
      try {
        const states = await api.probeHosts(hostId);
        const map: Record<string, HostRuntimeState> = {};
        for (const s of states) map[s.hostId] = s;
        setHostStates((prev) => ({ ...prev, ...map }));
        showToast('主机探测完成');
      } catch (err) {
        showToast(err instanceof Error ? err.message : '探测失败', 'error');
      }
    },
    [showToast],
  );

  const restartHostAcp = useCallback(
    async (hostId: string) => {
      try {
        await api.restartHostAcp(hostId);
        showToast('已发送 ACP 重启指令');
      } catch (err) {
        showToast(err instanceof Error ? err.message : '重启失败', 'error');
      }
    },
    [showToast],
  );

  const togglePlugin = useCallback(
    async (name: string, enabled: boolean, hostId?: string) => {
      setPlugins((prev) => prev.map((p) => (p.name === name ? { ...p, enabled } : p)));
      try {
        const list = await api.togglePlugin(name, enabled, hostId);
        if (list.length) setPlugins(list);
        showToast(`${name} 已${enabled ? '启用' : '停用'}`);
      } catch (err) {
        setPlugins((prev) => prev.map((p) => (p.name === name ? { ...p, enabled: !enabled } : p)));
        showToast(err instanceof Error ? err.message : '切换插件失败', 'error');
      }
    },
    [showToast],
  );

  const refreshPlugins = useCallback(async (hostId?: string) => {
    try {
      const list = await api.getPlugins(hostId, true);
      setPlugins(list);
    } catch {
      // ignore
    }
  }, []);

  const installPlugin = useCallback(
    async (target: string, hostId?: string): Promise<boolean> => {
      try {
        const res = await api.installPlugin(target, hostId);
        if (res.plugins) setPlugins(res.plugins);
        showToast(`已安装插件：${target}`);
        return true;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '安装插件失败', 'error');
        return false;
      }
    },
    [showToast],
  );

  const importPlugins = useCallback(
    async (source?: string, hostId?: string) => {
      try {
        const res = await api.importPlugins(source, hostId);
        if (res.plugins) setPlugins(res.plugins);
        showToast('已导入插件');
      } catch (err) {
        showToast(err instanceof Error ? err.message : '导入插件失败', 'error');
      }
    },
    [showToast],
  );

  const validatePlugin = useCallback(
    async (target?: string, hostId?: string, strict = false): Promise<{ ok: boolean; output?: string }> => {
      try {
        const res = await api.validatePlugin(target, hostId, strict);
        showToast(res.ok ? '插件校验通过' : '插件校验存在告警', res.ok ? 'info' : 'warning');
        return res;
      } catch (err) {
        const msg = err instanceof Error ? err.message : '插件校验失败';
        showToast(msg, 'error');
        return { ok: false, output: msg };
      }
    },
    [showToast],
  );

  const uninstallPlugin = useCallback(
    async (name: string, hostId?: string) => {
      try {
        const res = await api.uninstallPlugin(name, hostId);
        if (res.plugins) setPlugins(res.plugins);
        showToast(`已卸载插件：${name}`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : '卸载插件失败', 'error');
      }
    },
    [showToast],
  );

  const addMcpServer = useCallback(
    async (body: {
      hostId?: string;
      name: string;
      type: 'stdio' | 'http';
      commandOrUrl: string;
      args?: string[];
      env?: Record<string, string>;
      headers?: Record<string, string>;
    }): Promise<boolean> => {
      try {
        const servers = await api.addMcpServer(body);
        setMcpServers(servers);
        showToast(`已添加 MCP：${body.name}`);
        return true;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '添加 MCP 失败', 'error');
        return false;
      }
    },
    [showToast],
  );

  const toggleMcpServer = useCallback(
    async (name: string, enabled: boolean, hostId?: string) => {
      try {
        const servers = await api.toggleMcpServer(name, enabled, hostId);
        setMcpServers(servers);
        showToast(`MCP ${name} 已${enabled ? '启用' : '停用'}`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : '切换 MCP 失败', 'error');
      }
    },
    [showToast],
  );

  const removeMcpServer = useCallback(
    async (name: string, hostId?: string) => {
      try {
        const servers = await api.removeMcpServer(name, hostId);
        setMcpServers(servers);
        showToast(`已移除 MCP：${name}`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : '移除 MCP 失败', 'error');
      }
    },
    [showToast],
  );

  const createAutomation = useCallback(
    async (body: Omit<AutomationTrigger, 'id' | 'source'>): Promise<boolean> => {
      try {
        const t = await api.createAutomation(body);
        setTriggers((prev) => [t, ...prev.filter((x) => x.id !== t.id)]);
        showToast(`已创建定时任务：${t.name}`);
        return true;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '创建任务失败', 'error');
        return false;
      }
    },
    [showToast],
  );

  const updateAutomation = useCallback(
    async (id: string, patch: Partial<AutomationTrigger>) => {
      try {
        const t = await api.updateAutomation(id, patch);
        if (t && typeof t === 'object') {
          setTriggers((prev) => prev.map((x) => (x.id === id ? { ...x, ...t, id } : x)));
        } else {
          setTriggers((prev) => prev.map((x) => (x.id === id ? { ...x, ...patch } : x)));
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : '更新任务失败', 'error');
      }
    },
    [showToast],
  );

  const deleteAutomation = useCallback(
    async (id: string, hostId?: string) => {
      try {
        await api.deleteAutomation(id, hostId);
        setTriggers((prev) => prev.filter((x) => x.id !== id));
        showToast('已删除定时任务');
      } catch (err) {
        showToast(err instanceof Error ? err.message : '删除任务失败', 'error');
      }
    },
    [showToast],
  );

  const runAutomation = useCallback(
    async (id: string) => {
      try {
        const t = await api.runAutomation(id);
        setTriggers((prev) => prev.map((x) => (x.id === id ? t : x)));
        showToast(`已触发执行：${t.name}`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : '触发失败', 'error');
      }
    },
    [showToast],
  );

  const createTerminal = useCallback(
    async (hostId: string, cwd = '', title?: string, sessionId?: string): Promise<TerminalTab | null> => {
      try {
        const tab = await api.createTerminal(hostId, cwd, title, sessionId);
        setTerminalTabs((prev) => [...prev.filter((t) => t.id !== tab.id), tab]);
        return tab;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '创建终端失败', 'error');
        return null;
      }
    },
    [showToast],
  );

  const deleteTerminal = useCallback(
    async (id: string) => {
      try {
        await api.deleteTerminal(id);
        setTerminalTabs((prev) => prev.filter((t) => t.id !== id));
      } catch (err) {
        showToast(err instanceof Error ? err.message : '关闭终端失败', 'error');
      }
    },
    [showToast],
  );

  const updateSettings = useCallback(
    async (patch: Partial<MobileSettings>) => {
      setSettings((prev) => ({ ...prev, ...patch }));
      if (patch.theme) {
        updatePrefs({ theme: patch.theme });
      }
      if (patch.lightColorScheme) {
        updatePrefs({ lightColorScheme: patch.lightColorScheme });
      }
      if (patch.darkColorScheme) {
        updatePrefs({ darkColorScheme: patch.darkColorScheme });
      }
      try {
        const saved = await api.patchSettings(patch);
        setSettings(saved);
        if (patch.defaultMode) setDraftMode(patch.defaultMode);
        if (patch.defaultModel) setDraftModel((curr) => curr || patch.defaultModel || '');
        if (patch.defaultThoughtLevel) setDraftThoughtLevel(patch.defaultThoughtLevel);
        if (patch.turboSkipPermissions !== undefined) {
          showToast(
            patch.turboSkipPermissions
              ? '已开启全局无沙箱 Turbo（ACP 正在重启生效）'
              : '已关闭全局无沙箱 Turbo（ACP 正在重启）',
            patch.turboSkipPermissions ? 'warning' : 'info',
          );
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : '保存设置失败', 'error');
      }
    },
    [showToast, updatePrefs],
  );

  const rotateToken = useCallback(async (): Promise<string | null> => {
    try {
      const nextToken = await api.rotateToken();
      await saveConnection({ serverUrl: conn.serverUrl, token: nextToken }, true);
      showToast('已轮换访问令牌');
      return nextToken;
    } catch (err) {
      showToast(err instanceof Error ? err.message : '轮换令牌失败', 'error');
      return null;
    }
  }, [conn.serverUrl, saveConnection, showToast]);

  const enableWebPush = useCallback(async (): Promise<boolean> => {
    if (!pushSupported) {
      showToast('iOS 需先点击 Safari「添加到主屏幕」再开启推送', 'warning');
      return false;
    }
    if (!vapidPublicKey) {
      showToast('服务端未配置 VAPID 公钥', 'error');
      return false;
    }
    try {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') {
        showToast('系统通知权限未授予', 'warning');
        return false;
      }
      const reg = await navigator.serviceWorker.ready;
      const existing = await reg.pushManager.getSubscription();
      const sub =
        existing ||
        (await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
        }));
      const json = sub.toJSON();
      if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) {
        throw new Error('订阅凭证无效');
      }
      await api.subscribePush({
        endpoint: json.endpoint,
        expirationTime: json.expirationTime ?? null,
        keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
      });
      setPushSubscribed(true);
      await updateSettings({ pushEnabled: true });
      showToast('已开启锁屏 Web Push 推送');
      return true;
    } catch (err) {
      showToast(err instanceof Error ? err.message : '开启推送失败', 'error');
      return false;
    }
  }, [pushSupported, vapidPublicKey, showToast, updateSettings]);

  const disableWebPush = useCallback(async () => {
    try {
      if ('serviceWorker' in navigator) {
        const reg = await navigator.serviceWorker.ready;
        const sub = await reg.pushManager.getSubscription();
        if (sub) {
          await api.unsubscribePush(sub.endpoint).catch(() => undefined);
          await sub.unsubscribe();
        }
      }
      setPushSubscribed(false);
      await updateSettings({ pushEnabled: false });
      showToast('已关闭锁屏推送');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '关闭推送失败', 'error');
    }
  }, [showToast, updateSettings]);

  const sendTestPush = useCallback(async () => {
    try {
      await api.testPush();
      showToast('已发送测试推送，请查看通知栏');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '测试推送失败', 'error');
    }
  }, [showToast]);

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId || s.rawId === activeSessionId) || null,
    [sessions, activeSessionId],
  );

  const splitSession = useMemo(
    () => (splitSessionId ? sessions.find((s) => s.id === splitSessionId || s.rawId === splitSessionId) || null : null),
    [sessions, splitSessionId],
  );

  const openAuxTabs = useMemo(
    () => openAuxTabsBySession[activeSession?.id || activeSessionId || '__global__'] || [],
    [openAuxTabsBySession, activeSession, activeSessionId],
  );

  const openAppLink = useCallback(
    (href: string, options?: { label?: string; defaultTarget?: 'external' | 'preview' }): boolean => {
      const action = parseAppLinkAction(href);
      switch (action.kind) {
        case 'file': {
          let relOrAbs = action.path;
          const wsRoot = activeSession?.workspace?.replace(/\/+$/, '');
          if (wsRoot && wsRoot !== '~' && relOrAbs.startsWith(`${wsRoot}/`)) {
            relOrAbs = relOrAbs.slice(wsRoot.length + 1);
          }
          openAuxPane('files', {
            filePath: relOrAbs,
            startLine: action.startLine,
            endLine: action.endLine,
          });
          return true;
        }
        case 'conversation': {
          setOverlay(null);
          void selectSession(action.conversationId, true);
          return true;
        }
        case 'customization': {
          if (action.dir) {
            try {
              sessionStorage.setItem('agy_focus_plugin_dir', action.dir);
            } catch {
              // ignore
            }
          }
          setOverlay(null);
          setPluginsTab('customizations');
          setScreen('plugins');
          if (action.dir && typeof window !== 'undefined') {
            window.setTimeout(() => {
              window.dispatchEvent(new CustomEvent('agy:focus-plugin', { detail: { dir: action.dir } }));
            }, 40);
          }
          return true;
        }
        case 'fragment': {
          const targetEl = typeof document !== 'undefined' ? document.getElementById(action.fragmentId) : null;
          if (targetEl) {
            targetEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
            return true;
          }
          return false;
        }
        case 'localhost': {
          const linkTarget = options?.defaultTarget ?? settingsRef.current.defaultLinkOpenTarget;
          if (linkTarget !== 'external') {
            openAuxPane('preview', action.url);
            return true;
          }
          return false;
        }
        case 'http': {
          const linkTarget = options?.defaultTarget ?? settingsRef.current.defaultLinkOpenTarget;
          if (linkTarget === 'preview') {
            openAuxPane('preview', action.url);
            return true;
          }
          return false;
        }
        default:
          return false;
      }
    },
    [activeSession?.workspace, openAuxPane, selectSession, setOverlay, setScreen],
  );

  const value: AppStoreValue = {
    conn,
    wsStatus,
    authRequired,
    loading,
    lastError,
    saveConnection,
    reconnectWsNow,
    hosts,
    hostStates,
    projects,
    agentPresets,
    permissionPresets,
    subagentsBySession,
    sessions,
    pendingApprovals,
    feeds,
    groups,
    triggers,
    terminalTabs,
    settings,
    models,
    modelsByHost,
    plugins,
    mcpServers,
    slashCommands,
    usage,
    usageByHost,
    swarmBySession,
    tasksBySession,
    vapidPublicKey,
    pairInfo,
    screen,
    prevScreen,
    setScreen,
    goBackScreen,
    pluginsTab,
    setPluginsTab,
    drawerOpen,
    setDrawerOpen,
    sidebarCollapsed,
    setSidebarCollapsed,
    toggleSidebarCollapsed,
    overlay,
    setOverlay,
    openAppLink,
    auxTab,
    setAuxTab,
    previewUrl,
    setPreviewUrl,
    pendingAuxFilePath,
    setPendingAuxFilePath,
    pendingAuxFileSelection,
    setPendingAuxFileSelection,
    pendingArtifactName,
    setPendingArtifactName,
    pendingSidecarUri,
    setPendingSidecarUri,
    pendingMcpApp,
    setPendingMcpApp,
    openAuxTabs,
    activateAuxTab,
    closeAuxTab,
    registerOpenAuxTab,
    openAuxPane,
    restartHostId,
    setRestartHostId,
    listView,
    setListView,
    hostFilter,
    setHostFilter,
    sessionFilter,
    setSessionFilter,
    groupFilter,
    setGroupFilter,
    draftModel,
    setDraftModel,
    draftThoughtLevel,
    setDraftThoughtLevel,
    draftMode,
    setDraftMode,
    activeSessionId,
    activeSession,
    selectSession,
    splitSessionId,
    splitSession,
    setSplitSessionId,
    splitDirection,
    setSplitDirection,
    homeScrollTop,
    setHomeScrollTop,
    focusedApprovalId,
    setFocusedApprovalId,
    focusedQuestionId,
    setFocusedQuestionId,
    approvalDrafts,
    updateApprovalDraft,
    clearApprovalDraft,
    composerPendingInsert,
    insertIntoComposer,
    clearComposerInsert,
    pendingMcpContexts,
    addMcpContext,
    removeMcpContext,
    clearMcpContexts,
    reviewComments,
    addReviewComment,
    removeReviewComment,
    clearReviewComments,
    prefs,
    setTheme,
    updatePrefs,
    settingsFocusRequest,
    requestSettingsFocus,
    refreshBootstrap,
    refreshSessions,
    refreshFeeds,
    markAllRead,
    createGroup,
    deleteGroup,
    refreshProjects,
    saveProject,
    deleteProject,
    pairDshHost,
    mutateGoal,
    steerQueuedPrompt,
    submitA2uiAnswer,
    refreshSubagents,
    promptSubagent,
    interruptSubagent,
    selectSubagentModel,
    refreshUsage,
    refreshModels,
    refreshMcpServers,
    refreshAutomations,
    refreshTerminals,
    refreshPairInfo,
    refreshSwarm,
    refreshSessionTasks,
    sendSessionTaskInput,
    killSessionTask,
    createSession,
    quickStartPrompt,
    markSessionRead,
    loadOlderMessages,
    shareOrDownload,
    exportSession,
    updateSession,
    deleteSession,
    forkSession,
    sendPrompt,
    updateQueuedPrompt,
    reorderQueuedPrompts,
    deleteQueuedPrompt,
    sendQueuedNow,
    askSideQuestion,
    cancelSideQuestion,
    deleteSideQuestion,
    submitAskQuestion,
    submitFeedback,
    retryMessage,
    editMessage,
    revertToTurn,
    cancelSession,
    resolveApproval,
    addHost,
    updateHost,
    deleteHost,
    probeHosts,
    restartHostAcp,
    togglePlugin,
    refreshPlugins,
    installPlugin,
    importPlugins,
    validatePlugin,
    uninstallPlugin,
    addMcpServer,
    toggleMcpServer,
    removeMcpServer,
    createAutomation,
    updateAutomation,
    deleteAutomation,
    runAutomation,
    createTerminal,
    deleteTerminal,
    updateSettings,
    rotateToken,
    enableWebPush,
    disableWebPush,
    sendTestPush,
    pushSupported,
    pushSubscribed,
    toast,
    showToast,
  };

  return <AppStoreContext.Provider value={value}>{children}</AppStoreContext.Provider>;
};

export function useAppStore(): AppStoreValue {
  const ctx = useContext(AppStoreContext);
  if (!ctx) throw new Error('useAppStore must be used inside AppStoreProvider');
  return ctx;
}
