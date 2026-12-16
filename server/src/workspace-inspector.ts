import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type {
  ArtifactKind,
  ArtifactMetadata,
  ArtifactRevision,
  ArtifactSummary,
  BgTaskItem,
  CodeSearchMatch,
  CustomAgentItem,
  ExtendedMentionKind,
  FileAttachment,
  FileContentResult,
  FileTreeEntry,
  HookItem,
  HostConfig,
  MentionItem,
  RuleItem,
  SkillItem,
  WorkflowItem,
} from '../../shared/types.js';
const DSH_ARTIFACT_DIRS = ['artifacts'] as const;
function isValidAnnotationRawId(id: string): boolean {
  return typeof id === 'string' && /^[a-zA-Z0-9._:-]{1,160}$/.test(id) && !id.includes('..');
}
import {
  getMimeTypeForPath,
  isSensitivePath,
  MAX_MEDIA_BYTES,
  parseHttpRangeHeader,
  streamVerifiedFileWithRange,
} from './media-proxy.js';
import { HostExecutor, shellQuote } from './ssh-exec.js';
import type { DshGatewayManager } from './dsh-gateway.js';
import { parseUnifiedSessionId } from './dsh-peer-ids.js';
import type { DshRpcClient } from './dsh-rpc-client.js';

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.turbo',
  'DerivedData',
  '.cache',
  'target',
  '__pycache__',
  '.venv',
]);

const ALLOWED_DOT_ENTRIES = new Set([
  '.agents',
  '.agent',
  '_agents',
  '_agent',
  '.dsh',
  '.github',
  '.vscode',
  '.gitignore',
  '.gitattributes',
  '.editorconfig',
  '.prettierrc',
  '.prettierrc.json',
  '.eslintrc',
  '.eslintrc.json',
  '.npmrc.example',
  '.env.example',
  '.mcp.json',
]);

const ALLOWED_ARTIFACT_EXTS = new Set([
  '.md',
  '.markdown',
  '.txt',
  '.log',
  '.json',
  '.csv',
  '.html',
  '.htm',
  '.mmd',
  '.mermaid',
  '.svg',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.avif',
  '.bmp',
  '.ico',
  '.pdf',
  '.mp3',
  '.wav',
  '.ogg',
  '.oga',
  '.m4a',
  '.aac',
  '.flac',
  '.mp4',
  '.m4v',
  '.webm',
  '.mov',
  '.mkv',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.go',
  '.rs',
  '.swift',
  '.java',
  '.kt',
  '.c',
  '.cc',
  '.cpp',
  '.h',
  '.hpp',
  '.css',
  '.scss',
  '.yaml',
  '.yml',
  '.toml',
  '.xml',
  '.sh',
  '.sql',
]);

const BINARY_ARTIFACT_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.avif',
  '.bmp',
  '.ico',
  '.pdf',
  '.mp3',
  '.wav',
  '.ogg',
  '.oga',
  '.m4a',
  '.aac',
  '.flac',
  '.mp4',
  '.m4v',
  '.webm',
  '.mov',
  '.mkv',
]);

const TEXT_FILE_EXTS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
  '.jsonl',
  '.md',
  '.markdown',
  '.mmd',
  '.mermaid',
  '.txt',
  '.log',
  '.csv',
  '.html',
  '.htm',
  '.svg',
  '.css',
  '.scss',
  '.yaml',
  '.yml',
  '.toml',
  '.xml',
  '.sh',
  '.zsh',
  '.bash',
  '.py',
  '.go',
  '.rs',
  '.swift',
  '.java',
  '.kt',
  '.c',
  '.cc',
  '.cpp',
  '.h',
  '.hpp',
  '.sql',
  '.pbtxt',
  '.gitignore',
  '.gitattributes',
  '.editorconfig',
  '.prettierrc',
  '.eslintrc',
]);

const CODE_ARTIFACT_EXTS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.go',
  '.rs',
  '.swift',
  '.java',
  '.kt',
  '.c',
  '.cc',
  '.cpp',
  '.h',
  '.hpp',
  '.css',
  '.scss',
  '.yaml',
  '.yml',
  '.toml',
  '.xml',
  '.sh',
  '.sql',
]);

export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

function httpError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

interface WorkspaceDshOpts {
  dshGateway?: DshGatewayManager;
  sessionId?: string;
}

interface ResolvedDshWorkspaceContext {
  gateway: DshGatewayManager;
  rpc: DshRpcClient;
  rawSessionId: string;
  unifiedSessionId: string;
  workspaceRoot?: string;
}

/**
 * Resolve a DSH-native workspace file context for remote hosts that have an
 * active session but no SSH shell access. Local hosts keep using direct FS.
 */
async function resolveDshWorkspaceContext(
  executor: HostExecutor,
  host: HostConfig,
  opts?: WorkspaceDshOpts
): Promise<ResolvedDshWorkspaceContext | null> {
  if (!opts?.dshGateway || !opts.sessionId) return null;
  if (executor.isLocalHost(host)) return null;
  const parsed = parseUnifiedSessionId(opts.sessionId);
  if (!parsed || parsed.hostId !== host.id) return null;
  if (!opts.dshGateway.isHostConnected(parsed.hostId)) return null;
  try {
    const rpc = await opts.dshGateway.getRpcClient(parsed.hostId);
    const session =
      opts.dshGateway.getSession(opts.sessionId) ?? opts.dshGateway.getSession(parsed.rawId);
    return {
      gateway: opts.dshGateway,
      rpc,
      rawSessionId: parsed.rawId,
      unifiedSessionId: opts.sessionId,
      workspaceRoot: session?.workspace,
    };
  } catch {
    return null;
  }
}

interface DshListingEntry {
  name: string;
  type: 'file' | 'directory' | 'other';
  size?: number;
}

async function dshListDirectory(
  rpc: DshRpcClient,
  rawSessionId: string,
  targetPath: string
): Promise<{ path: string; entries: DshListingEntry[]; truncated: boolean } | null> {
  try {
    const res = await rpc.call<{
      path?: string;
      entries?: DshListingEntry[];
      truncated?: boolean;
    }>('workspaceFiles/list', {
      workspaceFileScopeId: rawSessionId,
      path: targetPath,
    });
    if (!res.ok || !res.value || !Array.isArray(res.value.entries)) return null;
    return {
      path: typeof res.value.path === 'string' ? res.value.path : '',
      entries: res.value.entries,
      truncated: Boolean(res.value.truncated),
    };
  } catch {
    return null;
  }
}

