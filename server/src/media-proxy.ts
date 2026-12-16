import fs from 'node:fs';
import type http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type { HostConfig } from '../../shared/types.js';
import type { DshGatewayManager } from './dsh-gateway.js';
import { parseUnifiedSessionId } from './dsh-peer-ids.js';
import type { DshRpcClient } from './dsh-rpc-client.js';
import type { MobileStore } from './store.js';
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

  if (params.executor.isLocalHost(params.host)) {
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

interface DshMediaContext {
  rpc: DshRpcClient;
  rawSessionId: string;
  unifiedSessionId: string;
}

function expandMediaAttachment(
  attachments: Map<string, Buffer>,
  value: Record<string, unknown>
): Buffer | null {
  const direct =
    attachments.get('data') ??
    attachments.get('value.data') ??
    attachments.get('result.value.data') ??
    attachments.get('bytes');
  if (direct) return direct;
  if (attachments.size > 0) {
    const last = [...attachments.values()][attachments.size - 1];
    if (last) return last;
  }
  const rawData = value.data;
  if (rawData instanceof Uint8Array) return Buffer.from(rawData);
  if (Array.isArray(rawData) && rawData.every((n) => typeof n === 'number')) {
    return Buffer.from(rawData as number[]);
  }
  if (typeof rawData === 'string') return Buffer.from(rawData, 'base64');
  return null;
}

async function dshReadMediaBytes(
  rpc: DshRpcClient,
  rawSessionId: string,
  targetPath: string,
  offset: number,
  length: number
): Promise<{ buffer: Buffer; eof: boolean; offset: number; size?: number } | null> {
  try {
    const res = await rpc.callUnaryWithAttachments<{
      buffer: Buffer;
      eof: boolean;
      offset: number;
      size?: number;
    }>(
      'workspaceFiles/readBytes',
      {
        args: {
          workspaceFileScopeId: rawSessionId,
          path: targetPath,
          options: { range: { offset, length } },
        },
      },
      (value, attachments) => {
        const v = (value ?? {}) as Record<string, unknown>;
        return {
          buffer: expandMediaAttachment(attachments, v) ?? Buffer.alloc(0),
          eof: v.eof === true,
          offset: typeof v.offset === 'number' ? v.offset : offset,
          size: typeof v.bytes === 'number' ? v.bytes : undefined,
        };
      }
    );
    if (!res.ok || !res.value) return null;
    return res.value;
  } catch {
    return null;
  }
}

export class MediaProxy {
  private readonly opts: { gateway?: DshGatewayManager; store?: MobileStore; homeDir?: string };

  constructor(private executor: HostExecutor, opts?: { gateway?: DshGatewayManager; store?: MobileStore; homeDir?: string }) {
    this.opts = opts ?? {};
  }

  private async resolveDshMediaContext(
    host: HostConfig,
    sessionId?: string,
    explicitGateway?: DshGatewayManager
  ): Promise<DshMediaContext | null> {
    const gateway = explicitGateway ?? this.opts.gateway;
    if (!gateway || !sessionId) return null;
    if (this.executor.isLocalHost(host)) return null;
    if (this.executor.hasShellAccess(host)) return null;
    const parsed = parseUnifiedSessionId(sessionId);
    if (!parsed || parsed.hostId !== host.id) return null;
    if (!gateway.isHostConnected(parsed.hostId)) return null;
    try {
      const rpc = await gateway.getRpcClient(parsed.hostId);
      return { rpc, rawSessionId: parsed.rawId, unifiedSessionId: sessionId };
    } catch {
      return null;
    }
  }

  private async streamMediaViaDsh(
    dshCtx: DshMediaContext,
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
    const remoteHome = await this.executor.resolveRemoteHome(host).catch(() => host.remoteHome || os.homedir());
    const allWorkspaces = [...host.defaultWorkspaces, ...activeWorkspaces];
    const check = validateMediaPath(rawPath, { homeDir: remoteHome, allowedWorkspaces: allWorkspaces });
    if (!check.allowed) {
      res.writeHead(403, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        ...cors,
      });
      res.end(JSON.stringify({ error: check.reason || 'Forbidden media path' }));
      return;
    }
    let absPath = check.normalizedPath;
    let totalSize: number | undefined;
    try {
      const statRes = await dshCtx.rpc.call<{
        absolutePath?: string;
        version?: string;
        bytes?: number;
      }>('workspaceFiles/stat', {
        workspaceFileScopeId: dshCtx.rawSessionId,
        path: absPath,
      });
      if (!statRes.ok || !statRes.value) {
        res.writeHead(404, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          ...cors,
        });
        res.end(JSON.stringify({ error: 'Media file not found' }));
        return;
      }
      if (typeof statRes.value.absolutePath === 'string') absPath = statRes.value.absolutePath;
      if (typeof statRes.value.bytes === 'number') totalSize = statRes.value.bytes;
    } catch {
      res.writeHead(502, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        ...cors,
      });
      res.end(JSON.stringify({ error: 'Unable to stat media file on DSH host' }));
      return;
    }
    if (totalSize !== undefined && totalSize > MAX_MEDIA_BYTES) {
      res.writeHead(413, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        ...cors,
      });
      res.end(
        JSON.stringify({
          error: `Media file exceeds ${Math.round(MAX_MEDIA_BYTES / (1024 * 1024))}MB streaming limit`,
        })
      );
      return;
    }
    const mimeType = getMimeTypeForPath(absPath);
    const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : undefined;
    const range =
      totalSize !== undefined
        ? parseHttpRangeHeader(rangeHeader, totalSize)
        : { status: 200 as const, start: 0, end: 0 };
    const commonHeaders: Record<string, string> = {
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=3600',
      ...cors,
    };
    if (opts?.downloadFilename) {
      const safeAscii = opts.downloadFilename.replace(/["\\\r\n]/g, '_');
      commonHeaders['Content-Disposition'] = `attachment; filename="${safeAscii}"; filename*=UTF-8''${encodeURIComponent(
        opts.downloadFilename
      )}`;
    }
    if (totalSize !== undefined && range.status === 416) {
      res.writeHead(416, {
        ...commonHeaders,
        'Content-Range': `bytes */${totalSize}`,
        'Content-Length': '0',
      });
      res.end();
      return;
    }
    const start = range.start;
    const length =
      totalSize === undefined
        ? MAX_MEDIA_BYTES
        : totalSize === 0
          ? 0
          : range.end - range.start + 1;
    if (length === 0) {
      res.writeHead(200, {
        ...commonHeaders,
        'Content-Type': mimeType,
        'Content-Length': '0',
      });
      res.end();
      return;
    }
    const bytesRes = await dshReadMediaBytes(
      dshCtx.rpc,
      dshCtx.rawSessionId,
      absPath,
      start,
      Math.max(1, Math.min(length, MAX_MEDIA_BYTES))
    );
    if (!bytesRes) {
      res.writeHead(404, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        ...cors,
      });
      res.end(JSON.stringify({ error: 'Media file not found' }));
      return;
    }
    const buf = bytesRes.buffer;
    const effectiveTotal = totalSize ?? bytesRes.offset + buf.length;
    const status = totalSize !== undefined ? range.status : 200;
    const headers: Record<string, string> = {
      ...commonHeaders,
      'Content-Type': mimeType,
      'Content-Length': String(buf.length),
    };
    if (status === 206 && totalSize !== undefined) {
      headers['Content-Range'] = `bytes ${start}-${start + buf.length - 1}/${effectiveTotal}`;
    }
    res.writeHead(status, headers);
    if (req.method === 'HEAD' || buf.length === 0) {
      res.end();
      return;
    }
    res.end(buf);
  }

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
    if (!this.executor.hasShellAccess(host)) {
      return {
        ok: false,
        status: 501,
        error: '当前 DSH 远端主机未配置 SSH，且未提供可用会话，无法读取媒体文件',
      };
    }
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
      sessionId?: string;
      dshGateway?: DshGatewayManager;
    }
  ): Promise<void> {
    const cors = opts?.corsHeaders ?? {};
    const dshCtx = await this.resolveDshMediaContext(host, opts?.sessionId, opts?.dshGateway);
    if (dshCtx) {
      await this.streamMediaViaDsh(dshCtx, host, rawPath, activeWorkspaces, req, res, opts);
      return;
    }
    const inspected =
      this.executor.isLocalHost(host)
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
    localHomeDir = os.homedir(),
    opts?: { sessionId?: string; dshGateway?: DshGatewayManager }
  ): Promise<{ buffer: Buffer; mimeType: string; status: number; error?: string }> {
    const dshCtx = await this.resolveDshMediaContext(host, opts?.sessionId, opts?.dshGateway);
    if (dshCtx) {
      const remoteHome = await this.executor
        .resolveRemoteHome(host)
        .catch(() => host.remoteHome || os.homedir());
      const allWorkspaces = [...host.defaultWorkspaces, ...activeWorkspaces];
      const check = validateMediaPath(rawPath, { homeDir: remoteHome, allowedWorkspaces: allWorkspaces });
      if (!check.allowed) {
        return { buffer: Buffer.alloc(0), mimeType: 'text/plain', status: 403, error: check.reason };
      }
      let absPath = check.normalizedPath;
      let totalSize: number | undefined;
      try {
        const statRes = await dshCtx.rpc.call<{
          absolutePath?: string;
          bytes?: number;
        }>('workspaceFiles/stat', {
          workspaceFileScopeId: dshCtx.rawSessionId,
          path: absPath,
        });
        if (!statRes.ok || !statRes.value) {
          return { buffer: Buffer.alloc(0), mimeType: 'text/plain', status: 404, error: 'Media file not found' };
        }
        if (typeof statRes.value.absolutePath === 'string') absPath = statRes.value.absolutePath;
        if (typeof statRes.value.bytes === 'number') totalSize = statRes.value.bytes;
      } catch (err) {
        return {
          buffer: Buffer.alloc(0),
          mimeType: 'text/plain',
          status: 502,
          error: err instanceof Error ? err.message : String(err),
        };
      }
      if (totalSize !== undefined && totalSize > MAX_BUFFER_READ_BYTES) {
        return {
          buffer: Buffer.alloc(0),
          mimeType: 'text/plain',
          status: 413,
          error: 'Use HTTP Range streaming for media > 64MB',
        };
      }
      const bytesRes = await dshReadMediaBytes(
        dshCtx.rpc,
        dshCtx.rawSessionId,
        absPath,
        0,
        Math.max(1, Math.min(totalSize ?? MAX_BUFFER_READ_BYTES, MAX_BUFFER_READ_BYTES))
      );
      if (!bytesRes) {
        return { buffer: Buffer.alloc(0), mimeType: 'text/plain', status: 404, error: 'Media file not found' };
      }
      return {
        buffer: bytesRes.buffer,
        mimeType: getMimeTypeForPath(absPath),
        status: 200,
      };
    }
    if (this.executor.isLocalHost(host)) {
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

  private getMemeHomeDir(): string {
    return this.opts.homeDir ?? os.homedir();
  }

  /**
   * Build the DSH meme-pack catalog (`~/.dsh/meme-packs` + optional
   * `~/.dsh/dsh-meme-catalog-cache.json` metadata) for mobile `[表情: ...]` rendering.
   */
  getMemeCatalog(opts?: {
    q?: string;
    tag?: string;
    packId?: string;
    includeSize?: boolean;
  }): {
    ok: true;
    total: number;
    tags: string[];
    packs: Array<{ id: string; name: string; count: number; description?: string }>;
    memes: Array<{
      id: string;
      packId: string;
      path: string;
      url: string;
      tag: string;
      file_name: string;
      caption: string;
      keywords: string;
      mimeType: string;
      size?: number;
    }>;
    recentCaptionUrls: Record<string, string>;
  } {
    const homeDir = this.getMemeHomeDir();
    const dshDir = path.join(homeDir, '.dsh');
    const packsRoot = path.join(dshDir, 'meme-packs');
    const packMetaFromCache = new Map<string, Record<string, unknown>>();
    try {
      const cachePath = path.join(dshDir, 'dsh-meme-catalog-cache.json');
      if (fs.existsSync(cachePath)) {
        const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as {
          entries?: Array<Record<string, unknown>>;
        };
        for (const entry of parsed.entries ?? []) {
          if (!entry || typeof entry !== 'object') continue;
          const id = typeof entry.id === 'string' ? entry.id : '';
          if (id) packMetaFromCache.set(id, entry);
          const name = typeof entry.name === 'string' ? entry.name : '';
          if (name && !packMetaFromCache.has(name)) packMetaFromCache.set(name, entry);
        }
      }
    } catch {
      // cache is optional
    }

    type DbRow = {
      path?: string;
      tag?: string;
      file_name?: string;
      caption?: string;
      keywords?: string;
    };
    type SqliteDb = { prepare(sql: string): { all(): unknown[] }; close(): void };
    type SqliteCtor = new (
      location: string,
      options?: { readOnly?: boolean }
    ) => SqliteDb;
    let DatabaseSync: SqliteCtor | null = null;
    try {
      const mod = createRequire(import.meta.url)('node:sqlite') as {
        DatabaseSync?: SqliteCtor;
      };
      DatabaseSync = mod.DatabaseSync ?? null;
    } catch {
      DatabaseSync = null;
    }

    const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.svg', '.bmp', '.ico']);
    const encodeAssetPath = (value: string) =>
      value
        .split('/')
        .filter(Boolean)
        .map((seg) => encodeURIComponent(seg))
        .join('/');

    const packs: Array<{ id: string; name: string; count: number; description?: string }> = [];
    const allMemes: Array<{
      id: string;
      packId: string;
      path: string;
      url: string;
      tag: string;
      file_name: string;
      caption: string;
      keywords: string;
      mimeType: string;
      size?: number;
    }> = [];
    const recentCaptionUrls: Record<string, string> = {};

    if (fs.existsSync(packsRoot)) {
      let packDirs: fs.Dirent[] = [];
      try {
        packDirs = fs.readdirSync(packsRoot, { withFileTypes: true });
      } catch {
        packDirs = [];
      }
      for (const ent of packDirs) {
        if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
        const packDir = path.join(packsRoot, ent.name);
        let manifest: Record<string, unknown> = {};
        try {
          const mp = path.join(packDir, 'manifest.json');
          if (fs.existsSync(mp)) {
            const parsed = JSON.parse(fs.readFileSync(mp, 'utf8')) as Record<string, unknown>;
            if (parsed && typeof parsed === 'object') manifest = parsed;
          }
        } catch {
          manifest = {};
        }
        const packId =
          typeof manifest.id === 'string' && manifest.id.trim() ? manifest.id.trim() : ent.name;
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(packId) || packId === '.' || packId === '..') continue;
        const cacheMeta =
          packMetaFromCache.get(packId) ?? packMetaFromCache.get(ent.name) ?? {};
        const packName =
          (typeof manifest.name === 'string' && manifest.name) ||
          (typeof cacheMeta.name === 'string' && cacheMeta.name) ||
          packId;
        const description =
          (typeof manifest.description === 'string' && manifest.description) ||
          (typeof cacheMeta.description === 'string' && cacheMeta.description) ||
          undefined;

        type MemeRow = {
          relPath: string;
          tag: string;
          file_name: string;
          caption: string;
          keywords: string;
          size?: number;
        };
        const rows: MemeRow[] = [];
        let dbRowsLoaded = false;
        if (DatabaseSync) {
          let db: SqliteDb | null = null;
          try {
            const opened: SqliteDb = new DatabaseSync(path.join(packDir, 'index.db'), {
              readOnly: true,
            });
            db = opened;
            const rawRows = opened
              .prepare('SELECT path, tag, file_name, caption, keywords FROM memes')
              .all() as DbRow[];
            for (const r of rawRows) {
              const rel = typeof r.path === 'string' ? r.path.replace(/^\/+/, '') : '';
              if (!rel) continue;
              const fileName = typeof r.file_name === 'string' && r.file_name ? r.file_name : path.posix.basename(rel);
              const ext = path.posix.extname(fileName).toLowerCase();
              if (!IMAGE_EXTS.has(ext)) continue;
              const relSegs = rel.split('/');
              const tag =
                typeof r.tag === 'string' && r.tag
                  ? r.tag
                  : relSegs.length >= 3
                    ? relSegs[1] ?? ''
                    : '';
              rows.push({
                relPath: rel,
                tag,
                file_name: fileName,
                caption: typeof r.caption === 'string' ? r.caption : '',
                keywords: typeof r.keywords === 'string' ? r.keywords : '',
              });
            }
            if (rows.length > 0) dbRowsLoaded = true;
          } catch {
            dbRowsLoaded = false;
          } finally {
            try {
              db?.close();
            } catch {
              // ignore
            }
          }
        }
        if (!dbRowsLoaded) {
          const memesRoot = path.join(packDir, 'memes');
          if (fs.existsSync(memesRoot)) {
            const walk = (dir: string, relPrefix: string, depth: number) => {
              if (depth > 6) return;
              let ents: fs.Dirent[] = [];
              try {
                ents = fs.readdirSync(dir, { withFileTypes: true });
              } catch {
                return;
              }
              for (const e of ents) {
                if (e.name.startsWith('.')) continue;
                const childRel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
                if (e.isDirectory()) {
                  walk(path.join(dir, e.name), childRel, depth + 1);
                } else if (e.isFile()) {
                  const ext = path.posix.extname(e.name).toLowerCase();
                  if (!IMAGE_EXTS.has(ext)) continue;
                  const segs = childRel.split('/');
                  const tag = segs.length >= 2 ? segs[1] ?? '' : '';
                  rows.push({
                    relPath: `memes/${childRel}`,
                    tag,
                    file_name: e.name,
                    caption: '',
                    keywords: '',
                  });
                }
              }
            };
            walk(memesRoot, '', 0);
          }
        }

        for (const row of rows) {
          const abs = path.join(packDir, row.relPath);
          if (opts?.includeSize) {
            try {
              row.size = fs.statSync(abs).size;
            } catch {
              // ignore missing file size
            }
          }
          const url = `/dsh-memes/${encodeURIComponent(packId)}/${encodeAssetPath(row.relPath)}`;
          const entry = {
            id: `${packId}:${row.relPath}`,
            packId,
            path: `${packId}/${row.relPath}`,
            url,
            tag: row.tag,
            file_name: row.file_name,
            caption: row.caption,
            keywords: row.keywords,
            mimeType: getMimeTypeForPath(row.file_name),
            ...(typeof row.size === 'number' ? { size: row.size } : {}),
          };
          allMemes.push(entry);
          if (row.caption) {
            recentCaptionUrls[row.caption] = url;
          }
        }
        packs.push({
          id: packId,
          name: packName,
          count: rows.length,
          ...(description ? { description } : {}),
        });
      }
    }

    const qTokens = (opts?.q ?? '')
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    const tagFilter = opts?.tag?.trim().toLowerCase();
    const packFilter = opts?.packId?.trim();
    const filtered = allMemes.filter((m) => {
      if (packFilter && packFilter !== 'all' && m.packId !== packFilter) return false;
      if (tagFilter && m.tag.toLowerCase() !== tagFilter) return false;
      if (qTokens.length > 0) {
        const hay = `${m.tag} ${m.caption} ${m.keywords} ${m.file_name}`.toLowerCase();
        if (!qTokens.some((t) => hay.includes(t))) return false;
      }
      return true;
    });
    const tagCounts = new Map<string, number>();
    for (const m of filtered) {
      if (!m.tag) continue;
      tagCounts.set(m.tag, (tagCounts.get(m.tag) ?? 0) + 1);
    }
    const tags = [...tagCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([tag]) => tag);

    return {
      ok: true,
      total: filtered.length,
      tags,
      packs,
      memes: filtered,
      recentCaptionUrls,
    };
  }

  /**
   * Serve one meme-pack image from `~/.dsh/meme-packs/<packId>/<relPath>` with
   * strict path containment, ETag/304 support and safe content types.
   */
  async serveMemeAsset(
    relPath: string,
    res: http.ServerResponse,
    req?: Pick<http.IncomingMessage, 'method' | 'headers'>,
    opts?: { corsHeaders?: Record<string, string> }
  ): Promise<void> {
    const cors = opts?.corsHeaders ?? {};
    const sendError = (status: number, message: string) => {
      if (res.writableEnded || res.headersSent) return;
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        ...cors,
      });
      res.end(JSON.stringify({ error: message }));
    };
    let decoded = relPath;
    try {
      decoded = decodeURIComponent(relPath);
    } catch {
      sendError(400, 'Malformed meme path');
      return;
    }
    decoded = decoded.replace(/^\/+/, '').replace(/[?#].*$/, '');
    if (!decoded || decoded.includes('\0') || decoded.includes('\\')) {
      sendError(400, 'Invalid meme path');
      return;
    }
    const segments = decoded.split('/').filter(Boolean);
    if (segments.length < 2 || segments.some((s) => s === '.' || s === '..')) {
      sendError(403, 'Path traversal is forbidden');
      return;
    }
    const packId = segments[0]!;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(packId)) {
      sendError(403, 'Invalid meme pack id');
      return;
    }
    const rest = segments.slice(1);
    if (rest[0] !== 'memes' && rest[0] !== 'images') {
      sendError(404, 'Meme not found');
      return;
    }
    const packsRoot = path.resolve(this.getMemeHomeDir(), '.dsh', 'meme-packs');
    const packDir = path.resolve(packsRoot, packId);
    const target = path.resolve(packDir, ...rest);
    if (!packDir.startsWith(`${packsRoot}${path.sep}`) && packDir !== packsRoot) {
      sendError(403, 'Meme pack outside catalog root');
      return;
    }
    if (target !== packDir && !target.startsWith(`${packDir}${path.sep}`)) {
      sendError(403, 'Path traversal is forbidden');
      return;
    }
    const ext = path.posix.extname(target).toLowerCase();
    const allowedMemeExts = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.svg', '.bmp', '.ico']);
    if (!allowedMemeExts.has(ext)) {
      sendError(404, 'Meme not found');
      return;
    }
    let realPackDir: string;
    let realTarget: string;
    try {
      realPackDir = fs.realpathSync(packDir);
      realTarget = fs.realpathSync(target);
    } catch {
      sendError(404, 'Meme not found');
      return;
    }
    if (!realTarget.startsWith(`${realPackDir}${path.sep}`)) {
      sendError(403, 'Symlink target is forbidden');
      return;
    }
    let st: fs.Stats;
    try {
      st = fs.statSync(realTarget);
    } catch {
      sendError(404, 'Meme not found');
      return;
    }
    if (!st.isFile()) {
      sendError(404, 'Meme not found');
      return;
    }
    if (st.size > MAX_MEDIA_BYTES) {
      sendError(413, 'Meme file too large');
      return;
    }
    const etag = `W/"${st.size}-${Math.trunc(st.mtimeMs)}"`;
    const lastModified = new Date(st.mtimeMs).toUTCString();
    const ifNoneMatch = req?.headers?.['if-none-match'];
    if (typeof ifNoneMatch === 'string' && ifNoneMatch.trim()) {
      const norm = (v: string) => v.trim().replace(/^W\//i, '');
      const matched =
        ifNoneMatch.trim() === '*' ||
        ifNoneMatch
          .split(',')
          .some((part) => norm(part) === norm(etag));
      if (matched) {
        res.writeHead(304, {
          ETag: etag,
          'Last-Modified': lastModified,
          'Cache-Control': 'public, max-age=3600',
          ...cors,
        });
        res.end();
        return;
      }
    }
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(realTarget);
    } catch {
      sendError(404, 'Meme not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': getMimeTypeForPath(realTarget),
      'Content-Length': String(bytes.length),
      ETag: etag,
      'Last-Modified': lastModified,
      'Cache-Control': 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
      ...cors,
    });
    if (req?.method === 'HEAD') {
      res.end();
      return;
    }
    res.end(bytes);
  }
}

