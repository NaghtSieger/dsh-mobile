import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import type {
  AutomationTrigger,
  AutomationTriggerRun,
  HostConfig,
  MessageFeedback,
  MobileSettings,
  NativeDevicePushToken,
  PermissionGrantRule,
  ProjectItem,
  PushSubscriptionInput,
  QueuedMessage,
  SessionMetaOverride,
  SideQuestionThread,
} from '../../shared/types.js';

export interface VapidKeys {
  publicKey: string;
  privateKey: string;
  subject: string;
}

export interface StoredMessageFeedback extends MessageFeedback {
  updatedAt: string;
}

export interface AuthTicketOptions {
  scope?: string;
  pathPrefix?: string;
  ttlSec?: number;
}

function defaultHostsForCurrentMachine(): HostConfig[] {
  const isMac = os.platform() === 'darwin';
  const home = os.homedir();
  const hostname = os.hostname().replace(/\.local$/, '');
  const defaultDshUrl = process.env.DSH_MOBILE_DEFAULT_DSH_URL || 'http://127.0.0.1:3080';

  if (isMac) {
    const workspaces = [
      path.join(home, 'Projects', 'personal', 'dsh'),
      path.join(home, 'Projects', 'personal'),
      home,
    ].filter((w, idx, arr) => arr.indexOf(w) === idx);

    return [
      {
        id: 'mac-local',
        name: hostname || 'Mac-Mini',
        kind: 'local',
        platform: 'darwin',
        dshUrl: defaultDshUrl,
        authMode: 'direct',
        defaultWorkspaces: workspaces,
      },
      {
        id: 'workstation-linux',
        name: 'Workstation-Linux',
        kind: 'dsh-direct',
        platform: 'linux',
        authMode: 'direct',
        sshHost: 'Workstation-Linux',
        fallbackSshHost: 'Workstation-Linux-ts',
        defaultWorkspaces: ['~', '~/Projects'],
      },
    ];
  }

  return [
    {
      id: 'linux-local',
      name: hostname || 'Workstation-Linux',
      kind: 'local',
      platform: 'linux',
      dshUrl: defaultDshUrl,
      authMode: 'direct',
      defaultWorkspaces: [
        path.join(home, 'Projects', 'personal'),
        path.join(home, 'Projects'),
        home,
      ],
    },
    {
      id: 'mac-mini',
      name: 'Mac-Mini',
      kind: 'dsh-direct',
      platform: 'darwin',
      authMode: 'direct',
      sshHost: 'Mac-Mini',
      defaultWorkspaces: ['~/Projects/personal/dsh', '~/Projects/personal'],
    },
  ];
}

function readJsonSafe<T>(filePath: string, fallback: T): T {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath: string, value: unknown, mode = 0o600): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode });
  fs.renameSync(tmp, filePath);
}

const DEFAULT_SETTINGS: MobileSettings = {
  notificationsEnabled: os.platform() === 'darwin',
  pushEnabled: true,
  pushOnApproval: true,
  pushOnComplete: true,
  pushOnQuestion: true,
  pushOnError: true,
  theme: 'terminal',
  lightColorScheme: 'archive',
  darkColorScheme: 'terminal',
  compactList: false,
  foldTraceDefault: true,
  bootSplashEnabled: true,
  conversationWidth: 'default',
  artifactWidth: 'default',
  fontSize: 'md',
  verboseConversationSteps: false,
  verbosity: 'medium',
  showThinking: true,
  contextUsageIndicatorEnabled: true,
  queuedMessageDeliveryStrategy: 'queue',
  sendMessageShortcut: 'enter',
  enterToSendOnMobile: false,
  cascadeAutoExecutionPolicy: 'auto',
  enableTerminalSandbox: false,
  nonWorkspaceFileAccessPolicy: 'ask',
  internetAccessPolicy: 'allow',
  artifactReviewPolicy: 'manual',
  editorMode: 'default',
  useAiCredits: false,
  enableTelemetry: false,
  shellSetupScript: '',
  defaultLinkOpenTarget: 'preview',
  soundEnabled: true,
  soundVolume: 0.6,
  hideAccountInfo: false,
  sortBy: 'last_updated',
  groupBy: 'none',
  sessionGroups: [],
  customSessionOrder: [],
};

function pickEnum<T extends string>(val: unknown, allowed: readonly T[], fallback: T): T {
  return typeof val === 'string' && (allowed as readonly string[]).includes(val) ? (val as T) : fallback;
}

