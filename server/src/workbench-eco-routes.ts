import crypto from 'node:crypto';
import type http from 'node:http';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import type { WebSocketServer } from 'ws';
import type {
  AutomationTrigger,
  BroadcastWsEvent,
  ChangelogEntry,
  CliVersionInfo,
  CloneWorkspaceRequest,
  DshPairRequest,
  ExtendedMentionKind,
  HostConfig,
  PluginAccountInfo,
  PluginVariableSpec,
  UnifiedSession,
  WsEnvelope,
} from '../../shared/types.js';
import type { DshArtifactWatcher } from './dsh-artifact-watcher.js';
import type { DshGatewayManager } from './dsh-gateway.js';
import { parseSshConfigHostsFromDisk, type DshHostInspector } from './dsh-inspector.js';
import { parseUnifiedSessionId } from './dsh-peer-ids.js';
import type { GitInspector } from './git-inspector.js';
import { McpAppBridge } from './mcp-app-bridge.js';
import type { MediaProxy } from './media-proxy.js';
import {
  detectListeningDevPorts,
  handleBrowserPreviewWsUpgrade,
  proxyLoopbackHttpRequest,
  proxyLoopbackWsUpgrade,
} from './preview-proxy.js';
import type { PushService } from './push.js';
import type { DshScheduleBridge } from './schedule-bridge.js';
import type { HostExecutor } from './ssh-exec.js';
import type { MobileStore } from './store.js';
import type { SubagentInspector } from './subagent-inspector.js';
import type { TerminalManager } from './terminal-manager.js';
import type { CustomizationKind } from './workspace-inspector.js';
import type * as WorkspaceInspectorModule from './workspace-inspector.js';

export interface WorkbenchEcoRouteContext {
  store: MobileStore;
  executor: HostExecutor;
  gateway: DshGatewayManager;
  inspector: DshHostInspector;
  subagentInspector: SubagentInspector;
  scheduleBridge: DshScheduleBridge;
  artifactWatcher: DshArtifactWatcher;
  gitInspector: GitInspector;
  workspaceInspector: typeof WorkspaceInspectorModule;
  terminalManager: TerminalManager;
  mediaProxy: MediaProxy;
  pushService: PushService;
  wss: WebSocketServer;
  homeDir: string;
  webDistDir: string;
  selfServerPort?: number;
  isAuthorized: (req: http.IncomingMessage, url: URL) => boolean;
  readBodyJson: (req: http.IncomingMessage, maxBytes?: number) => Promise<Record<string, unknown>>;
  sendJson: (res: http.ServerResponse, status: number, body: unknown, req?: http.IncomingMessage) => void;
  getCorsHeaders: (req?: http.IncomingMessage) => Record<string, string>;
  broadcastEvent: (ev: BroadcastWsEvent) => WsEnvelope;
  getMergedSessions: () => UnifiedSession[];
  resolveSessionByIdOrRawId: (idOrRawId: string) => Promise<UnifiedSession | undefined>;
  getActiveWorkspacesForHost: (hostId: string) => string[];
  recordError: (source: string, message: string) => void;
}

const mcpAppBridges = new WeakMap<DshHostInspector, McpAppBridge>();

export function getMcpAppBridgeForCtx(ctx: WorkbenchEcoRouteContext): McpAppBridge {
  let bridge = mcpAppBridges.get(ctx.inspector);
  if (!bridge) {
    bridge = new McpAppBridge(ctx.executor, ctx.inspector);
    mcpAppBridges.set(ctx.inspector, bridge);
  }
  return bridge;
}

function routeError(statusCode: number, message: string): Error & { statusCode: number; status: number } {
  return Object.assign(new Error(message), { statusCode, status: statusCode });
}

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw routeError(400, 'Malformed URL percent-encoding');
  }
}

function parseBoolParam(value: string | null): boolean {
  if (value === null) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on';
}

