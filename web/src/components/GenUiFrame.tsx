import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { useAppStore } from '../store';
import type { ThemeMode } from '../types';
import { IconLayers, IconRestart } from './Icons';

export interface GenUiFrameProps {
  /** Raw HTML source string (aliases: content, srcDoc) */
  html?: string;
  content?: string;
  srcDoc?: string;
  /** Optional file:/// or artifact path when HTML should be fetched on demand */
  src?: string;
  uri?: string;
  artifactName?: string;
  title?: string;
  sessionId?: string;
  hostId?: string;
  workspace?: string;
  theme?: ThemeMode;
  /** 'inline' caps height at 450px (<640px) / 800px (>=640px); 'standalone'/'dock' uses full container/800px+ */
  mode?: 'inline' | 'standalone' | 'dock';
  inline?: boolean;
  docked?: boolean;
  maxHeightPx?: number;
  showHeader?: boolean;
  onOpenInAux?: () => void;
  className?: string;
}

export function resolveEffectiveLightDark(theme?: ThemeMode): 'light' | 'dark' {
  if (theme === 'archive' || theme === 'dsh-light') return 'light';
  if (theme === 'terminal' || theme === 'dsh-dark') return 'dark';
  if (theme === 'system' && typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }
  return 'dark';
}

export function getGenUiSemanticTokens(resolvedTheme: 'light' | 'dark', themeMode?: ThemeMode): Record<string, string> {
  if (resolvedTheme === 'light') {
    const isArchive = themeMode === 'archive';
    return {
      '--background': isArchive ? '#f2eee6' : '#ffffff',
      '--content': isArchive ? '#faf7f0' : '#f8fafc',
      '--card': isArchive ? '#fffdf9' : '#ffffff',
      '--sidebar': isArchive ? '#f6f3eb' : '#f1f5f9',
      '--card-border': isArchive ? 'rgba(24, 26, 24, 0.14)' : '#e2e8f0',
      '--border': isArchive ? 'rgba(24, 26, 24, 0.18)' : '#cbd5e1',
      '--foreground': isArchive ? '#181a18' : '#0f172a',
      '--muted-foreground': isArchive ? '#575b54' : '#475569',
      '--placeholder': isArchive ? '#7d8079' : '#94a3b8',
      '--code-foreground': isArchive ? '#c2410c' : '#0369a1',
      '--primary': isArchive ? '#e05a1e' : '#2563eb',
      '--primary-foreground': '#ffffff',
      '--secondary': isArchive ? '#ebe5d8' : '#f1f5f9',
      '--secondary-foreground': isArchive ? '#181a18' : '#0f172a',
      '--accent': isArchive ? '#0e8a8f' : '#0284c7',
      '--link': isArchive ? '#0e8a8f' : '#2563eb',
      '--success': '#0d8a6a',
      '--warning': '#b45309',
      '--error': '#c9372c',
      '--chart-1': isArchive ? '#e05a1e' : '#2563eb',
      '--chart-2': '#0e8a8f',
      '--chart-3': '#7c3aed',
      '--chart-4': '#d97706',
      '--chart-5': '#059669',
      '--chart-6': '#db2777',
    };
  }

  return {
    '--background': '#0b0f17',
    '--content': '#0f1520',
    '--card': '#141a26',
    '--sidebar': '#0a0e15',
    '--card-border': 'rgba(255, 255, 255, 0.11)',
    '--border': 'rgba(255, 255, 255, 0.16)',
    '--foreground': '#f4f7fb',
    '--muted-foreground': '#96a4ba',
    '--placeholder': '#64748b',
    '--code-foreground': '#67e8f9',
    '--primary': '#22d3ee',
    '--primary-foreground': '#041318',
    '--secondary': '#1c2433',
    '--secondary-foreground': '#e2e8f0',
    '--accent': '#38bdf8',
    '--link': '#38bdf8',
    '--success': '#10b981',
    '--warning': '#facc15',
    '--error': '#f43f5e',
    '--chart-1': '#22d3ee',
    '--chart-2': '#38bdf8',
    '--chart-3': '#a78bfa',
    '--chart-4': '#facc15',
    '--chart-5': '#34d399',
    '--chart-6': '#fb7185',
  };
}