function pickBool(val: unknown, fallback: boolean): boolean {
  return typeof val === 'boolean' ? val : fallback;
}

function pickOptStr(val: unknown, fallback: string | undefined): string | undefined {
  if (val === undefined) return fallback;
  if (typeof val === 'string') return val;
  return fallback;
}

function normalizeStringList(val: unknown, fallback: string[]): string[] {
  if (!Array.isArray(val)) return [...fallback];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of val) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function sanitizePermissionGrants(raw: unknown, fallback?: PermissionGrantRule[]): PermissionGrantRule[] | undefined {
  if (!Array.isArray(raw)) return fallback;
  const out: PermissionGrantRule[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const effect = pickEnum(r.effect, ['allow', 'ask', 'deny'] as const, 'ask');
    const tool = typeof r.tool === 'string' ? r.tool.trim() : '';
    if (!tool) continue;
    out.push({
      ...(typeof r.id === 'string' && r.id ? { id: r.id } : {}),
      effect,
      tool,
      ...(typeof r.pattern === 'string' ? { pattern: r.pattern } : {}),
      ...(r.scope === 'workspace' || r.scope === 'global' ? { scope: r.scope } : {}),
      ...(typeof r.workspace === 'string' ? { workspace: r.workspace } : {}),
    });
  }
  return out;
}

