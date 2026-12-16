import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { HostConfig } from '../../shared/types.js';

const execFileAsync = promisify(execFile);

export function sanitizeChildEnv(env?: Readonly<NodeJS.ProcessEnv>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...(env ?? process.env) };
  const home = out.HOME || os.homedir();
  const extraPaths = [
    path.join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ];
  const existingPath = out.PATH || '/usr/bin:/bin';
  const parts = existingPath.split(path.delimiter).filter(Boolean);
  const merged = [...extraPaths.filter((p) => !parts.includes(p)), ...parts];
  out.PATH = merged.join(path.delimiter);
  return out;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  route: string;
  latencyMs: number;
}

export interface ExecBufferResult {
  stdout: Buffer;
  stderr: string;
  route: string;
  latencyMs: number;
}

function ensureSshControlDir(): string {
  const baseDir = process.env.DSH_MOBILE_DATA_DIR || path.join(os.homedir(), '.dsh-mobile');
  const sshDir = path.join(baseDir, 'ssh');
  try {
    fs.mkdirSync(sshDir, { recursive: true, mode: 0o700 });
  } catch {
    const tmpSshDir = path.join(os.tmpdir(), `dsh-ssh-${process.getuid?.() ?? process.pid}`);
    fs.mkdirSync(tmpSshDir, { recursive: true, mode: 0o700 });
    return tmpSshDir;
  }
  return sshDir;
}

export function buildSshTransportArgs(host: HostConfig, target: string): { args: string[]; destination: string } {
  const controlDir = ensureSshControlDir();
  const controlPath = path.join(controlDir, 'cm-%C');
  const args: string[] = [
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=4',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'ForwardAgent=no',
    '-o', 'ForwardX11=no',
    '-o', 'RemoteCommand=none',
    '-o', 'ControlMaster=auto',
    '-o', `ControlPath=${controlPath}`,
    '-o', 'ControlPersist=120s',
  ];
  if (typeof host.sshPort === 'number' && host.sshPort > 0 && host.sshPort <= 65535) {
    args.push('-p', String(host.sshPort));
  }
  if (host.sshIdentityFile && host.sshIdentityFile.trim()) {
    const idFile = host.sshIdentityFile.trim().startsWith('~/')
      ? path.join(os.homedir(), host.sshIdentityFile.trim().slice(2))
      : host.sshIdentityFile.trim();
    args.push('-i', idFile);
  }
  const destination =
    host.sshUser && host.sshUser.trim() && !target.includes('@')
      ? `${host.sshUser.trim()}@${target}`
      : target;
  return { args, destination };
}

export function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export function expandRemoteTilde(p: string): string {
  if (p === '~') return '$HOME';
  if (p.startsWith('~/')) return `"$HOME"/${shellQuote(p.slice(2))}`;
  return shellQuote(p);
}

function isLocalExecHost(host: HostConfig): boolean {
  if (host.kind === 'local') return true;
  if (host.sshHost && host.sshHost.trim()) return false;
  if (host.dshUrl) {
    try {
      const u = new URL(host.dshUrl);
      return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1';
    } catch {
      return false;
    }
  }
  return false;
}

export class HostExecutor {
  private preferredRoute = new Map<string, string>();
  private remoteHomes = new Map<string, string>();

  isLocalHost(host: HostConfig): boolean {
    return isLocalExecHost(host);
  }

  hasShellAccess(host: HostConfig): boolean {
    return isLocalExecHost(host) || this.candidateRoutes(host).length > 0;
  }

  /**
   * Resolve the active SSH destination for a host.
   * Local hosts return 'local'; remote hosts without any SSH target return ''
   * (never the DSH HTTP(S) URL, which is not an SSH destination).
   */
  getActiveRoute(host: HostConfig): string {
    if (isLocalExecHost(host)) return 'local';
    const candidates = this.candidateRoutes(host);
    if (candidates.length === 0) return '';
    const preferred = this.preferredRoute.get(host.id);
    if (preferred && candidates.includes(preferred)) return preferred;
    return candidates[0] ?? '';
  }

  getCachedRemoteHome(host: HostConfig): string | undefined {
    if (isLocalExecHost(host)) return os.homedir();
    return this.remoteHomes.get(host.id) || host.remoteHome;
  }

  setCachedRemoteHome(hostId: string, homeDir: string): void {
    if (homeDir && homeDir.startsWith('/')) {
      this.remoteHomes.set(hostId, homeDir);
    }
  }

  async resolveRemoteHome(host: HostConfig): Promise<string> {
    if (isLocalExecHost(host)) return os.homedir();
    const cached = this.remoteHomes.get(host.id) || host.remoteHome;
    if (cached && cached.startsWith('/')) return cached;
    if (host.sshHost || host.fallbackSshHost) {
      try {
        const { stdout } = await this.runShell(host, 'printf "%s" "$HOME"', { timeoutMs: 5000 });
        const detected = stdout.trim();
        if (detected.startsWith('/')) {
          this.remoteHomes.set(host.id, detected);
          return detected;
        }
      } catch {
        // Fall back to workspace heuristic
      }
    }
    const firstWs = host.defaultWorkspaces.find((w) => w.startsWith('/home/') || w.startsWith('/Users/'));
    if (firstWs) {
      const parts = firstWs.split('/').filter(Boolean);
      if (parts.length >= 2) return `/${parts[0]}/${parts[1]}`;
    }
    return host.platform === 'darwin' ? '/Users/shared' : '/root';
  }

