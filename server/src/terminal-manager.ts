import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import type { WebSocket } from 'ws';
import type { HostConfig, TerminalTab, WsEvent } from '../../shared/types.js';
import type { DshGatewayManager } from './dsh-gateway.js';
import type { LogicalStreamHandle } from './dsh-mux-client.js';
import { parseUnifiedSessionId } from './dsh-peer-ids.js';
import { buildSshTransportArgs, HostExecutor, sanitizeChildEnv, shellQuote } from './ssh-exec.js';

const MAX_BUFFER_BYTES = 64 * 1024;
const MAX_CONCURRENT_TABS = 8;
const INBAND_RESIZE_PREFIX = '\x00\x1b]9999;resize;';

export const PYTHON_PTY_BRIDGE = `
import fcntl, json, os, pty, select, signal, struct, sys, termios

cwd = sys.argv[1] if len(sys.argv) > 1 and sys.argv[1] else os.path.expanduser("~")
cols = int(sys.argv[2]) if len(sys.argv) > 2 else 80
rows = int(sys.argv[3]) if len(sys.argv) > 3 else 24

if cwd == "~":
    cwd = os.path.expanduser("~")
elif cwd.startswith("~/"):
    cwd = os.path.join(os.path.expanduser("~"), cwd[2:])

try:
    os.chdir(cwd)
except Exception:
    try:
        os.chdir(os.path.expanduser("~"))
    except Exception:
        pass

shell = os.environ.get("SHELL") or "/bin/sh"
pid, master_fd = pty.fork()
if pid == 0:
    os.environ["TERM"] = os.environ.get("TERM") or "xterm-256color"
    os.execvp(shell, [shell, "-i"])

def set_winsize(r, c):
    try:
        fcntl.ioctl(master_fd, termios.TIOCSWINSZ, struct.pack("HHHH", max(1, r), max(1, c), 0, 0))
    except Exception:
        pass

def forward_shutdown(signum, frame):
    try:
        os.kill(pid, signal.SIGHUP)
    except Exception:
        pass
    try:
        os.close(master_fd)
    except Exception:
        pass
    sys.exit(0)

signal.signal(signal.SIGTERM, forward_shutdown)
signal.signal(signal.SIGHUP, forward_shutdown)

set_winsize(rows, cols)

ctrl_fd = None
try:
    os.fstat(3)
    ctrl_fd = 3
except Exception:
    ctrl_fd = None

stdin_fd = sys.stdin.fileno()
stdout_fd = sys.stdout.fileno()
watch_fds = [master_fd, stdin_fd]
if ctrl_fd is not None:
    watch_fds.append(ctrl_fd)

MARKER = b"\\x00\\x1b]9999;resize;"
in_buf = b""
ctrl_buf = b""
stdin_open = True

def process_stdin_bytes(chunk):
    global in_buf
    in_buf += chunk
    while True:
        idx = in_buf.find(MARKER)
        if idx == -1:
            # Hold back any trailing prefix of MARKER (starts with \\x00)
            nul_idx = in_buf.rfind(b"\\x00")
            if nul_idx != -1 and MARKER.startswith(in_buf[nul_idx:]):
                if nul_idx > 0:
                    os.write(master_fd, in_buf[:nul_idx])
                in_buf = in_buf[nul_idx:]
            else:
                if in_buf:
                    os.write(master_fd, in_buf)
                    in_buf = b""
            break
        if idx > 0:
            os.write(master_fd, in_buf[:idx])
            in_buf = in_buf[idx:]
        end_idx = in_buf.find(b"\\x07", len(MARKER))
        if end_idx == -1:
            if len(in_buf) > 64:
                # Malformed marker; flush first byte and continue
                os.write(master_fd, in_buf[:1])
                in_buf = in_buf[1:]
                continue
            break
        payload = in_buf[len(MARKER):end_idx].decode("ascii", "ignore")
        in_buf = in_buf[end_idx + 1:]
        parts = payload.split(";")
        if len(parts) == 2:
            try:
                set_winsize(int(parts[1]), int(parts[0]))
            except Exception:
                pass

while True:
    try:
        rfds, _, _ = select.select(watch_fds, [], [], 0.25)
    except Exception:
        break

    if master_fd in rfds:
        try:
            data = os.read(master_fd, 4096)
            if not data:
                break
            os.write(stdout_fd, data)
        except OSError:
            break

    if stdin_fd in rfds and stdin_open:
        try:
            data = os.read(stdin_fd, 4096)
            if not data:
                stdin_open = False
                if stdin_fd in watch_fds:
                    watch_fds.remove(stdin_fd)
            else:
                process_stdin_bytes(data)
        except OSError:
            stdin_open = False
            if stdin_fd in watch_fds:
                watch_fds.remove(stdin_fd)

    if ctrl_fd is not None and ctrl_fd in rfds:
        try:
            chunk = os.read(ctrl_fd, 4096)
            if not chunk:
                if ctrl_fd in watch_fds:
                    watch_fds.remove(ctrl_fd)
                ctrl_fd = None
            else:
                ctrl_buf += chunk
                while b"\\n" in ctrl_buf:
                    line, ctrl_buf = ctrl_buf.split(b"\\n", 1)
                    try:
                        cmd = json.loads(line.decode("utf-8"))
                        if "cols" in cmd and "rows" in cmd:
                            set_winsize(int(cmd["rows"]), int(cmd["cols"]))
                    except Exception:
                        pass
        except OSError:
            if ctrl_fd in watch_fds:
                watch_fds.remove(ctrl_fd)
            ctrl_fd = None

    try:
        wpid, status = os.waitpid(pid, os.WNOHANG)
        if wpid == pid:
            break
    except ChildProcessError:
        break

try:
    os.close(master_fd)
except Exception:
    pass
`;

