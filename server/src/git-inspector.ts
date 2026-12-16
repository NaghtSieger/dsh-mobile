import fs from 'node:fs';
import path from 'node:path';
import type {
  GitBranchInfo,
  GitChangedFile,
  GitCommitDetail,
  GitCommitInfo,
  GitDiffResult,
  GitStatusResult,
  HostConfig,
} from '../../shared/types.js';
import { isSensitivePath } from './media-proxy.js';
import { HostExecutor, shellQuote } from './ssh-exec.js';

const MAX_DIFF_BYTES = 128 * 1024;

function gitHttpError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

function shellUnavailableError(host: HostConfig): Error & {
  statusCode: number;
  status: number;
  code: string;
} {
  return Object.assign(
    new Error(
      `当前 DSH 远端主机「${host.name}」未配置 SSH，暂不支持 Git 壳层操作（capability-unavailable）`
    ),
    { statusCode: 501, status: 501, code: 'capability-unavailable' }
  );
}

function validateSafeGitFilePath(cwd: string, filePath: string, isLocalHost: boolean): string {
  const cleaned = filePath.trim();
  if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned.includes('\0')) {
    throw gitHttpError(400, 'Invalid git file path');
  }
  if (cleaned.startsWith('/') || cleaned.startsWith('\\')) {
    throw gitHttpError(403, 'Git file path must be relative to cwd');
  }
  const segs = cleaned.split(/[\\/]+/);
  if (segs.includes('..')) {
    throw gitHttpError(403, 'Path traversal is forbidden in git file path');
  }
  const normalized = path.posix.normalize(cleaned);
  if (normalized === '.' || normalized === '..' || normalized.startsWith('..') || normalized.startsWith('/')) {
    throw gitHttpError(403, 'Path traversal is forbidden in git file path');
  }
  if (isSensitivePath(normalized)) {
    throw gitHttpError(403, 'Access to sensitive path is forbidden');
  }
  if (isLocalHost && cwd) {
    try {
      const realCwd = fs.realpathSync(cwd);
      const absTarget = path.join(cwd, normalized);
      if (fs.existsSync(absTarget)) {
        const realTarget = fs.realpathSync(absTarget);
        const normCwd = realCwd.endsWith(path.sep) ? realCwd : `${realCwd}${path.sep}`;
        if (realTarget !== realCwd && !realTarget.startsWith(normCwd)) {
          throw gitHttpError(403, 'Symlink target is outside git repository');
        }
        if (isSensitivePath(realTarget)) {
          throw gitHttpError(403, 'Symlink target is sensitive and forbidden');
        }
      }
    } catch (err) {
      if (typeof err === 'object' && err !== null && 'statusCode' in err) throw err;
    }
  }
  return normalized;
}