function expandDshAttachmentBuffer(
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

async function dshReadBytesRange(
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
        const buf = expandDshAttachmentBuffer(attachments, v) ?? Buffer.alloc(0);
        return {
          buffer: buf,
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

async function dshReadTextPage(
  rpc: DshRpcClient,
  rawSessionId: string,
  targetPath: string
): Promise<{ text: string; eof: boolean; lines?: number; bytes?: number } | null> {
  try {
    const res = await rpc.call<{
      text?: string;
      content?: string;
      eof?: boolean;
      lines?: number;
      bytes?: number;
    }>('workspaceFiles/read', {
      workspaceFileScopeId: rawSessionId,
      path: targetPath,
      range: {},
    });
    if (!res.ok || !res.value) return null;
    return {
      text: typeof res.value.text === 'string' ? res.value.text : String(res.value.content ?? ''),
      eof: res.value.eof !== false,
      lines: typeof res.value.lines === 'number' ? res.value.lines : undefined,
      bytes: typeof res.value.bytes === 'number' ? res.value.bytes : undefined,
    };
  } catch {
    return null;
  }
}

/**
 * Validates and normalizes a relative artifact path under `brain/<rawId>/`.
 * Allows subdirectories (`diagrams/flow.mmd`), spaces, and CJK/Unicode filenames,
 * while strictly blocking traversal (`..`), `.system_generated`, `.user_uploaded`,
 * `*.metadata.json` sidecar files, and sensitive paths.
 */
export function resolveSafeArtifactRelPath(rawName: string): string | null {
  if (!rawName || typeof rawName !== 'string') return null;
  if (rawName.includes('\0') || rawName.includes('\\')) return null;
  const trimmed = rawName.trim();
  if (!trimmed || trimmed.startsWith('/')) return null;

  const segments = trimmed.split('/');
  if (segments.some((s) => !s || s === '.' || s === '..')) return null;
  if (segments[0] === '.system_generated' || segments[0] === '.user_uploaded') return null;
  if (segments.some((s) => s.startsWith('.') && s !== '.well-known')) return null;

  const rel = segments.join('/');
  if (rel.toLowerCase().endsWith('.metadata.json')) return null;
  if (isSensitivePath(`/${rel}`)) return null;

  const ext = path.posix.extname(segments[segments.length - 1]).toLowerCase();
  if (!ext || !ALLOWED_ARTIFACT_EXTS.has(ext)) return null;
  return rel;
}

export function isSafeArtifactName(name: string): boolean {
  return resolveSafeArtifactRelPath(name) !== null;
}

export function inferArtifactKind(name: string): ArtifactKind {
  const base = path.posix.basename(name).toLowerCase();
  const ext = path.posix.extname(base).toLowerCase();
  if (base.includes('implementation_plan') || base.endsWith('plan.md')) return 'plan';
  if (base.includes('walkthrough')) return 'walkthrough';
  if (base === 'task.md' || base.endsWith('_task.md') || base === 'task.json') return 'task';
  if (/\.(png|jpg|jpeg|webp|svg|gif|avif|bmp|ico)$/i.test(base)) return 'image';
  if (/\.(mp3|wav|ogg|oga|m4a|aac|flac)$/i.test(base)) return 'audio';
  if (/\.(mp4|m4v|webm|mov|mkv)$/i.test(base)) return 'video';
  if (ext === '.mmd' || ext === '.mermaid') return 'mermaid';
  if (ext === '.json') return 'json';
  if (ext === '.csv') return 'csv';
  if (ext === '.html' || ext === '.htm') return 'html';
  if (ext === '.pdf') return 'pdf';
  if (CODE_ARTIFACT_EXTS.has(ext)) return 'code';
  return 'file';
}

export function getArtifactMimeType(name: string): string {
  const ext = path.extname(name).toLowerCase();
  if (ext === '.md' || ext === '.markdown') return 'text/markdown; charset=utf-8';
  if (ext === '.mmd' || ext === '.mermaid') return 'text/vnd.mermaid; charset=utf-8';
  if (ext === '.txt') return 'text/plain; charset=utf-8';
  if (ext === '.json') return 'application/json; charset=utf-8';
  if (ext === '.csv') return 'text/csv; charset=utf-8';
  if (ext === '.html' || ext === '.htm') return 'text/html; charset=utf-8';
  return getMimeTypeForPath(name);
}

/**
 * ECO-HOST-01: Resolve remote home directory without hardcoded '/Users/raphael' or '/home/raphael'.
 */
export function resolveRemoteHomeSync(host: HostConfig, executor?: HostExecutor): string {
  const cached = executor?.getCachedRemoteHome(host) || host.remoteHome;
  if (cached && cached.startsWith('/')) return cached;

  const firstAbs = host.defaultWorkspaces.find((w) => w.startsWith('/home/') || w.startsWith('/Users/'));
  if (firstAbs) {
    const parts = firstAbs.split('/').filter(Boolean);
    if (parts.length >= 2) return `/${parts[0]}/${parts[1]}`;
  }
  if (host.sshUser && host.sshUser.trim()) {
    const u = host.sshUser.trim();
    if (u === 'root') return '/root';
    return host.platform === 'darwin' ? `/Users/${u}` : `/home/${u}`;
  }
  return host.platform === 'darwin' ? '/Users/shared' : '/root';
}

function expandPosixPath(raw: string, homeDir: string): string {
  const trimmed = raw.trim();
  if (trimmed === '~') return path.posix.normalize(homeDir);
  if (trimmed.startsWith('~/')) return path.posix.normalize(path.posix.join(homeDir, trimmed.slice(2)));
  return path.posix.normalize(trimmed);
}

function isWithinDir(target: string, root: string): boolean {
  const normRoot = path.posix.normalize(root).replace(/\/+$/, '') || '/';
  const normTarget = path.posix.normalize(target);
  if (normRoot === '/') return false;
  return normTarget === normRoot || normTarget.startsWith(`${normRoot}/`);
}

export function resolveAllowedWorkspace(
  host: HostConfig,
  workspace: string,
  activeWorkspaces: string[] = [],
  localHomeDir = os.homedir(),
  executor?: HostExecutor
): string {
  const raw = workspace.trim();
  if (!raw || raw.includes('\0') || raw.split(/[\\/]+/).includes('..')) {
    throw httpError(403, 'Invalid workspace path');
  }
  const homeDir = host.kind === 'local' ? localHomeDir : resolveRemoteHomeSync(host, executor);
  const expanded = expandPosixPath(raw, homeDir);
  if (!expanded.startsWith('/') || expanded === '/') {
    throw httpError(403, 'Workspace must be an absolute non-root path');
  }

  const allowedRoots = [...host.defaultWorkspaces, ...activeWorkspaces]
    .map((w) => w.trim())
    .filter(Boolean)
    .map((w) => expandPosixPath(w, homeDir))
    .filter((w) => w.startsWith('/') && w !== '/');

  let ok = false;
  if (host.kind === 'local') {
    const resolveExistingOrParent = (p: string): string => {
      try {
        if (fs.existsSync(p)) return fs.realpathSync(p);
      } catch {
        // fallback below
      }
      let cur = p;
      const suffix: string[] = [];
      while (cur && cur !== '/' && !fs.existsSync(cur)) {
        suffix.unshift(path.posix.basename(cur));
        cur = path.posix.dirname(cur);
      }
      try {
        const baseReal = cur && fs.existsSync(cur) ? fs.realpathSync(cur) : cur;
        return suffix.length > 0 ? path.posix.join(baseReal, ...suffix) : baseReal;
      } catch {
        return p;
      }
    };
    const realExpanded = resolveExistingOrParent(expanded);
    const realAllowedRoots = allowedRoots.map((r) => resolveExistingOrParent(r));
    ok = realAllowedRoots.some((r) => isWithinDir(realExpanded, r));
  } else {
    ok = allowedRoots.some((r) => isWithinDir(expanded, r));
  }
  if (!ok) {
    throw httpError(403, 'Workspace is outside allowed workspaces');
  }
  if (isSensitivePath(expanded)) {
    throw httpError(403, 'Workspace path is sensitive and forbidden');
  }
  return expanded;
}

export async function resolveAllowedWorkspaceAsync(
  executor: HostExecutor,
  host: HostConfig,
  workspace: string,
  activeWorkspaces: string[] = [],
  localHomeDir = os.homedir()
): Promise<string> {
  if (host.kind === 'ssh') {
    await executor.resolveRemoteHome(host).catch(() => undefined);
  }
  return resolveAllowedWorkspace(host, workspace, activeWorkspaces, localHomeDir, executor);
}

/**
 * Strip `#L10`, `#L10-L20`, `#L10-20`, or `:10:20` line-anchor suffixes from file paths/queries.
 */
export function stripLineAnchorFromPath(input: string): {
  cleanPath: string;
  startLine?: number;
  endLine?: number;
} {
  const trimmed = input.trim();
  const hashMatch = /^(.*?)#L(\d+)(?:-L?(\d+))?$/i.exec(trimmed);
  if (hashMatch) {
    return {
      cleanPath: hashMatch[1],
      startLine: Number.parseInt(hashMatch[2], 10),
      ...(hashMatch[3] ? { endLine: Number.parseInt(hashMatch[3], 10) } : {}),
    };
  }
  const colonMatch = /^(.*?):(\d+)(?::(\d+))?$/.exec(trimmed);
  if (colonMatch && colonMatch[1] && !colonMatch[1].endsWith('/')) {
    return {
      cleanPath: colonMatch[1],
      startLine: Number.parseInt(colonMatch[2], 10),
    };
  }
  return { cleanPath: trimmed };
}

function resolveRelativeTarget(workspaceAbs: string, relPath: string): { absPath: string; relNorm: string } {
  const { cleanPath } = stripLineAnchorFromPath(relPath);
  const cleanRel = cleanPath.replace(/^\/+/, '').trim();
  if (cleanRel.includes('\0') || cleanRel.split(/[\\/]+/).includes('..')) {
    throw httpError(403, 'Path traversal is forbidden');
  }
  const absPath = cleanRel ? path.posix.normalize(path.posix.join(workspaceAbs, cleanRel)) : workspaceAbs;
  if (!isWithinDir(absPath, workspaceAbs)) {
    throw httpError(403, 'Path escapes workspace');
  }
  if (cleanRel && isSensitivePath(absPath)) {
    throw httpError(403, 'Access to sensitive path is forbidden');
  }
  const relNorm = absPath === workspaceAbs ? '' : absPath.slice(workspaceAbs.length + 1);
  return { absPath, relNorm };
}

function assertLocalRealPathInsideWorkspace(workspaceAbs: string, targetAbs: string): string {
  let realWs: string;
  let realTarget: string;
  try {
    realWs = fs.realpathSync(workspaceAbs);
    realTarget = fs.realpathSync(targetAbs);
  } catch {
    throw httpError(404, 'Path not found');
  }
  if (!isWithinDir(realTarget, realWs)) {
    throw httpError(403, 'Symlink target is outside workspace and forbidden');
  }
  if (realTarget !== realWs && isSensitivePath(realTarget)) {
    throw httpError(403, 'Symlink target is sensitive and forbidden');
  }
  return realTarget;
}

function assertLocalTargetOrAncestorInsideWorkspace(workspaceAbs: string, targetAbs: string): string {
  let realWs: string;
  try {
    realWs = fs.realpathSync(workspaceAbs);
  } catch {
    throw httpError(404, 'Workspace not found');
  }

  let cur = targetAbs;
  const suffix: string[] = [];
  while (cur && cur !== '/' && !fs.existsSync(cur)) {
    suffix.unshift(path.posix.basename(cur));
    cur = path.posix.dirname(cur);
  }
  let realBase: string;
  try {
    realBase = fs.realpathSync(cur);
  } catch {
    throw httpError(404, 'Parent directory not found');
  }
  const resolved = suffix.length > 0 ? path.posix.join(realBase, ...suffix) : realBase;
  if (!isWithinDir(resolved, realWs)) {
    throw httpError(403, 'Symlink target is outside workspace and forbidden');
  }
  if (resolved !== realWs && isSensitivePath(resolved)) {
    throw httpError(403, 'Symlink target is sensitive and forbidden');
  }
  return resolved;
}

function detectFileMime(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (TEXT_FILE_EXTS.has(ext)) {
    if (ext === '.json') return 'application/json; charset=utf-8';
    if (ext === '.md' || ext === '.markdown') return 'text/markdown; charset=utf-8';
    if (ext === '.mmd' || ext === '.mermaid') return 'text/vnd.mermaid; charset=utf-8';
    if (ext === '.csv') return 'text/csv; charset=utf-8';
    if (ext === '.html' || ext === '.htm') return 'text/html; charset=utf-8';
    if (ext === '.svg') return 'image/svg+xml';
    return 'text/plain; charset=utf-8';
  }
  return getMimeTypeForPath(filePath);
}

function isAllowedWorkspaceDotEntry(name: string): boolean {
  if (!name.startsWith('.')) return true;
  return ALLOWED_DOT_ENTRIES.has(name);
}

function listLocalFilesFast(rootDir: string, query: string, limit: number): MentionItem[] {
  const { cleanPath, startLine, endLine } = stripLineAnchorFromPath(query);
  const q = cleanPath.trim().toLowerCase();

  // Try ripgrep `--files` first for instant unbounded workspace indexing
  try {
    const out = execFileSync(
      'rg',
      [
        '--files',
        '--hidden',
        '-g',
        '!.git',
        '-g',
        '!node_modules',
        '-g',
        '!dist',
        '-g',
        '!build',
        '-g',
        '!.next',
        '-g',
        '!DerivedData',
      ],
      { cwd: rootDir, encoding: 'utf8', timeout: 5000, maxBuffer: 8 * 1024 * 1024 }
    );
    const lines = out.split(/\r?\n/).filter(Boolean);
    const items: MentionItem[] = [];
    const seenDirs = new Set<string>();

    for (const rawRel of lines) {
      const rel = rawRel.replace(/^\.\//, '');
      const segs = rel.split('/');
      if (segs.some((s) => s.startsWith('.') && !isAllowedWorkspaceDotEntry(s))) continue;
      if (isSensitivePath(path.posix.join(rootDir, rel))) continue;

      // Collect matching parent folders too
      for (let i = 1; i < segs.length; i++) {
        const dirRel = segs.slice(0, i).join('/');
        if (seenDirs.has(dirRel)) continue;
        seenDirs.add(dirRel);
        const dirName = segs[i - 1];
        if (!q || dirRel.toLowerCase().includes(q) || dirName.toLowerCase().includes(q)) {
          items.push({
            kind: 'folder',
            extendedKind: 'folder',
            label: dirName,
            value: dirRel,
            detail: i > 1 ? segs.slice(0, i - 1).join('/') : '.',
          });
          if (items.length >= limit) return items;
        }
      }

      const base = segs[segs.length - 1];
      if (!q || rel.toLowerCase().includes(q) || base.toLowerCase().includes(q)) {
        items.push({
          kind: 'file',
          extendedKind: 'file',
          label: base,
          value: rel,
          detail: segs.length > 1 ? segs.slice(0, -1).join('/') : '.',
          ...(startLine ? { startLine } : {}),
          ...(endLine ? { endLine } : {}),
        });
        if (items.length >= limit) return items;
      }
    }
    return items;
  } catch {
    // Fallback to deep Node BFS below
  }

  const items: MentionItem[] = [];
  const queue: Array<{ abs: string; rel: string; depth: number }> = [{ abs: rootDir, rel: '', depth: 0 }];
  let visited = 0;

  while (queue.length > 0 && items.length < limit && visited < 25000) {
    const cur = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur.abs, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      visited++;
      if (!isAllowedWorkspaceDotEntry(ent.name)) continue;
      if (ent.isDirectory() && SKIP_DIRS.has(ent.name)) continue;
      const rel = cur.rel ? `${cur.rel}/${ent.name}` : ent.name;
      if (isSensitivePath(path.posix.join(rootDir, rel))) continue;
      const isDir = ent.isDirectory();
      const matches = !q || rel.toLowerCase().includes(q) || ent.name.toLowerCase().includes(q);
      if (matches) {
        items.push({
          kind: isDir ? 'folder' : 'file',
          extendedKind: isDir ? 'folder' : 'file',
          label: ent.name,
          value: rel,
          detail: cur.rel || '.',
          ...(!isDir && startLine ? { startLine } : {}),
          ...(!isDir && endLine ? { endLine } : {}),
        });
        if (items.length >= limit) break;
      }
      if (isDir && cur.depth < 16) {
        queue.push({ abs: path.join(cur.abs, ent.name), rel, depth: cur.depth + 1 });
      }
    }
  }
  return items;
}

export async function listWorkspaceFiles(
  executor: HostExecutor,
  host: HostConfig,
  workspace: string,
  query = '',
  limit = 80,
  opts?: {
    activeWorkspaces?: string[];
    homeDir?: string;
    includeSkills?: boolean;
    dshGateway?: DshGatewayManager;
    sessionId?: string;
  }
): Promise<MentionItem[]> {
  const ws = workspace.trim();
  if (!ws || ws.includes('\0')) return [];
  const homeDir = opts?.homeDir ?? os.homedir();
  const safeLimit = Math.max(1, Math.min(500, limit));
  let resolvedWs: string;
  try {
    resolvedWs = await resolveAllowedWorkspaceAsync(executor, host, ws, opts?.activeWorkspaces ?? [], homeDir);
  } catch {
    return [];
  }

  const { cleanPath, startLine, endLine } = stripLineAnchorFromPath(query);
  let items: MentionItem[] = [];

  const dshCtx = await resolveDshWorkspaceContext(executor, host, opts);

  if (dshCtx) {
    const q = cleanPath.trim();
    const qLower = q.toLowerCase();
    const sessionRoot = dshCtx.workspaceRoot
      ? path.posix.normalize(dshCtx.workspaceRoot).replace(/\/+$/, '')
      : undefined;
    const sameRoot =
      !sessionRoot ||
      path.posix.normalize(resolvedWs).replace(/\/+$/, '') === sessionRoot;

    if (q && sameRoot) {
      try {
        const searchRes = await dshCtx.rpc.call<{
          matches?: Array<{ path?: string; type?: string }>;
        }>('workspaceFiles/search', {
          workspaceFileScopeId: dshCtx.rawSessionId,
          request: {
            query: q,
            excludedPaths: Array.from(SKIP_DIRS),
            includeHidden: false,
            respectGitignore: true,
          },
        });
        if (searchRes.ok && Array.isArray(searchRes.value?.matches)) {
          for (const match of searchRes.value.matches) {
            const matchPath = String(match.path ?? '');
            if (!matchPath) continue;
            const segs = matchPath.split('/');
            if (segs.some((s) => s.startsWith('.') && !isAllowedWorkspaceDotEntry(s))) continue;
            const absCandidate = path.posix.join(resolvedWs, matchPath);
            if (isSensitivePath(absCandidate)) continue;
            const isDir = match.type === 'directory';
            const base = segs[segs.length - 1] ?? matchPath;
            items.push({
              kind: isDir ? 'folder' : 'file',
              extendedKind: isDir ? 'folder' : 'file',
              label: base,
              value: matchPath,
              detail: segs.length > 1 ? segs.slice(0, -1).join('/') : '.',
              ...(!isDir && startLine ? { startLine } : {}),
              ...(!isDir && endLine ? { endLine } : {}),
            });
            if (items.length >= safeLimit) break;
          }
        }
      } catch {
        // fall through to listing walk
      }
    }

    if (items.length === 0) {
      const queue: Array<{ abs: string; rel: string; depth: number }> = [
        { abs: resolvedWs, rel: '', depth: 0 },
      ];
      let dirsVisited = 0;
      while (
        queue.length > 0 &&
        items.length < safeLimit &&
        dirsVisited < 80
      ) {
        const cur = queue.shift()!;
        dirsVisited++;
        const listed = await dshListDirectory(dshCtx.rpc, dshCtx.rawSessionId, cur.abs);
        if (!listed) continue;
        for (const ent of listed.entries) {
          if (!ent || typeof ent.name !== 'string' || !ent.name) continue;
          if (!isAllowedWorkspaceDotEntry(ent.name)) continue;
          const isDir = ent.type === 'directory';
          if (isDir && SKIP_DIRS.has(ent.name)) continue;
          const rel = cur.rel ? `${cur.rel}/${ent.name}` : ent.name;
          const childAbs = path.posix.join(cur.abs, ent.name);
          if (isSensitivePath(childAbs)) continue;
          if (!qLower || rel.toLowerCase().includes(qLower) || ent.name.toLowerCase().includes(qLower)) {
            items.push({
              kind: isDir ? 'folder' : 'file',
              extendedKind: isDir ? 'folder' : 'file',
              label: ent.name,
              value: rel,
              detail: cur.rel || '.',
              ...(!isDir && startLine ? { startLine } : {}),
              ...(!isDir && endLine ? { endLine } : {}),
            });
            if (items.length >= safeLimit) break;
          }
          if (isDir && cur.depth < 8) {
            queue.push({ abs: childAbs, rel, depth: cur.depth + 1 });
          }
        }
      }
    }
  } else if (host.kind === 'local') {
    if (fs.existsSync(resolvedWs)) {
      items = listLocalFilesFast(resolvedWs, query, safeLimit);
    }
  } else {
    const script = `
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const rawWs = ${JSON.stringify(ws)};
const rootDir = rawWs === '~' ? os.homedir() : rawWs.startsWith('~/') ? path.join(os.homedir(), rawWs.slice(2)) : rawWs;
const q = ${JSON.stringify(cleanPath.trim().toLowerCase())};
const limit = ${safeLimit};
const startLine = ${startLine ?? 'null'};
const endLine = ${endLine ?? 'null'};
const skip = new Set(${JSON.stringify(Array.from(SKIP_DIRS))});
const allowedDot = new Set(${JSON.stringify(Array.from(ALLOWED_DOT_ENTRIES))});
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
const out = [];
if (fs.existsSync(rootDir)) {
  let usedRg = false;
  try {
    const rgOut = execFileSync('rg', ['--files', '--hidden', '-g', '!.git', '-g', '!node_modules', '-g', '!dist', '-g', '!build'], { cwd: rootDir, encoding: 'utf8', timeout: 5000, maxBuffer: 8 * 1024 * 1024 });
    usedRg = true;
    for (const rawRel of rgOut.split(/\\r?\\n/).filter(Boolean)) {
      const rel = rawRel.replace(/^\\.\\//, '');
      const segs = rel.split('/');
      if (segs.some((s) => s.startsWith('.') && !allowedDot.has(s))) continue;
      if (isSensitive(path.posix.join(rootDir, rel))) continue;
      const base = segs[segs.length - 1];
      if (!q || rel.toLowerCase().includes(q) || base.toLowerCase().includes(q)) {
        out.push({
          kind: 'file',
          extendedKind: 'file',
          label: base,
          value: rel,
          detail: segs.length > 1 ? segs.slice(0, -1).join('/') : '.',
          ...(startLine ? { startLine } : {}),
          ...(endLine ? { endLine } : {}),
        });
        if (out.length >= limit) break;
      }
    }
  } catch {}
  if (!usedRg) {
    const queue = [{ abs: rootDir, rel: '', depth: 0 }];
    let visited = 0;
    while (queue.length > 0 && out.length < limit && visited < 20000) {
      const cur = queue.shift();
      let entries;
      try { entries = fs.readdirSync(cur.abs, { withFileTypes: true }); } catch { continue; }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of entries) {
        visited++;
        if (ent.name.startsWith('.') && !allowedDot.has(ent.name)) continue;
        if (ent.isDirectory() && skip.has(ent.name)) continue;
        const rel = cur.rel ? cur.rel + '/' + ent.name : ent.name;
        if (isSensitive(path.posix.join(rootDir, rel))) continue;
        const isDir = ent.isDirectory();
        if (!q || rel.toLowerCase().includes(q) || ent.name.toLowerCase().includes(q)) {
          out.push({
            kind: isDir ? 'folder' : 'file',
            extendedKind: isDir ? 'folder' : 'file',
            label: ent.name,
            value: rel,
            detail: cur.rel || '.',
            ...(!isDir && startLine ? { startLine } : {}),
            ...(!isDir && endLine ? { endLine } : {}),
          });
          if (out.length >= limit) break;
        }
        if (isDir && cur.depth < 16) queue.push({ abs: path.join(cur.abs, ent.name), rel, depth: cur.depth + 1 });
      }
    }
  }
}
process.stdout.write(JSON.stringify(out));
`;
    try {
      const { stdout } = await executor.runShell(
        host,
        'export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"; node -',
        { stdin: script, timeoutMs: 8000, maxBuffer: 4 * 1024 * 1024 }
      );
      items = JSON.parse(stdout || '[]') as MentionItem[];
    } catch {
      items = [];
    }
  }

  if (opts?.includeSkills !== false && items.length < safeLimit) {
    try {
      const skills = await listCustomizations(executor, host, 'skills', resolvedWs, homeDir);
      const q = cleanPath.trim().toLowerCase();
      for (const sk of skills) {
        if (items.length >= safeLimit) break;
        if (!q || sk.name.toLowerCase().includes(q) || (sk.description || '').toLowerCase().includes(q)) {
          items.push({
            kind: 'skill',
            extendedKind: 'skill',
            label: sk.name,
            value: sk.name,
            detail: sk.description || sk.scope,
          });
        }
      }
    } catch {
      // Ignore skill mention failure
    }
  }

  return items.slice(0, safeLimit);
}

/**
 * CHAT-11: Unified `@mention` provider across files, folders, skills, agents, rules, MCP, conversations, diffs, terminals, and URLs.
 */
export async function listWorkspaceMentions(
  executor: HostExecutor,
  host: HostConfig,
  workspace: string,
  query = '',
  opts?: {
    kind?: ExtendedMentionKind;
    limit?: number;
    activeWorkspaces?: string[];
    homeDir?: string;
    sessions?: Array<{ id: string; rawId: string; title: string; workspace?: string }>;
    mcpServers?: Array<{ name: string; status?: string; toolsCount?: number }>;
    terminals?: Array<{ id: string; title: string; cwd: string }>;
    dshGateway?: DshGatewayManager;
    sessionId?: string;
  }
): Promise<MentionItem[]> {
  const limit = Math.max(1, Math.min(200, opts?.limit ?? 60));
  const homeDir = opts?.homeDir ?? os.homedir();
  const filterKind = opts?.kind;
  const { cleanPath } = stripLineAnchorFromPath(query);
  const q = cleanPath.trim().toLowerCase();
  const out: MentionItem[] = [];

  if (!filterKind || filterKind === 'file' || filterKind === 'folder') {
    const fileItems = await listWorkspaceFiles(executor, host, workspace, query, limit, {
      activeWorkspaces: opts?.activeWorkspaces,
      homeDir,
      includeSkills: false,
      dshGateway: opts?.dshGateway,
      sessionId: opts?.sessionId,
    });
    for (const item of fileItems) {
      if (filterKind && item.kind !== filterKind) continue;
      out.push(item);
      if (out.length >= limit) return out;
    }
  }

  if (!filterKind || filterKind === 'skill') {
    const skills = (await listCustomizations(executor, host, 'skills', workspace, homeDir).catch(() => [])) as SkillItem[];
    for (const sk of skills) {
      if (sk.enabled === false) continue;
      if (!q || sk.name.toLowerCase().includes(q) || (sk.description || '').toLowerCase().includes(q)) {
        out.push({
          kind: 'skill',
          extendedKind: 'skill',
          label: sk.name,
          value: sk.name,
          detail: sk.description || sk.scope,
          uri: sk.path,
        });
        if (out.length >= limit) return out;
      }
    }
  }

  if (!filterKind || filterKind === 'agent') {
    const agents = (await listCustomizations(executor, host, 'agents', workspace, homeDir).catch(() => [])) as CustomAgentItem[];
    for (const ag of agents) {
      if (ag.enabled === false) continue;
      if (!q || ag.name.toLowerCase().includes(q) || (ag.description || '').toLowerCase().includes(q)) {
        out.push({
          kind: 'skill',
          extendedKind: 'agent',
          label: ag.name,
          value: `@agent:${ag.name}`,
          detail: ag.description || ag.scope,
          uri: ag.path,
        });
        if (out.length >= limit) return out;
      }
    }
  }

  if (!filterKind || filterKind === 'rule') {
    const rules = (await listCustomizations(executor, host, 'rules', workspace, homeDir).catch(() => [])) as RuleItem[];
    for (const r of rules) {
      if (r.enabled === false) continue;
      if (!q || r.name.toLowerCase().includes(q) || (r.description || '').toLowerCase().includes(q)) {
        out.push({
          kind: 'file',
          extendedKind: 'rule',
          label: r.name,
          value: `@rule:${r.name}`,
          detail: r.description || `Tier ${r.tier ?? 4} (${r.scope})`,
          uri: r.path,
        });
        if (out.length >= limit) return out;
      }
    }
  }

  if ((!filterKind || filterKind === 'mcp') && opts?.mcpServers) {
    for (const srv of opts.mcpServers) {
      if (!q || srv.name.toLowerCase().includes(q)) {
        out.push({
          kind: 'skill',
          extendedKind: 'mcp',
          label: srv.name,
          value: `@mcp:${srv.name}`,
          detail: srv.toolsCount !== undefined ? `${srv.toolsCount} tools` : srv.status,
        });
        if (out.length >= limit) return out;
      }
    }
  }

  if ((!filterKind || filterKind === 'conversation') && opts?.sessions) {
    for (const s of opts.sessions) {
      if (!q || s.title.toLowerCase().includes(q) || s.rawId.toLowerCase().includes(q)) {
        out.push({
          kind: 'conversation',
          extendedKind: 'conversation',
          label: s.title,
          value: `conversation://${s.rawId}`,
          detail: s.workspace || s.rawId.slice(0, 8),
          uri: `conversation://${s.rawId}`,
        });
        if (out.length >= limit) return out;
      }
    }
  }

  if ((!filterKind || filterKind === 'terminal') && opts?.terminals) {
    for (const t of opts.terminals) {
      if (!q || t.title.toLowerCase().includes(q) || t.cwd.toLowerCase().includes(q)) {
        out.push({
          kind: 'file',
          extendedKind: 'terminal',
          label: t.title,
          value: `@terminal:${t.id}`,
          detail: t.cwd,
        });
        if (out.length >= limit) return out;
      }
    }
  }

  if (!filterKind || filterKind === 'diff') {
    if (!q || 'diff'.includes(q) || 'git'.includes(q) || 'changes'.includes(q)) {
      out.push({
        kind: 'file',
        extendedKind: 'diff',
        label: 'Git Working Tree Diff',
        value: '@diff',
        detail: workspace,
      });
    }
  }

  if ((!filterKind || filterKind === 'url') && /^https?:\/\//i.test(query.trim())) {
    out.push({
      kind: 'file',
      extendedKind: 'url',
      label: query.trim(),
      value: query.trim(),
      uri: query.trim(),
      detail: 'Web URL',
    });
  }

  return out.slice(0, limit);
}

function computeLocalGitVcsOverlay(wsAbs: string): Map<string, string> {
  const vcsMap = new Map<string, string>();
  try {
    const repoTop = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: wsAbs,
      encoding: 'utf8',
      timeout: 2500,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!repoTop) return vcsMap;

    const realWs = fs.realpathSync(wsAbs);
    const realTop = fs.realpathSync(repoTop);
    const porcelain = execFileSync('git', ['status', '--porcelain=v1', '-uall'], {
      cwd: wsAbs,
      encoding: 'utf8',
      timeout: 3000,
      maxBuffer: 2 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });

    const rank: Record<string, number> = { U: 5, D: 4, A: 3, M: 2, R: 2, '?': 1 };
    const setVcs = (relToWs: string, badge: string) => {
      if (!relToWs) return;
      const prev = vcsMap.get(relToWs);
      if (!prev || (rank[badge] ?? 0) > (rank[prev] ?? 0)) {
        vcsMap.set(relToWs, badge);
      }
    };

    for (const line of porcelain.split(/\r?\n/)) {
      if (line.length < 4) continue;
      const xy = line.slice(0, 2);
      let fileRelFromTop = line.slice(3).trim();
      if (fileRelFromTop.includes(' -> ')) {
        fileRelFromTop = fileRelFromTop.split(' -> ').pop() || fileRelFromTop;
      }
      fileRelFromTop = fileRelFromTop.replace(/^"(.*)"$/, '$1');
      const absFile = path.posix.join(realTop, fileRelFromTop);
      if (!isWithinDir(absFile, realWs) || absFile === realWs) continue;
      const relToWs = absFile.slice(realWs.length + 1);

      let badge = 'M';
      if (xy === '??') badge = '?';
      else if (xy.includes('U')) badge = 'U';
      else if (xy.includes('D')) badge = 'D';
      else if (xy.includes('A')) badge = 'A';
      else if (xy.includes('R')) badge = 'R';

      setVcs(relToWs, badge);
      const parts = relToWs.split('/');
      for (let i = 1; i < parts.length; i++) {
        setVcs(parts.slice(0, i).join('/'), badge);
      }
    }
  } catch {
    // Not a git repo or git unavailable
  }
  return vcsMap;
}

export async function listDirectoryTree(
  executor: HostExecutor,
  host: HostConfig,
  workspace: string,
  relPath = '',
  activeWorkspaces: string[] = [],
  localHomeDir = os.homedir(),
  opts?: WorkspaceDshOpts
): Promise<{ path: string; entries: FileTreeEntry[] }> {
  const wsAbs = await resolveAllowedWorkspaceAsync(executor, host, workspace, activeWorkspaces, localHomeDir);
  const { absPath, relNorm } = resolveRelativeTarget(wsAbs, relPath);

  const dshCtx = await resolveDshWorkspaceContext(executor, host, opts);
  if (dshCtx) {
    const listed = await dshListDirectory(dshCtx.rpc, dshCtx.rawSessionId, absPath);
    if (!listed) {
      throw httpError(404, 'Directory not found');
    }
    const dshPath = listed.path;
    const dshPathNorm = dshPath.replace(/\/+$/, '');
    const entries: FileTreeEntry[] = [];
    for (const ent of listed.entries) {
      if (!ent || typeof ent.name !== 'string' || !ent.name) continue;
      if (ent.name === '.git' || ent.name === 'node_modules') continue;
      const childAbs = path.posix.join(absPath, ent.name);
      if (isSensitivePath(childAbs)) continue;
      const childRel = dshPathNorm ? `${dshPathNorm}/${ent.name}` : ent.name;
      const kind: FileTreeEntry['kind'] = ent.type === 'directory' ? 'dir' : 'file';
      entries.push({
        name: ent.name,
        path: childRel,
        kind,
        ...(kind === 'file' && typeof ent.size === 'number' ? { size: ent.size } : {}),
      });
    }
    entries.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    return {
      path: typeof listed.path === 'string' ? listed.path : relNorm,
      entries,
    };
  }

  if (host.kind === 'local') {
    const realDir = assertLocalRealPathInsideWorkspace(wsAbs, absPath);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(realDir);
    } catch {
      throw httpError(404, 'Directory not found');
    }
    if (!stat.isDirectory()) {
      throw httpError(400, 'Target path is not a directory');
    }

    const vcsMap = computeLocalGitVcsOverlay(wsAbs);
    const dirents = fs.readdirSync(realDir, { withFileTypes: true });
    const entries: FileTreeEntry[] = [];
    for (const ent of dirents) {
      if (ent.name === '.git' || ent.name === 'node_modules') continue;
      const childAbs = path.posix.join(absPath, ent.name);
      if (isSensitivePath(childAbs)) continue;
      const childRel = relNorm ? `${relNorm}/${ent.name}` : ent.name;
      let isDir = ent.isDirectory();
      let size: number | undefined;
      try {
        const realChild = fs.realpathSync(childAbs);
        const realWs = fs.realpathSync(wsAbs);
        if (!isWithinDir(realChild, realWs) || isSensitivePath(realChild)) continue;
        const st = fs.statSync(realChild);
        isDir = st.isDirectory();
        if (!isDir) size = st.size;
      } catch {
        continue;
      }
      const vcsStatus = vcsMap.get(childRel);
      entries.push({
        name: ent.name,
        path: childRel,
        kind: isDir ? 'dir' : 'file',
        ...(size !== undefined ? { size } : {}),
        ...(vcsStatus ? { vcsStatus } : {}),
      });
    }
    entries.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    return { path: relNorm, entries };
  }

  const script = `
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const wsAbs = ${JSON.stringify(wsAbs)};
const targetAbs = ${JSON.stringify(absPath)};
const relNorm = ${JSON.stringify(relNorm)};
const SENSITIVE_DIRS = new Set(['.ssh','.gnupg','.aws','.kube','.agy-mobile','.dsh-mobile','.docker']);
const SENSITIVE_FILES = new Set(['id_rsa','id_dsa','id_ed25519','id_ecdsa','authorized_keys','known_hosts','auth.json','hosts.json','vapid.json','credentials','credentials.json','.credentials.yaml','credentials.yaml','secrets.json','.netrc','.npmrc','.pypirc']);
const SENSITIVE_EXTS = new Set(['.pem','.key','.p12','.pfx','.jks','.kdbx']);
function isSensitive(p) {
  const segs = p.split('/').filter(Boolean);
  for (const s of segs) if (SENSITIVE_DIRS.has(s.toLowerCase())) return true;
  const b = (segs[segs.length - 1] || '').toLowerCase();
  if (!b || b === '.env' || b.startsWith('.env.') || SENSITIVE_FILES.has(b)) return true;
  const ext = path.posix.extname(b).toLowerCase();
  return SENSITIVE_EXTS.has(ext);
}
function inside(t, r) {
  const nr = path.posix.normalize(r).replace(/\\/+$/, '');
  const nt = path.posix.normalize(t);
  return nt === nr || nt.startsWith(nr + '/');
}
try {
  const realWs = fs.realpathSync(wsAbs);
  const realTarget = fs.realpathSync(targetAbs);
  if (!inside(realTarget, realWs)) {
    process.stdout.write(JSON.stringify({ error: 403, message: 'Symlink outside workspace' }));
    process.exit(0);
  }
  const st = fs.statSync(realTarget);
  if (!st.isDirectory()) {
    process.stdout.write(JSON.stringify({ error: 400, message: 'Not a directory' }));
    process.exit(0);
  }
  const vcsMap = new Map();
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: realWs, encoding: 'utf8', timeout: 2500, stdio: ['ignore','pipe','ignore'] }).trim();
    const realTop = fs.realpathSync(top);
    const porc = execFileSync('git', ['status', '--porcelain=v1', '-uall'], { cwd: realWs, encoding: 'utf8', timeout: 3000, stdio: ['ignore','pipe','ignore'] });
    const rank = { U: 5, D: 4, A: 3, M: 2, R: 2, '?': 1 };
    const put = (k, v) => { if (!k) return; const p = vcsMap.get(k); if (!p || (rank[v]||0) > (rank[p]||0)) vcsMap.set(k, v); };
    for (const ln of porc.split(/\\r?\\n/)) {
      if (ln.length < 4) continue;
      const xy = ln.slice(0, 2);
      let fp = ln.slice(3).trim();
      if (fp.includes(' -> ')) fp = fp.split(' -> ').pop() || fp;
      fp = fp.replace(/^"(.*)"$/, '$1');
      const absF = path.posix.join(realTop, fp);
      if (!inside(absF, realWs) || absF === realWs) continue;
      const rWs = absF.slice(realWs.length + 1);
      const badge = xy === '??' ? '?' : xy.includes('U') ? 'U' : xy.includes('D') ? 'D' : xy.includes('A') ? 'A' : xy.includes('R') ? 'R' : 'M';
      put(rWs, badge);
      const ps = rWs.split('/');
      for (let i = 1; i < ps.length; i++) put(ps.slice(0, i).join('/'), badge);
    }
  } catch {}
  const out = [];
  for (const ent of fs.readdirSync(realTarget, { withFileTypes: true })) {
    if (ent.name === '.git' || ent.name === 'node_modules') continue;
    const childAbs = path.posix.join(targetAbs, ent.name);
    if (isSensitive(childAbs)) continue;
    try {
      const rc = fs.realpathSync(childAbs);
      if (!inside(rc, realWs) || isSensitive(rc)) continue;
      const cst = fs.statSync(rc);
      const cRel = relNorm ? relNorm + '/' + ent.name : ent.name;
      const vcs = vcsMap.get(cRel);
      out.push({
        name: ent.name,
        path: cRel,
        kind: cst.isDirectory() ? 'dir' : 'file',
        ...(cst.isDirectory() ? {} : { size: cst.size }),
        ...(vcs ? { vcsStatus: vcs } : {}),
      });
    } catch {}
  }
  out.sort((a, b) => (a.kind !== b.kind ? (a.kind === 'dir' ? -1 : 1) : a.name.localeCompare(b.name)));
  process.stdout.write(JSON.stringify({ path: relNorm, entries: out }));
} catch (err) {
  process.stdout.write(JSON.stringify({ error: 404, message: err && err.message || 'Not found' }));
}
`;
  const { stdout } = await executor.runShell(
    host,
    'export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"; node -',
    { stdin: script, timeoutMs: 8000, maxBuffer: 2 * 1024 * 1024 }
  );
  const parsed = JSON.parse(stdout || '{}') as {
    error?: number;
    message?: string;
    path?: string;
    entries?: FileTreeEntry[];
  };
  if (parsed.error) throw httpError(parsed.error, parsed.message || 'Tree error');
  return { path: parsed.path ?? relNorm, entries: parsed.entries ?? [] };
}

/**
 * Alias for {@link listDirectoryTree} with optional DSH-native remote fallback.
 */
export async function readWorkspaceTree(
  executor: HostExecutor,
  host: HostConfig,
  workspace: string,
  relPath = '',
  activeWorkspaces: string[] = [],
  localHomeDir = os.homedir(),
  opts?: WorkspaceDshOpts
): Promise<{ path: string; entries: FileTreeEntry[] }> {
  return listDirectoryTree(
    executor,
    host,
    workspace,
    relPath,
    activeWorkspaces,
    localHomeDir,
    opts
  );
}

export async function readWorkspaceFile(
  executor: HostExecutor,
  host: HostConfig,
  workspace: string,
  relPath: string,
  activeWorkspaces: string[] = [],
  localHomeDir = os.homedir(),
  opts?: WorkspaceDshOpts & { offset?: number; length?: number }
): Promise<FileContentResult> {
  if (!relPath.trim()) throw httpError(400, 'File path is required');
  const wsAbs = await resolveAllowedWorkspaceAsync(executor, host, workspace, activeWorkspaces, localHomeDir);
  const { absPath, relNorm } = resolveRelativeTarget(wsAbs, relPath);
  const byteOffset = Math.max(0, Math.floor(opts?.offset ?? 0));
  const maxTextBytes = Math.max(1, Math.min(2 * 1024 * 1024, Math.floor(opts?.length ?? 256 * 1024)));

  const dshCtx = await resolveDshWorkspaceContext(executor, host, opts);
  if (dshCtx) {
    const name = path.posix.basename(relNorm || absPath);
    const mimeType = detectFileMime(name);
    const ext = path.posix.extname(name).toLowerCase();
    const isBinaryExt =
      BINARY_ARTIFACT_EXTS.has(ext) ||
      /\.(zip|tar|gz|exe|bin|dylib|so|wasm|sqlite|db)$/i.test(ext);
    const mediaUrl = `/api/media?hostId=${encodeURIComponent(host.id)}&path=${encodeURIComponent(
      absPath
    )}${dshCtx.unifiedSessionId ? `&sessionId=${encodeURIComponent(dshCtx.unifiedSessionId)}` : ''}`;

    const byteRes = await dshReadBytesRange(
      dshCtx.rpc,
      dshCtx.rawSessionId,
      absPath,
      byteOffset,
      maxTextBytes
    );
    if (byteRes) {
      const buf = byteRes.buffer;
      const hasNull = buf.subarray(0, Math.min(buf.length, 4096)).includes(0);
      const binary = isBinaryExt || hasNull || mimeType.startsWith('image/') || mimeType.startsWith('video/') || mimeType.startsWith('audio/') || mimeType === 'application/pdf';
      const totalSize =
        typeof byteRes.size === 'number'
          ? byteRes.size
          : byteRes.eof
            ? byteRes.offset + buf.length
            : undefined;
      if (binary) {
        return {
          path: relNorm,
          name,
          mimeType,
          size: totalSize ?? byteRes.offset + buf.length,
          binary: true,
          truncated: false,
          mediaUrl,
        };
      }
      const truncated = !byteRes.eof;
      const nextEnd = byteRes.offset + buf.length;
      return {
        path: relNorm,
        name,
        mimeType,
        size: totalSize ?? nextEnd,
        binary: false,
        truncated,
        offset: byteRes.offset,
        ...(truncated ? { nextOffset: nextEnd } : {}),
        content: buf.toString('utf8'),
      };
    }

    // Fallback to the line-oriented workspaceFiles/read endpoint.
    const page = await dshReadTextPage(dshCtx.rpc, dshCtx.rawSessionId, absPath);
    if (!page) {
      throw httpError(404, 'File not found');
    }
    const content = page.text;
    const encodedSize = page.bytes ?? Buffer.byteLength(content, 'utf8');
    return {
      path: relNorm,
      name,
      mimeType,
      size: encodedSize,
      binary: isBinaryExt,
      truncated: page.eof === false,
      offset: 0,
      ...(page.eof === false ? { nextOffset: Buffer.byteLength(content, 'utf8') } : {}),
      ...(isBinaryExt ? { mediaUrl } : { content }),
    };
  }

  if (host.kind === 'local') {
    const realFile = assertLocalRealPathInsideWorkspace(wsAbs, absPath);
    const stat = fs.statSync(realFile);
    if (!stat.isFile()) {
      throw httpError(400, 'Target path is not a regular file');
    }
    const name = path.basename(realFile);
    const mimeType = detectFileMime(realFile);
    const ext = path.extname(name).toLowerCase();
    const isBinaryExt =
      BINARY_ARTIFACT_EXTS.has(ext) ||
      /\.(zip|tar|gz|exe|bin|dylib|so|wasm|sqlite|db)$/i.test(ext);

    const safeStart = Math.min(byteOffset, stat.size);
    const readLen = Math.min(Math.max(0, stat.size - safeStart), maxTextBytes);
    const buf = Buffer.alloc(readLen);
    const fd = fs.openSync(realFile, 'r');
    try {
      if (readLen > 0) {
        fs.readSync(fd, buf, 0, readLen, safeStart);
      }
    } finally {
      fs.closeSync(fd);
    }
    const hasNull = buf.subarray(0, Math.min(buf.length, 4096)).includes(0);
    const binary = isBinaryExt || hasNull;
    const mediaUrl = `/api/media?hostId=${encodeURIComponent(host.id)}&path=${encodeURIComponent(absPath)}`;

    if (binary) {
      return {
        path: relNorm,
        name,
        mimeType,
        size: stat.size,
        binary: true,
        truncated: false,
        mediaUrl,
      };
    }

    const nextEnd = safeStart + readLen;
    const truncated = nextEnd < stat.size;
    let totalLines: number | undefined;
    if (stat.size <= 4 * 1024 * 1024) {
      try {
        const full = safeStart === 0 && !truncated ? buf : fs.readFileSync(realFile);
        let nl = 1;
        for (let i = 0; i < full.length; i++) {
          if (full[i] === 0x0a) nl++;
        }
        totalLines = full.length === 0 ? 0 : nl;
      } catch {
        // ignore
      }
    }

    return {
      path: relNorm,
      name,
      mimeType,
      size: stat.size,
      binary: false,
      truncated,
      offset: safeStart,
      ...(truncated ? { nextOffset: nextEnd } : {}),
      ...(totalLines !== undefined ? { totalLines } : {}),
      content: buf.toString('utf8'),
    };
  }

  const script = `
const fs = require('fs');
const path = require('path');
const wsAbs = ${JSON.stringify(wsAbs)};
const targetAbs = ${JSON.stringify(absPath)};
const relNorm = ${JSON.stringify(relNorm)};
const byteOffset = ${byteOffset};
const maxBytes = ${maxTextBytes};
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
function inside(t, r) {
  const nr = path.posix.normalize(r).replace(/\\/+$/, '');
  const nt = path.posix.normalize(t);
  return nt === nr || nt.startsWith(nr + '/');
}
try {
  const realWs = fs.realpathSync(wsAbs);
  const realFile = fs.realpathSync(targetAbs);
  if (!inside(realFile, realWs) || isSensitive(realFile)) {
    process.stdout.write(JSON.stringify({ error: 403, message: 'Symlink or sensitive target is forbidden' }));
    process.exit(0);
  }
  const st = fs.statSync(realFile);
  if (!st.isFile()) {
    process.stdout.write(JSON.stringify({ error: 400, message: 'Not a regular file' }));
    process.exit(0);
  }
  const safeStart = Math.min(byteOffset, st.size);
  const len = Math.min(Math.max(0, st.size - safeStart), maxBytes);
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(realFile, 'r');
  if (len > 0) fs.readSync(fd, buf, 0, len, safeStart);
  fs.closeSync(fd);
  const ext = path.extname(realFile).toLowerCase();
  const isBinExt = /\\.(png|jpg|jpeg|webp|gif|avif|ico|bmp|pdf|mp4|m4v|mov|webm|mp3|wav|ogg|m4a|zip|tar|gz|bin|so|dylib|sqlite|db)$/i.test(ext);
  const hasNull = buf.subarray(0, Math.min(buf.length, 4096)).includes(0);
  const binary = isBinExt || hasNull;
  const nextEnd = safeStart + len;
  const truncated = !binary && nextEnd < st.size;
  process.stdout.write(JSON.stringify({
    path: relNorm,
    name: path.basename(realFile),
    size: st.size,
    binary,
    truncated,
    offset: safeStart,
    ...(truncated ? { nextOffset: nextEnd } : {}),
    content: binary ? undefined : buf.toString('utf8'),
  }));
} catch (err) {
  process.stdout.write(JSON.stringify({ error: 404, message: err && err.message || 'Not found' }));
}
`;
  const { stdout } = await executor.runShell(
    host,
    'export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"; node -',
    { stdin: script, timeoutMs: 10000, maxBuffer: 4 * 1024 * 1024 }
  );
  const parsed = JSON.parse(stdout || '{}') as Partial<FileContentResult> & { error?: number; message?: string };
  if (parsed.error) throw httpError(parsed.error, parsed.message || 'File read error');
  const mimeType = detectFileMime(parsed.name || relNorm);
  return {
    path: parsed.path ?? relNorm,
    name: parsed.name ?? path.basename(relNorm),
    mimeType,
    size: parsed.size ?? 0,
    binary: Boolean(parsed.binary),
    truncated: Boolean(parsed.truncated),
    ...(typeof parsed.offset === 'number' ? { offset: parsed.offset } : {}),
    ...(typeof parsed.nextOffset === 'number' ? { nextOffset: parsed.nextOffset } : {}),
    ...(parsed.binary
      ? { mediaUrl: `/api/media?hostId=${encodeURIComponent(host.id)}&path=${encodeURIComponent(absPath)}` }
      : { content: parsed.content ?? '' }),
  };
}

/**
 * WB-FILE-04: Atomic workspace file write/upload, mkdir, rename, delete & download streaming.
 */
export async function writeWorkspaceFile(
  executor: HostExecutor,
  host: HostConfig,
  workspace: string,
  relPath: string,
  content: string,
  encoding: 'utf8' | 'base64' = 'utf8',
  activeWorkspaces: string[] = [],
  localHomeDir = os.homedir()
): Promise<{ ok: true; path: string; size: number }> {
  if (!relPath.trim()) throw httpError(400, 'File path is required');
  const wsAbs = await resolveAllowedWorkspaceAsync(executor, host, workspace, activeWorkspaces, localHomeDir);
  const { absPath, relNorm } = resolveRelativeTarget(wsAbs, relPath);
  if (!relNorm) throw httpError(400, 'Cannot overwrite workspace directory');

  const rawBuf = encoding === 'base64' ? Buffer.from(content, 'base64') : Buffer.from(content, 'utf8');
  if (rawBuf.length > MAX_UPLOAD_BYTES) {
    throw httpError(413, 'File exceeds 20MB write limit');
  }

  if (host.kind === 'local') {
    const safeTarget = assertLocalTargetOrAncestorInsideWorkspace(wsAbs, absPath);
    fs.mkdirSync(path.dirname(safeTarget), { recursive: true });
    const tmp = `${safeTarget}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, rawBuf);
    fs.renameSync(tmp, safeTarget);
    return { ok: true, path: relNorm, size: rawBuf.length };
  }

  const script = `
const fs = require('fs');
const path = require('path');
const wsAbs = ${JSON.stringify(wsAbs)};
const targetAbs = ${JSON.stringify(absPath)};
const b64 = ${JSON.stringify(rawBuf.toString('base64'))};
function inside(t, r) {
  const nr = path.posix.normalize(r).replace(/\\/+$/, '');
  const nt = path.posix.normalize(t);
  return nt === nr || nt.startsWith(nr + '/');
}
const realWs = fs.realpathSync(wsAbs);
let cur = targetAbs;
const suffix = [];
while (cur && cur !== '/' && !fs.existsSync(cur)) {
  suffix.unshift(path.posix.basename(cur));
  cur = path.posix.dirname(cur);
}
const realCur = fs.realpathSync(cur);
const resolved = suffix.length ? path.posix.join(realCur, ...suffix) : realCur;
if (!inside(resolved, realWs)) {
  process.stdout.write(JSON.stringify({ error: 403, message: 'Symlink target outside workspace' }));
  process.exit(0);
}
fs.mkdirSync(path.dirname(resolved), { recursive: true });
const buf = Buffer.from(b64, 'base64');
const tmp = resolved + '.tmp.' + process.pid + '.' + Date.now();
fs.writeFileSync(tmp, buf);
fs.renameSync(tmp, resolved);
process.stdout.write(JSON.stringify({ ok: true, size: buf.length }));
`;
  const { stdout } = await executor.runShell(
    host,
    'export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"; node -',
    { stdin: script, timeoutMs: 15000 }
  );
  const parsed = JSON.parse(stdout || '{}') as { error?: number; message?: string; size?: number };
  if (parsed.error) throw httpError(parsed.error, parsed.message || 'Write failed');
  return { ok: true, path: relNorm, size: parsed.size ?? rawBuf.length };
}

export async function createWorkspaceDir(
  executor: HostExecutor,
  host: HostConfig,
  workspace: string,
  relPath: string,
  activeWorkspaces: string[] = [],
  localHomeDir = os.homedir()
): Promise<{ ok: true; path: string }> {
  if (!relPath.trim()) throw httpError(400, 'Directory path is required');
  const wsAbs = await resolveAllowedWorkspaceAsync(executor, host, workspace, activeWorkspaces, localHomeDir);
  const { absPath, relNorm } = resolveRelativeTarget(wsAbs, relPath);
  if (!relNorm) throw httpError(400, 'Directory path is required');

  if (host.kind === 'local') {
    const safeTarget = assertLocalTargetOrAncestorInsideWorkspace(wsAbs, absPath);
    fs.mkdirSync(safeTarget, { recursive: true });
    return { ok: true, path: relNorm };
  }

  const script = `
const fs = require('fs');
const path = require('path');
const wsAbs = ${JSON.stringify(wsAbs)};
const targetAbs = ${JSON.stringify(absPath)};
const realWs = fs.realpathSync(wsAbs);
let cur = targetAbs;
const suffix = [];
while (cur && cur !== '/' && !fs.existsSync(cur)) {
  suffix.unshift(path.posix.basename(cur));
  cur = path.posix.dirname(cur);
}
const realCur = fs.realpathSync(cur);
const resolved = suffix.length ? path.posix.join(realCur, ...suffix) : realCur;
const nr = path.posix.normalize(realWs).replace(/\\/+$/, '');
if (resolved !== nr && !resolved.startsWith(nr + '/')) {
  process.stdout.write(JSON.stringify({ error: 403, message: 'Outside workspace' }));
  process.exit(0);
}
fs.mkdirSync(resolved, { recursive: true });
process.stdout.write(JSON.stringify({ ok: true }));
`;
  const { stdout } = await executor.runShell(
    host,
    'export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"; node -',
    { stdin: script, timeoutMs: 8000 }
  );
  const parsed = JSON.parse(stdout || '{}') as { error?: number; message?: string };
  if (parsed.error) throw httpError(parsed.error, parsed.message || 'mkdir failed');
  return { ok: true, path: relNorm };
}

export async function renameWorkspacePath(
  executor: HostExecutor,
  host: HostConfig,
  workspace: string,
  fromPath: string,
  toPath: string,
  activeWorkspaces: string[] = [],
  localHomeDir = os.homedir()
): Promise<{ ok: true; path: string }> {
  const wsAbs = await resolveAllowedWorkspaceAsync(executor, host, workspace, activeWorkspaces, localHomeDir);
  const src = resolveRelativeTarget(wsAbs, fromPath);
  const dst = resolveRelativeTarget(wsAbs, toPath);
  if (!src.relNorm || !dst.relNorm) {
    throw httpError(400, 'Both fromPath and toPath must be non-root relative paths');
  }

  if (host.kind === 'local') {
    const realSrc = assertLocalRealPathInsideWorkspace(wsAbs, src.absPath);
    const safeDst = assertLocalTargetOrAncestorInsideWorkspace(wsAbs, dst.absPath);
    fs.mkdirSync(path.dirname(safeDst), { recursive: true });
    fs.renameSync(realSrc, safeDst);
    return { ok: true, path: dst.relNorm };
  }

  const script = `
const fs = require('fs');
const path = require('path');
const wsAbs = ${JSON.stringify(wsAbs)};
const srcAbs = ${JSON.stringify(src.absPath)};
const dstAbs = ${JSON.stringify(dst.absPath)};
const realWs = fs.realpathSync(wsAbs).replace(/\\/+$/, '');
const realSrc = fs.realpathSync(srcAbs);
if (!realSrc.startsWith(realWs + '/')) {
  process.stdout.write(JSON.stringify({ error: 403, message: 'Source outside workspace' }));
  process.exit(0);
}
let cur = dstAbs;
const suffix = [];
while (cur && cur !== '/' && !fs.existsSync(cur)) {
  suffix.unshift(path.posix.basename(cur));
  cur = path.posix.dirname(cur);
}
const resolvedDst = suffix.length ? path.posix.join(fs.realpathSync(cur), ...suffix) : fs.realpathSync(cur);
if (!resolvedDst.startsWith(realWs + '/')) {
  process.stdout.write(JSON.stringify({ error: 403, message: 'Destination outside workspace' }));
  process.exit(0);
}
fs.mkdirSync(path.dirname(resolvedDst), { recursive: true });
fs.renameSync(realSrc, resolvedDst);
process.stdout.write(JSON.stringify({ ok: true }));
`;
  const { stdout } = await executor.runShell(
    host,
    'export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"; node -',
    { stdin: script, timeoutMs: 8000 }
  );
  const parsed = JSON.parse(stdout || '{}') as { error?: number; message?: string };
  if (parsed.error) throw httpError(parsed.error, parsed.message || 'Rename failed');
  return { ok: true, path: dst.relNorm };
}

export async function deleteWorkspacePath(
  executor: HostExecutor,
  host: HostConfig,
  workspace: string,
  relPath: string,
  activeWorkspaces: string[] = [],
  localHomeDir = os.homedir()
): Promise<{ ok: true }> {
  const wsAbs = await resolveAllowedWorkspaceAsync(executor, host, workspace, activeWorkspaces, localHomeDir);
  const { absPath, relNorm } = resolveRelativeTarget(wsAbs, relPath);
  if (!relNorm) {
    throw httpError(403, 'Cannot delete workspace root directory');
  }

  if (host.kind === 'local') {
    const parentReal = assertLocalRealPathInsideWorkspace(wsAbs, path.posix.dirname(absPath));
    const entryPath = path.join(parentReal, path.posix.basename(absPath));
    let lstat: fs.Stats;
    try {
      lstat = fs.lstatSync(entryPath);
    } catch {
      throw httpError(404, 'Path not found');
    }
    if (lstat.isSymbolicLink()) {
      fs.unlinkSync(entryPath);
      return { ok: true };
    }
    const realTarget = assertLocalRealPathInsideWorkspace(wsAbs, entryPath);
    fs.rmSync(realTarget, { recursive: true, force: true });
    return { ok: true };
  }

  const script = `
const fs = require('fs');
const path = require('path');
const wsAbs = ${JSON.stringify(wsAbs)};
const targetAbs = ${JSON.stringify(absPath)};
const realWs = fs.realpathSync(wsAbs).replace(/\\/+$/, '');
const realParent = fs.realpathSync(path.posix.dirname(targetAbs));
if (realParent !== realWs && !realParent.startsWith(realWs + '/')) {
  process.stdout.write(JSON.stringify({ error: 403, message: 'Outside workspace' }));
  process.exit(0);
}
const entry = path.posix.join(realParent, path.posix.basename(targetAbs));
const lst = fs.lstatSync(entry);
if (lst.isSymbolicLink()) {
  fs.unlinkSync(entry);
} else {
  const rt = fs.realpathSync(entry);
  if (!rt.startsWith(realWs + '/')) {
    process.stdout.write(JSON.stringify({ error: 403, message: 'Outside workspace' }));
    process.exit(0);
  }
  fs.rmSync(rt, { recursive: true, force: true });
}
process.stdout.write(JSON.stringify({ ok: true }));
`;
  const { stdout } = await executor.runShell(
    host,
    'export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"; node -',
    { stdin: script, timeoutMs: 8000 }
  );
  const parsed = JSON.parse(stdout || '{}') as { error?: number; message?: string };
  if (parsed.error) throw httpError(parsed.error, parsed.message || 'Delete failed');
  return { ok: true };
}

export async function streamWorkspaceDownload(params: {
  executor: HostExecutor;
  host: HostConfig;
  workspace: string;
  relPath: string;
  activeWorkspaces: string[];
  localHomeDir: string;
  req: http.IncomingMessage;
  res: http.ServerResponse;
  corsHeaders?: Record<string, string>;
  sessionId?: string;
  dshGateway?: DshGatewayManager;
}): Promise<void> {
  const wsAbs = await resolveAllowedWorkspaceAsync(
    params.executor,
    params.host,
    params.workspace,
    params.activeWorkspaces,
    params.localHomeDir
  );
  const { absPath, relNorm } = resolveRelativeTarget(wsAbs, params.relPath);
  if (!relNorm) throw httpError(400, 'File path is required');
  const filename = path.posix.basename(relNorm);

  const dshCtx = await resolveDshWorkspaceContext(params.executor, params.host, {
    dshGateway: params.dshGateway,
    sessionId: params.sessionId,
  });
  if (dshCtx) {
    const statRes = await dshCtx.rpc.call<{
      absolutePath?: string;
      version?: string;
      bytes?: number;
    }>('workspaceFiles/stat', {
      workspaceFileScopeId: dshCtx.rawSessionId,
      path: absPath,
    });
    if (!statRes.ok || !statRes.value) {
      throw httpError(404, 'File not found');
    }
    const totalSize = typeof statRes.value.bytes === 'number' ? statRes.value.bytes : undefined;
    const rangeHeader = typeof params.req.headers.range === 'string' ? params.req.headers.range : undefined;
    const range =
      totalSize !== undefined
        ? parseHttpRangeHeader(rangeHeader, totalSize)
        : { status: 200 as const, start: 0, end: 0 };
    const mimeType = detectFileMime(relNorm);
    if (totalSize !== undefined && range.status === 416) {
      params.res.writeHead(416, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Range': `bytes */${totalSize}`,
        'Content-Length': '0',
        ...(params.corsHeaders ?? {}),
      });
      params.res.end();
      return;
    }
    const start = range.start;
    const length =
      totalSize === undefined
        ? MAX_MEDIA_BYTES
        : totalSize === 0
          ? 0
          : range.end - range.start + 1;
    const bytesRes = await dshReadBytesRange(
      dshCtx.rpc,
      dshCtx.rawSessionId,
      absPath,
      start,
      Math.max(1, Math.min(length, MAX_MEDIA_BYTES))
    );
    if (!bytesRes) {
      throw httpError(502, 'Unable to read file bytes from DSH host');
    }
    const buf = bytesRes.buffer;
    const effectiveTotal = totalSize ?? bytesRes.offset + buf.length;
    const status = totalSize !== undefined ? range.status : 200;
    const headers: Record<string, string> = {
      'Content-Type': mimeType,
      'Content-Length': String(buf.length),
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=60',
      'Content-Disposition': `attachment; filename="${filename.replace(/["\\\r\n]/g, '_')}"`,
      ...(status === 206 && totalSize !== undefined
        ? { 'Content-Range': `bytes ${start}-${start + buf.length - 1}/${effectiveTotal}` }
        : {}),
      ...(params.corsHeaders ?? {}),
    };
    params.res.writeHead(status, headers);
    if (params.req.method === 'HEAD' || buf.length === 0) {
      params.res.end();
      return;
    }
    params.res.end(buf);
    return;
  }

  if (params.executor.isLocalHost(params.host)) {
    const realFile = assertLocalRealPathInsideWorkspace(wsAbs, absPath);
    const st = fs.statSync(realFile);
    if (!st.isFile()) throw httpError(400, 'Target path is not a file');
    await streamVerifiedFileWithRange({
      executor: params.executor,
      host: params.host,
      verifiedRealOrRemotePath: realFile,
      totalSize: st.size,
      mimeType: detectFileMime(realFile),
      req: params.req,
      res: params.res,
      corsHeaders: params.corsHeaders,
      downloadFilename: filename,
    });
    return;
  }

  const checkScript = `
const fs = require('fs');
const realWs = fs.realpathSync(${JSON.stringify(wsAbs)}).replace(/\\/+$/, '');
const rf = fs.realpathSync(${JSON.stringify(absPath)});
if (!rf.startsWith(realWs + '/')) { process.stdout.write(JSON.stringify({ error: 403 })); process.exit(0); }
const st = fs.statSync(rf);
if (!st.isFile()) { process.stdout.write(JSON.stringify({ error: 400 })); process.exit(0); }
process.stdout.write(JSON.stringify({ realPath: rf, size: st.size }));
`;
  const { stdout } = await params.executor.runShell(
    params.host,
    'export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"; node -',
    { stdin: checkScript, timeoutMs: 8000 }
  );
  const parsed = JSON.parse(stdout || '{}') as { error?: number; realPath?: string; size?: number };
  if (parsed.error || !parsed.realPath || typeof parsed.size !== 'number') {
    throw httpError(parsed.error || 404, 'File not found');
  }
  await streamVerifiedFileWithRange({
    executor: params.executor,
    host: params.host,
    verifiedRealOrRemotePath: parsed.realPath,
    totalSize: parsed.size,
    mimeType: detectFileMime(parsed.realPath),
    req: params.req,
    res: params.res,
    corsHeaders: params.corsHeaders,
    downloadFilename: filename,
  });
}

