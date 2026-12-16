import { spawn } from 'child_process';
import fs from 'fs';
import http from 'http';
import net from 'net';
import os from 'os';
import path from 'path';
import { Duplex } from 'stream';
import { WebSocket, WebSocketServer } from 'ws';
import type { HostConfig } from '../../shared/types.js';
import { buildSshTransportArgs, HostExecutor } from './ssh-exec.js';
import type { MobileStore } from './store.js';

export interface ListeningDevPort {
  port: number;
  process?: string;
  pid?: number;
  address?: string;
  label?: string;
  url: string;
}

interface CdpTargetInfo {
  id: string;
  type: string;
  title: string;
  url: string;
  webSocketDebuggerUrl?: string;
}

const SYSTEM_IGNORED_PROCESSES = new Set([
  'sshd',
  'launchd',
  'ControlCe',
  'ControlCenter',
  'rapportd',
  'AirPlayXPCHelper',
  'AirPlayXP',
  'mDNSResponder',
  'SystemUIServer',
  'cupsd',
  'systemd',
  'systemd-resolve',
  'avahi-daemon',
  'bluetoothd',
  'WiFiAgent',
  'loginwindow',
  'Finder',
]);

const remoteForbiddenPortsCache = new Map<string, { ports: Set<number>; fetchedAt: number }>();

const COMMON_DSH_DAEMON_PORTS = [22, 3080, 47910, 58942] as const;
const FORWARDED_AUTH_COOKIES = new Set([
  'dsh_mobile_ticket',
  'agy_mobile_ticket',
  'agy_ticket',
  'endlink_ticket',
]);

export function isValidUserLoopbackPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1024 && port <= 65535;
}

function collectLocalDaemonPorts(_homeDir: string, selfServerPort?: number): Set<number> {
  const forbidden = new Set<number>(COMMON_DSH_DAEMON_PORTS);
  if (typeof selfServerPort === 'number' && selfServerPort > 0) {
    forbidden.add(selfServerPort);
  }
  return forbidden;
}

export async function getForbiddenHostPorts(
  executor: HostExecutor,
  host: HostConfig,
  localHomeDir = os.homedir(),
  selfServerPort?: number
): Promise<Set<number>> {
  if (executor.isLocalHost(host)) {
    return collectLocalDaemonPorts(localHomeDir, selfServerPort);
  }

  const cached = remoteForbiddenPortsCache.get(host.id);
  if (cached && Date.now() - cached.fetchedAt < 15_000) {
    return new Set(cached.ports);
  }

  const ports = new Set<number>(COMMON_DSH_DAEMON_PORTS);
  if (typeof host.sshPort === 'number' && host.sshPort > 0) {
    ports.add(host.sshPort);
  }
  if (typeof selfServerPort === 'number' && selfServerPort > 0) {
    ports.add(selfServerPort);
  }

  remoteForbiddenPortsCache.set(host.id, { ports, fetchedAt: Date.now() });
  return new Set(ports);
}

/**
 * Create a Duplex stream connected strictly to 127.0.0.1:<port> on either the local machine
 * or an SSH host (`ssh -W 127.0.0.1:<port>`). Never connects to external IPs/origins.
 */
export function openHostLoopbackStream(
  executor: HostExecutor,
  host: HostConfig,
  port: number
): Promise<Duplex> {
  if (!isValidUserLoopbackPort(port)) {
    return Promise.reject(Object.assign(new Error(`Invalid loopback port: ${port}`), { status: 400 }));
  }

  if (executor.isLocalHost(host)) {
    return new Promise<Duplex>((resolve, reject) => {
      const sock = net.connect({ host: '127.0.0.1', port });
      const onError = (err: Error) => {
        sock.destroy();
        reject(err);
      };
      sock.once('error', onError);
      sock.once('connect', () => {
        sock.removeListener('error', onError);
        resolve(sock);
      });
    });
  }

  return new Promise<Duplex>((resolve, reject) => {
    const target = executor.getActiveRoute(host);
    if (!target) {
      reject(new Error(`Host "${host.name}" has no SSH address configured`));
      return;
    }
    const { args, destination } = buildSshTransportArgs(host, target);
    const child = spawn('ssh', [...args, '-W', `127.0.0.1:${port}`, destination], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stderrBuf = '';
    let settled = false;

    const duplex = new Duplex({
      read() {
        child.stdout?.resume();
      },
      write(chunk, encoding, callback) {
        if (!child.stdin || child.stdin.destroyed) {
          callback(new Error('SSH tunnel stdin closed'));
          return;
        }
        const ok = child.stdin.write(chunk, encoding, callback);
        if (!ok) {
          child.stdin.once('drain', () => undefined);
        }
      },
      final(callback) {
        try {
          child.stdin?.end();
        } catch {
          // ignore
        }
        callback();
      },
      destroy(err, callback) {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        callback(err);
      },
    });

    // Add net.Socket compatibility shims expected by Node's http.Agent & ws client
    const socketLike = duplex as Duplex & Record<string, unknown>;
    socketLike.remoteAddress = '127.0.0.1';
    socketLike.remotePort = port;
    socketLike.setNoDelay = () => duplex;
    socketLike.setKeepAlive = () => duplex;
    socketLike.ref = () => duplex;
    socketLike.unref = () => duplex;
    socketLike.setTimeout = (ms: number, cb?: () => void) => {
      if (cb && ms > 0) {
        const t = setTimeout(() => {
          duplex.emit('timeout');
          cb();
        }, ms);
        duplex.once('close', () => clearTimeout(t));
      }
      return duplex;
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      if (!duplex.push(chunk)) {
        child.stdout?.pause();
      }
    });
    child.stdout?.on('end', () => {
      duplex.push(null);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBuf.length < 2048) stderrBuf += chunk.toString('utf8');
    });

    child.once('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      } else {
        duplex.destroy(err);
      }
    });

    child.once('close', (code) => {
      if (!settled) {
        settled = true;
        reject(new Error(stderrBuf.trim() || `SSH tunnel to 127.0.0.1:${port} closed (code ${code ?? 1})`));
      } else {
        duplex.push(null);
        duplex.destroy();
      }
    });

    // Give ssh -W a brief window to fail immediately on bad host/refused tunnel, otherwise resolve stream
    const readyTimer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(duplex);
      }
    }, 120);

    child.stdout?.once('readable', () => {
      if (!settled) {
        clearTimeout(readyTimer);
        settled = true;
        resolve(duplex);
      }
    });
  });
}