function assertSafeBranchName(branch: string): string {
  const b = branch.trim();
  if (!b || b.startsWith('-') || /[\s~^:?*[\\\x00]/.test(b) || b.includes('..')) {
    throw gitHttpError(400, `Invalid branch name: ${branch}`);
  }
  return b;
}

function assertSafeCommitSha(sha: string): string {
  const s = sha.trim();
  if (s === 'HEAD' || /^[0-9a-f]{4,40}$/i.test(s)) {
    return s;
  }
  throw gitHttpError(400, `Invalid commit SHA: ${sha}`);
}

function unquotePorcelainPath(p: string): string {
  const trimmed = p.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      return JSON.parse(trimmed) as string;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function synthesizeSemanticCommitMessage(
  diffText: string,
  changedFiles: Array<{ status: string; path: string }>
): string {
  if (changedFiles.length === 0 && !diffText.trim()) {
    return 'chore: update workspace';
  }

  const paths = changedFiles.map((f) => f.path);
  const allTests = paths.length > 0 && paths.every((p) => /\.(test|spec)\.|^tests?\//i.test(p));
  const allDocs = paths.length > 0 && paths.every((p) => /\.(md|txt)$/i.test(p) || /^docs?\//i.test(p));
  const hasAddedFiles = changedFiles.some((f) => f.status.includes('A') || f.status === '??');
  const hasDeletedFiles = changedFiles.some((f) => f.status.includes('D'));

  // Extract added/removed symbol hints from actual diff lines
  const addedSymbols = new Set<string>();
  const fixSignals = /\b(fix|bug|error|guard|null|undefined|crash|escape|overflow|fallback|sanitize)\b/i.test(diffText);
  let addedLines = 0;
  let removedLines = 0;

  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) {
      addedLines++;
      const sym =
        /^\+\s*(?:export\s+)?(?:async\s+)?(?:function|class|interface|type|const)\s+([A-Za-z0-9_]+)/.exec(line) ||
        /^\+\s*def\s+([A-Za-z0-9_]+)/.exec(line);
      if (sym?.[1] && addedSymbols.size < 4) {
        addedSymbols.add(sym[1]);
      }
    } else if (line.startsWith('-')) {
      removedLines++;
    }
  }

  let commitType = 'chore';
  if (allTests) commitType = 'test';
  else if (allDocs) commitType = 'docs';
  else if (hasAddedFiles || addedSymbols.size > 0) commitType = 'feat';
  else if (fixSignals) commitType = 'fix';
  else if (addedLines > 0 || removedLines > 0) commitType = 'refactor';

  // Derive common scope from file paths
  const scopes = new Set<string>();
  for (const p of paths) {
    const parts = p.split('/').filter(Boolean);
    if (parts.length >= 2) {
      const candidate = parts[0] === 'src' || parts[0] === 'server' || parts[0] === 'web'
        ? parts[1]?.replace(/\.[^.]+$/, '') || parts[0]
        : parts[0];
      if (candidate) scopes.add(candidate);
    } else if (parts[0]) {
      scopes.add(parts[0].replace(/\.[^.]+$/, ''));
    }
  }
  const scopeList = Array.from(scopes).slice(0, 2);
  const scopePart = scopeList.length === 1 ? `(${scopeList[0]})` : scopeList.length === 2 ? `(${scopeList.join(',')})` : '';

  const symbolList = Array.from(addedSymbols);
  let subjectDesc: string;
  if (symbolList.length > 0) {
    subjectDesc = `implement ${symbolList.slice(0, 3).join(', ')}`;
  } else if (paths.length === 1) {
    const verb = hasAddedFiles ? 'add' : hasDeletedFiles ? 'remove' : fixSignals ? 'fix' : 'update';
    subjectDesc = `${verb} ${path.posix.basename(paths[0])}`;
  } else {
    const verb = hasAddedFiles ? 'add' : fixSignals ? 'update and fix' : 'update';
    const basenames = paths.slice(0, 3).map((p) => path.posix.basename(p));
    subjectDesc = `${verb} ${basenames.join(', ')}${paths.length > 3 ? ` (+${paths.length - 3} more)` : ''}`;
  }

  const header = `${commitType}${scopePart}: ${subjectDesc}`;
  if (paths.length <= 1 && addedLines + removedLines < 15) {
    return header;
  }

  const bullets = changedFiles.slice(0, 6).map((f) => {
    const tag = f.status === '??' || f.status.includes('A') ? 'add' : f.status.includes('D') ? 'remove' : 'modify';
    return `- ${tag} ${f.path}`;
  });
  return `${header}\n\n${bullets.join('\n')}`;
}

export class GitInspector {
  constructor(private executor: HostExecutor) {}

  private assertShellAccess(host: HostConfig): void {
    if (!this.executor.hasShellAccess(host)) {
      throw shellUnavailableError(host);
    }
  }

  async getStatus(host: HostConfig, cwd: string): Promise<GitStatusResult> {
    this.assertShellAccess(host);
    if (!cwd) {
      return { isRepo: false, repoRoot: '', branch: '', files: [] };
    }
    const qCwd = shellQuote(cwd);
    const cmd = [
      `cd ${qCwd} 2>/dev/null || { echo "__ERROR__directory not found"; exit 0; }`,
      `if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then echo "__NOT_REPO__"; exit 0; fi`,
      `root=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "__NOT_REPO__"; exit 0; }`,
      `branch=$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo HEAD)`,
      `ab=$(git rev-list --left-right --count @{upstream}...HEAD 2>/dev/null || echo "")`,
      `echo "__ROOT__$root"`,
      `echo "__BRANCH__$branch"`,
      `echo "__AB__$ab"`,
      `git status --porcelain=v1 -uall 2>/dev/null`,
      `echo "__NUMSTAT__"`,
      `git diff --numstat 2>/dev/null`,
      `echo "__CACHED__"`,
      `git diff --cached --numstat 2>/dev/null`,
    ].join('; ');

    try {
      const { stdout } = await this.executor.runShell(host, cmd, { timeoutMs: 8000 });
      const lines = stdout.split(/\r?\n/);
      let repoRoot = '';
      let branch = '';
      let sawNotRepo = false;
      let explicitError = '';
      let ahead: number | undefined;
      let behind: number | undefined;
      let section: 'status' | 'numstat' | 'cached' = 'status';
      const statusEntries: Array<{
        path: string;
        origPath?: string;
        rawXY: string;
      }> = [];
      const statsMap = new Map<string, { adds: number; dels: number }>();

      for (const line of lines) {
        if (line.startsWith('__NOT_REPO__')) {
          sawNotRepo = true;
          continue;
        }
        if (line.startsWith('__ERROR__')) {
          explicitError = line.slice('__ERROR__'.length).trim();
          continue;
        }
        if (line.startsWith('__ROOT__')) {
          repoRoot = line.slice('__ROOT__'.length).trim();
          continue;
        }
        if (line.startsWith('__BRANCH__')) {
          branch = line.slice('__BRANCH__'.length).trim();
          continue;
        }
        if (line.startsWith('__AB__')) {
          const abStr = line.slice('__AB__'.length).trim();
          const abMatch = /^(\d+)\s+(\d+)$/.exec(abStr);
          if (abMatch) {
            behind = Number.parseInt(abMatch[1], 10);
            ahead = Number.parseInt(abMatch[2], 10);
          }
          continue;
        }
        if (line === '__NUMSTAT__') {
          section = 'numstat';
          continue;
        }
        if (line === '__CACHED__') {
          section = 'cached';
          continue;
        }
        if (!line) continue;

        // WB-GIT-01: Do NOT `.trim()` the whole line before slicing [0..2], because
        // leading space in `" M foo.ts"` is the positional unstaged porcelain indicator!
        if (section === 'status' && line.length >= 4 && line[2] === ' ') {
          const rawXY = line.slice(0, 2);
          const rawPathPart = line.slice(3);
          let filePath = rawPathPart;
          let origPath: string | undefined;
          if (rawPathPart.includes(' -> ')) {
            const arrowIdx = rawPathPart.indexOf(' -> ');
            origPath = unquotePorcelainPath(rawPathPart.slice(0, arrowIdx));
            filePath = unquotePorcelainPath(rawPathPart.slice(arrowIdx + 4));
          } else {
            filePath = unquotePorcelainPath(rawPathPart);
          }
          statusEntries.push({ path: filePath, ...(origPath ? { origPath } : {}), rawXY });
        } else if (section === 'numstat' || section === 'cached') {
          const parts = line.split('\t');
          if (parts.length >= 3) {
            const adds = Number.parseInt(parts[0], 10) || 0;
            const dels = Number.parseInt(parts[1], 10) || 0;
            let filePath = unquotePorcelainPath(parts.slice(2).join('\t'));
            if (filePath.includes(' -> ')) {
              filePath = unquotePorcelainPath(filePath.split(' -> ').pop() || filePath);
            }
            const prev = statsMap.get(filePath) ?? { adds: 0, dels: 0 };
            statsMap.set(filePath, { adds: prev.adds + adds, dels: prev.dels + dels });
          }
        }
      }

      if (sawNotRepo) {
        return { isRepo: false, repoRoot: '', branch: '', files: [] };
      }
      if (explicitError) {
        throw gitHttpError(400, explicitError);
      }
      if (!repoRoot) {
        throw gitHttpError(502, 'Git 仓库检测未返回有效根目录');
      }

      const files: GitChangedFile[] = statusEntries.map((entry) => {
        const indexStatus = entry.rawXY[0] || ' ';
        const worktreeStatus = entry.rawXY[1] || ' ';
        const untracked = entry.rawXY === '??';
        const staged = indexStatus !== ' ' && indexStatus !== '?';
        const stat = statsMap.get(entry.path) ?? { adds: 0, dels: 0 };
        return {
          path: entry.path,
          status: entry.rawXY,
          indexStatus,
          worktreeStatus,
          ...(entry.origPath ? { origPath: entry.origPath } : {}),
          adds: stat.adds,
          dels: stat.dels,
          staged,
          untracked,
        };
      });

      return {
        isRepo: true,
        repoRoot,
        branch,
        ...(ahead !== undefined ? { ahead } : {}),
        ...(behind !== undefined ? { behind } : {}),
        files,
      };
    } catch (err) {
      if (typeof err === 'object' && err !== null && 'statusCode' in err) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      if (/not a git repository/i.test(msg)) {
        return { isRepo: false, repoRoot: '', branch: '', files: [] };
      }
      throw gitHttpError(502, msg || 'Git 状态查询失败');
    }
  }

  async getFileDiff(
    host: HostConfig,
    cwd: string,
    filePath: string,
    opts?: { cached?: boolean }
  ): Promise<GitDiffResult> {
    this.assertShellAccess(host);
    if (!cwd || !filePath) {
      return { diff: '', truncated: false, ...(opts?.cached !== undefined ? { cached: opts.cached } : {}) };
    }
    const safeFile = validateSafeGitFilePath(cwd, filePath, this.executor.isLocalHost(host));
    const qCwd = shellQuote(cwd);
    const qFile = shellQuote(safeFile);

    let cmd: string;
    if (opts?.cached === true) {
      cmd = `cd ${qCwd} && git diff --cached -- ${qFile} 2>/dev/null || true`;
    } else if (opts?.cached === false) {
      cmd = [
        `cd ${qCwd}`,
        `if git ls-files --error-unmatch -- ${qFile} >/dev/null 2>&1; then`,
        `  git diff -- ${qFile} 2>/dev/null || true`,
        `elif [ -f ${qFile} ]; then`,
        `  git diff --no-index -- /dev/null ${qFile} 2>/dev/null || true`,
        `fi`,
      ].join('\n');
    } else {
      // Auto mode: unstaged diff first, then staged diff, then untracked `--no-index` unified diff!
      cmd = [
        `cd ${qCwd}`,
        `if git ls-files --error-unmatch -- ${qFile} >/dev/null 2>&1; then`,
        `  out=$(git diff -- ${qFile} 2>/dev/null)`,
        `  if [ -z "$out" ]; then out=$(git diff --cached -- ${qFile} 2>/dev/null); fi`,
        `  printf '%s' "$out"`,
        `elif [ -f ${qFile} ]; then`,
        `  git diff --no-index -- /dev/null ${qFile} 2>/dev/null || true`,
        `fi`,
      ].join('\n');
    }

    const { stdout } = await this.executor.runShell(host, cmd, {
      timeoutMs: 8000,
      maxBuffer: MAX_DIFF_BYTES * 2,
    });
    if (stdout.length > MAX_DIFF_BYTES) {
      return {
        diff: stdout.slice(0, MAX_DIFF_BYTES) + '\n\n... [Diff 已截断至 128 KB]',
        truncated: true,
        ...(opts?.cached !== undefined ? { cached: opts.cached } : {}),
      };
    }
    return {
      diff: stdout || '(无文本差异或二进制文件)',
      truncated: false,
      ...(opts?.cached !== undefined ? { cached: opts.cached } : {}),
    };
  }

  async getAllDiffs(host: HostConfig, cwd: string, opts?: { cached?: boolean }): Promise<GitDiffResult> {
    this.assertShellAccess(host);
    if (!cwd) return { diff: '', truncated: false };
    const qCwd = shellQuote(cwd);
    const cmd =
      opts?.cached === true
        ? `cd ${qCwd} && git diff --cached 2>/dev/null`
        : opts?.cached === false
          ? `cd ${qCwd} && git diff 2>/dev/null`
          : `cd ${qCwd} && (git diff --cached 2>/dev/null; git diff 2>/dev/null)`;
    const { stdout } = await this.executor.runShell(host, cmd, {
      timeoutMs: 10000,
      maxBuffer: MAX_DIFF_BYTES * 2,
    });
    if (stdout.length > MAX_DIFF_BYTES) {
      return {
        diff: stdout.slice(0, MAX_DIFF_BYTES) + '\n\n... [Diff 已截断至 128 KB]',
        truncated: true,
        ...(opts?.cached !== undefined ? { cached: opts.cached } : {}),
      };
    }
    return {
      diff: stdout || '(无未提交差异)',
      truncated: false,
      ...(opts?.cached !== undefined ? { cached: opts.cached } : {}),
    };
  }

  async stageFile(host: HostConfig, cwd: string, filePath?: string, all = false): Promise<GitStatusResult> {
    this.assertShellAccess(host);
    if (!cwd) throw gitHttpError(400, 'cwd is required');
    const qCwd = shellQuote(cwd);
    const safeFile = !all && filePath ? validateSafeGitFilePath(cwd, filePath, this.executor.isLocalHost(host)) : undefined;
    const cmd =
      all || !safeFile
        ? `cd ${qCwd} && git add -A`
        : `cd ${qCwd} && git add -- ${shellQuote(safeFile)}`;
    await this.executor.runShell(host, cmd, { timeoutMs: 10000 });
    return this.getStatus(host, cwd);
  }

  async stageAll(host: HostConfig, cwd: string): Promise<GitStatusResult> {
    return this.stageFile(host, cwd, undefined, true);
  }

  async unstageFile(host: HostConfig, cwd: string, filePath?: string, all = false): Promise<GitStatusResult> {
    this.assertShellAccess(host);
    if (!cwd) throw gitHttpError(400, 'cwd is required');
    const qCwd = shellQuote(cwd);
    const safeFile = !all && filePath ? validateSafeGitFilePath(cwd, filePath, this.executor.isLocalHost(host)) : undefined;
    const cmd =
      all || !safeFile
        ? `cd ${qCwd} && (git reset HEAD 2>/dev/null || git rm --cached -r . 2>/dev/null || true)`
        : `cd ${qCwd} && (git reset HEAD -- ${shellQuote(safeFile)} 2>/dev/null || git rm --cached -- ${shellQuote(safeFile)} 2>/dev/null || true)`;
    await this.executor.runShell(host, cmd, { timeoutMs: 10000 });
    return this.getStatus(host, cwd);
  }

  async unstageAll(host: HostConfig, cwd: string): Promise<GitStatusResult> {
    return this.unstageFile(host, cwd, undefined, true);
  }

  async discardFile(host: HostConfig, cwd: string, filePath?: string, all = false): Promise<GitStatusResult> {
    this.assertShellAccess(host);
    if (!cwd) throw gitHttpError(400, 'cwd is required');
    const qCwd = shellQuote(cwd);
    const safeFile = !all && filePath ? validateSafeGitFilePath(cwd, filePath, this.executor.isLocalHost(host)) : undefined;
    let cmd: string;
    if (all || !safeFile) {
      // WB-GIT-01: Discard All resets tracked modifications AND cleans untracked files/directories
      cmd = `cd ${qCwd} && (git reset --hard HEAD 2>/dev/null || git checkout -- . 2>/dev/null || true) && git clean -fd 2>/dev/null`;
    } else {
      const qFile = shellQuote(safeFile);
      cmd = `cd ${qCwd} && if git ls-files --error-unmatch -- ${qFile} >/dev/null 2>&1; then (git checkout HEAD -- ${qFile} 2>/dev/null || git checkout -- ${qFile}); else rm -rf -- ${qFile}; fi`;
    }
    await this.executor.runShell(host, cmd, { timeoutMs: 10000 });
    return this.getStatus(host, cwd);
  }

  async commitChanges(
    host: HostConfig,
    cwd: string,
    message: string,
    opts?: { amend?: boolean }
  ): Promise<{ ok: true; hash?: string; status: GitStatusResult }> {
    this.assertShellAccess(host);
    const msg = message.trim();
    if (!cwd || !msg) throw gitHttpError(400, 'cwd and commit message are required');
    const qCwd = shellQuote(cwd);
    const qMsg = shellQuote(msg);
    const amendFlag = opts?.amend ? ' --amend' : '';

    if (!opts?.amend) {
      const checkCmd = `cd ${qCwd} && if git diff --cached --quiet 2>/dev/null; then echo "EMPTY"; else echo "HAS_STAGED"; fi`;
      const check = await this.executor.runShell(host, checkCmd, { timeoutMs: 5000 }).catch(() => ({ stdout: 'HAS_STAGED' }));
      if (check.stdout.trim() === 'EMPTY') {
        throw gitHttpError(400, 'No staged changes to commit. Please stage files before committing.');
      }
    }

    const { stdout } = await this.executor.runShell(host, `cd ${qCwd} && git commit${amendFlag} -m ${qMsg}`, {
      timeoutMs: 15000,
    });
    const hashMatch = /\b([0-9a-f]{7,40})\b/i.exec(stdout);
    const status = await this.getStatus(host, cwd);
    return {
      ok: true,
      ...(hashMatch ? { hash: hashMatch[1] } : {}),
      status,
    };
  }

  async listBranches(host: HostConfig, cwd: string): Promise<GitBranchInfo[]> {
    this.assertShellAccess(host);
    if (!cwd) return [];
    const qCwd = shellQuote(cwd);
    const cmd = `cd ${qCwd} && git branch -a --format="%(HEAD)%09%(refname:short)%09%(upstream:short)%09%(upstream:track)" 2>/dev/null`;
    try {
      const { stdout } = await this.executor.runShell(host, cmd, { timeoutMs: 8000 });
      const branches: GitBranchInfo[] = [];
      for (const rawLine of stdout.split(/\r?\n/)) {
        if (!rawLine.trim()) continue;
        const cols = rawLine.split('\t');
        if (cols.length >= 4 || (cols.length >= 2 && (cols[0].trim() === '*' || cols[0].trim() === ''))) {
          const [headMark, rawName, remote, track] = cols;
          const name = (rawName || '').trim().replace(/^\*\s*/, '');
          if (!name) continue;
          const aheadM = /ahead (\d+)/.exec(track || '');
          const behindM = /behind (\d+)/.exec(track || '');
          branches.push({
            name,
            current: headMark.trim() === '*',
            ...(remote?.trim() ? { remote: remote.trim() } : {}),
            ...(aheadM ? { ahead: Number.parseInt(aheadM[1], 10) } : {}),
            ...(behindM ? { behind: Number.parseInt(behindM[1], 10) } : {}),
          });
        } else {
          const current = rawLine.trimStart().startsWith('*');
          const name = rawLine.replace(/^\s*\*?\s*/, '').split(/[\s\t]+/)[0];
          if (name) branches.push({ name, current });
        }
      }
      return branches;
    } catch {
      return [];
    }
  }

  async checkoutBranch(
    host: HostConfig,
    cwd: string,
    branch: string,
    create = false
  ): Promise<{ ok: true; branch: string; status: GitStatusResult }> {
    this.assertShellAccess(host);
    if (!cwd) throw gitHttpError(400, 'cwd is required');
    const safeBranch = assertSafeBranchName(branch);
    const qCwd = shellQuote(cwd);
    const qBranch = shellQuote(safeBranch);
    const cmd = create
      ? `cd ${qCwd} && git checkout -b ${qBranch}`
      : `cd ${qCwd} && git checkout ${qBranch}`;
    await this.executor.runShell(host, cmd, { timeoutMs: 12000 });
    const status = await this.getStatus(host, cwd);
    return { ok: true, branch: safeBranch, status };
  }

  async createBranch(
    host: HostConfig,
    cwd: string,
    branch: string
  ): Promise<{ ok: true; branch: string; status: GitStatusResult }> {
    return this.checkoutBranch(host, cwd, branch, true);
  }

  async deleteBranch(
    host: HostConfig,
    cwd: string,
    branch: string,
    force = false
  ): Promise<{ ok: true; branches: GitBranchInfo[] }> {
    this.assertShellAccess(host);
    if (!cwd) throw gitHttpError(400, 'cwd is required');
    const safeBranch = assertSafeBranchName(branch);
    const qCwd = shellQuote(cwd);
    const qBranch = shellQuote(safeBranch);
    const flag = force ? '-D' : '-d';
    const check = await this.executor.runShell(host, `cd ${qCwd} && git rev-parse --abbrev-ref HEAD`, {
      timeoutMs: 5000,
    });
    if (check.stdout.trim() === safeBranch) {
      throw gitHttpError(400, `Cannot delete currently checked-out branch: ${safeBranch}`);
    }
    await this.executor.runShell(host, `cd ${qCwd} && git branch ${flag} ${qBranch}`, { timeoutMs: 10000 });
    const branches = await this.listBranches(host, cwd);
    return { ok: true, branches };
  }

  async fetch(host: HostConfig, cwd: string): Promise<{ ok: true; output: string; status: GitStatusResult }> {
    this.assertShellAccess(host);
    if (!cwd) throw gitHttpError(400, 'cwd is required');
    const qCwd = shellQuote(cwd);
    const { stdout, stderr } = await this.executor.runShell(host, `cd ${qCwd} && git fetch --all --prune`, {
      timeoutMs: 30000,
    });
    const status = await this.getStatus(host, cwd);
    return {
      ok: true,
      output: [stdout, stderr].filter(Boolean).join('\n').trim() || 'Fetched.',
      status,
    };
  }

  async pull(host: HostConfig, cwd: string): Promise<{ ok: true; output: string }> {
    this.assertShellAccess(host);
    if (!cwd) throw gitHttpError(400, 'cwd is required');
    const qCwd = shellQuote(cwd);
    const { stdout, stderr } = await this.executor.runShell(host, `cd ${qCwd} && git pull`, {
      timeoutMs: 30000,
    });
    return { ok: true, output: [stdout, stderr].filter(Boolean).join('\n').trim() || 'Already up to date.' };
  }

  async push(host: HostConfig, cwd: string): Promise<{ ok: true; output: string }> {
    this.assertShellAccess(host);
    if (!cwd) throw gitHttpError(400, 'cwd is required');
    const qCwd = shellQuote(cwd);
    const cmd = [
      `cd ${qCwd}`,
      `if git rev-parse --abbrev-ref --symbolic-full-name @{u} >/dev/null 2>&1; then`,
      `  git push`,
      `else`,
      `  br=$(git rev-parse --abbrev-ref HEAD) && git push -u origin "$br"`,
      `fi`,
    ].join('\n');
    const { stdout, stderr } = await this.executor.runShell(host, cmd, {
      timeoutMs: 30000,
    });
    return { ok: true, output: [stdout, stderr].filter(Boolean).join('\n').trim() || 'Pushed.' };
  }

  /**
   * WB-GIT-04: Structured commit history log with `--graph` topology prefixes.
   */
  async getLog(host: HostConfig, cwd: string, limit = 30): Promise<GitCommitInfo[]> {
    this.assertShellAccess(host);
    if (!cwd) return [];
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const qCwd = shellQuote(cwd);
    const cmd = `cd ${qCwd} && git log --graph -n ${safeLimit} --date=iso-strict --pretty=format:"__COMMIT__%H%x09%h%x09%an%x09%ae%x09%aI%x09%P%x09%D%x09%s" 2>/dev/null`;
    try {
      const { stdout } = await this.executor.runShell(host, cmd, { timeoutMs: 10000, maxBuffer: 4 * 1024 * 1024 });
      const commits: GitCommitInfo[] = [];
      for (const line of stdout.split(/\r?\n/)) {
        const idx = line.indexOf('__COMMIT__');
        if (idx < 0) continue;
        const graphPrefix = line.slice(0, idx);
        const payload = line.slice(idx + '__COMMIT__'.length);
        const [sha, shortSha, author, email, date, parentsRaw, refsRaw, ...subjRest] = payload.split('\t');
        if (!sha) continue;
        const subject = subjRest.join('\t');
        const parents = (parentsRaw || '').split(' ').map((s) => s.trim()).filter(Boolean);
        const refs = (refsRaw || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        commits.push({
          sha,
          shortSha: shortSha || sha.slice(0, 7),
          author: author || 'Unknown',
          ...(email ? { email } : {}),
          date: date || new Date().toISOString(),
          subject,
          message: subject,
          ...(parents.length ? { parents } : {}),
          ...(refs.length ? { refs } : {}),
          ...(graphPrefix ? { graphPrefix } : {}),
        });
      }
      return commits;
    } catch {
      return [];
    }
  }

  /**
   * WB-GIT-04: Full historical commit inspection (changed files + stat + unified diff).
   */
  async getCommitDetail(host: HostConfig, cwd: string, sha: string): Promise<GitCommitDetail> {
    this.assertShellAccess(host);
    if (!cwd) throw gitHttpError(400, 'cwd is required');
    const safeSha = assertSafeCommitSha(sha);
    const qCwd = shellQuote(cwd);
    const qSha = shellQuote(safeSha);
    const cmd = [
      `cd ${qCwd}`,
      `git show -s --date=iso-strict --format="__META__%H%x09%h%x09%an%x09%ae%x09%aI%x09%P%x09%D%x09%s%n__BODY__%b__ENDBODY__" ${qSha}`,
      `echo "__NAMESTATUS__"`,
      `git show --name-status --format="" ${qSha}`,
      `echo "__NUMSTAT__"`,
      `git show --numstat --format="" ${qSha}`,
      `echo "__STAT__"`,
      `git show --stat --format="" ${qSha}`,
      `echo "__PATCH__"`,
      `git show --patch --format="" ${qSha}`,
    ].join(' && ');

    const { stdout } = await this.executor.runShell(host, cmd, {
      timeoutMs: 12000,
      maxBuffer: MAX_DIFF_BYTES * 3,
    });

    const metaMatch = /__META__([^\r\n]*)\r?\n__BODY__([\s\S]*?)__ENDBODY__/.exec(stdout);
    const [fullSha, shortSha, author, email, date, parentsRaw, refsRaw, ...subjRest] = (metaMatch?.[1] || '').split('\t');
    const subject = subjRest.join('\t');
    const body = (metaMatch?.[2] || '').trim();
    const commit: GitCommitInfo = {
      sha: fullSha || safeSha,
      shortSha: shortSha || safeSha.slice(0, 7),
      author: author || 'Unknown',
      ...(email ? { email } : {}),
      date: date || new Date().toISOString(),
      subject,
      message: body ? `${subject}\n\n${body}` : subject,
      parents: (parentsRaw || '').split(' ').filter(Boolean),
      refs: (refsRaw || '').split(',').map((s) => s.trim()).filter(Boolean),
    };

    const nameStatusSec = stdout.split('__NAMESTATUS__\n')[1]?.split('\n__NUMSTAT__')[0] || '';
    const numStatSec = stdout.split('__NUMSTAT__\n')[1]?.split('\n__STAT__')[0] || '';
    const statSec = stdout.split('__STAT__\n')[1]?.split('\n__PATCH__')[0] || '';
    const patchIdx = stdout.indexOf('__PATCH__\n');
    let patchSec = patchIdx >= 0 ? stdout.slice(patchIdx + '__PATCH__\n'.length) : '';
    if (patchSec.length > MAX_DIFF_BYTES) {
      patchSec = patchSec.slice(0, MAX_DIFF_BYTES) + '\n\n... [Diff 已截断至 128 KB]';
    }

    const statusByFile = new Map<string, { status: string; origPath?: string }>();
    for (const ln of nameStatusSec.split(/\r?\n/)) {
      if (!ln.trim()) continue;
      const parts = ln.split('\t');
      const code = parts[0]?.trim() || 'M';
      if (code.startsWith('R') && parts.length >= 3) {
        const fp = unquotePorcelainPath(parts[2]);
        if (!isSensitivePath(fp)) {
          statusByFile.set(fp, { status: 'R', origPath: unquotePorcelainPath(parts[1]) });
        }
      } else if (parts[1]) {
        const fp = unquotePorcelainPath(parts[1]);
        if (!isSensitivePath(fp)) {
          statusByFile.set(fp, { status: code[0] || 'M' });
        }
      }
    }

    const statsByFile = new Map<string, { adds: number; dels: number }>();
    for (const ln of numStatSec.split(/\r?\n/)) {
      if (!ln.trim()) continue;
      const parts = ln.split('\t');
      if (parts.length >= 3) {
        const adds = Number.parseInt(parts[0], 10) || 0;
        const dels = Number.parseInt(parts[1], 10) || 0;
        let fp = unquotePorcelainPath(parts.slice(2).join('\t'));
        if (fp.includes(' => ')) {
          fp = fp.replace(/\{([^{}]*)\s*=>\s*([^{}]*)\}/g, '$2').replace(/^.*\s*=>\s*/, '');
        }
        statsByFile.set(fp, { adds, dels });
      }
    }

    const files: GitChangedFile[] = [];
    for (const [fp, stInfo] of statusByFile.entries()) {
      const nums = statsByFile.get(fp) ?? { adds: 0, dels: 0 };
      files.push({
        path: fp,
        status: stInfo.status,
        ...(stInfo.origPath ? { origPath: stInfo.origPath } : {}),
        adds: nums.adds,
        dels: nums.dels,
      });
    }

    return {
      commit,
      files,
      diff: patchSec || '(Empty commit diff)',
      stat: statSec.trim(),
    };
  }

  /**
   * WB-GIT-03: Real diff-driven AI commit message generation (`POST /api/git/generate-message`).
   * Uses staged diff (`git diff --cached`), falling back to unstaged + untracked changes when index is clean.
   */
  async generateCommitMessage(
    host: HostConfig,
    cwd: string,
    aiGenerator?: (prompt: string) => Promise<string | null>
  ): Promise<{ message: string; source: 'ai' | 'diff-analyzer' }> {
    this.assertShellAccess(host);
    if (!cwd) throw gitHttpError(400, 'cwd is required');
    const status = await this.getStatus(host, cwd);
    if (!status.isRepo) {
      throw gitHttpError(400, 'Directory is not a git repository');
    }

    const stagedFiles = status.files.filter((f) => f.staged);
    const targetFiles = stagedFiles.length > 0 ? stagedFiles : status.files;
    if (targetFiles.length === 0) {
      throw gitHttpError(400, 'Working tree is clean; nothing to generate a commit message for');
    }

    const diffRes =
      stagedFiles.length > 0
        ? await this.getAllDiffs(host, cwd, { cached: true })
        : await this.getAllDiffs(host, cwd, { cached: false });
    const recentCommits = await this.getLog(host, cwd, 5);
    const recentSubjects = recentCommits.map((c) => c.subject).join('\n');
    const diffExcerpt = diffRes.diff.slice(0, 12000);

    const prompt = [
      'Generate a concise, high-signal Conventional Commits git commit message (subject line <= 72 chars, optional short bullet body if multiple logical changes) for the following git diff.',
      'Output ONLY the raw commit message text with no markdown code fences or commentary.',
      recentSubjects ? `\nRecent commit style in this repo:\n${recentSubjects}` : '',
      `\nChanged files:\n${targetFiles.map((f) => `${f.status} ${f.path}`).join('\n')}`,
      `\nDiff:\n${diffExcerpt}`,
    ].join('\n');

    if (aiGenerator) {
      try {
        const generated = await aiGenerator(prompt);
        if (generated && generated.trim()) {
          const cleaned = generated
            .trim()
            .replace(/^```[a-z]*\r?\n?/i, '')
            .replace(/\r?\n?```$/i, '')
            .trim();
          if (cleaned) {
            return { message: cleaned, source: 'ai' };
          }
        }
      } catch {
        // Fall through to CLI or semantic diff analyzer
      }
    }

    return {
      message: synthesizeSemanticCommitMessage(diffExcerpt, targetFiles),
      source: 'diff-analyzer',
    };
  }
}
