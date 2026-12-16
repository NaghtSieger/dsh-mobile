import fs from 'node:fs';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { HostConfig } from '../../shared/types.js';
import { HostExecutor, shellQuote } from './ssh-exec.js';

export const MAX_MEDIA_BYTES = 200 * 1024 * 1024;
const MAX_BUFFER_READ_BYTES = 64 * 1024 * 1024;

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.pdf': 'application/pdf',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.markdown': 'text/markdown; charset=utf-8',
  '.mmd': 'text/vnd.mermaid; charset=utf-8',
  '.mermaid': 'text/vnd.mermaid; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jsonl': 'application/x-ndjson; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.toml': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.scss': 'text/plain; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.jsx': 'text/plain; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8',
  '.tsx': 'text/plain; charset=utf-8',
  '.py': 'text/plain; charset=utf-8',
  '.go': 'text/plain; charset=utf-8',
  '.rs': 'text/plain; charset=utf-8',
  '.swift': 'text/plain; charset=utf-8',
  '.java': 'text/plain; charset=utf-8',
  '.kt': 'text/plain; charset=utf-8',
  '.c': 'text/plain; charset=utf-8',
  '.cc': 'text/plain; charset=utf-8',
  '.cpp': 'text/plain; charset=utf-8',
  '.h': 'text/plain; charset=utf-8',
  '.hpp': 'text/plain; charset=utf-8',
  '.sh': 'text/plain; charset=utf-8',
  '.sql': 'text/plain; charset=utf-8',
};

const SENSITIVE_DIR_SEGMENTS = new Set([
  '.ssh',
  '.gnupg',
  '.aws',
  '.kube',
  '.agy-mobile',
  '.dsh-mobile',
  '.docker',
]);

const SENSITIVE_BASENAMES = new Set([
  'id_rsa',
  'id_dsa',
  'id_ed25519',
  'id_ecdsa',
  'authorized_keys',
  'known_hosts',
  'auth.json',
  'hosts.json',
  'vapid.json',
  'credentials',
  'credentials.json',
  '.credentials.yaml',
  'credentials.yaml',
  'secrets.json',
  '.netrc',
  '.npmrc',
  '.pypirc',
]);

const SENSITIVE_EXTENSIONS = new Set([
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.jks',
  '.kdbx',
]);

export interface MediaPathCheckResult {
  allowed: boolean;
  normalizedPath: string;
  reason?: string;
}

export interface ByteRangeParseResult {
  status: 200 | 206 | 416;
  start: number;
  end: number;
}

export function getMimeTypeForPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

function normalizePosixPrefix(dir: string): string {
  const norm = path.posix.normalize(dir);
  return norm.endsWith('/') ? norm : `${norm}/`;
}

export function isSensitivePath(normalizedPosixPath: string): boolean {
  const segments = normalizedPosixPath.split('/').filter(Boolean);
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (SENSITIVE_DIR_SEGMENTS.has(lower)) return true;
  }
  const base = (segments[segments.length - 1] ?? '').toLowerCase();
  if (!base) return true;
  if (base === '.env' || base.startsWith('.env.')) return true;
  if (SENSITIVE_BASENAMES.has(base)) return true;
  const ext = path.posix.extname(base).toLowerCase();
  if (SENSITIVE_EXTENSIONS.has(ext)) return true;
  return false;
}