export async function detectListeningDevPorts(
  executor: HostExecutor,
  host: HostConfig,
  localHomeDir = os.homedir(),
  selfServerPort?: number
): Promise<ListeningDevPort[]> {
  const forbidden = await getForbiddenHostPorts(executor, host, localHomeDir, selfServerPort);
  // Also exclude language_server_* processes explicitly
  const cmd =
    'lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null || ss -tlnp 2>/dev/null || netstat -anv -p tcp 2>/dev/null || true';

  let stdout = '';
  try {
    const res = await executor.runShell(host, cmd, { timeoutMs: 6000 });
    stdout = res.stdout;
  } catch {
    return [];
  }

  const byPort = new Map<number, ListeningDevPort>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('COMMAND') || line.startsWith('State') || line.startsWith('Active')) continue;

    // Pattern 1: lsof output: `node 12345 user 22u IPv6 ... TCP 127.0.0.1:5173 (LISTEN)`
    const lsofMatch = line.match(/^(\S+)\s+(\d+)\s+\S+.*?\bTCP\s+(\S+):(\d+)\s+\(LISTEN\)/i);
    if (lsofMatch) {
      const proc = lsofMatch[1]!;
      const pid = Number(lsofMatch[2]);
      const address = lsofMatch[3]!;
      const port = Number(lsofMatch[4]);
      if (!isValidUserLoopbackPort(port) || forbidden.has(port)) continue;
      if (SYSTEM_IGNORED_PROCESSES.has(proc) || /^language_server/i.test(proc)) continue;
      if (!byPort.has(port)) {
        byPort.set(port, {
          port,
          process: proc,
          pid,
          address,
          label: `${proc} (:${port})`,
          url: `/api/preview-proxy/${encodeURIComponent(host.id)}/${port}/`,
        });
      }
      continue;
    }

    // Pattern 2: ss -tlnp output: `LISTEN 0 511 127.0.0.1:3000 0.0.0.0:* users:(("vite",pid=442,fd=11))`
    const ssMatch = line.match(/^LISTEN\s+\d+\s+\d+\s+(\S+):(\d+)\s+\S+(?:\s+users:\(\("([^"]+)",pid=(\d+))?/i);
    if (ssMatch) {
      const address = ssMatch[1]!;
      const port = Number(ssMatch[2]);
      const proc = ssMatch[3] || 'server';
      const pid = ssMatch[4] ? Number(ssMatch[4]) : undefined;
      if (!isValidUserLoopbackPort(port) || forbidden.has(port)) continue;
      if (SYSTEM_IGNORED_PROCESSES.has(proc) || /^language_server/i.test(proc)) continue;
      if (!byPort.has(port)) {
        byPort.set(port, {
          port,
          process: proc,
          ...(pid !== undefined ? { pid } : {}),
          address,
          label: `${proc} (:${port})`,
          url: `/api/preview-proxy/${encodeURIComponent(host.id)}/${port}/`,
        });
      }
    }
  }

  return Array.from(byPort.values()).sort((a, b) => a.port - b.port);
}

function stripFrameBlockingCsp(cspValue: string): string {
  const directives = cspValue
    .split(';')
    .map((d) => d.trim())
    .filter((d) => d.length > 0 && !/^frame-ancestors\b/i.test(d));
  return directives.join('; ');
}

function rewriteUpstreamLocationHeader(
  locationValue: string,
  targetPort: number,
  mountPrefix: string
): string {
  const trimmed = locationValue.trim();
  const localhostRe = new RegExp(
    `^https?:\\/\\/(?:localhost|127\\.0\\.0\\.1|\\[::1\\])(?::${targetPort})?(\\/.*)?$`,
    'i'
  );
  const m = trimmed.match(localhostRe);
  if (m) {
    const suffix = m[1] || '/';
    return `${mountPrefix}${suffix.startsWith('/') ? suffix : `/${suffix}`}`;
  }
  if (trimmed.startsWith('/') && !trimmed.startsWith(mountPrefix)) {
    return `${mountPrefix}${trimmed}`;
  }
  return trimmed;
}