function globToRegExp(globPattern: string): RegExp {
  const trimmed = globPattern.trim();
  const escaped = trimmed
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '\0')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/\0/g, '.*');
  return new RegExp(trimmed.includes('/') ? `^${escaped}$` : `(?:^|/)${escaped}$`, 'i');
}

export async function searchWorkspaceCode(
  executor: HostExecutor,
  host: HostConfig,
  workspace: string,
  query: string,
  opts?: {
    limit?: number;
    regex?: boolean;
    caseSensitive?: boolean;
    wholeWord?: boolean;
    glob?: string;
    activeWorkspaces?: string[];
    homeDir?: string;
    dshGateway?: DshGatewayManager;
    sessionId?: string;
  }
): Promise<{ matches: CodeSearchMatch[]; truncated: boolean }> {
  const q = query.trim();
  if (!q) return { matches: [], truncated: false };
  const limit = Math.max(1, Math.min(200, opts?.limit ?? 50));
  const useRegex = Boolean(opts?.regex);
  const caseSensitive = Boolean(opts?.caseSensitive);
  const wholeWord = Boolean(opts?.wholeWord);
  const glob = opts?.glob?.trim() || '';
  const homeDir = opts?.homeDir ?? os.homedir();
  const wsAbs = await resolveAllowedWorkspaceAsync(executor, host, workspace, opts?.activeWorkspaces ?? [], homeDir);

  if (useRegex) {
    try {
      new RegExp(q);
    } catch (err) {
      throw httpError(400, `Invalid regular expression: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const dshCtx = await resolveDshWorkspaceContext(executor, host, opts);
  if (dshCtx) {
    const escapedLiteral = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const patSource = useRegex ? q : escapedLiteral;
    const wrappedSource = wholeWord ? `\\b(?:${patSource})\\b` : patSource;
    const lineRe = new RegExp(wrappedSource, caseSensitive ? '' : 'i');
    const globRe = glob ? globToRegExp(glob) : null;
    const matches: CodeSearchMatch[] = [];
    let truncated = false;
    const candidateAbs = new Map<string, { rel: string; size?: number }>();

    // 1) Filename matches reported by DSH workspaceFiles/search.
    try {
      const searchRes = await dshCtx.rpc.call<{
        matches?: Array<{ path?: string; type?: string }>;
      }>('workspaceFiles/search', {
        workspaceFileScopeId: dshCtx.rawSessionId,
        request: {
          query: q,
          excludedPaths: Array.from(SKIP_DIRS),
          includeHidden: false,
          respectGitignore: true,
        },
      });
      if (searchRes.ok && Array.isArray(searchRes.value?.matches)) {
        for (const m of searchRes.value.matches) {
          if (m.type !== 'file') continue;
          const rel = String(m.path ?? '');
          if (!rel) continue;
          const abs = path.posix.join(wsAbs, rel);
          if (isSensitivePath(abs)) continue;
          candidateAbs.set(abs, { rel });
        }
      }
    } catch {
      // ignore search listing failure and continue with directory walk
    }

    // 2) Bounded directory walk via workspaceFiles/list.
    const queue: Array<{ abs: string; rel: string; depth: number }> = [
      { abs: wsAbs, rel: '', depth: 0 },
    ];
    let dirsVisited = 0;
    while (queue.length > 0 && dirsVisited < 60 && candidateAbs.size < 250) {
      const cur = queue.shift()!;
      dirsVisited++;
      const listed = await dshListDirectory(dshCtx.rpc, dshCtx.rawSessionId, cur.abs);
      if (!listed) continue;
      for (const ent of listed.entries) {
        if (!ent || typeof ent.name !== 'string' || !ent.name) continue;
        if (!isAllowedWorkspaceDotEntry(ent.name)) continue;
        const rel = cur.rel ? `${cur.rel}/${ent.name}` : ent.name;
        const childAbs = path.posix.join(cur.abs, ent.name);
        if (isSensitivePath(childAbs)) continue;
        if (ent.type === 'directory') {
          if (SKIP_DIRS.has(ent.name)) continue;
          if (cur.depth < 8) queue.push({ abs: childAbs, rel, depth: cur.depth + 1 });
        } else if (ent.type === 'file') {
          candidateAbs.set(childAbs, { rel, size: ent.size });
        }
        if (candidateAbs.size >= 250) break;
      }
    }

    for (const [abs, info] of candidateAbs) {
      if (matches.length >= limit) {
        truncated = true;
        break;
      }
      if (globRe && !globRe.test(info.rel)) continue;
      if (typeof info.size === 'number' && info.size > 512 * 1024) continue;
      const page = await dshReadTextPage(dshCtx.rpc, dshCtx.rawSessionId, abs);
      if (!page) continue;
      const lines = page.text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const hit = lineRe.exec(lines[i]!);
        if (hit) {
          matches.push({
            path: info.rel,
            line: i + 1,
            column: hit.index + 1,
            preview: lines[i]!.slice(0, 240),
          });
          if (matches.length >= limit) {
            truncated = true;
            break;
          }
        }
      }
      if (truncated) break;
    }
    return { matches, truncated };
  }

  const rgArgs = ['--no-heading', '--with-filename', '--line-number', '--column'];
  if (!useRegex) rgArgs.push('-F');
  rgArgs.push(caseSensitive ? '-s' : '-i');
  if (wholeWord) rgArgs.push('-w');
  if (glob) rgArgs.push('-g', glob);
  rgArgs.push('--', q, '.');

  if (host.kind === 'local') {
    assertLocalRealPathInsideWorkspace(wsAbs, wsAbs);
    const matches: CodeSearchMatch[] = [];
    let truncated = false;

    let rawLines: string[] | null = null;
    try {
      const out = execFileSync('rg', rgArgs, {
        cwd: wsAbs,
        encoding: 'utf8',
        timeout: 6000,
        maxBuffer: 4 * 1024 * 1024,
      });
      rawLines = out.split(/\r?\n/).filter(Boolean);
    } catch (err) {
      const status = (err as { status?: number })?.status;
      if (status === 1) {
        rawLines = [];
      } else if (status === 2) {
        throw httpError(400, 'Invalid search pattern or glob');
      }
    }

    if (rawLines !== null) {
      for (const line of rawLines) {
        const m = /^([^:]+):(\d+):(\d+):(.*)$/.exec(line);
        if (!m) continue;
        const rel = m[1].replace(/^\.\//, '');
        const absCandidate = path.posix.join(wsAbs, rel);
        if (isSensitivePath(absCandidate)) continue;
        if (matches.length >= limit) {
          truncated = true;
          break;
        }
        matches.push({
          path: rel,
          line: Number.parseInt(m[2], 10),
          column: Number.parseInt(m[3], 10),
          preview: m[4].slice(0, 240),
        });
      }
      return { matches, truncated };
    }

    // Pure Node fallback walk
    const queue: Array<{ abs: string; rel: string }> = [{ abs: wsAbs, rel: '' }];
    const escapedLiteral = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const patSource = useRegex ? q : escapedLiteral;
    const wrappedSource = wholeWord ? `\\b(?:${patSource})\\b` : patSource;
    const lineRe = new RegExp(wrappedSource, caseSensitive ? '' : 'i');
    const globRe = glob ? globToRegExp(glob) : null;

    let visited = 0;
    while (queue.length > 0 && matches.length < limit && visited < 5000) {
      const cur = queue.shift()!;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(cur.abs, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of entries) {
        visited++;
        if (ent.name === '.git' || SKIP_DIRS.has(ent.name)) continue;
        const rel = cur.rel ? `${cur.rel}/${ent.name}` : ent.name;
        const abs = path.join(cur.abs, ent.name);
        if (isSensitivePath(abs)) continue;
        try {
          const real = fs.realpathSync(abs);
          const realWs = fs.realpathSync(wsAbs);
          if (!isWithinDir(real, realWs) || isSensitivePath(real)) continue;
          const st = fs.statSync(real);
          if (st.isDirectory()) {
            queue.push({ abs: real, rel });
          } else if (st.isFile() && st.size <= 512 * 1024) {
            if (globRe && !globRe.test(rel)) continue;
            const text = fs.readFileSync(real, 'utf8');
            if (text.includes('\0')) continue;
            const fileLines = text.split(/\r?\n/);
            for (let i = 0; i < fileLines.length; i++) {
              const hit = lineRe.exec(fileLines[i]);
              if (hit) {
                matches.push({
                  path: rel,
                  line: i + 1,
                  column: hit.index + 1,
                  preview: fileLines[i].slice(0, 240),
                });
                if (matches.length >= limit) {
                  truncated = true;
                  break;
                }
              }
            }
          }
        } catch {
          // ignore
        }
        if (matches.length >= limit) break;
      }
    }
    return { matches, truncated };
  }

  // SSH remote search
  const qWs = shellQuote(wsAbs);
  const quotedRgArgs = rgArgs.map((a) => shellQuote(a)).join(' ');
  const grepFlags = ['-rn', ...(useRegex ? ['-E'] : ['-F']), ...(caseSensitive ? [] : ['-i']), ...(wholeWord ? ['-w'] : [])].join(' ');
  const grepGlob = glob ? `--include=${shellQuote(path.posix.basename(glob))}` : '';
  const cmd = `cd ${qWs} && if command -v rg >/dev/null 2>&1; then rg ${quotedRgArgs} | head -n ${limit + 1}; else grep ${grepFlags} ${grepGlob} --exclude-dir=.git --exclude-dir=node_modules -- ${shellQuote(q)} . | head -n ${limit + 1}; fi`;
  try {
    const { stdout } = await executor.runShell(host, cmd, { timeoutMs: 10000, maxBuffer: 2 * 1024 * 1024 });
    const lines = stdout.split(/\r?\n/).filter(Boolean);
    const matches: CodeSearchMatch[] = [];
    let truncated = false;
    for (const line of lines) {
      const m = /^([^:]+):(\d+):(?:(\d+):)?(.*)$/.exec(line);
      if (!m) continue;
      const rel = m[1].replace(/^\.\//, '');
      if (isSensitivePath(path.posix.join(wsAbs, rel))) continue;
      if (matches.length >= limit) {
        truncated = true;
        break;
      }
      matches.push({
        path: rel,
        line: Number.parseInt(m[2], 10),
        ...(m[3] ? { column: Number.parseInt(m[3], 10) } : {}),
        preview: m[4].slice(0, 240),
      });
    }
    return { matches, truncated };
  } catch {
    return { matches: [], truncated: false };
  }
}

// ==================== ARTIFACTS (Subdirs, Metadata, 200MB Range & Revisions) ====================

function normalizeArtifactMetadata(raw: unknown): ArtifactMetadata | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const summary =
    typeof o.summary === 'string'
      ? o.summary
      : typeof o.Summary === 'string'
        ? o.Summary
        : undefined;
  const userFacing =
    typeof o.userFacing === 'boolean'
      ? o.userFacing
      : typeof o.UserFacing === 'boolean'
        ? o.UserFacing
        : undefined;
  const requestFeedback =
    typeof o.requestFeedback === 'boolean'
      ? o.requestFeedback
      : typeof o.RequestFeedback === 'boolean'
        ? o.RequestFeedback
        : undefined;
  const updatedAt = typeof o.updatedAt === 'string' ? o.updatedAt : undefined;
  const reviewStatus =
    o.reviewStatus === 'unreviewed' || o.reviewStatus === 'commented' || o.reviewStatus === 'approved'
      ? o.reviewStatus
      : undefined;
  if (
    summary === undefined &&
    userFacing === undefined &&
    requestFeedback === undefined &&
    updatedAt === undefined &&
    reviewStatus === undefined
  ) {
    return undefined;
  }
  return {
    ...(summary !== undefined ? { summary } : {}),
    ...(userFacing !== undefined ? { userFacing } : {}),
    ...(requestFeedback !== undefined ? { requestFeedback } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    ...(reviewStatus !== undefined ? { reviewStatus } : {}),
  };
}

function resolveLocalBrainDir(localHomeDir: string, rawId: string, preferredProfile?: string): string | null {
  const profiles: string[] = preferredProfile
    ? [preferredProfile, ...DSH_ARTIFACT_DIRS.filter((p) => p !== preferredProfile)]
    : [...DSH_ARTIFACT_DIRS];
  for (const prof of profiles) {
    const dir = path.join(localHomeDir, '.dsh', prof, rawId);
    if (fs.existsSync(dir)) return dir;
  }
  return null;
}

export async function listSessionArtifacts(
  executor: HostExecutor,
  host: HostConfig,
  rawId: string,
  localHomeDir: string,
  opts?: { appDataDir?: string; includeHidden?: boolean }
): Promise<ArtifactSummary[]> {
  if (!isValidAnnotationRawId(rawId)) return [];

  if (host.kind === 'local') {
    const dir = resolveLocalBrainDir(localHomeDir, rawId, opts?.appDataDir);
    if (!dir) return [];
    let realBase: string;
    try {
      realBase = fs.realpathSync(dir);
    } catch {
      return [];
    }

    const out: ArtifactSummary[] = [];
    const walk = (absDir: string, relPrefix: string, depth: number) => {
      if (depth > 8) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(absDir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (ent.name === '.system_generated' || ent.name === '.user_uploaded' || ent.name.startsWith('.')) {
          continue;
        }
        const childAbs = path.join(absDir, ent.name);
        const childRel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
        let realChild: string;
        let st: fs.Stats;
        try {
          realChild = fs.realpathSync(childAbs);
          if (!isWithinDir(realChild, realBase)) continue;
          st = fs.statSync(realChild);
        } catch {
          continue;
        }
        if (st.isDirectory()) {
          walk(realChild, childRel, depth + 1);
          continue;
        }
        if (!st.isFile() || !resolveSafeArtifactRelPath(childRel)) continue;

        let metadata: ArtifactMetadata | undefined;
        const metaPath = `${childAbs}.metadata.json`;
        if (fs.existsSync(metaPath)) {
          try {
            metadata = normalizeArtifactMetadata(JSON.parse(fs.readFileSync(metaPath, 'utf8')));
          } catch {
            // ignore malformed metadata sidecar
          }
        }
        if (metadata?.userFacing === false && !opts?.includeHidden) {
          continue;
        }

        out.push({
          name: childRel,
          relPath: childRel,
          size: st.size,
          updatedAt: metadata?.updatedAt || st.mtime.toISOString(),
          kind: inferArtifactKind(childRel),
          mimeType: getArtifactMimeType(childRel),
          ...(metadata?.summary ? { summary: metadata.summary } : {}),
          ...(metadata?.userFacing !== undefined ? { userFacing: metadata.userFacing } : {}),
          ...(metadata?.requestFeedback !== undefined ? { requestFeedback: metadata.requestFeedback } : {}),
          ...(metadata?.reviewStatus
            ? { reviewStatus: metadata.reviewStatus }
            : metadata?.requestFeedback
              ? { reviewStatus: 'unreviewed' }
              : {}),
          ...(metadata ? { metadata } : {}),
        });
      }
    };

    walk(realBase, '', 0);
    return out.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  }

  const profiles = opts?.appDataDir
    ? [opts.appDataDir, ...DSH_ARTIFACT_DIRS.filter((p) => p !== opts.appDataDir)]
    : [...DSH_ARTIFACT_DIRS];

  const script = `
const fs = require('fs');
const path = require('path');
const os = require('os');
const profiles = ${JSON.stringify(profiles)};
const rawId = ${JSON.stringify(rawId)};
const allowedExts = new Set(${JSON.stringify(Array.from(ALLOWED_ARTIFACT_EXTS))});
const includeHidden = ${Boolean(opts?.includeHidden)};
let dir = null;
for (const p of profiles) {
  const cand = path.join(os.homedir(), '.dsh', p, rawId);
  if (fs.existsSync(cand)) { dir = cand; break; }
}
if (!dir) { process.stdout.write('[]'); process.exit(0); }
const realBase = fs.realpathSync(dir);
const out = [];
function walk(absDir, relPrefix, depth) {
  if (depth > 8) return;
  let entries;
  try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch { return; }
  for (const ent of entries) {
    if (ent.name === '.system_generated' || ent.name === '.user_uploaded' || ent.name.startsWith('.')) continue;
    const cAbs = path.join(absDir, ent.name);
    const cRel = relPrefix ? relPrefix + '/' + ent.name : ent.name;
    if (cRel.toLowerCase().endsWith('.metadata.json')) continue;
    try {
      const rc = fs.realpathSync(cAbs);
      if (rc !== realBase && !rc.startsWith(realBase + '/')) continue;
      const st = fs.statSync(rc);
      if (st.isDirectory()) { walk(rc, cRel, depth + 1); continue; }
      if (!st.isFile()) continue;
      const ext = path.extname(ent.name).toLowerCase();
      if (!allowedExts.has(ext)) continue;
      let meta;
      if (fs.existsSync(cAbs + '.metadata.json')) {
        try { meta = JSON.parse(fs.readFileSync(cAbs + '.metadata.json', 'utf8')); } catch {}
      }
      const userFacing = meta && (typeof meta.userFacing === 'boolean' ? meta.userFacing : typeof meta.UserFacing === 'boolean' ? meta.UserFacing : undefined);
      if (userFacing === false && !includeHidden) continue;
      out.push({ name: cRel, relPath: cRel, size: st.size, updatedAt: st.mtime.toISOString(), rawMeta: meta });
    } catch {}
  }
}
walk(realBase, '', 0);
out.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
process.stdout.write(JSON.stringify(out));
`;
  try {
    const { stdout } = await executor.runShell(
      host,
      'export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"; node -',
      { stdin: script, timeoutMs: 8000 }
    );
    const list = JSON.parse(stdout || '[]') as Array<{
      name: string;
      relPath?: string;
      size: number;
      updatedAt: string;
      rawMeta?: unknown;
    }>;
    return list.map((a) => {
      const metadata = normalizeArtifactMetadata(a.rawMeta);
      return {
        name: a.name,
        relPath: a.relPath || a.name,
        size: a.size,
        updatedAt: metadata?.updatedAt || a.updatedAt,
        kind: inferArtifactKind(a.name),
        mimeType: getArtifactMimeType(a.name),
        ...(metadata?.summary ? { summary: metadata.summary } : {}),
        ...(metadata?.userFacing !== undefined ? { userFacing: metadata.userFacing } : {}),
        ...(metadata?.requestFeedback !== undefined ? { requestFeedback: metadata.requestFeedback } : {}),
        ...(metadata?.reviewStatus
          ? { reviewStatus: metadata.reviewStatus }
          : metadata?.requestFeedback
            ? { reviewStatus: 'unreviewed' }
            : {}),
        ...(metadata ? { metadata } : {}),
      };
    });
  } catch {
    return [];
  }
}

export async function readSessionArtifact(
  executor: HostExecutor,
  host: HostConfig,
  rawId: string,
  name: string,
  localHomeDir: string,
  opts?: { appDataDir?: string; revisionId?: string }
): Promise<{
  name: string;
  relPath: string;
  content: string;
  mimeType: string;
  binary?: boolean;
  metadata?: ArtifactMetadata;
} | null> {
  const safeRel = resolveSafeArtifactRelPath(name);
  if (!isValidAnnotationRawId(rawId) || !safeRel) return null;
  const mimeType = getArtifactMimeType(safeRel);
  const ext = path.extname(safeRel).toLowerCase();
  const isBinary = BINARY_ARTIFACT_EXTS.has(ext);

  if (opts?.revisionId && !isBinary) {
    const revNum = Number.parseInt(opts.revisionId.replace(/^v/i, ''), 10);
    const revisions = await getSessionArtifactRevisions(executor, host, rawId, safeRel, localHomeDir, {
      appDataDir: opts.appDataDir,
    });
    const matched = revisions.find((r) => r.version === revNum || r.label === opts.revisionId);
    if (matched) {
      return {
        name: safeRel,
        relPath: safeRel,
        content: matched.content,
        mimeType,
        metadata: {
          ...(matched.summary ? { summary: matched.summary } : {}),
          ...(matched.requestFeedback !== undefined ? { requestFeedback: matched.requestFeedback } : {}),
          updatedAt: matched.createdAt,
        },
      };
    }
  }

  if (isBinary) {
    const raw = await readSessionArtifactRaw(executor, host, rawId, safeRel, localHomeDir, opts);
    if (!raw) return null;
    return {
      name: safeRel,
      relPath: safeRel,
      content: raw.buffer.toString('base64'),
      mimeType,
      binary: true,
    };
  }

  if (host.kind === 'local') {
    const baseDir = resolveLocalBrainDir(localHomeDir, rawId, opts?.appDataDir);
    if (!baseDir) return null;
    const filePath = path.join(baseDir, safeRel);
    if (!fs.existsSync(filePath)) return null;
    try {
      const realBase = fs.realpathSync(baseDir);
      const realFile = fs.realpathSync(filePath);
      if (!isWithinDir(realFile, realBase)) return null;
      const content = fs.readFileSync(realFile, 'utf8');
      let metadata: ArtifactMetadata | undefined;
      if (fs.existsSync(`${filePath}.metadata.json`)) {
        try {
          metadata = normalizeArtifactMetadata(JSON.parse(fs.readFileSync(`${filePath}.metadata.json`, 'utf8')));
        } catch {
          // ignore
        }
      }
      return {
        name: safeRel,
        relPath: safeRel,
        content: content.slice(0, 500_000),
        mimeType,
        ...(metadata ? { metadata } : {}),
      };
    } catch {
      return null;
    }
  }

  const profiles = opts?.appDataDir
    ? [opts.appDataDir, ...DSH_ARTIFACT_DIRS.filter((p) => p !== opts.appDataDir)]
    : [...DSH_ARTIFACT_DIRS];
  const script = `
const fs = require('fs');
const path = require('path');
const os = require('os');
const profiles = ${JSON.stringify(profiles)};
const rawId = ${JSON.stringify(rawId)};
const rel = ${JSON.stringify(safeRel)};
let baseDir = null;
for (const p of profiles) {
  const cand = path.join(os.homedir(), '.dsh', p, rawId);
  if (fs.existsSync(path.join(cand, rel))) { baseDir = cand; break; }
}
if (!baseDir) process.exit(2);
const fp = path.join(baseDir, rel);
const realBase = fs.realpathSync(baseDir);
const realFp = fs.realpathSync(fp);
if (!realFp.startsWith(realBase + '/')) process.exit(3);
let meta = null;
if (fs.existsSync(fp + '.metadata.json')) {
  try { meta = JSON.parse(fs.readFileSync(fp + '.metadata.json', 'utf8')); } catch {}
}
process.stdout.write(JSON.stringify({ content: fs.readFileSync(realFp, 'utf8').slice(0, 500000), meta }));
`;
  try {
    const { stdout } = await executor.runShell(
      host,
      'export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"; node -',
      { stdin: script, timeoutMs: 8000, maxBuffer: 2 * 1024 * 1024 }
    );
    const parsed = JSON.parse(stdout || '{}') as { content?: string; meta?: unknown };
    const metadata = normalizeArtifactMetadata(parsed.meta);
    return {
      name: safeRel,
      relPath: safeRel,
      content: parsed.content ?? '',
      mimeType,
      ...(metadata ? { metadata } : {}),
    };
  } catch {
    return null;
  }
}

export async function readSessionArtifactRaw(
  executor: HostExecutor,
  host: HostConfig,
  rawId: string,
  name: string,
  localHomeDir: string,
  opts?: { appDataDir?: string }
): Promise<{ name: string; buffer: Buffer; mimeType: string } | null> {
  const safeRel = resolveSafeArtifactRelPath(name);
  if (!isValidAnnotationRawId(rawId) || !safeRel) return null;
  const mimeType = getArtifactMimeType(safeRel);

  if (host.kind === 'local') {
    const baseDir = resolveLocalBrainDir(localHomeDir, rawId, opts?.appDataDir);
    if (!baseDir) return null;
    const filePath = path.join(baseDir, safeRel);
    if (!fs.existsSync(filePath)) return null;
    try {
      const realBase = fs.realpathSync(baseDir);
      const realFile = fs.realpathSync(filePath);
      if (!isWithinDir(realFile, realBase)) return null;
      const st = fs.statSync(realFile);
      if (!st.isFile() || st.size > MAX_MEDIA_BYTES) return null;
      return { name: safeRel, buffer: fs.readFileSync(realFile), mimeType };
    } catch {
      return null;
    }
  }

  const profiles = opts?.appDataDir
    ? [opts.appDataDir, ...DSH_ARTIFACT_DIRS.filter((p) => p !== opts.appDataDir)]
    : [...DSH_ARTIFACT_DIRS];
  const script = `
const fs = require('fs');
const path = require('path');
const os = require('os');
const profiles = ${JSON.stringify(profiles)};
const rawId = ${JSON.stringify(rawId)};
const rel = ${JSON.stringify(safeRel)};
let baseDir = null;
for (const p of profiles) {
  const cand = path.join(os.homedir(), '.dsh', p, rawId);
  if (fs.existsSync(path.join(cand, rel))) { baseDir = cand; break; }
}
if (!baseDir) process.exit(2);
const fp = path.join(baseDir, rel);
const realBase = fs.realpathSync(baseDir);
const realFp = fs.realpathSync(fp);
if (!realFp.startsWith(realBase + '/')) process.exit(3);
const st = fs.statSync(realFp);
if (!st.isFile() || st.size > ${MAX_MEDIA_BYTES}) process.exit(4);
process.stdout.write(realFp);
`;
  try {
    const { stdout: verifiedPath } = await executor.runShell(
      host,
      'export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"; node -',
      { stdin: script, timeoutMs: 8000 }
    );
    const trimmedPath = verifiedPath.trim();
    if (!trimmedPath.startsWith('/')) return null;
    const res = await executor.runShellBuffer(host, `cat -- ${shellQuote(trimmedPath)}`, {
      timeoutMs: 25000,
      maxBuffer: 64 * 1024 * 1024,
    });
    return { name: safeRel, buffer: res.stdout, mimeType };
  } catch {
    return null;
  }
}

export async function streamSessionArtifactRaw(params: {
  executor: HostExecutor;
  host: HostConfig;
  rawId: string;
  name: string;
  localHomeDir: string;
  appDataDir?: string;
  req: http.IncomingMessage;
  res: http.ServerResponse;
  corsHeaders?: Record<string, string>;
  download?: boolean;
}): Promise<boolean> {
  const safeRel = resolveSafeArtifactRelPath(params.name);
  if (!isValidAnnotationRawId(params.rawId) || !safeRel) {
    params.res.writeHead(400, {
      'Content-Type': 'application/json; charset=utf-8',
      ...(params.corsHeaders ?? {}),
    });
    params.res.end(JSON.stringify({ error: 'Invalid artifact name' }));
    return true;
  }

  const mimeType = getArtifactMimeType(safeRel);
  const downloadFilename = params.download ? path.posix.basename(safeRel) : undefined;

  if (params.host.kind === 'local') {
    const baseDir = resolveLocalBrainDir(params.localHomeDir, params.rawId, params.appDataDir);
    if (!baseDir) return false;
    const filePath = path.join(baseDir, safeRel);
    if (!fs.existsSync(filePath)) return false;
    try {
      const realBase = fs.realpathSync(baseDir);
      const realFile = fs.realpathSync(filePath);
      if (!isWithinDir(realFile, realBase)) return false;
      const st = fs.statSync(realFile);
      if (!st.isFile()) return false;
      await streamVerifiedFileWithRange({
        executor: params.executor,
        host: params.host,
        verifiedRealOrRemotePath: realFile,
        totalSize: st.size,
        mimeType,
        req: params.req,
        res: params.res,
        corsHeaders: params.corsHeaders,
        cacheControl: 'private, max-age=300',
        downloadFilename,
      });
      return true;
    } catch {
      return false;
    }
  }

  const profiles = params.appDataDir
    ? [params.appDataDir, ...DSH_ARTIFACT_DIRS.filter((p) => p !== params.appDataDir)]
    : [...DSH_ARTIFACT_DIRS];
  const checkScript = `
const fs = require('fs');
const path = require('path');
const os = require('os');
const profiles = ${JSON.stringify(profiles)};
const rawId = ${JSON.stringify(params.rawId)};
const rel = ${JSON.stringify(safeRel)};
let baseDir = null;
for (const p of profiles) {
  const cand = path.join(os.homedir(), '.dsh', p, rawId);
  if (fs.existsSync(path.join(cand, rel))) { baseDir = cand; break; }
}
if (!baseDir) { process.stdout.write('{}'); process.exit(0); }
const fp = path.join(baseDir, rel);
const realBase = fs.realpathSync(baseDir);
const realFp = fs.realpathSync(fp);
if (!realFp.startsWith(realBase + '/')) { process.stdout.write('{}'); process.exit(0); }
const st = fs.statSync(realFp);
if (!st.isFile()) { process.stdout.write('{}'); process.exit(0); }
process.stdout.write(JSON.stringify({ realPath: realFp, size: st.size }));
`;
  try {
    const { stdout } = await params.executor.runShell(
      params.host,
      'export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"; node -',
      { stdin: checkScript, timeoutMs: 8000 }
    );
    const parsed = JSON.parse(stdout || '{}') as { realPath?: string; size?: number };
    if (!parsed.realPath || typeof parsed.size !== 'number') return false;
    await streamVerifiedFileWithRange({
      executor: params.executor,
      host: params.host,
      verifiedRealOrRemotePath: parsed.realPath,
      totalSize: parsed.size,
      mimeType,
      req: params.req,
      res: params.res,
      corsHeaders: params.corsHeaders,
      cacheControl: 'private, max-age=300',
      downloadFilename,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * WB-ART-04: Reconstruct `v1..vN` artifact revisions by replaying `write_file` and `edit_file`
 * tool calls targeting `brain/<rawId>/<relPath>` in `transcript_full.jsonl` / `transcript.jsonl`.
 */
function replayArtifactRevisionsFromJsonl(
  jsonlText: string,
  rawId: string,
  safeRel: string,
  diskContent: string | null,
  diskUpdatedAt?: string,
  diskMeta?: ArtifactMetadata
): ArtifactRevision[] {
  const revisions: ArtifactRevision[] = [];
  const targetSuffix = `/${rawId}/${safeRel}`;
  let currentContent = '';
  let hasState = false;

  const extractToolCallsFromEntry = (
    obj: Record<string, unknown>,
    lineIdx: number
  ): Array<{ toolName: string; args: Record<string, unknown>; ts: string; stepIndex: number }> => {
    const out: Array<{ toolName: string; args: Record<string, unknown>; ts: string; stepIndex: number }> = [];
    const ts =
      (typeof obj.timestamp === 'string' && obj.timestamp) ||
      (typeof obj.created_at === 'string' && obj.created_at) ||
      (typeof obj.time === 'string' && obj.time) ||
      new Date().toISOString();
    const stepIndex = typeof obj.step_index === 'number' ? obj.step_index : lineIdx;

    const inspectCall = (nameVal: unknown, argsVal: unknown) => {
      const tName = typeof nameVal === 'string' ? nameVal.replace(/^default_api:/, '') : '';
      if (tName !== 'write_file' && tName !== 'edit_file') return;
      let parsedArgs: Record<string, unknown> | null = null;
      if (typeof argsVal === 'string') {
        try {
          parsedArgs = JSON.parse(argsVal) as Record<string, unknown>;
        } catch {
          parsedArgs = null;
        }
      } else if (argsVal && typeof argsVal === 'object' && !Array.isArray(argsVal)) {
        parsedArgs = argsVal as Record<string, unknown>;
      }
      if (parsedArgs) {
        out.push({ toolName: tName, args: parsedArgs, ts, stepIndex });
      }
    };

    // Check top-level or nested planner_response / plannerResponse / tool_call / tool_calls / toolCalls
    const containers: Array<Record<string, unknown>> = [obj];
    for (const key of ['planner_response', 'plannerResponse', 'tool_call', 'toolCall', 'step', 'data', 'payload']) {
      if (obj[key] && typeof obj[key] === 'object' && !Array.isArray(obj[key])) {
        containers.push(obj[key] as Record<string, unknown>);
      }
    }
    for (const c of containers) {
      inspectCall(c.tool_name ?? c.toolName ?? c.name, c.args ?? c.arguments ?? c.input ?? c.rawInput);
      const calls = (c.tool_calls ?? c.toolCalls) as unknown;
      if (Array.isArray(calls)) {
        for (const tc of calls) {
          if (tc && typeof tc === 'object') {
            const tco = tc as Record<string, unknown>;
            const fn = (tco.function ?? {}) as Record<string, unknown>;
            inspectCall(
              tco.name ?? tco.tool_name ?? tco.toolName ?? fn.name,
              tco.args ?? tco.arguments ?? tco.input ?? fn.arguments
            );
          }
        }
      }
    }
    return out;
  };

  const lines = jsonlText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i].trim();
    if (!rawLine || !rawLine.includes(safeRel)) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawLine) as Record<string, unknown>;
    } catch {
      continue;
    }

    for (const call of extractToolCallsFromEntry(parsed, i)) {
      const p = String(call.args.Path ?? call.args.path ?? '').replace(/\\/g, '/');
      if (!p.endsWith(targetSuffix) && p !== safeRel) continue;
      const meta = normalizeArtifactMetadata(call.args.ArtifactMetadata ?? call.args.artifactMetadata);

      if (call.toolName === 'write_file') {
        const content = typeof call.args.Content === 'string' ? call.args.Content : String(call.args.content ?? '');
        const append = Boolean(call.args.Append ?? call.args.append);
        currentContent = append && hasState ? currentContent + content : content;
        hasState = true;
        const ver = revisions.length + 1;
        revisions.push({
          version: ver,
          label: `v${ver}`,
          stepIndex: call.stepIndex,
          createdAt: call.ts,
          content: currentContent,
          ...(meta?.summary ? { summary: meta.summary } : {}),
          ...(meta?.requestFeedback !== undefined ? { requestFeedback: meta.requestFeedback } : {}),
          toolName: 'write_file',
        });
      } else if (call.toolName === 'edit_file') {
        let next = currentContent;
        const edits = Array.isArray(call.args.Edits)
          ? (call.args.Edits as Array<Record<string, unknown>>)
          : call.args.Target !== undefined
            ? [{ Target: call.args.Target, Replacement: call.args.Replacement }]
            : [];
        if (edits.length === 0) continue;
        for (const ed of edits) {
          const target = typeof ed.Target === 'string' ? ed.Target : '';
          const replacement = typeof ed.Replacement === 'string' ? ed.Replacement : '';
          if (target && next.includes(target)) {
            next = next.split(target).join(replacement);
          }
        }
        currentContent = next;
        hasState = true;
        const ver = revisions.length + 1;
        revisions.push({
          version: ver,
          label: `v${ver}`,
          stepIndex: call.stepIndex,
          createdAt: call.ts,
          content: currentContent,
          ...(meta?.summary ? { summary: meta.summary } : {}),
          ...(meta?.requestFeedback !== undefined ? { requestFeedback: meta.requestFeedback } : {}),
          toolName: 'edit_file',
        });
      }
    }
  }

  if (diskContent !== null) {
    const last = revisions[revisions.length - 1];
    if (!last || last.content !== diskContent) {
      const ver = revisions.length + 1;
      revisions.push({
        version: ver,
        label: `v${ver}`,
        createdAt: diskUpdatedAt || new Date().toISOString(),
        content: diskContent,
        ...(diskMeta?.summary ? { summary: diskMeta.summary } : {}),
        ...(diskMeta?.requestFeedback !== undefined ? { requestFeedback: diskMeta.requestFeedback } : {}),
        toolName: revisions.length === 0 ? 'disk' : 'edit_file',
      });
    }
  }

  return revisions;
}

export async function getSessionArtifactRevisions(
  executor: HostExecutor,
  host: HostConfig,
  rawId: string,
  name: string,
  localHomeDir: string,
  opts?: { appDataDir?: string }
): Promise<ArtifactRevision[]> {
  const safeRel = resolveSafeArtifactRelPath(name);
  if (!isValidAnnotationRawId(rawId) || !safeRel) return [];

  if (host.kind === 'local') {
    const baseDir = resolveLocalBrainDir(localHomeDir, rawId, opts?.appDataDir);
    if (!baseDir) return [];
    const logsDir = path.join(baseDir, '.system_generated', 'logs');
    const transcriptPath = fs.existsSync(path.join(logsDir, 'transcript_full.jsonl'))
      ? path.join(logsDir, 'transcript_full.jsonl')
      : path.join(logsDir, 'transcript.jsonl');
    const jsonl = fs.existsSync(transcriptPath) ? fs.readFileSync(transcriptPath, 'utf8') : '';

    let diskContent: string | null = null;
    let diskUpdatedAt: string | undefined;
    let diskMeta: ArtifactMetadata | undefined;
    const artFile = path.join(baseDir, safeRel);
    if (fs.existsSync(artFile) && !BINARY_ARTIFACT_EXTS.has(path.extname(safeRel).toLowerCase())) {
      try {
        const realBase = fs.realpathSync(baseDir);
        const realArt = fs.realpathSync(artFile);
        if (isWithinDir(realArt, realBase)) {
          diskContent = fs.readFileSync(realArt, 'utf8');
          diskUpdatedAt = fs.statSync(realArt).mtime.toISOString();
          if (fs.existsSync(`${artFile}.metadata.json`)) {
            diskMeta = normalizeArtifactMetadata(JSON.parse(fs.readFileSync(`${artFile}.metadata.json`, 'utf8')));
          }
        }
      } catch {
        // ignore
      }
    }
    return replayArtifactRevisionsFromJsonl(jsonl, rawId, safeRel, diskContent, diskUpdatedAt, diskMeta);
  }

  const profiles = opts?.appDataDir
    ? [opts.appDataDir, ...DSH_ARTIFACT_DIRS.filter((p) => p !== opts.appDataDir)]
    : [...DSH_ARTIFACT_DIRS];
  const script = `
const fs = require('fs');
const path = require('path');
const os = require('os');
const profiles = ${JSON.stringify(profiles)};
const rawId = ${JSON.stringify(rawId)};
const rel = ${JSON.stringify(safeRel)};
let baseDir = null;
for (const p of profiles) {
  const cand = path.join(os.homedir(), '.dsh', p, rawId);
  if (fs.existsSync(cand)) { baseDir = cand; break; }
}
if (!baseDir) { process.stdout.write('{}'); process.exit(0); }
const logsDir = path.join(baseDir, '.system_generated', 'logs');
const tp = fs.existsSync(path.join(logsDir, 'transcript_full.jsonl')) ? path.join(logsDir, 'transcript_full.jsonl') : path.join(logsDir, 'transcript.jsonl');
let lines = [];
if (fs.existsSync(tp)) {
  lines = fs.readFileSync(tp, 'utf8').split(/\\r?\\n/).filter((l) => l.includes(rel));
}
let diskContent = null;
let diskUpdatedAt;
let rawMeta;
const fp = path.join(baseDir, rel);
if (fs.existsSync(fp)) {
  try {
    const rb = fs.realpathSync(baseDir);
    const rf = fs.realpathSync(fp);
    if (rf.startsWith(rb + '/')) {
      diskContent = fs.readFileSync(rf, 'utf8');
      diskUpdatedAt = fs.statSync(rf).mtime.toISOString();
      if (fs.existsSync(fp + '.metadata.json')) rawMeta = JSON.parse(fs.readFileSync(fp + '.metadata.json', 'utf8'));
    }
  } catch {}
}
process.stdout.write(JSON.stringify({ jsonl: lines.join('\\n'), diskContent, diskUpdatedAt, rawMeta }));
`;
  try {
    const { stdout } = await executor.runShell(
      host,
      'export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"; node -',
      { stdin: script, timeoutMs: 12000, maxBuffer: 16 * 1024 * 1024 }
    );
    const parsed = JSON.parse(stdout || '{}') as {
      jsonl?: string;
      diskContent?: string | null;
      diskUpdatedAt?: string;
      rawMeta?: unknown;
    };
    return replayArtifactRevisionsFromJsonl(
      parsed.jsonl ?? '',
      rawId,
      safeRel,
      parsed.diskContent ?? null,
      parsed.diskUpdatedAt,
      normalizeArtifactMetadata(parsed.rawMeta)
    );
  } catch {
    return [];
  }
}

// ==================== UPLOADS (20MB) & VOICE DICTATION ====================

export interface ParsedMultipartField {
  name: string;
  filename?: string;
  contentType?: string;
  data: Buffer;
}

export async function readRawRequestBuffer(req: http.IncomingMessage, maxBytes = MAX_UPLOAD_BYTES + 512 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(httpError(413, `Upload exceeds ${Math.round(maxBytes / (1024 * 1024))}MB limit`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export function parseMultipartFormData(body: Buffer, contentTypeHeader: string): ParsedMultipartField[] {
  const m = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentTypeHeader);
  const boundary = m?.[1] || m?.[2];
  if (!boundary) {
    throw httpError(400, 'Missing multipart/form-data boundary');
  }
  const delimiter = Buffer.from(`--${boundary}`);
  const crlfCrlf = Buffer.from('\r\n\r\n');
  const fields: ParsedMultipartField[] = [];

  let pos = body.indexOf(delimiter);
  while (pos !== -1) {
    pos += delimiter.length;
    if (body.subarray(pos, pos + 2).equals(Buffer.from('--'))) break;
    if (body.subarray(pos, pos + 2).equals(Buffer.from('\r\n'))) pos += 2;

    const nextBoundary = body.indexOf(delimiter, pos);
    if (nextBoundary === -1) break;

    let partEnd = nextBoundary;
    if (partEnd >= 2 && body[partEnd - 2] === 0x0d && body[partEnd - 1] === 0x0a) {
      partEnd -= 2;
    }

    const headerEnd = body.indexOf(crlfCrlf, pos);
    if (headerEnd !== -1 && headerEnd < partEnd) {
      const headerStr = body.subarray(pos, headerEnd).toString('utf8');
      const content = body.subarray(headerEnd + 4, partEnd);
      const dispMatch = /Content-Disposition:\s*form-data;([^\r\n]+)/i.exec(headerStr);
      const nameMatch = dispMatch ? /\bname="([^"]+)"/i.exec(dispMatch[1]) : null;
      const fileMatch = dispMatch ? /\bfilename="([^"]*)"/i.exec(dispMatch[1]) : null;
      const ctMatch = /Content-Type:\s*([^\r\n]+)/i.exec(headerStr);
      if (nameMatch?.[1]) {
        fields.push({
          name: nameMatch[1],
          ...(fileMatch ? { filename: fileMatch[1] } : {}),
          ...(ctMatch ? { contentType: ctMatch[1].trim() } : {}),
          data: content,
        });
      }
    }
    pos = nextBoundary;
  }
  return fields;
}

export async function saveUploadedAttachment(params: {
  executor: HostExecutor;
  host: HostConfig;
  name: string;
  mimeType: string;
  buffer: Buffer;
  rawSessionId?: string;
  localHomeDir: string;
  dataDir: string;
}): Promise<FileAttachment> {
  if (params.buffer.length > MAX_UPLOAD_BYTES) {
    throw httpError(413, 'Attachment exceeds 20MB limit');
  }
  const safeBase =
    path.posix
      .basename(params.name || 'attachment.bin')
      .replace(/[^\p{L}\p{N}._ -]/gu, '_')
      .trim() || 'attachment.bin';
  const uniqueName = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}-${safeBase}`;
  const mimeType = params.mimeType || getMimeTypeForPath(safeBase);

  let savedPath: string;
  if (params.host.kind === 'local') {
    const uploadDir =
      params.rawSessionId && isValidAnnotationRawId(params.rawSessionId)
        ? path.join(params.localHomeDir, '.dsh', 'uploads', params.rawSessionId)
        : path.join(params.dataDir, 'uploads');
    fs.mkdirSync(uploadDir, { recursive: true, mode: 0o700 });
    savedPath = path.join(uploadDir, uniqueName);
    fs.writeFileSync(savedPath, params.buffer, { mode: 0o600 });
  } else {
    const remoteHome = await params.executor.resolveRemoteHome(params.host);
    const remoteDir =
      params.rawSessionId && isValidAnnotationRawId(params.rawSessionId)
        ? path.posix.join(remoteHome, '.dsh', 'uploads', params.rawSessionId)
        : path.posix.join(remoteHome, '.dsh', 'uploads');
    savedPath = path.posix.join(remoteDir, uniqueName);
    const script = `
const fs = require('fs');
const path = require('path');
const fp = ${JSON.stringify(savedPath)};
fs.mkdirSync(path.dirname(fp), { recursive: true, mode: 0o700 });
fs.writeFileSync(fp, Buffer.from(${JSON.stringify(params.buffer.toString('base64'))}, 'base64'), { mode: 0o600 });
`;
    await params.executor.runShell(
      params.host,
      'export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"; node -',
      { stdin: script, timeoutMs: 20000 }
    );
  }

  const isText =
    mimeType.startsWith('text/') ||
    mimeType.includes('json') ||
    mimeType.includes('xml') ||
    TEXT_FILE_EXTS.has(path.extname(safeBase).toLowerCase());
  const textContent =
    isText && params.buffer.length <= 256 * 1024 && !params.buffer.subarray(0, 1024).includes(0)
      ? params.buffer.toString('utf8')
      : undefined;

  return {
    name: safeBase,
    path: savedPath,
    mimeType,
    size: params.buffer.length,
    ...(textContent !== undefined ? { textContent } : {}),
  };
}

export async function transcribeDictationAudio(params: {
  executor: HostExecutor;
  host: HostConfig;
  audioBuffer: Buffer;
  mimeType?: string;
  lang?: string;
  dshGateway?: DshGatewayManager;
  sessionId?: string;
}): Promise<{ text: string; language?: string; provider: string }> {
  if (params.audioBuffer.length === 0) {
    return { text: '', language: params.lang, provider: 'empty' };
  }
  if (params.audioBuffer.length > MAX_UPLOAD_BYTES) {
    throw httpError(413, 'Audio recording exceeds 20MB limit');
  }

  const ext = params.mimeType?.includes('mp4') || params.mimeType?.includes('m4a')
    ? '.m4a'
    : params.mimeType?.includes('wav')
      ? '.wav'
      : params.mimeType?.includes('ogg')
        ? '.ogg'
        : '.webm';
  const tmpAudio = path.join(os.tmpdir(), `endlink-dictation-${process.pid}-${Date.now()}${ext}`);
  fs.writeFileSync(tmpAudio, params.audioBuffer, { mode: 0o600 });

  try {
    // 0. Prefer DSH native `speech/transcribe` when the connected host exposes it.
    if (params.dshGateway && params.dshGateway.isHostConnected(params.host.id)) {
      try {
        const rpc = await params.dshGateway.getRpcClient(params.host.id);
        const res = await rpc.callRequest<{
          text?: string;
          audioSeconds?: number;
          inferenceSeconds?: number;
        }>('speech/transcribe', {
          audioBase64: params.audioBuffer.toString('base64'),
          ...(params.lang ? { language: params.lang } : {}),
        });
        if (res.ok && res.value && typeof res.value.text === 'string') {
          return { text: res.value.text, language: params.lang, provider: 'dsh-speech' };
        }
      } catch {
        // fall back to local STT providers
      }
    }

    // 1. Try custom STT command hook if user configured ENDLINK_STT_COMMAND (legacy AGY alias kept)
    const sttCommand = process.env.ENDLINK_STT_COMMAND || process.env.AGY_STT_COMMAND;
    if (sttCommand) {
      const { stdout } = await params.executor.runShell(
        params.host.kind === 'local'
          ? params.host
          : { id: 'local', name: 'local', kind: 'local', platform: os.platform() === 'darwin' ? 'darwin' : 'linux', defaultWorkspaces: ['/tmp'] },
        `${sttCommand} ${shellQuote(tmpAudio)}`,
        { timeoutMs: 35000 }
      );
      return { text: stdout.trim(), language: params.lang, provider: 'custom_command' };
    }

    // 2. Try local whisper-cli / mlx_whisper / whisper if installed
    const localExecHost: HostConfig = {
      id: 'local',
      name: 'local',
      kind: 'local',
      platform: os.platform() === 'darwin' ? 'darwin' : 'linux',
      defaultWorkspaces: [os.tmpdir()],
    };
    const langFlag = params.lang ? `--language ${shellQuote(params.lang.split('-')[0])}` : '';
    const sttProbe = `
if command -v mlx_whisper >/dev/null 2>&1; then
  mlx_whisper ${shellQuote(tmpAudio)} --output-format txt --output-dir ${shellQuote(os.tmpdir())} ${langFlag} >/dev/null 2>&1 && cat ${shellQuote(tmpAudio.replace(/\.[^.]+$/, '.txt'))}
elif command -v whisper-cli >/dev/null 2>&1; then
  whisper-cli -np -nt -f ${shellQuote(tmpAudio)} 2>/dev/null
elif command -v whisper >/dev/null 2>&1; then
  whisper ${shellQuote(tmpAudio)} --model base --output_format txt --output_dir ${shellQuote(os.tmpdir())} ${langFlag} >/dev/null 2>&1 && cat ${shellQuote(tmpAudio.replace(/\.[^.]+$/, '.txt'))}
else
  exit 127
fi
`;
    try {
      const { stdout } = await params.executor.runShell(localExecHost, sttProbe, { timeoutMs: 40000 });
      const txtOut = tmpAudio.replace(/\.[^.]+$/, '.txt');
      if (fs.existsSync(txtOut)) fs.rmSync(txtOut, { force: true });
      return { text: stdout.trim(), language: params.lang, provider: 'whisper' };
    } catch {
            // Local STT binary unavailable
    }

    return {
      text: '',
      language: params.lang,
      provider: 'unavailable',
    };
  } finally {
    try {
      if (fs.existsSync(tmpAudio)) fs.rmSync(tmpAudio, { force: true });
    } catch {
      // ignore
    }
  }
}

// ==================== AGENT BACKGROUND TASKS & TIMERS (WB-TASK-01) ====================

const bgTaskStateOverrides = new Map<
  string,
  { status?: BgTaskItem['status']; appendedInput?: string[]; finishedAt?: string }
>();

export async function inspectSessionBgTasks(params: {
  executor: HostExecutor;
  host: HostConfig;
  sessionId: string;
  rawId: string;
  localHomeDir: string;
  appDataDir?: string;
  acpTasks?: BgTaskItem[];
}): Promise<BgTaskItem[]> {
  const byId = new Map<string, BgTaskItem>();
  for (const t of params.acpTasks ?? []) {
    byId.set(t.id, { ...t });
  }

  if (isValidAnnotationRawId(params.rawId)) {
    const profiles = params.appDataDir
      ? [params.appDataDir, ...DSH_ARTIFACT_DIRS.filter((p) => p !== params.appDataDir)]
      : [...DSH_ARTIFACT_DIRS];

    const script = `
const fs = require('fs');
const path = require('path');
const os = require('os');
const home = ${params.host.kind === 'local' ? JSON.stringify(params.localHomeDir) : 'os.homedir()'};
const profiles = ${JSON.stringify(profiles)};
const rawId = ${JSON.stringify(params.rawId)};
let baseDir = null;
for (const p of profiles) {
  const cand = path.join(home, '.dsh', p, rawId);
  if (fs.existsSync(cand)) { baseDir = cand; break; }
}
if (!baseDir) { process.stdout.write(JSON.stringify({ logs: [], transcriptLines: [] })); process.exit(0); }
const tasksDir = path.join(baseDir, '.system_generated', 'tasks');
const logs = [];
if (fs.existsSync(tasksDir)) {
  try {
    for (const ent of fs.readdirSync(tasksDir, { withFileTypes: true })) {
      if (!ent.isFile() || (!ent.name.endsWith('.log') && !ent.name.endsWith('.txt'))) continue;
      const fp = path.join(tasksDir, ent.name);
      const st = fs.statSync(fp);
      const readLen = Math.min(st.size, 4096);
      const buf = Buffer.alloc(readLen);
      const fd = fs.openSync(fp, 'r');
      if (readLen > 0) fs.readSync(fd, buf, 0, readLen, Math.max(0, st.size - readLen));
      fs.closeSync(fd);
      const id = ent.name.replace(/\\.(log|txt)$/i, '');
      let meta = null;
      if (fs.existsSync(path.join(tasksDir, id + '.json'))) {
        try { meta = JSON.parse(fs.readFileSync(path.join(tasksDir, id + '.json'), 'utf8')); } catch {}
      }
      const hasFifo = fs.existsSync(path.join(tasksDir, id + '.in')) || fs.existsSync(path.join(tasksDir, id + '.fifo'));
      logs.push({
        id,
        logPath: fp,
        logTail: buf.toString('utf8'),
        startedAt: st.birthtime ? st.birthtime.toISOString() : st.mtime.toISOString(),
        updatedAt: st.mtime.toISOString(),
        meta,
        hasFifo,
      });
    }
  } catch {}
}
const transcriptPath = path.join(baseDir, '.system_generated', 'logs', 'transcript.jsonl');
let transcriptLines = [];
if (fs.existsSync(transcriptPath)) {
  try {
    transcriptLines = fs.readFileSync(transcriptPath, 'utf8').split(/\\r?\\n/).filter((l) => l.includes('schedule') || l.includes('manage_task') || l.includes('IsDaemon') || l.includes('task-'));
  } catch {}
}
process.stdout.write(JSON.stringify({ logs, transcriptLines }));
`;
    try {
      const cmd =
        params.host.kind === 'local'
          ? 'node -'
          : 'export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"; node -';
      const { stdout } = await params.executor.runShell(params.host, cmd, { stdin: script, timeoutMs: 8000 });
      const parsed = JSON.parse(stdout || '{}') as {
        logs?: Array<{
          id: string;
          logPath: string;
          logTail: string;
          startedAt: string;
          updatedAt: string;
          meta?: Record<string, unknown> | null;
          hasFifo?: boolean;
        }>;
        transcriptLines?: string[];
      };

      const killedTaskIds = new Set<string>();
      for (const line of parsed.transcriptLines ?? []) {
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line) as Record<string, unknown>;
          const rawStr = JSON.stringify(obj);
          const killM = /"Action"\s*:\s*"kill"[^}]*"TaskId"\s*:\s*"([^"]+)"/.exec(rawStr) ||
            /"TaskId"\s*:\s*"([^"]+)"[^}]*"Action"\s*:\s*"kill"/.exec(rawStr);
          if (killM?.[1]) killedTaskIds.add(killM[1]);

          if (rawStr.includes('DurationSeconds') || rawStr.includes('CronExpression')) {
            const durM = /"DurationSeconds"\s*:\s*(\d+)/.exec(rawStr);
            const cronM = /"CronExpression"\s*:\s*"([^"]+)"/.exec(rawStr);
            const promptM = /"Prompt"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(rawStr);
            const daemonM = /"IsDaemon"\s*:\s*(true|false)/.exec(rawStr);
            const ts = (typeof obj.timestamp === 'string' && obj.timestamp) || new Date().toISOString();
            const schedId = `sched-${typeof obj.step_index === 'number' ? obj.step_index : byId.size + 1}`;
            if (!byId.has(schedId) && (durM || cronM)) {
              const dur = durM ? Number.parseInt(durM[1], 10) : undefined;
              const elapsedSec = Math.max(0, Math.round((Date.now() - Date.parse(ts)) / 1000));
              const remainingSec = dur !== undefined ? Math.max(0, dur - elapsedSec) : undefined;
              byId.set(schedId, {
                id: schedId,
                sessionId: params.sessionId,
                hostId: params.host.id,
                kind: cronM ? 'cron' : 'timer',
                title: promptM ? promptM[1].slice(0, 80) : cronM ? `Cron ${cronM[1]}` : 'Scheduled timer',
                status: killedTaskIds.has(schedId)
                  ? 'killed'
                  : remainingSec === 0 && !cronM
                    ? 'done'
                    : 'running',
                isDaemon: daemonM?.[1] === 'true',
                startedAt: ts,
                ...(dur !== undefined ? { durationSeconds: dur } : {}),
                ...(remainingSec !== undefined ? { remainingSec } : {}),
                ...(cronM ? { cronExpression: cronM[1] } : {}),
              });
            }
          }
        } catch {
          // ignore
        }
      }

      for (const lg of parsed.logs ?? []) {
        const existing = byId.get(lg.id);
        const pid = typeof lg.meta?.pid === 'number' ? lg.meta.pid : undefined;
        const isDaemon = Boolean(lg.meta?.isDaemon ?? existing?.isDaemon);
        const rawStatus =
          killedTaskIds.has(lg.id)
            ? 'killed'
            : typeof lg.meta?.status === 'string'
              ? (lg.meta.status as BgTaskItem['status'])
              : existing?.status ?? 'running';
        byId.set(lg.id, {
          id: lg.id,
          sessionId: params.sessionId,
          hostId: params.host.id,
          kind: existing?.kind ?? (isDaemon ? 'daemon' : 'command'),
          title: existing?.title ?? (typeof lg.meta?.title === 'string' ? lg.meta.title : lg.id),
          command: existing?.command ?? (typeof lg.meta?.command === 'string' ? lg.meta.command : undefined),
          status: rawStatus,
          ...(pid ? { pid } : {}),
          isDaemon,
          startedAt: existing?.startedAt || lg.startedAt,
          logPath: lg.logPath,
          logTail: lg.logTail || existing?.logTail,
          canSendInput: Boolean(lg.hasFifo),
        });
      }
    } catch {
      // ignore
    }
  }

  for (const [id, task] of byId.entries()) {
    const ov = bgTaskStateOverrides.get(`${params.sessionId}:${id}`);
    if (ov?.status) task.status = ov.status;
    if (ov?.finishedAt) task.finishedAt = ov.finishedAt;
    if (ov?.appendedInput?.length) {
      task.logTail = [task.logTail || '', ...ov.appendedInput.map((s) => `> ${s}`)].filter(Boolean).join('\n');
    }
  }

  return Array.from(byId.values());
}