function cleanUriToPath(rawUri: string): string {
  let clean = rawUri.trim();
  if (clean.startsWith('file://')) {
    try {
      clean = decodeURIComponent(new URL(clean).pathname);
    } catch {
      clean = clean.replace(/^file:\/\//, '');
    }
  }
  return clean;
}

/**
 * Build artifact-relative path candidates from an arbitrary src/uri.
 * Preserves nested directories: tries the path as-is (relative), the suffix below the
 * active session rawId when present, nested suffixes, and finally the basename.
 */
function buildArtifactPathCandidates(rawUri: string, rawSessionId?: string): string[] {
  const clean = cleanUriToPath(rawUri).replace(/\\/g, '/');
  const candidates: string[] = [];
  const push = (value: string) => {
    const norm = value.replace(/^\/+/, '').replace(/\/+/g, '/');
    if (!norm || candidates.includes(norm)) return;
    candidates.push(norm);
  };

  // Relative paths already preserve nested directory structure as-is.
  if (!clean.startsWith('/')) push(clean);

  // If the source points inside the active session artifact directory, keep its nested suffix.
  if (rawSessionId) {
    const marker = `/${rawSessionId}/`;
    const idx = clean.lastIndexOf(marker);
    if (idx >= 0) push(clean.slice(idx + marker.length));
  }

  // Progressive nested suffixes (e.g. a/b/c/file.html -> b/c/file.html -> c/file.html -> file.html)
  const segments = clean.split('/').filter(Boolean);
  const maxSuffix = Math.min(segments.length, 5);
  for (let take = maxSuffix; take >= 2; take -= 1) {
    push(segments.slice(-take).join('/'));
  }
  push(segments[segments.length - 1] || '');
  return candidates;
}

function buildInjectedGenUiSrcDoc(
  rawHtml: string,
  frameId: string,
  initialTheme: 'light' | 'dark',
  tokens: Record<string, string>,
  isStandalone: boolean,
): string {
  const cssVars = Object.entries(tokens)
    .map(([k, v]) => `${k}: ${v};`)
    .join(' ');

  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' https://www.gstatic.com; style-src 'unsafe-inline' https://www.gstatic.com; img-src data: blob: https:; font-src data: blob: https://www.gstatic.com; media-src data: blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none';" />`;

  const themeAndBridgeHead = `${cspMeta}
<style id="endlink-genui-tokens">
  :root { color-scheme: ${initialTheme}; ${cssVars} }
  html, body {
    margin: 0;
    padding: 0;
    background: ${isStandalone ? 'var(--background)' : 'transparent'};
    color: var(--foreground);
    font-size: 14px;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Segoe UI", Roboto, system-ui, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
</style>
<script data-endlink-genui-bridge="1">
(function () {
  var FRAME_ID = ${JSON.stringify(frameId)};
  function applyTheme(theme, vars) {
    var root = document.documentElement;
    root.classList.remove('light', 'dark');
    root.classList.add(theme === 'light' ? 'light' : 'dark');
    root.style.colorScheme = theme === 'light' ? 'light' : 'dark';
    if (vars && typeof vars === 'object') {
      Object.keys(vars).forEach(function (k) {
        root.style.setProperty(k, vars[k]);
      });
    }
    try {
      window.dispatchEvent(new CustomEvent('themechange', { detail: { theme: theme } }));
    } catch (e) {}
  }
  applyTheme(${JSON.stringify(initialTheme)}, null);

  function reportHeight() {
    var body = document.body;
    var docEl = document.documentElement;
    var h = Math.max(
      body ? body.scrollHeight : 0,
      body ? body.offsetHeight : 0,
      docEl ? docEl.offsetHeight : 0
    );
    if (h > 0 && window.parent) {
      try {
        window.parent.postMessage({ type: 'endlink-genui-resize', frameId: FRAME_ID, height: h }, '*');
      } catch (e) {}
    }
  }

  window.addEventListener('message', function (ev) {
    var d = ev.data;
    if (!d || typeof d !== 'object') return;
    if (d.type === 'endlink-genui-theme' || d.type === 'agy-genui-theme') {
      applyTheme(d.theme === 'light' ? 'light' : 'dark', d.tokens);
      setTimeout(reportHeight, 24);
    } else if (d.type === 'endlink-genui-ping' || d.type === 'agy-genui-ping') {
      reportHeight();
    }
  });

  window.addEventListener('DOMContentLoaded', reportHeight);
  window.addEventListener('load', function () {
    reportHeight();
    if (typeof ResizeObserver !== 'undefined' && document.body) {
      new ResizeObserver(reportHeight).observe(document.body);
    }
    if (typeof MutationObserver !== 'undefined' && document.documentElement) {
      new MutationObserver(reportHeight).observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true
      });
    }
  });
})();
</script>`;

  const trimmed = rawHtml || '';
  if (/<head[\s>]/i.test(trimmed)) {
    return trimmed.replace(/<head([^>]*)>/i, `<head$1>\n${themeAndBridgeHead}`);
  }
  if (/<html[\s>]/i.test(trimmed)) {
    return trimmed.replace(/<html([^>]*)>/i, `<html$1><head>${themeAndBridgeHead}</head>`);
  }
  return `<!DOCTYPE html><html class="${initialTheme}"><head><meta charset="UTF-8" />${themeAndBridgeHead}</head><body>${trimmed}</body></html>`;
}

export function GenUiFrame({
  html,
  content,
  srcDoc,
  src,
  uri,
  artifactName,
  title,
  sessionId,
  hostId,
  workspace,
  theme,
  mode,
  inline,
  docked,
  maxHeightPx,
  showHeader,
  onOpenInAux,
  className = '',
}: GenUiFrameProps) {
  const store = useAppStore();
  const frameId = useId();
  const iframeRef = useRef<HTMLIFrameElement | null>(null);

  const effectiveMode: 'inline' | 'standalone' | 'dock' =
    mode || (docked ? 'dock' : inline === false ? 'standalone' : 'inline');
  const isInline = effectiveMode === 'inline';

  const effectiveThemeMode = theme ?? store.prefs.theme;
  const resolvedTheme = resolveEffectiveLightDark(effectiveThemeMode);
  const initialThemeRef = useRef<'light' | 'dark'>(resolvedTheme);
  const initialThemeModeRef = useRef<ThemeMode | undefined>(effectiveThemeMode);

  const effectiveSessionId = sessionId ?? store.activeSession?.id ?? '';
  const effectiveHostId = hostId ?? store.activeSession?.hostId ?? store.hosts[0]?.id ?? 'local';
  const effectiveWorkspace =
    workspace ?? store.activeSession?.workspace ?? store.hosts[0]?.defaultWorkspaces?.[0] ?? '~';

  const providedHtml = html ?? content ?? srcDoc;
  const explicitArtifactName = (artifactName || '').trim();
  const workspaceSourceRef = (src || uri || '').trim();
  const sourceRef = explicitArtifactName || workspaceSourceRef;
  const activeRawSessionId = store.activeSession?.rawId;
  const artifactCandidates = useMemo(() => {
    if (explicitArtifactName) return [explicitArtifactName.replace(/^\/+/, '')];
    return workspaceSourceRef ? buildArtifactPathCandidates(workspaceSourceRef, activeRawSessionId) : [];
  }, [explicitArtifactName, workspaceSourceRef, activeRawSessionId]);
  const derivedArtifactName = explicitArtifactName || artifactCandidates[0] || '';

  const [fetchedHtml, setFetchedHtml] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const [isMobileViewport, setIsMobileViewport] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth < 640 : false,
  );
  const [measuredHeight, setMeasuredHeight] = useState<number>(isInline ? 220 : 520);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => setIsMobileViewport(window.innerWidth < 640);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    if (providedHtml !== undefined) {
      setFetchedHtml(null);
      setLoadError(null);
      return;
    }
    if (!sourceRef) return;

    let cancelled = false;
    setLoading(true);
    setLoadError(null);

    const loadArtifact = async (): Promise<string | null> => {
      if (!effectiveSessionId) return null;
      for (const candidate of artifactCandidates) {
        try {
          const art = await api.readSessionArtifact(effectiveSessionId, candidate);
          if (art && typeof art.content === 'string') return art.content;
        } catch {
          // try the next nested/fallback candidate
        }
      }
      return null;
    };

    const loadWorkspace = async (): Promise<string | null> => {
      if (!workspaceSourceRef) return null;
      let cleanPath = cleanUriToPath(workspaceSourceRef);
      const wsRoot = effectiveWorkspace ? effectiveWorkspace.replace(/\/+$/, '') : '';
      if (wsRoot && cleanPath.startsWith(`${wsRoot}/`)) {
        cleanPath = cleanPath.slice(wsRoot.length).replace(/^\/+/, '');
      }
      const fileRes = await api.readWorkspaceFile(effectiveHostId, effectiveWorkspace, cleanPath);
      return typeof fileRes.content === 'string' ? fileRes.content : null;
    };

    const load = async () => {
      let loadedHtml: string | null = null;
      let lastError: unknown = null;
      try {
        if (explicitArtifactName) {
          // Explicit artifactName always wins over the workspace path fallback.
          loadedHtml = await loadArtifact();
          if (loadedHtml === null) {
            try {
              loadedHtml = await loadWorkspace();
            } catch (err) {
              lastError = err;
            }
          }
        } else if (workspaceSourceRef) {
          // src / uri are workspace-oriented paths: try workspace first, then artifact fallback.
          try {
            loadedHtml = await loadWorkspace();
          } catch (err) {
            lastError = err;
          }
          if (loadedHtml === null) {
            loadedHtml = await loadArtifact();
          }
        }
        if (cancelled) return;
        if (loadedHtml !== null) {
          setFetchedHtml(loadedHtml);
          setLoadError(null);
        } else {
          setLoadError(lastError instanceof Error ? lastError.message : '无法加载 HTML 视图');
        }
      } catch (err) {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : '无法加载 HTML 视图');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void load().finally(() => {
      if (!cancelled) setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [
    providedHtml,
    sourceRef,
    workspaceSourceRef,
    explicitArtifactName,
    artifactCandidates,
    effectiveSessionId,
    effectiveHostId,
    effectiveWorkspace,
    reloadNonce,
  ]);

  const activeHtml = providedHtml ?? fetchedHtml ?? '';

  // Build srcDoc using initial theme ref so live theme changes never wipe DOM/canvas state
  const compiledSrcDoc = useMemo(() => {
    if (!activeHtml) return '';
    const initTokens = getGenUiSemanticTokens(initialThemeRef.current, initialThemeModeRef.current);
    return buildInjectedGenUiSrcDoc(
      activeHtml,
      frameId,
      initialThemeRef.current,
      initTokens,
      !isInline,
    );
  }, [activeHtml, frameId, isInline, reloadNonce]);

  const pushThemeToFrame = useCallback(() => {
    const tokens = getGenUiSemanticTokens(resolvedTheme, effectiveThemeMode);
    try {
      iframeRef.current?.contentWindow?.postMessage(
        {
          type: 'endlink-genui-theme',
          theme: resolvedTheme,
          tokens,
        },
        '*',
      );
    } catch {
      // ignore cross-origin race
    }
  }, [resolvedTheme, effectiveThemeMode]);

  useEffect(() => {
    pushThemeToFrame();
  }, [pushThemeToFrame]);

  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      if (!iframeRef.current || ev.source !== iframeRef.current.contentWindow) return;
      const d = ev.data as { type?: string; frameId?: string; height?: number } | null;
      if (!d || typeof d !== 'object') return;
      if (
        (d.type === 'endlink-genui-resize' || d.type === 'agy-genui-resize') &&
        d.frameId === frameId &&
        typeof d.height === 'number'
      ) {
        const next = Math.max(72, Math.ceil(d.height) + 4);
        setMeasuredHeight(next);
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [frameId]);

  const heightCap = maxHeightPx ?? (isInline ? (isMobileViewport ? 450 : 800) : 800);
  const computedHeight = Math.min(heightCap, Math.max(96, measuredHeight));

  const handleOpenAux = () => {
    if (onOpenInAux) {
      onOpenInAux();
      return;
    }
    if (explicitArtifactName) {
      store.openAuxPane('artifacts', {
        artifactName: explicitArtifactName,
        label: title || explicitArtifactName,
      });
    } else if (workspaceSourceRef) {
      let cleanPath = cleanUriToPath(workspaceSourceRef);
      const wsRoot = effectiveWorkspace ? effectiveWorkspace.replace(/\/+$/, '') : '';
      if (wsRoot && cleanPath.startsWith(`${wsRoot}/`)) {
        cleanPath = cleanPath.slice(wsRoot.length).replace(/^\/+/, '');
      }
      store.openAuxPane('files', cleanPath);
    } else {
      store.openAuxPane('artifacts');
    }
  };

  const shouldShowHeader = showHeader ?? (isInline && Boolean(derivedArtifactName || onOpenInAux || title));

  if (loadError) {
    return (
      <div className={`g-card r-sm p-3 border border-[var(--g-red)] text-[12px] font-mono ${className}`}>
        <div className="flex items-center justify-between gap-2">
          <span style={{ color: 'var(--g-red)' }}>GenUI 加载失败: {loadError}</span>
          <button
            type="button"
            onClick={() => setReloadNonce((n) => n + 1)}
            className="g-ghost h-6 px-2 text-[11px]"
          >
            重试
          </button>
        </div>
      </div>
    );
  }

  if (loading && !activeHtml) {
    return (
      <div className={`g-card r-sm p-4 text-center text-xs font-mono g-ink-3 ${className}`}>
        正在加载交互视图...
      </div>
    );
  }

  return (
    <div
      className={`${
        effectiveMode === 'dock'
          ? 'flex flex-col flex-1 min-h-0 w-full'
          : isInline
            ? 'my-1.5 w-full min-w-0'
            : 'w-full border g-rule r-sm overflow-hidden'
      } ${className}`}
    >
      {shouldShowHeader && (
        <div className="flex items-center justify-between gap-2 px-2 py-1 mb-1 border-b g-rule text-[10.5px] font-mono g-ink-3">
          <span className="truncate">{title || derivedArtifactName || 'Interactive Widget'}</span>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => setReloadNonce((n) => n + 1)}
              title="重新加载视图"
              className="g-ghost w-6 h-6 flex items-center justify-center g-ink-3"
            >
              <IconRestart className="w-3 h-3" />
            </button>
            {(derivedArtifactName || onOpenInAux) && (
              <button
                type="button"
                onClick={handleOpenAux}
                className="g-card h-6 px-2 r-xs text-[10px] font-mono g-cyan flex items-center gap-1"
              >
                <IconLayers className="w-3 h-3" />
                <span>Open in Aux</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* VER-03 Security: STRICTLY allow-scripts allow-forms ONLY (NEVER allow-same-origin!) */}
      <iframe
        ref={iframeRef}
        key={reloadNonce}
        title={title || derivedArtifactName || 'Generative UI Frame'}
        sandbox="allow-scripts allow-forms"
        srcDoc={compiledSrcDoc}
        onLoad={() => {
          pushThemeToFrame();
          window.setTimeout(() => {
            try {
              iframeRef.current?.contentWindow?.postMessage({ type: 'endlink-genui-ping' }, '*');
            } catch {
              // ignore
            }
          }, 80);
        }}
        className={`w-full block border-0 ${isInline ? 'bg-transparent' : 'bg-[var(--g-canvas)]'} ${
          effectiveMode === 'dock' ? 'flex-1 min-h-[360px]' : ''
        }`}
        style={effectiveMode === 'dock' ? undefined : { height: `${computedHeight}px`, maxHeight: `${heightCap}px` }}
      />
    </div>
  );
}

export default GenUiFrame;