export async function proxyLoopbackHttpRequest(opts: {
  executor: HostExecutor;
  store?: MobileStore;
  host: HostConfig;
  port: number;
  mountPrefix: string;
  subPath: string;
  queryString: string;
  req: http.IncomingMessage;
  res: http.ServerResponse;
  localHomeDir?: string;
  corsHeaders?: Record<string, string>;
}): Promise<void> {
  const { executor, store, host, port, mountPrefix, req, res } = opts;
  const localHomeDir = opts.localHomeDir ?? os.homedir();
  const selfPort = req.socket.localPort;

  // Reject any SSRF attempt disguised in headers or port
  if (!isValidUserLoopbackPort(port)) {
    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8', ...(opts.corsHeaders ?? {}) });
    res.end(JSON.stringify({ error: `Invalid preview port: ${port} (must be 1024..65535)` }));
    return;
  }

  const forbidden = await getForbiddenHostPorts(executor, host, localHomeDir, selfPort);
  if (forbidden.has(port)) {
    res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', ...(opts.corsHeaders ?? {}) });
    res.end(JSON.stringify({ error: `Port ${port} is a protected daemon or system port` }));
    return;
  }

  // Strip auth query tokens before forwarding to upstream dev server so tokens never leak to user apps
  const forwardParams = new URLSearchParams(opts.queryString.startsWith('?') ? opts.queryString.slice(1) : opts.queryString);
  const hadAuthParam = forwardParams.has('token') || forwardParams.has('ticket');
  forwardParams.delete('token');
  forwardParams.delete('ticket');
  const cleanSearch = forwardParams.toString();
  const upstreamPath = `${opts.subPath.startsWith('/') ? opts.subPath : `/${opts.subPath || ''}`}${
    cleanSearch ? `?${cleanSearch}` : ''
  }`;

  let stream: Duplex;
  try {
    stream = await openHostLoopbackStream(executor, host, port);
  } catch (err) {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', ...(opts.corsHeaders ?? {}) });
      res.end(
        JSON.stringify({
          error: `Unable to reach 127.0.0.1:${port} on ${host.name}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        })
      );
    }
    return;
  }

  const forwardHeaders: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (!v) continue;
    const lower = k.toLowerCase();
    if (
      lower === 'host' ||
      lower === 'authorization' ||
      lower === 'connection' ||
      lower === 'keep-alive' ||
      lower === 'transfer-encoding'
    ) {
      continue;
    }
    if (lower.startsWith('x-dsh-')) {
      continue;
    }
    if (lower === 'cookie' && typeof v === 'string') {
      // Strip all mobile auth cookies before sending to upstream dev server
      const filteredCookies = v
        .split(';')
        .map((c) => c.trim())
        .filter((c) => {
          if (!c) return false;
          const eq = c.indexOf('=');
          const name = (eq >= 0 ? c.slice(0, eq) : c).trim();
          return !FORWARDED_AUTH_COOKIES.has(name);
        })
        .join('; ');
      if (filteredCookies) forwardHeaders[k] = filteredCookies;
      continue;
    }
    forwardHeaders[k] = v;
  }
  forwardHeaders.host = `127.0.0.1:${port}`;
  forwardHeaders['x-forwarded-host'] = req.headers.host || `127.0.0.1:${port}`;
  forwardHeaders['x-forwarded-prefix'] = mountPrefix;

  const agent = new http.Agent({ keepAlive: false });
  (agent as unknown as { createConnection: () => Duplex }).createConnection = () => stream;

  await new Promise<void>((resolve) => {
    const upstreamReq = http.request(
      {
        agent,
        host: '127.0.0.1',
        port,
        method: req.method || 'GET',
        path: upstreamPath,
        headers: forwardHeaders,
        timeout: 30_000,
      },
      (upstreamRes) => {
        const outHeaders: Record<string, string | string[]> = {
          ...(opts.corsHeaders ?? {}),
        };

        for (const [rk, rv] of Object.entries(upstreamRes.headers)) {
          if (rv === undefined) continue;
          const lower = rk.toLowerCase();
          // Strip iframe-blocking headers (WB-PREV-01)
          if (lower === 'x-frame-options') continue;
          if (lower === 'content-security-policy') {
            const rawCsp = Array.isArray(rv) ? rv.join('; ') : rv;
            const cleaned = stripFrameBlockingCsp(rawCsp);
            if (cleaned) outHeaders['content-security-policy'] = cleaned;
            continue;
          }
          if (lower === 'location') {
            const rawLoc = Array.isArray(rv) ? rv[0] || '' : rv;
            outHeaders.location = rewriteUpstreamLocationHeader(rawLoc, port, mountPrefix);
            continue;
          }
          outHeaders[rk] = rv;
        }

        // Issue a path-scoped ticket cookie when initial iframe load carried ?ticket= or ?token=
        if (hadAuthParam && store) {
          const minted = store.mintAuthTicket({
            scope: 'preview',
            pathPrefix: mountPrefix,
            ttlSec: 3600,
          });
          const cookieVal = `dsh_mobile_ticket=${encodeURIComponent(minted.ticket)}; Path=${mountPrefix}; HttpOnly; SameSite=Lax; Max-Age=3600`;
          const prevSetCookie = outHeaders['set-cookie'];
          if (Array.isArray(prevSetCookie)) {
            outHeaders['set-cookie'] = [...prevSetCookie, cookieVal];
          } else if (typeof prevSetCookie === 'string') {
            outHeaders['set-cookie'] = [prevSetCookie, cookieVal];
          } else {
            outHeaders['set-cookie'] = [cookieVal];
          }
        }

        res.writeHead(upstreamRes.statusCode ?? 200, outHeaders);
        upstreamRes.pipe(res);
        upstreamRes.on('end', () => resolve());
        upstreamRes.on('error', () => {
          res.destroy();
          resolve();
        });
      }
    );

    upstreamReq.on('timeout', () => {
      upstreamReq.destroy(new Error('Upstream dev server timed out'));
    });

    upstreamReq.on('error', (err) => {
      stream.destroy();
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', ...(opts.corsHeaders ?? {}) });
        res.end(
          JSON.stringify({
            error: `Preview proxy upstream error (127.0.0.1:${port}): ${err.message}`,
          })
        );
      } else {
        res.destroy();
      }
      resolve();
    });

    req.on('close', () => {
      if (!res.writableEnded) {
        upstreamReq.destroy();
        stream.destroy();
      }
    });

    if (req.method === 'GET' || req.method === 'HEAD') {
      upstreamReq.end();
    } else {
      req.pipe(upstreamReq);
    }
  });
}

export async function proxyLoopbackWsUpgrade(opts: {
  executor: HostExecutor;
  host: HostConfig;
  port: number;
  subPath: string;
  queryString: string;
  req: http.IncomingMessage;
  socket: Duplex;
  head: Buffer;
  localHomeDir?: string;
}): Promise<void> {
  const { executor, host, port, req, socket, head } = opts;
  const localHomeDir = opts.localHomeDir ?? os.homedir();
  const selfPort = req.socket.localPort;

  if (!isValidUserLoopbackPort(port)) {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }

  const forbidden = await getForbiddenHostPorts(executor, host, localHomeDir, selfPort);
  if (forbidden.has(port)) {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }

  const forwardParams = new URLSearchParams(opts.queryString.startsWith('?') ? opts.queryString.slice(1) : opts.queryString);
  forwardParams.delete('token');
  forwardParams.delete('ticket');
  const cleanSearch = forwardParams.toString();
  const upstreamPath = `${opts.subPath.startsWith('/') ? opts.subPath : `/${opts.subPath || ''}`}${
    cleanSearch ? `?${cleanSearch}` : ''
  }`;

  let upstream: Duplex;
  try {
    upstream = await openHostLoopbackStream(executor, host, port);
  } catch {
    socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }

  const headerLines: string[] = [`GET ${upstreamPath} HTTP/1.1`, `Host: 127.0.0.1:${port}`];
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const k = req.rawHeaders[i]!;
    const v = req.rawHeaders[i + 1] ?? '';
    const lower = k.toLowerCase();
    if (lower === 'host' || lower === 'authorization' || lower === 'cookie') continue;
    if (lower.startsWith('x-dsh-')) continue;
    if (lower === 'origin') {
      headerLines.push(`Origin: http://127.0.0.1:${port}`);
      continue;
    }
    headerLines.push(`${k}: ${v}`);
  }
  headerLines.push('', '');

  upstream.write(headerLines.join('\r\n'));
  if (head && head.length > 0) {
    upstream.write(head);
  }

  upstream.pipe(socket);
  socket.pipe(upstream);

  const cleanup = () => {
    upstream.destroy();
    socket.destroy();
  };
  upstream.on('error', cleanup);
  socket.on('error', cleanup);
  upstream.on('close', cleanup);
  socket.on('close', cleanup);
}

// ==================== LIVE BROWSER SUBAGENT & CDP VIEWER (`/ws/browser-preview`) ====================

async function fetchJsonOverLoopback<T>(
  executor: HostExecutor,
  host: HostConfig,
  port: number,
  reqPath: string,
  timeoutMs = 3000
): Promise<T | null> {
  let stream: Duplex | null = null;
  try {
    stream = await openHostLoopbackStream(executor, host, port);
  } catch {
    return null;
  }

  const agent = new http.Agent({ keepAlive: false });
  (agent as unknown as { createConnection: () => Duplex }).createConnection = () => stream!;

  return new Promise<T | null>((resolve) => {
    const req = http.request(
      {
        agent,
        host: '127.0.0.1',
        port,
        method: 'GET',
        path: reqPath,
        headers: { Host: `127.0.0.1:${port}`, Accept: 'application/json' },
        timeout: timeoutMs,
      },
      (res) => {
        if ((res.statusCode ?? 500) >= 400) {
          res.resume();
          resolve(null);
          return;
        }
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as T;
            resolve(parsed);
          } catch {
            resolve(null);
          }
        });
        res.on('error', () => resolve(null));
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
    req.on('error', () => {
      stream?.destroy();
      resolve(null);
    });
    req.end();
  });
}

async function discoverHostCdpPorts(
  executor: HostExecutor,
  host: HostConfig,
  localHomeDir: string,
  preferredPort?: number
): Promise<number[]> {
  const candidates: number[] = [];
  if (preferredPort && isValidUserLoopbackPort(preferredPort)) {
    candidates.push(preferredPort);
  }

  const script = `
const fs = require('fs');
const path = require('path');
const os = require('os');
const home = ${executor.isLocalHost(host) ? JSON.stringify(localHomeDir) : 'os.homedir()'};
const files = [
  path.join(home, '.dsh', 'browser-profile', 'DevToolsActivePort'),
  path.join(home, 'Library', 'Application Support', 'Google', 'Chrome', 'DevToolsActivePort'),
  path.join(home, 'Library', 'Application Support', 'Google', 'Chrome Canary', 'DevToolsActivePort'),
  path.join(home, '.config', 'google-chrome', 'DevToolsActivePort'),
  path.join(home, '.config', 'chromium', 'DevToolsActivePort'),
];
const ports = [];
for (const fp of files) {
  try {
    if (!fs.existsSync(fp)) continue;
    const first = fs.readFileSync(fp, 'utf8').split(/\\r?\\n/)[0].trim();
    const p = Number(first);
    if (Number.isInteger(p) && p >= 1024 && p <= 65535) ports.push(p);
  } catch {}
}
process.stdout.write(JSON.stringify(ports));
`;
  try {
    const cmd =
      executor.isLocalHost(host)
        ? 'node -'
        : 'export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"; node -';
    const { stdout } = await executor.runShell(host, cmd, { stdin: script, timeoutMs: 3500 });
    const found = JSON.parse(stdout || '[]') as number[];
    for (const p of found) {
      if (isValidUserLoopbackPort(p) && !candidates.includes(p)) candidates.push(p);
    }
  } catch {
    // ignore
  }

  for (const fallback of [9222, 9223]) {
    if (!candidates.includes(fallback)) candidates.push(fallback);
  }
  return candidates;
}

async function readLatestBrainScreenshot(
  executor: HostExecutor,
  host: HostConfig,
  localHomeDir: string,
  rawSessionId?: string,
  lastSeenKey?: string
): Promise<{
  key: string;
  fileName: string;
  filePath: string;
  mimeType: string;
  dataBase64: string;
  mtimeMs: number;
} | null> {
  const script = `
const fs = require('fs');
const path = require('path');
const os = require('os');
const home = ${executor.isLocalHost(host) ? JSON.stringify(localHomeDir) : 'os.homedir()'};
const targetSid = ${JSON.stringify(rawSessionId || '')};
const lastKey = ${JSON.stringify(lastSeenKey || '')};
const exts = new Set(['.png', '.jpg', '.jpeg', '.webp']);

const dirs = [];
const dshArtifactsRoot = path.join(home, '.dsh', 'artifacts');
if (fs.existsSync(dshArtifactsRoot)) {
  if (targetSid) {
    // Only scan screenshot directories belonging to the requested session id.
    try {
      for (const ent of fs.readdirSync(dshArtifactsRoot, { withFileTypes: true })) {
        if (ent.isDirectory() && ent.name.includes(targetSid)) {
          dirs.push(path.join(dshArtifactsRoot, ent.name));
        }
      }
      // Also tolerate a nested <sessionId>/<subdir> layout.
      if (dirs.length === 0) {
        for (const ent of fs.readdirSync(dshArtifactsRoot, { withFileTypes: true })) {
          if (!ent.isDirectory()) continue;
          const sub = path.join(dshArtifactsRoot, ent.name);
          try {
            for (const subEnt of fs.readdirSync(sub, { withFileTypes: true })) {
              if (subEnt.isDirectory() && subEnt.name.includes(targetSid)) {
                dirs.push(path.join(sub, subEnt.name));
              }
            }
          } catch {}
        }
      }
    } catch {}
  } else {
    dirs.push(dshArtifactsRoot);
  }
}

let newest = null;
for (const dir of dirs) {
  const scan = (cur, depth) => {
    if (depth > 2) return;
    let ents = [];
    try { ents = fs.readdirSync(cur, { withFileTypes: true }); } catch { return; }
    for (const ent of ents) {
      if (ent.name.startsWith('.') && ent.name !== '.system_generated') continue;
      const fp = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        scan(fp, depth + 1);
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (!exts.has(ext)) continue;
        try {
          const st = fs.statSync(fp);
          if (st.size > 0 && st.size <= 12 * 1024 * 1024) {
            if (!newest || st.mtimeMs > newest.mtimeMs) {
              newest = { fp, name: ent.name, ext, mtimeMs: st.mtimeMs };
            }
          }
        } catch {}
      }
    }
  };
  scan(dir, 0);
}

if (!newest) {
  process.stdout.write('null');
  process.exit(0);
}
const key = newest.fp + ':' + Math.floor(newest.mtimeMs);
if (key === lastKey) {
  process.stdout.write(JSON.stringify({ unchanged: true, key }));
  process.exit(0);
}
const mime = newest.ext === '.png' ? 'image/png' : newest.ext === '.webp' ? 'image/webp' : 'image/jpeg';
const b64 = fs.readFileSync(newest.fp).toString('base64');
process.stdout.write(JSON.stringify({
  key,
  fileName: newest.name,
  filePath: newest.fp,
  mimeType: mime,
  dataBase64: b64,
  mtimeMs: newest.mtimeMs
}));
`;
  try {
    const cmd =
      executor.isLocalHost(host)
        ? 'node -'
        : 'export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"; node -';
    const { stdout } = await executor.runShell(host, cmd, {
      stdin: script,
      timeoutMs: 6000,
      maxBuffer: 20 * 1024 * 1024,
    });
    const parsed = JSON.parse(stdout || 'null') as
      | null
      | { unchanged?: boolean; key: string }
      | {
          key: string;
          fileName: string;
          filePath: string;
          mimeType: string;
          dataBase64: string;
          mtimeMs: number;
        };
    if (!parsed || !('dataBase64' in parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function mapCdpSpecialKey(key: string): { key: string; code: string; windowsVirtualKeyCode: number; text?: string } {
  switch (key) {
    case 'Enter':
      return { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' };
    case 'Backspace':
      return { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 };
    case 'Tab':
      return { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 };
    case 'Escape':
      return { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 };
    case 'ArrowUp':
      return { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 };
    case 'ArrowDown':
      return { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 };
    case 'ArrowLeft':
      return { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 };
    case 'ArrowRight':
      return { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 };
    case ' ':
    case 'Space':
      return { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' };
    default: {
      const ch = key.length === 1 ? key : '';
      return {
        key,
        code: ch ? `Key${ch.toUpperCase()}` : key,
        windowsVirtualKeyCode: ch ? ch.toUpperCase().charCodeAt(0) : 0,
        ...(ch ? { text: ch } : {}),
      };
    }
  }
}

const browserPreviewWss = new WebSocketServer({ noServer: true });

export function handleBrowserPreviewWsUpgrade(opts: {
  executor: HostExecutor;
  host: HostConfig;
  rawSessionId?: string;
  preferredCdpPort?: number;
  initialUrl?: string;
  localHomeDir?: string;
  req: http.IncomingMessage;
  socket: Duplex;
  head: Buffer;
}): void {
  const localHomeDir = opts.localHomeDir ?? os.homedir();
  const safeInitialUrl =
    typeof opts.initialUrl === 'string' && /^https?:\/\//i.test(opts.initialUrl.trim())
      ? opts.initialUrl.trim()
      : undefined;

  browserPreviewWss.handleUpgrade(opts.req, opts.socket, opts.head, (clientWs) => {
    let closed = false;
    let cdpWs: WebSocket | null = null;
    let cdpRpcId = 1;
    let controlling = false;
    let lastFrameWidth = 1280;
    let lastFrameHeight = 800;
    let currentUrl = safeInitialUrl ?? '';
    let currentTitle = '';
    let lastBrainKey = '';
    let requestedTargetId = '';
    let initialUrlApplied = false;
    const cdpPending = new Map<number, (res: Record<string, unknown> | null) => void>();

    const sendClient = (payload: Record<string, unknown>) => {
      if (closed || clientWs.readyState !== WebSocket.OPEN) return;
      try {
        clientWs.send(JSON.stringify(payload));
      } catch {
        // ignore
      }
    };

    const sendCdp = (
      method: string,
      params: Record<string, unknown> = {}
    ): Promise<Record<string, unknown> | null> => {
      if (!cdpWs || cdpWs.readyState !== WebSocket.OPEN) {
        return Promise.resolve(null);
      }
      const id = cdpRpcId++;
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          cdpPending.delete(id);
          resolve(null);
        }, 4000);
        cdpPending.set(id, (res) => {
          clearTimeout(timer);
          resolve(res);
        });
        try {
          cdpWs!.send(JSON.stringify({ id, method, params }));
        } catch {
          clearTimeout(timer);
          cdpPending.delete(id);
          resolve(null);
        }
      });
    };

    const refreshCdpNavHistory = async () => {
      const hist = await sendCdp('Page.getNavigationHistory');
      if (!hist) return;
      const idx = typeof hist.currentIndex === 'number' ? hist.currentIndex : 0;
      const entries = Array.isArray(hist.entries)
        ? (hist.entries as Array<{ id: number; url?: string; title?: string }>)
        : [];
      const cur = entries[idx];
      if (cur?.url) currentUrl = cur.url;
      if (cur?.title) currentTitle = cur.title;
      sendClient({
        type: 'meta',
        mode: 'cdp',
        cdpConnected: true,
        controlling,
        url: currentUrl,
        title: currentTitle,
        canGoBack: idx > 0,
        canGoForward: idx < entries.length - 1,
      });
    };

    const teardownCdp = () => {
      for (const [, resolve] of cdpPending) resolve(null);
      cdpPending.clear();
      if (cdpWs) {
        try {
          cdpWs.close();
        } catch {
          // ignore
        }
        cdpWs = null;
      }
    };

    let connectingCdp = false;
    const tryAttachCdp = async () => {
      if (closed || connectingCdp || (cdpWs && cdpWs.readyState === WebSocket.OPEN)) return;
      if (!opts.executor.hasShellAccess(opts.host)) return;
      connectingCdp = true;
      try {
        const ports = await discoverHostCdpPorts(
          opts.executor,
          opts.host,
          localHomeDir,
          opts.preferredCdpPort
        );
        const forbidden = await getForbiddenHostPorts(
          opts.executor,
          opts.host,
          localHomeDir,
          opts.req.socket.localPort
        );

        for (const port of ports) {
          if (forbidden.has(port)) continue;
          const list = await fetchJsonOverLoopback<CdpTargetInfo[]>(
            opts.executor,
            opts.host,
            port,
            '/json/list'
          );
          if (!Array.isArray(list) || list.length === 0) continue;

          const pages = list.filter(
            (t) =>
              t.type === 'page' &&
              typeof t.webSocketDebuggerUrl === 'string' &&
              !t.url?.startsWith('devtools://') &&
              !t.url?.startsWith('chrome-extension://')
          );
          const chosen =
            (requestedTargetId ? pages.find((p) => p.id === requestedTargetId) : undefined) ??
            (safeInitialUrl ? pages.find((p) => p.url === safeInitialUrl) : undefined) ??
            pages[0] ??
            list.find((t) => typeof t.webSocketDebuggerUrl === 'string');
          if (!chosen?.webSocketDebuggerUrl) continue;

          sendClient({
            type: 'targets',
            targets: pages.map((p) => ({ id: p.id, title: p.title, url: p.url })),
            activeTargetId: chosen.id,
          });

          let parsedWsUrl: URL;
          try {
            parsedWsUrl = new URL(chosen.webSocketDebuggerUrl);
          } catch {
            continue;
          }
          const wsPath = `${parsedWsUrl.pathname}${parsedWsUrl.search}`;
          const stream = await openHostLoopbackStream(opts.executor, opts.host, port);

          const wsClient = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`, {
            createConnection: () => stream as unknown as net.Socket,
          });

          await new Promise<void>((resolve) => {
            const openTimer = setTimeout(() => {
              try {
                wsClient.close();
              } catch {
                // ignore
              }
              resolve();
            }, 3500);

            wsClient.once('open', () => {
              clearTimeout(openTimer);
              cdpWs = wsClient;
              currentUrl = chosen.url || '';
              currentTitle = chosen.title || 'Chrome CDP';
              resolve();
            });

            wsClient.once('error', () => {
              clearTimeout(openTimer);
              stream.destroy();
              resolve();
            });
          });

          if (cdpWs && cdpWs.readyState === WebSocket.OPEN) {
            cdpWs.on('message', (raw) => {
              let msg: Record<string, unknown>;
              try {
                msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
              } catch {
                return;
              }

              if (typeof msg.id === 'number') {
                const cb = cdpPending.get(msg.id);
                if (cb) {
                  cdpPending.delete(msg.id);
                  cb((msg.result as Record<string, unknown>) ?? null);
                }
                return;
              }

              const method = typeof msg.method === 'string' ? msg.method : '';
              const params = (msg.params as Record<string, unknown>) ?? {};

              if (method === 'Page.screencastFrame') {
                const sessionId = params.sessionId;
                if (typeof sessionId === 'number') {
                  void sendCdp('Page.screencastFrameAck', { sessionId });
                }
                const data = typeof params.data === 'string' ? params.data : '';
                const metadata = (params.metadata as Record<string, unknown>) ?? {};
                if (typeof metadata.deviceWidth === 'number' && metadata.deviceWidth > 0) {
                  lastFrameWidth = metadata.deviceWidth;
                }
                if (typeof metadata.deviceHeight === 'number' && metadata.deviceHeight > 0) {
                  lastFrameHeight = metadata.deviceHeight;
                }
                if (data) {
                  sendClient({
                    type: 'frame',
                    source: 'cdp',
                    dataBase64: data,
                    mimeType: 'image/jpeg',
                    width: lastFrameWidth,
                    height: lastFrameHeight,
                    url: currentUrl,
                    ts: Date.now(),
                  });
                }
              } else if (method === 'Page.frameNavigated' || method === 'Page.navigatedWithinDocument') {
                void refreshCdpNavHistory();
              } else if (method === 'Runtime.consoleAPICalled') {
                const level = typeof params.type === 'string' ? params.type : 'log';
                const args = Array.isArray(params.args)
                  ? (params.args as Array<{ value?: unknown; description?: string }>)
                  : [];
                const text = args
                  .map((a) => (a.value !== undefined ? String(a.value) : a.description || ''))
                  .filter(Boolean)
                  .join(' ');
                if (text) {
                  sendClient({ type: 'console', level, text, ts: Date.now() });
                }
              } else if (method === 'Log.entryAdded') {
                const entry = (params.entry as Record<string, unknown>) ?? {};
                const text = typeof entry.text === 'string' ? entry.text : '';
                const level = typeof entry.level === 'string' ? entry.level : 'info';
                if (text) {
                  sendClient({ type: 'console', level, text, ts: Date.now() });
                }
              }
            });

            cdpWs.on('close', () => {
              teardownCdp();
              sendClient({
                type: 'meta',
                mode: 'brain',
                cdpConnected: false,
                controlling: false,
                url: currentUrl,
                title: currentTitle,
              });
            });

            cdpWs.on('error', () => {
              teardownCdp();
            });

            await sendCdp('Page.enable');
            await sendCdp('Runtime.enable');
            await sendCdp('Log.enable');
            const isBlankTarget =
              !currentUrl ||
              currentUrl === 'about:blank' ||
              currentUrl.startsWith('chrome://newtab') ||
              currentUrl.startsWith('chrome://new-tab-page');
            if (!initialUrlApplied && safeInitialUrl && isBlankTarget) {
              initialUrlApplied = true;
              currentUrl = safeInitialUrl;
              await sendCdp('Page.navigate', { url: safeInitialUrl });
            }
            await refreshCdpNavHistory();
            await sendCdp('Page.startScreencast', {
              format: 'jpeg',
              quality: 72,
              maxWidth: 1280,
              maxHeight: 900,
              everyNthFrame: 1,
            });
            break;
          }
        }
      } finally {
        connectingCdp = false;
      }
    };

    let pollingBrain = false;
    const pollBrainFallback = async () => {
      if (closed || pollingBrain) return;
      if (!opts.executor.hasShellAccess(opts.host)) return;
      if (cdpWs && cdpWs.readyState === WebSocket.OPEN) return;
      pollingBrain = true;
      try {
        const shot = await readLatestBrainScreenshot(
          opts.executor,
          opts.host,
          localHomeDir,
          opts.rawSessionId,
          lastBrainKey
        );
        if (shot) {
          lastBrainKey = shot.key;
          currentUrl = shot.fileName;
          currentTitle = 'Browser Subagent Artifact';
          sendClient({
            type: 'meta',
            mode: 'brain',
            cdpConnected: false,
            controlling: false,
            url: shot.fileName,
            title: currentTitle,
            canGoBack: false,
            canGoForward: false,
          });
          sendClient({
            type: 'frame',
            source: 'brain',
            dataBase64: shot.dataBase64,
            mimeType: shot.mimeType,
            fileName: shot.fileName,
            path: shot.filePath,
            url: shot.fileName,
            width: lastFrameWidth,
            height: lastFrameHeight,
            ts: shot.mtimeMs,
          });
        }
      } finally {
        pollingBrain = false;
      }
    };

    sendClient({
      type: 'meta',
      mode: 'idle',
      cdpConnected: false,
      controlling: false,
      url: currentUrl,
      title: `Connecting browser preview on ${opts.host.name}...`,
      canGoBack: false,
      canGoForward: false,
    });

    void tryAttachCdp().then(() => pollBrainFallback());

    const watchInterval = setInterval(() => {
      if (!opts.executor.hasShellAccess(opts.host)) return;
      if (!cdpWs || cdpWs.readyState !== WebSocket.OPEN) {
        void tryAttachCdp();
        void pollBrainFallback();
      }
    }, 3000);

    clientWs.on('message', (raw) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
      } catch {
        return;
      }

      const action = typeof msg.type === 'string' ? msg.type : '';
      if (action === 'ping') {
        sendClient({ type: 'pong', ts: Date.now() });
        return;
      }

      if (action === 'select_target' && typeof msg.targetId === 'string') {
        requestedTargetId = msg.targetId;
        teardownCdp();
        void tryAttachCdp();
        return;
      }

      if (action === 'take_control') {
        controlling = true;
        sendClient({
          type: 'meta',
          mode: cdpWs ? 'cdp' : 'brain',
          cdpConnected: Boolean(cdpWs),
          controlling: true,
          url: currentUrl,
          title: currentTitle,
        });
        return;
      }

      if (action === 'release_control') {
        controlling = false;
        sendClient({
          type: 'meta',
          mode: cdpWs ? 'cdp' : 'brain',
          cdpConnected: Boolean(cdpWs),
          controlling: false,
          url: currentUrl,
          title: currentTitle,
        });
        return;
      }

      if (!cdpWs || cdpWs.readyState !== WebSocket.OPEN) {
        sendClient({
          type: 'error',
          message: 'No live Chrome DevTools Protocol session is active on this host',
        });
        return;
      }

      if (action === 'navigate' && typeof msg.url === 'string' && msg.url.trim()) {
        let targetUrl = msg.url.trim();
        if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(targetUrl) && targetUrl !== 'about:blank') {
          targetUrl = `https://${targetUrl}`;
        }
        void sendCdp('Page.navigate', { url: targetUrl }).then(() => refreshCdpNavHistory());
        return;
      }

      if (action === 'reload') {
        void sendCdp('Page.reload', {});
        return;
      }

      if (action === 'stop') {
        void sendCdp('Page.stopLoading', {});
        return;
      }

      if (action === 'back' || action === 'forward') {
        void (async () => {
          const hist = await sendCdp('Page.getNavigationHistory');
          if (!hist) return;
          const idx = typeof hist.currentIndex === 'number' ? hist.currentIndex : 0;
          const entries = Array.isArray(hist.entries)
            ? (hist.entries as Array<{ id: number }>)
            : [];
          const nextEntry = action === 'back' ? entries[idx - 1] : entries[idx + 1];
          if (nextEntry && typeof nextEntry.id === 'number') {
            await sendCdp('Page.navigateToHistoryEntry', { entryId: nextEntry.id });
            await refreshCdpNavHistory();
          }
        })();
        return;
      }

      if (action === 'click') {
        const x =
          typeof msg.x === 'number'
            ? Math.round(msg.x)
            : typeof msg.normalizedX === 'number'
              ? Math.round(msg.normalizedX * lastFrameWidth)
              : Math.round(lastFrameWidth / 2);
        const y =
          typeof msg.y === 'number'
            ? Math.round(msg.y)
            : typeof msg.normalizedY === 'number'
              ? Math.round(msg.normalizedY * lastFrameHeight)
              : Math.round(lastFrameHeight / 2);
        const button = msg.button === 'right' ? 'right' : 'left';
        void (async () => {
          await sendCdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' });
          await sendCdp('Input.dispatchMouseEvent', {
            type: 'mousePressed',
            x,
            y,
            button,
            clickCount: 1,
          });
          await sendCdp('Input.dispatchMouseEvent', {
            type: 'mouseReleased',
            x,
            y,
            button,
            clickCount: 1,
          });
        })();
        return;
      }

      if (action === 'scroll') {
        const x = typeof msg.x === 'number' ? Math.round(msg.x) : Math.round(lastFrameWidth / 2);
        const y = typeof msg.y === 'number' ? Math.round(msg.y) : Math.round(lastFrameHeight / 2);
        const deltaX = typeof msg.deltaX === 'number' ? msg.deltaX : 0;
        const deltaY = typeof msg.deltaY === 'number' ? msg.deltaY : 120;
        void sendCdp('Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x,
          y,
          deltaX,
          deltaY,
        });
        return;
      }

      if (action === 'type' && typeof msg.text === 'string' && msg.text) {
        void sendCdp('Input.insertText', { text: msg.text });
        return;
      }

      if (action === 'key' && typeof msg.key === 'string' && msg.key) {
        const mapped = mapCdpSpecialKey(msg.key);
        void (async () => {
          await sendCdp('Input.dispatchKeyEvent', {
            type: mapped.text ? 'keyDown' : 'rawKeyDown',
            key: mapped.key,
            code: mapped.code,
            windowsVirtualKeyCode: mapped.windowsVirtualKeyCode,
            nativeVirtualKeyCode: mapped.windowsVirtualKeyCode,
            ...(mapped.text ? { text: mapped.text } : {}),
          });
          await sendCdp('Input.dispatchKeyEvent', {
            type: 'keyUp',
            key: mapped.key,
            code: mapped.code,
            windowsVirtualKeyCode: mapped.windowsVirtualKeyCode,
            nativeVirtualKeyCode: mapped.windowsVirtualKeyCode,
          });
        })();
      }
    });

    clientWs.on('close', () => {
      closed = true;
      clearInterval(watchInterval);
      teardownCdp();
    });

    clientWs.on('error', () => {
      closed = true;
      clearInterval(watchInterval);
      teardownCdp();
    });
  });
}
