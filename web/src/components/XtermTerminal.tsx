import React, { useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { Terminal, type ITheme } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import '@xterm/xterm/css/xterm.css';
import { api } from '../api';
import { openExternalUrl } from '../native';
import { TerminalWsClient } from '../ws';
import type { ConnectionConfig, TerminalTab, ThemeMode } from '../types';
import { resolveEffectiveLightDark } from './GenUiFrame';
import { IconClose, IconCopy, IconPlus, IconSplit } from './Icons';

export interface XtermPaneHandle {
  sendRaw: (data: string) => void;
  clear: () => void;
  focus: () => void;
  getPlainOutput: () => string;
}

export interface XtermTerminalProps {
  conn: ConnectionConfig;
  theme: ThemeMode;
  activeTab: TerminalTab | null;
  splitTab?: TerminalTab | null;
  splitLayout?: 'horizontal' | 'vertical';
  onToggleSplitLayout?: () => void;
  onRequestSplit?: () => void;
  onCloseSplit?: () => void;
  onSendToAgent?: (text: string) => void;
  onMetaUpdate?: (tabId: string, meta: { cwd?: string; title?: string }) => void;
}

function stripAnsiCodes(input: string): string {
  return input
    // eslint-disable-next-line no-control-regex
    .replace(/\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\))/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
}

type TerminalStatus = 'connecting' | 'connected' | 'closed' | 'error';

const TERMINAL_STATUS_LABEL: Record<TerminalStatus, string> = {
  connecting: '连接中',
  connected: '已连接',
  closed: '已断开',
  error: '连接异常',
};

function terminalStatusColor(status: TerminalStatus): string {
  if (status === 'connected') return 'var(--g-green)';
  if (status === 'error' || status === 'closed') return 'var(--g-red)';
  return 'var(--g-ochre)';
}

function getXtermTheme(themeMode: ThemeMode): ITheme {
  const resolved = resolveEffectiveLightDark(themeMode);
  if (resolved === 'light') {
    const isArchive = themeMode === 'archive';
    return {
      background: isArchive ? '#f6f2e8' : '#f8fafc',
      foreground: isArchive ? '#181a18' : '#0f172a',
      cursor: isArchive ? '#e05a1e' : '#2563eb',
      cursorAccent: '#ffffff',
      selectionBackground: isArchive ? 'rgba(224, 90, 30, 0.22)' : 'rgba(37, 99, 235, 0.22)',
      black: '#1e293b',
      red: '#c9372c',
      green: '#0d8a6a',
      yellow: '#b45309',
      blue: '#2563eb',
      magenta: '#7c3aed',
      cyan: '#0e8a8f',
      white: '#64748b',
      brightBlack: '#475569',
      brightRed: '#dc2626',
      brightGreen: '#059669',
      brightYellow: '#d97706',
      brightBlue: '#3b82f6',
      brightMagenta: '#8b5cf6',
      brightCyan: '#0891b2',
      brightWhite: '#0f172a',
    };
  }

  return {
    background: '#080b10',
    foreground: '#e2e8f0',
    cursor: '#22d3ee',
    cursorAccent: '#080b10',
    selectionBackground: 'rgba(34, 211, 238, 0.28)',
    black: '#0f172a',
    red: '#f43f5e',
    green: '#10b981',
    yellow: '#facc15',
    blue: '#38bdf8',
    magenta: '#a78bfa',
    cyan: '#22d3ee',
    white: '#cbd5e1',
    brightBlack: '#64748b',
    brightRed: '#fb7185',
    brightGreen: '#34d399',
    brightYellow: '#fde047',
    brightBlue: '#60a5fa',
    brightMagenta: '#c084fc',
    brightCyan: '#67e8f9',
    brightWhite: '#f8fafc',
  };
}

interface SingleXtermPaneProps {
  tab: TerminalTab;
  conn: ConnectionConfig;
  theme: ThemeMode;
  focused: boolean;
  showPaneHeader: boolean;
  stickyCtrlRef: React.MutableRefObject<boolean>;
  stickyAltRef: React.MutableRefObject<boolean>;
  onConsumeStickyModifiers: () => void;
  onFocusPane: () => void;
  onClosePane?: () => void;
  onMetaUpdate?: (tabId: string, meta: { cwd?: string; title?: string }) => void;
  onStatusChange?: (status: TerminalStatus) => void;
  /** Bump to force a fresh WebSocket / terminal remount (one-tap reconnect). */
  reconnectToken?: number;
  onReconnect?: () => void;
}