export function validateMediaPath(
  rawPath: string,
  opts: { homeDir: string; allowedWorkspaces: string[] }
): MediaPathCheckResult {
  if (!rawPath || typeof rawPath !== 'string') {
    return { allowed: false, normalizedPath: '', reason: 'Missing path' };
  }
  if (rawPath.includes('\0')) {
    return { allowed: false, normalizedPath: '', reason: 'Invalid null byte in path' };
  }

  let cleaned = rawPath.trim();
  if (cleaned.startsWith('file://')) {
    cleaned = cleaned.slice('file://'.length);
    try {
      cleaned = decodeURIComponent(cleaned);
    } catch {
      // Keep raw if malformed encoding
    }
  }

  if (cleaned === '~' || cleaned.startsWith('~/')) {
    cleaned = path.posix.join(opts.homeDir, cleaned.slice(2));
  }

  // Reject any explicit '..' traversal segments before normalization
  const rawSegments = cleaned.split(/[\\/]+/);
  if (rawSegments.includes('..')) {
    return { allowed: false, normalizedPath: '', reason: 'Path traversal is forbidden' };
  }

  if (!cleaned.startsWith('/')) {
    return { allowed: false, normalizedPath: '', reason: 'Path must be absolute' };
  }

  const normalized = path.posix.normalize(cleaned);
  if (normalized.split('/').includes('..')) {
    return { allowed: false, normalizedPath: normalized, reason: 'Path traversal is forbidden' };
  }

  if (isSensitivePath(normalized)) {
    return { allowed: false, normalizedPath: normalized, reason: 'Access to sensitive path is forbidden' };
  }

  const allowedPrefixes: string[] = [
    normalizePosixPrefix(path.posix.join(opts.homeDir, '.dsh', 'meme-packs')),
    normalizePosixPrefix(path.posix.join(opts.homeDir, '.dsh', 'artifacts')),
    normalizePosixPrefix(path.posix.join(opts.homeDir, '.dsh', 'attachments')),
  ];

  for (const ws of opts.allowedWorkspaces) {
    if (!ws) continue;
    const expandedWs =
      ws === '~' || ws.startsWith('~/') ? path.posix.join(opts.homeDir, ws.slice(2)) : ws;
    if (expandedWs.startsWith('/') && expandedWs !== '/' && expandedWs !== opts.homeDir) {
      allowedPrefixes.push(normalizePosixPrefix(expandedWs));
    }
  }

  const inAllowlist = allowedPrefixes.some((prefix) => normalized.startsWith(prefix));
  if (!inAllowlist) {
    return { allowed: false, normalizedPath: normalized, reason: 'Path is outside allowed media directories' };
  }

  return { allowed: true, normalizedPath: normalized };
}

export function parseHttpRangeHeader(rangeHeader: string | undefined, totalSize: number): ByteRangeParseResult {
  if (!rangeHeader || !rangeHeader.trim()) {
    return {
      status: 200,
      start: 0,
      end: Math.max(0, totalSize - 1),
    };
  }
  const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim().split(',')[0]?.trim() || '');
  if (!m) {
    return { status: 416, start: 0, end: 0 };
  }
  if (totalSize <= 0) {
    return { status: 416, start: 0, end: 0 };
  }

  const [, startStr, endStr] = m;
  if (!startStr && !endStr) {
    return { status: 416, start: 0, end: 0 };
  }

  let start: number;
  let end: number;
  if (!startStr) {
    // Suffix byte-range-spec: bytes=-500
    const suffixLen = Number.parseInt(endStr, 10);
    if (!Number.isFinite(suffixLen) || suffixLen <= 0) {
      return { status: 416, start: 0, end: 0 };
    }
    start = Math.max(0, totalSize - suffixLen);
    end = totalSize - 1;
  } else {
    start = Number.parseInt(startStr, 10);
    end = endStr ? Number.parseInt(endStr, 10) : totalSize - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalSize || start > end) {
      return { status: 416, start: 0, end: 0 };
    }
    end = Math.min(end, totalSize - 1);
  }

  return { status: 206, start, end };
}

/**
 * Shared HTTP 200 / 206 Partial Content Range streamer for local & SSH files up to 200 MB.
 * Uses Node `fs.createReadStream` locally and POSIX `dd`/`tail -c` binary streaming over SSH.
 */
