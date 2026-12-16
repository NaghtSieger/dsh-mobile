import type {
  AccountInfo,
  AgentPresetDocument,
  AgentPresetEntry,
  ArtifactRevision,
  ArtifactSummary,
  AskQuestionAnswer,
  AuthTicketResponse,
  AutomationTrigger,
  BgTaskItem,
  BootstrapPayload,
  ChangelogEntry,
  ChatMessage,
  CliVersionInfo,
  CloneWorkspaceRequest,
  CloneWorkspaceResult,
  CodeSearchMatch,
  ConnectionConfig,
  CreateSessionRequest,
  CredentialSlotInfo,
  CustomAgentItem,
  DiagnosticsInfo,
  DshPairRequest,
  DshPairResult,
  DshScheduleDelivery,
  DshSettingsNamespaceView,
  FeedItem,
  FileAttachment,
  FileContentResult,
  FileTreeEntry,
  ForkSessionRequest,
  GitBranchInfo,
  GitCommitDetail,
  GitCommitInfo,
  GitDiffResult,
  GitStatusResult,
  HookItem,
  HostConfig,
  HostRuntimeState,
  ImageAttachment,
  LlmDiscoveredModel,
  LlmProviderInfo,
  MarketplaceCatalogResult,
  McpAppEntrypoint,
  McpAppToolCallResult,
  McpAppUiResource,
  McpResourceContext,
  McpServerInfo,
  MentionItem,
  MobileSettings,
  ModelInfo,
  PairInfo,
  PermissionPresetOption,
  PluginAccountInfo,
  PluginInfo,
  PluginVariableSpec,
  ProjectItem,
  PushSubscriptionInput,
  QueuedMessage,
  ResolveApprovalRequest,
  RuleItem,
  SendPromptRequest,
  SessionSearchMatch,
  SideQuestionThread,
  SkillItem,
  SlashCommandItem,
  SshConfigHostEntry,
  SubagentTreeState,
  SwarmState,
  TerminalTab,
  UnifiedSession,
  UpdateSessionRequest,
  UsageInfo,
  WorkflowItem,
} from './types';

export class ApiError extends Error {
  status: number;
  data?: unknown;

  constructor(message: string, status: number, data?: unknown) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

export class DshApiClient {
  private serverUrl = '';
  private token = '';
  private cachedMediaTicket: { ticket: string; expiresAtMs: number } | null = null;

  configure(cfg: ConnectionConfig) {
    this.serverUrl = cfg.serverUrl.replace(/\/+$/, '');
    this.token = cfg.token.trim();
    this.cachedMediaTicket = null;
  }

  getConfig(): ConnectionConfig {
    return { serverUrl: this.serverUrl, token: this.token };
  }

  getServerUrl(): string {
    return this.serverUrl;
  }

  getToken(): string {
    return this.token;
  }

  private url(path: string): string {
    return `${this.serverUrl}${path}`;
  }

  getArtifactRawUrl(sessionId: string, name: string, ticket?: string): string {
    const qs = new URLSearchParams({ raw: '1' });
    if (ticket) qs.set('ticket', ticket);
    else if (this.cachedMediaTicket && Date.now() < this.cachedMediaTicket.expiresAtMs - 10_000) {
      qs.set('ticket', this.cachedMediaTicket.ticket);
    } else if (this.token) {
      qs.set('token', this.token);
    }
    return this.url(
      `/api/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(name)}?${qs.toString()}`,
    );
  }

  getMediaUrl(hostId: string, filePath: string, ticket?: string): string {
    const qs = new URLSearchParams({ hostId, path: filePath });
    if (ticket) qs.set('ticket', ticket);
    else if (this.cachedMediaTicket && Date.now() < this.cachedMediaTicket.expiresAtMs - 10_000) {
      qs.set('ticket', this.cachedMediaTicket.ticket);
    } else if (this.token) {
      qs.set('token', this.token);
    }
    return this.url(`/api/media?${qs.toString()}`);
  }

  getWorkspaceDownloadUrl(hostId: string, workspace: string, relPath: string, ticket?: string): string {
    const qs = new URLSearchParams({ hostId, workspace, path: relPath });
    if (ticket) qs.set('ticket', ticket);
    else if (this.cachedMediaTicket && Date.now() < this.cachedMediaTicket.expiresAtMs - 10_000) {
      qs.set('ticket', this.cachedMediaTicket.ticket);
    } else if (this.token) {
      qs.set('token', this.token);
    }
    return this.url(`/api/workspace/download?${qs.toString()}`);
  }

  getPreviewProxyUrl(hostId: string, port: number, subPath = '/', ticket?: string): string {
    const cleanSub = subPath.startsWith('/') ? subPath : `/${subPath}`;
    // Parse subPath so existing query params and #hash survive (never append `?ticket=` blindly).
    let parsed: URL;
    try {
      parsed = new URL(cleanSub, 'http://local');
    } catch {
      parsed = new URL('/', 'http://local');
    }
    const authTicket =
      ticket ||
      (this.cachedMediaTicket && Date.now() < this.cachedMediaTicket.expiresAtMs - 10_000
        ? this.cachedMediaTicket.ticket
        : undefined);
    if (authTicket) {
      parsed.searchParams.delete('token');
      parsed.searchParams.set('ticket', authTicket);
    } else if (this.token && !parsed.searchParams.has('ticket') && !parsed.searchParams.has('token')) {
      parsed.searchParams.set('token', this.token);
    }
    return this.url(
      `/api/preview-proxy/${encodeURIComponent(hostId)}/${Math.floor(port)}${parsed.pathname}${parsed.search}${parsed.hash}`,
    );
  }

  getOfficeRenderUrl(sessionId: string, filePath: string, ticket?: string): string {
    const qs = new URLSearchParams({ sessionId, path: filePath });
    if (ticket) qs.set('ticket', ticket);
    else if (this.cachedMediaTicket && Date.now() < this.cachedMediaTicket.expiresAtMs - 10_000) {
      qs.set('ticket', this.cachedMediaTicket.ticket);
    } else if (this.token) {
      qs.set('token', this.token);
    }
    return this.url(`/api/workspace/office-render?${qs.toString()}`);
  }

  getSessionExportZipUrl(sessionId: string, includeDescendants = false, ticket?: string): string {
    const qs = new URLSearchParams({ format: 'zip' });
    if (includeDescendants) qs.set('includeDescendants', '1');
    if (ticket) qs.set('ticket', ticket);
    else if (this.cachedMediaTicket && Date.now() < this.cachedMediaTicket.expiresAtMs - 10_000) {
      qs.set('ticket', this.cachedMediaTicket.ticket);
    } else if (this.token) {
      qs.set('token', this.token);
    }
    return this.url(`/api/sessions/${encodeURIComponent(sessionId)}/export?${qs.toString()}`);
  }

  private async request<T>(path: string, init: RequestInit = {}, timeoutMs = 15000): Promise<T> {
    const headers = new Headers(init.headers || {});
    if (this.token) {
      headers.set('Authorization', `Bearer ${this.token}`);
    }
    const isBinaryOrMultipart =
      (typeof FormData !== 'undefined' && init.body instanceof FormData) ||
      (typeof Blob !== 'undefined' && init.body instanceof Blob) ||
      init.body instanceof ArrayBuffer ||
      ArrayBuffer.isView(init.body);
    if (init.body && !isBinaryOrMultipart && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }

    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    try {
      res = await fetch(this.url(path), {
        ...init,
        headers,
        credentials: 'omit',
        signal: init.signal || controller.signal,
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw new ApiError('请求超时，请检查网络连接或服务端状态', 408);
      }
      throw err;
    } finally {
      window.clearTimeout(timer);
    }

    const contentType = res.headers.get('content-type') || '';
    const text = await res.text();
    let json: unknown = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = text;
      }
    }

    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      if (json && typeof json === 'object' && 'error' in json && (json as { error: unknown }).error) {
        msg = String((json as { error: unknown }).error);
      } else if (typeof json === 'string' && json.trim() && !/^\s*<!doctype|^\s*<html/i.test(json)) {
        msg = json.trim().slice(0, 180);
      }
      throw new ApiError(msg, res.status, json);
    }

    if (
      path.startsWith('/api/') &&
      (contentType.includes('text/html') || (typeof json === 'string' && /^\s*<!doctype|^\s*<html/i.test(json)))
    ) {
      throw new ApiError('服务端地址未配置或未指向 ENDLINK 服务端', 404);
    }

