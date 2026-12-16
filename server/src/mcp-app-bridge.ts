import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type {
  HostConfig,
  McpAppCspConfig,
  McpAppEntrypoint,
  McpAppResourceResult,
  McpAppToolCallResult,
  McpResourceInfo,
  McpServerInfo,
} from '../../shared/types.js';

export interface McpAppResourceInfo extends McpResourceInfo {
  csp?: McpAppCspConfig;
  prefersBorder?: boolean;
}
import type { DshHostInspector } from './dsh-inspector.js';
import { loadA2uiHostHtmlForHost } from './media-proxy.js';
import { HostExecutor, shellQuote } from './ssh-exec.js';

const MAX_UI_RESOURCE_BYTES = 16 * 1024 * 1024; // 16 MiB SEP-1865 bundle cap
const DEFAULT_MAX_IN_FLIGHT = 24;

interface McpRawTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

interface McpRawResource {
  uri: string;
  name?: string;
  title?: string;
  description?: string;
  mimeType?: string;
  _meta?: Record<string, unknown>;
}

interface McpRawResourceContents {
  uri?: string;
  mimeType?: string;
  text?: string;
  blob?: string;
  _meta?: Record<string, unknown>;
}

interface ResolvedMcpServerRuntime {
  server: McpServerInfo;
  pluginRoot?: string;
  pluginDataDir?: string;
  commandOrUrl: string;
  args: string[];
  cwd?: string;
  env: Record<string, string>;
  headers: Record<string, string>;
  timeoutMs: number;
}

function mcpHttpError(status: number, message: string): Error & { status: number; statusCode: number } {
  return Object.assign(new Error(message), { status, statusCode: status });
}

function sanitizeCspDomainList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const cleaned: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    // Reject directive injection characters (; " ' whitespace)
    if (/[;"'\s<>]/.test(trimmed)) continue;
    cleaned.push(trimmed);
  }
  return cleaned.length > 0 ? cleaned : undefined;
}

export function extractMcpUiMeta(meta: unknown): {
  resourceUri?: string;
  visibility?: Array<'model' | 'app'>;
  prefersBorder?: boolean;
  surface?: 'inline' | 'aux_pane' | 'global';
  csp?: McpAppCspConfig;
} {
  if (!meta || typeof meta !== 'object') return {};
  const m = meta as Record<string, unknown>;
  const ui = m.ui && typeof m.ui === 'object' ? (m.ui as Record<string, unknown>) : undefined;

  const resourceUri =
    typeof ui?.resourceUri === 'string'
      ? ui.resourceUri
      : typeof m['ui/resourceUri'] === 'string'
        ? (m['ui/resourceUri'] as string)
        : undefined;

  const rawVis = Array.isArray(ui?.visibility)
    ? ui!.visibility
    : Array.isArray(m['ui/visibility'])
      ? (m['ui/visibility'] as unknown[])
      : undefined;
  const visibility = rawVis
    ? (rawVis.filter((v) => v === 'model' || v === 'app') as Array<'model' | 'app'>)
    : undefined;

  const prefersBorder =
    typeof ui?.prefersBorder === 'boolean'
      ? ui.prefersBorder
      : typeof m['ui/prefersBorder'] === 'boolean'
        ? (m['ui/prefersBorder'] as boolean)
        : undefined;

  const rawSurface = ui?.surface ?? m['ui/surface'];
  const surface: 'inline' | 'aux_pane' | 'global' | undefined =
    rawSurface === 'inline' || rawSurface === 'aux_pane' || rawSurface === 'global' ? rawSurface : undefined;

  const rawCsp =
    ui?.csp && typeof ui.csp === 'object'
      ? (ui.csp as Record<string, unknown>)
      : m['ui/csp'] && typeof m['ui/csp'] === 'object'
        ? (m['ui/csp'] as Record<string, unknown>)
        : undefined;

  let csp: McpAppCspConfig | undefined;
  if (rawCsp) {
    const connectDomains = sanitizeCspDomainList(rawCsp.connectDomains);
    const resourceDomains = sanitizeCspDomainList(rawCsp.resourceDomains);
    const frameDomains = sanitizeCspDomainList(rawCsp.frameDomains);
    const baseUriDomains = sanitizeCspDomainList(rawCsp.baseUriDomains);
    if (connectDomains || resourceDomains || frameDomains || baseUriDomains) {
      csp = {
        ...(connectDomains ? { connectDomains } : {}),
        ...(resourceDomains ? { resourceDomains } : {}),
        ...(frameDomains ? { frameDomains } : {}),
        ...(baseUriDomains ? { baseUriDomains } : {}),
      };
    }
  }

  return {
    ...(resourceUri ? { resourceUri } : {}),
    ...(visibility ? { visibility } : {}),
    ...(prefersBorder !== undefined ? { prefersBorder } : {}),
    ...(surface ? { surface } : {}),
    ...(csp ? { csp } : {}),
  };
}

export function buildMcpAppCspContent(csp?: McpAppCspConfig): string {
  const safeRes = sanitizeCspDomainList(csp?.resourceDomains);
  const safeConnect = sanitizeCspDomainList(csp?.connectDomains);
  const safeFrame = sanitizeCspDomainList(csp?.frameDomains);
  const safeBase = sanitizeCspDomainList(csp?.baseUriDomains);

  const resDomains = safeRes?.length ? ` ${safeRes.join(' ')}` : '';
  const connectSrc = safeConnect?.length ? safeConnect.join(' ') : "'none'";
  const frameSrc = safeFrame?.length ? safeFrame.join(' ') : "'none'";
  const baseUri = safeBase?.length ? safeBase.join(' ') : "'none'";

  return [
    "default-src 'none'",
    `script-src 'unsafe-inline' 'unsafe-eval' blob: data:${resDomains}`,
    `style-src 'unsafe-inline' blob: data:${resDomains}`,
    `img-src blob: data:${resDomains}`,
    `font-src blob: data:${resDomains}`,
    `media-src blob: data:${resDomains}`,
    `connect-src ${connectSrc}`,
    `frame-src ${frameSrc}`,
    `base-uri ${baseUri}`,
    "object-src 'none'",
  ].join('; ');
}