  private candidateRoutes(host: HostConfig): string[] {
    if (isLocalExecHost(host)) return ['local'];
    const routes: string[] = [];
    const pref = this.preferredRoute.get(host.id)?.trim();
    if (pref && !/^https?:\/\//i.test(pref) && !routes.includes(pref)) routes.push(pref);
    const sshHost = host.sshHost?.trim();
    if (sshHost && !routes.includes(sshHost)) routes.push(sshHost);
    const fallback = host.fallbackSshHost?.trim();
    if (fallback && !routes.includes(fallback)) routes.push(fallback);
    return routes;
  }

  async probe(
    host: HostConfig
  ): Promise<{ reachable: boolean; route: string; latencyMs: number | null; remoteHome?: string; error?: string }> {
    if (isLocalExecHost(host)) {
      const localHome = os.homedir();
      this.remoteHomes.set(host.id, localHome);
      return { reachable: true, route: 'local', latencyMs: 0, remoteHome: localHome };
    }
    const candidates = this.candidateRoutes(host);
    if (candidates.length === 0) {
      return { reachable: false, route: host.dshUrl ?? '', latencyMs: null, error: 'No SSH host configured' };
    }
    let lastErr = 'No SSH host configured';
    for (const target of candidates) {
      const start = Date.now();
      try {
        const { args, destination } = buildSshTransportArgs(host, target);
        const { stdout } = await execFileAsync('ssh', [...args, '-T', '--', destination, 'printf "%s\\n" "$HOME"'], {
          timeout: 6000,
          maxBuffer: 64 * 1024,
        });
        const latencyMs = Date.now() - start;
        const remoteHome = stdout.trim().split(/\r?\n/)[0]?.trim();
        if (remoteHome && remoteHome.startsWith('/')) {
          this.remoteHomes.set(host.id, remoteHome);
        }
        this.preferredRoute.set(host.id, target);
        return {
          reachable: true,
          route: target,
          latencyMs,
          ...(remoteHome && remoteHome.startsWith('/') ? { remoteHome } : {}),
        };
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err);
      }
    }
    return { reachable: false, route: candidates[0] ?? '', latencyMs: null, error: lastErr };
  }

  async runShell(
    host: HostConfig,
    command: string,
    opts?: { stdin?: string; timeoutMs?: number; maxBuffer?: number }
  ): Promise<ExecResult> {
    const res = await this.runShellBuffer(host, command, opts);
    return {
      stdout: res.stdout.toString('utf8'),
      stderr: res.stderr,
      route: res.route,
      latencyMs: res.latencyMs,
    };
  }

  async runShellBuffer(
    host: HostConfig,
    command: string,
    opts?: { stdin?: string; timeoutMs?: number; maxBuffer?: number }
  ): Promise<ExecBufferResult> {
    const timeoutMs = opts?.timeoutMs ?? 12000;
    const maxBuffer = opts?.maxBuffer ?? 8 * 1024 * 1024;

    if (isLocalExecHost(host)) {
      const start = Date.now();
      const { stdout, stderr } = await runChildWithInput('/bin/sh', ['-c', command], {
        input: opts?.stdin,
        timeoutMs,
        maxBuffer,
        env: sanitizeChildEnv(process.env),
      });
      return { stdout, stderr, route: 'local', latencyMs: Date.now() - start };
    }

    const candidates = this.candidateRoutes(host);
    if (candidates.length === 0) {
      throw new Error(`Host "${host.name}" has no SSH fallback configured for shell execution`);
    }
    let lastError: unknown;
    for (const target of candidates) {
      const start = Date.now();
      try {
        const remoteCommand = `export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; ${command}`;
        const { args, destination } = buildSshTransportArgs(host, target);
        const { stdout, stderr } = await runChildWithInput(
          'ssh',
          [...args, '-T', '--', destination, remoteCommand],
          { input: opts?.stdin, timeoutMs, maxBuffer }
        );
        this.preferredRoute.set(host.id, target);
        return { stdout, stderr, route: target, latencyMs: Date.now() - start };
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  spawnRemoteShell(
    host: HostConfig,
    remoteCommand: string
  ): { proc: ChildProcessWithoutNullStreams; route: string } {
    if (isLocalExecHost(host)) {
      const proc = spawn('/bin/sh', ['-c', remoteCommand], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: sanitizeChildEnv(process.env),
      });
      return { proc, route: 'local' };
    }
    const target = this.getActiveRoute(host);
    if (!target) {
      throw new Error(`Host "${host.name}" has no SSH access configured for shell execution`);
    }
    const { args, destination } = buildSshTransportArgs(host, target);
    const fullRemoteCmd = `export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; ${remoteCommand}`;
    const proc = spawn('ssh', [...args, '-T', '--', destination, fullRemoteCmd], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: sanitizeChildEnv(process.env),
    });
    return { proc, route: target };
  }
}

function runChildWithInput(
  file: string,
  args: string[],
  opts: { input?: string; timeoutMs: number; maxBuffer: number; env?: NodeJS.ProcessEnv }
): Promise<{ stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: opts.env,
    });

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill('SIGTERM');
        reject(new Error(`Command timed out after ${opts.timeoutMs}ms`));
      }
    }, opts.timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > opts.maxBuffer) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          child.kill('SIGTERM');
          reject(new Error('Command stdout exceeded maxBuffer'));
        }
        return;
      }
      outChunks.push(chunk);
    });

    child.stderr.on('data', (chunk: Buffer) => {
      errChunks.push(chunk);
    });

    child.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(outChunks);
      const stderr = Buffer.concat(errChunks).toString('utf8');
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(new Error(stderr.trim() || `Exited with code ${code}`));
      }
    });

    if (opts.input !== undefined) {
      child.stdin.write(opts.input);
    }
    child.stdin.end();
  });
}