export async function streamVerifiedFileWithRange(params: {
  executor: HostExecutor;
  host: HostConfig;
  verifiedRealOrRemotePath: string;
  totalSize: number;
  mimeType: string;
  req: http.IncomingMessage;
  res: http.ServerResponse;
  corsHeaders?: Record<string, string>;
  cacheControl?: string;
  downloadFilename?: string;
  maxBytes?: number;
}): Promise<void> {
  const maxBytes = params.maxBytes ?? MAX_MEDIA_BYTES;
  const cors = params.corsHeaders ?? {};
  if (params.totalSize > maxBytes) {
    params.res.writeHead(413, {
      'Content-Type': 'application/json; charset=utf-8',
      ...cors,
    });
    params.res.end(
      JSON.stringify({
        error: `Media file exceeds ${Math.round(maxBytes / (1024 * 1024))}MB streaming limit`,
      })
    );
    return;
  }

  const rangeHeader = typeof params.req.headers.range === 'string' ? params.req.headers.range : undefined;
  const parsedRange = parseHttpRangeHeader(rangeHeader, params.totalSize);

  const commonHeaders: Record<string, string> = {
    'Accept-Ranges': 'bytes',
    'Cache-Control': params.cacheControl ?? 'private, max-age=3600',
    ...cors,
  };
  if (params.downloadFilename) {
    const safeAscii = params.downloadFilename.replace(/["\\\r\n]/g, '_');
    const encoded = encodeURIComponent(params.downloadFilename);
    commonHeaders['Content-Disposition'] = `attachment; filename="${safeAscii}"; filename*=UTF-8''${encoded}`;
  }

  if (parsedRange.status === 416) {
    params.res.writeHead(416, {
      ...commonHeaders,
      'Content-Range': `bytes */${params.totalSize}`,
      'Content-Length': '0',
    });
    params.res.end();
    return;
  }

  const contentLength = params.totalSize === 0 ? 0 : parsedRange.end - parsedRange.start + 1;
  const status = parsedRange.status;
  const headers: Record<string, string> = {
    ...commonHeaders,
    'Content-Type': params.mimeType,
    'Content-Length': String(contentLength),
  };
  if (status === 206) {
    headers['Content-Range'] = `bytes ${parsedRange.start}-${parsedRange.end}/${params.totalSize}`;
  }

  params.res.writeHead(status, headers);
  if (params.req.method === 'HEAD' || contentLength === 0) {
    params.res.end();
    return;
  }

  if (params.host.kind === 'local') {
    await new Promise<void>((resolve) => {
      const stream = fs.createReadStream(params.verifiedRealOrRemotePath, {
        start: parsedRange.start,
        end: parsedRange.end,
      });
      const cleanup = () => {
        if (!stream.destroyed) stream.destroy();
      };
      params.res.on('close', cleanup);
      stream.on('error', () => {
        if (!params.res.writableEnded) params.res.end();
        resolve();
      });
      stream.on('end', () => resolve());
      stream.pipe(params.res);
    });
    return;
  }

  // Remote SSH byte-range streaming via POSIX `tail -c +N | head -c LEN` / `dd` fallback
  const qPath = shellQuote(params.verifiedRealOrRemotePath);
  const startPlusOne = parsedRange.start + 1;
  const remoteStreamCmd =
    status === 200
      ? `cat -- ${qPath}`
      : `if tail -c +1 /dev/null >/dev/null 2>&1 && head -c 0 /dev/null >/dev/null 2>&1; then tail -c +${startPlusOne} -- ${qPath} | head -c ${contentLength}; else dd if=${qPath} bs=1 skip=${parsedRange.start} count=${contentLength} 2>/dev/null; fi`;

  await new Promise<void>((resolve) => {
    const { proc } = params.executor.spawnRemoteShell(params.host, remoteStreamCmd);
    let sent = 0;
    const cleanup = () => {
      if (!proc.killed) {
        try {
          proc.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
    };
    params.res.on('close', cleanup);
    proc.stdout.on('data', (chunk: Buffer) => {
      if (params.res.writableEnded || params.res.destroyed) return;
      const remaining = contentLength - sent;
      if (remaining <= 0) return;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      sent += slice.length;
      params.res.write(slice);
      if (sent >= contentLength) {
        params.res.end();
        cleanup();
      }
    });
    proc.on('close', () => {
      if (!params.res.writableEnded) params.res.end();
      resolve();
    });
    proc.on('error', () => {
      if (!params.res.writableEnded) params.res.end();
      resolve();
    });
  });
}

type MediaInspectResult =
  | { ok: true; status: 200; realPath: string; size: number; mimeType: string }
  | { ok: false; status: number; error: string };

export class MediaProxy {
  constructor(private executor: HostExecutor) {}

  private inspectLocalMedia(
    host: HostConfig,
    rawPath: string,
    activeWorkspaces: string[],
    localHomeDir = os.homedir()
  ): MediaInspectResult {
    const allWorkspaces = [...host.defaultWorkspaces, ...activeWorkspaces];
    const check = validateMediaPath(rawPath, { homeDir: localHomeDir, allowedWorkspaces: allWorkspaces });
    if (!check.allowed) {
      return { ok: false, status: 403, error: check.reason || 'Forbidden media path' };
    }
    if (!fs.existsSync(check.normalizedPath)) {
      return { ok: false, status: 404, error: 'Media file not found' };
    }
    let realPath: string;
    try {
      realPath = fs.realpathSync(check.normalizedPath);
    } catch {
      return { ok: false, status: 404, error: 'Media file not found' };
    }

    const resolvedHome = (() => {
      try {
        return fs.realpathSync(localHomeDir);
      } catch {
        return localHomeDir;
      }
    })();
    const resolvedWorkspaces = allWorkspaces.map((ws) => {
      try {
        const expanded = ws === '~' || ws.startsWith('~/') ? path.join(localHomeDir, ws.slice(2)) : ws;
        return fs.existsSync(expanded) ? fs.realpathSync(expanded) : ws;
      } catch {
        return ws;
      }
    });
    const realCheck = validateMediaPath(realPath, {
      homeDir: resolvedHome,
      allowedWorkspaces: [...allWorkspaces, ...resolvedWorkspaces],
    });
    if (!realCheck.allowed) {
      return { ok: false, status: 403, error: 'Symlink target is forbidden' };
    }

    const stat = fs.statSync(realPath);
    if (!stat.isFile()) {
      return { ok: false, status: 400, error: 'Path is not a file' };
    }
    if (stat.size > MAX_MEDIA_BYTES) {
      return { ok: false, status: 413, error: 'Media file too large' };
    }
    return {
      ok: true,
      status: 200,
      realPath,
      size: stat.size,
      mimeType: getMimeTypeForPath(realPath),
    };
  }

  private async inspectRemoteMedia(
    host: HostConfig,
    rawPath: string,
    activeWorkspaces: string[]
  ): Promise<MediaInspectResult> {
    const allWorkspaces = [...host.defaultWorkspaces, ...activeWorkspaces];
    const remoteHome = await this.executor.resolveRemoteHome(host);
    const check = validateMediaPath(rawPath, { homeDir: remoteHome, allowedWorkspaces: allWorkspaces });
    if (!check.allowed) {
      return { ok: false, status: 403, error: check.reason || 'Forbidden media path' };
    }

    const script = `
const fs = require('fs');
const path = require('path');
const os = require('os');
const homeDir = os.homedir();
const target = ${JSON.stringify(check.normalizedPath)};
const rawWsList = ${JSON.stringify(allWorkspaces)};
const SENSITIVE_DIRS = new Set(['.ssh','.gnupg','.aws','.kube','.agy-mobile','.dsh-mobile','.docker']);
const SENSITIVE_FILES = new Set(['id_rsa','id_dsa','id_ed25519','id_ecdsa','authorized_keys','known_hosts','auth.json','hosts.json','vapid.json','credentials','credentials.json','.credentials.yaml','credentials.yaml','secrets.json','.netrc','.npmrc','.pypirc']);
const SENSITIVE_EXTS = new Set(['.pem','.key','.p12','.pfx','.jks','.kdbx']);
function isSensitive(p) {
  const segs = p.split('/').filter(Boolean);
  for (const s of segs) if (SENSITIVE_DIRS.has(s.toLowerCase())) return true;
  const b = (segs[segs.length - 1] || '').toLowerCase();
  if (!b || b === '.env' || b.startsWith('.env.') || SENSITIVE_FILES.has(b)) return true;
  return SENSITIVE_EXTS.has(path.posix.extname(b).toLowerCase());
}
function normPrefix(d) {
  const n = path.posix.normalize(d);
  return n.endsWith('/') ? n : n + '/';
}
if (!fs.existsSync(target)) {
  process.stdout.write(JSON.stringify({ status: 404, error: 'Media file not found' }));
  process.exit(0);
}
try {
  const realTarget = fs.realpathSync(target);
  if (isSensitive(realTarget)) {
    process.stdout.write(JSON.stringify({ status: 403, error: 'Symlink target is forbidden' }));
    process.exit(0);
  }
  const realHome = fs.realpathSync(homeDir);
  const prefixes = [
    normPrefix(path.posix.join(realHome, '.dsh', 'meme-packs')),
    normPrefix(path.posix.join(realHome, '.dsh', 'artifacts')),
    normPrefix(path.posix.join(realHome, '.dsh', 'attachments')),
  ];
  for (const ws of rawWsList) {
    if (!ws) continue;
    const exp = ws === '~' || ws.startsWith('~/') ? path.posix.join(homeDir, ws.slice(2)) : ws;
    try {
      const rw = fs.existsSync(exp) ? fs.realpathSync(exp) : exp;
      if (rw.startsWith('/') && rw !== '/' && rw !== realHome) prefixes.push(normPrefix(rw));
    } catch {}
  }
  if (!prefixes.some((p) => realTarget.startsWith(p))) {
    process.stdout.write(JSON.stringify({ status: 403, error: 'Symlink target is forbidden' }));
    process.exit(0);
  }
  const st = fs.statSync(realTarget);
  if (!st.isFile()) {
    process.stdout.write(JSON.stringify({ status: 400, error: 'Path is not a file' }));
    process.exit(0);
  }
  if (st.size > ${MAX_MEDIA_BYTES}) {
    process.stdout.write(JSON.stringify({ status: 413, error: 'Media file too large' }));
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ status: 200, realPath: realTarget, size: st.size }));
} catch (err) {
  process.stdout.write(JSON.stringify({ status: 404, error: (err && err.message) || 'Media read error' }));
}
`;
    try {
      const { stdout } = await this.executor.runShell(
        host,
        'export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"; node -',
        { stdin: script, timeoutMs: 10000, maxBuffer: 1024 * 1024 }
      );
      const parsed = JSON.parse(stdout || '{}') as {
        status?: number;
        realPath?: string;
        size?: number;
        error?: string;
      };
      if (parsed.status !== 200 || typeof parsed.realPath !== 'string' || typeof parsed.size !== 'number') {
        return {
          ok: false,
          status: parsed.status ?? 404,
          error: parsed.error || 'Media file not found',
        };
      }
      return {
        ok: true,
        status: 200,
        realPath: parsed.realPath,
        size: parsed.size,
        mimeType: getMimeTypeForPath(parsed.realPath),
      };
    } catch (err) {
      return { ok: false, status: 404, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async streamMedia(
    host: HostConfig,
    rawPath: string,
    activeWorkspaces: string[],
    req: http.IncomingMessage,
    res: http.ServerResponse,
    opts?: {
      localHomeDir?: string;
      corsHeaders?: Record<string, string>;
      downloadFilename?: string;
    }
  ): Promise<void> {
    const cors = opts?.corsHeaders ?? {};
    const inspected =
      host.kind === 'local'
        ? this.inspectLocalMedia(host, rawPath, activeWorkspaces, opts?.localHomeDir ?? os.homedir())
        : await this.inspectRemoteMedia(host, rawPath, activeWorkspaces);

    if (!inspected.ok) {
      res.writeHead(inspected.status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        ...cors,
      });
      res.end(JSON.stringify({ error: inspected.error }));
      return;
    }

    await streamVerifiedFileWithRange({
      executor: this.executor,
      host,
      verifiedRealOrRemotePath: inspected.realPath,
      totalSize: inspected.size,
      mimeType: inspected.mimeType,
      req,
      res,
      corsHeaders: cors,
      downloadFilename: opts?.downloadFilename,
    });
  }

  async readMedia(
    host: HostConfig,
    rawPath: string,
    activeWorkspaces: string[],
    localHomeDir = os.homedir()
  ): Promise<{ buffer: Buffer; mimeType: string; status: number; error?: string }> {
    if (host.kind === 'local') {
      const inspected = this.inspectLocalMedia(host, rawPath, activeWorkspaces, localHomeDir);
      if (!inspected.ok) {
        return { buffer: Buffer.alloc(0), mimeType: 'text/plain', status: inspected.status, error: inspected.error };
      }
      if (inspected.size > MAX_BUFFER_READ_BYTES) {
        return {
          buffer: Buffer.alloc(0),
          mimeType: 'text/plain',
          status: 413,
          error: 'Use HTTP Range streaming for media > 64MB',
        };
      }
      return {
        buffer: fs.readFileSync(inspected.realPath),
        mimeType: inspected.mimeType,
        status: 200,
      };
    }

    const inspected = await this.inspectRemoteMedia(host, rawPath, activeWorkspaces);
    if (!inspected.ok) {
      return { buffer: Buffer.alloc(0), mimeType: 'text/plain', status: inspected.status, error: inspected.error };
    }
    if (inspected.size > MAX_BUFFER_READ_BYTES) {
      return {
        buffer: Buffer.alloc(0),
        mimeType: 'text/plain',
        status: 413,
        error: 'Use HTTP Range streaming for media > 64MB',
      };
    }

    try {
      const res = await this.executor.runShellBuffer(
        host,
        `cat -- ${shellQuote(inspected.realPath)}`,
        { timeoutMs: 25000, maxBuffer: Math.max(8 * 1024 * 1024, inspected.size + 65536) }
      );
      return {
        buffer: res.stdout,
        mimeType: inspected.mimeType,
        status: 200,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { buffer: Buffer.alloc(0), mimeType: 'text/plain', status: 404, error: msg };
    }
  }
}

/**
 * Injected SEP-1865 / A2UI bridge script for `/api/a2ui-host/{core,app}.html`.
 * Bridges parent <-> opaque-sandboxed iframe messages (`a2ui-render`, `a2ui-theme`,
 * `a2ui-ready`, `a2ui-resize`, `a2ui-action`, `a2ui-model-context`, `a2ui-tool-call` /
 * `a2ui-tool-result`) with the official MCP Apps JSON-RPC protocol spoken inside
 * `agy-genui-a2ui/dist/{core,app}.html`.
 */
const A2UI_BRIDGE_SCRIPT = `<script data-dsh-mobile-bridge="1">
(function () {
  var currentTheme = 'dark';
  var pendingPayload = null;
  var appInitialized = false;
  var realParent = window.parent;
  var pendingToolCalls = new Map();

  function buildHostStyleVars(theme) {
    var dark = theme !== 'light';
    return {
      '--color-background-primary': dark ? '#0b1017' : '#f8fafc',
      '--color-background-secondary': dark ? '#111827' : '#f1f5f9',
      '--color-background-tertiary': dark ? '#1e293b' : '#e2e8f0',
      '--color-text-primary': dark ? '#f1f5f9' : '#0f172a',
      '--color-text-secondary': dark ? '#94a3b8' : '#475569',
      '--color-border-primary': dark ? 'rgba(148,163,184,0.22)' : 'rgba(15,23,42,0.14)',
      '--color-ring-primary': dark ? '#22d3ee' : '#0284c7',
      '--font-sans': 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
      '--font-mono': 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace'
    };
  }

  function applyStyleVars(theme) {
    var vars = buildHostStyleVars(theme);
    var root = document.documentElement;
    if (!root) return vars;
    root.dataset.theme = theme;
    root.classList.toggle('dark', theme !== 'light');
    root.classList.toggle('light', theme === 'light');
    root.style.colorScheme = theme;
    Object.keys(vars).forEach(function (k) {
      root.style.setProperty(k, vars[k]);
    });
    return vars;
  }

  function notifyParent(msg) {
    try {
      if (realParent && realParent !== window) {
        realParent.postMessage(msg, '*');
      }
    } catch (e) {}
  }

  function dispatchToApp(msg) {
    try {
      window.dispatchEvent(new MessageEvent('message', { data: msg, origin: window.location.origin }));
    } catch (e) {
      try { window.postMessage(msg, '*'); } catch (_) {}
    }
  }

  function deliverPayload(payload, theme) {
    if (theme) {
      currentTheme = theme === 'light' ? 'light' : 'dark';
      var vars = applyStyleVars(currentTheme);
      dispatchToApp({
        jsonrpc: '2.0',
        method: 'ui/notifications/host-context-changed',
        params: { theme: currentTheme, styles: { variables: vars } }
      });
    }
    if (payload && typeof payload === 'object') {
      dispatchToApp({
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-input',
        params: { arguments: payload }
      });
      dispatchToApp({
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-result',
        params: {
          structuredContent: payload,
          content: [{ type: 'text', text: JSON.stringify(payload) }]
        }
      });
    }
  }

  var origPostMessage = null;
  try {
    origPostMessage = realParent && realParent.postMessage ? realParent.postMessage.bind(realParent) : null;
  } catch (e) {}

  function extractTextFromParams(params) {
    var text = '';
    if (params && params.content) {
      if (typeof params.content === 'string') text = params.content;
      else if (typeof params.content.text === 'string') text = params.content.text;
      else if (Array.isArray(params.content)) {
        text = params.content.map(function (c) { return c && c.text ? c.text : ''; }).filter(Boolean).join('\\n');
      }
    }
    return text;
  }

  function handleAppOutgoing(data) {
    if (!data || typeof data !== 'object' || data.jsonrpc !== '2.0') return false;
    var method = data.method;
    var id = data.id;
    var params = data.params || {};

    if (method === 'ui/initialize') {
      appInitialized = true;
      var vars = applyStyleVars(currentTheme);
      setTimeout(function () {
        dispatchToApp({
          jsonrpc: '2.0',
          id: id,
          result: {
            protocolVersion: (params && params.protocolVersion) || '2026-01-26',
            hostInfo: { name: 'dsh-mobile', version: '1.0.0' },
            hostCapabilities: {
              openLinks: {},
              serverTools: { listChanged: true },
              serverResources: { listChanged: true },
              message: { text: {} },
              updateModelContext: { text: {}, resourceLink: {} }
            },
            hostContext: {
              theme: currentTheme,
              styles: { variables: vars }
            }
          }
        });
        notifyParent({ type: 'a2ui-ready' });
        if (pendingPayload) {
          var p = pendingPayload;
          pendingPayload = null;
          setTimeout(function () { deliverPayload(p, currentTheme); }, 20);
        }
      }, 0);
      return true;
    }

    if (method === 'ui/notifications/size-changed') {
      var h = Number(params.height || 0);
      var w = Number(params.width || 0);
      if (h > 0) notifyParent({ type: 'a2ui-resize', height: h, width: w || undefined });
      return true;
    }

    if (method === 'ui/update-model-context') {
      var ctxText = extractTextFromParams(params);
      if (id !== undefined && id !== null) {
        setTimeout(function () { dispatchToApp({ jsonrpc: '2.0', id: id, result: {} }); }, 0);
      }
      notifyParent({
        type: 'a2ui-model-context',
        text: ctxText,
        payload: params
      });
      return true;
    }

    if (method === 'ui/message') {
      var msgText = extractTextFromParams(params);
      var meta = (params && params._meta && params._meta['com.google.antigravity/message']) || {};
      if (id !== undefined && id !== null) {
        setTimeout(function () { dispatchToApp({ jsonrpc: '2.0', id: id, result: {} }); }, 0);
      }
      if (msgText) {
        notifyParent({
          type: 'a2ui-action',
          text: msgText,
          target: meta.target || 'current',
          payload: params
        });
      }
      return true;
    }

    if (method === 'ui/open-link') {
      if (id !== undefined && id !== null) {
        setTimeout(function () { dispatchToApp({ jsonrpc: '2.0', id: id, result: {} }); }, 0);
      }
      if (params && params.url) {
        notifyParent({ type: 'a2ui-open-link', url: String(params.url) });
      }
      return true;
    }

    if (method === 'com.google.antigravity/toggle-aux-pane') {
      if (id !== undefined && id !== null) {
        setTimeout(function () { dispatchToApp({ jsonrpc: '2.0', id: id, result: {} }); }, 0);
      }
      notifyParent({ type: 'a2ui-toggle-aux-pane', payload: params });
      return true;
    }

    if (method === 'tools/call') {
      var callKey = String(id !== undefined && id !== null ? id : 'tc-' + Date.now());
      if (id !== undefined && id !== null) {
        var fallbackTimer = setTimeout(function () {
          if (!pendingToolCalls.has(callKey)) return;
          pendingToolCalls.delete(callKey);
          dispatchToApp({ jsonrpc: '2.0', id: id, result: { content: [] } });
        }, 12000);
        pendingToolCalls.set(callKey, { id: id, timer: fallbackTimer });
      }
      notifyParent({
        type: 'a2ui-tool-call',
        requestId: callKey,
        serverName: 'dsh-genui-a2ui',
        toolName: params.name,
        arguments: params.arguments || {},
        payload: params
      });
      return true;
    }

    return false;
  }

  try {
    var parentProxy = new Proxy(realParent, {
      get: function (target, prop) {
        if (prop === 'postMessage') {
          return function (msg, targetOrigin) {
            if (handleAppOutgoing(msg)) return;
            if (origPostMessage) origPostMessage(msg, targetOrigin || '*');
          };
        }
        var val = target[prop];
        return typeof val === 'function' ? val.bind(target) : val;
      }
    });
    Object.defineProperty(window, 'parent', { get: function () { return parentProxy; }, configurable: true });
  } catch (e) {}

  window.addEventListener('message', function (ev) {
    var data = ev.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'a2ui-theme') {
      currentTheme = data.theme === 'light' ? 'light' : 'dark';
      deliverPayload(null, currentTheme);
      return;
    }
    if (data.type === 'a2ui-render') {
      if (data.theme) currentTheme = data.theme === 'light' ? 'light' : 'dark';
      if (appInitialized) {
        deliverPayload(data.payload, currentTheme);
      } else {
        pendingPayload = data.payload;
      }
      return;
    }
    if (data.type === 'a2ui-tool-result' && data.requestId) {
      var entry = pendingToolCalls.get(String(data.requestId));
      if (entry) {
        clearTimeout(entry.timer);
        pendingToolCalls.delete(String(data.requestId));
        if (data.error) {
          dispatchToApp({
            jsonrpc: '2.0',
            id: entry.id,
            error: { code: -32000, message: String(data.error) }
          });
        } else {
          dispatchToApp({
            jsonrpc: '2.0',
            id: entry.id,
            result: data.result || { content: [] }
          });
        }
      }
      return;
    }
    if (data.type === 'a2ui-tool-cancelled') {
      dispatchToApp({
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-cancelled',
        params: { reason: data.reason || 'cancelled' }
      });
    }
  });

  function reportHeight() {
    var h = Math.max(
      document.documentElement ? document.documentElement.scrollHeight : 0,
      document.body ? document.body.scrollHeight : 0
    );
    if (h > 0) notifyParent({ type: 'a2ui-resize', height: h });
  }
  window.addEventListener('load', function () {
    reportHeight();
    if (typeof ResizeObserver !== 'undefined' && document.body) {
      var ro = new ResizeObserver(function () { reportHeight(); });
      ro.observe(document.body);
    }
  });
})();
</script>`;

function buildFallbackA2uiHtml(file: string): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>AGY A2UI Fallback (${file})</title>
  <style>
    :root { color-scheme: dark light; }
    body { margin: 0; padding: 14px; font-family: system-ui, -apple-system, sans-serif; background: transparent; color: #e2e8f0; font-size: 13px; }
    [data-theme="light"] body { color: #181a18; }
    .card { border: 1px solid rgba(34,211,238,0.28); border-radius: 10px; padding: 12px; background: rgba(15,23,42,0.55); }
    [data-theme="light"] .card { background: rgba(255,255,255,0.85); border-color: rgba(224,90,30,0.3); }
    h3 { margin: 0 0 8px; font-size: 14px; }
    pre { margin: 8px 0 0; overflow: auto; font-size: 11px; opacity: 0.85; white-space: pre-wrap; }
    .actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
    button { border: 1px solid rgba(34,211,238,0.5); background: rgba(34,211,238,0.14); color: inherit; border-radius: 6px; padding: 6px 12px; font-size: 12px; cursor: pointer; }
  </style>
</head>
<body>
  <div class="card">
    <h3 id="title">A2UI Card</h3>
    <div id="actions" class="actions"></div>
    <pre id="raw"></pre>
  </div>
  <script data-dsh-mobile-bridge="1">
  (function () {
    function send(m) { try { window.parent.postMessage(m, '*'); } catch (e) {} }
    function reportHeight() {
      var h = Math.max(document.documentElement.scrollHeight, document.body.scrollHeight);
      if (h > 0) send({ type: 'a2ui-resize', height: h });
    }
    window.addEventListener('message', function (ev) {
      var d = ev.data;
      if (!d || typeof d !== 'object') return;
      if (d.theme) document.documentElement.dataset.theme = d.theme;
      if (d.type === 'a2ui-render' && d.payload) {
        document.getElementById('title').textContent = d.payload.title || 'A2UI Surface';
        document.getElementById('raw').textContent = JSON.stringify(d.payload, null, 2);
        var actEl = document.getElementById('actions');
        actEl.innerHTML = '';
        var opts = Array.isArray(d.payload.options) ? d.payload.options : [];
        opts.forEach(function (opt) {
          var label = typeof opt === 'string' ? opt : (opt.label || opt.name || opt.value || 'Select');
          var btn = document.createElement('button');
          btn.textContent = label;
          btn.onclick = function () {
            send({ type: 'a2ui-action', action: label, text: '[a2ui-action] ' + label, payload: opt });
          };
          actEl.appendChild(btn);
        });
        reportHeight();
      }
    });
    send({ type: 'a2ui-ready' });
    reportHeight();
  })();
  </script>
</body>
</html>`;
}

function injectA2uiBridgeIntoHtml(rawHtml: string): string {
  if (rawHtml.includes('<head>')) {
    return rawHtml.replace('<head>', `<head>\n${A2UI_BRIDGE_SCRIPT}`);
  }
  return `${A2UI_BRIDGE_SCRIPT}\n${rawHtml}`;
}

export function loadA2uiHostHtml(file: string, homeDir = os.homedir()): { html: string; found: boolean } | null {
  if (file !== 'core.html' && file !== 'app.html') {
    return null;
  }
  const candidates = [
    path.join(homeDir, '.dsh', 'plugins', 'dsh-genui-a2ui', 'dist', file),
    path.join(homeDir, 'Projects', 'personal', 'dsh-genui-a2ui', 'dist', file),
  ];
  for (const target of candidates) {
    if (fs.existsSync(target)) {
      const rawHtml = fs.readFileSync(target, 'utf8');
      return { html: injectA2uiBridgeIntoHtml(rawHtml), found: true };
    }
  }
  return { html: buildFallbackA2uiHtml(file), found: false };
}

export async function loadA2uiHostHtmlForHost(
  executor: HostExecutor,
  host: HostConfig | undefined,
  file: string,
  localHomeDir = os.homedir()
): Promise<{ html: string; found: boolean } | null> {
  if (file !== 'core.html' && file !== 'app.html') return null;
  const local = loadA2uiHostHtml(file, localHomeDir);
  if (!host || host.kind === 'local' || local?.found) {
    return local;
  }
  try {
    const qFile = shellQuote(file);
    const cmd = `for p in "$HOME/.dsh/plugins/dsh-genui-a2ui/dist/"${qFile} "$HOME/Projects/personal/dsh-genui-a2ui/dist/"${qFile}; do if [ -f "$p" ]; then cat -- "$p"; exit 0; fi; done; exit 2`;
    const { stdout } = await executor.runShell(host, cmd, { timeoutMs: 8000, maxBuffer: 16 * 1024 * 1024 });
    if (stdout.trim()) {
      return { html: injectA2uiBridgeIntoHtml(stdout), found: true };
    }
  } catch {
    // Fallback to local stub
  }
  return local;
}