export async function sendSessionBgTaskInput(params: {
  executor: HostExecutor;
  host: HostConfig;
  sessionId: string;
  rawId: string;
  taskId: string;
  input: string;
  localHomeDir: string;
  appDataDir?: string;
}): Promise<{ ok: boolean; deliveredVia: 'fifo' | 'queued' }> {
  const tasks = await inspectSessionBgTasks({
    executor: params.executor,
    host: params.host,
    sessionId: params.sessionId,
    rawId: params.rawId,
    localHomeDir: params.localHomeDir,
    appDataDir: params.appDataDir,
  });
  const target = tasks.find((t) => t.id === params.taskId);
  if (target?.logPath) {
    const dir = path.posix.dirname(target.logPath);
    for (const ext of ['.in', '.fifo']) {
      const fifoPath = path.posix.join(dir, `${params.taskId}${ext}`);
      try {
        if (params.host.kind === 'local' && fs.existsSync(fifoPath)) {
          fs.appendFileSync(fifoPath, params.input);
          return { ok: true, deliveredVia: 'fifo' };
        }
        if (params.host.kind === 'ssh') {
          await params.executor.runShell(
            params.host,
            `if [ -p ${shellQuote(fifoPath)} ] || [ -f ${shellQuote(fifoPath)} ]; then printf '%s' ${shellQuote(params.input)} >> ${shellQuote(fifoPath)}; else exit 2; fi`,
            { timeoutMs: 5000 }
          );
          return { ok: true, deliveredVia: 'fifo' };
        }
      } catch {
        // try next
      }
    }
  }

  const key = `${params.sessionId}:${params.taskId}`;
  const prev = bgTaskStateOverrides.get(key) ?? {};
  bgTaskStateOverrides.set(key, {
    ...prev,
    appendedInput: [...(prev.appendedInput ?? []), params.input],
  });
  return { ok: true, deliveredVia: 'queued' };
}