const SingleXtermPane = React.forwardRef<XtermPaneHandle, SingleXtermPaneProps>(
  (
    {
      tab,
      conn,
      theme,
      focused,
      showPaneHeader,
      stickyCtrlRef,
      stickyAltRef,
      onConsumeStickyModifiers,
      onFocusPane,
      onClosePane,
      onMetaUpdate,
      onStatusChange,
      reconnectToken = 0,
      onReconnect,
    },
    ref,
  ) => {
    const hostDivRef = useRef<HTMLDivElement | null>(null);
    const termRef = useRef<Terminal | null>(null);
    const fitRef = useRef<FitAddon | null>(null);
    const wsRef = useRef<TerminalWsClient | null>(null);
    const plainTailRef = useRef<string>('');
    const [liveMeta, setLiveMeta] = useState<{ cwd?: string; title?: string }>({
      cwd: tab.cwd,
      title: tab.title,
    });
    const [status, setStatus] = useState<TerminalStatus>('connecting');

    useImperativeHandle(
      ref,
      () => ({
        sendRaw: (data: string) => {
          wsRef.current?.sendInput(data);
        },
        clear: () => {
          termRef.current?.clear();
          plainTailRef.current = '';
        },
        focus: () => {
          termRef.current?.focus();
        },
        getPlainOutput: () => plainTailRef.current,
      }),
      [],
    );

    // Mount xterm + FitAddon + WebLinksAddon + ResizeObserver + TerminalWsClient
    useEffect(() => {
      const container = hostDivRef.current;
      if (!container) return;

      let disposed = false;
      plainTailRef.current = '';
      setLiveMeta({ cwd: tab.cwd, title: tab.title });
      setStatus('connecting');
      onStatusChange?.('connecting');

      const term = new Terminal({
        allowProposedApi: true,
        cursorBlink: true,
        cursorStyle: 'block',
        scrollback: 5000,
        fontSize: 12,
        lineHeight: 1.24,
        fontFamily: '"JetBrains Mono", "SF Mono", Menlo, Monaco, Consolas, "Liberation Mono", monospace',
        theme: getXtermTheme(theme),
      });

      const fitAddon = new FitAddon();
      const webLinksAddon = new WebLinksAddon((_ev, uri) => {
        void openExternalUrl(uri);
      });

      term.loadAddon(fitAddon);
      term.loadAddon(webLinksAddon);
      term.open(container);

      termRef.current = term;
      fitRef.current = fitAddon;

      const safeFit = () => {
        if (disposed || !container.offsetWidth || !container.offsetHeight) return;
        try {
          fitAddon.fit();
        } catch {
          // ignore transient hidden container measurement
        }
      };
      safeFit();

      const client = new TerminalWsClient({
        onSnapshot: (snapshot) => {
          if (disposed) return;
          // WB-TERM-02: Reset terminal before writing snapshot so tab switch / reconnect NEVER duplicates history!
          term.reset();
          if (snapshot) {
            term.write(snapshot);
            plainTailRef.current = stripAnsiCodes(snapshot).slice(-24000);
          }
        },
        onOutput: (delta) => {
          if (disposed) return;
          term.write(delta);
          plainTailRef.current = (plainTailRef.current + stripAnsiCodes(delta)).slice(-24000);
        },
        onMeta: (meta) => {
          if (disposed) return;
          setLiveMeta((prev) => ({
            cwd: meta.cwd || prev.cwd,
            title: meta.title || prev.title,
          }));
          onMetaUpdate?.(tab.id, meta);
        },
        onExit: (code) => {
          if (disposed) return;
          term.writeln(`\r\n\x1b[90m[process exited: ${code}]\x1b[0m`);
        },
        onStatusChange: (st) => {
          if (disposed) return;
          setStatus(st);
          onStatusChange?.(st);
          if (st === 'connected') {
            safeFit();
            if (term.cols >= 8 && term.rows >= 3) {
              client.resize(term.cols, term.rows);
            }
          }
        },
      });
      wsRef.current = client;

      const dataDisp = term.onData((data) => {
        onFocusPane();
        let out = data;
        if (data.length === 1) {
          const code = data.charCodeAt(0);
          if (stickyCtrlRef.current) {
            if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) {
              out = String.fromCharCode(data.toUpperCase().charCodeAt(0) - 64);
            } else if (data === '[' || data === '3') {
              out = '\x1b';
            } else if (data === '\\' || data === '4') {
              out = '\x1c';
            } else if (data === ']' || data === '5') {
              out = '\x1d';
            }
            if (stickyAltRef.current) {
              out = `\x1b${out}`;
            }
            onConsumeStickyModifiers();
          } else if (stickyAltRef.current) {
            out = `\x1b${data}`;
            onConsumeStickyModifiers();
          }
        }
        client.sendInput(out);
      });

      const resizeDisp = term.onResize(({ cols, rows }) => {
        if (cols >= 8 && rows >= 3) {
          client.resize(cols, rows);
        }
      });

      let rafId: number | null = null;
      const ro =
        typeof ResizeObserver !== 'undefined'
          ? new ResizeObserver(() => {
              if (rafId !== null) window.cancelAnimationFrame(rafId);
              rafId = window.requestAnimationFrame(() => {
                rafId = null;
                safeFit();
                if (term.cols >= 8 && term.rows >= 3) {
                  client.resize(term.cols, term.rows);
                }
              });
            })
          : null;
      ro?.observe(container);

      void api.ensureShortLivedTicket('ws').then((ticket) => {
        if (disposed) return;
        const initCols = term.cols >= 8 ? term.cols : 88;
        const initRows = term.rows >= 3 ? term.rows : 26;
        client.connect(conn, tab.id, initCols, initRows, ticket || undefined);
      });

      return () => {
        disposed = true;
        if (rafId !== null) window.cancelAnimationFrame(rafId);
        ro?.disconnect();
        dataDisp.dispose();
        resizeDisp.dispose();
        client.close();
        wsRef.current = null;
        term.dispose();
        termRef.current = null;
        fitRef.current = null;
      };
    }, [tab.id, conn.serverUrl, conn.token, reconnectToken]);

    // Live theme sync without reconnecting PTY
    useEffect(() => {
      if (termRef.current) {
        termRef.current.options.theme = getXtermTheme(theme);
      }
    }, [theme]);

    return (
      <div
        onPointerDown={onFocusPane}
        className={`flex flex-col flex-1 min-h-0 min-w-0 overflow-hidden ${
          showPaneHeader && focused ? 'ring-1 ring-[var(--g-cyan-ring)]' : ''
        }`}
      >
        {showPaneHeader && (
          <div className="px-2 py-1 border-b g-rule g-card-2 flex items-center justify-between gap-2 text-[10px] font-mono shrink-0">
            <div className="flex items-center gap-1.5 min-w-0">
              <span
                className="w-1.5 h-1.5 rounded-full shrink-0"
                style={{ background: terminalStatusColor(status) }}
              />
              <span className={focused ? 'g-cyan font-semibold truncate' : 'g-ink-2 truncate'}>
                {liveMeta.title || tab.title}
              </span>
              {liveMeta.cwd && <span className="g-ink-4 truncate">· {liveMeta.cwd}</span>}
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <span
                className="g-ink-4"
                style={status === 'error' || status === 'closed' ? { color: 'var(--g-red)' } : undefined}
              >
                {TERMINAL_STATUS_LABEL[status]}
              </span>
              {onReconnect && (status === 'closed' || status === 'error') && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onReconnect();
                  }}
                  title="重新连接终端"
                  className="g-card h-5 px-1.5 r-xs text-[9.5px] font-mono g-cyan"
                >
                  重连
                </button>
              )}
              {onClosePane && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onClosePane();
                  }}
                  title="关闭分屏窗格"
                  className="g-ghost w-5 h-5 flex items-center justify-center hover:text-rose-400"
                >
                  <IconClose className="w-2.5 h-2.5" />
                </button>
              )}
            </div>
          </div>
        )}
        <div
          ref={hostDivRef}
          className="flex-1 min-h-[180px] w-full overflow-hidden px-1.5 py-1"
          style={{
            background: resolveEffectiveLightDark(theme) === 'light' ? '#f6f2e8' : '#080b10',
          }}
        />
      </div>
    );
  },
);