function sanitizeSettings(raw: Partial<MobileSettings>, base: MobileSettings): MobileSettings {
  const normalizeTheme = (v: unknown): unknown => {
    if (v === 'agy-dark') return 'dsh-dark';
    if (v === 'agy-light') return 'dsh-light';
    return v;
  };
  const volumeRaw = raw.soundVolume;
  const soundVolume =
    typeof volumeRaw === 'number' && Number.isFinite(volumeRaw)
      ? Math.min(1, Math.max(0, volumeRaw))
      : base.soundVolume ?? 0.6;

  const thresholdRaw = raw.autoCompactThreshold;
  const autoCompactThreshold =
    typeof thresholdRaw === 'number' && Number.isFinite(thresholdRaw)
      ? Math.min(100, Math.max(10, Math.round(thresholdRaw)))
      : base.autoCompactThreshold;

  const permissionGrants =
    'permissionGrants' in raw ? sanitizePermissionGrants(raw.permissionGrants, base.permissionGrants) : base.permissionGrants;

  return {
    notificationsEnabled: pickBool(raw.notificationsEnabled, base.notificationsEnabled),
    pushEnabled: pickBool(raw.pushEnabled, base.pushEnabled),
    pushOnApproval: pickBool(raw.pushOnApproval, base.pushOnApproval),
    pushOnComplete: pickBool(raw.pushOnComplete, base.pushOnComplete),
    pushOnQuestion: pickBool(raw.pushOnQuestion, base.pushOnQuestion ?? true),
    pushOnError: pickBool(raw.pushOnError, base.pushOnError ?? true),
    defaultHostId: pickOptStr(raw.defaultHostId, base.defaultHostId),
    defaultModel: pickOptStr(raw.defaultModel, base.defaultModel),
    defaultThoughtLevel: pickOptStr(raw.defaultThoughtLevel, base.defaultThoughtLevel),
    defaultMode: pickOptStr(raw.defaultMode, base.defaultMode),
    defaultAgent: pickOptStr(raw.defaultAgent, base.defaultAgent),
    turboSkipPermissions:
      'turboSkipPermissions' in raw
        ? pickBool(raw.turboSkipPermissions, Boolean(base.turboSkipPermissions))
        : base.turboSkipPermissions,
    theme: pickEnum(
      normalizeTheme(raw.theme),
      ['terminal', 'archive', 'dsh-dark', 'dsh-light', 'system'] as const,
      base.theme ?? 'terminal'
    ),
    lightColorScheme: pickEnum(
      normalizeTheme(raw.lightColorScheme),
      ['archive', 'dsh-light'] as const,
      base.lightColorScheme ?? 'archive'
    ),
    darkColorScheme: pickEnum(
      normalizeTheme(raw.darkColorScheme),
      ['terminal', 'dsh-dark'] as const,
      base.darkColorScheme ?? 'terminal'
    ),
    oledBlack: pickBool(raw.oledBlack, base.oledBlack ?? false),
    accentColor: pickOptStr(raw.accentColor, base.accentColor),
    hapticsEnabled: pickBool(raw.hapticsEnabled, base.hapticsEnabled ?? true),
    compactList: pickBool(raw.compactList, base.compactList ?? false),
    foldTraceDefault: pickBool(raw.foldTraceDefault, base.foldTraceDefault ?? true),
    bootSplashEnabled: pickBool(raw.bootSplashEnabled, base.bootSplashEnabled ?? true),
    conversationWidth: pickEnum(
      raw.conversationWidth,
      ['narrow', 'default', 'wide', 'fill'] as const,
      base.conversationWidth ?? 'default'
    ),
    artifactWidth: pickEnum(
      raw.artifactWidth,
      ['default', 'wide', 'fill'] as const,
      base.artifactWidth ?? 'default'
    ),
    fontSize: pickEnum(raw.fontSize, ['sm', 'md', 'lg'] as const, base.fontSize ?? 'md'),
    verboseConversationSteps: pickBool(
      raw.verboseConversationSteps,
      base.verboseConversationSteps ?? false
    ),
    verbosity: pickEnum(raw.verbosity, ['low', 'medium', 'high'] as const, base.verbosity ?? 'medium'),
    showThinking: pickBool(raw.showThinking, base.showThinking ?? true),
    contextUsageIndicatorEnabled: pickBool(
      raw.contextUsageIndicatorEnabled,
      base.contextUsageIndicatorEnabled ?? true
    ),
    queuedMessageDeliveryStrategy: pickEnum(
      raw.queuedMessageDeliveryStrategy,
      ['queue', 'send_immediately'] as const,
      base.queuedMessageDeliveryStrategy ?? 'queue'
    ),
    sendMessageShortcut: pickEnum(
      raw.sendMessageShortcut,
      ['enter', 'modEnter'] as const,
      base.sendMessageShortcut ?? 'enter'
    ),
    enterToSendOnMobile: pickBool(raw.enterToSendOnMobile, base.enterToSendOnMobile ?? false),
    cascadeAutoExecutionPolicy: pickEnum(
      raw.cascadeAutoExecutionPolicy,
      [
        'eager',
        'sandbox',
        'auto',
        'off',
        'always-proceed',
        'request-review',
        'strict',
        'proceed-in-sandbox',
      ] as const,
      base.cascadeAutoExecutionPolicy ?? 'auto'
    ),
    enableTerminalSandbox: pickBool(raw.enableTerminalSandbox, base.enableTerminalSandbox ?? false),
    nonWorkspaceFileAccessPolicy: pickEnum(
      raw.nonWorkspaceFileAccessPolicy,
      ['ask', 'allow', 'deny'] as const,
      base.nonWorkspaceFileAccessPolicy ?? 'ask'
    ),
    internetAccessPolicy: pickEnum(
      raw.internetAccessPolicy,
      ['allow', 'ask', 'deny'] as const,
      base.internetAccessPolicy ?? 'allow'
    ),
    artifactReviewPolicy: pickEnum(
      raw.artifactReviewPolicy,
      ['manual', 'auto'] as const,
      base.artifactReviewPolicy ?? 'manual'
    ),
    ...(permissionGrants ? { permissionGrants } : {}),
    ...(autoCompactThreshold !== undefined ? { autoCompactThreshold } : {}),
    editorMode: pickEnum(raw.editorMode, ['default', 'vim'] as const, base.editorMode ?? 'default'),
    useAiCredits: pickBool(raw.useAiCredits, base.useAiCredits ?? false),
    enableTelemetry: pickBool(raw.enableTelemetry, base.enableTelemetry ?? false),
    shellSetupScript:
      typeof raw.shellSetupScript === 'string'
        ? raw.shellSetupScript
        : base.shellSetupScript ?? '',
    defaultLinkOpenTarget: pickEnum(
      raw.defaultLinkOpenTarget,
      ['preview', 'external'] as const,
      base.defaultLinkOpenTarget ?? 'preview'
    ),
    soundEnabled: pickBool(raw.soundEnabled, base.soundEnabled ?? true),
    soundVolume,
    hideAccountInfo: pickBool(raw.hideAccountInfo, base.hideAccountInfo ?? false),
    sortBy: pickEnum(
      raw.sortBy,
      ['last_updated', 'last_user_prompt', 'size', 'custom', 'device'] as const,
      base.sortBy ?? 'last_updated'
    ),
    groupBy: pickEnum(
      raw.groupBy,
      ['workspace', 'host', 'groupId', 'none'] as const,
      base.groupBy ?? 'none'
    ),
    sessionGroups:
      'sessionGroups' in raw
        ? normalizeStringList(raw.sessionGroups, base.sessionGroups ?? [])
        : [...(base.sessionGroups ?? [])],
    customSessionOrder:
      'customSessionOrder' in raw
        ? normalizeStringList(raw.customSessionOrder, base.customSessionOrder ?? [])
        : [...(base.customSessionOrder ?? [])],
  };
}