export async function killSessionBgTask(params: {
  executor: HostExecutor;
  host: HostConfig;
  sessionId: string;
  rawId: string;
  taskId: string;
  localHomeDir: string;
  appDataDir?: string;
}): Promise<{ ok: true }> {
  const tasks = await inspectSessionBgTasks({
    executor: params.executor,
    host: params.host,
    sessionId: params.sessionId,
    rawId: params.rawId,
    localHomeDir: params.localHomeDir,
    appDataDir: params.appDataDir,
  });
  const target = tasks.find((t) => t.id === params.taskId);
  if (target?.pid && Number.isInteger(target.pid) && target.pid > 1) {
    if (params.host.kind === 'local') {
      try {
        process.kill(target.pid, 'SIGTERM');
      } catch {
        // already exited
      }
    } else {
      await params.executor
        .runShell(params.host, `kill -TERM ${target.pid} 2>/dev/null || true`, { timeoutMs: 5000 })
        .catch(() => undefined);
    }
  }
  const key = `${params.sessionId}:${params.taskId}`;
  bgTaskStateOverrides.set(key, {
    ...(bgTaskStateOverrides.get(key) ?? {}),
    status: 'killed',
    finishedAt: new Date().toISOString(),
  });
  return { ok: true };
}

// ==================== 5-TIER CUSTOMIZATIONS (Skills / Rules / Subagents / Hooks / Workflows / Sidecars) ====================