SingleXtermPane.displayName = 'SingleXtermPane';

export function XtermTerminal({
  conn,
  theme,
  activeTab,
  splitTab = null,
  splitLayout = 'vertical',
  onToggleSplitLayout,
  onRequestSplit,
  onCloseSplit,
  onSendToAgent,
  onMetaUpdate,
}: XtermTerminalProps) {
  const primaryRef = useRef<XtermPaneHandle | null>(null);
  const splitRef = useRef<XtermPaneHandle | null>(null);
  const [focusedSlot, setFocusedSlot] = useState<'primary' | 'split'>('primary');
  const [primaryStatus, setPrimaryStatus] = useState<TerminalStatus>('closed');
  const [reconnectNonce, setReconnectNonce] = useState(0);
  const requestReconnect = useCallback(() => setReconnectNonce((n) => n + 1), []);

  const [stickyCtrl, setStickyCtrl] = useState(false);
  const [stickyAlt, setStickyAlt] = useState(false);
  const stickyCtrlRef = useRef(false);
  const stickyAltRef = useRef(false);
  stickyCtrlRef.current = stickyCtrl;
  stickyAltRef.current = stickyAlt;

  useEffect(() => {
    if (!splitTab && focusedSlot === 'split') {
      setFocusedSlot('primary');
    }
  }, [splitTab, focusedSlot]);

  const consumeStickyModifiers = useCallback(() => {
    setStickyCtrl(false);
    setStickyAlt(false);
    stickyCtrlRef.current = false;
    stickyAltRef.current = false;
  }, []);

  const getActivePane = useCallback((): XtermPaneHandle | null => {
    if (focusedSlot === 'split' && splitTab && splitRef.current) {
      return splitRef.current;
    }
    return primaryRef.current;
  }, [focusedSlot, splitTab]);

  const sendKeyToFocused = useCallback(
    (seq: string) => {
      const pane = getActivePane();
      if (!pane) return;
      let out = seq;
      if (seq.length === 1 && (stickyCtrlRef.current || stickyAltRef.current)) {
        const code = seq.charCodeAt(0);
        if (stickyCtrlRef.current && ((code >= 65 && code <= 90) || (code >= 97 && code <= 122))) {
          out = String.fromCharCode(seq.toUpperCase().charCodeAt(0) - 64);
        }
        if (stickyAltRef.current) {
          out = `\x1b${out}`;
        }
        consumeStickyModifiers();
      }
      pane.sendRaw(out);
      pane.focus();
    },
    [getActivePane, consumeStickyModifiers],
  );

  const handlePaste = useCallback(async () => {
    const pane = getActivePane();
    if (!pane) return;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.readText === 'function') {
        const text = await navigator.clipboard.readText();
        if (text) {
          pane.sendRaw(text);
          pane.focus();
          return;
        }
      }
    } catch {
      // Fallback below when clipboard permission is unavailable on non-HTTPS LAN
    }
    const manual = window.prompt('粘贴文本到当前终端:');
    if (manual) {
      pane.sendRaw(manual);
      pane.focus();
    }
  }, [getActivePane]);

  const handleSendSnapshotToAgent = useCallback(() => {
    if (!onSendToAgent) return;
    const pane = getActivePane();
    const text = pane?.getPlainOutput()?.trim() || '';
    if (!text) return;
    onSendToAgent(`\`\`\`terminal\n${text.slice(-3000)}\n\`\`\``);
  }, [getActivePane, onSendToAgent]);

  if (!activeTab) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center p-6 text-center space-y-2 g-code">
        <div className="text-xs font-mono g-ink-3">
          点击右上角「新建终端」启动真实 VT100 / xterm.js 交互终端
        </div>
      </div>
    );
  }

  const keepFocusPointerDown = (e: React.PointerEvent) => {
    // Prevent touch button tap from blurring xterm's hidden input textarea on iOS/Android
    e.preventDefault();
  };

  const hasSplit = Boolean(splitTab && splitTab.id !== activeTab.id);

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
      {/* Terminal Viewport(s) — Single or Split Panes */}
      <div
        className={`flex-1 min-h-0 flex overflow-hidden ${
          hasSplit
            ? splitLayout === 'horizontal'
              ? 'flex-col divide-y divide-[var(--g-rule-2)]'
              : 'flex-col md:flex-row divide-y md:divide-y-0 md:divide-x divide-[var(--g-rule-2)]'
            : 'flex-col'
        }`}
      >
        <SingleXtermPane
          ref={primaryRef}
          tab={activeTab}
          conn={conn}
          theme={theme}
          focused={!hasSplit || focusedSlot === 'primary'}
          showPaneHeader={hasSplit}
          stickyCtrlRef={stickyCtrlRef}
          stickyAltRef={stickyAltRef}
          onConsumeStickyModifiers={consumeStickyModifiers}
          onFocusPane={() => setFocusedSlot('primary')}
          onMetaUpdate={onMetaUpdate}
          onStatusChange={setPrimaryStatus}
          reconnectToken={reconnectNonce}
          onReconnect={requestReconnect}
        />

        {hasSplit && splitTab && (
          <SingleXtermPane
            ref={splitRef}
            tab={splitTab}
            conn={conn}
            theme={theme}
            focused={focusedSlot === 'split'}
            showPaneHeader={true}
            stickyCtrlRef={stickyCtrlRef}
            stickyAltRef={stickyAltRef}
            onConsumeStickyModifiers={consumeStickyModifiers}
            onFocusPane={() => setFocusedSlot('split')}
            onClosePane={onCloseSplit}
            onMetaUpdate={onMetaUpdate}
            reconnectToken={reconnectNonce}
            onReconnect={requestReconnect}
          />
        )}
      </div>

      {/* Sticky Mobile Virtual Terminal Keybar (WB-TERM-03) */}
      <div className="border-t g-rule g-card-2 px-2 py-1.5 space-y-1 shrink-0 select-none">
        <div className="flex items-center gap-1 overflow-x-auto no-scrollbar">
          <button
            type="button"
            onPointerDown={keepFocusPointerDown}
            onClick={() => sendKeyToFocused('\x1b')}
            className="g-card h-7 px-2 r-xs text-[10.5px] font-mono g-ink-1 shrink-0"
          >
            Esc
          </button>
          <button
            type="button"
            onPointerDown={keepFocusPointerDown}
            onClick={() => sendKeyToFocused('\t')}
            className="g-card h-7 px-2 r-xs text-[10.5px] font-mono g-ink-1 shrink-0"
          >
            Tab
          </button>
          <button
            type="button"
            aria-pressed={stickyCtrl}
            onPointerDown={keepFocusPointerDown}
            onClick={() => setStickyCtrl((v) => !v)}
            className={`h-7 px-2 r-xs text-[10.5px] font-mono border shrink-0 ${
              stickyCtrl
                ? 'border-[var(--g-cyan-ring)] bg-[var(--g-cyan-soft)] g-cyan font-semibold'
                : 'g-card g-ink-2 border-[var(--g-rule)]'
            }`}
          >
            Ctrl
          </button>
          <button
            type="button"
            aria-pressed={stickyAlt}
            onPointerDown={keepFocusPointerDown}
            onClick={() => setStickyAlt((v) => !v)}
            className={`h-7 px-2 r-xs text-[10.5px] font-mono border shrink-0 ${
              stickyAlt
                ? 'border-[var(--g-cyan-ring)] bg-[var(--g-cyan-soft)] g-cyan font-semibold'
                : 'g-card g-ink-2 border-[var(--g-rule)]'
            }`}
          >
            Alt
          </button>

          <button
            type="button"
            aria-label="上方向键"
            onPointerDown={keepFocusPointerDown}
            onClick={() => sendKeyToFocused('\x1b[A')}
            className="g-card h-7 w-7 r-xs text-[11px] font-mono g-ink-1 shrink-0"
          >
            ↑
          </button>
          <button
            type="button"
            aria-label="下方向键"
            onPointerDown={keepFocusPointerDown}
            onClick={() => sendKeyToFocused('\x1b[B')}
            className="g-card h-7 w-7 r-xs text-[11px] font-mono g-ink-1 shrink-0"
          >
            ↓
          </button>
          <button
            type="button"
            aria-label="左方向键"
            onPointerDown={keepFocusPointerDown}
            onClick={() => sendKeyToFocused('\x1b[D')}
            className="g-card h-7 w-7 r-xs text-[11px] font-mono g-ink-1 shrink-0"
          >
            ←
          </button>
          <button
            type="button"
            aria-label="右方向键"
            onPointerDown={keepFocusPointerDown}
            onClick={() => sendKeyToFocused('\x1b[C')}
            className="g-card h-7 w-7 r-xs text-[11px] font-mono g-ink-1 shrink-0"
          >
            →
          </button>

          <button
            type="button"
            onPointerDown={keepFocusPointerDown}
            onClick={() => sendKeyToFocused('\x03')}
            className="g-card h-7 px-2 r-xs text-[10.5px] font-mono text-rose-400 shrink-0"
          >
            ^C
          </button>
          <button
            type="button"
            onPointerDown={keepFocusPointerDown}
            onClick={() => sendKeyToFocused('\x04')}
            className="g-card h-7 px-2 r-xs text-[10.5px] font-mono g-ink-2 shrink-0"
          >
            ^D
          </button>
          <button
            type="button"
            onPointerDown={keepFocusPointerDown}
            onClick={() => sendKeyToFocused('\x1a')}
            className="g-card h-7 px-2 r-xs text-[10.5px] font-mono g-ink-2 shrink-0"
          >
            ^Z
          </button>
          <button
            type="button"
            onPointerDown={keepFocusPointerDown}
            onClick={() => sendKeyToFocused('\x0c')}
            className="g-card h-7 px-2 r-xs text-[10.5px] font-mono g-ink-2 shrink-0"
          >
            ^L
          </button>

          {['|', '/', '~', '-'].map((sym) => (
            <button
              key={sym}
              type="button"
              onPointerDown={keepFocusPointerDown}
              onClick={() => sendKeyToFocused(sym)}
              className="g-card h-7 w-6 r-xs text-[11px] font-mono g-ink-2 shrink-0"
            >
              {sym}
            </button>
          ))}

          <button
            type="button"
            onPointerDown={keepFocusPointerDown}
            onClick={() => void handlePaste()}
            className="g-card h-7 px-2 r-xs text-[10.5px] font-mono g-cyan flex items-center gap-1 shrink-0"
          >
            <IconCopy className="w-3 h-3" />
            <span>Paste</span>
          </button>
        </div>

        {/* Utility row: Split / Clear / Send to Agent / Status */}
        <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar">
          {onRequestSplit && !hasSplit && (
            <button
              type="button"
              onClick={onRequestSplit}
              className="g-card h-6 px-2 r-xs text-[10px] font-mono g-cyan flex items-center gap-1 shrink-0"
            >
              <IconSplit className="w-3 h-3" />
              <span>分屏终端</span>
            </button>
          )}
          {hasSplit && onToggleSplitLayout && (
            <button
              type="button"
              onClick={onToggleSplitLayout}
              className="g-card h-6 px-2 r-xs text-[10px] font-mono g-ink-2 flex items-center gap-1 shrink-0"
            >
              <IconSplit className="w-3 h-3" />
              <span>{splitLayout === 'vertical' ? '左右分屏' : '上下分屏'}</span>
            </button>
          )}
          {hasSplit && onCloseSplit && (
            <button
              type="button"
              onClick={onCloseSplit}
              className="g-card h-6 px-2 r-xs text-[10px] font-mono text-rose-400 flex items-center gap-1 shrink-0"
            >
              <IconPlus className="w-3 h-3 rotate-45" />
              <span>关闭分屏</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => getActivePane()?.clear()}
            className="g-card h-6 px-2 r-xs text-[10px] font-mono g-ink-3 shrink-0"
          >
            清屏
          </button>
          {onSendToAgent && (
            <button
              type="button"
              onClick={handleSendSnapshotToAgent}
              className="g-card h-6 px-2 r-xs text-[10px] font-mono g-cyan shrink-0"
            >
              发送到 Agent
            </button>
          )}
          {!hasSplit && (
            <span className="ml-auto flex items-center gap-1.5 shrink-0">
              <span
                className="text-[10px] font-mono"
                style={
                  primaryStatus === 'error' || primaryStatus === 'closed'
                    ? { color: 'var(--g-red)' }
                    : { color: 'var(--g-ink-4)' }
                }
              >
                {TERMINAL_STATUS_LABEL[primaryStatus]}
              </span>
              {(primaryStatus === 'closed' || primaryStatus === 'error') && (
                <button
                  type="button"
                  onClick={() => requestReconnect()}
                  className="g-card h-6 px-2 r-xs text-[10px] font-mono g-cyan shrink-0"
                >
                  重连
                </button>
              )}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

export default XtermTerminal;