function cloneTrigger(trigger: AutomationTrigger): AutomationTrigger {
  return {
    ...trigger,
    ...(trigger.agentPermissions
      ? {
          agentPermissions: {
            ...(trigger.agentPermissions.workspaceUris
              ? { workspaceUris: [...trigger.agentPermissions.workspaceUris] }
              : {}),
            ...(trigger.agentPermissions.accessGrants
              ? { accessGrants: [...trigger.agentPermissions.accessGrants] }
              : {}),
          },
        }
      : {}),
    runs: Array.isArray(trigger.runs) ? trigger.runs.map((r: AutomationTriggerRun) => ({ ...r })) : undefined,
  };
}

export class MobileStore {
  readonly dataDir: string;
  private hostsPath: string;
  private metaPath: string;
  private authPath: string;
  private settingsPath: string;
  private vapidPath: string;
  private pushSubsPath: string;
  private deviceTokensPath: string;
  private feedbackPath: string;
  private triggersPath: string;
  private queuesPath: string;
  private sideQuestionsPath: string;
  private projectsPath: string;

  private token: string;
  private hosts: HostConfig[];
  private sessionMeta: Record<string, SessionMetaOverride>;
  private settings: MobileSettings;
  private pushSubscriptions: PushSubscriptionInput[];
  private deviceTokens: NativeDevicePushToken[];
  private feedbackBySession: Record<string, Record<string, StoredMessageFeedback>>;
  private triggers: AutomationTrigger[];
  private queuesBySession: Record<string, QueuedMessage[]>;
  private sideQuestionsBySession: Record<string, SideQuestionThread[]>;
  private projects: ProjectItem[];