export type CustomizationKind = 'skills' | 'rules' | 'workflows' | 'agents';
export type CustomizationItem = SkillItem | RuleItem | WorkflowItem | CustomAgentItem;

function validateCustomizationName(name: string): string {
  const cleaned = name.trim().replace(/\.(md|py)$/i, '');
  if (!cleaned || !/^[a-zA-Z0-9._+-]+$/.test(cleaned) || cleaned === '.' || cleaned === '..') {
    throw httpError(400, `Invalid customization name: ${name}`);
  }
  return cleaned;
}

export async function listCustomizations(
  executor: HostExecutor,
  host: HostConfig,
  kind: CustomizationKind,
  workspace?: string,
  localHomeDir = os.homedir()
): Promise<CustomizationItem[]> {
  let validatedWs = '';
  if (workspace && workspace.trim()) {
    try {
      validatedWs = await resolveAllowedWorkspaceAsync(executor, host, workspace, [], localHomeDir);
    } catch {
      validatedWs = '';
    }
  }

  const scanScript = `
const fs = require('fs');
const path = require('path');
const os = require('os');
const kind = ${JSON.stringify(kind)};
const ws = ${JSON.stringify(validatedWs)};
const home = ${host.kind === 'local' ? JSON.stringify(localHomeDir) : 'os.homedir()'};
const items = [];
const seenPaths = new Set();

function readSafe(p) { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } }
function readJson(p) { try { return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null; } catch { return null; } }

function parseFrontmatter(c) {
  const m = /^---\\r?\\n([\\s\\S]*?)\\r?\\n---\\r?\\n?([\\s\\S]*)$/.exec(c);
  if (!m) {
    const h = /^#\\s+(.+)$/m.exec(c);
    return { meta: {}, body: c, heading: h ? h[1].trim() : undefined };
  }
  const fm = m[1];
  const body = m[2] || '';
  const meta = {};
  for (const line of fm.split(/\\r?\\n/)) {
    const kv = /^([a-zA-Z0-9_-]+):\\s*(.*)$/.exec(line.trim());
    if (!kv) continue;
    const k = kv[1];
    let v = kv[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    } else if (v.startsWith('[') && v.endsWith(']')) {
      v = v.slice(1, -1).split(',').map((s) => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
    } else if (v === 'true') v = true;
    else if (v === 'false') v = false;
    meta[k] = v;
  }
  const h = /^#\\s+(.+)$/m.exec(body);
  return { meta, body, heading: h ? h[1].trim() : undefined };
}

function readExcludedSet(dir, jsonName) {
  const cfg = readJson(path.join(dir, jsonName));
  if (!cfg || typeof cfg !== 'object') return new Set();
  const exc = Array.isArray(cfg.exclude) ? cfg.exclude.map(String) : [];
  return new Set(exc);
}

function getWorkspaceChain(targetWs) {
  if (!targetWs) return [];
  const chain = [];
  let cur = path.resolve(targetWs);
  const stopAt = path.resolve(home);
  while (cur && cur !== path.dirname(cur)) {
    chain.unshift(cur);
    if (cur === stopAt) break;
    cur = path.dirname(cur);
  }
  return chain;
}

const wsFolders = ['.agents', '.agent', '_agents', '_agent'];

if (kind === 'skills') {
  function scanSkillsDir(dir, scope, extra = {}) {
    if (!dir || !fs.existsSync(dir)) return;
    const excluded = readExcludedSet(path.dirname(dir), 'skills.json');
    const excludedLocal = readExcludedSet(dir, 'skills.json');
    try {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const skillRoot = path.join(dir, ent.name);
        const md = path.join(skillRoot, 'SKILL.md');
        if (!fs.existsSync(md) || seenPaths.has(md)) continue;
        seenPaths.add(md);
        const content = readSafe(md);
        const { meta, heading } = parseFrontmatter(content);
        const companionFiles = [];
        for (const sub of ['scripts', 'references', 'resources', 'examples']) {
          const sd = path.join(skillRoot, sub);
          if (fs.existsSync(sd)) {
            try {
              for (const f of fs.readdirSync(sd)) companionFiles.push(sub + '/' + f);
            } catch {}
          }
        }
        const enabled = !excluded.has(ent.name) && !excludedLocal.has(ent.name);
        items.push({
          id: (extra.originScope || scope) + ':' + ent.name,
          name: ent.name,
          scope,
          originScope: extra.originScope || scope,
          ...(extra.isBuiltin ? { isBuiltin: true } : {}),
          ...(extra.isCrossAgent ? { isCrossAgent: true } : {}),
          path: md,
          description: typeof meta.description === 'string' ? meta.description : heading,
          ...(typeof (meta['argument-hint'] || meta['input-hint'] || meta.inputHint) === 'string'
            ? { inputHint: String(meta['argument-hint'] || meta['input-hint'] || meta.inputHint) }
            : {}),
          ...(meta['disable-slash-command'] === true || meta.disableSlashCommand === true
            ? { disableSlashCommand: true }
            : {}),
          ...(companionFiles.length ? { companionFiles } : {}),
          content: content.slice(0, 64000),
          enabled,
        });
      }
    } catch {}
  }

  scanSkillsDir(path.join(home, '.dsh', 'config', 'skills'), 'global', { originScope: 'global' });
  scanSkillsDir(path.join(home, '.agents', 'skills'), 'global', { originScope: 'cross-agent', isCrossAgent: true });
  scanSkillsDir(path.join(home, '.dsh', 'skills'), 'global', { originScope: 'global' });
  scanSkillsDir(path.join(home, '.dsh', 'builtin-skills'), 'plugin', { originScope: 'builtin', isBuiltin: true });

  for (const wDir of getWorkspaceChain(ws)) {
    for (const wf of wsFolders) {
      scanSkillsDir(path.join(wDir, wf, 'skills'), 'workspace', { originScope: 'workspace' });
      const wpRoot = path.join(wDir, wf, 'plugins');
      if (fs.existsSync(wpRoot)) {
        try {
          for (const p of fs.readdirSync(wpRoot, { withFileTypes: true })) {
            if (p.isDirectory()) scanSkillsDir(path.join(wpRoot, p.name, 'skills'), 'plugin', { originScope: 'plugin' });
          }
        } catch {}
      }
    }
  }
  for (const pRoot of [path.join(home, '.dsh', 'plugins'), path.join(home, '.dsh', 'plugin-packages')]) {
    if (fs.existsSync(pRoot)) {
      try {
        for (const pEnt of fs.readdirSync(pRoot, { withFileTypes: true })) {
          if (pEnt.isDirectory()) scanSkillsDir(path.join(pRoot, pEnt.name, 'skills'), 'plugin', { originScope: 'plugin' });
        }
      } catch {}
    }
  }
} else if (kind === 'rules') {
  function pushRuleFile(fp, name, scope, tier, originScope, excludedSet) {
    if (!fs.existsSync(fp) || seenPaths.has(fp)) return;
    seenPaths.add(fp);
    let st;
    try { st = fs.statSync(fp); } catch { return; }
    if (!st.isFile()) return;
    const content = readSafe(fp);
    const { meta, heading } = parseFrontmatter(content);
    const trigger = ['always_on', 'model_decision', 'glob', 'manual'].includes(meta.trigger) ? meta.trigger : 'always_on';
    const globs = Array.isArray(meta.globs) ? meta.globs : typeof meta.globs === 'string' && meta.globs ? meta.globs.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
    const sizeBytes = st.size;
    const estTokens = Math.ceil(sizeBytes / 4);
    items.push({
      id: originScope + ':' + name + ':' + items.length,
      name,
      scope,
      originScope,
      tier,
      trigger,
      ...(globs ? { globs } : {}),
      sizeBytes,
      estTokens,
      ...(sizeBytes > 24 * 1024 ? { overCapWarning: true } : {}),
      path: fp,
      description: typeof meta.description === 'string' ? meta.description : heading,
      content: content.slice(0, 64000),
      enabled: !(excludedSet && excludedSet.has(name)),
    });
  }
  function scanRuleDir(dir, scope, tier, originScope) {
    if (!dir || !fs.existsSync(dir)) return;
    const exc = readExcludedSet(path.dirname(dir), 'rules.json');
    const exc2 = readExcludedSet(dir, 'rules.json');
    const mergedExc = new Set([...exc, ...exc2]);
    try {
      const ents = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of ents) {
        if (!ent.isFile() || !ent.name.endsWith('.md')) continue;
        pushRuleFile(path.join(dir, ent.name), ent.name.slice(0, -3), scope, tier, originScope, mergedExc);
      }
    } catch {}
  }

  // Tier 1: Global GEMINI.md, AGENTS.md & ~/.dsh/config/rules/*.md
  const globalExc = readExcludedSet(path.join(home, '.dsh', 'config'), 'rules.json');
  pushRuleFile(path.join(home, '.dsh', 'GEMINI.md'), 'GEMINI', 'global', 1, 'global', globalExc);
  pushRuleFile(path.join(home, '.dsh', 'AGENTS.md'), 'AGENTS', 'global', 1, 'global', globalExc);
  pushRuleFile(path.join(home, '.dsh', 'config', 'GEMINI.md'), 'GEMINI', 'global', 1, 'global', globalExc);
  pushRuleFile(path.join(home, '.dsh', 'config', 'AGENTS.md'), 'AGENTS', 'global', 1, 'global', globalExc);
  scanRuleDir(path.join(home, '.dsh', 'config', 'rules'), 'global', 1, 'global');

  // Tier 2: Plugin rules
  for (const pRoot of [path.join(home, '.dsh', 'plugins'), path.join(home, '.dsh', 'plugin-packages')]) {
    if (fs.existsSync(pRoot)) {
      try {
        for (const pEnt of fs.readdirSync(pRoot, { withFileTypes: true })) {
          if (pEnt.isDirectory()) scanRuleDir(path.join(pRoot, pEnt.name, 'rules'), 'plugin', 2, 'plugin');
        }
      } catch {}
    }
  }

  // Tier 3 & 4: Ancestor GEMINI.md/AGENTS.md (root-to-CWD) & Workspace .agents/rules/*.md
  const chain = getWorkspaceChain(ws);
  for (let i = 0; i < chain.length; i++) {
    const dir = chain[i];
    const isTargetWs = i === chain.length - 1;
    const origin = isTargetWs ? 'workspace' : 'ancestor';
    const wsExc = readExcludedSet(path.join(dir, '.agents'), 'rules.json');
    pushRuleFile(path.join(dir, 'GEMINI.md'), 'GEMINI', 'workspace', 3, origin, wsExc);
    pushRuleFile(path.join(dir, 'AGENTS.md'), 'AGENTS', 'workspace', 3, origin, wsExc);
    for (const wf of wsFolders) {
      scanRuleDir(path.join(dir, wf, 'rules'), 'workspace', 4, origin);
    }
  }

  // Tier 5: Immediate subdirectory .agents/rules/*.md
  if (ws && fs.existsSync(ws)) {
    try {
      for (const ent of fs.readdirSync(ws, { withFileTypes: true })) {
        if (!ent.isDirectory() || ent.name.startsWith('.') || ent.name === 'node_modules') continue;
        for (const wf of ['.agents', '.agent']) {
          scanRuleDir(path.join(ws, ent.name, wf, 'rules'), 'workspace', 5, 'subdirectory');
        }
      }
    } catch {}
  }
} else if (kind === 'agents') {
  function scanAgentDir(dir, scope) {
    if (!dir || !fs.existsSync(dir)) return;
    const exc = new Set([...readExcludedSet(path.dirname(dir), 'agents.json'), ...readExcludedSet(dir, 'agents.json')]);
    try {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!ent.isFile() || !ent.name.endsWith('.md')) continue;
        const fp = path.join(dir, ent.name);
        if (seenPaths.has(fp)) continue;
        seenPaths.add(fp);
        const rawName = ent.name.slice(0, -3);
        const content = readSafe(fp);
        const { meta, body, heading } = parseFrontmatter(content);
        const name = typeof meta.name === 'string' && meta.name ? meta.name : rawName;
        items.push({
          id: scope + ':' + name,
          name,
          scope,
          path: fp,
          description: typeof meta.description === 'string' ? meta.description : heading,
          ...(typeof meta.model === 'string' ? { model: meta.model } : {}),
          subagent: meta.subagent !== false,
          mainAgent: Boolean(meta.mainAgent ?? meta['main-agent']),
          ...(Array.isArray(meta.tools) ? { tools: meta.tools } : {}),
          ...(Array.isArray(meta.skills) ? { skills: meta.skills } : {}),
          ...(Array.isArray(meta.plugins) ? { plugins: meta.plugins } : {}),
          ...(Array.isArray(meta.rules) ? { rules: meta.rules } : {}),
          ...(typeof meta.excludeDefaultComponents === 'boolean' ? { excludeDefaultComponents: meta.excludeDefaultComponents } : {}),
          content: content.slice(0, 64000),
          promptBody: body.trim().slice(0, 32000),
          enabled: !exc.has(name) && !exc.has(rawName),
        });
      }
    } catch {}
  }
  scanAgentDir(path.join(home, '.dsh', 'config', 'agents'), 'global');
  scanAgentDir(path.join(home, '.dsh', 'agents'), 'builtin');
  if (ws) {
    for (const wDir of getWorkspaceChain(ws)) {
      for (const wf of wsFolders) scanAgentDir(path.join(wDir, wf, 'agents'), 'workspace');
    }
  }
  for (const pRoot of [path.join(home, '.dsh', 'plugins'), path.join(home, '.dsh', 'plugin-packages')]) {
    if (fs.existsSync(pRoot)) {
      try {
        for (const p of fs.readdirSync(pRoot, { withFileTypes: true })) {
          if (p.isDirectory()) scanAgentDir(path.join(pRoot, p.name, 'agents'), 'plugin');
        }
      } catch {}
    }
  }
} else if (kind === 'workflows') {
  function scanWorkflowDir(dir, scope) {
    if (!dir || !fs.existsSync(dir)) return;
    try {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const fp = path.join(dir, ent.name);
        if (seenPaths.has(fp)) continue;
        if (ent.isFile() && ent.name.endsWith('.md')) {
          seenPaths.add(fp);
          const name = ent.name.slice(0, -3);
          const content = readSafe(fp);
          const { meta, heading } = parseFrontmatter(content);
          const skillRoot = scope === 'workspace' && ws
            ? path.join(ws, '.agents', 'skills', name, 'SKILL.md')
            : path.join(home, '.dsh', 'config', 'skills', name, 'SKILL.md');
          items.push({
            id: scope + ':' + name,
            name,
            scope,
            path: fp,
            kind: 'markdown',
            legacy: true,
            ...(fs.existsSync(skillRoot) ? { migratedToSkillPath: skillRoot } : {}),
            description: typeof meta.description === 'string' ? meta.description : heading,
            content: content.slice(0, 64000),
            enabled: true,
          });
        } else if (ent.isFile() && ent.name.endsWith('.py')) {
          seenPaths.add(fp);
          const name = ent.name.slice(0, -3);
          const content = readSafe(fp);
          const wfJson = readJson(path.join(dir, name + '.workflow.json')) || readJson(path.join(dir, 'workflow.json'));
          items.push({
            id: scope + ':py:' + name,
            name,
            scope,
            path: fp,
            kind: 'python',
            legacy: false,
            ...(wfJson ? { schema: wfJson } : {}),
            description: (wfJson && wfJson.description) || 'Python run_workflow script',
            content: content.slice(0, 64000),
            enabled: true,
          });
        } else if (ent.isDirectory()) {
          const wfJsonPath = path.join(fp, 'workflow.json');
          const pyFiles = fs.existsSync(fp) ? fs.readdirSync(fp).filter((f) => f.endsWith('.py')) : [];
          if (fs.existsSync(wfJsonPath) || pyFiles.length > 0) {
            const targetPy = pyFiles[0] ? path.join(fp, pyFiles[0]) : wfJsonPath;
            if (seenPaths.has(targetPy)) continue;
            seenPaths.add(targetPy);
            const wfJson = readJson(wfJsonPath);
            const content = readSafe(targetPy);
            items.push({
              id: scope + ':py:' + ent.name,
              name: ent.name,
              scope,
              path: targetPy,
              kind: 'python',
              legacy: false,
              ...(wfJson ? { schema: wfJson } : {}),
              description: (wfJson && wfJson.description) || 'Python run_workflow package',
              content: content.slice(0, 64000),
              enabled: true,
            });
          }
        }
      }
    } catch {}
  }
  scanWorkflowDir(path.join(home, '.dsh', 'config', 'global_workflows'), 'global');
  scanWorkflowDir(path.join(home, '.dsh', 'config', 'workflows'), 'global');
  scanWorkflowDir(path.join(home, '.dsh', 'workflows'), 'global');
  if (ws) {
    for (const wf of wsFolders) scanWorkflowDir(path.join(ws, wf, 'workflows'), 'workspace');
  }
}
process.stdout.write(JSON.stringify(items));
`;

  try {
    const cmd =
      host.kind === 'local'
        ? 'node -'
        : 'export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"; node -';
    const { stdout } = await executor.runShell(host, cmd, {
      stdin: scanScript,
      timeoutMs: 10000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const parsed = JSON.parse(stdout || '[]') as Array<Omit<CustomizationItem, 'hostId'>>;
    return parsed.map((i) => ({ ...i, hostId: host.id }) as CustomizationItem);
  } catch {
    return [];
  }
}

export async function saveCustomization(
  executor: HostExecutor,
  host: HostConfig,
  kind: CustomizationKind,
  input: {
    scope: 'global' | 'workspace';
    workspace?: string;
    name: string;
    content: string;
    enabled?: boolean;
  },
  localHomeDir = os.homedir()
): Promise<CustomizationItem> {
  const safeName = validateCustomizationName(input.name);
  const scope = input.scope === 'workspace' ? 'workspace' : 'global';
  let wsAbs = '';
  if (scope === 'workspace') {
    if (!input.workspace) throw httpError(400, 'Workspace is required for workspace-scoped customization');
    wsAbs = await resolveAllowedWorkspaceAsync(executor, host, input.workspace, [], localHomeDir);
  }

  const script = `
const fs = require('fs');
const path = require('path');
const os = require('os');
const home = ${host.kind === 'local' ? JSON.stringify(localHomeDir) : 'os.homedir()'};
const kind = ${JSON.stringify(kind)};
const scope = ${JSON.stringify(scope)};
const wsAbs = ${JSON.stringify(wsAbs)};
const safeName = ${JSON.stringify(safeName)};
const content = ${JSON.stringify(input.content)};
const enabled = ${input.enabled === undefined ? 'null' : Boolean(input.enabled)};
const manifestKey = (kind === 'rules' && (safeName === 'AGENTS' || safeName === 'GEMINI')) ? 'AGENTS' : safeName;

// Respect explicit frontmatter enablement when the caller did not pass enabled.
const fmMatch = /^---\\r?\\n([\\s\\S]*?)\\r?\\n---/.exec(content);
let fmEnabled = null;
if (fmMatch) {
  const fm = fmMatch[1];
  const mEn = /^\\s*enabled\\s*:\\s*(true|false)\\s*$/mi.exec(fm);
  const mDis = /^\\s*disabled\\s*:\\s*(true|false)\\s*$/mi.exec(fm);
  if (mEn) fmEnabled = mEn[1].toLowerCase() === 'true';
  else if (mDis) fmEnabled = mDis[1].toLowerCase() !== 'true';
}

function resolveWsAgentsDir(w) {
  if (fs.existsSync(path.join(w, '.agents'))) return path.join(w, '.agents');
  if (fs.existsSync(path.join(w, '.agent'))) return path.join(w, '.agent');
  return path.join(w, '.agents');
}

let target;
let manifestDir = null;
let manifestFile = null;
if (kind === 'skills') {
  if (scope === 'workspace') {
    const base = resolveWsAgentsDir(wsAbs);
    target = path.join(base, 'skills', safeName, 'SKILL.md');
    manifestDir = base;
    manifestFile = 'skills.json';
  } else {
    const legacyPath = path.join(home, '.dsh', 'skills', safeName, 'SKILL.md');
    const canonicalBase = path.join(home, '.dsh', 'config');
    const usingLegacy = fs.existsSync(legacyPath);
    target = usingLegacy ? legacyPath : path.join(canonicalBase, 'skills', safeName, 'SKILL.md');
    manifestDir = usingLegacy ? path.join(home, '.dsh') : canonicalBase;
    manifestFile = 'skills.json';
  }
} else if (kind === 'rules') {
  if (scope === 'workspace') {
    const base = resolveWsAgentsDir(wsAbs);
    // New/edited root rules always target AGENTS.md (GEMINI.md remains read-compatible).
    target = (safeName === 'AGENTS' || safeName === 'GEMINI')
      ? path.join(wsAbs, 'AGENTS.md')
      : path.join(base, 'rules', safeName + '.md');
    manifestDir = base;
    manifestFile = 'rules.json';
  } else {
    const base = path.join(home, '.dsh', 'config');
    target = (safeName === 'AGENTS' || safeName === 'GEMINI')
      ? path.join(home, '.dsh', 'AGENTS.md')
      : path.join(base, 'rules', safeName + '.md');
    manifestDir = base;
    manifestFile = 'rules.json';
  }
} else if (kind === 'agents') {
  if (scope === 'workspace') {
    const base = resolveWsAgentsDir(wsAbs);
    target = path.join(base, 'agents', safeName + '.md');
    manifestDir = base;
    manifestFile = 'agents.json';
  } else {
    const base = path.join(home, '.dsh', 'config');
    target = path.join(base, 'agents', safeName + '.md');
    manifestDir = base;
    manifestFile = 'agents.json';
  }
} else {
  if (scope === 'workspace') {
    const base = resolveWsAgentsDir(wsAbs);
    target = path.join(base, 'workflows', safeName + '.md');
  } else {
    target = path.join(home, '.dsh', 'config', 'workflows', safeName + '.md');
  }
}

fs.mkdirSync(path.dirname(target), { recursive: true });
const tmp = target + '.tmp.' + process.pid + '.' + Date.now();
fs.writeFileSync(tmp, content, 'utf8');
fs.renameSync(tmp, target);

let effectiveEnabled = enabled;
if (manifestDir && manifestFile) {
  const mf = path.join(manifestDir, manifestFile);
  let cfg = {};
  try { if (fs.existsSync(mf)) cfg = JSON.parse(fs.readFileSync(mf, 'utf8')); } catch {}
  const exc = new Set(Array.isArray(cfg.exclude) ? cfg.exclude.map(String) : []);
  if (effectiveEnabled === null) {
    if (fmEnabled !== null) effectiveEnabled = fmEnabled;
    else effectiveEnabled = !exc.has(manifestKey);
  }
  if (effectiveEnabled) exc.delete(manifestKey);
  else exc.add(manifestKey);
  if (effectiveEnabled) exc.delete(safeName);
  else exc.add(safeName);
  cfg.exclude = Array.from(exc);
  fs.mkdirSync(manifestDir, { recursive: true });
  fs.writeFileSync(mf, JSON.stringify(cfg, null, 2) + '\\n', 'utf8');
}
if (effectiveEnabled === null) effectiveEnabled = true;
process.stdout.write(JSON.stringify({ path: target, enabled: effectiveEnabled }));
`;
  const cmd =
    host.kind === 'local'
      ? 'node -'
      : 'export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"; node -';
  const { stdout } = await executor.runShell(host, cmd, { stdin: script, timeoutMs: 8000 });
  const res = JSON.parse(stdout || '{}') as { path?: string; enabled?: boolean };
  const effectiveEnabled =
    typeof res.enabled === 'boolean' ? res.enabled : input.enabled ?? true;
  return {
    id: `${scope}:${safeName}`,
    name: safeName,
    scope,
    hostId: host.id,
    path: res.path || safeName,
    content: input.content,
    enabled: effectiveEnabled,
  } as CustomizationItem;
}

export async function toggleCustomizationEnabled(
  executor: HostExecutor,
  host: HostConfig,
  kind: CustomizationKind,
  input: { scope: 'global' | 'workspace'; workspace?: string; name: string; enabled: boolean },
  localHomeDir = os.homedir()
): Promise<CustomizationItem[]> {
  const safeName = validateCustomizationName(input.name);
  const scope = input.scope === 'workspace' ? 'workspace' : 'global';
  let wsAbs = '';
  if (scope === 'workspace') {
    if (!input.workspace) throw httpError(400, 'Workspace is required');
    wsAbs = await resolveAllowedWorkspaceAsync(executor, host, input.workspace, [], localHomeDir);
  }
  const manifestName = `${kind}.json`;
  const script = `
const fs = require('fs');
const path = require('path');
const os = require('os');
const home = ${host.kind === 'local' ? JSON.stringify(localHomeDir) : 'os.homedir()'};
const scope = ${JSON.stringify(scope)};
const wsAbs = ${JSON.stringify(wsAbs)};
const manifestDir = scope === 'workspace'
  ? (fs.existsSync(path.join(wsAbs, '.agents')) ? path.join(wsAbs, '.agents') : fs.existsSync(path.join(wsAbs, '.agent')) ? path.join(wsAbs, '.agent') : path.join(wsAbs, '.agents'))
  : path.join(home, '.dsh', 'config');
const mf = path.join(manifestDir, ${JSON.stringify(manifestName)});
let cfg = {};
try { if (fs.existsSync(mf)) cfg = JSON.parse(fs.readFileSync(mf, 'utf8')); } catch {}
const exc = new Set(Array.isArray(cfg.exclude) ? cfg.exclude.map(String) : []);
if (${Boolean(input.enabled)}) exc.delete(${JSON.stringify(safeName)});
else exc.add(${JSON.stringify(safeName)});
cfg.exclude = Array.from(exc);
fs.mkdirSync(manifestDir, { recursive: true });
fs.writeFileSync(mf, JSON.stringify(cfg, null, 2) + '\\n', 'utf8');
`;
  const cmd =
    host.kind === 'local'
      ? 'node -'
      : 'export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"; node -';
  await executor.runShell(host, cmd, { stdin: script, timeoutMs: 6000 });
  return listCustomizations(executor, host, kind, input.workspace, localHomeDir);
}

export async function deleteCustomization(
  executor: HostExecutor,
  host: HostConfig,
  kind: CustomizationKind,
  input: { scope: 'global' | 'workspace'; workspace?: string; name: string },
  localHomeDir = os.homedir()
): Promise<boolean> {
  const safeName = validateCustomizationName(input.name);
  const scope = input.scope === 'workspace' ? 'workspace' : 'global';
  let wsAbs = '';
  if (scope === 'workspace') {
    if (!input.workspace) throw httpError(400, 'Workspace is required');
    wsAbs = await resolveAllowedWorkspaceAsync(executor, host, input.workspace, [], localHomeDir);
  }

  const script = `
const fs = require('fs');
const path = require('path');
const os = require('os');
const home = ${host.kind === 'local' ? JSON.stringify(localHomeDir) : 'os.homedir()'};
const kind = ${JSON.stringify(kind)};
const scope = ${JSON.stringify(scope)};
const wsAbs = ${JSON.stringify(wsAbs)};
const safeName = ${JSON.stringify(safeName)};
const wsFolders = ['.agents', '.agent', '_agents', '_agent'];
let removed = false;
if (kind === 'skills') {
  const dirs = scope === 'workspace'
    ? wsFolders.map((wf) => path.join(wsAbs, wf, 'skills', safeName))
    : [
        path.join(home, '.dsh', 'config', 'skills', safeName),
        path.join(home, '.dsh', 'skills', safeName),
        path.join(home, '.agents', 'skills', safeName),
      ];
  for (const d of dirs) {
    if (fs.existsSync(d)) { fs.rmSync(d, { recursive: true, force: true }); removed = true; }
  }
} else if (kind === 'rules') {
  const files = scope === 'workspace'
    ? ((safeName === 'AGENTS' || safeName === 'GEMINI')
        ? [path.join(wsAbs, safeName + '.md')]
        : wsFolders.map((wf) => path.join(wsAbs, wf, 'rules', safeName + '.md')))
    : [
        path.join(home, '.dsh', 'config', 'rules', safeName + '.md'),
        ...((safeName === 'AGENTS' || safeName === 'GEMINI')
          ? [path.join(home, '.dsh', safeName + '.md'), path.join(home, '.dsh', 'config', safeName + '.md')]
          : []),
      ];
  for (const fp of files) {
    if (fs.existsSync(fp)) { fs.rmSync(fp, { force: true }); removed = true; }
  }
} else if (kind === 'agents') {
  const files = scope === 'workspace'
    ? wsFolders.map((wf) => path.join(wsAbs, wf, 'agents', safeName + '.md'))
    : [path.join(home, '.dsh', 'config', 'agents', safeName + '.md')];
  for (const fp of files) {
    if (fs.existsSync(fp)) { fs.rmSync(fp, { force: true }); removed = true; }
  }
} else {
  const files = scope === 'workspace'
    ? wsFolders.flatMap((wf) => [path.join(wsAbs, wf, 'workflows', safeName + '.md'), path.join(wsAbs, wf, 'workflows', safeName + '.py')])
    : [
        path.join(home, '.dsh', 'config', 'workflows', safeName + '.md'),
        path.join(home, '.dsh', 'config', 'global_workflows', safeName + '.md'),
        path.join(home, '.dsh', 'workflows', safeName + '.md'),
      ];
  for (const fp of files) {
    if (fs.existsSync(fp)) { fs.rmSync(fp, { force: true }); removed = true; }
  }
}
process.stdout.write(JSON.stringify({ removed }));
`;
  const cmd =
    host.kind === 'local'
      ? 'node -'
      : 'export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"; node -';
  const { stdout } = await executor.runShell(host, cmd, { stdin: script, timeoutMs: 8000 });
  return Boolean((JSON.parse(stdout || '{}') as { removed?: boolean }).removed);
}

// ==================== LIFECYCLE HOOKS (`hooks.json`, ECO-CUST-05) ====================

export async function listHooks(
  executor: HostExecutor,
  host: HostConfig,
  workspace?: string,
  localHomeDir = os.homedir()
): Promise<HookItem[]> {
  let wsAbs = '';
  if (workspace && workspace.trim()) {
    try {
      wsAbs = await resolveAllowedWorkspaceAsync(executor, host, workspace, [], localHomeDir);
    } catch {
      wsAbs = '';
    }
  }

  const script = `
const fs = require('fs');
const path = require('path');
const os = require('os');
const home = ${host.kind === 'local' ? JSON.stringify(localHomeDir) : 'os.homedir()'};
const ws = ${JSON.stringify(wsAbs)};
const hooks = [];

function parseHooksJson(fp, scope, pluginDir, misplacedWarning = false) {
  if (!fs.existsSync(fp)) return;
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { return; }
  if (!parsed || typeof parsed !== 'object') return;

  // Format A: Official nested { hooks: { PreToolUse: [ { matcher, hooks: [{ type:'command', command, timeout, enabled, name }] } ] } }
  const mapObj = (parsed.hooks && typeof parsed.hooks === 'object' && !Array.isArray(parsed.hooks))
    ? parsed.hooks
    : (!Array.isArray(parsed) && !parsed.hooks ? parsed : null);

  if (mapObj) {
    for (const [event, arr] of Object.entries(mapObj)) {
      if (!Array.isArray(arr)) continue;
      arr.forEach((group, gIdx) => {
        if (!group || typeof group !== 'object') return;
        const matcher = typeof group.matcher === 'string' ? group.matcher : undefined;
        if (Array.isArray(group.hooks)) {
          group.hooks.forEach((h, hIdx) => {
            if (!h || typeof h !== 'object' || !h.command) return;
            hooks.push({
              id: (h.id || (scope + ':' + (pluginDir || '') + ':' + event + ':' + gIdx + ':' + hIdx)),
              event,
              ...(h.name || group.name ? { name: String(h.name || group.name) } : {}),
              ...(matcher ? { matcher } : {}),
              command: String(h.command),
              ...(typeof h.timeout === 'number' ? { timeout: h.timeout } : {}),
              enabled: h.enabled !== false && group.enabled !== false,
              scope,
              configPath: fp,
              ...(pluginDir ? { pluginDir } : {}),
              ...(misplacedWarning ? { misplacedWarning: true } : {}),
            });
          });
        } else if (group.command) {
          hooks.push({
            id: (group.id || (scope + ':' + (pluginDir || '') + ':' + event + ':' + gIdx)),
            event,
            ...(group.name ? { name: String(group.name) } : {}),
            ...(matcher ? { matcher } : {}),
            command: String(group.command),
            ...(typeof group.timeout === 'number' ? { timeout: group.timeout } : {}),
            enabled: group.enabled !== false,
            scope,
            configPath: fp,
            ...(pluginDir ? { pluginDir } : {}),
            ...(misplacedWarning ? { misplacedWarning: true } : {}),
          });
        }
      });
    }
  } else if (Array.isArray(parsed.hooks || parsed)) {
    const arr = Array.isArray(parsed.hooks) ? parsed.hooks : parsed;
    arr.forEach((h, idx) => {
      if (!h || typeof h !== 'object' || !h.command) return;
      hooks.push({
        id: h.id || (scope + ':arr:' + idx),
        event: String(h.event || 'PreToolUse'),
        ...(h.name ? { name: String(h.name) } : {}),
        ...(h.matcher ? { matcher: String(h.matcher) } : {}),
        command: String(h.command),
        ...(typeof h.timeout === 'number' ? { timeout: h.timeout } : {}),
        enabled: h.enabled !== false,
        scope,
        configPath: fp,
        ...(pluginDir ? { pluginDir } : {}),
        ...(misplacedWarning ? { misplacedWarning: true } : {}),
      });
    });
  }
}

parseHooksJson(path.join(home, '.dsh', 'config', 'hooks.json'), 'global');
if (ws) {
  parseHooksJson(path.join(ws, '.agents', 'hooks.json'), 'workspace');
  parseHooksJson(path.join(ws, '.agent', 'hooks.json'), 'workspace');
}
for (const pRoot of [path.join(home, '.dsh', 'plugins'), path.join(home, '.dsh', 'plugin-packages')]) {
  if (!fs.existsSync(pRoot)) continue;
  try {
    for (const pEnt of fs.readdirSync(pRoot, { withFileTypes: true })) {
      if (!pEnt.isDirectory()) continue;
      // Canonical root hooks.json
      parseHooksJson(path.join(pRoot, pEnt.name, 'hooks.json'), 'plugin', pEnt.name, false);
      // Flag misplaced hooks/hooks.json
      parseHooksJson(path.join(pRoot, pEnt.name, 'hooks', 'hooks.json'), 'plugin', pEnt.name, true);
    }
  } catch {}
}
process.stdout.write(JSON.stringify(hooks));
`;
  const cmd =
    host.kind === 'local'
      ? 'node -'
      : 'export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"; node -';
  try {
    const { stdout } = await executor.runShell(host, cmd, { stdin: script, timeoutMs: 8000 });
    const arr = JSON.parse(stdout || '[]') as Array<Omit<HookItem, 'hostId'>>;
    return arr.map((h) => ({ ...h, hostId: host.id }));
  } catch {
    return [];
  }
}

export async function saveHook(
  executor: HostExecutor,
  host: HostConfig,
  input: {
    id?: string;
    event: string;
    name?: string;
    matcher?: string;
    command: string;
    timeout?: number;
    enabled?: boolean;
    scope?: 'global' | 'workspace';
    workspace?: string;
  },
  localHomeDir = os.homedir()
): Promise<HookItem[]> {
  const event = input.event?.trim();
  const command = input.command?.trim();
  if (!event || !command) throw httpError(400, 'Hook event and command are required');
  const scope = input.scope === 'workspace' ? 'workspace' : 'global';
  let wsAbs = '';
  if (scope === 'workspace') {
    if (!input.workspace) throw httpError(400, 'Workspace is required for workspace hook');
    wsAbs = await resolveAllowedWorkspaceAsync(executor, host, input.workspace, [], localHomeDir);
  }

  const hookId = input.id?.trim() || `hook-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const script = `
const fs = require('fs');
const path = require('path');
const os = require('os');
const home = ${host.kind === 'local' ? JSON.stringify(localHomeDir) : 'os.homedir()'};
const scope = ${JSON.stringify(scope)};
const wsAbs = ${JSON.stringify(wsAbs)};
const fp = scope === 'workspace'
  ? path.join(fs.existsSync(path.join(wsAbs, '.agents')) ? path.join(wsAbs, '.agents') : fs.existsSync(path.join(wsAbs, '.agent')) ? path.join(wsAbs, '.agent') : path.join(wsAbs, '.agents'), 'hooks.json')
  : path.join(home, '.dsh', 'config', 'hooks.json');

let root = { hooks: {} };
try {
  if (fs.existsSync(fp)) {
    const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      root = parsed.hooks && typeof parsed.hooks === 'object' && !Array.isArray(parsed.hooks) ? parsed : { hooks: parsed };
    }
  }
} catch {}
if (!root.hooks || typeof root.hooks !== 'object' || Array.isArray(root.hooks)) root.hooks = {};

const targetId = ${JSON.stringify(hookId)};
let prevName = '';
let prevMatcher = '';
for (const evKey of Object.keys(root.hooks)) {
  const arr = root.hooks[evKey];
  if (!Array.isArray(arr)) continue;
  for (const grp of arr) {
    if (!grp || typeof grp !== 'object') continue;
    if (Array.isArray(grp.hooks)) {
      for (const h of grp.hooks) {
        if (h && h.id === targetId) {
          if (typeof h.name === 'string' && h.name) prevName = h.name;
          if (typeof grp.matcher === 'string' && grp.matcher) prevMatcher = grp.matcher;
        }
      }
    } else if (grp.id === targetId) {
      if (typeof grp.name === 'string' && grp.name) prevName = grp.name;
      if (typeof grp.matcher === 'string' && grp.matcher) prevMatcher = grp.matcher;
    }
  }
}
// Remove existing entry with same id across all events before upserting
for (const evKey of Object.keys(root.hooks)) {
  if (!Array.isArray(root.hooks[evKey])) continue;
  root.hooks[evKey] = root.hooks[evKey]
    .map((grp) => {
      if (grp && Array.isArray(grp.hooks)) {
        return { ...grp, hooks: grp.hooks.filter((h) => h && h.id !== targetId) };
      }
      return grp && grp.id === targetId ? null : grp;
    })
    .filter((grp) => grp && (!Array.isArray(grp.hooks) || grp.hooks.length > 0));
}

const ev = ${JSON.stringify(event)};
if (!Array.isArray(root.hooks[ev])) root.hooks[ev] = [];
const inputName = ${JSON.stringify(input.name || '')};
const inputMatcher = ${JSON.stringify(input.matcher || '')};
const inputTimeout = ${typeof input.timeout === 'number' ? input.timeout : 'null'};
const inputEnabled = ${input.enabled !== false};
const finalName = inputName || prevName;
const finalMatcher = inputMatcher || prevMatcher;
const hookObj = {
  id: targetId,
  type: 'command',
  command: ${JSON.stringify(command)},
  enabled: inputEnabled,
  ...(finalName ? { name: finalName } : {}),
  ...(inputTimeout !== null ? { timeout: inputTimeout } : {}),
};
root.hooks[ev].push({
  ...(finalMatcher ? { matcher: finalMatcher } : {}),
  hooks: [hookObj],
});

fs.mkdirSync(path.dirname(fp), { recursive: true });
fs.writeFileSync(fp, JSON.stringify(root, null, 2) + '\\n', 'utf8');
`;
  const cmd =
    host.kind === 'local'
      ? 'node -'
      : 'export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"; node -';
  await executor.runShell(host, cmd, { stdin: script, timeoutMs: 8000 });
  return listHooks(executor, host, input.workspace, localHomeDir);
}

export async function deleteHook(
  executor: HostExecutor,
  host: HostConfig,
  input: {
    id?: string;
    event?: string;
    command?: string;
    scope?: 'global' | 'workspace';
    workspace?: string;
  },
  localHomeDir = os.homedir()
): Promise<HookItem[]> {
  const scope = input.scope === 'workspace' ? 'workspace' : 'global';
  let wsAbs = '';
  if (scope === 'workspace' && input.workspace) {
    wsAbs = await resolveAllowedWorkspaceAsync(executor, host, input.workspace, [], localHomeDir);
  }

  const script = `
const fs = require('fs');
const path = require('path');
const os = require('os');
const home = ${host.kind === 'local' ? JSON.stringify(localHomeDir) : 'os.homedir()'};
const scope = ${JSON.stringify(scope)};
const wsAbs = ${JSON.stringify(wsAbs)};
const fp = scope === 'workspace' && wsAbs
  ? (fs.existsSync(path.join(wsAbs, '.agents', 'hooks.json')) ? path.join(wsAbs, '.agents', 'hooks.json') : path.join(wsAbs, '.agent', 'hooks.json'))
  : path.join(home, '.dsh', 'config', 'hooks.json');
if (!fs.existsSync(fp)) process.exit(0);
const root = JSON.parse(fs.readFileSync(fp, 'utf8'));
const mapObj = root.hooks && typeof root.hooks === 'object' ? root.hooks : root;
const targetId = ${JSON.stringify(input.id || '')};
const targetCmd = ${JSON.stringify(input.command || '')};
const targetEv = ${JSON.stringify(input.event || '')};
for (const [evKey, arr] of Object.entries(mapObj)) {
  if (!Array.isArray(arr)) continue;
  if (targetEv && evKey !== targetEv && !targetId) continue;
  mapObj[evKey] = arr
    .map((grp, gIdx) => {
      if (grp && Array.isArray(grp.hooks)) {
        return {
          ...grp,
          hooks: grp.hooks.filter((h, hIdx) => {
            const syntheticId = scope + '::' + evKey + ':' + gIdx + ':' + hIdx;
            if (targetId && (h.id === targetId || syntheticId === targetId)) return false;
            if (!targetId && targetCmd && h.command === targetCmd) return false;
            return true;
          }),
        };
      }
      const syntheticGrpId = scope + '::' + evKey + ':' + gIdx;
      if (targetId && (grp.id === targetId || syntheticGrpId === targetId)) return null;
      if (!targetId && targetCmd && grp.command === targetCmd) return null;
      return grp;
    })
    .filter((grp) => grp && (!Array.isArray(grp.hooks) || grp.hooks.length > 0));
}
fs.writeFileSync(fp, JSON.stringify(root, null, 2) + '\\n', 'utf8');
`;
  const cmd =
    host.kind === 'local'
      ? 'node -'
      : 'export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"; node -';
  await executor.runShell(host, cmd, { stdin: script, timeoutMs: 8000 }).catch(() => undefined);
  return listHooks(executor, host, input.workspace, localHomeDir);
}