function optionalIntParam(url: URL, key: string, fallback?: number): number | undefined {
  if (!url.searchParams.has(key)) return fallback;
  const raw = url.searchParams.get(key);
  if (raw === null || raw.trim() === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function resolveTargetHost(
  ctx: WorkbenchEcoRouteContext,
  requestedHostId?: string | null,
  opts?: { allowFallbackToLocal?: boolean },
): HostConfig | undefined {
  const localHost = ctx.store.getLocalHost();
  const cleanId = typeof requestedHostId === 'string' ? requestedHostId.trim() : '';
  if (cleanId && cleanId !== 'all') {
    return ctx.store.getHost(cleanId);
  }
  if (opts?.allowFallbackToLocal === false) {
    return undefined;
  }
  const defaultId = ctx.store.getSettings().defaultHostId;
  if (defaultId) {
    const def = ctx.store.getHost(defaultId);
    if (def) return def;
  }
  return localHost ?? ctx.store.getHosts()[0];
}

interface McpNamespaceTarget {
  ns: string;
  servers: Record<string, Record<string, unknown>>;
}

async function findMcpNamespace(
  ctx: WorkbenchEcoRouteContext,
  host: HostConfig,
): Promise<McpNamespaceTarget | null> {
  const namespaces = await ctx.inspector.getHostSettings(host).catch(() => []);
  let best: { ns: string; servers: Record<string, Record<string, unknown>>; score: number } | null = null;
  for (const nsView of namespaces) {
    const values = (nsView.values ?? {}) as Record<string, unknown>;
    const rawServers = values.servers ?? values.mcpServers;
    if (!rawServers || typeof rawServers !== 'object' || Array.isArray(rawServers)) continue;
    const servers: Record<string, Record<string, unknown>> = {};
    for (const [key, value] of Object.entries(rawServers as Record<string, unknown>)) {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        servers[key] = value as Record<string, unknown>;
      }
    }
    let score = 10;
    const nsName = String(nsView.ns || '');
    if (/^mcp$/i.test(nsName)) score += 20;
    else if (/mcp/i.test(nsName)) score += 10;
    if (/mcp/i.test(String(nsView.title || ''))) score += 5;
    if (!best || score > best.score) best = { ns: nsName, servers, score };
  }
  return best ? { ns: best.ns, servers: best.servers } : null;
}

type McpSettingsError = { code?: string; message: string };

async function mutateMcpNamespace(
  ctx: WorkbenchEcoRouteContext,
  host: HostConfig,
  ns: string,
  ops: Array<Record<string, unknown>>,
  fallbackPatch?: Record<string, unknown>,
): Promise<{ ok: true } | { ok: false; error: McpSettingsError }> {
  try {
    const rpc = await ctx.gateway.getRpcClient(host.id);
    const res = await rpc.call('settings/mutate', { ns, ops });
    if (res.ok) return { ok: true };
    if (res.error.code !== 'capability-unavailable' && res.error.code !== 'gateway/method-unavailable') {
      return { ok: false, error: res.error };
    }
  } catch {
    // fall through to settings/update when mutate is unavailable
  }
  if (fallbackPatch) {
    const updateRes = await ctx.inspector.updateHostSettings(host, ns, fallbackPatch);
    if (updateRes.ok) return { ok: true };
    return { ok: false, error: updateRes.error };
  }
  return {
    ok: false,
    error: {
      code: 'capability-unavailable',
      message: '当前 DSH 宿主不支持 settings/mutate，无法修改 MCP 配置',
    },
  };
}

function buildMcpEntry(
  body: Record<string, unknown>,
  existing?: Record<string, unknown>,
): Record<string, unknown> {
  const existingTransport = typeof existing?.transport === 'string' ? existing.transport : undefined;
  const rawType =
    body.type ??
    existing?.type ??
    (existingTransport === undefined
      ? undefined
      : existingTransport === 'stdio'
        ? 'stdio'
        : 'http');
  const isHttp =
    rawType === 'http' ||
    rawType === 'streamable-http' ||
    (rawType !== 'stdio' &&
      (typeof existing?.url === 'string' && Boolean(existing.url) && !existing?.command)) ||
    (rawType === undefined &&
      typeof body.commandOrUrl === 'string' &&
      /^https?:\/\//i.test(body.commandOrUrl.trim()));
  const entry: Record<string, unknown> = { ...(existing ?? {}) };
  const commandOrUrl =
    typeof body.commandOrUrl === 'string' && body.commandOrUrl.trim()
      ? body.commandOrUrl.trim()
      : typeof body.url === 'string' && body.url.trim()
        ? body.url.trim()
        : typeof body.command === 'string' && body.command.trim()
          ? body.command.trim()
          : undefined;
  if (isHttp) {
    entry.transport = 'streamable-http';
    delete entry.command;
    delete entry.args;
    delete entry.env;
    delete entry.cwd;
    if (commandOrUrl !== undefined || !existing) entry.url = commandOrUrl ?? '';
    if (body.headers && typeof body.headers === 'object' && !Array.isArray(body.headers)) {
      entry.headers = body.headers;
    } else if (entry.headers === undefined) {
      entry.headers = {};
    }
  } else {
    entry.transport = 'stdio';
    delete entry.url;
    delete entry.headers;
    if (commandOrUrl !== undefined || !existing) entry.command = commandOrUrl ?? '';
    if (Array.isArray(body.args)) entry.args = body.args.map(String);
    else if (entry.args === undefined) entry.args = [];
    if (body.env && typeof body.env === 'object' && !Array.isArray(body.env)) {
      entry.env = body.env;
    } else if (entry.env === undefined) {
      entry.env = {};
    }
  }
  if (typeof body.enabled === 'boolean') entry.enabled = body.enabled;
  else if (entry.enabled === undefined) entry.enabled = true;
  return entry;
}

async function loadPluginAccounts(
  ctx: WorkbenchEcoRouteContext,
  host: HostConfig | undefined,
): Promise<PluginAccountInfo[]> {
  if (!host || !ctx.gateway.isHostConnected(host.id)) return [];
  try {
    const rpc = await ctx.gateway.getRpcClient(host.id);
    const res = await rpc.callUnary<{ accounts?: Array<Record<string, unknown>> }>(
      'subscriptions-auth.status',
      {},
    );
    if (!res.ok || !Array.isArray(res.value?.accounts)) return [];
    const out: PluginAccountInfo[] = [];
    for (const raw of res.value.accounts) {
      const provider = String(raw.provider ?? raw.providerId ?? '');
      const account = String(raw.account ?? raw.name ?? raw.id ?? '');
      if (!provider) continue;
      const label = typeof raw.label === 'string' && raw.label ? raw.label : account || provider;
      const entry = {
        name: account || label,
        label,
        identity: account || label,
        isDefault: Boolean(raw.default ?? raw.isDefault),
      };
      const existing = out.find((p) => p.providerId === provider);
      if (existing) {
        existing.accounts.push(entry);
      } else {
        out.push({
          providerId: provider,
          pluginDir: typeof raw.pluginDir === 'string' ? raw.pluginDir : '',
          pluginName: String(raw.pluginName ?? provider),
          displayName: typeof raw.displayName === 'string' ? raw.displayName : label,
          signedIn: true,
          identity: account || label,
          accounts: [entry],
          clis: [],
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

function findPluginSettingsNamespace(
  namespaces: Array<{ ns: string; title?: string; description?: string; values?: Record<string, unknown> }>,
  pluginName: string,
): { ns: string; title?: string; description?: string; values?: Record<string, unknown> } | undefined {
  const key = pluginName.trim().toLowerCase();
  if (!key) return undefined;
  const normalized = key.replace(/^@[^/]+\//, '');
  return namespaces.find((nsView) => {
    const id = String(nsView.ns || '').toLowerCase();
    const title = String(nsView.title || '').toLowerCase();
    return (
      id === key ||
      id === normalized ||
      id.endsWith(`:${key}`) ||
      id.endsWith(`:${normalized}`) ||
      id.endsWith(`/${key}`) ||
      id.endsWith(`/${normalized}`) ||
      id.endsWith(`-${normalized}`) ||
      id.includes(`plugin:${normalized}`) ||
      title === key ||
      title === normalized
    );
  });
}

function variablesFromNamespaceValues(
  values: Record<string, unknown> | undefined,
): PluginVariableSpec[] {
  const out: PluginVariableSpec[] = [];
  for (const [key, value] of Object.entries(values ?? {})) {
    if (value === null || value === undefined) continue;
    out.push({
      name: key,
      secret: /token|secret|key|password|credential/i.test(key),
      value: typeof value === 'string' ? value : JSON.stringify(value),
    });
  }
  return out;
}

function buildWorkflowSkillContent(name: string, description: string, raw: string): string {
  const trimmed = raw.trim();
  const fm = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(trimmed);
  const body = (fm ? fm[2] : trimmed).trim();
  const cleanDesc = (description || '')
    .replace(/\r?\n/g, ' ')
    .replace(/"/g, "'")
    .trim();
  const desc = cleanDesc || `Migrated workflow: ${name}`;
  return `---\nname: ${name}\ndescription: "${desc}"\n---\n\n${body || trimmed}\n`;
}

export function handleWorkbenchEcoUpgrade(
  ctx: WorkbenchEcoRouteContext,
  req: http.IncomingMessage,
  socket: Duplex,
  head: Buffer,
  url: URL,
): boolean {
  const pathname = url.pathname;

  // 1) Interactive Terminal WS: both /ws/terminal/:tabId and /ws/terminal?tabId=...
  const termMatch = pathname.match(/^\/ws\/terminal\/([^/]+)$/);
  const queryTabId = pathname === '/ws/terminal' ? url.searchParams.get('tabId') : null;
  if (termMatch || (pathname === '/ws/terminal' && queryTabId)) {
    if (!ctx.isAuthorized(req, url)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return true;
    }
    const tabId = termMatch ? safeDecode(termMatch[1]) : String(queryTabId);
    const cols = Number.parseInt(url.searchParams.get('cols') || '80', 10) || 80;
    const rows = Number.parseInt(url.searchParams.get('rows') || '24', 10) || 24;
    if (!ctx.terminalManager.getTab(tabId)) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return true;
    }
    ctx.wss.handleUpgrade(req, socket, head, (ws) => {
      ctx.terminalManager.attachWebSocket(tabId, ws, cols, rows);
    });
    return true;
  }

  // 2) Preview Proxy WS: /ws/preview-proxy/:hostId/:port/*
  const prevWsMatch = pathname.match(/^\/ws\/preview-proxy\/([^/]+)\/(\d+)(\/.*)?$/);
  if (prevWsMatch) {
    if (!ctx.isAuthorized(req, url)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return true;
    }
    const hostId = safeDecode(prevWsMatch[1]);
    const port = Number.parseInt(prevWsMatch[2], 10);
    const subPath = prevWsMatch[3] || '/';
    const host = resolveTargetHost(ctx, hostId, { allowFallbackToLocal: false });
    if (!host) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return true;
    }
    void proxyLoopbackWsUpgrade({
      executor: ctx.executor,
      host,
      port,
      subPath,
      queryString: url.search,
      req,
      socket,
      head,
      localHomeDir: ctx.homeDir,
    });
    return true;
  }

  // 3) Live Browser / CDP Preview WS: /ws/browser-preview
  if (pathname === '/ws/browser-preview') {
    if (!ctx.isAuthorized(req, url)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return true;
    }
    const hostId = url.searchParams.get('hostId') || '';
    const host = resolveTargetHost(ctx, hostId);
    if (!host) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return true;
    }
    const sessionIdParam = url.searchParams.get('sessionId') || '';
    const parsedSession = parseUnifiedSessionId(sessionIdParam);
    const preferredCdpPortRaw = Number.parseInt(url.searchParams.get('port') || '', 10);
    handleBrowserPreviewWsUpgrade({
      executor: ctx.executor,
      host,
      rawSessionId: parsedSession?.rawId || sessionIdParam || undefined,
      preferredCdpPort: Number.isFinite(preferredCdpPortRaw) ? preferredCdpPortRaw : undefined,
      initialUrl: url.searchParams.get('url') || undefined,
      localHomeDir: ctx.homeDir,
      req,
      socket,
      head,
    });
    return true;
  }

  return false;
}

export async function handleWorkbenchEcoRoutes(
  ctx: WorkbenchEcoRouteContext,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
): Promise<boolean> {
  const method = req.method || 'GET';
  const pathname = url.pathname;

  // ==================== HOSTS: SSH CONFIG, PAIR, RECONNECT, DEV PORTS, SETTINGS ====================
  if (pathname === '/api/hosts/ssh-config' && method === 'GET') {
    const hosts = parseSshConfigHostsFromDisk(ctx.homeDir);
    ctx.sendJson(res, 200, { hosts }, req);
    return true;
  }

  if (pathname === '/api/hosts/pair' && method === 'POST') {
    const body = (await ctx.readBodyJson(req)) as unknown as DshPairRequest;
    if (!body.input || typeof body.input !== 'string') {
      throw routeError(400, 'input is required (launch URL, dsh-peer:// URI, or relay URL)');
    }
    const result = await ctx.gateway.pairHost(body);
    ctx.sendJson(
      res,
      200,
      {
        ...result,
        hosts: ctx.store.getHosts(),
        hostStates: ctx.gateway.getAllHostStates(),
      },
      req,
    );
    return true;
  }

  const hostReconnectMatch = pathname.match(/^\/api\/hosts\/([^/]+)\/(reconnect|restart-acp)$/);
  if (hostReconnectMatch && method === 'POST') {
    const hostId = safeDecode(hostReconnectMatch[1]);
    const state = await ctx.gateway.reconnectHost(hostId);
    ctx.sendJson(res, 200, { ok: state.reachability === 'online', state, hostStates: ctx.gateway.getAllHostStates() }, req);
    return true;
  }

  const hostDevPortsMatch = pathname.match(/^\/api\/hosts\/([^/]+)\/(dev-ports|ports)$/);
  if (hostDevPortsMatch && method === 'GET') {
    const hostId = safeDecode(hostDevPortsMatch[1]);
    const host = resolveTargetHost(ctx, hostId, { allowFallbackToLocal: false });
    if (!host) throw routeError(404, `Host not found: ${hostId}`);
    const ports = await detectListeningDevPorts(ctx.executor, host, ctx.homeDir, ctx.selfServerPort);
    ctx.sendJson(res, 200, { ports }, req);
    return true;
  }

  const hostUpdateCliMatch = pathname.match(/^\/api\/hosts\/([^/]+)\/update-cli$/);
  if (hostUpdateCliMatch && method === 'POST') {
    const hostId = safeDecode(hostUpdateCliMatch[1]);
    const host = resolveTargetHost(ctx, hostId, { allowFallbackToLocal: false });
    if (!host) throw routeError(404, `Host not found: ${hostId}`);
    try {
      await ctx.gateway.probeAndConnectHost(host);
    } catch {
      // probe failures are surfaced through hostStates instead of failing the route
    }
    const state = ctx.gateway.getHostState(host.id);
    const cliVersion = state?.cliVersion || 'DSH';
    const version: CliVersionInfo = {
      cliVersion,
      desktopVersion: state?.desktopVersion,
      latestVersion: cliVersion,
      updateAvailable: false,
      changelog: [],
    };
    ctx.sendJson(
      res,
      200,
      {
        ok: true,
        output:
          'ENDLINK 使用 DSH 宿主自带运行时，版本随 DSH 客户端升级；已重新探测宿主状态（无需 agy update）。',
        version,
      },
      req,
    );
    return true;
  }

  const hostAuthMatch = pathname.match(/^\/api\/hosts\/([^/]+)\/auth$/);
  if (hostAuthMatch && method === 'POST') {
    const hostId = safeDecode(hostAuthMatch[1]);
    const host = resolveTargetHost(ctx, hostId, { allowFallbackToLocal: false });
    if (!host) throw routeError(404, `Host not found: ${hostId}`);
    const body = await ctx.readBodyJson(req).catch(() => ({}) as Record<string, unknown>);
    const action = body.action === 'logout' ? 'logout' : body.action === 'status' ? 'status' : 'login';
    const clientMeta = {
      version: '1.0.0',
      locale: 'zh-CN',
      timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
    };
    let account = null as Awaited<ReturnType<DshHostInspector['getAccountInfo']>> | null;
    if (ctx.gateway.isHostConnected(host.id)) {
      try {
        account = await ctx.inspector.getAccountInfo(host);
      } catch {
        account = null;
      }
    }
    if (action === 'status') {
      ctx.sendJson(res, 200, { ok: true, account, output: account?.signedIn ? 'DSH 账号已登录' : 'DSH 账号未登录' }, req);
      return true;
    }
    if (!ctx.gateway.isHostConnected(host.id)) {
      ctx.sendJson(
        res,
        200,
        { ok: false, account, output: 'DSH 宿主当前未连接，无法触发账号认证；请先重连宿主' },
        req,
      );
      return true;
    }
    try {
      const rpc = await ctx.gateway.getRpcClient(host.id);
      if (action === 'logout') {
        const out = await rpc.callUnary<Record<string, unknown>>('account/signOut', { client: clientMeta });
        const ok = out.ok;
        account = await ctx.inspector.getAccountInfo(host).catch(() => account);
        ctx.sendJson(
          res,
          200,
          {
            ok,
            account,
            output: ok ? '已退出 DSH 账号登录' : `退出登录失败：${out.ok ? '' : out.error.message}`,
          },
          req,
        );
        return true;
      }
      const callbackOrigin = `${url.protocol === 'https:' ? 'https' : 'http'}://${req.headers.host || `127.0.0.1:${ctx.selfServerPort || 47910}`}`;
      const out = await rpc.callUnary<Record<string, unknown>>('account/startSignIn', {
        client: clientMeta,
        callbackOrigin,
        loginSource: 'web',
      });
      if (!out.ok) {
        ctx.sendJson(
          res,
          200,
          { ok: false, account, output: `启动 DSH 账号登录失败：${out.error.message}` },
          req,
        );
        return true;
      }
      const attempt = (out.value?.attempt ?? {}) as Record<string, unknown>;
      const authUrl = typeof attempt.authorizeUrl === 'string' ? attempt.authorizeUrl : undefined;
      account = await ctx.inspector.getAccountInfo(host).catch(() => account);
      ctx.sendJson(
        res,
        200,
        {
          ok: true,
          ...(authUrl ? { authUrl } : {}),
          account,
          output: authUrl ? '已在浏览器打开 DSH 账号登录页面' : '已触发 DSH 账号登录',
        },
        req,
      );
      return true;
    } catch (err) {
      ctx.sendJson(
        res,
        200,
        {
          ok: false,
          account,
          output: `DSH 账号认证不可用：${err instanceof Error ? err.message : String(err)}`,
        },
        req,
      );
      return true;
    }
  }

  const hostSettingsMatch = pathname.match(/^\/api\/hosts\/([^/]+)\/(settings|config)$/);
  if (hostSettingsMatch) {
    const hostId = safeDecode(hostSettingsMatch[1]);
    const host = resolveTargetHost(ctx, hostId, { allowFallbackToLocal: false });
    if (!host) throw routeError(404, `Host not found: ${hostId}`);
    if (method === 'GET') {
      const namespaces = await ctx.inspector.getHostSettings(host);
      ctx.sendJson(res, 200, { hostId, namespaces }, req);
      return true;
    }
    if (method === 'PATCH' || method === 'PUT') {
      const body = await ctx.readBodyJson(req);
      const ns = String(body.ns || '').trim();
      const hasExplicitPatch =
        Boolean(body.patch) && typeof body.patch === 'object' && !Array.isArray(body.patch);
      const rawPatch =
        hasExplicitPatch
          ? ({ ...(body.patch as Record<string, unknown>) } as Record<string, unknown>)
          : ({ ...body } as Record<string, unknown>);
      delete rawPatch.hostId;
      delete rawPatch.ns;
      delete rawPatch.expectedRevision;
      delete rawPatch.patch;
      const patch = rawPatch;
      const expectedRevision = typeof body.expectedRevision === 'number' ? body.expectedRevision : undefined;
      if (!ns) throw routeError(400, 'ns (settings namespace) is required');
      const result = await ctx.inspector.updateHostSettings(host, ns, patch, expectedRevision);
      if (!result.ok) throw routeError(400, result.error.message);
      const namespaces = await ctx.inspector.getHostSettings(host);
      ctx.sendJson(res, 200, { ok: true, namespaces }, req);
      return true;
    }
  }

  // Preview Proxy HTTP: /api/preview-proxy/:hostId/:port/*
  const previewHttpMatch = pathname.match(/^\/api\/preview-proxy\/([^/]+)\/(\d+)(\/.*)?$/);
  if (previewHttpMatch) {
    const hostId = safeDecode(previewHttpMatch[1]);
    const port = Number.parseInt(previewHttpMatch[2], 10);
    const subPath = previewHttpMatch[3] || '/';
    const host = resolveTargetHost(ctx, hostId, { allowFallbackToLocal: false });
    if (!host) throw routeError(404, `Host not found: ${hostId}`);
    await proxyLoopbackHttpRequest({
      executor: ctx.executor,
      store: ctx.store,
      host,
      port,
      mountPrefix: `/api/preview-proxy/${encodeURIComponent(hostId)}/${port}`,
      subPath,
      queryString: url.search,
      req,
      res,
      localHomeDir: ctx.homeDir,
      corsHeaders: ctx.getCorsHeaders(req),
    });
    return true;
  }

  // ==================== TERMINALS (DSH MUX + SSH PTY) ====================
  if (pathname === '/api/terminals' && method === 'GET') {
    ctx.sendJson(res, 200, { tabs: ctx.terminalManager.listTabs() }, req);
    return true;
  }

  if (pathname === '/api/terminals' && method === 'POST') {
    const body = await ctx.readBodyJson(req);
    const host = resolveTargetHost(ctx, typeof body.hostId === 'string' ? body.hostId : undefined);
    if (!host) throw routeError(404, 'Target host not found');
    const cwd = typeof body.cwd === 'string' ? body.cwd : host.defaultWorkspaces[0] || '~';
    const title = typeof body.title === 'string' ? body.title : undefined;
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : undefined;
    const tab = await ctx.terminalManager.createTabForHost(host, cwd, title, sessionId);
    ctx.sendJson(res, 200, { tab }, req);
    return true;
  }

  const termExecMatch = pathname.match(/^\/api\/terminals\/([^/]+)\/exec$/);
  if (termExecMatch && method === 'POST') {
    const tabId = safeDecode(termExecMatch[1]);
    const body = await ctx.readBodyJson(req);
    const result = await ctx.terminalManager.execInTab(tabId, String(body.command || ''));
    ctx.sendJson(res, 200, result, req);
    return true;
  }

  const termIdMatch = pathname.match(/^\/api\/terminals\/([^/]+)$/);
  if (termIdMatch && method === 'DELETE') {
    const tabId = safeDecode(termIdMatch[1]);
    ctx.terminalManager.closeTab(tabId);
    ctx.sendJson(res, 200, { ok: true }, req);
    return true;
  }

  // ==================== GIT FULL WORKFLOW ====================
  if (pathname.startsWith('/api/git/')) {
    const isGet = method === 'GET';
    const body = isGet ? {} : await ctx.readBodyJson(req);
    const hostId = String(isGet ? url.searchParams.get('hostId') || '' : body.hostId || '');
    const cwd = String(isGet ? url.searchParams.get('cwd') || '' : body.cwd || '');
    const host = resolveTargetHost(ctx, hostId);
    if (!host) throw routeError(404, `Host not found: ${hostId}`);
    if (!cwd) throw routeError(400, 'cwd is required');

    if (pathname === '/api/git/status' && method === 'GET') {
      const status = await ctx.gitInspector.getStatus(host, cwd);
      ctx.sendJson(res, 200, status, req);
      return true;
    }
    if (pathname === '/api/git/diff' && method === 'GET') {
      const file = url.searchParams.get('file') || undefined;
      const cached = url.searchParams.get('cached') === '1';
      const diff = file
        ? await ctx.gitInspector.getFileDiff(host, cwd, file, { cached })
        : await ctx.gitInspector.getAllDiffs(host, cwd, { cached });
      ctx.sendJson(res, 200, diff, req);
      return true;
    }
    if (pathname === '/api/git/stage' && method === 'POST') {
      const status = body.all
        ? await ctx.gitInspector.stageAll(host, cwd)
        : await ctx.gitInspector.stageFile(host, cwd, typeof body.file === 'string' ? body.file : undefined, false);
      ctx.sendJson(res, 200, { status }, req);
      return true;
    }
    if (pathname === '/api/git/unstage' && method === 'POST') {
      const status = body.all
        ? await ctx.gitInspector.unstageAll(host, cwd)
        : await ctx.gitInspector.unstageFile(host, cwd, typeof body.file === 'string' ? body.file : undefined, false);
      ctx.sendJson(res, 200, { status }, req);
      return true;
    }
    if (pathname === '/api/git/discard' && method === 'POST') {
      const status = await ctx.gitInspector.discardFile(
        host,
        cwd,
        typeof body.file === 'string' ? body.file : undefined,
        Boolean(body.all),
      );
      ctx.sendJson(res, 200, { status }, req);
      return true;
    }
    if (pathname === '/api/git/commit' && method === 'POST') {
      const result = await ctx.gitInspector.commitChanges(host, cwd, String(body.message || ''), {
        amend: Boolean(body.amend),
      });
      ctx.sendJson(res, 200, result, req);
      return true;
    }
    if (pathname === '/api/git/branches' && method === 'GET') {
      const branches = await ctx.gitInspector.listBranches(host, cwd);
      ctx.sendJson(res, 200, { branches }, req);
      return true;
    }
    if (pathname === '/api/git/checkout' && method === 'POST') {
      const branch = String(body.branch || '');
      const result = body.create
        ? await ctx.gitInspector.createBranch(host, cwd, branch)
        : await ctx.gitInspector.checkoutBranch(host, cwd, branch);
      ctx.sendJson(res, 200, result, req);
      return true;
    }
    if (pathname === '/api/git/branch' && method === 'DELETE') {
      const result = await ctx.gitInspector.deleteBranch(host, cwd, String(body.branch || ''), Boolean(body.force));
      ctx.sendJson(res, 200, result, req);
      return true;
    }
    if (pathname === '/api/git/fetch' && method === 'POST') {
      ctx.sendJson(res, 200, await ctx.gitInspector.fetch(host, cwd), req);
      return true;
    }
    if (pathname === '/api/git/pull' && method === 'POST') {
      ctx.sendJson(res, 200, await ctx.gitInspector.pull(host, cwd), req);
      return true;
    }
    if (pathname === '/api/git/push' && method === 'POST') {
      ctx.sendJson(res, 200, await ctx.gitInspector.push(host, cwd), req);
      return true;
    }
    if (pathname === '/api/git/log' && method === 'GET') {
      const limit = Number.parseInt(url.searchParams.get('limit') || '30', 10) || 30;
      const commits = await ctx.gitInspector.getLog(host, cwd, limit);
      ctx.sendJson(res, 200, { commits }, req);
      return true;
    }
    if (pathname === '/api/git/commit-detail' && method === 'GET') {
      const sha = url.searchParams.get('sha') || '';
      const detail = await ctx.gitInspector.getCommitDetail(host, cwd, sha);
      ctx.sendJson(res, 200, detail, req);
      return true;
    }
    if (pathname === '/api/git/generate-message' && method === 'POST') {
      const result = await ctx.gitInspector.generateCommitMessage(host, cwd);
      ctx.sendJson(res, 200, result, req);
      return true;
    }
  }

  // ==================== WORKSPACE FILES, OFFICE RENDER, UPLOAD & CLONE ====================
  if (pathname === '/api/workspace/office-render' && method === 'GET') {
    const sessionId = url.searchParams.get('sessionId') || '';
    const filePath = url.searchParams.get('path') || '';
    const parsed = parseUnifiedSessionId(sessionId);
    if (!parsed || !filePath) throw routeError(400, 'sessionId and path are required');
    const rpc = await ctx.gateway.getRpcClient(parsed.hostId);
    const renderArgs = { workspaceFileScopeId: parsed.rawId, path: filePath, priority: 'foreground' };
    const renderVia = (endpoint: string) =>
      rpc.callUnaryWithAttachments<{ pdf?: Buffer; mimeType?: string }>(
        endpoint,
        { args: renderArgs },
        (value, attachments) => {
          const firstBuf = attachments.values().next().value as Buffer | undefined;
          const v = (value ?? {}) as Record<string, unknown>;
          return {
            pdf: firstBuf,
            mimeType: typeof v.mimeType === 'string' ? v.mimeType : 'application/pdf',
          };
        },
      );
    let rendered = await renderVia('officeKit/render');
    if (!rendered.ok && rendered.error?.code === 'capability-unavailable') {
      rendered = await renderVia('officeToPdf/render');
    }
    if (!rendered.ok || !rendered.value.pdf) {
      throw routeError(rendered.ok ? 404 : 502, rendered.ok ? 'No rendered PDF returned' : rendered.error.message);
    }
    res.writeHead(200, {
      'Content-Type': rendered.value.mimeType || 'application/pdf',
      'Content-Length': String(rendered.value.pdf.length),
      'Cache-Control': 'private, max-age=60',
      ...ctx.getCorsHeaders(req),
    });
    res.end(rendered.value.pdf);
    return true;
  }

  if (pathname === '/api/workspace/files' && method === 'GET') {
    const hostId = url.searchParams.get('hostId') || '';
    const workspace = url.searchParams.get('workspace') || '';
    const q = url.searchParams.get('q') || '';
    const sessionId = url.searchParams.get('sessionId') || '';
    const parsedSession = sessionId ? parseUnifiedSessionId(sessionId) : undefined;

    // Try DSH native `fileReferences/list` first if sessionId is provided
    if (sessionId) {
      const parsed = parseUnifiedSessionId(sessionId);
      if (parsed && ctx.gateway.isHostConnected(parsed.hostId)) {
        const rpc = await ctx.gateway.getRpcClient(parsed.hostId);
        const refRes = await rpc.call<unknown>('fileReferences/list', {
          agentId: parsed.rawId,
          query: q,
        });
        if (refRes.ok && Array.isArray(refRes.value)) {
          const items = (refRes.value as Array<Record<string, unknown>>).map((r) => ({
            kind: r.kind === 'dir' ? ('folder' as const) : ('file' as const),
            label: String(r.label ?? r.path ?? ''),
            value: String(r.path ?? r.value ?? ''),
            detail: typeof r.detail === 'string' ? r.detail : undefined,
          }));
          ctx.sendJson(res, 200, { items }, req);
          return true;
        }
      }
    }

    const host = resolveTargetHost(ctx, hostId || parsedSession?.hostId);
    if (!host) throw routeError(404, `Host not found: ${hostId}`);
    const fileLimit = Math.max(1, Math.min(500, optionalIntParam(url, 'limit', 80) ?? 80));
    const items = await (ctx.workspaceInspector.listWorkspaceFiles as any)(
      ctx.executor,
      host,
      workspace,
      q,
      fileLimit,
      {
        activeWorkspaces: ctx.getActiveWorkspacesForHost(host.id),
        homeDir: ctx.homeDir,
        dshGateway: ctx.gateway,
        sessionId: sessionId || undefined,
      },
    );
    ctx.sendJson(res, 200, { items }, req);
    return true;
  }

  if (pathname === '/api/workspace/mentions' && method === 'GET') {
    const hostId = url.searchParams.get('hostId') || '';
    const workspace = url.searchParams.get('workspace') || '';
    const q = url.searchParams.get('q') || '';
    const kind = (url.searchParams.get('kind') || undefined) as ExtendedMentionKind | undefined;
    const sessionId = url.searchParams.get('sessionId') || undefined;
    const parsedSession = sessionId ? parseUnifiedSessionId(sessionId) : undefined;
    const host = resolveTargetHost(ctx, hostId || parsedSession?.hostId);
    if (!host) throw routeError(404, `Host not found: ${hostId}`);
    const [mcpServers, terminals] = await Promise.all([
      ctx.inspector.getMcpServers(host).catch(() => []),
      Promise.resolve(ctx.terminalManager.listTabs()),
    ]);
    const items = await (ctx.workspaceInspector.listWorkspaceMentions as any)(
      ctx.executor,
      host,
      workspace,
      q,
      {
        kind,
        limit: optionalIntParam(url, 'limit', 60),
        activeWorkspaces: ctx.getActiveWorkspacesForHost(host.id),
        homeDir: ctx.homeDir,
        sessions: ctx.getMergedSessions(),
        mcpServers: mcpServers.map((s) => ({
          name: s.name,
          status: s.status,
          toolsCount: s.toolsCount,
        })),
        terminals: terminals.map((t) => ({
          id: t.id,
          title: t.title || t.id,
          cwd: t.cwd || '',
        })),
        dshGateway: ctx.gateway,
        sessionId,
      },
    );
    ctx.sendJson(res, 200, { items }, req);
    return true;
  }

  if (pathname === '/api/workspace/tree' && method === 'GET') {
    const hostId = url.searchParams.get('hostId') || '';
    const workspace = url.searchParams.get('workspace') || '';
    const relPath = url.searchParams.get('path') || '';
    const sessionId = url.searchParams.get('sessionId') || undefined;
    const parsedSession = sessionId ? parseUnifiedSessionId(sessionId) : undefined;
    const host = resolveTargetHost(ctx, hostId || parsedSession?.hostId);
    if (!host) throw routeError(404, `Host not found: ${hostId}`);
    const ws = ctx.workspaceInspector as any;
    const treeFn = typeof ws.readWorkspaceTree === 'function' ? ws.readWorkspaceTree : ws.listDirectoryTree;
    const result = await treeFn(
      ctx.executor,
      host,
      workspace,
      relPath,
      ctx.getActiveWorkspacesForHost(host.id),
      ctx.homeDir,
      { dshGateway: ctx.gateway, sessionId },
    );
    ctx.sendJson(res, 200, result, req);
    return true;
  }

  if (pathname === '/api/workspace/file') {
    if (method === 'GET') {
      const hostId = url.searchParams.get('hostId') || '';
      const workspace = url.searchParams.get('workspace') || '';
      const relPath = url.searchParams.get('path') || '';
      const rawOffset = optionalIntParam(url, 'offset', 0) ?? 0;
      const offset = Math.max(0, rawOffset);
      const rawLength = optionalIntParam(url, 'length', 262144) ?? 262144;
      const length = Math.max(1, rawLength);
      const sessionId = url.searchParams.get('sessionId') || undefined;
      const parsedSession = sessionId ? parseUnifiedSessionId(sessionId) : undefined;
      const host = resolveTargetHost(ctx, hostId || parsedSession?.hostId);
      if (!host) throw routeError(404, `Host not found: ${hostId}`);
      const result = await (ctx.workspaceInspector.readWorkspaceFile as any)(
        ctx.executor,
        host,
        workspace,
        relPath,
        ctx.getActiveWorkspacesForHost(host.id),
        ctx.homeDir,
        { offset, length, dshGateway: ctx.gateway, sessionId },
      );
      ctx.sendJson(res, 200, result, req);
      return true;
    }
    const body = await ctx.readBodyJson(req, 16 * 1024 * 1024);
    const host = resolveTargetHost(ctx, typeof body.hostId === 'string' ? body.hostId : undefined);
    if (!host) throw routeError(404, 'Host not found');
    const workspace = String(body.workspace || '');
    const relPath = String(body.path || '');
    if (method === 'PUT') {
      const result = await ctx.workspaceInspector.writeWorkspaceFile(
        ctx.executor,
        host,
        workspace,
        relPath,
        String(body.content ?? ''),
        body.encoding === 'base64' ? 'base64' : 'utf8',
        ctx.getActiveWorkspacesForHost(host.id),
        ctx.homeDir,
      );
      ctx.sendJson(res, 200, result, req);
      return true;
    }
    if (method === 'DELETE') {
      const result = await ctx.workspaceInspector.deleteWorkspacePath(
        ctx.executor,
        host,
        workspace,
        relPath,
        ctx.getActiveWorkspacesForHost(host.id),
        ctx.homeDir,
      );
      ctx.sendJson(res, 200, result, req);
      return true;
    }
  }

  if (pathname === '/api/workspace/mkdir' && method === 'POST') {
    const body = await ctx.readBodyJson(req);
    const host = resolveTargetHost(ctx, typeof body.hostId === 'string' ? body.hostId : undefined);
    if (!host) throw routeError(404, 'Host not found');
    const result = await ctx.workspaceInspector.createWorkspaceDir(
      ctx.executor,
      host,
      String(body.workspace || ''),
      String(body.path || ''),
      ctx.getActiveWorkspacesForHost(host.id),
      ctx.homeDir,
    );
    ctx.sendJson(res, 200, result, req);
    return true;
  }

  if (pathname === '/api/workspace/rename' && method === 'POST') {
    const body = await ctx.readBodyJson(req);
    const host = resolveTargetHost(ctx, typeof body.hostId === 'string' ? body.hostId : undefined);
    if (!host) throw routeError(404, 'Host not found');
    const result = await ctx.workspaceInspector.renameWorkspacePath(
      ctx.executor,
      host,
      String(body.workspace || ''),
      String(body.fromPath || ''),
      String(body.toPath || ''),
      ctx.getActiveWorkspacesForHost(host.id),
      ctx.homeDir,
    );
    ctx.sendJson(res, 200, result, req);
    return true;
  }

  if (pathname === '/api/workspace/download' && method === 'GET') {
    const hostId = url.searchParams.get('hostId') || '';
    const workspace = url.searchParams.get('workspace') || '';
    const relPath = url.searchParams.get('path') || '';
    const sessionId = url.searchParams.get('sessionId') || undefined;
    const parsedSession = sessionId ? parseUnifiedSessionId(sessionId) : undefined;
    const host = resolveTargetHost(ctx, hostId || parsedSession?.hostId);
    if (!host) throw routeError(404, `Host not found: ${hostId}`);
    await (ctx.workspaceInspector.streamWorkspaceDownload as any)({
      executor: ctx.executor,
      host,
      workspace,
      relPath,
      activeWorkspaces: ctx.getActiveWorkspacesForHost(host.id),
      localHomeDir: ctx.homeDir,
      dshGateway: ctx.gateway,
      sessionId,
      req,
      res,
      corsHeaders: ctx.getCorsHeaders(req),
    });
    return true;
  }

  if (pathname === '/api/workspace/search' && method === 'GET') {
    const hostId = url.searchParams.get('hostId') || '';
    const workspace = url.searchParams.get('workspace') || '';
    const q = url.searchParams.get('q') || '';
    const limit = Math.max(1, Math.min(200, optionalIntParam(url, 'limit', 50) ?? 50));
    const sessionId = url.searchParams.get('sessionId') || undefined;
    const parsedSession = sessionId ? parseUnifiedSessionId(sessionId) : undefined;
    const host = resolveTargetHost(ctx, hostId || parsedSession?.hostId);
    if (!host) throw routeError(404, `Host not found: ${hostId}`);
    const result = await (ctx.workspaceInspector.searchWorkspaceCode as any)(
      ctx.executor,
      host,
      workspace,
      q,
      {
        limit,
        regex: parseBoolParam(url.searchParams.get('regex')),
        caseSensitive: parseBoolParam(url.searchParams.get('caseSensitive')),
        wholeWord: parseBoolParam(url.searchParams.get('wholeWord')),
        glob: url.searchParams.get('glob') || undefined,
        activeWorkspaces: ctx.getActiveWorkspacesForHost(host.id),
        homeDir: ctx.homeDir,
        dshGateway: ctx.gateway,
        sessionId,
      },
    );
    ctx.sendJson(res, 200, result, req);
    return true;
  }

  if (pathname === '/api/workspace/upload' && method === 'POST') {
    const body = await ctx.readBodyJson(req, 32 * 1024 * 1024);
    const host = resolveTargetHost(ctx, typeof body.hostId === 'string' ? body.hostId : undefined);
    if (!host) throw routeError(404, 'Host not found');
    const name = String(body.name || 'attachment.bin');
    const mimeType = String(body.mimeType || 'application/octet-stream');
    const dataBase64 = String(body.dataBase64 || '');
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : undefined;
    const buf = Buffer.from(dataBase64, 'base64');

    // Stage directly into DSH binary upload endpoint when sessionId is present
    if (sessionId) {
      const parsed = parseUnifiedSessionId(sessionId);
      if (parsed && ctx.gateway.isHostConnected(parsed.hostId)) {
        const rpc = await ctx.gateway.getRpcClient(parsed.hostId);
        const up = await rpc.uploadFileBinary(parsed.rawId, name, buf);
        if (up.ok) {
          ctx.sendJson(
            res,
            200,
            {
              attachment: {
                name: up.value.name || name,
                mimeType: up.value.mimeType || mimeType,
                size: up.value.size ?? buf.length,
                receiptId: up.value.receiptId,
              },
            },
            req,
          );
          return true;
        }
      }
    }

    const attachment = await ctx.workspaceInspector.saveUploadedAttachment({
      executor: ctx.executor,
      host,
      localHomeDir: ctx.homeDir,
      dataDir: ctx.store.dataDir,
      name,
      mimeType,
      buffer: buf,
      rawSessionId: sessionId ? parseUnifiedSessionId(sessionId)?.rawId : undefined,
    });
    ctx.sendJson(res, 200, { attachment }, req);
    return true;
  }

  if (pathname === '/api/workspace/clone' && method === 'POST') {
    const rawBody = await ctx.readBodyJson(req);
    const body = rawBody as unknown as CloneWorkspaceRequest & { hostId?: string; repoUrl?: string };
    const host = resolveTargetHost(ctx, body.hostId);
    if (!host) throw routeError(404, `Host not found: ${body.hostId ?? ''}`);
    const gitUrl = (body.gitUrl || body.repoUrl || '').trim();
    if (!gitUrl) throw routeError(400, 'gitUrl is required');
    const targetPath = (body.targetPath || path.posix.join(host.defaultWorkspaces[0] || '~', `repo-${Date.now()}`)).trim();
    const parentDir = path.posix.dirname(targetPath);
    const branchArg = body.branch?.trim() ? `-b '${body.branch.trim().replace(/'/g, `'\\''`)}'` : '';
    const cmd = `mkdir -p '${parentDir.replace(/'/g, `'\\''`)}' && git clone ${branchArg} '${gitUrl.replace(
      /'/g,
      `'\\''`,
    )}' '${targetPath.replace(/'/g, `'\\''`)}'`;
    const out = await ctx.executor.runShell(host, cmd, { timeoutMs: 110_000 });
    ctx.sendJson(res, 200, { ok: true, workspace: targetPath, output: `${out.stdout}\n${out.stderr}`.trim() }, req);
    return true;
  }

  if (pathname === '/api/dictation/transcribe' && method === 'POST') {
    const rawBuf = await ctx.workspaceInspector.readRawRequestBuffer(req, 20 * 1024 * 1024);
    const ct = req.headers['content-type'] || '';
    const parts = ctx.workspaceInspector.parseMultipartFormData(rawBuf, ct);
    const audioPart = parts.find((p) => p.name === 'audio');
    if (!audioPart) throw routeError(400, 'audio field is required');
    const langPart = parts.find((p) => p.name === 'lang')?.data.toString('utf8');
    const hostIdPart = parts.find((p) => p.name === 'hostId')?.data.toString('utf8');
    const sessionIdPart = parts.find((p) => p.name === 'sessionId')?.data.toString('utf8');
    const parsedSession = sessionIdPart ? parseUnifiedSessionId(sessionIdPart) : undefined;
    const host = resolveTargetHost(ctx, hostIdPart || parsedSession?.hostId);
    if (!host) throw routeError(404, 'Host not found');
    const result = await ctx.workspaceInspector.transcribeDictationAudio({
      executor: ctx.executor,
      host,
      audioBuffer: audioPart.data,
      mimeType: audioPart.contentType || 'audio/webm',
      lang: langPart || undefined,
      dshGateway: ctx.gateway,
      sessionId: sessionIdPart || undefined,
    });
    ctx.sendJson(res, 200, result, req);
    return true;
  }

  // ==================== DSH MODELS, PROVIDERS, CREDENTIALS, PRESETS, USAGE, ACCOUNT ====================
  if (pathname === '/api/models' && method === 'GET') {
    const host = resolveTargetHost(ctx, url.searchParams.get('hostId'));
    if (!host) {
      ctx.sendJson(res, 200, { models: [] }, req);
      return true;
    }
    const refresh = url.searchParams.get('refresh') === '1';
    const models = refresh ? await ctx.inspector.getModels(host) : ctx.inspector.getCachedModels(host.id);
    const finalModels = models.length > 0 ? models : await ctx.inspector.getModels(host);
    ctx.sendJson(res, 200, { models: finalModels }, req);
    return true;
  }

  if (pathname === '/api/providers' && method === 'GET') {
    const host = resolveTargetHost(ctx, url.searchParams.get('hostId'));
    if (!host) throw routeError(404, 'Host not found');
    const providers = await ctx.inspector.listProviders(host);
    ctx.sendJson(res, 200, { providers }, req);
    return true;
  }

  if (pathname === '/api/providers/discover' && method === 'POST') {
    const body = await ctx.readBodyJson(req);
    const host = resolveTargetHost(ctx, typeof body.hostId === 'string' ? body.hostId : undefined);
    if (!host) throw routeError(404, 'Host not found');
    const models = await ctx.inspector.discoverModels(
      host,
      String(body.settingsNs || ''),
      (body.request ?? {}) as Record<string, unknown>,
    );
    ctx.sendJson(res, 200, { models }, req);
    return true;
  }

  if (pathname === '/api/credentials') {
    if (method === 'GET') {
      const host = resolveTargetHost(ctx, url.searchParams.get('hostId'));
      if (!host) throw routeError(404, 'Host not found');
      const refs = (url.searchParams.get('refs') || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const credentials = await ctx.inspector.getCredentials(host, refs);
      ctx.sendJson(res, 200, { credentials }, req);
      return true;
    }
    const body = await ctx.readBodyJson(req);
    const host = resolveTargetHost(ctx, typeof body.hostId === 'string' ? body.hostId : undefined);
    if (!host) throw routeError(404, 'Host not found');
    const ref = String(body.ref || '').trim();
    if (!ref) throw routeError(400, 'ref is required');
    if (method === 'PUT' || method === 'POST') {
      const value = String(body.value ?? '');
      const result = await ctx.inspector.setCredential(host, ref, value);
      if (!result.ok) throw routeError(400, result.error.message);
      ctx.sendJson(res, 200, { ok: true }, req);
      return true;
    }
    if (method === 'DELETE') {
      const result = await ctx.inspector.unsetCredential(host, ref);
      if (!result.ok) throw routeError(400, result.error.message);
      ctx.sendJson(res, 200, { ok: true }, req);
      return true;
    }
  }

  if (pathname === '/api/agent-presets' && method === 'GET') {
    const host = resolveTargetHost(ctx, url.searchParams.get('hostId'));
    if (!host) {
      ctx.sendJson(res, 200, { presets: [] }, req);
      return true;
    }
    const presets = await ctx.inspector.getAgentPresets(host);
    ctx.sendJson(res, 200, { presets }, req);
    return true;
  }

  const agentPresetReadMatch = pathname.match(/^\/api\/agent-presets\/([^/]+)$/);
  if (agentPresetReadMatch && method === 'GET') {
    const host = resolveTargetHost(ctx, url.searchParams.get('hostId'));
    if (!host) throw routeError(404, 'Host not found');
    const doc = await ctx.inspector.readAgentPreset(host, safeDecode(agentPresetReadMatch[1]));
    if (!doc) throw routeError(404, 'Agent preset not found');
    ctx.sendJson(res, 200, { preset: doc }, req);
    return true;
  }

  if (pathname === '/api/permission-presets' && method === 'GET') {
    const host = resolveTargetHost(ctx, url.searchParams.get('hostId'));
    if (!host) {
      ctx.sendJson(res, 200, { presets: [] }, req);
      return true;
    }
    const presets = await ctx.inspector.getPermissionPresets(host);
    ctx.sendJson(res, 200, { presets }, req);
    return true;
  }

  if (pathname === '/api/usage' && method === 'GET') {
    const host = resolveTargetHost(ctx, url.searchParams.get('hostId'));
    if (!host) {
      ctx.sendJson(res, 200, { usage: null }, req);
      return true;
    }
    const usage = await ctx.inspector.getUsage(host).catch(() => ctx.inspector.getCachedUsage(host.id));
    ctx.sendJson(res, 200, { usage }, req);
    return true;
  }

  if (pathname === '/api/account' && method === 'GET') {
    const host = resolveTargetHost(ctx, url.searchParams.get('hostId'));
    if (!host) throw routeError(404, 'Host not found');
    const account = await ctx.inspector.getAccountInfo(host);
    ctx.sendJson(res, 200, account, req);
    return true;
  }

  // ==================== DSH PLUGIN MANAGER & PLUGIN MARKET ====================
  if (pathname === '/api/marketplace' && method === 'GET') {
    const host = resolveTargetHost(ctx, url.searchParams.get('hostId'));
    if (!host) throw routeError(404, 'Host not found');
    const catalog = await ctx.inspector.getMarketplaceCatalog(host, url.searchParams.get('q') || '');
    ctx.sendJson(res, 200, catalog, req);
    return true;
  }

  if ((pathname === '/api/marketplace/indexes' || pathname === '/api/marketplace/link') && method === 'POST') {
    const body = await ctx.readBodyJson(req);
    const host = resolveTargetHost(ctx, typeof body.hostId === 'string' ? body.hostId : undefined);
    if (!host) throw routeError(404, 'Host not found');
    const indexes = Array.isArray(body.indexes)
      ? body.indexes
      : [{ name: String(body.name || 'custom'), url: String(body.target || body.url || '') }];
    const result = await ctx.inspector.setMarketIndexes(host, indexes);
    if (!result.ok) throw routeError(400, result.error.message);
    ctx.sendJson(res, 200, { ok: true }, req);
    return true;
  }

  if (pathname === '/api/plugins' && method === 'GET') {
    const host = resolveTargetHost(ctx, url.searchParams.get('hostId'));
    if (!host) {
      ctx.sendJson(res, 200, { plugins: [] }, req);
      return true;
    }
    const plugins = await ctx.inspector.getPlugins(host);
    ctx.sendJson(res, 200, { plugins }, req);
    return true;
  }

  if (pathname === '/api/plugins/inspect' && method === 'POST') {
    const body = await ctx.readBodyJson(req);
    const host = resolveTargetHost(ctx, typeof body.hostId === 'string' ? body.hostId : undefined);
    if (!host) throw routeError(404, 'Host not found');
    const result = await ctx.inspector.inspectPlugin(
      host,
      String(body.spec || body.target || ''),
      typeof body.registry === 'string' ? body.registry : undefined,
    );
    if (!result.ok) throw routeError(400, result.error.message);
    ctx.sendJson(res, 200, { ok: true, inspection: result.value }, req);
    return true;
  }

  if (pathname === '/api/plugins/install' && method === 'POST') {
    const body = await ctx.readBodyJson(req);
    const host = resolveTargetHost(ctx, typeof body.hostId === 'string' ? body.hostId : undefined);
    if (!host) throw routeError(404, 'Host not found');
    const spec = String(body.spec || body.target || '').trim();
    if (!spec) throw routeError(400, 'spec or target is required');
    const options = (body.options && typeof body.options === 'object' ? body.options : {}) as Record<string, unknown>;
    const replaces = typeof body.replaces === 'string' ? body.replaces : undefined;
    const result = await ctx.inspector.installOrReplacePlugin(host, spec, options, replaces);
    if (!result.ok) throw routeError(400, result.error.message);
    const plugins = await ctx.inspector.getPlugins(host);
    ctx.sendJson(res, 200, { ok: true, result: result.value, plugins }, req);
    return true;
  }

  const pluginInstallActionMatch = pathname.match(/^\/api\/plugins\/install\/([^/]+)\/(wait|cancel)$/);
  if (pluginInstallActionMatch && method === 'POST') {
    const requestId = safeDecode(pluginInstallActionMatch[1]);
    const action = pluginInstallActionMatch[2];
    const body = await ctx.readBodyJson(req);
    const host = resolveTargetHost(ctx, typeof body.hostId === 'string' ? body.hostId : undefined);
    if (!host) throw routeError(404, 'Host not found');
    const result =
      action === 'wait'
        ? await ctx.inspector.waitForPluginInstall(host, requestId)
        : await ctx.inspector.cancelPluginInstall(host, requestId);
    if (!result.ok) throw routeError(400, result.error.message);
    ctx.sendJson(res, 200, { ok: true, result: result.value }, req);
    return true;
  }

  // Literal /api/plugins/* routes MUST be registered before /^\/api\/plugins\/([^/]+)$/
  if (pathname === '/api/plugins/marketplace' && method === 'GET') {
    const host = resolveTargetHost(ctx, url.searchParams.get('hostId'));
    if (!host) {
      ctx.sendJson(res, 200, { shelves: [], entries: [], linkedMarketplaces: [] }, req);
      return true;
    }
    const catalog = await ctx.inspector.getMarketplaceCatalog(host, url.searchParams.get('q') || '');
    ctx.sendJson(res, 200, catalog, req);
    return true;
  }

  if (pathname === '/api/plugins/accounts' && method === 'GET') {
    const host = resolveTargetHost(ctx, url.searchParams.get('hostId'));
    const providers = await loadPluginAccounts(ctx, host);
    ctx.sendJson(res, 200, { providers, accounts: providers }, req);
    return true;
  }

  if (pathname === '/api/plugins/create' && method === 'POST') {
    await ctx.readBodyJson(req).catch(() => ({}));
    throw routeError(
      501,
      '当前 DSH 宿主通过 pluginManager/installBundle 管理插件包，不支持远程创建空插件脚手架；请先创建插件包再使用安装功能',
    );
  }

  if (pathname === '/api/plugins/import' && method === 'POST') {
    await ctx.readBodyJson(req).catch(() => ({}));
    throw routeError(
      501,
      'DSH 不支持从旧 Agy/Gemini 配置自动导入插件包；请通过 POST /api/plugins/install 安装插件',
    );
  }

  if (pathname === '/api/plugins/validate' && method === 'POST') {
    const body = await ctx.readBodyJson(req);
    const host = resolveTargetHost(ctx, typeof body.hostId === 'string' ? body.hostId : undefined);
    if (!host) throw routeError(404, 'Host not found');
    const target = String(body.target || body.spec || '').trim();
    if (!target) {
      const plugins = await ctx.inspector.getPlugins(host);
      ctx.sendJson(
        res,
        200,
        { ok: true, output: `未指定 target；当前 DSH 宿主已加载 ${plugins.length} 个插件条目，未发现未知目标。` },
        req,
      );
      return true;
    }
    if (!ctx.gateway.isHostConnected(host.id)) {
      ctx.sendJson(res, 200, { ok: false, output: `宿主未连接：${host.name}` }, req);
      return true;
    }
    const inspection = await ctx.inspector
      .inspectPlugin(host, target, typeof body.registry === 'string' ? body.registry : undefined)
      .catch((err) => ({ ok: false as const, error: { message: err instanceof Error ? err.message : String(err) } }));
    ctx.sendJson(
      res,
      200,
      {
        ok: inspection.ok,
        output: inspection.ok
          ? `DSH pluginManager/inspect 校验通过：${target}`
          : `校验失败：${inspection.error?.message || '未知错误'}`,
      },
      req,
    );
    return true;
  }

  const pluginUpdateMatch = pathname.match(/^\/api\/plugins\/([^/]+)\/update$/);
  if (pluginUpdateMatch && method === 'POST') {
    const name = safeDecode(pluginUpdateMatch[1]);
    const body = await ctx.readBodyJson(req);
    const host = resolveTargetHost(ctx, typeof body.hostId === 'string' ? body.hostId : undefined);
    if (!host) throw routeError(404, 'Host not found');
    if (!ctx.gateway.isHostConnected(host.id)) {
      throw routeError(503, `宿主未连接，无法更新插件：${host.name}`);
    }
    const rpc = await ctx.gateway.getRpcClient(host.id);
    const version = typeof body.version === 'string' && body.version.trim() ? body.version.trim() : undefined;
    const updateRes = await rpc.call('pluginManager/updateBundle', {
      name,
      ...(version ? { version } : {}),
    });
    if (!updateRes.ok) {
      const status =
        updateRes.error.code === 'capability-unavailable' || updateRes.error.code === 'gateway/method-unavailable'
          ? 501
          : 400;
      throw routeError(status, updateRes.error.message || `更新插件失败：${name}`);
    }
    const plugins = await ctx.inspector.getPlugins(host);
    const value = updateRes.value as Record<string, unknown> | undefined;
    let output = '';
    if (value && typeof value === 'object') {
      if (typeof value.message === 'string') output = value.message;
      if (typeof value.requestId === 'string') {
        output = output || `已提交更新请求（requestId: ${value.requestId}）`;
      }
    }
    ctx.sendJson(res, 200, { ok: true, plugins, output, result: updateRes.value }, req);
    return true;
  }

  const pluginVariablesMatch = pathname.match(/^\/api\/plugins\/([^/]+)\/variables$/);
  if (pluginVariablesMatch && method === 'GET') {
    const name = safeDecode(pluginVariablesMatch[1]);
    const host = resolveTargetHost(ctx, url.searchParams.get('hostId'));
    if (!host) throw routeError(404, 'Host not found');
    const plugins = await ctx.inspector.getPlugins(host).catch(() => []);
    const plugin = plugins.find((p) => p.name === name || p.id === name || p.bundleName === name);
    const namespaces = await ctx.inspector.getHostSettings(host).catch(() => []);
    const nsView = findPluginSettingsNamespace(namespaces, plugin?.name || name);
    const variables: PluginVariableSpec[] = [];
    if (Array.isArray(plugin?.variables) && plugin.variables.length > 0) {
      for (const spec of plugin.variables) {
        const current = nsView?.values?.[spec.name];
        variables.push({
          ...spec,
          ...(current !== undefined
            ? { value: typeof current === 'string' ? current : JSON.stringify(current) }
            : {}),
        });
      }
    } else if (nsView) {
      variables.push(...variablesFromNamespaceValues(nsView.values));
    }
    ctx.sendJson(res, 200, { variables }, req);
    return true;
  }

  if (pluginVariablesMatch && method === 'PUT') {
    const name = safeDecode(pluginVariablesMatch[1]);
    const body = await ctx.readBodyJson(req);
    const host = resolveTargetHost(ctx, typeof body.hostId === 'string' ? body.hostId : undefined);
    if (!host) throw routeError(404, 'Host not found');
    const values =
      body.values && typeof body.values === 'object' && !Array.isArray(body.values)
        ? (body.values as Record<string, unknown>)
        : {};
    const namespaces = await ctx.inspector.getHostSettings(host).catch(() => []);
    const nsView = findPluginSettingsNamespace(namespaces, name);
    if (!nsView) {
      ctx.sendJson(
        res,
        200,
        {
          ok: true,
          variables: [],
          persisted: false,
          note: '当前 DSH 宿主未暴露该插件的设置命名空间；请通过插件配置（cordis patch）设置变量',
        },
        req,
      );
      return true;
    }
    const updateRes = await ctx.inspector.updateHostSettings(host, nsView.ns, values);
    if (!updateRes.ok) throw routeError(400, updateRes.error.message);
    const refreshed = await ctx.inspector.getHostSettings(host).catch(() => []);
    const nsAfter = refreshed.find((n) => n.ns === nsView.ns);
    ctx.sendJson(
      res,
      200,
      { ok: true, variables: variablesFromNamespaceValues(nsAfter?.values), persisted: true },
      req,
    );
    return true;
  }

  const pluginAuthConnectMatch = pathname.match(/^\/api\/plugins\/([^/]+)\/auth\/([^/]+)\/connect$/);
  if (pluginAuthConnectMatch && method === 'POST') {
    const pluginName = safeDecode(pluginAuthConnectMatch[1]);
    const providerId = safeDecode(pluginAuthConnectMatch[2]);
    const body = await ctx.readBodyJson(req);
    const host = resolveTargetHost(ctx, typeof body.hostId === 'string' ? body.hostId : undefined);
    const providers = await loadPluginAccounts(ctx, host);
    if (!host || !ctx.gateway.isHostConnected(host.id)) {
      ctx.sendJson(
        res,
        200,
        { ok: false, providers, output: 'DSH 宿主当前未连接，无法启动插件账号认证' },
        req,
      );
      return true;
    }
    try {
      const rpc = await ctx.gateway.getRpcClient(host.id);
      // DSH account sign-in for the built-in DeepSeek account.
      if (/deepseek/i.test(providerId) || /deepseek/i.test(pluginName)) {
        const clientMeta = {
          version: '1.0.0',
          locale: 'zh-CN',
          timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
        };
        const out = await rpc.callUnary<Record<string, unknown>>('account/startSignIn', {
          client: clientMeta,
          callbackOrigin: `${url.protocol === 'https:' ? 'https' : 'http'}://${req.headers.host || `127.0.0.1:${ctx.selfServerPort || 47910}`}`,
          loginSource: 'web',
        });
        const attempt = (out.ok ? out.value?.attempt ?? {} : {}) as Record<string, unknown>;
        const authUrl = typeof attempt.authorizeUrl === 'string' ? attempt.authorizeUrl : undefined;
        ctx.sendJson(
          res,
          200,
          {
            ok: out.ok,
            ...(authUrl ? { authUrl } : {}),
            providers: await loadPluginAccounts(ctx, host),
            output: out.ok ? '已触发 DSH 账号登录' : out.error.message,
          },
          req,
        );
        return true;
      }
      // MCP connector accounts (key format: mcp:<server>).
      const out = await rpc.callUnary<unknown>('connectorAccounts/start', {
        key: `mcp:${providerId}`,
        operation: 'connect',
      });
      ctx.sendJson(
        res,
        200,
        {
          ok: out.ok,
          providers: await loadPluginAccounts(ctx, host),
          output: out.ok
            ? `已启动 DSH 插件账号授权（${providerId}），请按 DSH 提示在浏览器完成登录`
            : `当前 DSH 宿主不支持该插件账号授权：${out.error.message}`,
        },
        req,
      );
    } catch (err) {
      ctx.sendJson(
        res,
        200,
        {
          ok: false,
          providers,
          output: `启动插件账号认证失败：${err instanceof Error ? err.message : String(err)}`,
        },
        req,
      );
    }
    return true;
  }

  const pluginAuthDisconnectMatch = pathname.match(/^\/api\/plugins\/([^/]+)\/auth\/([^/]+)\/([^/]+)$/);
  if (pluginAuthDisconnectMatch && method === 'DELETE') {
    const pluginName = safeDecode(pluginAuthDisconnectMatch[1]);
    const providerId = safeDecode(pluginAuthDisconnectMatch[2]);
    const host = resolveTargetHost(ctx, url.searchParams.get('hostId'));
    if (!host || !ctx.gateway.isHostConnected(host.id)) {
      ctx.sendJson(res, 200, { ok: false, providers: [], output: 'DSH 宿主当前未连接' }, req);
      return true;
    }
    try {
      const rpc = await ctx.gateway.getRpcClient(host.id);
      if (/deepseek/i.test(providerId) || /deepseek/i.test(pluginName)) {
        const clientMeta = {
          version: '1.0.0',
          locale: 'zh-CN',
          timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
        };
        const out = await rpc.callUnary<unknown>('account/signOut', { client: clientMeta });
        ctx.sendJson(
          res,
          200,
          {
            ok: out.ok,
            providers: await loadPluginAccounts(ctx, host),
            output: out.ok ? '已退出 DSH 账号' : out.error.message,
          },
          req,
        );
        return true;
      }
      const out = await rpc.callUnary<unknown>('connectorAccounts/start', {
        key: `mcp:${providerId}`,
        operation: 'sign-out',
      });
      ctx.sendJson(
        res,
        200,
        {
          ok: out.ok,
          providers: await loadPluginAccounts(ctx, host),
          output: out.ok ? '已启动插件账号退出' : `当前 DSH 宿主不支持该插件账号退出：${out.error.message}`,
        },
        req,
      );
    } catch (err) {
      ctx.sendJson(
        res,
        200,
        {
          ok: false,
          providers: await loadPluginAccounts(ctx, host),
          output: `退出插件账号失败：${err instanceof Error ? err.message : String(err)}`,
        },
        req,
      );
    }
    return true;
  }

  const pluginToggleMatch = pathname.match(/^\/api\/plugins\/([^/]+)\/toggle$/);
  if (pluginToggleMatch && method === 'POST') {
    const name = safeDecode(pluginToggleMatch[1]);
    const body = await ctx.readBodyJson(req);
    const host = resolveTargetHost(ctx, typeof body.hostId === 'string' ? body.hostId : undefined);
    if (!host) throw routeError(404, 'Host not found');
    const resToggle = await ctx.inspector.setBundleEnabled(host, name, Boolean(body.enabled));
    if (!resToggle.ok) throw routeError(400, resToggle.error.message);
    const plugins = await ctx.inspector.getPlugins(host);
    ctx.sendJson(res, 200, { ok: true, plugins }, req);
    return true;
  }

  const pluginNameMatch = pathname.match(/^\/api\/plugins\/([^/]+)$/);
  if (pluginNameMatch) {
    const name = safeDecode(pluginNameMatch[1]);
    const host = resolveTargetHost(ctx, url.searchParams.get('hostId'));
    if (!host) throw routeError(404, 'Host not found');
    if (method === 'GET') {
      const plugins = await ctx.inspector.getPlugins(host);
      const found = plugins.find((p) => p.name === name || p.id === name || p.bundleName === name);
      if (!found) throw routeError(404, `Plugin not found: ${name}`);
      ctx.sendJson(res, 200, { plugin: found }, req);
      return true;
    }
    if (method === 'DELETE') {
      const delRes = await ctx.inspector.removePluginBundle(host, name);
      if (!delRes.ok) throw routeError(400, delRes.error.message);
      const plugins = await ctx.inspector.getPlugins(host);
      ctx.sendJson(res, 200, { ok: true, plugins }, req);
      return true;
    }
  }

  // ==================== MCP & SEP-1865 MCP APPS ====================
  if (pathname === '/api/mcp' && method === 'GET') {
    const host = resolveTargetHost(ctx, url.searchParams.get('hostId'));
    if (!host) {
      ctx.sendJson(res, 200, { servers: [] }, req);
      return true;
    }
    const servers = await ctx.inspector.getMcpServers(host);
    ctx.sendJson(res, 200, { servers }, req);
    return true;
  }

  if (pathname === '/api/mcp/add' && method === 'POST') {
    const body = await ctx.readBodyJson(req);
    const host = resolveTargetHost(ctx, typeof body.hostId === 'string' ? body.hostId : undefined);
    if (!host) throw routeError(404, 'Host not found');
    const name = String(body.name || '').trim();
    if (!name) throw routeError(400, 'MCP 服务器名称不能为空');
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(name)) {
      throw routeError(400, 'MCP 服务器名称只能包含字母、数字、下划线和连字符（1-32 字符）');
    }
    const commandOrUrl = String(body.commandOrUrl || body.url || body.command || '').trim();
    if (!commandOrUrl) throw routeError(400, 'commandOrUrl is required');
    const mcpNs = await findMcpNamespace(ctx, host);
    if (!mcpNs) {
      throw routeError(501, '当前 DSH 宿主未暴露可写的 MCP 配置命名空间（settings namespace `mcp`）');
    }
    const entry = buildMcpEntry({ ...body, commandOrUrl });
    const mutateRes = await mutateMcpNamespace(
      ctx,
      host,
      mcpNs.ns,
      [{ op: 'set', path: ['servers', name], value: entry }],
      { servers: { ...mcpNs.servers, [name]: entry } },
    );
    if (!mutateRes.ok) throw routeError(400, mutateRes.error.message || '写入 MCP 配置失败');
    if (ctx.gateway.isHostConnected(host.id)) {
      await ctx.gateway
        .getRpcClient(host.id)
        .then((rpc) => rpc.call('mcpManager/restart', { name }))
        .catch(() => undefined);
    }
    const servers = await ctx.inspector.getMcpServers(host).catch(() => []);
    ctx.sendJson(res, 200, { ok: true, servers }, req);
    return true;
  }

  const mcpResourcesMatch = pathname.match(/^\/api\/mcp\/([^/]+)\/resources$/);
  if (mcpResourcesMatch && method === 'GET') {
    const serverName = safeDecode(mcpResourcesMatch[1]);
    const host = resolveTargetHost(ctx, url.searchParams.get('hostId'));
    if (!host) {
      ctx.sendJson(res, 200, { resources: [] }, req);
      return true;
    }
    try {
      const bridge = getMcpAppBridgeForCtx(ctx);
      const resources = await bridge.listServerResources(host, serverName, {
        workspace: url.searchParams.get('workspace') || undefined,
        localHomeDir: ctx.homeDir,
      });
      ctx.sendJson(res, 200, { resources }, req);
    } catch (err) {
      ctx.sendJson(
        res,
        200,
        {
          resources: [],
          error: err instanceof Error ? err.message : String(err),
        },
        req,
      );
    }
    return true;
  }

  const mcpResourceMatch = pathname.match(/^\/api\/mcp\/([^/]+)\/resource$/);
  if (mcpResourceMatch && method === 'GET') {
    const serverName = safeDecode(mcpResourceMatch[1]);
    const uri = url.searchParams.get('uri') || '';
    if (!uri) throw routeError(400, 'uri is required');
    const host = resolveTargetHost(ctx, url.searchParams.get('hostId'));
    if (!host) throw routeError(404, 'Host not found');
    try {
      const bridge = getMcpAppBridgeForCtx(ctx);
      const resource = await bridge.readServerResource(host, serverName, uri, {
        workspace: url.searchParams.get('workspace') || undefined,
        localHomeDir: ctx.homeDir,
      });
      ctx.sendJson(res, 200, resource, req);
    } catch (err) {
      throw routeError(400, err instanceof Error ? err.message : String(err));
    }
    return true;
  }

  const mcpOauthMatch = pathname.match(/^\/api\/mcp\/([^/]+)\/oauth$/);
  if (mcpOauthMatch && method === 'POST') {
    const serverName = safeDecode(mcpOauthMatch[1]);
    const body = await ctx.readBodyJson(req).catch(() => ({}) as Record<string, unknown>);
    const host = resolveTargetHost(ctx, typeof body.hostId === 'string' ? body.hostId : undefined);
    if (!host || !ctx.gateway.isHostConnected(host.id)) {
      ctx.sendJson(res, 200, { ok: false, output: 'DSH 宿主当前未连接，无法启动 MCP OAuth' }, req);
      return true;
    }
    try {
      const rpc = await ctx.gateway.getRpcClient(host.id);
      const out = await rpc.callUnary<unknown>('connectorAccounts/start', {
        key: `mcp:${serverName}`,
        operation: 'connect',
      });
      const authUrl =
        out.ok && out.value && typeof out.value === 'object' && typeof (out.value as Record<string, unknown>).authorizationUrl === 'string'
          ? String((out.value as Record<string, unknown>).authorizationUrl)
          : undefined;
      ctx.sendJson(
        res,
        200,
        {
          ok: out.ok,
          ...(authUrl ? { authUrl } : {}),
          output: out.ok
            ? `已启动 DSH MCP OAuth 授权（${serverName}），请在 DSH 中完成浏览器授权`
            : `当前 DSH 宿主不支持该 MCP OAuth 流程：${out.error.message}`,
        },
        req,
      );
    } catch (err) {
      ctx.sendJson(
        res,
        200,
        {
          ok: false,
          output: `启动 MCP OAuth 失败：${err instanceof Error ? err.message : String(err)}`,
        },
        req,
      );
    }
    return true;
  }

  const mcpReloadMatch = pathname.match(/^\/api\/mcp\/([^/]+)\/reload$/);
  if (mcpReloadMatch && method === 'POST') {
    const name = safeDecode(mcpReloadMatch[1]);
    const body = await ctx.readBodyJson(req).catch(() => ({}) as Record<string, unknown>);
    const host = resolveTargetHost(ctx, typeof body.hostId === 'string' ? body.hostId : undefined);
    if (!host) throw routeError(404, 'Host not found');
    if (!ctx.gateway.isHostConnected(host.id)) {
      throw routeError(503, `宿主未连接，无法重载 MCP：${host.name}`);
    }
    const rpc = await ctx.gateway.getRpcClient(host.id);
    const restartRes = await rpc.call('mcpManager/restart', { name });
    if (!restartRes.ok) {
      const status =
        restartRes.error.code === 'capability-unavailable' || restartRes.error.code === 'gateway/method-unavailable'
          ? 501
          : 400;
      throw routeError(status, restartRes.error.message || `重载 MCP 失败：${name}`);
    }
    const servers = await ctx.inspector.getMcpServers(host).catch(() => []);
    ctx.sendJson(res, 200, { ok: true, servers }, req);
    return true;
  }

  const mcpToggleMatch = pathname.match(/^\/api\/mcp\/([^/]+)\/toggle$/);
  if (mcpToggleMatch && method === 'POST') {
    const name = safeDecode(mcpToggleMatch[1]);
    const body = await ctx.readBodyJson(req);
    const host = resolveTargetHost(ctx, typeof body.hostId === 'string' ? body.hostId : undefined);
    if (!host) throw routeError(404, 'Host not found');
    const enabled = Boolean(body.enabled);
    const mcpNs = await findMcpNamespace(ctx, host);
    if (!mcpNs) throw routeError(501, '当前 DSH 宿主未暴露可写的 MCP 配置命名空间');
    const existing = mcpNs.servers[name];
    if (!existing) throw routeError(400, `MCP 服务器不存在：${name}`);
    const nextServers = { ...mcpNs.servers, [name]: { ...existing, enabled } };
    const mutateRes = await mutateMcpNamespace(
      ctx,
      host,
      mcpNs.ns,
      [{ op: 'set', path: ['servers', name, 'enabled'], value: enabled }],
      { servers: nextServers },
    );
    if (!mutateRes.ok) throw routeError(400, mutateRes.error.message || '切换 MCP 状态失败');
    const servers = await ctx.inspector.getMcpServers(host).catch(() => []);
    ctx.sendJson(res, 200, { ok: true, servers }, req);
    return true;
  }

  const mcpItemMatch = pathname.match(/^\/api\/mcp\/([^/]+)$/);
  if (mcpItemMatch && method === 'PATCH') {
    const name = safeDecode(mcpItemMatch[1]);
    const body = await ctx.readBodyJson(req);
    const host = resolveTargetHost(ctx, typeof body.hostId === 'string' ? body.hostId : undefined);
    if (!host) throw routeError(404, 'Host not found');
    const mcpNs = await findMcpNamespace(ctx, host);
    if (!mcpNs) throw routeError(501, '当前 DSH 宿主未暴露可写的 MCP 配置命名空间');
    const existing = mcpNs.servers[name];
    const entry = buildMcpEntry(body, existing ? { ...existing } : undefined);
    const nextServers = { ...mcpNs.servers, [name]: entry };
    const mutateRes = await mutateMcpNamespace(
      ctx,
      host,
      mcpNs.ns,
      [{ op: 'set', path: ['servers', name], value: entry }],
      { servers: nextServers },
    );
    if (!mutateRes.ok) throw routeError(400, mutateRes.error.message || '更新 MCP 配置失败');
    if (ctx.gateway.isHostConnected(host.id)) {
      await ctx.gateway
        .getRpcClient(host.id)
        .then((rpc) => rpc.call('mcpManager/restart', { name }))
        .catch(() => undefined);
    }
    const servers = await ctx.inspector.getMcpServers(host).catch(() => []);
    ctx.sendJson(res, 200, { ok: true, servers }, req);
    return true;
  }

  if (mcpItemMatch && method === 'DELETE') {
    const name = safeDecode(mcpItemMatch[1]);
    const body = await ctx.readBodyJson(req).catch(() => ({}) as Record<string, unknown>);
    const host = resolveTargetHost(
      ctx,
      url.searchParams.get('hostId') || (typeof body.hostId === 'string' ? body.hostId : undefined),
    );
    if (!host) throw routeError(404, 'Host not found');
    const mcpNs = await findMcpNamespace(ctx, host);
    if (!mcpNs) throw routeError(501, '当前 DSH 宿主未暴露可写的 MCP 配置命名空间');
    const mutateRes = await mutateMcpNamespace(ctx, host, mcpNs.ns, [
      { op: 'unset', path: ['servers', name] },
    ]);
    if (!mutateRes.ok) throw routeError(400, mutateRes.error.message || '删除 MCP 配置失败');
    const servers = await ctx.inspector.getMcpServers(host).catch(() => []);
    ctx.sendJson(res, 200, { ok: true, servers }, req);
    return true;
  }

  if (pathname === '/api/mcp-app/entrypoints' && method === 'GET') {
    const host = resolveTargetHost(ctx, url.searchParams.get('hostId'));
    if (!host) {
      ctx.sendJson(res, 200, { entrypoints: [] }, req);
      return true;
    }
    const bridge = getMcpAppBridgeForCtx(ctx);
    const entrypoints = await bridge.listEntrypoints(host, {
      workspace: url.searchParams.get('workspace') || undefined,
      localHomeDir: ctx.homeDir,
    });
    ctx.sendJson(res, 200, { entrypoints }, req);
    return true;
  }

  if (pathname === '/api/mcp-app/resource' && method === 'GET') {
    const host = resolveTargetHost(ctx, url.searchParams.get('hostId'));
    if (!host) throw routeError(404, 'Host not found');
    const serverName = url.searchParams.get('serverName') || '';
    const uri = url.searchParams.get('uri') || '';
    const bridge = getMcpAppBridgeForCtx(ctx);
    const resource = await bridge.getUiResource(host, serverName, uri, { localHomeDir: ctx.homeDir });
    ctx.sendJson(res, 200, resource, req);
    return true;
  }

  if (pathname === '/api/mcp-app/call-tool' && method === 'POST') {
    const body = await ctx.readBodyJson(req);
    const host = resolveTargetHost(ctx, typeof body.hostId === 'string' ? body.hostId : undefined);
    if (!host) throw routeError(404, 'Host not found');
    const bridge = getMcpAppBridgeForCtx(ctx);
    const result = await bridge.callTool(host, {
      serverName: String(body.serverName || ''),
      toolName: String(body.toolName || ''),
      arguments: (body.arguments && typeof body.arguments === 'object' ? body.arguments : {}) as Record<string, unknown>,
      localHomeDir: ctx.homeDir,
    });
    ctx.sendJson(res, 200, result, req);
    return true;
  }

  // ==================== CUSTOMIZATIONS (SKILLS / RULES / WORKFLOWS / AGENTS / HOOKS) ====================
  if (pathname === '/api/customizations/workflows/migrate' && method === 'POST') {
    const body = await ctx.readBodyJson(req);
    const host = resolveTargetHost(ctx, typeof body.hostId === 'string' ? body.hostId : undefined);
    if (!host) throw routeError(404, 'Host not found');
    const workspace = typeof body.workspace === 'string' && body.workspace.trim() ? body.workspace.trim() : undefined;
    const targetName = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : undefined;
    const targetPath = typeof body.path === 'string' && body.path.trim() ? body.path.trim() : undefined;
    const workflows = await ctx.workspaceInspector.listCustomizations(
      ctx.executor,
      host,
      'workflows',
      workspace,
      ctx.homeDir,
    );
    const migrated: string[] = [];
    for (const wf of workflows) {
      const workflowKind = (wf as { kind?: string }).kind;
      if (workflowKind === 'python' || !wf.path || !/\.md$/i.test(wf.path)) continue;
      if (targetName && wf.name !== targetName) continue;
      if (targetPath && wf.path !== targetPath) continue;
      const raw = typeof wf.content === 'string' ? wf.content : '';
      if (!raw.trim()) continue;
      const safeName =
        wf.name
          .replace(/[^A-Za-z0-9._-]+/g, '-')
          .replace(/^-+|-+$/g, '') || 'workflow';
      const scope = wf.scope === 'workspace' ? 'workspace' : 'global';
      const content = buildWorkflowSkillContent(safeName, wf.description || '', raw);
      try {
        await ctx.workspaceInspector.saveCustomization(
          ctx.executor,
          host,
          'skills',
          {
            name: safeName,
            content,
            scope,
            ...(scope === 'workspace' && workspace ? { workspace } : {}),
            enabled: true,
          },
          ctx.homeDir,
        );
        migrated.push(wf.name);
      } catch (err) {
        ctx.recordError('workflows/migrate', err instanceof Error ? err.message : String(err));
      }
    }
    const [skills, refreshedWorkflows] = await Promise.all([
      ctx.workspaceInspector.listCustomizations(ctx.executor, host, 'skills', workspace, ctx.homeDir),
      ctx.workspaceInspector.listCustomizations(ctx.executor, host, 'workflows', workspace, ctx.homeDir),
    ]);
    ctx.sendJson(res, 200, { ok: true, migrated, skills, workflows: refreshedWorkflows }, req);
    return true;
  }

  const custMatch = pathname.match(/^\/api\/customizations\/(skills|rules|workflows|agents|hooks)$/);
  if (custMatch) {
    const kind = custMatch[1];
    if (kind === 'hooks') {
      if (method === 'GET') {
        const host = resolveTargetHost(ctx, url.searchParams.get('hostId'));
        if (!host) {
          ctx.sendJson(res, 200, { hooks: [] }, req);
          return true;
        }
        const hooks = await ctx.workspaceInspector.listHooks(
          ctx.executor,
          host,
          url.searchParams.get('workspace') || undefined,
          ctx.homeDir,
        );
        ctx.sendJson(res, 200, { hooks }, req);
        return true;
      }
      const body = await ctx.readBodyJson(req);
      const host = resolveTargetHost(ctx, typeof body.hostId === 'string' ? body.hostId : undefined);
      if (!host) throw routeError(404, 'Host not found');
      if (method === 'POST') {
        const hooks = await ctx.workspaceInspector.saveHook(
          ctx.executor,
          host,
          {
            id: typeof body.id === 'string' && body.id.trim() ? body.id.trim() : undefined,
            event: String(body.event || 'PreToolUse'),
            name: typeof body.name === 'string' && body.name.trim() ? body.name.trim() : undefined,
            command: String(body.command || ''),
            matcher: typeof body.matcher === 'string' ? body.matcher : undefined,
            timeout: typeof body.timeout === 'number' ? body.timeout : undefined,
            scope: body.scope === 'workspace' ? 'workspace' : 'global',
            workspace: typeof body.workspace === 'string' ? body.workspace : undefined,
            enabled: body.enabled !== false,
          },
          ctx.homeDir,
        );
        ctx.sendJson(res, 200, { hooks }, req);
        return true;
      }
      if (method === 'DELETE') {
        const hooks = await ctx.workspaceInspector.deleteHook(
          ctx.executor,
          host,
          {
            id: typeof body.id === 'string' ? body.id : undefined,
            event: typeof body.event === 'string' ? body.event : undefined,
            command: typeof body.command === 'string' ? body.command : undefined,
            scope: body.scope === 'workspace' ? 'workspace' : 'global',
            workspace: typeof body.workspace === 'string' ? body.workspace : undefined,
          },
          ctx.homeDir,
        );
        ctx.sendJson(res, 200, { hooks }, req);
        return true;
      }
    } else {
      const custKind = kind as CustomizationKind;
      if (method === 'GET') {
        const host = resolveTargetHost(ctx, url.searchParams.get('hostId'));
        if (!host) {
          ctx.sendJson(res, 200, { [kind]: [], items: [] }, req);
          return true;
        }
        const items = await ctx.workspaceInspector.listCustomizations(
          ctx.executor,
          host,
          custKind,
          url.searchParams.get('workspace') || undefined,
          ctx.homeDir,
        );
        ctx.sendJson(res, 200, { [kind]: items, items }, req);
        return true;
      }
      const body = await ctx.readBodyJson(req);
      const host = resolveTargetHost(ctx, typeof body.hostId === 'string' ? body.hostId : undefined);
      if (!host) throw routeError(404, 'Host not found');
      if (method === 'POST') {
        const item = await ctx.workspaceInspector.saveCustomization(
          ctx.executor,
          host,
          custKind,
          {
            name: String(body.name || ''),
            content: String(body.content || ''),
            scope: body.scope === 'workspace' ? 'workspace' : 'global',
            workspace: typeof body.workspace === 'string' ? body.workspace : undefined,
            ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
          },
          ctx.homeDir,
        );
        const items = await ctx.workspaceInspector.listCustomizations(
          ctx.executor,
          host,
          custKind,
          typeof body.workspace === 'string' ? body.workspace : undefined,
          ctx.homeDir,
        );
        ctx.sendJson(res, 200, { item, [kind]: items, items }, req);
        return true;
      }
      if (method === 'DELETE') {
        await ctx.workspaceInspector.deleteCustomization(
          ctx.executor,
          host,
          custKind,
          {
            name: String(body.name || ''),
            scope: body.scope === 'workspace' ? 'workspace' : 'global',
            workspace: typeof body.workspace === 'string' ? body.workspace : undefined,
          },
          ctx.homeDir,
        );
        const items = await ctx.workspaceInspector.listCustomizations(
          ctx.executor,
          host,
          custKind,
          typeof body.workspace === 'string' ? body.workspace : undefined,
          ctx.homeDir,
        );
        ctx.sendJson(res, 200, { [kind]: items, items }, req);
        return true;
      }
    }
  }

  // ==================== DSH SCHEDULE & AUTOMATIONS ====================
  if (pathname === '/api/automations' && method === 'GET') {
    const hostId = url.searchParams.get('hostId') || undefined;
    const dshTriggers = await ctx.scheduleBridge.listTriggers(hostId);
    const localTriggers = ctx.store.getTriggers().filter((t) => !hostId || t.hostId === hostId);
    const merged = [...dshTriggers, ...localTriggers.filter((l) => !dshTriggers.some((d) => d.id === l.id))];
    ctx.sendJson(res, 200, { triggers: merged }, req);
    return true;
  }

  if (pathname === '/api/automations' && method === 'POST') {
    const body = await ctx.readBodyJson(req);
    const host = resolveTargetHost(ctx, typeof body.hostId === 'string' ? body.hostId : undefined);
    if (!host) throw routeError(404, 'Host not found');
    const triggerName = String(body.name || body.title || 'Scheduled Task');
    const triggerWorkspace = String(body.workspace || host.defaultWorkspaces[0] || '~');
    const triggerSchedule = String(body.schedule || '0 9 * * *');
    const triggerKind = body.scheduleKind === 'once' ? 'once' : 'cron';
    const triggerRunAt = typeof body.runAt === 'string' ? body.runAt : undefined;
    const triggerTimezone =
      typeof body.timezone === 'string'
        ? body.timezone
        : typeof body.timeZone === 'string'
          ? body.timeZone
          : undefined;
    const triggerPrompt = String(body.prompt || '');
    const triggerModel = typeof body.model === 'string' ? body.model : undefined;
    const triggerEnabled = body.enabled !== false;

    let dshTrigger: AutomationTrigger | null = null;
    let dshUnavailable = false;
    const scheduleBridge = ctx.scheduleBridge as any;
    if (ctx.gateway.isHostConnected(host.id) && typeof scheduleBridge.createSchedule === 'function') {
      try {
        const createRes = (await scheduleBridge.createSchedule(host.id, {
          title: triggerName,
          name: triggerName,
          prompt: triggerPrompt,
          ...(body.timing && typeof body.timing === 'object' ? { timing: body.timing } : {}),
          schedule: triggerSchedule,
          scheduleKind: triggerKind,
          runAt: triggerRunAt,
          timeZone: triggerTimezone,
          workspace: triggerWorkspace,
          enabled: triggerEnabled,
        })) as
          | { ok: true; trigger: AutomationTrigger | null }
          | { ok: false; error: { code?: string; message: string } };
        if (createRes.ok) {
          dshTrigger =
            createRes.trigger ??
            (await ctx.scheduleBridge.listTriggers(host.id).catch(() => [])).find(
              (t) => t.name === triggerName || t.prompt === triggerPrompt,
            ) ??
            null;
        } else {
          const code = createRes.error?.code || '';
          if (code === 'capability-unavailable' || code === 'gateway/method-unavailable' || code === 'schedule_unavailable') {
            dshUnavailable = true;
          } else {
            throw routeError(400, createRes.error?.message || '创建 DSH 定时任务失败');
          }
        }
      } catch (err) {
        if (err && typeof err === 'object' && 'statusCode' in err) throw err;
        dshUnavailable = true;
      }
    } else {
      dshUnavailable = true;
    }

    if (dshTrigger) {
      ctx.broadcastEvent({ type: 'trigger_updated', trigger: dshTrigger });
      ctx.sendJson(res, 200, { ok: true, trigger: dshTrigger }, req);
      return true;
    }
    if (!dshUnavailable) {
      // DSH reported success but returned no trigger: synthesize a coherent view.
      const synthesized: AutomationTrigger = {
        id: `dsh-${crypto.randomUUID().slice(0, 8)}`,
        name: triggerName,
        hostId: host.id,
        workspace: triggerWorkspace,
        schedule: triggerSchedule,
        scheduleKind: triggerKind,
        runAt: triggerRunAt,
        timezone: triggerTimezone,
        prompt: triggerPrompt,
        model: triggerModel,
        enabled: triggerEnabled,
        source: 'dsh',
      };
      ctx.broadcastEvent({ type: 'trigger_updated', trigger: synthesized });
      ctx.sendJson(res, 200, { ok: true, trigger: synthesized }, req);
      return true;
    }

    // Fallback to local store only when DSH schedule is unavailable.
    const trigger: AutomationTrigger = {
      id: `trig-${crypto.randomUUID().slice(0, 8)}`,
      name: triggerName,
      hostId: host.id,
      workspace: triggerWorkspace,
      schedule: triggerSchedule,
      scheduleKind: triggerKind,
      runAt: triggerRunAt,
      timezone: triggerTimezone,
      prompt: triggerPrompt,
      model: triggerModel,
      enabled: triggerEnabled,
      source: 'dsh-mobile',
    };
    const saved = ctx.store.upsertTrigger(trigger);
    ctx.broadcastEvent({ type: 'trigger_updated', trigger: saved });
    ctx.sendJson(res, 200, { trigger: saved }, req);
    return true;
  }

  const autoHistMatch = pathname.match(/^\/api\/automations\/([^/]+)\/history$/);
  if (autoHistMatch && method === 'GET') {
    const id = safeDecode(autoHistMatch[1]);
    const host = resolveTargetHost(ctx, url.searchParams.get('hostId'));
    if (!host) throw routeError(404, 'Host not found');
    const deliveries = await ctx.scheduleBridge.getScheduleHistory(
      host.id,
      id,
      url.searchParams.get('before') || undefined,
    );
    ctx.sendJson(res, 200, { deliveries }, req);
    return true;
  }

  const autoRunMatch = pathname.match(/^\/api\/automations\/([^/]+)\/run$/);
  if (autoRunMatch && method === 'POST') {
    const id = safeDecode(autoRunMatch[1]);
    const body = await ctx.readBodyJson(req).catch(() => ({}) as Record<string, unknown>);
    const explicitHostId =
      typeof body.hostId === 'string'
        ? body.hostId
        : url.searchParams.get('hostId') || undefined;
    let host = explicitHostId
      ? resolveTargetHost(ctx, explicitHostId, { allowFallbackToLocal: false })
      : undefined;
    if (!host) {
      const allTriggers = await ctx.scheduleBridge.listTriggers().catch(() => []);
      const match = allTriggers.find((t) => t.id === id);
      if (match) host = ctx.store.getHost(match.hostId);
    }
    if (!host) host = resolveTargetHost(ctx, explicitHostId);
    if (!host) throw routeError(404, 'Host not found');
    const scheduleBridge = ctx.scheduleBridge as any;
    if (typeof scheduleBridge.runSchedule !== 'function') {
      throw routeError(501, '当前服务版本不支持运行 DSH 定时任务');
    }
    const runRes = await scheduleBridge.runSchedule(host.id, id);
    if (!runRes?.ok) {
      throw routeError(400, runRes?.error?.message || `运行定时任务失败：${id}`);
    }
    const trigger: AutomationTrigger =
      runRes.trigger ??
      (await ctx.scheduleBridge.listTriggers(host.id).catch(() => [])).find((t) => t.id === id) ?? {
        id,
        name: id,
        hostId: host.id,
        workspace: host.defaultWorkspaces[0] ?? '',
        schedule: '',
        scheduleKind: 'cron',
        prompt: '',
        enabled: true,
        source: 'dsh',
      };
    ctx.broadcastEvent({ type: 'trigger_updated', trigger });
    ctx.sendJson(
      res,
      200,
      { ok: true, result: runRes.result, pending: Boolean(runRes.pending), trigger },
      req,
    );
    return true;
  }

  const autoIdMatch = pathname.match(/^\/api\/automations\/([^/]+)$/);
  if (autoIdMatch) {
    const id = safeDecode(autoIdMatch[1]);
    if (method === 'PATCH') {
      const body = await ctx.readBodyJson(req);
      const local = ctx.store.getTrigger(id);
      if (local) {
        const updated = ctx.store.updateTrigger(id, body as Partial<AutomationTrigger>);
        if (updated) ctx.broadcastEvent({ type: 'trigger_updated', trigger: updated });
        ctx.sendJson(res, 200, { ok: true, trigger: updated ?? local }, req);
        return true;
      }
      let host = resolveTargetHost(ctx, typeof body.hostId === 'string' ? body.hostId : undefined);
      if (!host) throw routeError(404, 'Host not found');
      if (typeof body.hostId !== 'string' && !url.searchParams.get('hostId')) {
        const allTriggers = await ctx.scheduleBridge.listTriggers().catch(() => []);
        const match = allTriggers.find((t) => t.id === id);
        const matchedHost = match ? ctx.store.getHost(match.hostId) : undefined;
        if (matchedHost) host = matchedHost;
      }
      const patch: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(body)) {
        if (key === 'hostId' || key === 'action' || key === 'expectedUpdatedAt' || key === 'patch') continue;
        patch[key] = value;
      }
      if (body.patch && typeof body.patch === 'object' && !Array.isArray(body.patch)) {
        Object.assign(patch, body.patch as Record<string, unknown>);
      }
      const editRes = (await (ctx.scheduleBridge.editSchedule as any)(host.id, {
        id,
        expectedUpdatedAt: typeof body.expectedUpdatedAt === 'string' ? body.expectedUpdatedAt : undefined,
        action: 'update',
        patch,
      })) as
        | { ok: true; trigger: AutomationTrigger | null }
        | { ok: false; error: { message: string } };
      if (!editRes.ok) throw routeError(400, editRes.error.message);
      const previous = (await ctx.scheduleBridge.listTriggers(host.id).catch(() => [])).find(
        (t) => t.id === id,
      );
      const trigger: AutomationTrigger =
        editRes.trigger ??
        previous ?? {
          id,
          name: String(patch.name ?? patch.title ?? id),
          hostId: host.id,
          workspace: String(patch.workspace ?? host.defaultWorkspaces[0] ?? ''),
          schedule: String(patch.schedule ?? patch.cron ?? ''),
          scheduleKind: patch.scheduleKind === 'once' || patch.runAt ? 'once' : 'cron',
          runAt: typeof patch.runAt === 'string' ? patch.runAt : undefined,
          timezone: typeof patch.timezone === 'string' ? patch.timezone : undefined,
          prompt: String(patch.prompt ?? ''),
          model: typeof patch.model === 'string' ? patch.model : undefined,
          enabled: patch.enabled !== false && patch.paused !== true,
          paused: patch.paused === true,
          source: 'dsh',
        };
      ctx.broadcastEvent({ type: 'trigger_updated', trigger });
      ctx.sendJson(res, 200, { ok: true, trigger, result: trigger }, req);
      return true;
    }
    if (method === 'DELETE') {
      if (ctx.store.deleteTrigger(id)) {
        ctx.sendJson(res, 200, { ok: true }, req);
        return true;
      }
      const body = await ctx.readBodyJson(req).catch(() => ({}) as Record<string, unknown>);
      const explicitHostId =
        url.searchParams.get('hostId') || (typeof body.hostId === 'string' ? body.hostId : undefined);
      let host = explicitHostId
        ? resolveTargetHost(ctx, explicitHostId, { allowFallbackToLocal: false })
        : undefined;
      if (!host) {
        const allTriggers = await ctx.scheduleBridge.listTriggers().catch(() => []);
        const match = allTriggers.find((t) => t.id === id);
        if (match) host = ctx.store.getHost(match.hostId);
      }
      if (!host) host = resolveTargetHost(ctx, explicitHostId);
      if (!host) throw routeError(404, 'Host not found');
      const scheduleBridge = ctx.scheduleBridge as any;
      const delRes =
        typeof scheduleBridge.deleteSchedule === 'function'
          ? await scheduleBridge.deleteSchedule(host.id, id)
          : await ctx.scheduleBridge.editSchedule(host.id, { id, action: 'delete' });
      if (!delRes.ok) throw routeError(400, delRes.error.message);
      ctx.sendJson(res, 200, { ok: true }, req);
      return true;
    }
  }

  // ==================== VERSION / CHANGELOG & SESSION MAINTENANCE ====================
  if (pathname === '/api/changelog' && method === 'GET') {
    const host = resolveTargetHost(ctx, url.searchParams.get('hostId'));
    const state = host ? ctx.gateway.getHostState(host.id) : undefined;
    const cliVersion = state?.cliVersion || 'DSH';
    const version: CliVersionInfo = {
      cliVersion,
      desktopVersion: state?.desktopVersion,
      latestVersion: cliVersion,
      updateAvailable: false,
      changelog: [],
    };
    const entries: ChangelogEntry[] = [];
    ctx.sendJson(
      res,
      200,
      {
        version,
        entries,
        endlinkVersion: '1.0.0',
        ...(host ? { hostId: host.id, hostName: host.name } : {}),
      },
      req,
    );
    return true;
  }

  if (pathname === '/api/conversations/clean' && method === 'POST') {
    const body = await ctx.readBodyJson(req).catch(() => ({}) as Record<string, unknown>);
    const host = resolveTargetHost(ctx, typeof body.hostId === 'string' ? body.hostId : undefined);
    const dryRun = Boolean(body.dryRun);
    const keepRecent =
      typeof body.keepRecent === 'number' && Number.isFinite(body.keepRecent)
        ? Math.max(0, Math.floor(body.keepRecent))
        : 20;
    const undo = body.undo === true || body.olderThan === '--undo';
    if (undo) {
      ctx.sendJson(
        res,
        200,
        {
          ok: true,
          output:
            'DSH 会话清理以归档方式实现，不提供 CLI --undo 恢复；可在 DSH 中手动取消归档会话。',
        },
        req,
      );
      return true;
    }
    if (!host) {
      ctx.sendJson(res, 200, { ok: true, output: '未找到目标宿主，未执行会话清理。' }, req);
      return true;
    }
    let candidates = ctx
      .getMergedSessions()
      .filter((s) => s.hostId === host.id && !s.archived)
      .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
      .slice(keepRecent);
    if (typeof body.olderThan === 'string' && body.olderThan.trim()) {
      const cutoff = Date.parse(body.olderThan);
      if (Number.isFinite(cutoff)) {
        candidates = candidates.filter((s) => new Date(s.updatedAt).getTime() < cutoff);
      }
    }
    if (dryRun) {
      ctx.sendJson(
        res,
        200,
        {
          ok: true,
          output: `[dry-run] 可归档 ${candidates.length} 个旧会话（保留最近 ${keepRecent} 个）；DSH 原生清理以归档方式执行。`,
        },
        req,
      );
      return true;
    }
    let archived = 0;
    for (const s of candidates) {
      try {
        await ctx.gateway.updateSession(s.id, { archived: true });
        archived += 1;
      } catch (err) {
        ctx.recordError('conversations/clean', err instanceof Error ? err.message : String(err));
      }
    }
    ctx.sendJson(
      res,
      200,
      { ok: true, output: `已归档 ${archived} 个旧会话（保留最近 ${keepRecent} 个）。` },
      req,
    );
    return true;
  }

  if (pathname === '/api/conversations/compact' && method === 'POST') {
    const body = await ctx.readBodyJson(req).catch(() => ({}) as Record<string, unknown>);
    const host = resolveTargetHost(ctx, typeof body.hostId === 'string' ? body.hostId : undefined);
    const keepRecent =
      typeof body.keepRecent === 'number' && Number.isFinite(body.keepRecent)
        ? Math.max(0, Math.floor(body.keepRecent))
        : 20;
    const sessions = host
      ? ctx.getMergedSessions().filter((s) => s.hostId === host.id)
      : ctx.getMergedSessions();
    const running = sessions.filter((s) => s.status === 'running').length;
    ctx.sendJson(
      res,
      200,
      {
        ok: true,
        output: `DSH 由宿主自动执行上下文压缩（当前共 ${sessions.length} 个会话，运行中 ${running} 个；keepRecent=${keepRecent}，dryRun=${Boolean(body.dryRun)}）；无需手动 compact。`,
      },
      req,
    );
    return true;
  }

  return false;
}