/**
 * Injected SEP-1865 / A2UI bridge script for `/api/a2ui-host/{core,app}.html`.
 * Bridges parent <-> opaque-sandboxed iframe messages (`a2ui-render`, `a2ui-theme`,
 * `a2ui-ready`, `a2ui-resize`, `a2ui-action`, `a2ui-model-context`, `a2ui-tool-call` /
 * `a2ui-tool-result`) with the official MCP Apps JSON-RPC protocol spoken inside
 * `dsh-genui-a2ui/dist/{core,app}.html`.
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
      var meta = (params && params._meta && (params._meta['dsh-genui-a2ui/message'] || params._meta['message'])) || {};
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

    if (method === 'dsh-genui-a2ui/toggle-aux-pane') {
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
  const rendererScript = `
(function () {
  var currentTheme = 'dark';
  var payload = null;
  var surfaces = new Map();
  var uiState = { tabs: {}, accordion: {}, approvalAck: {} };
  var rootEl = document.getElementById('endlink-a2ui-root');

  function send(msg) {
    try { if (window.parent && window.parent !== window) window.parent.postMessage(msg, '*'); } catch (e) {}
  }
  function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
  function clone(v) { try { return JSON.parse(JSON.stringify(v)); } catch (e) { return v; } }
  function str(v, fallback) {
    if (v === undefined || v === null) return fallback === undefined ? '' : fallback;
    if (typeof v === 'string') return v;
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    try { return JSON.stringify(v); } catch (e) { return String(v); }
  }
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }
  function applyTheme(theme) {
    currentTheme = theme === 'light' ? 'light' : 'dark';
    var root = document.documentElement;
    root.dataset.theme = currentTheme;
    root.classList.toggle('dark', currentTheme !== 'light');
    root.classList.toggle('light', currentTheme === 'light');
    root.style.colorScheme = currentTheme;
  }
  function reportHeight() {
    var h = Math.max(
      document.documentElement ? document.documentElement.scrollHeight : 0,
      document.body ? document.body.scrollHeight : 0
    );
    if (h > 0) send({ type: 'a2ui-resize', height: h });
  }
  function unescapePtr(seg) {
    return String(seg).replace(/~1/g, '/').replace(/~0/g, '~');
  }
  function escapePtr(seg) {
    return String(seg).replace(/~/g, '~0').replace(/\\//g, '~1');
  }
  function normalizePath(p) {
    if (typeof p !== 'string' || p === '' || p === '/') return '/';
    return p.charAt(0) === '/' ? p : '/' + p;
  }
  function getByPointer(model, p) {
    var path = normalizePath(p);
    if (path === '/') return model;
    var segs = path.slice(1).split('/').map(unescapePtr);
    var cur = model;
    for (var i = 0; i < segs.length; i++) {
      if (cur === null || cur === undefined) return undefined;
      if (Array.isArray(cur)) {
        var idx = Number(segs[i]);
        if (!isFinite(idx)) return undefined;
        cur = cur[idx];
      } else if (typeof cur === 'object') {
        cur = cur[segs[i]];
      } else {
        return undefined;
      }
    }
    return cur;
  }
  function setByPointer(model, p, value) {
    var path = normalizePath(p);
    if (path === '/') return value;
    var segs = path.slice(1).split('/').map(unescapePtr);
    var cur = model;
    for (var i = 0; i < segs.length - 1; i++) {
      var seg = segs[i];
      if (cur === null || typeof cur !== 'object') return model;
      if (Array.isArray(cur)) {
        var idx = Number(seg);
        if (cur[idx] === undefined || cur[idx] === null) cur[idx] = /^\\d+$/.test(segs[i + 1]) ? [] : {};
        cur = cur[idx];
      } else {
        if (cur[seg] === undefined || cur[seg] === null || typeof cur[seg] !== 'object') {
          cur[seg] = /^\\d+$/.test(segs[i + 1]) ? [] : {};
        }
        cur = cur[seg];
      }
    }
    var last = segs[segs.length - 1];
    if (cur && typeof cur === 'object') {
      if (Array.isArray(cur)) {
        var lastIdx = Number(last);
        if (isFinite(lastIdx)) cur[lastIdx] = value;
      } else {
        cur[last] = value;
      }
    }
    return model;
  }
  function bindingPath(v) {
    if (!isObj(v)) return null;
    var keys = Object.keys(v);
    if (keys.length !== 1) return null;
    var k = keys[0];
    if ((k === 'path' || k === '$path' || k === 'bind' || k === '$ref') && typeof v[k] === 'string') {
      return v[k];
    }
    return null;
  }
  function resolveValue(val, model, ctx) {
    var bp = bindingPath(val);
    if (bp !== null) {
      var got = getByPointer(model, bp);
      if (got === undefined && ctx && ctx.scopeItem !== undefined) {
        var rel = normalizePath(bp).replace(/^\\/+/, '');
        if (rel && isObj(ctx.scopeItem) && Object.prototype.hasOwnProperty.call(ctx.scopeItem, rel.split('/')[0])) {
          got = getByPointer(ctx.scopeItem, '/' + rel);
        }
      }
      return got;
    }
    if (Array.isArray(val)) return val.map(function (x) { return resolveValue(x, model, ctx); });
    if (isObj(val)) {
      var out = {};
      Object.keys(val).forEach(function (k) { out[k] = resolveValue(val[k], model, ctx); });
      return out;
    }
    return val;
  }
  function normalizeComponent(raw) {
    if (!isObj(raw)) return null;
    var id = raw.id !== undefined && raw.id !== null ? String(raw.id) : '';
    if (!id) return null;
    var type = '';
    var props = {};
    if (typeof raw.component === 'string') {
      type = raw.component;
    } else if (isObj(raw.component)) {
      var typeKey = Object.keys(raw.component)[0];
      if (typeKey) {
        type = typeKey;
        if (isObj(raw.component[typeKey])) {
          Object.keys(raw.component[typeKey]).forEach(function (k) { props[k] = raw.component[typeKey][k]; });
        }
      }
    }
    if (!type && typeof raw.type === 'string') type = raw.type;
    if (!type) return null;
    Object.keys(raw).forEach(function (k) {
      if (k === 'id' || k === 'component' || k === 'type') return;
      if (!(k in props)) props[k] = raw[k];
    });
    return { id: id, type: type, props: props };
  }
  function ensureSurface(surfaceId, title) {
    var id = String(surfaceId || 'surface');
    if (!surfaces.has(id)) {
      surfaces.set(id, { id: id, components: new Map(), rootId: null, dataModel: {}, title: title || '' });
    }
    var s = surfaces.get(id);
    if (title && !s.title) s.title = title;
    return s;
  }
  function applyComponents(surface, list) {
    if (!Array.isArray(list)) return;
    list.forEach(function (raw) {
      var comp = normalizeComponent(raw);
      if (comp) surface.components.set(comp.id, comp);
    });
  }
  function applyDataModelUpdate(surface, u) {
    if (!isObj(u)) return;
    var basePath = u.path === undefined || u.path === null || u.path === '' ? '/' : String(u.path);
    if (Array.isArray(u.contents)) {
      u.contents.forEach(function (it) {
        if (!isObj(it)) return;
        var key = it.key !== undefined ? String(it.key) : '';
        var val;
        if ('valueString' in it) val = it.valueString;
        else if ('valueNumber' in it) val = it.valueNumber;
        else if ('valueBoolean' in it) val = it.valueBoolean;
        else if ('valueMap' in it) val = convertLegacyMap(it.valueMap);
        else if ('valueList' in it) val = (it.valueList || []).map(function (x) {
          if (isObj(x) && 'valueString' in x) return x.valueString;
          if (isObj(x) && 'valueNumber' in x) return x.valueNumber;
          if (isObj(x) && 'valueBoolean' in x) return x.valueBoolean;
          if (isObj(x) && 'valueMap' in x) return convertLegacyMap(x.valueMap);
          return x;
        });
        else if ('value' in it) val = it.value;
        if (basePath === '/') {
          if (!isObj(surface.dataModel)) surface.dataModel = {};
          surface.dataModel[key] = val;
        } else {
          setByPointer(surface.dataModel, normalizePath(basePath) + '/' + escapePtr(key), val);
        }
      });
    } else if ('value' in u) {
      var p = basePath;
      if (p === '/') surface.dataModel = isObj(u.value) ? u.value : {};
      else setByPointer(surface.dataModel, p, u.value);
    }
  }
  function convertLegacyMap(arr) {
    var obj = {};
    if (!Array.isArray(arr)) return obj;
    arr.forEach(function (it) {
      if (!isObj(it) || it.key === undefined) return;
      if ('valueString' in it) obj[it.key] = it.valueString;
      else if ('valueNumber' in it) obj[it.key] = it.valueNumber;
      else if ('valueBoolean' in it) obj[it.key] = it.valueBoolean;
      else if ('valueMap' in it) obj[it.key] = convertLegacyMap(it.valueMap);
      else if ('valueList' in it) obj[it.key] = [];
    });
    return obj;
  }
  function applyMessage(msg) {
    if (!isObj(msg)) return;
    if (isObj(msg.createSurface)) {
      var c = msg.createSurface;
      var s = ensureSurface(c.surfaceId, c.title);
      if (c.components !== undefined) applyComponents(s, c.components);
      if (c.dataModel !== undefined) s.dataModel = isObj(c.dataModel) ? c.dataModel : {};
      if (typeof c.root === 'string') s.rootId = c.root;
    }
    if (isObj(msg.updateComponents)) {
      var u = msg.updateComponents;
      var s2 = ensureSurface(u.surfaceId, u.title);
      applyComponents(s2, u.components);
    }
    if (isObj(msg.updateDataModel)) {
      var d = msg.updateDataModel;
      var s3 = ensureSurface(d.surfaceId);
      var dp = d.path === undefined || d.path === null || d.path === '' ? '/' : String(d.path);
      if (dp === '/') s3.dataModel = isObj(d.value) ? d.value : {};
      else setByPointer(s3.dataModel, dp, d.value);
    }
    if (isObj(msg.deleteSurface)) {
      surfaces.delete(String(msg.deleteSurface.surfaceId || ''));
    }
    // Legacy A2UI 1.0 / 0.9 protocol messages
    if (isObj(msg.surfaceUpdate)) {
      var su = msg.surfaceUpdate;
      var s4 = ensureSurface(su.surfaceId);
      applyComponents(s4, su.components);
    }
    if (isObj(msg.beginRendering)) {
      var br = msg.beginRendering;
      var s5 = ensureSurface(br.surfaceId);
      if (typeof br.root === 'string') s5.rootId = br.root;
    }
    if (isObj(msg.dataModelUpdate)) {
      applyDataModelUpdate(ensureSurface(msg.dataModelUpdate.surfaceId), msg.dataModelUpdate);
    }
  }
  function extractMessages(p) {
    if (Array.isArray(p)) return p;
    if (!isObj(p)) return [];
    if (Array.isArray(p.messages)) return p.messages;
    if (isObj(p.meta) && Array.isArray(p.meta.messages)) return p.meta.messages;
    if (p.createSurface || p.updateComponents || p.updateDataModel || p.surfaceUpdate || p.beginRendering || p.dataModelUpdate) {
      return [p];
    }
    return [];
  }
  function rebuildSurfaces() {
    surfaces = new Map();
    var messages = extractMessages(payload);
    messages.forEach(applyMessage);
    surfaces.forEach(function (s) {
      if (s.rootId && s.components.has(s.rootId)) return;
      if (s.components.has('root')) { s.rootId = 'root'; return; }
      var referenced = new Set();
      s.components.forEach(function (comp) {
        var p = comp.props;
        var collect = function (ref) {
          if (typeof ref === 'string') { if (s.components.has(ref)) referenced.add(ref); }
          else if (Array.isArray(ref)) ref.forEach(collect);
          else if (isObj(ref)) {
            if (typeof ref.componentId === 'string') referenced.add(ref.componentId);
            if (typeof ref.child === 'string') collect(ref.child);
            if (typeof ref.id === 'string') referenced.add(ref.id);
            if (Array.isArray(ref.children)) collect(ref.children);
          }
        };
        collect(p.child);
        collect(p.children);
        if (isObj(p.content)) collect(p.content);
      });
      var rootId = null;
      s.components.forEach(function (comp, id) { if (!referenced.has(id) && rootId === null) rootId = id; });
      if (rootId === null) rootId = s.components.keys().next().value || null;
      s.rootId = rootId;
    });
  }
  function emitAction(comp, ctx, action, skipped, overrideName, overrideContext) {
    var surface = ctx.surface;
    var model = surface.dataModel;
    var eventObj = isObj(action) ? (isObj(action.event) ? action.event : action) : null;
    var name = overrideName || 'submit';
    var context = overrideContext || {};
    var userMessage = '';
    if (eventObj) {
      if (typeof eventObj.name === 'string' && eventObj.name) name = eventObj.name;
      if (isObj(eventObj.context)) {
        var resolved = resolveValue(eventObj.context, model, ctx);
        if (isObj(resolved)) context = resolved;
      }
      if (typeof eventObj.userMessage === 'string') userMessage = eventObj.userMessage;
    } else if (typeof action === 'string') {
      name = action;
    }
    var dataModels = {};
    surfaces.forEach(function (s, id) { dataModels[id] = clone(s.dataModel); });
    var text = userMessage || ('[a2ui-action] ' + name);
    try {
      if (name === 'copyText' && isObj(context) && typeof context.text === 'string' && navigator.clipboard) {
        navigator.clipboard.writeText(context.text).catch(function () {});
      }
      if (name === 'openUrl' && isObj(context) && typeof context.url === 'string' && /^https?:\\/\\//i.test(context.url)) {
        window.open(context.url, '_blank', 'noopener');
      }
    } catch (e) {}
    send({
      type: 'a2ui-action',
      action: name,
      surfaceId: surface.id,
      sourceComponentId: comp ? comp.id : '',
      payload: context,
      dataModels: dataModels,
      skipped: !!skipped,
      text: text
    });
  }
  function renderAnyChild(ref, ctx) {
    if (ref === undefined || ref === null) return null;
    if (typeof ref === 'string') {
      if (ctx.surface.components.has(ref)) return renderComponent(ref, ctx);
      return el('span', 'a2ui-inline-text', ref);
    }
    if (typeof ref === 'number' || typeof ref === 'boolean') {
      return el('span', 'a2ui-inline-text', String(ref));
    }
    if (Array.isArray(ref)) {
      var frag = document.createDocumentFragment();
      ref.forEach(function (item) { var n = renderAnyChild(item, ctx); if (n) frag.appendChild(n); });
      return frag;
    }
    if (isObj(ref)) {
      if (typeof ref.componentId === 'string') {
        if (typeof ref.path === 'string') {
          var arr = getByPointer(ctx.surface.dataModel, ref.path);
          var frag2 = document.createDocumentFragment();
          if (Array.isArray(arr)) {
            arr.forEach(function (item) {
              var scoped = { surface: ctx.surface, scopeItem: item };
              var n = renderComponent(ref.componentId, scoped);
              if (n) frag2.appendChild(n);
            });
          } else {
            var one = renderComponent(ref.componentId, ctx);
            if (one) frag2.appendChild(one);
          }
          return frag2;
        }
        return renderComponent(ref.componentId, ctx);
      }
      if (typeof ref.id === 'string' && ctx.surface.components.has(ref.id)) {
        return renderComponent(ref.id, ctx);
      }
      if (typeof ref.id === 'string' && ref.component) {
        var inline = normalizeComponent(ref);
        if (inline) {
          ctx.surface.components.set(inline.id, inline);
          return renderComponent(inline.id, ctx);
        }
      }
      if (Array.isArray(ref.children)) return renderAnyChild(ref.children, ctx);
      if (typeof ref.child === 'string') return renderAnyChild(ref.child, ctx);
      if (typeof ref.path === 'string') {
        var val = getByPointer(ctx.surface.dataModel, ref.path);
        if (val !== undefined) return el('span', 'a2ui-inline-text', str(val));
      }
      if (Array.isArray(ref.componentId)) return null;
    }
    return null;
  }
  function renderChildren(comp, ctx) {
    var p = comp.props;
    var frag = document.createDocumentFragment();
    function add(node) {
      if (!node) return;
      if (node.nodeType === 11) {
        while (node.firstChild) frag.appendChild(node.firstChild);
      } else {
        frag.appendChild(node);
      }
    }
    if (p.child !== undefined) {
      add(renderAnyChild(p.child, ctx));
      if (p.children !== undefined) add(renderAnyChild(p.children, ctx));
    } else if (p.children !== undefined) {
      add(renderAnyChild(p.children, ctx));
    } else if (p.content !== undefined && isObj(p.content)) {
      add(renderAnyChild(p.content, ctx));
    }
    return frag;
  }
  function renderComponent(id, ctx) {
    var comp = ctx.surface.components.get(id);
    if (!comp) return null;
    return renderNode(comp, ctx);
  }
  function renderNode(comp, ctx) {
    var t = comp.type;
    var p = comp.props;
    var model = ctx.surface.dataModel;
    function prop(name, fallback) {
      var v = resolveValue(p[name], model, ctx);
      return v === undefined || v === null ? fallback : v;
    }
    function pStr(name, fallback) { return str(prop(name, fallback), fallback === undefined ? '' : String(fallback)); }
    function has(name) { return p[name] !== undefined; }
    function simpleContainer(tag, cls) {
      var n = el(tag, cls);
      n.appendChild(renderChildren(comp, ctx));
      return n;
    }
    var lower = String(t).toLowerCase();
    if (lower === 'card') {
      return simpleContainer('div', 'a2ui-card');
    }
    if (lower === 'column') {
      var col = simpleContainer('div', 'a2ui-col');
      var justify = prop('justify');
      if (typeof justify === 'string') col.style.justifyContent = justify === 'spaceBetween' ? 'space-between' : justify === 'start' ? 'flex-start' : justify === 'end' ? 'flex-end' : 'center';
      var align = prop('align');
      if (typeof align === 'string') col.style.alignItems = align === 'start' ? 'flex-start' : align === 'end' ? 'flex-end' : align;
      return col;
    }
    if (lower === 'row') {
      var row = simpleContainer('div', 'a2ui-row');
      var rjust = prop('justify');
      if (typeof rjust === 'string') row.style.justifyContent = rjust === 'spaceBetween' ? 'space-between' : rjust === 'start' ? 'flex-start' : rjust === 'end' ? 'flex-end' : 'center';
      var ralign = prop('align');
      if (typeof ralign === 'string') row.style.alignItems = ralign === 'start' ? 'flex-start' : ralign === 'end' ? 'flex-end' : ralign;
      return row;
    }
    if (lower === 'grid') {
      var grid = el('div', 'a2ui-grid');
      var cols = prop('columns');
      var colCount = typeof cols === 'number' && cols > 0 ? Math.min(6, Math.floor(cols)) : 2;
      grid.style.gridTemplateColumns = 'repeat(' + colCount + ', minmax(0, 1fr))';
      grid.appendChild(renderChildren(comp, ctx));
      return grid;
    }
    if (lower === 'tabs') {
      var tabs = prop('tabs');
      if (!Array.isArray(tabs)) tabs = prop('items');
      var tabWrap = el('div', 'a2ui-tabs');
      if (!Array.isArray(tabs) || tabs.length === 0) {
        tabWrap.appendChild(renderChildren(comp, ctx));
        return tabWrap;
      }
      var active = uiState.tabs[comp.id] || 0;
      if (active >= tabs.length) active = 0;
      var tabBar = el('div', 'a2ui-tabbar');
      tabs.forEach(function (tab, i) {
        var item = isObj(tab) ? tab : { title: str(tab), child: tab };
        var btn = el('button', 'a2ui-tab' + (i === active ? ' active' : ''), pStr('title') && false || str(item.title !== undefined ? item.title : item.label !== undefined ? item.label : 'Tab ' + (i + 1)));
        btn.type = 'button';
        btn.onclick = function () { uiState.tabs[comp.id] = i; render(); };
        tabBar.appendChild(btn);
      });
      tabWrap.appendChild(tabBar);
      var activeTab = tabs[active];
      var content = el('div', 'a2ui-tab-body');
      if (isObj(activeTab)) {
        var childRef = activeTab.child !== undefined ? activeTab.child : (activeTab.content !== undefined ? activeTab.content : activeTab.id);
        var node = childRef !== undefined ? renderAnyChild(childRef, ctx) : null;
        if (node) content.appendChild(node);
      } else {
        var node2 = renderAnyChild(activeTab, ctx);
        if (node2) content.appendChild(node2);
      }
      tabWrap.appendChild(content);
      return tabWrap;
    }
    if (lower === 'accordion') {
      var accItems = prop('items');
      if (!Array.isArray(accItems)) accItems = prop('sections');
      var acc = el('div', 'a2ui-accordion');
      if (Array.isArray(accItems)) {
        accItems.forEach(function (item, i) {
          var it = isObj(item) ? item : { title: str(item) };
          var key = comp.id + ':' + i;
          var open = uiState.accordion[key] !== undefined ? uiState.accordion[key] : Boolean(it.open);
          var sec = el('div', 'a2ui-accordion-item' + (open ? ' open' : ''));
          var head = el('button', 'a2ui-accordion-head');
          head.type = 'button';
          head.appendChild(el('span', 'a2ui-accordion-title', str(it.title !== undefined ? it.title : it.label !== undefined ? it.label : 'Section ' + (i + 1))));
          if (it.subtitle) head.appendChild(el('span', 'a2ui-accordion-sub', str(it.subtitle)));
          if (it.badge) head.appendChild(el('span', 'a2ui-badge neutral', str(it.badge)));
          head.onclick = function () { uiState.accordion[key] = !open; render(); };
          sec.appendChild(head);
          if (open) {
            var body = el('div', 'a2ui-accordion-body');
            var childNode = it.child !== undefined ? renderAnyChild(it.child, ctx) : null;
            if (childNode) body.appendChild(childNode);
            sec.appendChild(body);
          }
          acc.appendChild(sec);
        });
      } else {
        acc.appendChild(renderChildren(comp, ctx));
      }
      return acc;
    }
    if (lower === 'divider') {
      if (prop('axis') === 'vertical') return el('span', 'a2ui-vdivider');
      return el('hr', 'a2ui-divider');
    }
    if (lower === 'text') {
      var variant = pStr('variant', 'body');
      var textVal = prop('text');
      if (textVal === undefined) textVal = prop('value');
      var tagName = variant === 'h1' ? 'h1' : variant === 'h2' ? 'h2' : variant === 'h3' ? 'h3' : variant === 'h4' ? 'h4' : variant === 'h5' ? 'h5' : (variant === 'caption' ? 'span' : 'div');
      var textNode = el(tagName, 'a2ui-text a2ui-text-' + variant, str(textVal));
      return textNode;
    }
    if (lower === 'badge') {
      var label = prop('label');
      if (label === undefined) label = prop('text');
      var tone = pStr('tone', 'neutral');
      return el('span', 'a2ui-badge ' + tone, str(label));
    }
    if (lower === 'stat') {
      var stat = el('div', 'a2ui-stat');
      stat.appendChild(el('div', 'a2ui-stat-label', pStr('label')));
      var valRow = el('div', 'a2ui-stat-valuerow');
      valRow.appendChild(el('span', 'a2ui-stat-value', str(prop('value'))));
      var delta = prop('delta');
      if (delta !== undefined) {
        var trend = pStr('trend', '');
        valRow.appendChild(el('span', 'a2ui-stat-delta ' + trend, (trend === 'up' ? '▲ ' : trend === 'down' ? '▼ ' : '') + str(delta)));
      }
      stat.appendChild(valRow);
      var caption = prop('caption');
      if (caption !== undefined) stat.appendChild(el('div', 'a2ui-stat-caption', str(caption)));
      var spark = prop('spark');
      if (Array.isArray(spark) && spark.length > 0) {
        var nums = spark.map(function (x) { var n = Number(x); return isFinite(n) ? n : 0; });
        var max = Math.max.apply(null, nums.concat([1]));
        var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('class', 'a2ui-spark');
        svg.setAttribute('viewBox', '0 0 ' + (nums.length * 8) + ' 24');
        svg.setAttribute('preserveAspectRatio', 'none');
        nums.forEach(function (n, idx) {
          var rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
          var h = Math.max(2, Math.round((n / max) * 22));
          rect.setAttribute('x', String(idx * 8 + 1));
          rect.setAttribute('y', String(24 - h));
          rect.setAttribute('width', '6');
          rect.setAttribute('height', String(h));
          rect.setAttribute('rx', '1');
          rect.setAttribute('fill', 'currentColor');
          svg.appendChild(rect);
        });
        stat.appendChild(svg);
      }
      return stat;
    }
    if (lower === 'progress') {
      var prog = el('div', 'a2ui-progress');
      var plabel = prop('label');
      if (plabel !== undefined) prog.appendChild(el('div', 'a2ui-progress-label', str(plabel)));
      var val = Number(prop('value', 0)) || 0;
      var maxV = Number(prop('max', 100)) || 100;
      var pct = Math.max(0, Math.min(100, maxV > 0 ? (val / maxV) * 100 : 0));
      var bar = el('div', 'a2ui-progress-bar');
      var fill = el('div', 'a2ui-progress-fill ' + pStr('tone', 'brand'));
      fill.style.width = pct + '%';
      bar.appendChild(fill);
      prog.appendChild(bar);
      prog.appendChild(el('div', 'a2ui-progress-value', Math.round(pct) + '%'));
      return prog;
    }
    if (lower === 'keyvalue') {
      var kvItems = prop('items');
      var kv = el('div', 'a2ui-keyvalue');
      if (prop('title') !== undefined) kv.appendChild(el('div', 'a2ui-section-title', pStr('title')));
      var kvGrid = el('div', 'a2ui-kv-grid');
      var entries = [];
      if (Array.isArray(kvItems)) {
        kvItems.forEach(function (it) {
          if (isObj(it)) entries.push({ label: str(it.label !== undefined ? it.label : it.key !== undefined ? it.key : it.name), value: it.value !== undefined ? it.value : it.content });
          else entries.push({ label: '', value: it });
        });
      } else if (isObj(kvItems)) {
        Object.keys(kvItems).forEach(function (k) { entries.push({ label: k, value: kvItems[k] }); });
      }
      entries.forEach(function (e) {
        var cell = el('div', 'a2ui-kv-item');
        cell.appendChild(el('span', 'a2ui-kv-label', e.label));
        cell.appendChild(el('span', 'a2ui-kv-value', str(e.value)));
        kvGrid.appendChild(cell);
      });
      kv.appendChild(kvGrid);
      return kv;
    }
    if (lower === 'callout') {
      var tone = pStr('tone', 'info');
      var callout = el('div', 'a2ui-callout ' + tone);
      if (prop('title') !== undefined) callout.appendChild(el('div', 'a2ui-callout-title', pStr('title')));
      if (prop('message') !== undefined) callout.appendChild(el('div', 'a2ui-callout-msg', pStr('message')));
      callout.appendChild(renderChildren(comp, ctx));
      return callout;
    }
    if (lower === 'code') {
      var codeWrap = el('div', 'a2ui-code-wrap');
      if (prop('title') !== undefined || prop('filePath') !== undefined) {
        var codeHead = el('div', 'a2ui-code-head');
        codeHead.appendChild(el('span', null, pStr('title', pStr('filePath', 'Code'))));
        if (prop('language') !== undefined) codeHead.appendChild(el('span', 'a2ui-badge neutral', pStr('language')));
        codeWrap.appendChild(codeHead);
      }
      var pre = el('pre', 'a2ui-code');
      var codeVal = prop('code');
      if (codeVal === undefined) codeVal = prop('value');
      if (codeVal === undefined) codeVal = prop('text');
      pre.textContent = str(codeVal);
      codeWrap.appendChild(pre);
      return codeWrap;
    }
    if (lower === 'diffview') {
      var diffWrap = el('div', 'a2ui-diff-wrap');
      if (prop('title') !== undefined) diffWrap.appendChild(el('div', 'a2ui-section-title', pStr('title')));
      var before = prop('before');
      var after = prop('after');
      var files = prop('files');
      var renderDiffBlock = function (b, a, label) {
        var block = el('div', 'a2ui-diff-block');
        if (label) block.appendChild(el('div', 'a2ui-diff-file', label));
        if (typeof b === 'string' && b) {
          b.split(/\\r?\\n/).forEach(function (ln) {
            block.appendChild(el('div', 'a2ui-diff-line del', '- ' + ln));
          });
        }
        if (typeof a === 'string' && a) {
          a.split(/\\r?\\n/).forEach(function (ln) {
            block.appendChild(el('div', 'a2ui-diff-line add', '+ ' + ln));
          });
        }
        return block;
      };
      if (Array.isArray(files)) {
        files.forEach(function (f) {
          if (!isObj(f)) return;
          diffWrap.appendChild(renderDiffBlock(f.before, f.after, str(f.path !== undefined ? f.path : f.filePath !== undefined ? f.filePath : f.name)));
        });
      } else if (typeof before === 'string' || typeof after === 'string') {
        diffWrap.appendChild(renderDiffBlock(before, after));
      } else if (prop('diff') !== undefined) {
        var preDiff = el('pre', 'a2ui-code');
        preDiff.textContent = str(prop('diff'));
        diffWrap.appendChild(preDiff);
      } else {
        diffWrap.appendChild(el('div', 'a2ui-muted', '(No diff)'));
      }
      return diffWrap;
    }
    if (lower === 'table') {
      var tableWrap = el('div', 'a2ui-table-wrap');
      if (prop('title') !== undefined) tableWrap.appendChild(el('div', 'a2ui-section-title', pStr('title')));
      var columns = prop('columns');
      var rows = prop('rows');
      if (rows === undefined) rows = prop('data');
      if (!Array.isArray(columns)) columns = null;
      if (!Array.isArray(rows)) rows = [];
      var table = el('table', 'a2ui-table');
      if (columns && columns.length > 0) {
        var thead = el('thead');
        var trh = el('tr');
        columns.forEach(function (c) {
          var label = isObj(c) ? str(c.title !== undefined ? c.title : c.label !== undefined ? c.label : c.key) : str(c);
          var th = el('th', null, label);
          trh.appendChild(th);
        });
        thead.appendChild(trh);
        table.appendChild(thead);
      }
      var tbody = el('tbody');
      rows.slice(0, 120).forEach(function (r) {
        var tr = el('tr');
        if (columns) {
          columns.forEach(function (c) {
            var key = isObj(c) ? (c.key !== undefined ? c.key : c.field !== undefined ? c.field : c.dataIndex !== undefined ? c.dataIndex : c.title) : c;
            var cellVal = Array.isArray(r) ? r[columns.indexOf(c)] : (isObj(r) ? r[key] : '');
            if (isObj(cellVal) && cellVal.text !== undefined) cellVal = cellVal.text;
            tr.appendChild(el('td', null, str(cellVal)));
          });
        } else if (Array.isArray(r)) {
          r.forEach(function (cellVal) {
            if (isObj(cellVal) && cellVal.text !== undefined) cellVal = cellVal.text;
            tr.appendChild(el('td', null, str(cellVal)));
          });
        } else if (isObj(r)) {
          Object.keys(r).forEach(function (k) {
            var cellVal = r[k];
            if (isObj(cellVal) && cellVal.text !== undefined) cellVal = cellVal.text;
            tr.appendChild(el('td', null, str(cellVal)));
          });
        }
        tbody.appendChild(tr);
      });
      table.appendChild(tbody);
      tableWrap.appendChild(table);
      return tableWrap;
    }
    if (lower === 'chart') {
      var chartWrap = el('div', 'a2ui-chart');
      if (prop('title') !== undefined) chartWrap.appendChild(el('div', 'a2ui-section-title', pStr('title')));
      var chartKind = pStr('kind', 'bar');
      var chartData = prop('data');
      if (chartData === undefined) chartData = prop('items');
      var yField = pStr('yField', '');
      var xField = pStr('xField', '');
      var points = [];
      if (Array.isArray(chartData)) {
        chartData.forEach(function (item, idx) {
          if (isObj(item)) {
            var yVal = yField && item[yField] !== undefined ? Number(item[yField]) : (item.value !== undefined ? Number(item.value) : NaN);
            var xVal = xField && item[xField] !== undefined ? str(item[xField]) : str(item.label !== undefined ? item.label : item.name !== undefined ? item.name : idx + 1);
            if (!isFinite(yVal)) {
              Object.keys(item).some(function (k) {
                if (typeof item[k] === 'number' && isFinite(item[k])) { yVal = item[k]; return true; }
                return false;
              });
            }
            if (isFinite(yVal)) points.push({ label: xVal, value: yVal });
          } else if (typeof item === 'number' && isFinite(item)) {
            points.push({ label: String(idx + 1), value: item });
          }
        });
      }
      if (points.length === 0) {
        var emptyChart = el('pre', 'a2ui-code');
        emptyChart.textContent = str(chartData);
        chartWrap.appendChild(emptyChart);
        return chartWrap;
      }
      var maxV = Math.max.apply(null, points.map(function (x) { return Math.abs(x.value); }).concat([1]));
      var chartHeight = Number(prop('height', 160)) || 160;
      if (chartKind === 'pie' || chartKind === 'rose' || chartKind === 'radialBar' || chartKind === 'funnel' || chartKind === 'gauge') {
        var total = points.reduce(function (acc, pt) { return acc + Math.max(0, pt.value); }, 0) || 1;
        var pieWrap = el('div', 'a2ui-pie');
        points.forEach(function (pt) {
          var rowItem = el('div', 'a2ui-pie-row');
          var frac = Math.max(0, pt.value) / total;
          var pbar = el('div', 'a2ui-progress-bar');
          var pfill = el('div', 'a2ui-progress-fill brand');
          pfill.style.width = Math.round(frac * 100) + '%';
          pbar.appendChild(pfill);
          rowItem.appendChild(el('span', 'a2ui-pie-label', pt.label));
          rowItem.appendChild(pbar);
          rowItem.appendChild(el('span', 'a2ui-pie-val', String(pt.value)));
          pieWrap.appendChild(rowItem);
        });
        chartWrap.appendChild(pieWrap);
      } else if (chartKind === 'line' || chartKind === 'area' || chartKind === 'scatter') {
        var svgNode = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svgNode.setAttribute('class', 'a2ui-chart-svg');
        svgNode.setAttribute('viewBox', '0 0 300 ' + chartHeight);
        svgNode.setAttribute('preserveAspectRatio', 'none');
        var stepX = points.length > 1 ? 280 / (points.length - 1) : 280;
        var pts = points.map(function (pt, i) {
          var x = 10 + i * stepX;
          var y = chartHeight - 12 - (Math.abs(pt.value) / maxV) * (chartHeight - 28);
          return { x: x, y: y, label: pt.label, value: pt.value };
        });
        var poly = document.createElementNS('http://www.w3.org/2000/svg', chartKind === 'area' ? 'polygon' : 'polyline');
        var coord = pts.map(function (q) { return q.x.toFixed(1) + ',' + q.y.toFixed(1); }).join(' ');
        if (chartKind === 'area') coord = '10,' + (chartHeight - 12) + ' ' + coord + ' ' + (10 + (pts.length - 1) * stepX) + ',' + (chartHeight - 12);
        poly.setAttribute('points', coord);
        poly.setAttribute('fill', chartKind === 'area' ? 'var(--accent)' : 'none');
        poly.setAttribute('stroke', 'var(--accent)');
        poly.setAttribute('stroke-width', '2');
        poly.setAttribute('opacity', chartKind === 'area' ? '0.35' : '1');
        svgNode.appendChild(poly);
        if (chartKind === 'scatter') {
          pts.forEach(function (q) {
            var c = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
            c.setAttribute('cx', String(q.x));
            c.setAttribute('cy', String(q.y));
            c.setAttribute('r', '3');
            c.setAttribute('fill', 'var(--accent)');
            svgNode.appendChild(c);
          });
        }
        chartWrap.appendChild(svgNode);
      } else {
        var bars = el('div', 'a2ui-bars');
        points.forEach(function (pt) {
          var brow = el('div', 'a2ui-bar-row');
          brow.appendChild(el('span', 'a2ui-bar-label', pt.label));
          var btrack = el('div', 'a2ui-progress-bar');
          var bfill = el('div', 'a2ui-progress-fill brand');
          bfill.style.width = Math.max(1, Math.round((Math.abs(pt.value) / maxV) * 100)) + '%';
          btrack.appendChild(bfill);
          brow.appendChild(btrack);
          brow.appendChild(el('span', 'a2ui-bar-val', String(pt.value)));
          bars.appendChild(brow);
        });
        chartWrap.appendChild(bars);
      }
      var chartLegend = el('div', 'a2ui-chart-legend');
      chartLegend.textContent = chartKind + ' · ' + points.length + ' points';
      chartWrap.appendChild(chartLegend);
      return chartWrap;
    }
    if (lower === 'timeline') {
      var tl = el('div', 'a2ui-timeline');
      if (prop('title') !== undefined) tl.appendChild(el('div', 'a2ui-section-title', pStr('title')));
      var tlItems = prop('items');
      if (Array.isArray(tlItems)) {
        tlItems.forEach(function (it) {
          var item = isObj(it) ? it : { title: str(it) };
          var row = el('div', 'a2ui-timeline-item');
          row.appendChild(el('span', 'a2ui-timeline-dot'));
          var body = el('div', 'a2ui-timeline-body');
          var head = el('div', 'a2ui-timeline-head');
          head.appendChild(el('span', 'a2ui-timeline-title', str(item.title !== undefined ? item.title : item.label !== undefined ? item.label : item.name)));
          if (item.time !== undefined || item.timestamp !== undefined) head.appendChild(el('span', 'a2ui-timeline-time', str(item.time !== undefined ? item.time : item.timestamp)));
          body.appendChild(head);
          var desc = item.description !== undefined ? item.description : (item.detail !== undefined ? item.detail : item.text);
          if (desc !== undefined) body.appendChild(el('div', 'a2ui-timeline-desc', str(desc)));
          if (item.child !== undefined) {
            var cn = renderAnyChild(item.child, ctx);
            if (cn) body.appendChild(cn);
          }
          row.appendChild(body);
          tl.appendChild(row);
        });
      }
      return tl;
    }
    if (lower === 'steps') {
      var steps = el('div', 'a2ui-steps');
      if (prop('title') !== undefined) steps.appendChild(el('div', 'a2ui-section-title', pStr('title')));
      var stepItems = prop('items');
      var currentStep = prop('current');
      if (Array.isArray(stepItems)) {
        stepItems.forEach(function (it, i) {
          var item = isObj(it) ? it : { title: str(it) };
          var status = typeof item.status === 'string' ? item.status : (typeof currentStep === 'number' ? (i < currentStep ? 'done' : i === currentStep ? 'active' : 'pending') : 'pending');
          var row = el('div', 'a2ui-step ' + status);
          row.appendChild(el('span', 'a2ui-step-index', status === 'done' ? '✓' : String(i + 1)));
          var body = el('div', 'a2ui-step-body');
          body.appendChild(el('div', 'a2ui-step-title', str(item.title !== undefined ? item.title : item.label)));
          if (item.description !== undefined) body.appendChild(el('div', 'a2ui-step-desc', str(item.description)));
          row.appendChild(body);
          steps.appendChild(row);
        });
      }
      return steps;
    }
    if (lower === 'button') {
      var btn = el('button', 'a2ui-btn ' + pStr('variant', 'default'));
      btn.type = 'button';
      var btnLabel = prop('label');
      if (btnLabel === undefined) btnLabel = prop('title');
      if (btnLabel === undefined) btnLabel = prop('text');
      if (p.child !== undefined) {
        if (typeof p.child === 'string' && !ctx.surface.components.has(p.child)) {
          btn.appendChild(el('span', null, p.child));
        } else {
          var childNode = renderAnyChild(p.child, ctx);
          if (childNode) btn.appendChild(childNode);
        }
      } else if (btnLabel !== undefined) {
        btn.appendChild(el('span', null, str(btnLabel)));
      } else {
        btn.appendChild(el('span', null, 'Action'));
      }
      var disabled = Boolean(prop('disabled', false));
      if (disabled) btn.disabled = true;
      btn.onclick = function () {
        if (disabled) return;
        emitAction(comp, ctx, p.action, false);
      };
      return btn;
    }
    if (lower === 'textfield') {
      var tfWrap = el('label', 'a2ui-field');
      if (prop('label') !== undefined) tfWrap.appendChild(el('span', 'a2ui-field-label', pStr('label')));
      var variant = pStr('variant', 'shortText');
      var bp = bindingPath(p.value);
      var curVal = resolveValue(p.value, model, ctx);
      var input;
      if (variant === 'longText') {
        input = document.createElement('textarea');
        input.rows = 3;
      } else {
        input = document.createElement('input');
        input.type = variant === 'number' ? 'number' : variant === 'obscured' ? 'password' : 'text';
      }
      input.className = 'a2ui-input';
      if (prop('placeholder') !== undefined) input.placeholder = pStr('placeholder');
      input.value = curVal === undefined || curVal === null ? '' : String(curVal);
      input.addEventListener('input', function () {
        var next = variant === 'number' ? Number(input.value) : input.value;
        if (bp !== null) setByPointer(model, bp, next);
        else p.value = next;
      });
      tfWrap.appendChild(input);
      return tfWrap;
    }
    if (lower === 'checkbox') {
      var cbWrap = el('label', 'a2ui-check-row');
      var cb = document.createElement('input');
      cb.type = 'checkbox';
      var cbPath = bindingPath(p.value);
      cb.checked = Boolean(resolveValue(p.value, model, ctx));
      cb.addEventListener('change', function () {
        if (cbPath !== null) setByPointer(model, cbPath, cb.checked);
        render();
      });
      cbWrap.appendChild(cb);
      cbWrap.appendChild(el('span', null, pStr('label', '')));
      return cbWrap;
    }
    if (lower === 'switch') {
      var swWrap = el('label', 'a2ui-switch-row');
      var swBody = el('span', 'a2ui-switch-body');
      swBody.appendChild(el('span', 'a2ui-switch-label', pStr('label', '')));
      if (prop('description') !== undefined) swBody.appendChild(el('span', 'a2ui-switch-desc', pStr('description')));
      swWrap.appendChild(swBody);
      var sw = document.createElement('input');
      sw.type = 'checkbox';
      sw.className = 'a2ui-switch';
      var swPath = bindingPath(p.value);
      if (swPath === null) swPath = bindingPath(p.checked);
      sw.checked = Boolean(resolveValue(p.value !== undefined ? p.value : p.checked, model, ctx));
      sw.addEventListener('change', function () {
        if (swPath !== null) setByPointer(model, swPath, sw.checked);
        render();
      });
      swWrap.appendChild(sw);
      return swWrap;
    }
    if (lower === 'slider') {
      var slWrap = el('label', 'a2ui-field');
      var slLabel = prop('label');
      if (slLabel !== undefined) slWrap.appendChild(el('span', 'a2ui-field-label', slLabel));
      var sl = document.createElement('input');
      sl.type = 'range';
      sl.className = 'a2ui-slider';
      var slMin = Number(prop('min', 0)) || 0;
      var slMax = Number(prop('max', 100)) || 100;
      var slStep = Number(prop('step', prop('steps', 1))) || 1;
      sl.min = String(slMin);
      sl.max = String(slMax);
      sl.step = String(slStep);
      var slPath = bindingPath(p.value);
      sl.value = String(Number(resolveValue(p.value, model, ctx)) || slMin);
      sl.addEventListener('input', function () {
        if (slPath !== null) setByPointer(model, slPath, Number(sl.value));
      });
      sl.addEventListener('change', function () { render(); });
      slWrap.appendChild(sl);
      return slWrap;
    }
    if (lower === 'select') {
      var selWrap = el('label', 'a2ui-field');
      if (prop('label') !== undefined) selWrap.appendChild(el('span', 'a2ui-field-label', pStr('label')));
      var sel = document.createElement('select');
      sel.className = 'a2ui-input';
      var options = prop('options');
      if (!Array.isArray(options)) options = [];
      var selPath = bindingPath(p.value);
      var selVal = resolveValue(p.value, model, ctx);
      if (prop('placeholder') !== undefined) {
        var phOpt = el('option', null, pStr('placeholder'));
        phOpt.value = '';
        sel.appendChild(phOpt);
      }
      options.forEach(function (opt) {
        var o = document.createElement('option');
        var ov = isObj(opt) ? (opt.value !== undefined ? opt.value : opt.id !== undefined ? opt.id : opt.label) : opt;
        var ol = isObj(opt) ? str(opt.label !== undefined ? opt.label : opt.name !== undefined ? opt.name : ov) : str(opt);
        o.value = String(ov);
        o.textContent = ol;
        if (String(ov) === String(selVal)) o.selected = true;
        sel.appendChild(o);
      });
      sel.addEventListener('change', function () {
        if (selPath !== null) setByPointer(model, selPath, sel.value);
        render();
      });
      selWrap.appendChild(sel);
      return selWrap;
    }
    if (lower === 'choicepicker') {
      var cp = el('div', 'a2ui-choicepicker');
      if (prop('label') !== undefined) cp.appendChild(el('div', 'a2ui-field-label', pStr('label')));
      var cpOptions = prop('options');
      if (!Array.isArray(cpOptions)) cpOptions = [];
      var cpPath = bindingPath(p.value);
      var cpCur = resolveValue(p.value, model, ctx);
      var isMulti = pStr('variant', 'multipleSelection') !== 'mutuallyExclusive' && pStr('variant', 'multipleSelection') !== 'single';
      var selectedArr;
      if (Array.isArray(cpCur)) selectedArr = cpCur.map(String);
      else if (cpCur !== undefined && cpCur !== null && cpCur !== '') selectedArr = [String(cpCur)];
      else selectedArr = [];
      cpOptions.forEach(function (opt) {
        var ov = isObj(opt) ? (opt.value !== undefined ? opt.value : opt.id !== undefined ? opt.id : opt.label) : opt;
        var ol = isObj(opt) ? str(opt.label !== undefined ? opt.label : opt.name !== undefined ? opt.name : ov) : str(opt);
        var row = el('label', 'a2ui-check-row');
        var input = document.createElement('input');
        input.type = isMulti ? 'checkbox' : 'radio';
        input.name = 'cp-' + comp.id;
        input.checked = selectedArr.indexOf(String(ov)) !== -1;
        input.addEventListener('change', function () {
          var arr = selectedArr.slice();
          if (isMulti) {
            if (input.checked) { if (arr.indexOf(String(ov)) === -1) arr.push(String(ov)); }
            else arr = arr.filter(function (v) { return v !== String(ov); });
            selectedArr = arr;
          } else {
            selectedArr = [String(ov)];
          }
          if (cpPath !== null) {
            setByPointer(model, cpPath, isMulti || Array.isArray(cpCur) ? selectedArr : selectedArr[0]);
          }
          render();
        });
        row.appendChild(input);
        row.appendChild(el('span', null, ol));
        cp.appendChild(row);
      });
      return cp;
    }
    if (lower === 'approvalcard') {
      var ac = el('div', 'a2ui-approval ' + pStr('severity', 'high'));
      ac.appendChild(el('div', 'a2ui-approval-title', pStr('title', 'Approval')));
      if (prop('summary') !== undefined) ac.appendChild(el('div', 'a2ui-approval-summary', pStr('summary')));
      if (prop('scope') !== undefined) ac.appendChild(el('div', 'a2ui-approval-scope', 'Scope: ' + pStr('scope')));
      var impacts = prop('impacts');
      if (Array.isArray(impacts) && impacts.length > 0) {
        var impactList = el('ul', 'a2ui-approval-impacts');
        impacts.forEach(function (im) { impactList.appendChild(el('li', null, str(isObj(im) ? (im.text !== undefined ? im.text : im.label !== undefined ? im.label : im) : im))); });
        ac.appendChild(impactList);
      } else if (typeof impacts === 'string' && impacts) {
        ac.appendChild(el('div', 'a2ui-approval-scope', impacts));
      }
      var ackRow = el('label', 'a2ui-check-row');
      var ack = document.createElement('input');
      ack.type = 'checkbox';
      ack.checked = Boolean(uiState.approvalAck[comp.id]);
      ack.addEventListener('change', function () { uiState.approvalAck[comp.id] = ack.checked; render(); });
      ackRow.appendChild(ack);
      ackRow.appendChild(el('span', null, pStr('confirmLabel', 'I confirm this action')));
      ac.appendChild(ackRow);
      var ackReady = Boolean(uiState.approvalAck[comp.id]);
      var actionsRow = el('div', 'a2ui-actions');
      var approveAction = p.approveAction !== undefined ? p.approveAction : p.action;
      var rejectAction = p.rejectAction;
      var approveBtn = el('button', 'a2ui-btn primary', pStr('approveLabel', pStr('confirmLabel', 'Approve')));
      approveBtn.type = 'button';
      approveBtn.disabled = !ackReady;
      approveBtn.onclick = function () {
        if (!ackReady) { emitAction(comp, ctx, approveAction, true, 'approve'); return; }
        emitAction(comp, ctx, approveAction, false, 'approve');
      };
      actionsRow.appendChild(approveBtn);
      var rejectBtn = el('button', 'a2ui-btn default', pStr('rejectLabel', 'Reject'));
      rejectBtn.type = 'button';
      rejectBtn.onclick = function () { emitAction(comp, ctx, rejectAction, false, 'reject'); };
      actionsRow.appendChild(rejectBtn);
      ac.appendChild(actionsRow);
      return ac;
    }
    if (lower === 'checklist') {
      var cl = el('div', 'a2ui-checklist');
      if (prop('title') !== undefined) cl.appendChild(el('div', 'a2ui-section-title', pStr('title')));
      if (prop('description') !== undefined) cl.appendChild(el('div', 'a2ui-muted', pStr('description')));
      var clItems = prop('items');
      if (!Array.isArray(clItems)) clItems = [];
      var clPath = bindingPath(p.value);
      var clCur = resolveValue(p.value, model, ctx);
      var checked = Array.isArray(clCur) ? clCur.map(String) : [];
      var requiredMissing = 0;
      clItems.forEach(function (it, i) {
        var item = isObj(it) ? it : { label: str(it), id: 'item-' + i };
        var idVal = item.id !== undefined ? String(item.id) : (item.value !== undefined ? String(item.value) : String(i));
        var label = str(item.label !== undefined ? item.label : item.text !== undefined ? item.text : item.title !== undefined ? item.title : idVal);
        var row = el('label', 'a2ui-check-row');
        var cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = checked.indexOf(idVal) !== -1;
        cb.addEventListener('change', function () {
          if (cb.checked) { if (checked.indexOf(idVal) === -1) checked.push(idVal); }
          else checked = checked.filter(function (v) { return v !== idVal; });
          if (clPath !== null) setByPointer(model, clPath, checked);
          render();
        });
        row.appendChild(cb);
        row.appendChild(el('span', null, label));
        if (item.required === true) {
          row.appendChild(el('span', 'a2ui-badge danger', 'Required'));
          if (checked.indexOf(idVal) === -1) requiredMissing++;
        }
        cl.appendChild(row);
      });
      var missingNote = el('div', 'a2ui-muted', requiredMissing > 0 ? (requiredMissing + ' required item(s) remaining') : '');
      cl.appendChild(missingNote);
      var clAction = el('button', 'a2ui-btn primary', pStr('actionLabel', 'Continue'));
      clAction.type = 'button';
      clAction.disabled = requiredMissing > 0;
      clAction.onclick = function () {
        emitAction(comp, ctx, p.action, requiredMissing > 0, 'submit', { checkedIds: checked, value: checked });
      };
      cl.appendChild(clAction);
      var clChild = renderAnyChild(p.child, ctx);
      if (clChild) cl.appendChild(clChild);
      return cl;
    }
    if (lower === 'result') {
      var res = el('div', 'a2ui-result ' + pStr('status', 'info'));
      res.appendChild(el('div', 'a2ui-result-status', pStr('status', 'info')));
      res.appendChild(el('div', 'a2ui-result-title', pStr('title', '')));
      if (prop('subtitle') !== undefined) res.appendChild(el('div', 'a2ui-result-subtitle', pStr('subtitle')));
      if (prop('meta') !== undefined) res.appendChild(el('div', 'a2ui-result-meta', str(prop('meta'))));
      res.appendChild(renderChildren(comp, ctx));
      if (p.action !== undefined) {
        var resBtn = el('button', 'a2ui-btn primary', pStr('actionLabel', 'Continue'));
        resBtn.type = 'button';
        resBtn.onclick = function () { emitAction(comp, ctx, p.action, false); };
        res.appendChild(resBtn);
      }
      return res;
    }
    if (lower === 'list' || lower === 'modal') {
      return simpleContainer('div', lower === 'list' ? 'a2ui-list' : 'a2ui-modal');
    }
    // Unknown component: render children when present, else a compact JSON preview.
    var fallback = el('div', 'a2ui-unknown');
    var kids = renderChildren(comp, ctx);
    if (kids.childNodes.length > 0) {
      fallback.appendChild(kids);
    } else {
      fallback.appendChild(el('pre', 'a2ui-code', str(p)));
    }
    return fallback;
  }
  function renderSurface(surface) {
    var wrap = el('div', 'a2ui-surface');
    wrap.setAttribute('data-surface-id', surface.id);
    var rootId = surface.rootId;
    if (!rootId) {
      wrap.appendChild(el('div', 'a2ui-muted', '(Empty surface)'));
      return wrap;
    }
    var node = renderComponent(rootId, { surface: surface });
    if (node) wrap.appendChild(node);
    return wrap;
  }
  function render() {
    if (!rootEl) return;
    rootEl.textContent = '';
    var hasSurface = false;
    surfaces.forEach(function (surface) {
      hasSurface = true;
      rootEl.appendChild(renderSurface(surface));
    });
    if (!hasSurface) {
      var express = payload && typeof payload.expressUi === 'string' ? payload.expressUi : '';
      if (express) {
        var pending = el('div', 'a2ui-pending');
        pending.appendChild(el('div', 'a2ui-pending-title', str(payload && payload.title, 'A2UI')));
        var pre = el('pre', 'a2ui-code');
        pre.textContent = express;
        pending.appendChild(pre);
        rootEl.appendChild(pending);
      } else {
        rootEl.appendChild(el('div', 'a2ui-empty', 'A2UI'));
      }
    }
    reportHeight();
  }
  function handleRender(p) {
    payload = p;
    if (p && typeof p === 'object' && p.theme) applyTheme(p.theme);
    rebuildSurfaces();
    render();
    setTimeout(reportHeight, 20);
    setTimeout(reportHeight, 120);
  }
  window.addEventListener('message', function (ev) {
    var data = ev.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'a2ui-theme') {
      applyTheme(data.theme);
      return;
    }
    if (data.type === 'a2ui-render') {
      if (data.theme) applyTheme(data.theme);
      handleRender(data.payload || {});
      return;
    }
  });
  if (window.ResizeObserver && document.body) {
    try {
      var ro = new ResizeObserver(function () { reportHeight(); });
      ro.observe(document.body);
    } catch (e) {}
  }
  window.addEventListener('load', function () { reportHeight(); });
  send({ type: 'a2ui-ready' });
})();
`;
  return `<!DOCTYPE html>
<html lang="zh-CN" data-theme="dark">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>ENDLINK A2UI Renderer</title>
  <style>
    :root {
      --bg: #0b1017;
      --card: #111827;
      --card2: #1e293b;
      --border: rgba(148, 163, 184, 0.22);
      --text: #f1f5f9;
      --muted: #94a3b8;
      --accent: #22d3ee;
      --ok: #34d399;
      --warn: #fbbf24;
      --danger: #f87171;
      --code-bg: rgba(15, 23, 42, 0.72);
      --input: #0f172a;
      --chip: rgba(34, 211, 238, 0.14);
      --radius: 10px;
      color-scheme: dark;
    }
    html[data-theme="light"] {
      --bg: #f8fafc;
      --card: #ffffff;
      --card2: #f1f5f9;
      --border: rgba(15, 23, 42, 0.14);
      --text: #0f172a;
      --muted: #475569;
      --accent: #0284c7;
      --ok: #059669;
      --warn: #d97706;
      --danger: #dc2626;
      --code-bg: #f1f5f9;
      --input: #ffffff;
      --chip: rgba(2, 132, 199, 0.1);
      color-scheme: light;
    }
    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; background: transparent; }
    body {
      padding: 6px 8px;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      font-size: 13.5px;
      line-height: 1.55;
      color: var(--text);
      overflow-x: hidden;
    }
    #endlink-a2ui-root { display: flex; flex-direction: column; gap: 10px; }
    .a2ui-surface { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
    .a2ui-card { border: 1px solid var(--border); border-radius: 12px; background: var(--card); padding: 14px 16px; display: flex; flex-direction: column; gap: 12px; overflow: hidden; }
    .a2ui-col { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
    .a2ui-row { display: flex; flex-direction: row; gap: 10px; align-items: center; flex-wrap: wrap; min-width: 0; }
    .a2ui-grid { display: grid; gap: 10px; min-width: 0; }
    .a2ui-list { display: flex; flex-direction: column; gap: 8px; }
    .a2ui-text { margin: 0; overflow-wrap: anywhere; }
    .a2ui-text-h1 { font-size: 20px; font-weight: 650; line-height: 1.3; }
    .a2ui-text-h2 { font-size: 17px; font-weight: 650; line-height: 1.35; }
    .a2ui-text-h3 { font-size: 15px; font-weight: 600; }
    .a2ui-text-h4, .a2ui-text-h5 { font-size: 13.5px; font-weight: 600; }
    .a2ui-text-caption { font-size: 11.5px; color: var(--muted); }
    .a2ui-muted { color: var(--muted); font-size: 12px; }
    .a2ui-inline-text { white-space: pre-wrap; overflow-wrap: anywhere; }
    .a2ui-badge { display: inline-flex; align-items: center; padding: 1px 8px; border-radius: 999px; font-size: 11px; font-weight: 500; border: 1px solid var(--border); background: var(--chip); color: var(--accent); white-space: nowrap; max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
    .a2ui-badge.neutral { color: var(--muted); background: var(--card2); }
    .a2ui-badge.success { color: var(--ok); }
    .a2ui-badge.warning { color: var(--warn); }
    .a2ui-badge.danger { color: var(--danger); }
    .a2ui-badge.info { color: var(--accent); }
    .a2ui-section-title { font-size: 12px; font-weight: 600; color: var(--muted); letter-spacing: 0.02em; }
    .a2ui-stat { border: 1px solid var(--border); border-radius: var(--radius); padding: 10px 12px; background: var(--card2); display: flex; flex-direction: column; gap: 4px; min-width: 0; }
    .a2ui-stat-label { font-size: 11.5px; color: var(--muted); }
    .a2ui-stat-valuerow { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
    .a2ui-stat-value { font-size: 21px; font-weight: 650; line-height: 1.2; overflow-wrap: anywhere; }
    .a2ui-stat-delta { font-size: 11.5px; color: var(--muted); }
    .a2ui-stat-delta.up { color: var(--ok); }
    .a2ui-stat-delta.down { color: var(--danger); }
    .a2ui-stat-caption { font-size: 11px; color: var(--muted); }
    .a2ui-spark { width: 100%; height: 24px; color: var(--accent); display: block; }
    .a2ui-progress { display: flex; flex-direction: column; gap: 4px; }
    .a2ui-progress-label { font-size: 12px; color: var(--muted); }
    .a2ui-progress-bar { height: 8px; border-radius: 999px; background: var(--card2); overflow: hidden; flex: 1; min-width: 40px; }
    .a2ui-progress-fill { height: 100%; border-radius: 999px; background: var(--accent); }
    .a2ui-progress-fill.success { background: var(--ok); }
    .a2ui-progress-fill.warning { background: var(--warn); }
    .a2ui-progress-fill.danger { background: var(--danger); }
    .a2ui-progress-value { align-self: flex-end; font-size: 11px; color: var(--muted); }
    .a2ui-keyvalue { display: flex; flex-direction: column; gap: 6px; }
    .a2ui-kv-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 6px 14px; }
    .a2ui-kv-item { display: flex; flex-direction: column; gap: 1px; min-width: 0; border-bottom: 1px dashed var(--border); padding-bottom: 4px; }
    .a2ui-kv-label { font-size: 11px; color: var(--muted); }
    .a2ui-kv-value { font-size: 12.5px; overflow-wrap: anywhere; }
    .a2ui-callout { border: 1px solid var(--border); border-left: 3px solid var(--accent); border-radius: 8px; padding: 9px 11px; background: var(--card2); display: flex; flex-direction: column; gap: 4px; }
    .a2ui-callout.success { border-left-color: var(--ok); }
    .a2ui-callout.warning { border-left-color: var(--warn); }
    .a2ui-callout.danger { border-left-color: var(--danger); }
    .a2ui-callout-title { font-weight: 600; font-size: 13px; }
    .a2ui-callout-msg { font-size: 12.5px; color: var(--muted); white-space: pre-wrap; overflow-wrap: anywhere; }
    .a2ui-code-wrap { border: 1px solid var(--border); border-radius: var(--radius); overflow: hidden; background: var(--code-bg); min-width: 0; }
    .a2ui-code-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 10px; border-bottom: 1px solid var(--border); font-size: 11.5px; color: var(--muted); }
    .a2ui-code { margin: 0; padding: 10px 12px; font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 11.5px; line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere; overflow-x: auto; max-width: 100%; }
    .a2ui-diff-wrap, .a2ui-diff-block { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
    .a2ui-diff-file { font-size: 11.5px; font-family: ui-monospace, monospace; color: var(--muted); }
    .a2ui-diff-line { font-family: ui-monospace, monospace; font-size: 11.5px; padding: 1px 6px; border-radius: 4px; white-space: pre-wrap; overflow-wrap: anywhere; }
    .a2ui-diff-line.add { background: color-mix(in srgb, var(--ok) 16%, transparent); color: var(--ok); }
    .a2ui-diff-line.del { background: color-mix(in srgb, var(--danger) 16%, transparent); color: var(--danger); }
    .a2ui-table-wrap { display: flex; flex-direction: column; gap: 6px; min-width: 0; overflow-x: auto; }
    .a2ui-table { width: 100%; border-collapse: collapse; font-size: 12px; }
    .a2ui-table th, .a2ui-table td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--border); vertical-align: top; overflow-wrap: anywhere; }
    .a2ui-table th { color: var(--muted); font-weight: 600; font-size: 11px; white-space: nowrap; }
    .a2ui-chart { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
    .a2ui-chart-svg { width: 100%; height: auto; display: block; }
    .a2ui-bars, .a2ui-pie { display: flex; flex-direction: column; gap: 6px; }
    .a2ui-bar-row, .a2ui-pie-row { display: grid; grid-template-columns: minmax(60px, 30%) 1fr auto; gap: 8px; align-items: center; font-size: 11.5px; }
    .a2ui-bar-label, .a2ui-pie-label { color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .a2ui-bar-val, .a2ui-pie-val { font-variant-numeric: tabular-nums; }
    .a2ui-chart-legend { font-size: 10.5px; color: var(--muted); }
    .a2ui-timeline { display: flex; flex-direction: column; gap: 8px; }
    .a2ui-timeline-item { display: flex; gap: 8px; }
    .a2ui-timeline-dot { width: 8px; height: 8px; border-radius: 999px; background: var(--accent); margin-top: 5px; flex: none; }
    .a2ui-timeline-body { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1; }
    .a2ui-timeline-head { display: flex; gap: 8px; justify-content: space-between; align-items: baseline; flex-wrap: wrap; }
    .a2ui-timeline-title { font-weight: 600; font-size: 12.5px; }
    .a2ui-timeline-time { font-size: 10.5px; color: var(--muted); white-space: nowrap; }
    .a2ui-timeline-desc { font-size: 12px; color: var(--muted); white-space: pre-wrap; overflow-wrap: anywhere; }
    .a2ui-steps { display: flex; flex-direction: column; gap: 8px; }
    .a2ui-step { display: flex; gap: 8px; align-items: flex-start; }
    .a2ui-step-index { width: 20px; height: 20px; border-radius: 999px; display: grid; place-items: center; font-size: 10.5px; font-weight: 600; border: 1px solid var(--border); background: var(--card2); color: var(--muted); flex: none; }
    .a2ui-step.done .a2ui-step-index { color: var(--ok); border-color: var(--ok); }
    .a2ui-step.active .a2ui-step-index { color: var(--accent); border-color: var(--accent); background: var(--chip); }
    .a2ui-step.error .a2ui-step-index { color: var(--danger); border-color: var(--danger); }
    .a2ui-step-body { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
    .a2ui-step-title { font-size: 12.5px; font-weight: 600; }
    .a2ui-step-desc { font-size: 11.5px; color: var(--muted); }
    .a2ui-tabs { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
    .a2ui-tabbar { display: flex; gap: 4px; flex-wrap: wrap; border-bottom: 1px solid var(--border); padding-bottom: 4px; }
    .a2ui-tab { appearance: none; border: 0; background: transparent; color: var(--muted); font: inherit; font-size: 12px; padding: 5px 9px; border-radius: 6px; cursor: pointer; }
    .a2ui-tab.active { background: var(--chip); color: var(--accent); font-weight: 600; }
    .a2ui-tab-body { min-width: 0; }
    .a2ui-accordion { display: flex; flex-direction: column; gap: 6px; }
    .a2ui-accordion-item { border: 1px solid var(--border); border-radius: 8px; overflow: hidden; background: var(--card2); }
    .a2ui-accordion-head { width: 100%; appearance: none; border: 0; background: transparent; color: inherit; font: inherit; display: flex; gap: 8px; align-items: center; padding: 8px 10px; cursor: pointer; text-align: left; }
    .a2ui-accordion-title { font-size: 12.5px; font-weight: 600; flex: 1; min-width: 0; }
    .a2ui-accordion-sub { font-size: 11px; color: var(--muted); }
    .a2ui-accordion-body { padding: 2px 10px 10px; }
    .a2ui-divider { border: 0; border-top: 1px solid var(--border); margin: 4px 0; width: 100%; }
    .a2ui-vdivider { display: inline-block; width: 1px; align-self: stretch; background: var(--border); min-height: 16px; }
    .a2ui-btn { appearance: none; display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 32px; padding: 5px 12px; border-radius: 8px; border: 1px solid var(--border); background: var(--card2); color: var(--text); font: inherit; font-size: 12.5px; font-weight: 500; cursor: pointer; max-width: 100%; }
    .a2ui-btn.primary { background: var(--accent); color: #061018; border-color: transparent; }
    .a2ui-btn.ghost, .a2ui-btn.borderless { background: transparent; border-color: transparent; color: var(--accent); }
    .a2ui-btn:disabled { opacity: 0.5; cursor: not-allowed; }
    .a2ui-actions { display: flex; gap: 8px; flex-wrap: wrap; }
    .a2ui-field { display: flex; flex-direction: column; gap: 4px; font-size: 12px; min-width: 0; }
    .a2ui-field-label { font-size: 11.5px; color: var(--muted); }
    .a2ui-input { width: 100%; min-height: 34px; padding: 6px 9px; border-radius: 8px; border: 1px solid var(--border); background: var(--input); color: var(--text); font: inherit; font-size: 12.5px; }
    textarea.a2ui-input { resize: vertical; }
    .a2ui-check-row { display: flex; align-items: center; gap: 8px; font-size: 12.5px; padding: 3px 0; }
    .a2ui-check-row input { width: 16px; height: 16px; accent-color: var(--accent); }
    .a2ui-switch-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 6px 0; }
    .a2ui-switch-body { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
    .a2ui-switch-label { font-size: 12.5px; }
    .a2ui-switch-desc { font-size: 11px; color: var(--muted); }
    .a2ui-switch { width: 18px; height: 18px; accent-color: var(--accent); }
    .a2ui-slider { width: 100%; accent-color: var(--accent); }
    .a2ui-choicepicker { display: flex; flex-direction: column; gap: 4px; }
    .a2ui-approval { border: 1px solid var(--danger); border-radius: var(--radius); padding: 12px 14px; background: var(--card); display: flex; flex-direction: column; gap: 8px; }
    .a2ui-approval.medium { border-color: var(--warn); }
    .a2ui-approval.low { border-color: var(--border); }
    .a2ui-approval-title { font-weight: 650; font-size: 14px; }
    .a2ui-approval-summary, .a2ui-approval-scope { font-size: 12px; color: var(--muted); white-space: pre-wrap; overflow-wrap: anywhere; }
    .a2ui-approval-impacts { margin: 0; padding-left: 18px; font-size: 12px; color: var(--muted); }
    .a2ui-checklist { display: flex; flex-direction: column; gap: 6px; }
    .a2ui-result { border: 1px solid var(--border); border-radius: var(--radius); padding: 12px 14px; background: var(--card); display: flex; flex-direction: column; gap: 4px; }
    .a2ui-result.success { border-color: var(--ok); }
    .a2ui-result.warning { border-color: var(--warn); }
    .a2ui-result.error { border-color: var(--danger); }
    .a2ui-result-status { font-size: 10.5px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); }
    .a2ui-result-title { font-size: 14px; font-weight: 650; }
    .a2ui-result-subtitle, .a2ui-result-meta { font-size: 12px; color: var(--muted); white-space: pre-wrap; overflow-wrap: anywhere; }
    .a2ui-pending { display: flex; flex-direction: column; gap: 6px; }
    .a2ui-pending-title { font-size: 12px; font-weight: 600; color: var(--muted); }
    .a2ui-empty { padding: 20px; text-align: center; color: var(--muted); font-size: 12px; }
    .a2ui-unknown { display: contents; }
    @media (max-width: 420px) {
      body { padding: 4px 4px; font-size: 13px; }
      .a2ui-card { padding: 11px 12px; }
      .a2ui-grid { grid-template-columns: minmax(0, 1fr) !important; }
    }
  </style>
</head>
<body>
  <div id="endlink-a2ui-root" data-a2ui-renderer="endlink-a2ui-1.0" data-renderer-file="${file}"></div>
  <script data-dsh-mobile-bridge="1">${rendererScript}</script>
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
  if (!host || executor.isLocalHost(host) || local?.found || !executor.hasShellAccess(host)) {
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
