import crypto from 'node:crypto';
import type http from 'node:http';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import type { WebSocketServer } from 'ws';
import type {
  AutomationTrigger,
  BroadcastWsEvent,
  CloneWorkspaceRequest,
  DshPairRequest,
  ExtendedMentionKind,
  HostConfig,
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

export function handleWorkbenchEcoUpgrade(
  ctx: WorkbenchEcoRouteContext,
  req: http.IncomingMessage,
  socket: Duplex,
  head: Buffer,
  url: URL,
): boolean {
  const pathname = url.pathname;

  // 1) Interactive Terminal WS: /ws/terminal/:tabId
  const termMatch = pathname.match(/^\/ws\/terminal\/([^/]+)$/);
  if (termMatch) {
    if (!ctx.isAuthorized(req, url)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return true;
    }
    const tabId = safeDecode(termMatch[1]);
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

  const hostDevPortsMatch = pathname.match(/^\/api\/hosts\/([^/]+)\/dev-ports$/);
  if (hostDevPortsMatch && method === 'GET') {
    const hostId = safeDecode(hostDevPortsMatch[1]);
    const host = resolveTargetHost(ctx, hostId, { allowFallbackToLocal: false });
    if (!host) throw routeError(404, `Host not found: ${hostId}`);
    const ports = await detectListeningDevPorts(ctx.executor, host, ctx.homeDir);
    ctx.sendJson(res, 200, { ports }, req);
    return true;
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
      const patch = (body.patch ?? body) as Record<string, unknown>;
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
    const rendered = await rpc.callUnaryWithAttachments<{ pdf?: Buffer; mimeType?: string }>(
      'officeKit/render',
      { args: { workspaceFileScopeId: parsed.rawId, path: filePath } },
      (value, attachments) => {
        const firstBuf = attachments.values().next().value as Buffer | undefined;
        const v = (value ?? {}) as Record<string, unknown>;
        return {
          pdf: firstBuf,
          mimeType: typeof v.mimeType === 'string' ? v.mimeType : 'application/pdf',
        };
      },
    );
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

    const host = resolveTargetHost(ctx, hostId);
    if (!host) throw routeError(404, `Host not found: ${hostId}`);
    const items = await ctx.workspaceInspector.listWorkspaceFiles(
      ctx.executor,
      host,
      workspace,
      q,
      80,
      { activeWorkspaces: ctx.getActiveWorkspacesForHost(host.id), homeDir: ctx.homeDir },
    );
    ctx.sendJson(res, 200, { items }, req);
    return true;
  }

  if (pathname === '/api/workspace/mentions' && method === 'GET') {
    const hostId = url.searchParams.get('hostId') || '';
    const workspace = url.searchParams.get('workspace') || '';
    const q = url.searchParams.get('q') || '';
    const kind = (url.searchParams.get('kind') || undefined) as ExtendedMentionKind | undefined;
    const host = resolveTargetHost(ctx, hostId);
    if (!host) throw routeError(404, `Host not found: ${hostId}`);
    const items = await ctx.workspaceInspector.listWorkspaceMentions(
      ctx.executor,
      host,
      workspace,
      q,
      {
        kind,
        activeWorkspaces: ctx.getActiveWorkspacesForHost(host.id),
        homeDir: ctx.homeDir,
        sessions: ctx.getMergedSessions(),
      },
    );
    ctx.sendJson(res, 200, { items }, req);
    return true;
  }

  if (pathname === '/api/workspace/tree' && method === 'GET') {
    const hostId = url.searchParams.get('hostId') || '';
    const workspace = url.searchParams.get('workspace') || '';
    const relPath = url.searchParams.get('path') || '';
    const host = resolveTargetHost(ctx, hostId);
    if (!host) throw routeError(404, `Host not found: ${hostId}`);
    const result = await ctx.workspaceInspector.listDirectoryTree(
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

  if (pathname === '/api/workspace/file') {
    if (method === 'GET') {
      const hostId = url.searchParams.get('hostId') || '';
      const workspace = url.searchParams.get('workspace') || '';
      const relPath = url.searchParams.get('path') || '';
      const offset = Number.parseInt(url.searchParams.get('offset') || '1', 10) || 1;
      const length = Number.parseInt(url.searchParams.get('length') || '400', 10) || 400;
      const host = resolveTargetHost(ctx, hostId);
      if (!host) throw routeError(404, `Host not found: ${hostId}`);
      const result = await ctx.workspaceInspector.readWorkspaceFile(
        ctx.executor,
        host,
        workspace,
        relPath,
        ctx.getActiveWorkspacesForHost(host.id),
        ctx.homeDir,
        { offset, length },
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
    const host = resolveTargetHost(ctx, hostId);
    if (!host) throw routeError(404, `Host not found: ${hostId}`);
    await ctx.workspaceInspector.streamWorkspaceDownload({
      executor: ctx.executor,
      host,
      workspace,
      relPath,
      activeWorkspaces: ctx.getActiveWorkspacesForHost(host.id),
      localHomeDir: ctx.homeDir,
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
    const limit = Number.parseInt(url.searchParams.get('limit') || '50', 10) || 50;
    const host = resolveTargetHost(ctx, hostId);
    if (!host) throw routeError(404, `Host not found: ${hostId}`);
    const result = await ctx.workspaceInspector.searchWorkspaceCode(
      ctx.executor,
      host,
      workspace,
      q,
      {
        limit,
        activeWorkspaces: ctx.getActiveWorkspacesForHost(host.id),
        homeDir: ctx.homeDir,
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
    const host = resolveTargetHost(ctx, hostIdPart);
    if (!host) throw routeError(404, 'Host not found');
    const result = await ctx.workspaceInspector.transcribeDictationAudio({
      executor: ctx.executor,
      host,
      audioBuffer: audioPart.data,
      mimeType: audioPart.contentType || 'audio/webm',
      lang: langPart || undefined,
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
            event: String(body.event || 'PreToolUse'),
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
    const trigger: AutomationTrigger = {
      id: `trig-${crypto.randomUUID().slice(0, 8)}`,
      name: String(body.name || 'Scheduled Task'),
      hostId: host.id,
      workspace: String(body.workspace || host.defaultWorkspaces[0] || '~'),
      schedule: String(body.schedule || '0 9 * * *'),
      scheduleKind: body.scheduleKind === 'once' ? 'once' : 'cron',
      runAt: typeof body.runAt === 'string' ? body.runAt : undefined,
      timezone: typeof body.timezone === 'string' ? body.timezone : undefined,
      prompt: String(body.prompt || ''),
      model: typeof body.model === 'string' ? body.model : undefined,
      enabled: body.enabled !== false,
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

  const autoIdMatch = pathname.match(/^\/api\/automations\/([^/]+)$/);
  if (autoIdMatch) {
    const id = safeDecode(autoIdMatch[1]);
    if (method === 'PATCH') {
      const body = await ctx.readBodyJson(req);
      const local = ctx.store.getTrigger(id);
      if (local) {
        const updated = ctx.store.updateTrigger(id, body as Partial<AutomationTrigger>);
        if (updated) ctx.broadcastEvent({ type: 'trigger_updated', trigger: updated });
        ctx.sendJson(res, 200, { trigger: updated }, req);
        return true;
      }
      const host = resolveTargetHost(ctx, typeof body.hostId === 'string' ? body.hostId : undefined);
      if (!host) throw routeError(404, 'Host not found');
      const action =
        body.action === 'pause' || body.action === 'resume' || body.action === 'delete'
          ? body.action
          : body.enabled === false
            ? 'pause'
            : body.enabled === true
              ? 'resume'
              : 'update';
      const editRes = await ctx.scheduleBridge.editSchedule(host.id, {
        id,
        expectedUpdatedAt: typeof body.expectedUpdatedAt === 'string' ? body.expectedUpdatedAt : undefined,
        action,
        patch: body.patch && typeof body.patch === 'object' ? (body.patch as Record<string, unknown>) : undefined,
      });
      if (!editRes.ok) throw routeError(400, editRes.error.message);
      ctx.sendJson(res, 200, { ok: true, result: editRes.value }, req);
      return true;
    }
    if (method === 'DELETE') {
      if (ctx.store.deleteTrigger(id)) {
        ctx.sendJson(res, 200, { ok: true }, req);
        return true;
      }
      const host = resolveTargetHost(ctx, url.searchParams.get('hostId'));
      if (!host) throw routeError(404, 'Host not found');
      const delRes = await ctx.scheduleBridge.editSchedule(host.id, { id, action: 'delete' });
      if (!delRes.ok) throw routeError(400, delRes.error.message);
      ctx.sendJson(res, 200, { ok: true }, req);
      return true;
    }
  }

  return false;
}