    return json as T;
  }

  // ==================== HEALTH, AUTH TICKETS & BOOTSTRAP ====================
  async health(): Promise<{ ok: boolean; version?: string }> {
    return this.request('/api/health');
  }

  async mintAuthTicket(opts?: {
    scope?: 'ws' | 'media' | 'preview' | 'api';
    pathPrefix?: string;
    ttlSec?: number;
    setCookie?: boolean;
  }): Promise<AuthTicketResponse> {
    const res = await this.request<AuthTicketResponse>('/api/auth/ticket', {
      method: 'POST',
      body: JSON.stringify(opts || {}),
    });
    if (!opts?.pathPrefix && (!opts?.scope || opts.scope === 'api' || opts.scope === 'media')) {
      const expMs = Date.parse(res.expiresAt);
      if (!Number.isNaN(expMs)) {
        this.cachedMediaTicket = { ticket: res.ticket, expiresAtMs: expMs };
      }
    }
    return res;
  }

  async ensureShortLivedTicket(scope: 'ws' | 'media' | 'preview' | 'api' = 'api'): Promise<string | null> {
    if (!this.token) return null;
    if (scope === 'media' && this.cachedMediaTicket && Date.now() < this.cachedMediaTicket.expiresAtMs - 10_000) {
      return this.cachedMediaTicket.ticket;
    }
    try {
      const minted = await this.mintAuthTicket({ scope, ttlSec: scope === 'preview' ? 300 : 120 });
      return minted.ticket;
    } catch {
      return null;
    }
  }

  async bootstrap(): Promise<BootstrapPayload> {
    return this.request<BootstrapPayload>('/api/bootstrap');
  }

  // ==================== HOSTS, SSH CONFIG, REMOTE CONTROL & HOST CONFIG ====================
  async addHost(
    host: Partial<HostConfig> & { name: string },
  ): Promise<{ host?: HostConfig; hosts?: HostConfig[]; hostStates?: HostRuntimeState[] }> {
    return this.request('/api/hosts', {
      method: 'POST',
      body: JSON.stringify(host),
    });
  }

  async updateHost(
    id: string,
    patch: Partial<HostConfig>,
  ): Promise<{ host?: HostConfig; hosts?: HostConfig[]; hostStates?: HostRuntimeState[] }> {
    return this.request(`/api/hosts/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  }

  async deleteHost(id: string): Promise<{ hosts?: HostConfig[]; hostStates?: HostRuntimeState[] }> {
    return this.request(`/api/hosts/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  async probeHosts(hostId?: string): Promise<HostRuntimeState[]> {
    const res = await this.request<{ hostStates?: HostRuntimeState[] } | HostRuntimeState[]>('/api/hosts/probe', {
      method: 'POST',
      body: JSON.stringify(hostId ? { hostId } : {}),
    });
    return Array.isArray(res) ? res : res.hostStates || [];
  }

  async pairHost(
    body: DshPairRequest,
  ): Promise<DshPairResult & { hosts?: HostConfig[]; hostStates?: HostRuntimeState[] }> {
    return this.request('/api/hosts/pair', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  async tryTailscaleAuth(): Promise<{ ok: boolean; token?: string; user?: string } | null> {
    try {
      const serverUrl = this.getConfig().serverUrl;
      const base = serverUrl ? serverUrl.replace(/\/+$/, '') : '';
      const res = await fetch(`${base}/api/auth/tailscale`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
        credentials: 'omit',
      });
      if (!res.ok) return null;
      return (await res.json()) as { ok: boolean; token?: string; user?: string };
    } catch {
      return null;
    }
  }

  async pairPeerWithAutoAuth(
    body: DshPairRequest,
  ): Promise<DshPairResult & { token?: string; hosts?: HostConfig[]; hostStates?: HostRuntimeState[]; error?: string }> {
    return this.request('/api/auth/pair-peer', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  async reconnectHost(id: string): Promise<{ ok: boolean; state?: HostRuntimeState; hostStates?: HostRuntimeState[] }> {
    return this.request(`/api/hosts/${encodeURIComponent(id)}/reconnect`, { method: 'POST' });
  }

  async restartHostAcp(id: string): Promise<void> {
    await this.reconnectHost(id);
  }

  async listSshConfigHosts(): Promise<SshConfigHostEntry[]> {
    const res = await this.request<{ hosts?: SshConfigHostEntry[] }>('/api/hosts/ssh-config');
    return res.hosts || [];
  }

  async cloneWorkspace(body: CloneWorkspaceRequest): Promise<CloneWorkspaceResult> {
    return this.request<CloneWorkspaceResult>(
      '/api/workspace/clone',
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
      120_000,
    );
  }

  async getHostSettings(hostId: string): Promise<DshSettingsNamespaceView[]> {
    const res = await this.request<{ namespaces?: DshSettingsNamespaceView[] }>(
      `/api/hosts/${encodeURIComponent(hostId)}/settings`,
    );
    return res.namespaces || [];
  }

  async updateHostSettings(
    hostId: string,
    ns: string,
    patch: Record<string, unknown>,
    expectedRevision?: number,
  ): Promise<DshSettingsNamespaceView[]> {
    const res = await this.request<{ namespaces?: DshSettingsNamespaceView[] }>(
      `/api/hosts/${encodeURIComponent(hostId)}/settings`,
      {
        method: 'PATCH',
        body: JSON.stringify({ ns, patch, ...(expectedRevision !== undefined ? { expectedRevision } : {}) }),
      },
    );
    return res.namespaces || [];
  }

  async listProviders(hostId?: string): Promise<LlmProviderInfo[]> {
    const qs = hostId ? `?hostId=${encodeURIComponent(hostId)}` : '';
    const res = await this.request<{ providers?: LlmProviderInfo[] }>(`/api/providers${qs}`);
    return res.providers || [];
  }

  async discoverModels(
    hostId: string,
    settingsNs: string,
    request: Record<string, unknown>,
  ): Promise<LlmDiscoveredModel[]> {
    const res = await this.request<{ models?: LlmDiscoveredModel[] }>('/api/providers/discover', {
      method: 'POST',
      body: JSON.stringify({ hostId, settingsNs, request }),
    });
    return res.models || [];
  }

  async getCredentials(hostId: string, refs: string[]): Promise<CredentialSlotInfo[]> {
    const qs = new URLSearchParams({ hostId, refs: refs.join(',') });
    const res = await this.request<{ credentials?: CredentialSlotInfo[] }>(`/api/credentials?${qs.toString()}`);
    return res.credentials || [];
  }

  async setCredential(hostId: string, ref: string, value: string): Promise<{ ok: boolean }> {
    return this.request('/api/credentials', {
      method: 'PUT',
      body: JSON.stringify({ hostId, ref, value }),
    });
  }

  async unsetCredential(hostId: string, ref: string): Promise<{ ok: boolean }> {
    return this.request('/api/credentials', {
      method: 'DELETE',
      body: JSON.stringify({ hostId, ref }),
    });
  }

  async getAgentPresets(hostId?: string): Promise<AgentPresetEntry[]> {
    const qs = hostId ? `?hostId=${encodeURIComponent(hostId)}` : '';
    const res = await this.request<{ presets?: AgentPresetEntry[] }>(`/api/agent-presets${qs}`);
    return res.presets || [];
  }

  async readAgentPreset(presetId: string, hostId?: string): Promise<AgentPresetDocument | null> {
    const qs = hostId ? `?hostId=${encodeURIComponent(hostId)}` : '';
    const res = await this.request<{ preset?: AgentPresetDocument }>(
      `/api/agent-presets/${encodeURIComponent(presetId)}${qs}`,
    );
    return res.preset ?? null;
  }

  async getPermissionPresets(hostId?: string): Promise<PermissionPresetOption[]> {
    const qs = hostId ? `?hostId=${encodeURIComponent(hostId)}` : '';
    const res = await this.request<{ presets?: PermissionPresetOption[] }>(`/api/permission-presets${qs}`);
    return res.presets || [];
  }

  async getVersionChangelog(
    hostId?: string,
  ): Promise<{ version: CliVersionInfo; entries: ChangelogEntry[] }> {
    const qs = hostId ? `?hostId=${encodeURIComponent(hostId)}` : '';
    return this.request(`/api/changelog${qs}`);
  }

  async updateHostCli(hostId: string): Promise<{ ok: boolean; output: string; version?: CliVersionInfo }> {
    return this.request(
      `/api/hosts/${encodeURIComponent(hostId)}/update-cli`,
      { method: 'POST' },
      120_000,
    );
  }

  async triggerHostAuthLogin(
    hostId: string,
    action: 'login' | 'logout' | 'status' = 'login',
  ): Promise<{ ok: boolean; authUrl?: string; output?: string; account?: AccountInfo | null }> {
    return this.request(
      `/api/hosts/${encodeURIComponent(hostId)}/auth`,
      {
        method: 'POST',
        body: JSON.stringify({ action }),
      },
      30_000,
    );
  }

  // ==================== PROJECTS ====================
  async listProjects(hostId?: string): Promise<ProjectItem[]> {
    const qs = hostId ? `?hostId=${encodeURIComponent(hostId)}` : '';
    const res = await this.request<{ projects?: ProjectItem[] }>(`/api/projects${qs}`);
    return res.projects || [];
  }

  async saveProject(
    project: Partial<ProjectItem> & { name: string; folders: string[]; hostId?: string },
  ): Promise<{ project: ProjectItem; projects: ProjectItem[] }> {
    return this.request('/api/projects', {
      method: 'POST',
      body: JSON.stringify(project),
    });
  }

  async deleteProject(id: string): Promise<ProjectItem[]> {
    const res = await this.request<{ projects?: ProjectItem[] }>(
      `/api/projects/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    );
    return res.projects || [];
  }

  async reorderWorkspaces(body: {
    hostId?: string;
    kind: 'workspace' | 'session';
    workspaceId: string;
    beforeWorkspaceId?: string | null;
    sessionId?: string;
    beforeSessionId?: string | null;
  }): Promise<{ ok: boolean }> {
    return this.request('/api/workspaces/reorder', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  // ==================== SESSIONS, SEARCH, FEEDS & GROUPS ====================
  async searchSessions(q: string, hostId?: string, limit = 30): Promise<SessionSearchMatch[]> {
    const qs = new URLSearchParams({ q, limit: String(limit) });
    if (hostId && hostId !== 'all') qs.set('hostId', hostId);
    const res = await this.request<{ matches?: SessionSearchMatch[] }>(
      `/api/sessions/search?${qs.toString()}`,
    );
    return res.matches || [];
  }

  async refreshSessions(): Promise<UnifiedSession[]> {
    const res = await this.request<{ sessions?: UnifiedSession[] } | UnifiedSession[]>('/api/sessions/refresh', {
      method: 'POST',
    });
    return Array.isArray(res) ? res : res.sessions || [];
  }

  async getFeeds(): Promise<FeedItem[]> {
    const res = await this.request<{ items?: FeedItem[] }>('/api/feeds');
    return res.items || [];
  }

  async markAllRead(hostId?: string): Promise<{ updatedIds: string[]; sessions: UnifiedSession[] }> {
    return this.request('/api/sessions/mark-all-read', {
      method: 'POST',
      body: JSON.stringify(hostId ? { hostId } : {}),
    });
  }

  async getGroups(): Promise<string[]> {
    const res = await this.request<{ groups?: string[] }>('/api/groups');
    return res.groups || [];
  }

  async createGroup(name: string): Promise<string[]> {
    const res = await this.request<{ groups?: string[] }>('/api/groups', {
      method: 'POST',
      body: JSON.stringify({ name }),
    });
    return res.groups || [];
  }

  async deleteGroup(name: string): Promise<string[]> {
    const res = await this.request<{ groups?: string[] }>(`/api/groups/${encodeURIComponent(name)}`, {
      method: 'DELETE',
    });
    return res.groups || [];
  }

  async createSession(body: CreateSessionRequest): Promise<UnifiedSession> {
    const res = await this.request<{ session?: UnifiedSession } & Partial<UnifiedSession>>('/api/sessions', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    return (res.session || res) as UnifiedSession;
  }

  async getSession(id: string): Promise<UnifiedSession> {
    const res = await this.request<{ session?: UnifiedSession } & Partial<UnifiedSession>>(
      `/api/sessions/${encodeURIComponent(id)}`,
    );
    return (res.session || res) as UnifiedSession;
  }

  async getSessionMessagesPage(
    id: string,
    offset = 0,
    limit = 50,
    opts?: { beforeSeq?: number; beforeStepIndex?: number; resolveFull?: boolean; maxMessages?: number },
  ): Promise<{ messages: ChatMessage[]; total: number; hasMore: boolean; nextBeforeSeq?: number }> {
    const qs = new URLSearchParams({ offset: String(offset), limit: String(limit) });
    if (typeof opts?.beforeSeq === 'number' && Number.isFinite(opts.beforeSeq)) {
      qs.set('beforeSeq', String(Math.floor(opts.beforeSeq)));
    }
    if (typeof opts?.maxMessages === 'number' && Number.isFinite(opts.maxMessages)) {
      qs.set('maxMessages', String(Math.floor(opts.maxMessages)));
    }
    if (typeof opts?.beforeStepIndex === 'number') {
      qs.set('beforeStepIndex', String(opts.beforeStepIndex));
    }
    if (opts?.resolveFull) {
      qs.set('resolveFull', '1');
    }
    const res = await this.request<{
      messages?: ChatMessage[];
      total?: number;
      hasMore?: boolean;
      nextBeforeSeq?: number;
    }>(`/api/sessions/${encodeURIComponent(id)}/messages?${qs.toString()}`);
    const messages = Array.isArray(res.messages) ? res.messages : [];
    return {
      messages,
      total: typeof res.total === 'number' ? res.total : messages.length,
      hasMore: Boolean(res.hasMore),
      ...(typeof res.nextBeforeSeq === 'number' ? { nextBeforeSeq: res.nextBeforeSeq } : {}),
    };
  }

  async getFullTranscriptStep(
    id: string,
    stepIndex: number,
  ): Promise<{ stepIndex: number; content: string; found: boolean }> {
    return this.request(
      `/api/sessions/${encodeURIComponent(id)}/steps/${Math.floor(stepIndex)}/full`,
    );
  }

  async exportSession(
    id: string,
    format: 'md' | 'json' = 'md',
  ): Promise<{ filename: string; mimeType: string; content: string }> {
    return this.request(`/api/sessions/${encodeURIComponent(id)}/export?format=${format}`);
  }

  async updateSession(id: string, body: UpdateSessionRequest): Promise<UnifiedSession> {
    const res = await this.request<{ session?: UnifiedSession } & Partial<UnifiedSession>>(
      `/api/sessions/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(body),
      },
    );
    return (res.session || res) as UnifiedSession;
  }

  async deleteSession(id: string, opts?: { archiveOnly?: boolean }): Promise<void> {
    const qs = opts?.archiveOnly ? '?archive=1' : '';
    await this.request(`/api/sessions/${encodeURIComponent(id)}${qs}`, { method: 'DELETE' });
  }

  async sendPrompt(
    id: string,
    body: SendPromptRequest,
  ): Promise<{
    session?: UnifiedSession;
    continuedFrom?: string;
    continuedInPlace?: boolean;
    branched?: boolean;
    engine?: 'acp' | 'ls';
  }> {
    return this.request(
      `/api/sessions/${encodeURIComponent(id)}/prompt`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
      30_000,
    );
  }

  async markSessionRead(id: string): Promise<UnifiedSession> {
    const res = await this.request<{ session?: UnifiedSession } & Partial<UnifiedSession>>(
      `/api/sessions/${encodeURIComponent(id)}/read`,
      { method: 'POST' },
    );
    return (res.session || res) as UnifiedSession;
  }

  async cancelSession(id: string): Promise<void> {
    await this.request(`/api/sessions/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
  }

  async forkSession(id: string, body: ForkSessionRequest = {}): Promise<UnifiedSession> {
    const res = await this.request<{ session?: UnifiedSession } & Partial<UnifiedSession>>(
      `/api/sessions/${encodeURIComponent(id)}/fork`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
      30_000,
    );
    return (res.session || res) as UnifiedSession;
  }

  // ==================== QUEUE, /BTW, ASK_QUESTION, FEEDBACK, RETRY/EDIT/REVERT, SWARM & TASKS ====================
  async getQueue(id: string): Promise<QueuedMessage[]> {
    const res = await this.request<{ queuedMessages?: QueuedMessage[] }>(
      `/api/sessions/${encodeURIComponent(id)}/queue`,
    );
    return res.queuedMessages || [];
  }

  async enqueuePrompt(
    id: string,
    body: {
      text: string;
      images?: ImageAttachment[];
      attachments?: FileAttachment[];
      mcpContexts?: McpResourceContext[];
    },
  ): Promise<QueuedMessage[]> {
    const res = await this.request<{ queuedMessages?: QueuedMessage[] }>(
      `/api/sessions/${encodeURIComponent(id)}/queue`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    );
    return res.queuedMessages || [];
  }

  async updateQueuedPrompt(
    id: string,
    qid: string,
    text: string,
    extra?: { images?: ImageAttachment[]; attachments?: FileAttachment[] },
  ): Promise<QueuedMessage[]> {
    const res = await this.request<{ queuedMessages?: QueuedMessage[] }>(
      `/api/sessions/${encodeURIComponent(id)}/queue/${encodeURIComponent(qid)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ text, ...(extra || {}) }),
      },
    );
    return res.queuedMessages || [];
  }

  async reorderQueuedPrompts(id: string, orderedIds: string[]): Promise<QueuedMessage[]> {
    const res = await this.request<{ queuedMessages?: QueuedMessage[] }>(
      `/api/sessions/${encodeURIComponent(id)}/queue/reorder`,
      {
        method: 'POST',
        body: JSON.stringify({ orderedIds }),
      },
    );
    return res.queuedMessages || [];
  }

  async deleteQueuedPrompt(id: string, qid: string): Promise<QueuedMessage[]> {
    const res = await this.request<{ queuedMessages?: QueuedMessage[] }>(
      `/api/sessions/${encodeURIComponent(id)}/queue/${encodeURIComponent(qid)}`,
      { method: 'DELETE' },
    );
    return res.queuedMessages || [];
  }

  async steerQueuedPrompt(id: string, qid: string): Promise<QueuedMessage[]> {
    const res = await this.request<{ queuedMessages?: QueuedMessage[] }>(
      `/api/sessions/${encodeURIComponent(id)}/queue/${encodeURIComponent(qid)}/steer`,
      { method: 'POST' },
    );
    return res.queuedMessages || [];
  }

  async getSessionCommands(id: string): Promise<SlashCommandItem[]> {
    const res = await this.request<{ commands?: SlashCommandItem[] }>(
      `/api/sessions/${encodeURIComponent(id)}/commands`,
    );
    return res.commands || [];
  }

  async mutateGoal(
    id: string,
    verb: 'create' | 'edit' | 'pause' | 'resume' | 'complete' | 'clear',
    body: { objective?: string; maxGoalRounds?: number; goalId?: string; revision?: number } = {},
  ): Promise<{ ok: boolean; session?: UnifiedSession }> {
    return this.request(`/api/sessions/${encodeURIComponent(id)}/goals/${verb}`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  async submitA2uiAnswer(
    id: string,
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
  ): Promise<{ ok: boolean }> {
    return this.request(`/api/sessions/${encodeURIComponent(id)}/a2ui-answer`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  async getSubagents(id: string): Promise<SubagentTreeState> {
    const res = await this.request<{ subagents: SubagentTreeState }>(
      `/api/sessions/${encodeURIComponent(id)}/subagents`,
    );
    return res.subagents;
  }

  async promptSubagent(id: string, childSessionId: string, message: string): Promise<{ ok: boolean }> {
    return this.request(
      `/api/sessions/${encodeURIComponent(id)}/subagents/${encodeURIComponent(childSessionId)}/prompt`,
      {
        method: 'POST',
        body: JSON.stringify({ message }),
      },
    );
  }

  async interruptSubagent(id: string, childSessionId: string): Promise<{ ok: boolean }> {
    return this.request(
      `/api/sessions/${encodeURIComponent(id)}/subagents/${encodeURIComponent(childSessionId)}/interrupt`,
      { method: 'POST' },
    );
  }

  async selectSubagentModel(
    id: string,
    childSessionId: string,
    provider: string,
    model: string,
    reasoningEffort?: string,
  ): Promise<{ ok: boolean }> {
    return this.request(
      `/api/sessions/${encodeURIComponent(id)}/subagents/${encodeURIComponent(childSessionId)}/model`,
      {
        method: 'POST',
        body: JSON.stringify({ provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) }),
      },
    );
  }

  async askSideQuestion(
    id: string,
    body: { question: string; anchorMessageId?: string; anchorQuote?: string; threadId?: string },
  ): Promise<SideQuestionThread> {
    const res = await this.request<{ thread: SideQuestionThread }>(
      `/api/sessions/${encodeURIComponent(id)}/side-questions`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
      60_000,
    );
    return res.thread;
  }

  async cancelSideQuestion(id: string, tid: string): Promise<SideQuestionThread | undefined> {
    const res = await this.request<{ ok: boolean; thread?: SideQuestionThread }>(
      `/api/sessions/${encodeURIComponent(id)}/side-questions/${encodeURIComponent(tid)}/cancel`,
      { method: 'POST' },
    );
    return res.thread;
  }

  async deleteSideQuestion(id: string, tid: string): Promise<void> {
    await this.request(`/api/sessions/${encodeURIComponent(id)}/side-questions/${encodeURIComponent(tid)}`, {
      method: 'DELETE',
    });
  }

  async submitAskQuestion(
    id: string,
    qid: string,
    body: {
      selectedIds?: string[];
      writeInText?: string;
      answers?: AskQuestionAnswer[];
      action: 'submit' | 'dismiss';
    },
  ): Promise<UnifiedSession> {
    const res = await this.request<{ session: UnifiedSession }>(
      `/api/sessions/${encodeURIComponent(id)}/ask-question/${encodeURIComponent(qid)}`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    );
    return res.session;
  }

  async submitFeedback(
    id: string,
    body: {
      messageId: string;
      rating: 'positive' | 'negative' | null;
      reasons?: string[];
      comment?: string;
    },
  ): Promise<UnifiedSession> {
    const res = await this.request<{ session: UnifiedSession }>(`/api/sessions/${encodeURIComponent(id)}/feedback`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
    return res.session;
  }

  async retryMessage(
    id: string,
    messageId: string,
    opts?: { revertWorkspace?: boolean },
  ): Promise<UnifiedSession> {
    const res = await this.request<{ session: UnifiedSession }>(`/api/sessions/${encodeURIComponent(id)}/retry`, {
      method: 'POST',
      body: JSON.stringify({ messageId, ...(opts || {}) }),
    });
    return res.session;
  }

  async editMessage(
    id: string,
    messageId: string,
    text: string,
    extra?: {
      images?: ImageAttachment[];
      attachments?: FileAttachment[];
      revertWorkspace?: boolean;
    },
  ): Promise<UnifiedSession> {
    const res = await this.request<{ session: UnifiedSession }>(`/api/sessions/${encodeURIComponent(id)}/edit`, {
      method: 'POST',
      body: JSON.stringify({ messageId, text, ...(extra || {}) }),
    });
    return res.session;
  }

  async revertToTurn(
    id: string,
    turnIndex: number,
    revertWorkspace = false,
  ): Promise<{ session: UnifiedSession; revertedVia: 'ls' | 'acp_replay' }> {
    return this.request(`/api/sessions/${encodeURIComponent(id)}/revert`, {
      method: 'POST',
      body: JSON.stringify({ turnIndex, revertWorkspace }),
    });
  }

  async getSessionSwarm(id: string): Promise<SwarmState | null> {
    const res = await this.request<{ swarm?: SwarmState | null }>(
      `/api/sessions/${encodeURIComponent(id)}/swarm`,
    );
    return res.swarm ?? null;
  }

  async getSessionTasks(id: string): Promise<BgTaskItem[]> {
    const res = await this.request<{ tasks?: BgTaskItem[] }>(
      `/api/sessions/${encodeURIComponent(id)}/tasks`,
    );
    return res.tasks || [];
  }

  async sendSessionTaskInput(id: string, taskId: string, input: string): Promise<{ ok: boolean }> {
    return this.request(
      `/api/sessions/${encodeURIComponent(id)}/tasks/${encodeURIComponent(taskId)}/input`,
      {
        method: 'POST',
        body: JSON.stringify({ input }),
      },
    );
  }

  async killSessionTask(id: string, taskId: string): Promise<{ ok: boolean }> {
    return this.request(
      `/api/sessions/${encodeURIComponent(id)}/tasks/${encodeURIComponent(taskId)}/kill`,
      { method: 'POST' },
    );
  }

  // ==================== ARTIFACTS, WORKSPACE FILES CRUD, UPLOADS & DICTATION ====================
  async listSessionArtifacts(id: string): Promise<ArtifactSummary[]> {
    const res = await this.request<{ artifacts?: ArtifactSummary[] }>(
      `/api/sessions/${encodeURIComponent(id)}/artifacts`,
    );
    return res.artifacts || [];
  }

  async readSessionArtifact(
    id: string,
    name: string,
    revisionId?: string,
  ): Promise<{ name: string; content: string; mimeType?: string; metadata?: ArtifactSummary['metadata'] }> {
    const qs = revisionId ? `?revisionId=${encodeURIComponent(revisionId)}` : '';
    return this.request(`/api/sessions/${encodeURIComponent(id)}/artifacts/${encodeURIComponent(name)}${qs}`);
  }

  async getArtifactRevisions(id: string, name: string): Promise<ArtifactRevision[]> {
    const res = await this.request<{ revisions?: ArtifactRevision[] }>(
      `/api/sessions/${encodeURIComponent(id)}/artifacts/${encodeURIComponent(name)}/revisions`,
    );
    return res.revisions || [];
  }

  async listWorkspaceFiles(
    hostId: string,
    workspace: string,
    q = '',
    limit?: number,
    sessionId?: string,
  ): Promise<MentionItem[]> {
    const qs = new URLSearchParams({ hostId, workspace });
    if (q) qs.set('q', q);
    if (typeof limit === 'number' && Number.isFinite(limit)) {
      qs.set('limit', String(Math.max(1, Math.floor(limit))));
    }
    if (sessionId) qs.set('sessionId', sessionId);
    const res = await this.request<{ items?: MentionItem[] }>(`/api/workspace/files?${qs.toString()}`);
    return res.items || [];
  }

  async listMentions(
    hostId: string,
    workspace: string,
    q = '',
    kind?: MentionItem['extendedKind'] | MentionItem['kind'],
  ): Promise<MentionItem[]> {
    const qs = new URLSearchParams({ hostId, workspace });
    if (q) qs.set('q', q);
    if (kind) qs.set('kind', kind);
    const res = await this.request<{ items?: MentionItem[] }>(`/api/workspace/mentions?${qs.toString()}`).catch(
      () => this.request<{ items?: MentionItem[] }>(`/api/workspace/files?${qs.toString()}`),
    );
    return res.items || [];
  }

  async getWorkspaceTree(
    hostId: string,
    workspace: string,
    relPath = '',
  ): Promise<{ path: string; entries: FileTreeEntry[] }> {
    const qs = new URLSearchParams({ hostId, workspace });
    if (relPath) qs.set('path', relPath);
    return this.request(`/api/workspace/tree?${qs.toString()}`);
  }

  async readWorkspaceFile(
    hostId: string,
    workspace: string,
    relPath: string,
    opts?: { offset?: number; length?: number },
  ): Promise<FileContentResult> {
    const qs = new URLSearchParams({ hostId, workspace, path: relPath });
    if (typeof opts?.offset === 'number') qs.set('offset', String(opts.offset));
    if (typeof opts?.length === 'number') qs.set('length', String(opts.length));
    return this.request(`/api/workspace/file?${qs.toString()}`);
  }

  async writeWorkspaceFile(
    hostId: string,
    workspace: string,
    relPath: string,
    content: string,
    encoding: 'utf8' | 'base64' = 'utf8',
  ): Promise<{ ok: boolean; path: string; size?: number }> {
    return this.request('/api/workspace/file', {
      method: 'PUT',
      body: JSON.stringify({ hostId, workspace, path: relPath, content, encoding }),
    });
  }

  async createWorkspaceDir(
    hostId: string,
    workspace: string,
    relPath: string,
  ): Promise<{ ok: boolean; path: string }> {
    return this.request('/api/workspace/mkdir', {
      method: 'POST',
      body: JSON.stringify({ hostId, workspace, path: relPath }),
    });
  }

  async renameWorkspacePath(
    hostId: string,
    workspace: string,
    fromPath: string,
    toPath: string,
  ): Promise<{ ok: boolean; path: string }> {
    return this.request('/api/workspace/rename', {
      method: 'POST',
      body: JSON.stringify({ hostId, workspace, fromPath, toPath }),
    });
  }

  async deleteWorkspacePath(
    hostId: string,
    workspace: string,
    relPath: string,
  ): Promise<{ ok: boolean }> {
    return this.request('/api/workspace/file', {
      method: 'DELETE',
      body: JSON.stringify({ hostId, workspace, path: relPath }),
    });
  }

  async searchWorkspaceCode(
    hostId: string,
    workspace: string,
    q: string,
    limit = 50,
    opts?: { regex?: boolean; caseSensitive?: boolean; wholeWord?: boolean; glob?: string },
  ): Promise<{ matches: CodeSearchMatch[]; truncated: boolean }> {
    const qs = new URLSearchParams({ hostId, workspace, q, limit: String(limit) });
    if (opts?.regex) qs.set('regex', '1');
    if (opts?.caseSensitive) qs.set('caseSensitive', '1');
    if (opts?.wholeWord) qs.set('wholeWord', '1');
    if (opts?.glob && opts.glob.trim()) qs.set('glob', opts.glob.trim());
    return this.request(`/api/workspace/search?${qs.toString()}`);
  }

  async uploadAttachment(
    hostId: string,
    file: { name: string; mimeType: string; dataBase64: string; size: number },
    sessionId?: string,
  ): Promise<FileAttachment> {
    const res = await this.request<{ attachment?: FileAttachment } & Partial<FileAttachment>>(
      '/api/workspace/upload',
      {
        method: 'POST',
        body: JSON.stringify({ hostId, ...(sessionId ? { sessionId } : {}), ...file }),
      },
      60_000,
    );
    return (res.attachment || res) as FileAttachment;
  }

  async transcribeDictation(
    audioBlob: Blob,
    opts?: { lang?: string; hostId?: string; mimeType?: string },
  ): Promise<{ text: string; language?: string }> {
    const form = new FormData();
    form.append('audio', audioBlob, 'dictation.webm');
    if (opts?.lang) form.append('lang', opts.lang);
    if (opts?.hostId) form.append('hostId', opts.hostId);
    if (opts?.mimeType) form.append('mimeType', opts.mimeType);
    return this.request('/api/dictation/transcribe', { method: 'POST', body: form }, 45_000);
  }

  // ==================== APPROVALS ====================
  async resolveApproval(id: string, body: ResolveApprovalRequest): Promise<void> {
    await this.request(`/api/approvals/${encodeURIComponent(id)}`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  // ==================== GIT FULL WORKFLOW ====================
  async gitStatus(hostId: string, cwd: string): Promise<GitStatusResult> {
    const qs = new URLSearchParams({ hostId, cwd });
    return this.request<GitStatusResult>(`/api/git/status?${qs.toString()}`);
  }

  async gitDiff(
    hostId: string,
    cwd: string,
    file?: string,
    opts?: { cached?: boolean },
  ): Promise<GitDiffResult> {
    const qs = new URLSearchParams({ hostId, cwd });
    if (file) qs.set('file', file);
    if (opts?.cached) qs.set('cached', '1');
    return this.request<GitDiffResult>(`/api/git/diff?${qs.toString()}`);
  }

  async gitStage(hostId: string, cwd: string, opts: { file?: string; all?: boolean }): Promise<GitStatusResult> {
    const res = await this.request<{ status: GitStatusResult }>('/api/git/stage', {
      method: 'POST',
      body: JSON.stringify({ hostId, cwd, ...opts }),
    });
    return res.status;
  }

  async gitUnstage(hostId: string, cwd: string, opts: { file?: string; all?: boolean }): Promise<GitStatusResult> {
    const res = await this.request<{ status: GitStatusResult }>('/api/git/unstage', {
      method: 'POST',
      body: JSON.stringify({ hostId, cwd, ...opts }),
    });
    return res.status;
  }

  async gitDiscard(hostId: string, cwd: string, opts: { file?: string; all?: boolean }): Promise<GitStatusResult> {
    const res = await this.request<{ status: GitStatusResult }>('/api/git/discard', {
      method: 'POST',
      body: JSON.stringify({ hostId, cwd, ...opts }),
    });
    return res.status;
  }

  async gitCommit(
    hostId: string,
    cwd: string,
    message: string,
    opts?: { amend?: boolean },
  ): Promise<{ ok: boolean; hash?: string; status: GitStatusResult }> {
    return this.request('/api/git/commit', {
      method: 'POST',
      body: JSON.stringify({ hostId, cwd, message, ...(opts?.amend ? { amend: true } : {}) }),
    });
  }

  async gitBranches(hostId: string, cwd: string): Promise<GitBranchInfo[]> {
    const qs = new URLSearchParams({ hostId, cwd });
    const res = await this.request<{ branches?: GitBranchInfo[] }>(`/api/git/branches?${qs.toString()}`);
    return res.branches || [];
  }

  async gitCheckout(
    hostId: string,
    cwd: string,
    branch: string,
    create = false,
  ): Promise<{ ok: boolean; branch: string; status: GitStatusResult }> {
    return this.request('/api/git/checkout', {
      method: 'POST',
      body: JSON.stringify({ hostId, cwd, branch, create }),
    });
  }

  async gitDeleteBranch(
    hostId: string,
    cwd: string,
    branch: string,
    force = false,
  ): Promise<{ ok: boolean; branches?: GitBranchInfo[] }> {
    return this.request('/api/git/branch', {
      method: 'DELETE',
      body: JSON.stringify({ hostId, cwd, branch, force }),
    });
  }

  async gitFetch(hostId: string, cwd: string): Promise<{ ok: boolean; output: string; status?: GitStatusResult }> {
    return this.request(
      '/api/git/fetch',
      {
        method: 'POST',
        body: JSON.stringify({ hostId, cwd }),
      },
      30_000,
    );
  }

  async gitPull(hostId: string, cwd: string): Promise<{ ok: boolean; output: string }> {
    return this.request(
      '/api/git/pull',
      {
        method: 'POST',
        body: JSON.stringify({ hostId, cwd }),
      },
      30_000,
    );
  }

  async gitPush(hostId: string, cwd: string): Promise<{ ok: boolean; output: string }> {
    return this.request(
      '/api/git/push',
      {
        method: 'POST',
        body: JSON.stringify({ hostId, cwd }),
      },
      30_000,
    );
  }

  async gitLog(hostId: string, cwd: string, limit = 30): Promise<GitCommitInfo[]> {
    const qs = new URLSearchParams({ hostId, cwd, limit: String(limit) });
    const res = await this.request<{ commits?: GitCommitInfo[] }>(`/api/git/log?${qs.toString()}`);
    return res.commits || [];
  }

  async gitCommitDetail(hostId: string, cwd: string, sha: string): Promise<GitCommitDetail> {
    const qs = new URLSearchParams({ hostId, cwd, sha });
    return this.request<GitCommitDetail>(`/api/git/commit-detail?${qs.toString()}`);
  }

  async gitGenerateCommitMessage(
    hostId: string,
    cwd: string,
  ): Promise<{ message: string }> {
    return this.request(
      '/api/git/generate-message',
      {
        method: 'POST',
        body: JSON.stringify({ hostId, cwd }),
      },
      30_000,
    );
  }

  // ==================== AGY ECOSYSTEM (Models, Marketplace, Plugins, MCP, MCP Apps, Customizations) ====================
  async getModels(refresh = false, hostId?: string): Promise<ModelInfo[]> {
    const qs = new URLSearchParams();
    if (refresh) qs.set('refresh', '1');
    if (hostId && hostId !== 'all') qs.set('hostId', hostId);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const res = await this.request<{ models?: ModelInfo[] } | ModelInfo[]>(`/api/models${suffix}`);
    return Array.isArray(res) ? res : res.models || [];
  }

  async getMarketplace(opts?: {
    q?: string;
    kind?: 'plugin' | 'skill' | 'all';
    hostId?: string;
    refresh?: boolean;
  }): Promise<MarketplaceCatalogResult> {
    const qs = new URLSearchParams();
    if (opts?.q) qs.set('q', opts.q);
    if (opts?.kind) qs.set('kind', opts.kind);
    if (opts?.hostId) qs.set('hostId', opts.hostId);
    if (opts?.refresh) qs.set('refresh', '1');
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return this.request<MarketplaceCatalogResult>(`/api/marketplace${suffix}`);
  }

  async linkMarketplace(
    name: string,
    target: string,
    hostId?: string,
  ): Promise<{ ok: boolean; output?: string }> {
    return this.request('/api/marketplace/link', {
      method: 'POST',
      body: JSON.stringify({ name, target, ...(hostId ? { hostId } : {}) }),
    });
  }

  async getPlugins(hostId?: string, refresh = false): Promise<PluginInfo[]> {
    const qs = new URLSearchParams();
    if (hostId) qs.set('hostId', hostId);
    if (refresh) qs.set('refresh', '1');
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const res = await this.request<{ plugins?: PluginInfo[] } | PluginInfo[]>(`/api/plugins${suffix}`);
    return Array.isArray(res) ? res : res.plugins || [];
  }

  async getPluginDetail(nameOrDir: string, hostId?: string): Promise<PluginInfo> {
    const qs = hostId ? `?hostId=${encodeURIComponent(hostId)}` : '';
    const res = await this.request<{ plugin?: PluginInfo } & Partial<PluginInfo>>(
      `/api/plugins/${encodeURIComponent(nameOrDir)}${qs}`,
    );
    return (res.plugin || res) as PluginInfo;
  }

  async togglePlugin(name: string, enabled: boolean, hostId?: string): Promise<PluginInfo[]> {
    const res = await this.request<{ plugins?: PluginInfo[] }>(`/api/plugins/${encodeURIComponent(name)}/toggle`, {
      method: 'POST',
      body: JSON.stringify({ enabled, ...(hostId ? { hostId } : {}) }),
    });
    return res.plugins || [];
  }

  async updatePlugin(
    nameOrDir: string,
    hostId?: string,
  ): Promise<{ plugins: PluginInfo[]; output?: string }> {
    return this.request(
      `/api/plugins/${encodeURIComponent(nameOrDir)}/update`,
      {
        method: 'POST',
        body: JSON.stringify(hostId ? { hostId } : {}),
      },
      45_000,
    );
  }

  async getPluginVariables(
    nameOrDir: string,
    hostId?: string,
  ): Promise<{ variables: PluginVariableSpec[] }> {
    const qs = hostId ? `?hostId=${encodeURIComponent(hostId)}` : '';
    return this.request(`/api/plugins/${encodeURIComponent(nameOrDir)}/variables${qs}`);
  }

  async savePluginVariables(
    nameOrDir: string,
    values: Record<string, string>,
    hostId?: string,
  ): Promise<{ ok: boolean; variables?: PluginVariableSpec[] }> {
    return this.request(`/api/plugins/${encodeURIComponent(nameOrDir)}/variables`, {
      method: 'PUT',
      body: JSON.stringify({ values, ...(hostId ? { hostId } : {}) }),
    });
  }

  async getPluginAccounts(hostId?: string): Promise<PluginAccountInfo[]> {
    const qs = hostId ? `?hostId=${encodeURIComponent(hostId)}` : '';
    const res = await this.request<{ providers?: PluginAccountInfo[]; accounts?: PluginAccountInfo[] }>(
      `/api/plugins/accounts${qs}`,
    );
    return res.providers || res.accounts || [];
  }

  async startPluginAuth(
    pluginName: string,
    providerId: string,
    opts?: { label?: string; hostId?: string },
  ): Promise<{ ok: boolean; authUrl?: string; output?: string; providers?: PluginAccountInfo[] }> {
    return this.request(
      `/api/plugins/${encodeURIComponent(pluginName)}/auth/${encodeURIComponent(providerId)}/connect`,
      {
        method: 'POST',
        body: JSON.stringify(opts || {}),
      },
      30_000,
    );
  }

  async disconnectPluginAccount(
    pluginName: string,
    providerId: string,
    accountName: string,
    hostId?: string,
  ): Promise<{ ok: boolean; providers?: PluginAccountInfo[] }> {
    const qs = hostId ? `?hostId=${encodeURIComponent(hostId)}` : '';
    return this.request(
      `/api/plugins/${encodeURIComponent(pluginName)}/auth/${encodeURIComponent(providerId)}/${encodeURIComponent(accountName)}${qs}`,
      { method: 'DELETE' },
    );
  }

  async createPlugin(
    body: {
      name: string;
      description?: string;
      includeSkill?: boolean;
      includeMcp?: boolean;
      includeAgent?: boolean;
      workspace?: string;
      hostId?: string;
    },
  ): Promise<{ ok: boolean; pluginDir?: string; plugins?: PluginInfo[]; output?: string }> {
    return this.request('/api/plugins/create', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  async inspectPlugin(spec: string, hostId?: string, registry?: string): Promise<{ ok: boolean; inspection?: unknown }> {
    return this.request('/api/plugins/inspect', {
      method: 'POST',
      body: JSON.stringify({ spec, ...(hostId ? { hostId } : {}), ...(registry ? { registry } : {}) }),
    });
  }

  async installPlugin(
    target: string,
    hostId?: string,
    opts?: { replaces?: string; options?: Record<string, unknown> },
  ): Promise<{ plugins: PluginInfo[]; output?: string; result?: unknown }> {
    return this.request(
      '/api/plugins/install',
      {
        method: 'POST',
        body: JSON.stringify({
          target,
          spec: target,
          ...(hostId ? { hostId } : {}),
          ...(opts?.replaces ? { replaces: opts.replaces } : {}),
          ...(opts?.options ? { options: opts.options } : {}),
        }),
      },
      120_000,
    );
  }

  async waitForPluginInstall(requestId: string, hostId?: string): Promise<{ ok: boolean; result?: unknown }> {
    return this.request(
      `/api/plugins/install/${encodeURIComponent(requestId)}/wait`,
      { method: 'POST', body: JSON.stringify(hostId ? { hostId } : {}) },
      120_000,
    );
  }

  async cancelPluginInstall(requestId: string, hostId?: string): Promise<{ ok: boolean; result?: unknown }> {
    return this.request(`/api/plugins/install/${encodeURIComponent(requestId)}/cancel`, {
      method: 'POST',
      body: JSON.stringify(hostId ? { hostId } : {}),
    });
  }

  async importPlugins(source?: string, hostId?: string): Promise<{ plugins: PluginInfo[]; output?: string }> {
    return this.request(
      '/api/plugins/import',
      {
        method: 'POST',
        body: JSON.stringify({ ...(source ? { source } : {}), ...(hostId ? { hostId } : {}) }),
      },
      30_000,
    );
  }

  async validatePlugin(
    target?: string,
    hostId?: string,
    strict = false,
  ): Promise<{ ok: boolean; output?: string }> {
    return this.request(
      '/api/plugins/validate',
      {
        method: 'POST',
        body: JSON.stringify({ ...(target ? { target } : {}), ...(hostId ? { hostId } : {}), strict }),
      },
      30_000,
    );
  }

  async uninstallPlugin(name: string, hostId?: string): Promise<{ plugins: PluginInfo[]; output?: string }> {
    const qs = hostId ? `?hostId=${encodeURIComponent(hostId)}` : '';
    return this.request(`/api/plugins/${encodeURIComponent(name)}${qs}`, {
      method: 'DELETE',
    });
  }

  async getMcpServers(hostId?: string, refresh = false): Promise<McpServerInfo[]> {
    const qs = new URLSearchParams();
    if (hostId) qs.set('hostId', hostId);
    if (refresh) qs.set('refresh', '1');
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const res = await this.request<{ servers?: McpServerInfo[] }>(`/api/mcp${suffix}`);
    return res.servers || [];
  }

  async addMcpServer(body: {
    hostId?: string;
    name: string;
    type: 'stdio' | 'http';
    commandOrUrl: string;
    args?: string[];
    env?: Record<string, string>;
    headers?: Record<string, string>;
  }): Promise<McpServerInfo[]> {
    const res = await this.request<{ servers?: McpServerInfo[] }>('/api/mcp/add', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    return res.servers || [];
  }

  async updateMcpServer(
    name: string,
    body: {
      hostId?: string;
      type?: 'stdio' | 'http';
      commandOrUrl?: string;
      args?: string[];
      env?: Record<string, string>;
      headers?: Record<string, string>;
      enabled?: boolean;
    },
  ): Promise<McpServerInfo[]> {
    const res = await this.request<{ servers?: McpServerInfo[] }>(`/api/mcp/${encodeURIComponent(name)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
    return res.servers || [];
  }

  async reloadMcpServer(name: string, hostId?: string): Promise<McpServerInfo[]> {
    const res = await this.request<{ servers?: McpServerInfo[] }>(
      `/api/mcp/${encodeURIComponent(name)}/reload`,
      {
        method: 'POST',
        body: JSON.stringify(hostId ? { hostId } : {}),
      },
    );
    return res.servers || [];
  }

  async toggleMcpServer(name: string, enabled: boolean, hostId?: string): Promise<McpServerInfo[]> {
    const res = await this.request<{ servers?: McpServerInfo[] }>(`/api/mcp/${encodeURIComponent(name)}/toggle`, {
      method: 'POST',
      body: JSON.stringify({ hostId, enabled }),
    });
    return res.servers || [];
  }

  async removeMcpServer(name: string, hostId?: string): Promise<McpServerInfo[]> {
    const qs = hostId ? `?hostId=${encodeURIComponent(hostId)}` : '';
    const res = await this.request<{ servers?: McpServerInfo[] }>(`/api/mcp/${encodeURIComponent(name)}${qs}`, {
      method: 'DELETE',
    });
    return res.servers || [];
  }

  async listMcpResources(
    serverName: string,
    hostId?: string,
  ): Promise<Array<{ uri: string; name?: string; description?: string; mimeType?: string }>> {
    const qs = hostId ? `?hostId=${encodeURIComponent(hostId)}` : '';
    const res = await this.request<{
      resources?: Array<{ uri: string; name?: string; description?: string; mimeType?: string }>;
    }>(`/api/mcp/${encodeURIComponent(serverName)}/resources${qs}`);
    return res.resources || [];
  }

  async readMcpResource(
    serverName: string,
    uri: string,
    hostId?: string,
  ): Promise<McpResourceContext & { mimeType?: string }> {
    const qs = new URLSearchParams({ uri });
    if (hostId) qs.set('hostId', hostId);
    return this.request(
      `/api/mcp/${encodeURIComponent(serverName)}/resource?${qs.toString()}`,
    );
  }

  async startMcpOAuth(
    serverName: string,
    hostId?: string,
  ): Promise<{ ok: boolean; authUrl?: string; output?: string }> {
    return this.request(
      `/api/mcp/${encodeURIComponent(serverName)}/oauth`,
      {
        method: 'POST',
        body: JSON.stringify(hostId ? { hostId } : {}),
      },
      30_000,
    );
  }

  // SEP-1865 MCP Apps Bridge
  async listMcpAppEntrypoints(hostId?: string, workspace?: string): Promise<McpAppEntrypoint[]> {
    const qs = new URLSearchParams();
    if (hostId) qs.set('hostId', hostId);
    if (workspace) qs.set('workspace', workspace);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const res = await this.request<{ entrypoints?: McpAppEntrypoint[] }>(`/api/mcp-app/entrypoints${suffix}`);
    return res.entrypoints || [];
  }

  async getMcpAppResource(serverName: string, uri: string, hostId?: string): Promise<McpAppUiResource> {
    const qs = new URLSearchParams({ serverName, uri });
    if (hostId) qs.set('hostId', hostId);
    return this.request<McpAppUiResource>(`/api/mcp-app/resource?${qs.toString()}`);
  }

  async callMcpAppTool(body: {
    hostId?: string;
    serverName: string;
    toolName: string;
    arguments?: Record<string, unknown>;
    sessionId?: string;
  }): Promise<McpAppToolCallResult> {
    return this.request<McpAppToolCallResult>(
      '/api/mcp-app/call-tool',
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
      30_000,
    );
  }

  private deriveCustomizationTarget(
    kind: 'skills' | 'rules' | 'workflows' | 'agents',
    body: { path?: string; name?: string; scope?: 'global' | 'workspace'; workspace?: string },
  ): { name: string; scope: 'global' | 'workspace' } {
    const p = (body.path || '').replace(/\\/g, '/');
    const wsRoot = (body.workspace || '').replace(/\\/g, '/').replace(/\/+$/, '');
    const isTildeHome = /^~(?:\/|$)/.test(p);
    const isUnderWorkspace = Boolean(wsRoot && wsRoot !== '~' && (p === wsRoot || p.startsWith(`${wsRoot}/`)));
    const isDshHomePath = p.includes('/.dsh/') || p.startsWith('.dsh/');
    const isAgentsWorkspacePath = p.includes('/.agents/') || p.includes('/.agent/');
    const inferred: 'global' | 'workspace' = isTildeHome
      ? 'global'
      : isUnderWorkspace
        ? 'workspace'
        : isDshHomePath
          ? 'global'
          : isAgentsWorkspacePath
            ? 'workspace'
            : body.workspace
              ? 'workspace'
              : 'global';
    const scope: 'global' | 'workspace' = body.scope || inferred;
    if (body.name && body.name.trim()) {
      return { name: body.name.trim(), scope };
    }
    const parts = p.replace(/\\/g, '/').split('/').filter(Boolean);
    const last = parts[parts.length - 1] || '';
    if (kind === 'skills' && /^skill\.md$/i.test(last) && parts.length >= 2) {
      return { name: parts[parts.length - 2], scope };
    }
    return { name: last.replace(/\.md$/i, ''), scope };
  }

  async listSkills(hostId?: string, workspace?: string): Promise<SkillItem[]> {
    const qs = new URLSearchParams();
    if (hostId) qs.set('hostId', hostId);
    if (workspace) qs.set('workspace', workspace);
    const res = await this.request<{ skills?: SkillItem[]; items?: SkillItem[] }>(
      `/api/customizations/skills?${qs.toString()}`,
    );
    return res.skills || res.items || [];
  }

  async saveSkill(
    body: Partial<SkillItem> & {
      name: string;
      content: string;
      hostId?: string;
      workspace?: string;
      scope?: 'global' | 'workspace';
    },
  ): Promise<SkillItem[]> {
    const res = await this.request<{ skills?: SkillItem[]; items?: SkillItem[]; item?: SkillItem }>(
      '/api/customizations/skills',
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    );
    const list = res.skills || res.items;
    if (Array.isArray(list)) return list;
    const fetched = await this.listSkills(body.hostId, body.workspace).catch(() => []);
    if (fetched.length > 0) return fetched;
    return res.item ? [res.item] : [];
  }

  async deleteSkill(body: {
    path?: string;
    name?: string;
    scope?: 'global' | 'workspace';
    workspace?: string;
    hostId?: string;
  }): Promise<SkillItem[]> {
    const derived = this.deriveCustomizationTarget('skills', body);
    const payload = { ...body, name: derived.name, scope: derived.scope };
    const res = await this.request<{ skills?: SkillItem[]; items?: SkillItem[] }>('/api/customizations/skills', {
      method: 'DELETE',
      body: JSON.stringify(payload),
    });
    const list = res.skills || res.items;
    if (Array.isArray(list)) return list;
    return this.listSkills(body.hostId, body.workspace);
  }

  async listRules(hostId?: string, workspace?: string): Promise<RuleItem[]> {
    const qs = new URLSearchParams();
    if (hostId) qs.set('hostId', hostId);
    if (workspace) qs.set('workspace', workspace);
    const res = await this.request<{ rules?: RuleItem[]; items?: RuleItem[] }>(
      `/api/customizations/rules?${qs.toString()}`,
    );
    return res.rules || res.items || [];
  }

  async saveRule(
    body: Partial<RuleItem> & {
      name: string;
      content: string;
      hostId?: string;
      workspace?: string;
      scope?: 'global' | 'workspace';
    },
  ): Promise<RuleItem[]> {
    const res = await this.request<{ rules?: RuleItem[]; items?: RuleItem[]; item?: RuleItem }>(
      '/api/customizations/rules',
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    );
    const list = res.rules || res.items;
    if (Array.isArray(list)) return list;
    const fetched = await this.listRules(body.hostId, body.workspace).catch(() => []);
    if (fetched.length > 0) return fetched;
    return res.item ? [res.item] : [];
  }

  async deleteRule(body: {
    path?: string;
    name?: string;
    scope?: 'global' | 'workspace';
    workspace?: string;
    hostId?: string;
  }): Promise<RuleItem[]> {
    const derived = this.deriveCustomizationTarget('rules', body);
    const payload = { ...body, name: derived.name, scope: derived.scope };
    const res = await this.request<{ rules?: RuleItem[]; items?: RuleItem[] }>('/api/customizations/rules', {
      method: 'DELETE',
      body: JSON.stringify(payload),
    });
    const list = res.rules || res.items;
    if (Array.isArray(list)) return list;
    return this.listRules(body.hostId, body.workspace);
  }

  async listWorkflows(hostId?: string, workspace?: string): Promise<WorkflowItem[]> {
    const qs = new URLSearchParams();
    if (hostId) qs.set('hostId', hostId);
    if (workspace) qs.set('workspace', workspace);
    const res = await this.request<{ workflows?: WorkflowItem[]; items?: WorkflowItem[] }>(
      `/api/customizations/workflows?${qs.toString()}`,
    );
    return res.workflows || res.items || [];
  }

  async saveWorkflow(
    body: Partial<WorkflowItem> & {
      name: string;
      content: string;
      hostId?: string;
      workspace?: string;
      scope?: 'global' | 'workspace';
    },
  ): Promise<WorkflowItem[]> {
    const res = await this.request<{ workflows?: WorkflowItem[]; items?: WorkflowItem[]; item?: WorkflowItem }>(
      '/api/customizations/workflows',
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    );
    const list = res.workflows || res.items;
    if (Array.isArray(list)) return list;
    const fetched = await this.listWorkflows(body.hostId, body.workspace).catch(() => []);
    if (fetched.length > 0) return fetched;
    return res.item ? [res.item] : [];
  }

  async deleteWorkflow(body: {
    path?: string;
    name?: string;
    scope?: 'global' | 'workspace';
    workspace?: string;
    hostId?: string;
  }): Promise<WorkflowItem[]> {
    const derived = this.deriveCustomizationTarget('workflows', body);
    const payload = { ...body, name: derived.name, scope: derived.scope };
    const res = await this.request<{ workflows?: WorkflowItem[]; items?: WorkflowItem[] }>(
      '/api/customizations/workflows',
      {
        method: 'DELETE',
        body: JSON.stringify(payload),
      },
    );
    const list = res.workflows || res.items;
    if (Array.isArray(list)) return list;
    return this.listWorkflows(body.hostId, body.workspace);
  }

  async migrateWorkflows(opts?: {
    hostId?: string;
    workspace?: string;
    name?: string;
    path?: string;
  }): Promise<{ ok: boolean; migrated: string[]; skills?: SkillItem[]; workflows?: WorkflowItem[] }> {
    return this.request('/api/customizations/workflows/migrate', {
      method: 'POST',
      body: JSON.stringify(opts || {}),
    });
  }

  // Custom Agents & Hooks (ECO-CUST-02, ECO-CUST-03)
  async listAgents(hostId?: string, workspace?: string): Promise<CustomAgentItem[]> {
    const qs = new URLSearchParams();
    if (hostId) qs.set('hostId', hostId);
    if (workspace) qs.set('workspace', workspace);
    const res = await this.request<{ agents?: CustomAgentItem[]; items?: CustomAgentItem[] }>(
      `/api/customizations/agents?${qs.toString()}`,
    );
    return res.agents || res.items || [];
  }

  async saveAgent(
    body: Partial<CustomAgentItem> & {
      name: string;
      content: string;
      hostId?: string;
      workspace?: string;
      scope?: 'global' | 'workspace';
    },
  ): Promise<CustomAgentItem[]> {
    const res = await this.request<{ agents?: CustomAgentItem[]; items?: CustomAgentItem[]; item?: CustomAgentItem }>(
      '/api/customizations/agents',
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    );
    const list = res.agents || res.items;
    if (Array.isArray(list)) return list;
    return this.listAgents(body.hostId, body.workspace);
  }

  async deleteAgent(body: {
    path?: string;
    name?: string;
    scope?: 'global' | 'workspace';
    workspace?: string;
    hostId?: string;
  }): Promise<CustomAgentItem[]> {
    const derived = this.deriveCustomizationTarget('agents', body);
    const payload = { ...body, name: derived.name, scope: derived.scope };
    const res = await this.request<{ agents?: CustomAgentItem[]; items?: CustomAgentItem[] }>(
      '/api/customizations/agents',
      {
        method: 'DELETE',
        body: JSON.stringify(payload),
      },
    );
    const list = res.agents || res.items;
    if (Array.isArray(list)) return list;
    return this.listAgents(body.hostId, body.workspace);
  }

  async listHooks(hostId?: string, workspace?: string): Promise<HookItem[]> {
    const qs = new URLSearchParams();
    if (hostId) qs.set('hostId', hostId);
    if (workspace) qs.set('workspace', workspace);
    const res = await this.request<{ hooks?: HookItem[]; items?: HookItem[] }>(
      `/api/customizations/hooks?${qs.toString()}`,
    );
    return res.hooks || res.items || [];
  }

  async saveHook(
    body: Partial<HookItem> & {
      event: HookItem['event'];
      command: string;
      hostId?: string;
      workspace?: string;
      scope?: 'global' | 'workspace';
    },
  ): Promise<HookItem[]> {
    const res = await this.request<{ hooks?: HookItem[]; items?: HookItem[] }>(
      '/api/customizations/hooks',
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    );
    return res.hooks || res.items || [];
  }

  async deleteHook(body: {
    id?: string;
    event?: string;
    command?: string;
    scope?: 'global' | 'workspace';
    workspace?: string;
    hostId?: string;
  }): Promise<HookItem[]> {
    const res = await this.request<{ hooks?: HookItem[]; items?: HookItem[] }>(
      '/api/customizations/hooks',
      {
        method: 'DELETE',
        body: JSON.stringify(body),
      },
    );
    return res.hooks || res.items || [];
  }

  // ==================== AUTOMATIONS & TERMINALS ====================
  async getScheduleHistory(id: string, hostId?: string, before?: string): Promise<DshScheduleDelivery[]> {
    const qs = new URLSearchParams();
    if (hostId) qs.set('hostId', hostId);
    if (before) qs.set('before', before);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const res = await this.request<{ deliveries?: DshScheduleDelivery[] }>(
      `/api/automations/${encodeURIComponent(id)}/history${suffix}`,
    );
    return res.deliveries || [];
  }
  async listAutomations(): Promise<AutomationTrigger[]> {
    const res = await this.request<{ triggers?: AutomationTrigger[] }>('/api/automations');
    return res.triggers || [];
  }

  async createAutomation(body: Omit<AutomationTrigger, 'id' | 'source'>): Promise<AutomationTrigger> {
    const res = await this.request<{ trigger: AutomationTrigger }>('/api/automations', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    return res.trigger;
  }

  async updateAutomation(id: string, patch: Partial<AutomationTrigger>): Promise<AutomationTrigger> {
    const res = await this.request<
      { trigger?: AutomationTrigger; ok?: boolean; result?: unknown; error?: string } & Partial<AutomationTrigger>
    >(`/api/automations/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
    if (res.trigger && typeof res.trigger === 'object') return res.trigger;
    if (res.ok === false) {
      throw new ApiError(
        typeof res.error === 'string' && res.error ? res.error : '更新任务失败',
        400,
        res,
      );
    }
    if (res.result && typeof res.result === 'object') {
      const result = res.result as Record<string, unknown>;
      const nested =
        result.trigger && typeof result.trigger === 'object'
          ? (result.trigger as Partial<AutomationTrigger>)
          : result.schedule && typeof result.schedule === 'object'
            ? (result.schedule as Partial<AutomationTrigger>)
            : (result as Partial<AutomationTrigger>);
      return { id, ...patch, ...nested } as AutomationTrigger;
    }
    if (typeof res.id === 'string') return res as AutomationTrigger;
    return { id, ...patch } as AutomationTrigger;
  }

  async deleteAutomation(id: string, hostId?: string): Promise<void> {
    const qs = hostId ? `?hostId=${encodeURIComponent(hostId)}` : '';
    await this.request(`/api/automations/${encodeURIComponent(id)}${qs}`, { method: 'DELETE' });
  }

  async runAutomation(id: string): Promise<AutomationTrigger> {
    const res = await this.request<{ trigger: AutomationTrigger }>(`/api/automations/${encodeURIComponent(id)}/run`, {
      method: 'POST',
    });
    return res.trigger;
  }

  async listTerminals(): Promise<TerminalTab[]> {
    const res = await this.request<{ tabs?: TerminalTab[] }>('/api/terminals');
    return res.tabs || [];
  }

  async createTerminal(hostId: string, cwd: string, title?: string, sessionId?: string): Promise<TerminalTab> {
    const res = await this.request<{ tab: TerminalTab }>('/api/terminals', {
      method: 'POST',
      body: JSON.stringify({ hostId, cwd, title, ...(sessionId ? { sessionId } : {}) }),
    });
    return res.tab;
  }

  async deleteTerminal(id: string): Promise<void> {
    await this.request(`/api/terminals/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  async execTerminal(id: string, command: string): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    return this.request(
      `/api/terminals/${encodeURIComponent(id)}/exec`,
      {
        method: 'POST',
        body: JSON.stringify({ command }),
      },
      30_000,
    );
  }

  // ==================== USAGE, ACCOUNT, DIAGNOSTICS & MAINTENANCE ====================
  async getUsage(refresh = false, hostId?: string): Promise<UsageInfo | null> {
    const qs = new URLSearchParams();
    if (refresh) qs.set('refresh', '1');
    if (hostId && hostId !== 'all') qs.set('hostId', hostId);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const res = await this.request<{ usage?: UsageInfo | null } & Partial<UsageInfo>>(`/api/usage${suffix}`);
    if ('usage' in res) return res.usage ?? null;
    if ('entries' in res) return res as UsageInfo;
    return null;
  }

  async getAccount(hostId?: string): Promise<AccountInfo | null> {
    const qs = hostId ? `?hostId=${encodeURIComponent(hostId)}` : '';
    try {
      return await this.request<AccountInfo>(`/api/account${qs}`);
    } catch {
      return null;
    }
  }

  async getDiagnostics(hostId?: string): Promise<DiagnosticsInfo> {
    const qs = hostId ? `?hostId=${encodeURIComponent(hostId)}` : '';
    return this.request<DiagnosticsInfo>(`/api/diagnostics${qs}`);
  }

  async cleanConversations(
    opts: { hostId?: string; dryRun?: boolean; keepRecent?: number; olderThan?: string } = {},
  ): Promise<{ ok: boolean; output: string }> {
    return this.request(
      '/api/conversations/clean',
      {
        method: 'POST',
        body: JSON.stringify(opts),
      },
      30_000,
    );
  }

  async compactConversations(
    opts: { hostId?: string; dryRun?: boolean; keepRecent?: number } = {},
  ): Promise<{ ok: boolean; output: string }> {
    return this.request(
      '/api/conversations/compact',
      {
        method: 'POST',
        body: JSON.stringify(opts),
      },
      30_000,
    );
  }

  // ==================== PUSH NOTIFICATIONS ====================
  async subscribePush(sub: PushSubscriptionInput): Promise<void> {
    await this.request('/api/push/subscribe', {
      method: 'POST',
      body: JSON.stringify(sub),
    });
  }

  async unsubscribePush(endpoint: string): Promise<void> {
    await this.request('/api/push/unsubscribe', {
      method: 'POST',
      body: JSON.stringify({ endpoint }),
    });
  }

  async registerDevicePush(body: {
    token: string;
    platform: 'ios' | 'android';
    deviceName?: string;
  }): Promise<{ ok: boolean; count: number }> {
    return this.request('/api/push/register-device', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  async unregisterDevicePush(token: string): Promise<{ ok: boolean; count: number }> {
    return this.request('/api/push/unregister-device', {
      method: 'POST',
      body: JSON.stringify({ token }),
    });
  }

  async testPush(): Promise<void> {
    await this.request('/api/push/test', { method: 'POST' });
  }

  // ==================== SETTINGS & PAIRING ====================
  async getSettings(): Promise<MobileSettings> {
    const res = await this.request<{ settings?: MobileSettings } & Partial<MobileSettings>>('/api/settings');
    return (res.settings || res) as MobileSettings;
  }

  async patchSettings(patch: Partial<MobileSettings>): Promise<MobileSettings> {
    const res = await this.request<{ settings?: MobileSettings } & Partial<MobileSettings>>('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
    return (res.settings || res) as MobileSettings;
  }

  async rotateToken(): Promise<string> {
    const res = await this.request<{ token: string }>('/api/token/rotate', { method: 'POST' });
    return res.token;
  }

  async getPairInfo(): Promise<PairInfo> {
    return this.request<PairInfo>('/api/pair/info');
  }

  // ==================== MEME CATALOG (dsh-meme) ====================
  async getMemeCatalog(): Promise<
    Array<{ path: string; caption?: string; keywords?: string; tag?: string; url?: string }>
  > {
    const requestCatalog = (path: string) =>
      this.request<{
        ok?: boolean;
        memes?: Array<{
          path?: unknown;
          file_name?: unknown;
          caption?: unknown;
          keywords?: unknown;
          tag?: unknown;
          url?: unknown;
        }>;
      } | Array<Record<string, unknown>>>(path);
    let res: unknown;
    try {
      res = await requestCatalog('/dsh-memes-api?packId=all');
    } catch {
      res = await requestCatalog('/dsh-memes-api');
    }
    const rows = Array.isArray(res)
      ? (res as Array<Record<string, unknown>>)
      : res && typeof res === 'object' && Array.isArray((res as { memes?: unknown }).memes)
        ? ((res as { memes: Array<Record<string, unknown>> }).memes)
        : [];
    const items: Array<{ path: string; caption?: string; keywords?: string; tag?: string; url?: string }> = [];
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const rawPath = typeof row.path === 'string' ? row.path : typeof row.file_name === 'string' ? row.file_name : '';
      const url = typeof row.url === 'string' ? row.url : undefined;
      if (!rawPath && !url) continue;
      items.push({
        path: rawPath,
        ...(typeof row.caption === 'string' ? { caption: row.caption } : {}),
        ...(typeof row.keywords === 'string' ? { keywords: row.keywords } : {}),
        ...(typeof row.tag === 'string' ? { tag: row.tag } : {}),
        ...(url ? { url } : {}),
      });
    }
    return items;
  }
}

export const api = new DshApiClient();