  constructor(dataDir?: string) {
    this.dataDir = dataDir || process.env.DSH_MOBILE_DATA_DIR || path.join(os.homedir(), '.dsh-mobile');
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });

    this.hostsPath = path.join(this.dataDir, 'hosts.json');
    this.metaPath = path.join(this.dataDir, 'meta.json');
    this.authPath = path.join(this.dataDir, 'auth.json');
    this.settingsPath = path.join(this.dataDir, 'settings.json');
    this.vapidPath = path.join(this.dataDir, 'vapid.json');
    this.pushSubsPath = path.join(this.dataDir, 'push-subscriptions.json');
    this.deviceTokensPath = path.join(this.dataDir, 'device-tokens.json');
    this.feedbackPath = path.join(this.dataDir, 'feedback.json');
    this.triggersPath = path.join(this.dataDir, 'triggers.json');
    this.queuesPath = path.join(this.dataDir, 'queues.json');
    this.sideQuestionsPath = path.join(this.dataDir, 'side-questions.json');
    this.projectsPath = path.join(this.dataDir, 'projects.json');

    const auth = readJsonSafe<{ token?: string }>(this.authPath, {});
    if (auth.token && auth.token.length >= 24) {
      this.token = auth.token;
    } else {
      this.token = crypto.randomBytes(24).toString('base64url');
      writeJsonAtomic(this.authPath, { token: this.token }, 0o600);
    }

    const loadedHosts = readJsonSafe<HostConfig[] | null>(this.hostsPath, null);
    if (Array.isArray(loadedHosts) && loadedHosts.length > 0) {
      this.hosts = loadedHosts;
    } else {
      this.hosts = defaultHostsForCurrentMachine();
      writeJsonAtomic(this.hostsPath, this.hosts, 0o600);
    }

    this.sessionMeta = readJsonSafe<Record<string, SessionMetaOverride>>(this.metaPath, {});
    const loadedSettings = readJsonSafe<Partial<MobileSettings>>(this.settingsPath, {});
    this.settings = sanitizeSettings(loadedSettings, DEFAULT_SETTINGS);
    if (!fs.existsSync(this.settingsPath)) {
      writeJsonAtomic(this.settingsPath, this.settings, 0o600);
    }

    const loadedSubs = readJsonSafe<PushSubscriptionInput[]>(this.pushSubsPath, []);
    this.pushSubscriptions = Array.isArray(loadedSubs) ? loadedSubs : [];

    const loadedDevTokens = readJsonSafe<NativeDevicePushToken[]>(this.deviceTokensPath, []);
    this.deviceTokens = Array.isArray(loadedDevTokens) ? loadedDevTokens : [];

    const loadedFeedback = readJsonSafe<Record<string, Record<string, StoredMessageFeedback>>>(
      this.feedbackPath,
      {}
    );
    this.feedbackBySession =
      loadedFeedback && typeof loadedFeedback === 'object' && !Array.isArray(loadedFeedback)
        ? loadedFeedback
        : {};

    const loadedTriggers = readJsonSafe<AutomationTrigger[]>(this.triggersPath, []);
    this.triggers = Array.isArray(loadedTriggers)
      ? loadedTriggers.filter((t) => t && typeof t.id === 'string' && t.id.length > 0).map(cloneTrigger)
      : [];

    const loadedQueues = readJsonSafe<Record<string, QueuedMessage[]>>(this.queuesPath, {});
    this.queuesBySession =
      loadedQueues && typeof loadedQueues === 'object' && !Array.isArray(loadedQueues) ? loadedQueues : {};

    const loadedSideQs = readJsonSafe<Record<string, SideQuestionThread[]>>(this.sideQuestionsPath, {});
    this.sideQuestionsBySession =
      loadedSideQs && typeof loadedSideQs === 'object' && !Array.isArray(loadedSideQs) ? loadedSideQs : {};

    const loadedProjects = readJsonSafe<ProjectItem[]>(this.projectsPath, []);
    this.projects = Array.isArray(loadedProjects)
      ? loadedProjects.filter((p) => p && typeof p.id === 'string' && Array.isArray(p.folders))
      : [];
  }

  getToken(): string {
    return this.token;
  }

  rotateToken(): string {
    this.token = crypto.randomBytes(24).toString('base64url');
    writeJsonAtomic(this.authPath, { token: this.token }, 0o600);
    return this.token;
  }

  mintAuthTicket(opts?: AuthTicketOptions): { ticket: string; expiresAt: number } {
    const ttlSec = Math.max(5, Math.min(3600, Math.floor(opts?.ttlSec ?? 90)));
    const expiresAt = Date.now() + ttlSec * 1000;
    const payload = JSON.stringify({
      exp: expiresAt,
      scope: opts?.scope || 'asset',
      pfx: opts?.pathPrefix || '',
      nonce: crypto.randomBytes(8).toString('base64url'),
    });
    const payloadB64 = Buffer.from(payload, 'utf8').toString('base64url');
    const sig = crypto
      .createHmac('sha256', `ticket:${this.token}`)
      .update(payloadB64)
      .digest('base64url');
    return {
      ticket: `dsht1.${payloadB64}.${sig}`,
      expiresAt,
    };
  }

  verifyAuthTicket(ticket: string, reqPathname?: string): boolean {
    if (!ticket || (!ticket.startsWith('dsht1.') && !ticket.startsWith('agt1.'))) return false;
    const parts = ticket.split('.');
    if (parts.length !== 3) return false;
    const [, payloadB64, sig] = parts;
    const expectedSig = crypto
      .createHmac('sha256', `ticket:${this.token}`)
      .update(payloadB64)
      .digest('base64url');
    const a = Buffer.from(sig, 'utf8');
    const b = Buffer.from(expectedSig, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;

    try {
      const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
        exp?: number;
        pfx?: string;
      };
      if (typeof parsed.exp !== 'number' || Date.now() > parsed.exp) return false;
      if (parsed.pfx && reqPathname && !reqPathname.startsWith(parsed.pfx)) return false;
      return true;
    } catch {
      return false;
    }
  }

  getHosts(): HostConfig[] {
    return this.hosts.map((h) => ({ ...h, defaultWorkspaces: [...h.defaultWorkspaces] }));
  }

  getHost(id: string): HostConfig | undefined {
    return this.hosts.find((h) => h.id === id);
  }

  getLocalHost(): HostConfig | undefined {
    return this.hosts.find((h) => h.kind === 'local') ?? this.hosts[0];
  }

  upsertHost(host: HostConfig): HostConfig[] {
    const idx = this.hosts.findIndex((h) => h.id === host.id);
    if (idx >= 0) {
      this.hosts[idx] = host;
    } else {
      this.hosts.push(host);
    }
    writeJsonAtomic(this.hostsPath, this.hosts, 0o600);
    return this.getHosts();
  }

  deleteHost(hostId: string): HostConfig[] {
    this.hosts = this.hosts.filter((h) => !(h.id === hostId && h.kind !== 'local'));
    writeJsonAtomic(this.hostsPath, this.hosts, 0o600);
    return this.getHosts();
  }

  getSessionMeta(sessionId: string): SessionMetaOverride {
    return this.sessionMeta[sessionId] ?? {};
  }

  setSessionMeta(sessionId: string, patch: SessionMetaOverride): SessionMetaOverride {
    const next = { ...(this.sessionMeta[sessionId] ?? {}), ...patch };
    this.sessionMeta[sessionId] = next;
    writeJsonAtomic(this.metaPath, this.sessionMeta, 0o600);
    return next;
  }

  deleteSessionMeta(sessionId: string): void {
    if (sessionId in this.sessionMeta) {
      delete this.sessionMeta[sessionId];
      writeJsonAtomic(this.metaPath, this.sessionMeta, 0o600);
    }
  }

  // Persistent Queued Messages (CHAT-16)
  getAllSessionQueues(): Record<string, QueuedMessage[]> {
    const out: Record<string, QueuedMessage[]> = {};
    for (const [sid, list] of Object.entries(this.queuesBySession)) {
      if (Array.isArray(list) && list.length > 0) {
        out[sid] = list.map((q) => ({ ...q }));
      }
    }
    return out;
  }

  getSessionQueue(sessionId: string): QueuedMessage[] {
    const list = this.queuesBySession[sessionId];
    return Array.isArray(list) ? list.map((q) => ({ ...q })) : [];
  }

  setSessionQueue(sessionId: string, list: QueuedMessage[]): QueuedMessage[] {
    if (!list || list.length === 0) {
      if (sessionId in this.queuesBySession) {
        delete this.queuesBySession[sessionId];
        writeJsonAtomic(this.queuesPath, this.queuesBySession, 0o600);
      }
      return [];
    }
    this.queuesBySession[sessionId] = list.map((q) => ({ ...q }));
    writeJsonAtomic(this.queuesPath, this.queuesBySession, 0o600);
    return this.getSessionQueue(sessionId);
  }

  // Persistent Side Questions /btw (CHAT-29, PROTO-12)
  getAllSideQuestions(): Record<string, SideQuestionThread[]> {
    const out: Record<string, SideQuestionThread[]> = {};
    for (const [sid, list] of Object.entries(this.sideQuestionsBySession)) {
      if (Array.isArray(list) && list.length > 0) {
        out[sid] = list.map((t) => ({ ...t }));
      }
    }
    return out;
  }

  getSessionSideQuestions(sessionId: string): SideQuestionThread[] {
    const list = this.sideQuestionsBySession[sessionId];
    return Array.isArray(list) ? list.map((t) => ({ ...t })) : [];
  }

  setSessionSideQuestions(sessionId: string, list: SideQuestionThread[]): SideQuestionThread[] {
    if (!list || list.length === 0) {
      if (sessionId in this.sideQuestionsBySession) {
        delete this.sideQuestionsBySession[sessionId];
        writeJsonAtomic(this.sideQuestionsPath, this.sideQuestionsBySession, 0o600);
      }
      return [];
    }
    this.sideQuestionsBySession[sessionId] = list.map((t) => ({ ...t }));
    writeJsonAtomic(this.sideQuestionsPath, this.sideQuestionsBySession, 0o600);
    return this.getSessionSideQuestions(sessionId);
  }

  // Projects CRUD (CHAT-01)
  getProjects(hostId?: string): ProjectItem[] {
    const filtered = hostId ? this.projects.filter((p) => p.hostId === hostId) : this.projects;
    return filtered.map((p) => ({ ...p, folders: [...p.folders] }));
  }

  getProject(id: string): ProjectItem | undefined {
    const p = this.projects.find((item) => item.id === id);
    return p ? { ...p, folders: [...p.folders] } : undefined;
  }

  upsertProject(project: ProjectItem): ProjectItem {
    const cleanFolders = project.folders.map((f) => String(f).trim()).filter(Boolean);
    const copy: ProjectItem = {
      ...project,
      folders: cleanFolders,
      updatedAt: project.updatedAt || new Date().toISOString(),
    };
    const idx = this.projects.findIndex((p) => p.id === copy.id);
    if (idx >= 0) {
      this.projects[idx] = copy;
    } else {
      this.projects.unshift(copy);
    }
    writeJsonAtomic(this.projectsPath, this.projects, 0o600);
    return { ...copy, folders: [...copy.folders] };
  }

  deleteProject(id: string): boolean {
    const next = this.projects.filter((p) => p.id !== id);
    if (next.length === this.projects.length) return false;
    this.projects = next;
    writeJsonAtomic(this.projectsPath, this.projects, 0o600);
    return true;
  }

  getSettings(): MobileSettings {
    return {
      ...this.settings,
      sessionGroups: [...(this.settings.sessionGroups ?? [])],
      customSessionOrder: [...(this.settings.customSessionOrder ?? [])],
    };
  }

  updateSettings(patch: Partial<MobileSettings>): MobileSettings {
    this.settings = sanitizeSettings(patch, this.settings);
    writeJsonAtomic(this.settingsPath, this.settings, 0o600);
    return this.getSettings();
  }

  getSessionGroups(): string[] {
    return [...(this.settings.sessionGroups ?? [])];
  }

  addSessionGroup(name: string): string[] {
    const trimmed = name.trim();
    if (!trimmed) {
      throw new Error('Group name cannot be empty');
    }
    const current = this.settings.sessionGroups ?? [];
    if (!current.includes(trimmed)) {
      this.settings = {
        ...this.settings,
        sessionGroups: [...current, trimmed],
      };
      writeJsonAtomic(this.settingsPath, this.settings, 0o600);
    }
    return this.getSessionGroups();
  }

  deleteSessionGroup(name: string): string[] {
    const trimmed = name.trim();
    const current = this.settings.sessionGroups ?? [];
    const next = current.filter((g) => g !== trimmed);
    if (next.length !== current.length) {
      this.settings = {
        ...this.settings,
        sessionGroups: next,
      };
      writeJsonAtomic(this.settingsPath, this.settings, 0o600);
    }
    return this.getSessionGroups();
  }

  getSessionFeedback(sessionId: string): Record<string, StoredMessageFeedback> {
    const map = this.feedbackBySession[sessionId];
    if (!map) return {};
    const out: Record<string, StoredMessageFeedback> = {};
    for (const [mid, item] of Object.entries(map)) {
      out[mid] = {
        ...item,
        ...(item.reasons ? { reasons: [...item.reasons] } : {}),
      };
    }
    return out;
  }

  getSessionFeedbackRatings(sessionId: string): Record<string, 'positive' | 'negative'> {
    const map = this.feedbackBySession[sessionId];
    if (!map) return {};
    const out: Record<string, 'positive' | 'negative'> = {};
    for (const [mid, item] of Object.entries(map)) {
      out[mid] = item.rating;
    }
    return out;
  }

  setMessageFeedback(
    sessionId: string,
    messageId: string,
    feedback: MessageFeedback
  ): Record<string, StoredMessageFeedback> {
    if (!sessionId || !messageId) {
      throw new Error('sessionId and messageId are required');
    }
    if (feedback.rating !== 'positive' && feedback.rating !== 'negative') {
      throw new Error(`Invalid feedback rating: ${String(feedback.rating)}`);
    }
    const existing = this.feedbackBySession[sessionId] ?? {};
    const reasons = Array.isArray(feedback.reasons)
      ? feedback.reasons.filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
      : undefined;
    const comment = typeof feedback.comment === 'string' && feedback.comment.trim() ? feedback.comment : undefined;
    const entry: StoredMessageFeedback = {
      rating: feedback.rating,
      ...(reasons && reasons.length > 0 ? { reasons } : {}),
      ...(comment ? { comment } : {}),
      updatedAt: new Date().toISOString(),
    };
    this.feedbackBySession[sessionId] = {
      ...existing,
      [messageId]: entry,
    };
    writeJsonAtomic(this.feedbackPath, this.feedbackBySession, 0o600);
    return this.getSessionFeedback(sessionId);
  }

  clearMessageFeedback(sessionId: string, messageId: string): Record<string, StoredMessageFeedback> {
    const existing = this.feedbackBySession[sessionId];
    if (existing && messageId in existing) {
      delete existing[messageId];
      if (Object.keys(existing).length === 0) {
        delete this.feedbackBySession[sessionId];
      }
      writeJsonAtomic(this.feedbackPath, this.feedbackBySession, 0o600);
    }
    return this.getSessionFeedback(sessionId);
  }

  deleteSessionFeedback(sessionId: string): void {
    if (sessionId in this.feedbackBySession) {
      delete this.feedbackBySession[sessionId];
      writeJsonAtomic(this.feedbackPath, this.feedbackBySession, 0o600);
    }
  }

  getTriggers(): AutomationTrigger[] {
    return this.triggers.map(cloneTrigger);
  }

  getTrigger(id: string): AutomationTrigger | undefined {
    const found = this.triggers.find((t) => t.id === id);
    return found ? cloneTrigger(found) : undefined;
  }

  upsertTrigger(trigger: AutomationTrigger): AutomationTrigger {
    if (!trigger || typeof trigger.id !== 'string' || !trigger.id.trim()) {
      throw new Error('Trigger id is required');
    }
    const copy = cloneTrigger(trigger);
    const idx = this.triggers.findIndex((t) => t.id === copy.id);
    if (idx >= 0) {
      this.triggers[idx] = copy;
    } else {
      this.triggers.push(copy);
    }
    writeJsonAtomic(this.triggersPath, this.triggers, 0o600);
    return cloneTrigger(copy);
  }

  updateTrigger(id: string, patch: Partial<AutomationTrigger>): AutomationTrigger | null {
    const idx = this.triggers.findIndex((t) => t.id === id);
    if (idx < 0) return null;
    const merged: AutomationTrigger = cloneTrigger({
      ...this.triggers[idx],
      ...patch,
      id: this.triggers[idx].id,
    });
    this.triggers[idx] = merged;
    writeJsonAtomic(this.triggersPath, this.triggers, 0o600);
    return cloneTrigger(merged);
  }

  deleteTrigger(id: string): boolean {
    const next = this.triggers.filter((t) => t.id !== id);
    if (next.length === this.triggers.length) return false;
    this.triggers = next;
    writeJsonAtomic(this.triggersPath, this.triggers, 0o600);
    return true;
  }

  getVapidKeys(): VapidKeys | null {
    const loaded = readJsonSafe<Partial<VapidKeys> | null>(this.vapidPath, null);
    if (loaded && loaded.publicKey && loaded.privateKey) {
      return {
        publicKey: loaded.publicKey,
        privateKey: loaded.privateKey,
        subject: loaded.subject || 'mailto:dsh-mobile@localhost',
      };
    }
    return null;
  }

  saveVapidKeys(keys: VapidKeys): void {
    writeJsonAtomic(this.vapidPath, keys, 0o600);
  }

  getPushSubscriptions(): PushSubscriptionInput[] {
    return this.pushSubscriptions.map((s) => ({ ...s, keys: { ...s.keys } }));
  }

  upsertPushSubscription(sub: PushSubscriptionInput): PushSubscriptionInput[] {
    const idx = this.pushSubscriptions.findIndex((s) => s.endpoint === sub.endpoint);
    if (idx >= 0) {
      this.pushSubscriptions[idx] = sub;
    } else {
      this.pushSubscriptions.push(sub);
    }
    writeJsonAtomic(this.pushSubsPath, this.pushSubscriptions, 0o600);
    return this.getPushSubscriptions();
  }

  removePushSubscription(endpoint: string): PushSubscriptionInput[] {
    this.pushSubscriptions = this.pushSubscriptions.filter((s) => s.endpoint !== endpoint);
    writeJsonAtomic(this.pushSubsPath, this.pushSubscriptions, 0o600);
    return this.getPushSubscriptions();
  }

  getDeviceTokens(): NativeDevicePushToken[] {
    return this.deviceTokens.map((d) => ({ ...d }));
  }

  upsertDeviceToken(tokenInput: NativeDevicePushToken): NativeDevicePushToken[] {
    const entry: NativeDevicePushToken = {
      ...tokenInput,
      registeredAt: tokenInput.registeredAt || new Date().toISOString(),
    };
    const idx = this.deviceTokens.findIndex((d) => d.token === entry.token);
    if (idx >= 0) {
      this.deviceTokens[idx] = entry;
    } else {
      this.deviceTokens.push(entry);
    }
    writeJsonAtomic(this.deviceTokensPath, this.deviceTokens, 0o600);
    return this.getDeviceTokens();
  }

  removeDeviceToken(token: string): NativeDevicePushToken[] {
    this.deviceTokens = this.deviceTokens.filter((d) => d.token !== token);
    writeJsonAtomic(this.deviceTokensPath, this.deviceTokens, 0o600);
    return this.getDeviceTokens();
  }
}