export function injectMcpAppCspHtml(rawHtml: string, csp?: McpAppCspConfig): string {
  const cspContent = buildMcpAppCspContent(csp);
  const escaped = cspContent.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  const metaTag = `<meta http-equiv="Content-Security-Policy" content="${escaped}">`;

  // Replace existing CSP meta tag if present so server-enforced _meta.ui.csp is authoritative
  const existingMetaRe = /<meta\b[^>]*http-equiv\s*=\s*["']Content-Security-Policy["'][^>]*>/i;
  if (existingMetaRe.test(rawHtml)) {
    return rawHtml.replace(existingMetaRe, metaTag);
  }
  const headOpenRe = /<head(\s[^>]*)?>/i;
  if (headOpenRe.test(rawHtml)) {
    return rawHtml.replace(headOpenRe, (match) => `${match}\n${metaTag}`);
  }
  const htmlOpenRe = /<html(\s[^>]*)?>/i;
  if (htmlOpenRe.test(rawHtml)) {
    return rawHtml.replace(htmlOpenRe, (match) => `${match}\n<head>${metaTag}</head>`);
  }
  return `<head>${metaTag}</head>\n${rawHtml}`;
}

function inferEntrypointSurface(
  tool: McpRawTool | undefined,
  explicit?: 'inline' | 'aux_pane' | 'global'
): 'inline' | 'aux_pane' | 'global' {
  if (explicit) return explicit;
  if (!tool) return 'aux_pane';
  const lower = tool.name.toLowerCase();
  if (lower.endsWith('_dock') || lower.includes('dock') || lower.includes('panel') || lower.includes('sidebar')) {
    return 'aux_pane';
  }
  if (lower.includes('hub') || lower.includes('dashboard') || lower.includes('global')) {
    return 'global';
  }
  const schema = tool.inputSchema;
  const required = Array.isArray(schema?.required) ? (schema!.required as unknown[]) : [];
  const props = schema?.properties && typeof schema.properties === 'object' ? Object.keys(schema.properties) : [];
  if (required.length === 0 && props.length === 0) {
    return 'aux_pane';
  }
  return 'inline';
}

export class McpAppBridge {
  private readonly executor: HostExecutor;
  private readonly inspector: DshHostInspector;
  private readonly maxInFlight: number;
  private inFlightCalls = 0;
  private readonly introspectionCache = new Map<
    string,
    { tools: McpRawTool[]; resources: McpRawResource[]; fetchedAt: number }
  >();

  constructor(
    executor: HostExecutor,
    inspector: DshHostInspector,
    opts?: { maxInFlight?: number }
  ) {
    this.executor = executor;
    this.inspector = inspector;
    this.maxInFlight = opts?.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT;
  }

  getInFlightCount(): number {
    return this.inFlightCalls;
  }

  invalidateCache(hostId?: string): void {
    if (!hostId) {
      this.introspectionCache.clear();
      return;
    }
    for (const key of this.introspectionCache.keys()) {
      if (key.startsWith(`${hostId}::`)) {
        this.introspectionCache.delete(key);
      }
    }
  }

  private matchesServerName(server: McpServerInfo, requested: string): boolean {
    const req = requested.trim();
    if (!req) return false;
    if (server.name === req) return true;
    if (server.pluginDir) {
      if (server.pluginDir === req) return true;
      if (`${server.pluginDir}:${server.name}` === req) return true;
      if (`plugin:${server.pluginDir}:${server.name}` === req) return true;
    }
    const normReq = req === 'agy-genui-a2ui' ? 'dsh-genui-a2ui' : req;
    const normName = server.name === 'agy-genui-a2ui' ? 'dsh-genui-a2ui' : server.name;
    if (normReq === 'dsh-genui-a2ui' && normName === 'a2ui') return true;
    if (normReq === 'a2ui' && normName === 'dsh-genui-a2ui') return true;
    if (normReq === 'dsh-genui-a2ui' && server.pluginDir === 'agy-genui-a2ui') return true;
    if (server.name.endsWith(`:${req}`) || req.endsWith(`:${server.name}`)) return true;
    return false;
  }

  private async resolveServerConfig(
    host: HostConfig,
    serverName: string,
    _workspace?: string,
    _localHomeDir = os.homedir()
  ): Promise<McpServerInfo> {
    const servers = await this.inspector.getMcpServers(host);
    const match = servers.find((s) => this.matchesServerName(s, serverName));
    if (match) return match;

    throw mcpHttpError(404, `MCP server not found: ${serverName}`);
  }

  private async buildRuntime(
    host: HostConfig,
    server: McpServerInfo,
    workspace?: string,
    localHomeDir = os.homedir()
  ): Promise<ResolvedMcpServerRuntime> {
    if (server.disabled || server.status === 'disabled') {
      throw mcpHttpError(403, `MCP server "${server.name}" is disabled`);
    }
    const rawTarget = (server.commandOrUrl || '').trim();
    if (!rawTarget) {
      throw mcpHttpError(400, `MCP server "${server.name}" has no configured command or URL`);
    }

    const hostHome =
      this.executor.isLocalHost(host) ? localHomeDir : await this.executor.resolveRemoteHome(host).catch(() => '/root');

    let pluginRoot: string | undefined;
    let pluginDataDir: string | undefined;
    let savedPluginVars: Record<string, string> = {};

    if (server.pluginDir) {
      const candidateUser = path.posix.join(hostHome, '.dsh', 'plugins', server.pluginDir);
      const candidateBuiltin = path.posix.join(hostHome, '.dsh', 'plugin-packages', server.pluginDir);
      pluginDataDir = path.posix.join(hostHome, '.dsh', 'plugin-data', server.pluginDir);

      if (this.executor.isLocalHost(host)) {
        const localUser = path.join(localHomeDir, '.dsh', 'plugins', server.pluginDir);
        const localBuiltin = path.join(localHomeDir, '.dsh', 'plugin-packages', server.pluginDir);
        pluginRoot = fs.existsSync(localUser) ? localUser : fs.existsSync(localBuiltin) ? localBuiltin : localUser;
        pluginDataDir = path.join(localHomeDir, '.dsh', 'plugin-data', server.pluginDir);
        try {
          fs.mkdirSync(pluginDataDir, { recursive: true });
        } catch {
          // ignore
        }
        const varsPath = path.join(localHomeDir, '.dsh', 'plugin-variables', `${server.pluginDir}.json`);
        try {
          if (fs.existsSync(varsPath)) {
            const parsed = JSON.parse(fs.readFileSync(varsPath, 'utf8')) as Record<string, unknown>;
            for (const [k, v] of Object.entries(parsed)) {
              if (typeof v === 'string') savedPluginVars[k] = v;
            }
          }
        } catch {
          // ignore
        }
      } else {
        try {
          const probeScript = `
const fs = require('fs');
const path = require('path');
const u = ${JSON.stringify(candidateUser)};
const b = ${JSON.stringify(candidateBuiltin)};
const d = ${JSON.stringify(pluginDataDir)};
const vp = ${JSON.stringify(path.posix.join(hostHome, '.dsh', 'plugin-variables', `${server.pluginDir}.json`))};
try { fs.mkdirSync(d, { recursive: true }); } catch {}
let vars = {};
try { if (fs.existsSync(vp)) vars = JSON.parse(fs.readFileSync(vp, 'utf8')); } catch {}
const root = fs.existsSync(u) ? u : (fs.existsSync(b) ? b : u);
process.stdout.write(JSON.stringify({ root, vars }));
`;
          const { stdout } = await this.executor.runShell(
            host,
            'export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"; node -',
            { stdin: probeScript, timeoutMs: 6000 }
          );
          const parsed = JSON.parse(stdout || '{}') as { root?: string; vars?: Record<string, unknown> };
          pluginRoot = parsed.root || candidateUser;
          if (parsed.vars && typeof parsed.vars === 'object') {
            for (const [k, v] of Object.entries(parsed.vars)) {
              if (typeof v === 'string') savedPluginVars[k] = v;
            }
          }
        } catch {
          pluginRoot = candidateUser;
        }
      }
    }

    const effectiveWorkspace = workspace || host.defaultWorkspaces[0] || hostHome;
    const expandVars = (val: string): string =>
      val.replace(/\$\{([A-Za-z0-9_]+)\}/g, (full, varName: string) => {
        if ((varName === 'PLUGIN_ROOT' || varName === 'CLAUDE_PLUGIN_ROOT') && pluginRoot) return pluginRoot;
        if (varName === 'PLUGIN_DATA' && pluginDataDir) return pluginDataDir;
        if (varName === 'WORKSPACE_FOLDER' || varName === 'workspaceFolder') return effectiveWorkspace;
        if (varName === 'HOME') return hostHome;
        if (Object.prototype.hasOwnProperty.call(savedPluginVars, varName)) return savedPluginVars[varName]!;
        if (server.env && Object.prototype.hasOwnProperty.call(server.env, varName)) return server.env[varName]!;
        if (this.executor.isLocalHost(host) && typeof process.env[varName] === 'string') return process.env[varName]!;
        return full;
      });

    const env: Record<string, string> = {
      ...savedPluginVars,
    };
    if (pluginRoot) {
      env.PLUGIN_ROOT = pluginRoot;
      env.CLAUDE_PLUGIN_ROOT = pluginRoot;
    }
    if (pluginDataDir) {
      env.PLUGIN_DATA = pluginDataDir;
    }
    if (server.env) {
      for (const [k, v] of Object.entries(server.env)) {
        if (typeof v === 'string') env[k] = expandVars(v);
      }
    }

    const headers: Record<string, string> = {};
    if (server.headers) {
      for (const [k, v] of Object.entries(server.headers)) {
        if (typeof v === 'string') headers[k] = expandVars(v);
      }
    }

    const commandOrUrl = expandVars(rawTarget);
    const args = (server.args ?? []).map((a) => expandVars(String(a)));
    const cwd = server.cwd ? expandVars(server.cwd) : pluginRoot || undefined;
    const timeoutMs = Math.max(4000, Math.min(60_000, (server.timeoutSeconds ?? 20) * 1000));

    return {
      server,
      pluginRoot,
      pluginDataDir,
      commandOrUrl,
      args,
      cwd,
      env,
      headers,
      timeoutMs,
    };
  }

  private async sendRpcRequests(
    host: HostConfig,
    runtime: ResolvedMcpServerRuntime,
    calls: Array<{ method: string; params?: Record<string, unknown> }>
  ): Promise<unknown[]> {
    if (runtime.server.type === 'http' || /^https?:\/\//i.test(runtime.commandOrUrl)) {
      return this.sendHttpRpcRequests(host, runtime, calls);
    }
    return this.sendStdioRpcRequests(host, runtime, calls);
  }

  private parseHttpRpcBody(text: string): Record<string, unknown> | null {
    const trimmed = text.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith('{')) {
      try {
        return JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return null;
      }
    }
    // Streamable HTTP SSE fallback (data: {...})
    let lastObj: Record<string, unknown> | null = null;
    for (const line of trimmed.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        const parsed = JSON.parse(payload) as Record<string, unknown>;
        if (parsed.jsonrpc === '2.0' && ('result' in parsed || 'error' in parsed)) {
          lastObj = parsed;
        }
      } catch {
        // ignore non-JSON event
      }
    }
    return lastObj;
  }

  private async sendHttpRpcRequests(
    host: HostConfig,
    runtime: ResolvedMcpServerRuntime,
    calls: Array<{ method: string; params?: Record<string, unknown> }>
  ): Promise<unknown[]> {
    const targetUrl = runtime.commandOrUrl;
    const isRemoteLoopback =
      !this.executor.isLocalHost(host) &&
      /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(targetUrl);

    if (isRemoteLoopback) {
      // Execute HTTP JSON-RPC directly on the remote SSH host so loopback MCP servers work seamlessly
      const script = `
(async () => {
  const url = ${JSON.stringify(targetUrl)};
  const baseHeaders = Object.assign({
    'Content-Type': 'application/json',
    'Accept': 'application/json, text/event-stream'
  }, ${JSON.stringify(runtime.headers)});
  const calls = ${JSON.stringify(calls)};
  let sessionId = '';
  async function post(body) {
    const h = Object.assign({}, baseHeaders, sessionId ? { 'Mcp-Session-Id': sessionId } : {});
    const res = await fetch(url, { method: 'POST', headers: h, body: JSON.stringify(body) });
    const sid = res.headers.get('mcp-session-id');
    if (sid) sessionId = sid;
    const text = await res.text();
    return { status: res.status, text };
  }
  await post({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } },
      clientInfo: { name: 'endlink', version: '1.0.0' }
    }
  });
  await post({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }).catch(() => {});
  const out = [];
  for (let i = 0; i < calls.length; i++) {
    const r = await post({ jsonrpc: '2.0', id: i + 2, method: calls[i].method, params: calls[i].params || {} });
    out.push(r);
  }
  process.stdout.write(JSON.stringify(out));
})().catch((e) => { process.stderr.write(String(e && e.message || e)); process.exit(1); });
`;
      const { stdout } = await this.executor.runShell(
        host,
        'export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"; node -',
        { stdin: script, timeoutMs: runtime.timeoutMs, maxBuffer: MAX_UI_RESOURCE_BYTES * 2 }
      );
      const rawArr = JSON.parse(stdout || '[]') as Array<{ status: number; text: string }>;
      return rawArr.map((entry) => {
        const parsed = this.parseHttpRpcBody(entry.text);
        if (!parsed) {
          throw mcpHttpError(502, `Invalid MCP HTTP response (status ${entry.status})`);
        }
        if (parsed.error && typeof parsed.error === 'object') {
          const errMsg = String((parsed.error as { message?: unknown }).message || 'MCP RPC error');
          throw mcpHttpError(502, errMsg);
        }
        return parsed.result;
      });
    }

    let mcpSessionId = '';
    const postMsg = async (payload: Record<string, unknown>): Promise<{ status: number; text: string }> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), runtime.timeoutMs);
      try {
        const res = await fetch(targetUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            ...runtime.headers,
            ...(mcpSessionId ? { 'Mcp-Session-Id': mcpSessionId } : {}),
          },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
        const sid = res.headers.get('mcp-session-id');
        if (sid) mcpSessionId = sid;
        const text = await res.text();
        return { status: res.status, text };
      } finally {
        clearTimeout(timer);
      }
    };

    await postMsg({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {
          extensions: {
            'io.modelcontextprotocol/ui': {
              mimeTypes: ['text/html;profile=mcp-app'],
            },
          },
        },
        clientInfo: { name: 'endlink', version: '1.0.0' },
      },
    });
    await postMsg({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }).catch(() => undefined);

    const results: unknown[] = [];
    for (let i = 0; i < calls.length; i += 1) {
      const call = calls[i]!;
      const resp = await postMsg({
        jsonrpc: '2.0',
        id: i + 2,
        method: call.method,
        params: call.params ?? {},
      });
      const parsed = this.parseHttpRpcBody(resp.text);
      if (!parsed) {
        throw mcpHttpError(502, `Invalid MCP HTTP response from ${runtime.server.name} (HTTP ${resp.status})`);
      }
      if (parsed.error && typeof parsed.error === 'object') {
        const errMsg = String((parsed.error as { message?: unknown }).message || 'MCP RPC error');
        throw mcpHttpError(502, errMsg);
      }
      results.push(parsed.result);
    }
    return results;
  }

  private async sendStdioRpcRequests(
    host: HostConfig,
    runtime: ResolvedMcpServerRuntime,
    calls: Array<{ method: string; params?: Record<string, unknown> }>
  ): Promise<unknown[]> {
    return new Promise<unknown[]>((resolve, reject) => {
      let settled = false;
      const responses = new Map<number, { result?: unknown; error?: { code?: number; message?: string } }>();
      const expectedIds = new Set<number>();
      for (let i = 0; i < calls.length; i += 1) {
        expectedIds.add(i + 2);
      }

      let child: ReturnType<typeof spawn>;
      if (this.executor.isLocalHost(host)) {
        child = spawn(runtime.commandOrUrl, runtime.args, {
          cwd: runtime.cwd && fs.existsSync(runtime.cwd) ? runtime.cwd : undefined,
          env: {
            ...process.env,
            ...runtime.env,
          },
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } else {
        const envExports = Object.entries(runtime.env)
          .filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
          .map(([k, v]) => `export ${k}=${shellQuote(v)}`)
          .join('; ');
        const cdPrefix = runtime.cwd ? `cd ${shellQuote(runtime.cwd)} 2>/dev/null || true; ` : '';
        const execCmd = [runtime.commandOrUrl, ...runtime.args].map((part) => shellQuote(part)).join(' ');
        const fullRemoteCmd = [
          'export PATH="$HOME/.local/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:$PATH"',
          ...(envExports ? [envExports] : []),
          `${cdPrefix}exec ${execCmd}`,
        ].join('; ');
        child = this.executor.spawnRemoteShell(host, fullRemoteCmd).proc;
      }

      let stderrBuf = '';
      let stdoutBuf = Buffer.alloc(0);

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          child.stdin?.end();
        } catch {
          // ignore
        }
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        if (err) {
          reject(err);
          return;
        }
        const out: unknown[] = [];
        for (let i = 0; i < calls.length; i += 1) {
          const id = i + 2;
          const entry = responses.get(id);
          if (!entry) {
            reject(mcpHttpError(502, `Missing MCP response for ${calls[i]!.method}`));
            return;
          }
          if (entry.error) {
            reject(mcpHttpError(502, entry.error.message || `MCP error on ${calls[i]!.method}`));
            return;
          }
          out.push(entry.result);
        }
        resolve(out);
      };

      const timer = setTimeout(() => {
        finish(
          mcpHttpError(
            504,
            `MCP stdio server "${runtime.server.name}" timed out after ${runtime.timeoutMs}ms${
              stderrBuf.trim() ? `: ${stderrBuf.trim().slice(0, 240)}` : ''
            }`
          )
        );
      }, runtime.timeoutMs);

      const writeMsg = (msg: Record<string, unknown>) => {
        try {
          child.stdin?.write(`${JSON.stringify(msg)}\n`);
        } catch {
          // ignore broken pipe
        }
      };

      const handleParsedMessage = (msg: Record<string, unknown>) => {
        const id = typeof msg.id === 'number' ? msg.id : undefined;
        if (id === 1 && ('result' in msg || 'error' in msg)) {
          if (msg.error && typeof msg.error === 'object') {
            finish(
              mcpHttpError(
                502,
                String((msg.error as { message?: unknown }).message || 'MCP initialize failed')
              )
            );
            return;
          }
          writeMsg({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
          for (let i = 0; i < calls.length; i += 1) {
            writeMsg({
              jsonrpc: '2.0',
              id: i + 2,
              method: calls[i]!.method,
              params: calls[i]!.params ?? {},
            });
          }
          return;
        }
        if (id !== undefined && expectedIds.has(id)) {
          responses.set(id, {
            result: msg.result,
            ...(msg.error && typeof msg.error === 'object'
              ? { error: msg.error as { code?: number; message?: string } }
              : {}),
          });
          if (responses.size >= expectedIds.size) {
            finish();
          }
        }
      };

      const drainStdoutBuffer = () => {
        while (stdoutBuf.length > 0 && !settled) {
          // Support LSP Content-Length framing if present
          const headerProbe = stdoutBuf.subarray(0, Math.min(stdoutBuf.length, 64)).toString('utf8');
          if (/^Content-Length:/i.test(headerProbe)) {
            const sepIdx = stdoutBuf.indexOf('\r\n\r\n');
            if (sepIdx === -1) return;
            const headerStr = stdoutBuf.subarray(0, sepIdx).toString('utf8');
            const m = headerStr.match(/Content-Length:\s*(\d+)/i);
            const len = m ? Number(m[1]) : 0;
            const totalNeeded = sepIdx + 4 + len;
            if (stdoutBuf.length < totalNeeded) return;
            const jsonStr = stdoutBuf.subarray(sepIdx + 4, totalNeeded).toString('utf8');
            stdoutBuf = stdoutBuf.subarray(totalNeeded);
            try {
              const parsed = JSON.parse(jsonStr) as Record<string, unknown>;
              handleParsedMessage(parsed);
            } catch {
              // ignore malformed frame
            }
            continue;
          }

          const nlIdx = stdoutBuf.indexOf(0x0a);
          if (nlIdx === -1) return;
          const line = stdoutBuf.subarray(0, nlIdx).toString('utf8').trim();
          stdoutBuf = stdoutBuf.subarray(nlIdx + 1);
          if (!line || !line.startsWith('{')) continue;
          try {
            const parsed = JSON.parse(line) as Record<string, unknown>;
            handleParsedMessage(parsed);
          } catch {
            // ignore non-JSON stdout logs
          }
        }
      };

      child.stdout?.on('data', (chunk: Buffer) => {
        if (stdoutBuf.length + chunk.length > MAX_UI_RESOURCE_BYTES * 2) {
          finish(mcpHttpError(413, `MCP server "${runtime.server.name}" response exceeded maximum size`));
          return;
        }
        stdoutBuf = Buffer.concat([stdoutBuf, chunk]);
        drainStdoutBuffer();
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderrBuf.length < 4096) {
          stderrBuf += chunk.toString('utf8');
        }
      });

      child.on('error', (err) => {
        finish(mcpHttpError(502, `Failed to start MCP server "${runtime.server.name}": ${err.message}`));
      });

      child.on('close', (code) => {
        if (!settled) {
          drainStdoutBuffer();
        }
        if (!settled) {
          finish(
            mcpHttpError(
              502,
              `MCP server "${runtime.server.name}" exited (code ${code ?? 'unknown'}) before completing RPC${
                stderrBuf.trim() ? `: ${stderrBuf.trim().slice(0, 240)}` : ''
              }`
            )
          );
        }
      });

      writeMsg({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {
            extensions: {
              'io.modelcontextprotocol/ui': {
                mimeTypes: ['text/html;profile=mcp-app'],
              },
            },
          },
          clientInfo: { name: 'endlink', version: '1.0.0' },
        },
      });
    });
  }

  private async introspectServer(
    host: HostConfig,
    server: McpServerInfo,
    opts?: { force?: boolean; workspace?: string; localHomeDir?: string }
  ): Promise<{ tools: McpRawTool[]; resources: McpRawResource[] }> {
    const cacheKey = `${host.id}::${server.name}::${opts?.workspace || ''}`;
    const cached = this.introspectionCache.get(cacheKey);
    if (!opts?.force && cached && Date.now() - cached.fetchedAt < 30_000) {
      return { tools: cached.tools, resources: cached.resources };
    }

    const runtime = await this.buildRuntime(host, server, opts?.workspace, opts?.localHomeDir);
    let tools: McpRawTool[] = [];
    let resources: McpRawResource[] = [];

    try {
      const [toolsRes, resRes] = await this.sendRpcRequests(host, runtime, [
        { method: 'tools/list', params: {} },
        { method: 'resources/list', params: {} },
      ]);
      if (toolsRes && typeof toolsRes === 'object' && Array.isArray((toolsRes as { tools?: unknown }).tools)) {
        tools = (toolsRes as { tools: McpRawTool[] }).tools;
      }
      if (resRes && typeof resRes === 'object' && Array.isArray((resRes as { resources?: unknown }).resources)) {
        resources = (resRes as { resources: McpRawResource[] }).resources;
      }
    } catch {
      // Some servers only implement tools/list and return method-not-found on resources/list
      try {
        const [toolsRes] = await this.sendRpcRequests(host, runtime, [{ method: 'tools/list', params: {} }]);
        if (toolsRes && typeof toolsRes === 'object' && Array.isArray((toolsRes as { tools?: unknown }).tools)) {
          tools = (toolsRes as { tools: McpRawTool[] }).tools;
        }
      } catch {
        // Fall back to any cached LS metadata on McpServerInfo
        tools = (server.toolDetails ?? []).map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
          ...(t.uiResourceUri ? { _meta: { ui: { resourceUri: t.uiResourceUri } } } : {}),
        }));
        resources = (server.resources ?? []).map((r) => ({
          uri: r.uri,
          name: r.name,
          description: r.description,
          mimeType: r.mimeType,
        }));
      }
    }

    this.introspectionCache.set(cacheKey, { tools, resources, fetchedAt: Date.now() });
    return { tools, resources };
  }

  async listEntrypoints(
    host: HostConfig,
    opts?: { workspace?: string; localHomeDir?: string; force?: boolean }
  ): Promise<McpAppEntrypoint[]> {
    const localHomeDir = opts?.localHomeDir ?? os.homedir();
    const servers = await this.inspector.getMcpServers(host);

    const enabledServers = servers.filter((s) => !s.disabled && s.status !== 'disabled');
    const entrypoints: McpAppEntrypoint[] = [];
    const seenIds = new Set<string>();

    await Promise.all(
      enabledServers.map(async (server) => {
        try {
          const { tools, resources } = await this.introspectServer(host, server, {
            force: opts?.force,
            workspace: opts?.workspace,
            localHomeDir,
          });
          const resourceMap = new Map<string, McpRawResource>();
          for (const r of resources) {
            if (r && typeof r.uri === 'string') resourceMap.set(r.uri, r);
          }

          const coveredUris = new Set<string>();
          for (const tool of tools) {
            if (!tool || typeof tool.name !== 'string') continue;
            const uiMeta = extractMcpUiMeta(tool._meta);
            if (!uiMeta.resourceUri || !uiMeta.resourceUri.startsWith('ui://')) continue;
            coveredUris.add(uiMeta.resourceUri);
            const resInfo = resourceMap.get(uiMeta.resourceUri);
            const resMeta = extractMcpUiMeta(resInfo?._meta);
            const id = `${server.name}:${tool.name}`;
            if (seenIds.has(id)) continue;
            seenIds.add(id);
            entrypoints.push({
              id,
              serverName: server.name,
              toolName: tool.name,
              title: tool.title || resInfo?.title || resInfo?.name || tool.name,
              ...(tool.description || resInfo?.description
                ? { description: tool.description || resInfo?.description }
                : {}),
              resourceUri: uiMeta.resourceUri,
              surface: inferEntrypointSurface(tool, uiMeta.surface ?? resMeta.surface),
              ...(uiMeta.prefersBorder ?? resMeta.prefersBorder !== undefined
                ? { prefersBorder: uiMeta.prefersBorder ?? resMeta.prefersBorder }
                : {}),
              ...(uiMeta.csp || resMeta.csp ? { csp: uiMeta.csp ?? resMeta.csp } : {}),
              hostId: host.id,
            });
          }

          for (const res of resources) {
            if (!res || typeof res.uri !== 'string' || !res.uri.startsWith('ui://')) continue;
            if (coveredUris.has(res.uri)) continue;
            const resMeta = extractMcpUiMeta(res._meta);
            const id = `${server.name}:${res.uri}`;
            if (seenIds.has(id)) continue;
            seenIds.add(id);
            entrypoints.push({
              id,
              serverName: server.name,
              title: res.title || res.name || res.uri,
              ...(res.description ? { description: res.description } : {}),
              resourceUri: res.uri,
              surface: resMeta.surface ?? 'aux_pane',
              ...(resMeta.prefersBorder !== undefined ? { prefersBorder: resMeta.prefersBorder } : {}),
              ...(resMeta.csp ? { csp: resMeta.csp } : {}),
              hostId: host.id,
            });
          }
        } catch {
          // Ignore individual broken MCP server during discovery
        }
      })
    );

    // Ensure built-in A2UI Dock (`a2ui_dock`) entrypoint is available if `dsh-genui-a2ui` is installed
    const hasA2uiDock = entrypoints.some(
      (e) => e.toolName === 'a2ui_dock' || e.resourceUri.includes('app.html')
    );
    if (!hasA2uiDock) {
      const a2uiHtml = await loadA2uiHostHtmlForHost(this.executor, host, 'app.html', localHomeDir);
      if (a2uiHtml?.found) {
        const a2uiServer = enabledServers.find(
          (s) =>
            s.name === 'a2ui' ||
            s.name === 'dsh-genui-a2ui' ||
            s.name === 'agy-genui-a2ui' ||
            s.pluginDir === 'dsh-genui-a2ui' ||
            s.pluginDir === 'agy-genui-a2ui'
        );
        const serverName = a2uiServer?.name ?? 'dsh-genui-a2ui';
        entrypoints.push({
          id: `${serverName}:a2ui_dock`,
          serverName,
          toolName: 'a2ui_dock',
          title: 'A2UI Workspace',
          description: 'A2UI Generative UI interactive dock & dashboard surface',
          resourceUri: 'ui://a2ui/app.html',
          surface: 'aux_pane',
          prefersBorder: false,
          hostId: host.id,
        });
      }
    }

    return entrypoints;
  }

  async listServerResources(
    host: HostConfig,
    serverName: string,
    opts?: { workspace?: string; localHomeDir?: string }
  ): Promise<McpAppResourceInfo[]> {
    const server = await this.resolveServerConfig(host, serverName, opts?.workspace, opts?.localHomeDir);
    const { resources } = await this.introspectServer(host, server, {
      force: true,
      workspace: opts?.workspace,
      localHomeDir: opts?.localHomeDir,
    });
    return resources.map((r) => {
      const meta = extractMcpUiMeta(r._meta);
      return {
        uri: r.uri,
        ...(r.name || r.title ? { name: r.name || r.title } : {}),
        ...(r.description ? { description: r.description } : {}),
        ...(r.mimeType ? { mimeType: r.mimeType } : {}),
        ...(meta.csp ? { csp: meta.csp } : {}),
        ...(meta.prefersBorder !== undefined ? { prefersBorder: meta.prefersBorder } : {}),
      };
    });
  }

  async readServerResource(
    host: HostConfig,
    serverName: string,
    uri: string,
    opts?: { workspace?: string; localHomeDir?: string }
  ): Promise<{
    uri: string;
    mimeType?: string;
    text?: string;
    blob?: string;
    contents: McpRawResourceContents[];
  }> {
    if (!uri.trim()) {
      throw mcpHttpError(400, 'Resource uri is required');
    }
    const server = await this.resolveServerConfig(host, serverName, opts?.workspace, opts?.localHomeDir);
    const runtime = await this.buildRuntime(host, server, opts?.workspace, opts?.localHomeDir);
    const [res] = await this.sendRpcRequests(host, runtime, [
      { method: 'resources/read', params: { uri } },
    ]);
    const contents =
      res && typeof res === 'object' && Array.isArray((res as { contents?: unknown }).contents)
        ? ((res as { contents: McpRawResourceContents[] }).contents ?? [])
        : [];
    const first = contents[0];
    return {
      uri: first?.uri || uri,
      ...(first?.mimeType ? { mimeType: first.mimeType } : {}),
      ...(typeof first?.text === 'string' ? { text: first.text } : {}),
      ...(typeof first?.blob === 'string' ? { blob: first.blob } : {}),
      contents,
    };
  }

  async getUiResource(
    host: HostConfig,
    serverName: string,
    uri: string,
    opts?: { workspace?: string; localHomeDir?: string }
  ): Promise<McpAppResourceResult> {
    const cleanUri = uri.trim();
    if (!cleanUri.startsWith('ui://')) {
      throw mcpHttpError(400, `Invalid MCP App resource URI (must start with ui://): ${cleanUri}`);
    }
    const localHomeDir = opts?.localHomeDir ?? os.homedir();

    let server: McpServerInfo | null = null;
    try {
      server = await this.resolveServerConfig(host, serverName, opts?.workspace, localHomeDir);
    } catch (err) {
      // Allow built-in dsh-genui-a2ui fallback (legacy agy-genui-a2ui alias kept) even if MCP server config is omitted
      if (
        serverName !== 'dsh-genui-a2ui' &&
        serverName !== 'agy-genui-a2ui' &&
        serverName !== 'a2ui'
      ) {
        throw err;
      }
    }

    if (server) {
      try {
        const runtime = await this.buildRuntime(host, server, opts?.workspace, localHomeDir);
        const [readRes] = await this.sendRpcRequests(host, runtime, [
          { method: 'resources/read', params: { uri: cleanUri } },
        ]);
        const contents =
          readRes && typeof readRes === 'object' && Array.isArray((readRes as { contents?: unknown }).contents)
            ? ((readRes as { contents: McpRawResourceContents[] }).contents ?? [])
            : [];
        const first = contents[0];
        if (first && (typeof first.text === 'string' || typeof first.blob === 'string')) {
          const rawHtml =
            typeof first.text === 'string'
              ? first.text
              : Buffer.from(first.blob!, 'base64').toString('utf8');
          if (Buffer.byteLength(rawHtml, 'utf8') > MAX_UI_RESOURCE_BYTES) {
            throw mcpHttpError(413, 'MCP App UI HTML bundle exceeds 16 MiB limit');
          }

          let uiMeta = extractMcpUiMeta(first._meta);
          if (!uiMeta.csp && uiMeta.prefersBorder === undefined) {
            // Check cached resources/list metadata for _meta.ui.csp
            const { resources } = await this.introspectServer(host, server, {
              workspace: opts?.workspace,
              localHomeDir,
            }).catch(() => ({ resources: [] as McpRawResource[] }));
            const listed = resources.find((r) => r.uri === cleanUri);
            if (listed) {
              uiMeta = extractMcpUiMeta(listed._meta);
            }
          }

          const html = injectMcpAppCspHtml(rawHtml, uiMeta.csp);
          return {
            uri: cleanUri,
            serverName: server.name,
            mimeType: first.mimeType || 'text/html;profile=mcp-app',
            html,
            ...(uiMeta.prefersBorder !== undefined ? { prefersBorder: uiMeta.prefersBorder } : {}),
            ...(uiMeta.csp ? { csp: uiMeta.csp } : {}),
          };
        }
      } catch (err) {
        if ((err as { status?: number })?.status === 413 || (err as { status?: number })?.status === 403) {
          throw err;
        }
        // Fallback to A2UI dist HTML if this is the A2UI server
        const isA2ui =
          serverName === 'dsh-genui-a2ui' ||
          serverName === 'agy-genui-a2ui' ||
          serverName === 'a2ui' ||
          server.pluginDir === 'dsh-genui-a2ui' ||
          server.pluginDir === 'agy-genui-a2ui' ||
          cleanUri.startsWith('ui://a2ui');
        if (!isA2ui) {
          throw err;
        }
      }
    }

    // Fallback for A2UI core.html / app.html bundle
    const file = cleanUri.includes('core.html') ? 'core.html' : 'app.html';
    const loaded = await loadA2uiHostHtmlForHost(this.executor, host, file, localHomeDir);
    if (!loaded) {
      throw mcpHttpError(404, `MCP App UI resource not found: ${cleanUri}`);
    }
    return {
      uri: cleanUri,
      serverName,
      mimeType: 'text/html;profile=mcp-app',
      html: injectMcpAppCspHtml(loaded.html),
      prefersBorder: false,
    };
  }

  async callTool(
    host: HostConfig,
    input: {
      serverName: string;
      toolName: string;
      arguments?: Record<string, unknown>;
      caller?: 'app' | 'model';
      workspace?: string;
      localHomeDir?: string;
    }
  ): Promise<McpAppToolCallResult> {
    const serverName = input.serverName.trim();
    const toolName = input.toolName.trim();
    if (!serverName || !toolName) {
      throw mcpHttpError(400, 'serverName and toolName are required');
    }

    if (this.inFlightCalls >= this.maxInFlight) {
      throw mcpHttpError(
        429,
        `Too many concurrent MCP App tool calls (limit: ${this.maxInFlight} in-flight)`
      );
    }

    this.inFlightCalls += 1;
    try {
      const server = await this.resolveServerConfig(
        host,
        serverName,
        input.workspace,
        input.localHomeDir
      );
      const caller = input.caller ?? 'app';

      // Enforce enabledTools when invoked as model, and SEP-1865 _meta.ui.visibility when invoked from app UI
      const { tools } = await this.introspectServer(host, server, {
        workspace: input.workspace,
        localHomeDir: input.localHomeDir,
      }).catch(() => ({ tools: [] as McpRawTool[] }));

      const toolDef = tools.find((t) => t.name === toolName);
      if (toolDef) {
        const uiMeta = extractMcpUiMeta(toolDef._meta);
        if (caller === 'app' && uiMeta.visibility && !uiMeta.visibility.includes('app')) {
          throw mcpHttpError(
            403,
            `Tool "${toolName}" on "${server.name}" is not callable by MCP App UI (visibility=${JSON.stringify(
              uiMeta.visibility
            )})`
          );
        }
        if (caller === 'model' && uiMeta.visibility && !uiMeta.visibility.includes('model')) {
          throw mcpHttpError(
            403,
            `Tool "${toolName}" on "${server.name}" is not callable by model (visibility=${JSON.stringify(
              uiMeta.visibility
            )})`
          );
        }
      }

      if (
        caller === 'model' &&
        Array.isArray(server.enabledTools) &&
        server.enabledTools.length > 0 &&
        !server.enabledTools.includes(toolName)
      ) {
        throw mcpHttpError(403, `Tool "${toolName}" is disabled on MCP server "${server.name}"`);
      }

      const runtime = await this.buildRuntime(host, server, input.workspace, input.localHomeDir);
      const [res] = await this.sendRpcRequests(host, runtime, [
        {
          method: 'tools/call',
          params: {
            name: toolName,
            arguments: input.arguments ?? {},
          },
        },
      ]);

      if (res && typeof res === 'object') {
        return res as McpAppToolCallResult;
      }
      return { content: [] };
    } finally {
      this.inFlightCalls = Math.max(0, this.inFlightCalls - 1);
    }
  }
}