// eslint-disable-next-line no-control-regex
const OSC_7_RE = /\x1b\]7;file:\/\/[^/]*(\/[^\x07\x1b]+)(?:\x07|\x1b\\)/g;
// eslint-disable-next-line no-control-regex
const OSC_TITLE_RE = /\x1b\][02];([^\x07\x1b]{1,160})(?:\x07|\x1b\\)/g;

export function parseOscMetadata(text: string): { cwd?: string; title?: string } {
  let cwd: string | undefined;
  let title: string | undefined;

  let m: RegExpExecArray | null;
  OSC_7_RE.lastIndex = 0;
  while ((m = OSC_7_RE.exec(text)) !== null) {
    try {
      cwd = decodeURIComponent(m[1]);
    } catch {
      cwd = m[1];
    }
  }

  OSC_TITLE_RE.lastIndex = 0;
  while ((m = OSC_TITLE_RE.exec(text)) !== null) {
    const candidate = m[1].trim();
    if (candidate) title = candidate;
  }

  return { ...(cwd ? { cwd } : {}), ...(title ? { title } : {}) };
}

function decodeRingBufferSnapshot(buf: Buffer): string {
  if (buf.length === 0) return '';
  // Skip up to 3 leading UTF-8 continuation bytes if ring buffer truncation sliced mid-codepoint
  let start = 0;
  while (start < Math.min(3, buf.length) && (buf[start] & 0xc0) === 0x80) {
    start++;
  }
  return buf.subarray(start).toString('utf8');
}

interface TabRuntime {
  tab: TerminalTab;
  host: HostConfig;
  buffer: Buffer;
  decoder: StringDecoder;
  oscRemainder: string;
  clients: Set<WebSocket>;
  proc: ChildProcess | null;
  muxStream: LogicalStreamHandle | null;
  ctrlStream: NodeJS.WritableStream | null;
  supportsInBandResize: boolean;
  cols: number;
  rows: number;
  isPty: boolean;
  /** Monotonic uplink sequence for the current DSH `terminal/attach` stream. */
  dshSeq: number;
  /** Whether the DSH terminal currently accepts writes. */
  dshWritable: boolean;
}

export class TerminalManager {
  private tabs = new Map<string, TabRuntime>();
  private listeners = new Set<(ev: WsEvent) => void>();
  private getShellSetupScript?: () => string;
  private dshGateway?: DshGatewayManager;

  constructor(
    private executor: HostExecutor,
    opts?: { getShellSetupScript?: () => string; dshGateway?: DshGatewayManager }
  ) {
    this.getShellSetupScript = opts?.getShellSetupScript;
    this.dshGateway = opts?.dshGateway;
  }

  onEvent(fn: (ev: WsEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(ev: WsEvent): void {
    for (const fn of this.listeners) {
      try {
        fn(ev);
      } catch {
        // ignore
      }
    }
  }

  listTabs(): TerminalTab[] {
    return Array.from(this.tabs.values()).map((r) => ({ ...r.tab }));
  }

  getTab(tabId: string): TerminalTab | undefined {
    const r = this.tabs.get(tabId);
    return r ? { ...r.tab } : undefined;
  }

  getBufferSize(tabId: string): number {
    return this.tabs.get(tabId)?.buffer.length ?? 0;
  }

  getTabDimensions(tabId: string): { cols: number; rows: number } | undefined {
    const rt = this.tabs.get(tabId);
    return rt ? { cols: rt.cols, rows: rt.rows } : undefined;
  }

  appendOutputForTest(tabId: string, data: string | Buffer): void {
    const rt = this.tabs.get(tabId);
    if (!rt) return;
    this.appendBuffer(rt, data);
  }

  private appendBuffer(rt: TabRuntime, chunk: string | Buffer): void {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    if (buf.length === 0) return;
    let combined = rt.buffer.length > 0 ? Buffer.concat([rt.buffer, buf]) : buf;
    if (combined.length > MAX_BUFFER_BYTES) {
      combined = combined.subarray(combined.length - MAX_BUFFER_BYTES);
    }
    rt.buffer = combined;

    const text = typeof chunk === 'string' ? chunk : rt.decoder.write(chunk);
    if (!text) return;

    // Parse OSC 7 (CWD) and OSC 0/2 (Title) live metadata updates (even across split chunks)
    const oscWindow = rt.oscRemainder + text;
    const osc = parseOscMetadata(oscWindow);
    // eslint-disable-next-line no-control-regex
    const pendingOsc = /(\x1b(?:\][^\x07\x1b]*(?:\x1b)?)?)$/.exec(oscWindow);
    rt.oscRemainder = pendingOsc && pendingOsc[1].length <= 512 ? pendingOsc[1] : '';
    let metaChanged = false;
    if (osc.cwd && osc.cwd !== rt.tab.cwd) {
      rt.tab.cwd = osc.cwd;
      metaChanged = true;
    }
    if (osc.title && osc.title !== rt.tab.title) {
      rt.tab.title = osc.title;
      metaChanged = true;
    }

    const frame = JSON.stringify({ type: 'output', data: text });
    const metaFrame = metaChanged
      ? JSON.stringify({ type: 'meta', cwd: rt.tab.cwd, title: rt.tab.title })
      : null;

    for (const ws of rt.clients) {
      if (ws.readyState === ws.OPEN) {
        ws.send(frame);
        if (metaFrame) ws.send(metaFrame);
      }
    }
  }

  createTab(host: HostConfig, cwd: string, title?: string): TerminalTab {
    const runningCount = Array.from(this.tabs.values()).filter((r) => r.tab.status === 'running').length;
    if (runningCount >= MAX_CONCURRENT_TABS) {
      throw Object.assign(new Error(`Maximum concurrent terminal tabs (${MAX_CONCURRENT_TABS}) reached`), {
        statusCode: 429,
      });
    }

    const resolvedCwd =
      cwd?.trim() || host.defaultWorkspaces[0] || (this.executor.isLocalHost(host) ? os.homedir() : '~');
    const id = `term-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const tab: TerminalTab = {
      id,
      hostId: host.id,
      backend: 'ssh-pty',
      cwd: resolvedCwd,
      title: (title || '').trim() || `${host.name} Shell`,
      status: 'running',
      createdAt: new Date().toISOString(),
    };

    this.tabs.set(id, {
      tab,
      host,
      buffer: Buffer.alloc(0),
      decoder: new StringDecoder('utf8'),
      oscRemainder: '',
      clients: new Set(),
      proc: null,
      muxStream: null,
      ctrlStream: null,
      supportsInBandResize: false,
      cols: 80,
      rows: 24,
      isPty: false,
      dshSeq: 0,
      dshWritable: true,
    });
    this.emit({ type: 'terminal_created', tab: { ...tab } });
    return { ...tab };
  }

  /**
   * Prefer DSH native `terminal/create` + `terminal/attach` mux duplex stream when a DSH
   * sessionId is supplied and the host supports it; transparently fall back to SSH/local PTY.
   */
  async createTabForHost(
    host: HostConfig,
    cwd: string,
    title?: string,
    sessionId?: string
  ): Promise<TerminalTab> {
    const runningCount = Array.from(this.tabs.values()).filter((r) => r.tab.status === 'running').length;
    if (runningCount >= MAX_CONCURRENT_TABS) {
      throw Object.assign(new Error(`Maximum concurrent terminal tabs (${MAX_CONCURRENT_TABS}) reached`), {
        statusCode: 429,
      });
    }

    let dshError: string | undefined;
    if (sessionId && this.dshGateway && this.dshGateway.isHostConnected(host.id)) {
      const parsed = parseUnifiedSessionId(sessionId);
      if (parsed && parsed.hostId === host.id) {
        try {
          const rpc = await this.dshGateway.getRpcClient(host.id);
          const mux = this.dshGateway.getMuxClient(host.id);
          // DSH `terminal/create` requires a stable caller-generated id matching /^[\w-]{1,128}$/
          // and rejects extra fields such as cwd/title.
          const dshRequestId = `term_${crypto.randomBytes(4).toString('hex')}`;
          const created = await rpc.call<Record<string, unknown>>('terminal/create', {
            agentId: parsed.rawId,
            request: {
              id: dshRequestId,
              cols: 80,
              rows: 24,
            },
          });
          if (created.ok && created.value && typeof created.value.id === 'string' && mux?.isOpen()) {
            const dshTermId = created.value.id;
            const id = `dsh-term-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
            const tab: TerminalTab = {
              id,
              hostId: host.id,
              sessionId,
              dshTerminalId: dshTermId,
              backend: 'dsh-mux',
              cwd: typeof created.value.cwd === 'string' ? created.value.cwd : cwd || '~',
              title: typeof created.value.title === 'string' ? created.value.title : title || `${host.name} Terminal`,
              status: 'running',
              createdAt: new Date().toISOString(),
            };
            const rt: TabRuntime = {
              tab,
              host,
              buffer: Buffer.alloc(0),
              decoder: new StringDecoder('utf8'),
              oscRemainder: '',
              clients: new Set(),
              proc: null,
              muxStream: null,
              ctrlStream: null,
              supportsInBandResize: false,
              cols: 80,
              rows: 24,
              isPty: true,
              dshSeq: 0,
              dshWritable: true,
            };
            rt.muxStream = mux.openStream(
              'terminal/attach',
              { agentId: parsed.rawId, id: dshTermId },
              {
                onItem: (frame) => {
                  if (!frame || typeof frame !== 'object') return;
                  const f = frame as Record<string, unknown>;
                  const applyInfo = (infoRaw: unknown) => {
                    if (!infoRaw || typeof infoRaw !== 'object') return;
                    const info = infoRaw as Record<string, unknown>;
                    if (typeof info.title === 'string' && info.title && info.title !== rt.tab.title) {
                      rt.tab.title = info.title;
                    }
                    if (typeof info.cwd === 'string' && info.cwd && info.cwd !== rt.tab.cwd) {
                      rt.tab.cwd = info.cwd;
                    }
                    if (typeof info.cols === 'number' && info.cols > 0) rt.cols = info.cols;
                    if (typeof info.rows === 'number' && info.rows > 0) rt.rows = info.rows;
                    if (info.state === 'exited' || info.state === 'failed') {
                      rt.tab.status = 'closed';
                    }
                  };
                  const frameType = typeof f.type === 'string' ? f.type : '';
                  if (frameType === 'snapshot') {
                    applyInfo(f.info);
                    if (typeof f.writable === 'boolean') rt.dshWritable = f.writable;
                    if (typeof f.screen === 'string' && f.screen) {
                      rt.buffer = Buffer.alloc(0);
                      rt.decoder = new StringDecoder('utf8');
                      this.appendBuffer(rt, f.screen);
                    } else if (typeof f.snapshot === 'string' && f.snapshot) {
                      rt.buffer = Buffer.alloc(0);
                      rt.decoder = new StringDecoder('utf8');
                      this.appendBuffer(rt, f.snapshot);
                    }
                    return;
                  }
                  if (frameType === 'output') {
                    if (typeof f.data === 'string' && f.data) {
                      this.appendBuffer(rt, f.data);
                    } else if (typeof f.screen === 'string' && f.screen) {
                      this.appendBuffer(rt, f.screen);
                    }
                    return;
                  }
                  if (frameType === 'state') {
                    applyInfo(f.info);
                    if (typeof f.writable === 'boolean') rt.dshWritable = f.writable;
                    return;
                  }
                  if (frameType === 'ack') {
                    const refusal = typeof f.refusal === 'string' ? f.refusal : '';
                    if (refusal === 'not-running') {
                      rt.tab.status = 'closed';
                    } else if (refusal === 'read-only') {
                      rt.dshWritable = false;
                    }
                    return;
                  }
                  if (frameType === 'refusal') {
                    const reason =
                      typeof f.reason === 'string'
                        ? f.reason
                        : typeof f.message === 'string'
                          ? f.message
                          : 'refused';
                    if (reason === 'not-running') rt.tab.status = 'closed';
                    return;
                  }
                  // Legacy / tolerant fallbacks
                  if (typeof f.data === 'string' && f.data) {
                    this.appendBuffer(rt, f.data);
                  } else if (typeof f.screen === 'string' && f.screen) {
                    this.appendBuffer(rt, f.screen);
                  } else if (typeof f.snapshot === 'string' && f.snapshot) {
                    this.appendBuffer(rt, f.snapshot);
                  }
                },
                onEnd: () => {
                  rt.tab.status = 'closed';
                },
                onError: () => {
                  rt.tab.status = 'closed';
                },
              }
            );
            this.tabs.set(id, rt);
            this.emit({ type: 'terminal_created', tab: { ...tab } });
            return { ...tab };
          }
        } catch (err) {
          dshError = err instanceof Error ? err.message : String(err);
        }
      }
    }
    if (!this.executor.hasShellAccess(host)) {
      throw Object.assign(
        new Error(
          sessionId
            ? `当前 DSH 远端主机「${host.name}」未配置 SSH，且原生终端创建/连接失败${
                dshError ? `（${dshError}）` : ''
              }，无法创建终端`
            : `当前 DSH 远端主机「${host.name}」未配置 SSH，且未提供会话 ID，无法创建终端`
        ),
        { statusCode: 501 }
      );
    }
    return this.createTab(host, cwd, title);
  }

  private sendDshFrame(
    rt: TabRuntime,
    frame: { type: 'write'; data: string } | { type: 'resize'; cols: number; rows: number }
  ): boolean {
    if (!rt.muxStream) return false;
    rt.dshSeq += 1;
    const payload =
      frame.type === 'write'
        ? { type: 'write', sequence: rt.dshSeq, data: frame.data }
        : { type: 'resize', sequence: rt.dshSeq, cols: frame.cols, rows: frame.rows };
    return rt.muxStream.send(payload);
  }

  private ensureProcess(rt: TabRuntime, cols = 80, rows = 24): void {
    if (rt.proc && !rt.proc.killed && rt.proc.exitCode === null) {
      return;
    }

    rt.cols = Math.max(20, Math.min(400, Math.floor(cols)));
    rt.rows = Math.max(5, Math.min(200, Math.floor(rows)));
    const cwd = rt.tab.cwd;

    if (this.executor.isLocalHost(rt.host)) {
      const effectiveCwd = cwd.startsWith('~/')
        ? `${os.homedir()}/${cwd.slice(2)}`
        : cwd === '~'
          ? os.homedir()
          : cwd;
      const safeCwd = fs.existsSync(effectiveCwd) ? effectiveCwd : os.homedir();
      try {
        const proc = spawn(
          'python3',
          ['-u', '-c', PYTHON_PTY_BRIDGE, safeCwd, String(rt.cols), String(rt.rows)],
          {
            stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
            env: sanitizeChildEnv(process.env),
          }
        );
        rt.proc = proc;
        rt.ctrlStream = (proc.stdio[3] as NodeJS.WritableStream | null) ?? null;
        rt.supportsInBandResize = true;
        rt.isPty = true;
        this.wireProcessEvents(rt, proc, true, safeCwd);
        this.injectSetupScript(proc);
        return;
      } catch {
        this.spawnPipedFallback(rt, safeCwd);
        return;
      }
    }

    // Remote SSH host: run PYTHON_PTY_BRIDGE via multiplexed OpenSSH transport so dynamic PTY resize works!
    const target = this.executor.getActiveRoute(rt.host);
    if (!target) {
      rt.tab.status = 'closed';
      return;
    }
    const { args, destination } = buildSshTransportArgs(rt.host, target);
    const remoteCmd = [
      `if command -v python3 >/dev/null 2>&1; then`,
      `  exec python3 -u -c ${shellQuote(PYTHON_PTY_BRIDGE)} ${shellQuote(cwd)} ${rt.cols} ${rt.rows};`,
      `else`,
      `  cd ${shellQuote(cwd)} 2>/dev/null || cd ~; export TERM=xterm-256color; exec \${SHELL:-/bin/sh} -i;`,
      `fi`,
    ].join(' ');

    const proc = spawn('ssh', [...args, '-T', '--', destination, remoteCmd], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: sanitizeChildEnv(process.env),
    });
    rt.proc = proc;
    rt.ctrlStream = null;
    rt.supportsInBandResize = true;
    rt.isPty = true;
    this.wireProcessEvents(rt, proc, false, cwd);
    this.injectSetupScript(proc);
  }

  private injectSetupScript(proc: ChildProcess): void {
    const setup = this.getShellSetupScript?.().trim();
    if (setup && proc.stdin && !proc.stdin.destroyed) {
      proc.stdin.write(`${setup}\n`);
    }
  }

  private spawnPipedFallback(rt: TabRuntime, safeCwd: string): void {
    const proc = spawn('/bin/sh', ['-s'], {
      cwd: safeCwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: sanitizeChildEnv(process.env),
    });
    rt.proc = proc;
    rt.ctrlStream = null;
    rt.supportsInBandResize = false;
    rt.isPty = false;
    this.wireProcessEvents(rt, proc, false, safeCwd);
    this.injectSetupScript(proc);
  }

  private wireProcessEvents(rt: TabRuntime, proc: ChildProcess, allowFallback: boolean, safeCwd: string): void {
    let sawOutput = false;
    proc.stdout?.on('data', (chunk: Buffer) => {
      sawOutput = true;
      this.appendBuffer(rt, chunk);
    });
    proc.stderr?.on('data', (chunk: Buffer) => {
      this.appendBuffer(rt, chunk);
    });
    proc.on('error', () => {
      if (allowFallback && !sawOutput) {
        this.spawnPipedFallback(rt, safeCwd);
      }
    });
    proc.on('close', (code) => {
      if (rt.proc !== proc) return;
      if (allowFallback && !sawOutput && code !== 0 && rt.tab.status === 'running') {
        this.spawnPipedFallback(rt, safeCwd);
        return;
      }
      const trailing = rt.decoder.end();
      if (trailing) {
        this.appendBuffer(rt, trailing);
      }
      rt.proc = null;
      rt.ctrlStream = null;
      rt.supportsInBandResize = false;
      rt.tab.status = 'closed';
      const exitFrame = JSON.stringify({ type: 'exit', code: code ?? 0 });
      for (const ws of rt.clients) {
        if (ws.readyState === ws.OPEN) {
          ws.send(exitFrame);
        }
      }
    });
  }

  attachWebSocket(tabId: string, ws: WebSocket, cols = 80, rows = 24): boolean {
    const rt = this.tabs.get(tabId);
    if (!rt) return false;

    rt.clients.add(ws);
    if (rt.buffer.length > 0) {
      // WB-TERM-02: Emit 'snapshot' (not 'output') on attach so re-attaching / tab-switching
      // replaces client terminal state cleanly without duplicating scrollback!
      ws.send(JSON.stringify({ type: 'snapshot', data: decodeRingBufferSnapshot(rt.buffer) }));
    }
    ws.send(JSON.stringify({ type: 'meta', cwd: rt.tab.cwd, title: rt.tab.title }));

    if (rt.tab.status === 'running') {
      if (rt.tab.backend === 'dsh-mux') {
        this.resizeTab(tabId, cols, rows);
      } else {
        const hadProc = Boolean(rt.proc && !rt.proc.killed && rt.proc.exitCode === null);
        this.ensureProcess(rt, cols, rows);
        if (hadProc) {
          this.resizeTab(tabId, cols, rows);
        }
      }
    }

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString('utf8')) as {
          type?: string;
          data?: string;
          cols?: number;
          rows?: number;
        };
        if (msg.type === 'input' && typeof msg.data === 'string') {
          if (rt.tab.backend === 'dsh-mux' && rt.muxStream) {
            if (!rt.dshWritable) return;
            this.sendDshFrame(rt, { type: 'write', data: msg.data });
            return;
          }
          if (!rt.proc && rt.tab.status === 'running') {
            this.ensureProcess(rt, cols, rows);
          }
          if (rt.proc?.stdin && !rt.proc.stdin.destroyed) {
            // Strip any accidental resize prefix sequence from user input
            const safeInput = msg.data.includes(INBAND_RESIZE_PREFIX)
              ? msg.data.split(INBAND_RESIZE_PREFIX).join('')
              : msg.data;
            rt.proc.stdin.write(safeInput);
          }
        } else if (msg.type === 'resize' && typeof msg.cols === 'number' && typeof msg.rows === 'number') {
          this.resizeTab(tabId, msg.cols, msg.rows);
        }
      } catch {
        // Ignore malformed WS terminal frame
      }
    });

    ws.on('close', () => {
      rt.clients.delete(ws);
    });
    return true;
  }

  resizeTab(tabId: string, cols: number, rows: number): boolean {
    const rt = this.tabs.get(tabId);
    if (!rt) return false;
    const safeCols = Math.max(20, Math.min(400, Math.floor(cols)));
    const safeRows = Math.max(5, Math.min(200, Math.floor(rows)));
    rt.cols = safeCols;
    rt.rows = safeRows;

    if (rt.tab.backend === 'dsh-mux' && rt.muxStream) {
      return this.sendDshFrame(rt, { type: 'resize', cols: safeCols, rows: safeRows });
    }

    if (rt.ctrlStream) {
      try {
        rt.ctrlStream.write(JSON.stringify({ cols: safeCols, rows: safeRows }) + '\n');
        return true;
      } catch {
        // fall through to in-band resize
      }
    }
    if (rt.supportsInBandResize && rt.proc?.stdin && !rt.proc.stdin.destroyed) {
      try {
        rt.proc.stdin.write(`${INBAND_RESIZE_PREFIX}${safeCols};${safeRows}\x07`);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  async execInTab(
    tabId: string,
    command: string
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    const rt = this.tabs.get(tabId);
    if (!rt) {
      throw Object.assign(new Error(`Terminal tab not found: ${tabId}`), { statusCode: 404 });
    }
    const cleanCmd = command.trim();
    if (!cleanCmd) {
      throw Object.assign(new Error('Command is required'), { statusCode: 400 });
    }

    const cwd = rt.tab.cwd;
    const shellCmd = `cd ${shellQuote(cwd)} 2>/dev/null || true; ${cleanCmd}`;
    this.appendBuffer(rt, `$ ${cleanCmd}\n`);
    try {
      const res = await this.executor.runShell(rt.host, shellCmd, { timeoutMs: 25000 });
      const combined = [res.stdout, res.stderr].filter(Boolean).join('');
      if (combined) this.appendBuffer(rt, combined.endsWith('\n') ? combined : `${combined}\n`);
      return { stdout: res.stdout, stderr: res.stderr, exitCode: 0 };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.appendBuffer(rt, `${msg}\n`);
      return { stdout: '', stderr: msg, exitCode: 1 };
    }
  }

  closeTab(tabId: string): boolean {
    const rt = this.tabs.get(tabId);
    if (!rt) return false;
    rt.tab.status = 'closed';
    if (rt.muxStream) {
      rt.muxStream.cancel();
      rt.muxStream = null;
      if (rt.tab.dshTerminalId && rt.tab.sessionId && this.dshGateway) {
        const parsed = parseUnifiedSessionId(rt.tab.sessionId);
        if (parsed) {
          void this.dshGateway
            .getRpcClient(rt.host.id)
            .then((rpc) => rpc.call('terminal/close', { agentId: parsed.rawId, id: rt.tab.dshTerminalId }))
            .catch(() => undefined);
        }
      }
    }
    if (rt.proc && !rt.proc.killed) {
      try {
        rt.proc.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    for (const ws of rt.clients) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    rt.clients.clear();
    this.tabs.delete(tabId);
    this.emit({ type: 'terminal_closed', tabId });
    return true;
  }

  shutdownAll(): void {
    for (const id of Array.from(this.tabs.keys())) {
      this.closeTab(id);
    }
  }
}
