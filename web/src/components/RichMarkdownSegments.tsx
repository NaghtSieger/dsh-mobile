import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import hljs from 'highlight.js';
import { api } from '../api';
import { openExternalUrl } from '../native';
import { useAppStore } from '../store';
import type { MarketplaceEntry, PluginAccountInfo, ThemeMode } from '../types';
import { copyToClipboard, renderLatexMathToHtml } from '../utils';
import {
  IconCheck,
  IconChevRight,
  IconCopy,
  IconFile,
  IconLayers,
  IconPlugins,
  IconPlus,
  IconRestart,
} from './Icons';

const HLJS_THEME_CSS = `
.agy-hljs .hljs-keyword,
.agy-hljs .hljs-selector-tag,
.agy-hljs .hljs-doctag { color: #c084fc; font-weight: 600; }
.t-archive .agy-hljs .hljs-keyword,
.t-dsh-light .agy-hljs .hljs-keyword { color: #7c3aed; }
.agy-hljs .hljs-string,
.agy-hljs .hljs-regexp,
.agy-hljs .hljs-addition { color: var(--g-green, #10b981); }
.agy-hljs .hljs-number,
.agy-hljs .hljs-literal,
.agy-hljs .hljs-variable.constant_ { color: var(--g-syn-num, #fbbf24); }
.agy-hljs .hljs-title,
.agy-hljs .hljs-title.function_,
.agy-hljs .hljs-title.class_,
.agy-hljs .hljs-section { color: var(--g-cyan, #22d3ee); font-weight: 600; }
.agy-hljs .hljs-type,
.agy-hljs .hljs-built_in,
.agy-hljs .hljs-attr,
.agy-hljs .hljs-attribute { color: #60a5fa; }
.t-archive .agy-hljs .hljs-type,
.t-archive .agy-hljs .hljs-built_in,
.t-archive .agy-hljs .hljs-attr { color: #0284c7; }
.agy-hljs .hljs-comment,
.agy-hljs .hljs-quote { color: var(--g-syn-cm, #64748b); font-style: italic; }
.agy-hljs .hljs-deletion { color: var(--g-red, #f43f5e); }
.agy-hljs .hljs-meta,
.agy-hljs .hljs-symbol { color: var(--g-ochre, #facc15); }
`;

let hljsStyleInjected = false;
function ensureHljsThemeStyle(): void {
  if (hljsStyleInjected || typeof document === 'undefined') return;
  hljsStyleInjected = true;
  const el = document.createElement('style');
  el.setAttribute('data-agy-hljs', '1');
  el.textContent = HLJS_THEME_CSS;
  document.head.appendChild(el);
}

export function isLightThemeMode(theme?: ThemeMode): boolean {
  if (theme === 'archive' || theme === 'dsh-light') return true;
  if (theme === 'system' && typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: light)').matches;
  }
  return false;
}

function escapeHtmlPlain(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function highlightCodeToHtml(code: string, lang?: string): string {
  if (!code) return '';
  if (code.length > 45_000) return escapeHtmlPlain(code);
  const cleanLang = (lang || '')
    .trim()
    .toLowerCase()
    .replace(/^language-/, '');
  try {
    if (cleanLang && cleanLang !== 'code' && cleanLang !== 'text' && cleanLang !== 'plaintext' && hljs.getLanguage(cleanLang)) {
      return hljs.highlight(code, { language: cleanLang, ignoreIllegals: true }).value;
    }
    if (cleanLang === 'text' || cleanLang === 'plaintext' || cleanLang === 'txt') {
      return escapeHtmlPlain(code);
    }
    return hljs.highlightAuto(code).value;
  } catch {
    return escapeHtmlPlain(code);
  }
}

export const HighlightedCodeBlock: React.FC<{
  lang: string;
  code: string;
  defaultOpen?: boolean;
  onCopied?: (msg: string) => void;
}> = ({ lang, code, defaultOpen, onCopied }) => {
  useEffect(() => {
    ensureHljsThemeStyle();
  }, []);

  const lines = useMemo(() => code.split('\n'), [code]);
  const [open, setOpen] = useState(defaultOpen ?? lines.length <= 16);
  const [copied, setCopied] = useState(false);

  const highlightedHtml = useMemo(() => (open ? highlightCodeToHtml(code, lang) : ''), [open, code, lang]);

  const preview = useMemo(() => {
    const firstNonEmpty = lines.find((l) => l.trim().length > 0) || lines[0] || '';
    return `${firstNonEmpty.trim()} · ${lines.length} 行`;
  }, [lines]);

  const handleCopy = async () => {
    const ok = await copyToClipboard(code);
    if (ok) {
      setCopied(true);
      onCopied?.('已复制代码');
      window.setTimeout(() => setCopied(false), 1400);
    }
  };

  return (
    <div className="r-sm border g-rule g-code overflow-hidden my-2">
      <div className="px-2.5 py-1.5 flex items-center justify-between gap-2 border-b g-rule g-card-2">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="flex items-center gap-1.5 text-[11.5px] font-mono g-ink-2 min-w-0 truncate"
        >
          <span className={`g-chev ${open ? 'open' : ''} g-ink-3`}>
            <IconChevRight />
          </span>
          <span className="truncate">{lang || 'code'}</span>
          <span className="text-[10px] g-ink-4 tabular-nums">({lines.length})</span>
        </button>
        <div className="flex items-center gap-2 text-[11px] shrink-0">
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="g-ghost min-h-[30px] px-2 flex items-center gap-1 g-ink-2"
          >
            {copied ? <IconCheck className="w-[11px] h-[11px] g-cyan" /> : <IconCopy />}
            <span>{copied ? '已复制' : '复制'}</span>
          </button>
          <button type="button" onClick={() => setOpen((v) => !v)} className="g-cyan min-h-[30px] px-1.5 font-medium">
            {open ? '收起' : '展开'}
          </button>
        </div>
      </div>
      {open ? (
        <pre className="agy-hljs p-2.5 m-0 text-[11.5px] font-mono g-ink-1 overflow-x-auto leading-relaxed phone-scroll select-text">
          <code dangerouslySetInnerHTML={{ __html: highlightedHtml }} />
        </pre>
      ) : (
        <div
          onClick={() => setOpen(true)}
          className="px-2.5 py-1.5 text-[11.5px] font-mono g-ink-3 truncate cursor-pointer"
        >
          {preview}
        </div>
      )}
    </div>
  );
};

export const MathBlock: React.FC<{
  tex: string;
  displayMode?: boolean;
  onCopied?: (msg: string) => void;
}> = ({ tex, displayMode = true, onCopied }) => {
  const [showRaw, setShowRaw] = useState(false);
  const html = useMemo(() => renderLatexMathToHtml(tex, displayMode), [tex, displayMode]);

  return (
    <div className="my-2 r-sm border g-rule g-card p-2.5 space-y-1.5">
      <div className="flex items-center justify-between gap-2 text-[10px] font-mono g-ink-4">
        <span>MATH · KaTeX</span>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setShowRaw((v) => !v)}
            className="g-ghost px-1.5 h-5 text-[10px] font-mono g-ink-3"
          >
            {showRaw ? '公式视图' : 'LaTeX 源码'}
          </button>
          <button
            type="button"
            onClick={async () => {
              if (await copyToClipboard(tex)) onCopied?.('已复制 LaTeX 源码');
            }}
            className="g-ghost px-1.5 h-5 text-[10px] font-mono g-cyan flex items-center gap-1"
          >
            <IconCopy className="w-2.5 h-2.5" />
            <span>复制</span>
          </button>
        </div>
      </div>
      {showRaw ? (
        <pre className="m-0 p-2 r-xs g-code text-[11.5px] font-mono g-ink-2 overflow-x-auto select-text">{tex}</pre>
      ) : (
        <div
          className="overflow-x-auto phone-scroll py-1 text-[13.5px] g-ink-1 select-text"
          dangerouslySetInnerHTML={{ __html: html }}
        />
      )}
    </div>
  );
};

let mermaidSeq = 0;

export const MermaidBlock: React.FC<{
  code: string;
  onCopied?: (msg: string) => void;
}> = ({ code, onCopied }) => {
  const { prefs } = useAppStore();
  const isLight = isLightThemeMode(prefs.theme);
  const [svgHtml, setSvgHtml] = useState<string>('');
  const [renderErr, setRenderErr] = useState<string | null>(null);
  const [showRaw, setShowRaw] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const trimmed = code.trim();
    if (!trimmed) {
      setSvgHtml('');
      setRenderErr(null);
      return;
    }

    const timer = window.setTimeout(async () => {
      try {
        const mod = await import('mermaid');
        const mermaid = mod.default || mod;
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          theme: isLight ? 'neutral' : 'dark',
          suppressErrorRendering: true,
          fontFamily: 'ui-sans-serif, -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif',
        });
        mermaidSeq += 1;
        const renderId = `agy-mmd-${Date.now()}-${mermaidSeq}`;
        const { svg } = await mermaid.render(renderId, trimmed);
        if (!cancelled) {
          setSvgHtml(svg);
          setRenderErr(null);
        }
      } catch (err) {
        if (!cancelled) {
          setRenderErr(err instanceof Error ? err.message : 'Mermaid 语法解析中');
        }
      }
    }, 120);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [code, isLight]);

  const handleCopy = async () => {
    if (await copyToClipboard(code)) {
      setCopied(true);
      onCopied?.('已复制 Mermaid 源码');
      window.setTimeout(() => setCopied(false), 1400);
    }
  };

  return (
    <div className="my-2 r-sm border g-rule g-card overflow-hidden">
      <div className="px-2.5 py-1.5 border-b g-rule g-card-2 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[11px] font-mono g-ink-2">
          <span className="prts-inv">MERMAID</span>
          {renderErr && !svgHtml && <span className="text-[10px] g-ink-4 truncate max-w-[140px]">源码预览</span>}
        </div>
        <div className="flex items-center gap-1 text-[10.5px] font-mono shrink-0">
          {!showRaw && svgHtml && (
            <>
              <button
                type="button"
                aria-label="缩小图表"
                onClick={() => setZoom((z) => Math.max(0.5, Number((z - 0.2).toFixed(2))))}
                className="g-ghost w-6 h-6 flex items-center justify-center g-ink-2"
              >
                −
              </button>
              <button
                type="button"
                onClick={() => setZoom(1)}
                className="g-ghost px-1.5 h-6 text-[10px] tabular-nums g-ink-3"
              >
                {Math.round(zoom * 100)}%
              </button>
              <button
                type="button"
                aria-label="放大图表"
                onClick={() => setZoom((z) => Math.min(2.6, Number((z + 0.2).toFixed(2))))}
                className="g-ghost w-6 h-6 flex items-center justify-center g-ink-2"
              >
                +
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => setShowRaw((v) => !v)}
            className={`g-ghost px-2 h-6 ${showRaw ? 'g-cyan font-semibold' : 'g-ink-2'}`}
          >
            {showRaw ? '图表' : '源码'}
          </button>
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="g-ghost px-2 h-6 flex items-center gap-1 g-ink-2"
          >
            {copied ? <IconCheck className="w-3 h-3 g-cyan" /> : <IconCopy className="w-3 h-3" />}
            <span>{copied ? '已复制' : '复制'}</span>
          </button>
        </div>
      </div>

      {showRaw || !svgHtml ? (
        <div className="space-y-1">
          {renderErr && !showRaw && (
            <div className="px-2.5 pt-1.5 text-[10.5px] font-mono g-ink-4 truncate">{renderErr}</div>
          )}
          <pre className="p-2.5 m-0 text-[11.5px] font-mono g-ink-2 overflow-x-auto leading-relaxed phone-scroll select-text">
            <code>{code}</code>
          </pre>
        </div>
      ) : (
        <div className="p-3 overflow-auto phone-scroll max-h-[520px] flex justify-center">
          <div
            style={{
              transform: zoom !== 1 ? `scale(${zoom})` : undefined,
              transformOrigin: 'top center',
              transition: 'transform 140ms ease',
            }}
            className="min-w-0 max-w-full [&_svg]:max-w-full [&_svg]:h-auto"
            dangerouslySetInnerHTML={{ __html: svgHtml }}
          />
        </div>
      )}
    </div>
  );
};

export const CarouselBlock: React.FC<{
  slides: string[];
  renderSlide: (slideMarkdown: string, index: number) => React.ReactNode;
}> = ({ slides, renderSlide }) => {
  const [idx, setIdx] = useState(0);
  const swipeStartX = useRef<number | null>(null);
  const count = slides.length;
  const safeIdx = count > 0 ? Math.min(idx, count - 1) : 0;

  if (count === 0) return null;

  return (
    <div
      role="region"
      aria-roledescription="carousel"
      aria-label={`幻灯片轮播 ${safeIdx + 1} / ${count}`}
      tabIndex={0}
      className="my-2.5 r-sm border g-rule-2 g-card overflow-hidden"
      onKeyDown={(e) => {
        const target = e.target as HTMLElement | null;
        if (
          target &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT' ||
            target.isContentEditable)
        ) {
          return;
        }
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          setIdx((i) => Math.max(0, Math.min(count - 1, i) - 1));
        } else if (e.key === 'ArrowRight') {
          e.preventDefault();
          setIdx((i) => Math.min(count - 1, Math.min(count - 1, i) + 1));
        }
      }}
      onTouchStart={(e) => {
        swipeStartX.current = e.touches[0]?.clientX ?? null;
      }}
      onTouchEnd={(e) => {
        const startX = swipeStartX.current;
        const endX = e.changedTouches[0]?.clientX;
        swipeStartX.current = null;
        if (startX !== null && typeof endX === 'number') {
          const dx = endX - startX;
          if (dx < -45 && safeIdx < count - 1) setIdx(safeIdx + 1);
          else if (dx > 45 && safeIdx > 0) setIdx(safeIdx - 1);
        }
      }}
    >
      <div className="px-3 py-1.5 border-b g-rule g-card-2 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-[11px] font-mono">
          <span className="prts-inv">SLIDE</span>
          <span className="g-cyan font-semibold tabular-nums">
            {safeIdx + 1} / {count}
          </span>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={safeIdx === 0}
            aria-label="上一页幻灯片"
            onClick={() => setIdx((i) => Math.max(0, i - 1))}
            className="g-ghost px-2 h-6 text-[11px] font-mono disabled:opacity-35"
          >
            ← 上一页
          </button>
          <button
            type="button"
            disabled={safeIdx >= count - 1}
            aria-label="下一页幻灯片"
            onClick={() => setIdx((i) => Math.min(count - 1, i + 1))}
            className="g-ghost px-2 h-6 text-[11px] font-mono disabled:opacity-35"
          >
            下一页 →
          </button>
        </div>
      </div>

      <div className="p-3 min-h-[72px]">{renderSlide(slides[safeIdx] || '', safeIdx)}</div>

      {count > 1 && (
        <div className="px-3 pb-2 flex items-center justify-center gap-1.5">
          {slides.map((_, i) => (
            <button
              key={i}
              type="button"
              aria-label={`切换到第 ${i + 1} 页`}
              onClick={() => setIdx(i)}
              className="h-1.5 rounded-full transition-all"
              style={{
                width: i === safeIdx ? '16px' : '6px',
                background: i === safeIdx ? 'var(--g-cyan)' : 'var(--g-rule-2)',
              }}
            />
          ))}
        </div>
      )}
    </div>
  );
};

function buildSemanticGenUiTokensCss(isLight: boolean): string {
  const vars = isLight
    ? {
        '--background': '#f8f6f0',
        '--foreground': '#181a18',
        '--card': '#ffffff',
        '--card-foreground': '#181a18',
        '--popover': '#ffffff',
        '--popover-foreground': '#181a18',
        '--primary': '#e05a1e',
        '--primary-foreground': '#ffffff',
        '--secondary': '#efeae0',
        '--secondary-foreground': '#2d302c',
        '--muted': '#ebe5d8',
        '--muted-foreground': '#575b54',
        '--accent': '#e05a1e',
        '--accent-foreground': '#ffffff',
        '--destructive': '#c9372c',
        '--border': 'rgba(24,26,24,0.14)',
        '--input': 'rgba(24,26,24,0.16)',
        '--ring': '#e05a1e',
        '--chart-1': '#e05a1e',
        '--chart-2': '#0e8a8f',
        '--chart-3': '#b45309',
        '--chart-4': '#0d8a6a',
        '--chart-5': '#6366f1',
        '--chart-6': '#ec4899',
      }
    : {
        '--background': '#0b0f17',
        '--foreground': '#f4f7fb',
        '--card': '#121824',
        '--card-foreground': '#f4f7fb',
        '--popover': '#121824',
        '--popover-foreground': '#f4f7fb',
        '--primary': '#22d3ee',
        '--primary-foreground': '#041318',
        '--secondary': '#1b2333',
        '--secondary-foreground': '#bec8d8',
        '--muted': '#171e2c',
        '--muted-foreground': '#96a4ba',
        '--accent': '#22d3ee',
        '--accent-foreground': '#041318',
        '--destructive': '#f43f5e',
        '--border': 'rgba(255,255,255,0.12)',
        '--input': 'rgba(255,255,255,0.16)',
        '--ring': '#22d3ee',
        '--chart-1': '#22d3ee',
        '--chart-2': '#10b981',
        '--chart-3': '#facc15',
        '--chart-4': '#a78bfa',
        '--chart-5': '#f43f5e',
        '--chart-6': '#38bdf8',
      };

  const decls = Object.entries(vars)
    .map(([k, v]) => `${k}:${v};`)
    .join('');
  return `:root{color-scheme:${isLight ? 'light' : 'dark'};${decls}}body{background:var(--background);color:var(--foreground);margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;}`;
}

function injectAgentEmbedBridge(rawHtml: string, isLight: boolean, frameId: string): string {
  const css = buildSemanticGenUiTokensCss(isLight);
  const cspMeta =
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; ` +
    `script-src 'unsafe-inline' 'unsafe-eval' blob: data: https://www.gstatic.com; ` +
    `style-src 'unsafe-inline' blob: data: https://www.gstatic.com; ` +
    `img-src data: blob: https:; font-src data: blob: https://www.gstatic.com; ` +
    `media-src data: blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none';" />`;
  const hasServerCsp = /http-equiv=["']Content-Security-Policy["']/i.test(rawHtml);
  const bridgeScript = `<script>
(function(){
  var FID = ${JSON.stringify(frameId)};
  function reportHeight(){
    var h = Math.max(
      document.documentElement ? document.documentElement.scrollHeight : 0,
      document.body ? document.body.scrollHeight : 0
    );
    if (h > 0) parent.postMessage({ type: 'endlink-agent-embed-resize', frameId: FID, height: h }, '*');
  }
  window.addEventListener('load', reportHeight);
  if (typeof ResizeObserver !== 'undefined') {
    try { new ResizeObserver(reportHeight).observe(document.documentElement); } catch(e){}
  }
  window.addEventListener('message', function(ev){
    var d = ev.data;
    if (!d || d.type !== 'themechange') return;
    if (d.css) {
      var st = document.getElementById('endlink-agent-embed-theme-vars') || document.getElementById('agy-theme-vars');
      if (st) st.textContent = d.css;
    }
    try { window.dispatchEvent(new CustomEvent('endlink-agent-embed-themechange', { detail: { theme: d.theme } })); } catch(e){}
    try { window.dispatchEvent(new CustomEvent('agy:themechange', { detail: { theme: d.theme } })); } catch(e){}
  });
  setTimeout(reportHeight, 80);
})();
</script>`;
  const headPayload = `${hasServerCsp ? '' : cspMeta}<style id="endlink-agent-embed-theme-vars">${css}</style>${bridgeScript}`;
  if (/<head\b[^>]*>/i.test(rawHtml)) {
    return rawHtml.replace(/<head\b[^>]*>/i, (m) => `${m}${headPayload}`);
  }
  if (/<html\b[^>]*>/i.test(rawHtml)) {
    return rawHtml.replace(/<html\b[^>]*>/i, (m) => `${m}<head>${headPayload}</head>`);
  }
  return `<!doctype html><html><head><meta charset="utf-8">${headPayload}</head><body>${rawHtml}</body></html>`;
}

function buildEmbedArtifactCandidates(rawPath: string, rawSessionId?: string): string[] {
  const clean = rawPath.replace(/\\/g, '/');
  const segments = clean.split('/').filter(Boolean);
  const candidates: string[] = [];
  const push = (value: string) => {
    const norm = value.replace(/^\/+/, '').replace(/\/+/g, '/');
    if (!norm || candidates.includes(norm)) return;
    candidates.push(norm);
  };
  if (!clean.startsWith('/')) push(clean);
  if (rawSessionId) {
    const marker = `/${rawSessionId}/`;
    const idx = clean.lastIndexOf(marker);
    if (idx >= 0) push(clean.slice(idx + marker.length));
  }
  const maxSuffix = Math.min(segments.length, 5);
  for (let take = maxSuffix; take >= 2; take -= 1) {
    push(segments.slice(-take).join('/'));
  }
  push(segments[segments.length - 1] || '');
  return candidates;
}

/** Opaque sandboxed <agent-embed> host (VER-03: allow-scripts allow-forms ONLY, NO allow-same-origin, NO master token) */
export const AgentEmbedFrame: React.FC<{
  src: string;
  hostId: string;
  title?: string;
  fallbackHtml?: string;
}> = ({ src, hostId, title, fallbackHtml }) => {
  const { activeSession, prefs, openAuxPane } = useAppStore();
  const isLight = isLightThemeMode(prefs.theme);
  const [rawHtml, setRawHtml] = useState<string>(fallbackHtml || '');
  const [loading, setLoading] = useState<boolean>(!fallbackHtml && Boolean(src));
  const [err, setErr] = useState<string | null>(null);
  const [expandedHeight, setExpandedHeight] = useState(false);
  const [measuredHeight, setMeasuredHeight] = useState(300);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const frameId = useMemo(() => `embed-${Math.random().toString(36).slice(2, 10)}`, []);

  const cleanFilePath = useMemo(() => {
    if (!src) return '';
    if (src.startsWith('file://')) {
      try {
        return decodeURIComponent(src.replace(/^file:\/\//, ''));
      } catch {
        return src.replace(/^file:\/\//, '');
      }
    }
    return src;
  }, [src]);

  useEffect(() => {
    if (fallbackHtml) {
      setRawHtml(fallbackHtml);
      setLoading(false);
      return;
    }
    if (!cleanFilePath) return;
    let cancelled = false;
    setLoading(true);
    setErr(null);

    const loadHtml = async () => {
      try {
        if (/^https?:\/\//i.test(cleanFilePath)) {
          const resp = await fetch(cleanFilePath);
          const txt = await resp.text();
          if (!cancelled) setRawHtml(txt);
          return;
        }
        // Try reading via workspace file API first, then short-lived media ticket fetch
        const ws = activeSession?.workspace || '~';
        try {
          const fileRes = await api.readWorkspaceFile(hostId, ws, cleanFilePath);
          if (fileRes.content && !cancelled) {
            setRawHtml(fileRes.content);
            return;
          }
        } catch {
          // fallback to session artifact or media endpoint with short-lived ticket
        }
        if (activeSession) {
          // Preserve nested artifact directories: try the full path / session-relative suffix first,
          // then progressively shorter suffixes, and finally the basename.
          const candidates = buildEmbedArtifactCandidates(cleanFilePath, activeSession.rawId);
          for (const candidate of candidates) {
            try {
              const artRes = await api.readSessionArtifact(activeSession.id, candidate);
              if (artRes.content && !cancelled) {
                setRawHtml(artRes.content);
                return;
              }
            } catch {
              // try the next candidate
            }
          }
        }
        const ticket = await api.ensureShortLivedTicket('media');
        const mediaUrl = api.getMediaUrl(hostId, cleanFilePath, ticket || undefined);
        const resp = await fetch(mediaUrl);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const txt = await resp.text();
        if (!cancelled) setRawHtml(txt);
      } catch (e) {
        if (!cancelled) setErr(e instanceof Error ? e.message : '无法加载嵌入式组件');
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void loadHtml();
    return () => {
      cancelled = true;
    };
  }, [cleanFilePath, fallbackHtml, hostId, activeSession]);

  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      const data = ev.data as { type?: string; frameId?: string; height?: number } | null;
      if (
        (data?.type === 'endlink-agent-embed-resize' || data?.type === 'agy-agent-embed-resize') &&
        data.frameId === frameId &&
        typeof data.height === 'number'
      ) {
        setMeasuredHeight(Math.max(140, Math.ceil(data.height) + 8));
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [frameId]);

  useEffect(() => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    win.postMessage(
      {
        type: 'themechange',
        theme: isLight ? 'light' : 'dark',
        css: buildSemanticGenUiTokensCss(isLight),
      },
      '*',
    );
  }, [isLight]);

  const srcDoc = useMemo(
    () => (rawHtml ? injectAgentEmbedBridge(rawHtml, isLight, frameId) : ''),
    [rawHtml, isLight, frameId],
  );

  const maxCap = expandedHeight ? 800 : 450;
  const displayHeight = Math.min(maxCap, Math.max(180, measuredHeight));
  const label = title || cleanFilePath.split('/').pop() || 'Interactive Widget';

  return (
    <div className="my-2.5 r-sm border g-rule-2 g-card overflow-hidden">
      <div className="px-2.5 py-1.5 border-b g-rule g-card-2 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="prts-inv">WIDGET</span>
          <span className="text-[11.5px] font-mono g-ink-1 truncate">{label}</span>
        </div>
        <div className="flex items-center gap-1 text-[10.5px] font-mono shrink-0">
          <button
            type="button"
            onClick={() => setExpandedHeight((v) => !v)}
            className="g-ghost px-1.5 h-6 g-ink-2"
          >
            {expandedHeight ? '收起高度' : '展开 (800px)'}
          </button>
          {cleanFilePath && (
            <button
              type="button"
              onClick={() => openAuxPane('files', cleanFilePath)}
              className="g-ghost px-1.5 h-6 g-cyan flex items-center gap-1"
            >
              <IconLayers className="w-3 h-3" />
              <span>侧栏打开</span>
            </button>
          )}
        </div>
      </div>

      {loading ? (
        <div className="p-6 text-center text-[11.5px] font-mono g-ink-3">正在加载交互式组件...</div>
      ) : err ? (
        <div className="p-3 text-[11.5px] font-mono text-rose-400 flex items-center justify-between gap-2">
          <span className="truncate">加载组件失败: {err}</span>
          {cleanFilePath && (
            <button
              type="button"
              onClick={() => openAuxPane('files', cleanFilePath)}
              className="g-card px-2 py-1 text-[10.5px] g-cyan shrink-0"
            >
              查看源文件
            </button>
          )}
        </div>
      ) : (
        <iframe
          ref={iframeRef}
          title={label}
          sandbox="allow-scripts allow-forms"
          referrerPolicy="no-referrer"
          srcDoc={srcDoc}
          style={{ height: `${displayHeight}px` }}
          className="w-full border-0 block bg-transparent"
        />
      )}
    </div>
  );
};

/** Inline <plugin-card catalog-id="..."> Marketplace install / enable / OAuth sign-in embed */
export const PluginCardEmbed: React.FC<{
  catalogId: string;
  hostId: string;
}> = ({ catalogId, hostId }) => {
  const {
    plugins,
    installPlugin,
    togglePlugin,
    setPluginsTab,
    setScreen,
    showToast,
  } = useAppStore();

  const [entry, setEntry] = useState<MarketplaceEntry | null>(null);
  const [accounts, setAccounts] = useState<PluginAccountInfo[]>([]);
  const [busy, setBusy] = useState(false);

  const slug = useMemo(() => {
    const parts = catalogId.split('/').filter(Boolean);
    return parts[parts.length - 1] || catalogId;
  }, [catalogId]);

  const installedPlugin = useMemo(
    () =>
      plugins.find(
        (p) =>
          p.id === catalogId ||
          p.name === catalogId ||
          p.name === slug ||
          p.dir === slug ||
          (p.dir && catalogId.endsWith(`/${p.dir}`)),
      ) || null,
    [plugins, catalogId, slug],
  );

  const refreshMeta = useCallback(async () => {
    if (!catalogId) return;
    try {
      const [mkt, accs] = await Promise.all([
        api.getMarketplace({ q: slug, kind: 'all', hostId }).catch(() => null),
        api.getPluginAccounts(hostId).catch(() => [] as PluginAccountInfo[]),
      ]);
      if (mkt?.entries?.length) {
        const exact =
          mkt.entries.find((e) => e.id === catalogId || e.slug === slug || e.name === slug) || mkt.entries[0];
        setEntry(exact || null);
      }
      setAccounts(accs);
    } catch {
      // ignore
    }
  }, [catalogId, slug, hostId]);

  useEffect(() => {
    void refreshMeta();
  }, [refreshMeta]);

  const matchingProvider = useMemo(
    () =>
      accounts.find(
        (a) =>
          a.pluginName === slug ||
          a.pluginDir === slug ||
          (installedPlugin && (a.pluginName === installedPlugin.name || a.pluginDir === installedPlugin.dir)),
      ) || null,
    [accounts, slug, installedPlugin],
  );

  const isInstalled = Boolean(installedPlugin || entry?.installed);
  const isEnabled = installedPlugin ? installedPlugin.enabled : Boolean(entry?.enabled);
  const needsSignIn = Boolean(installedPlugin?.needsSignIn || (matchingProvider && !matchingProvider.signedIn));

  const handleInstall = async () => {
    setBusy(true);
    try {
      await installPlugin(catalogId, hostId);
      await refreshMeta();
    } finally {
      setBusy(false);
    }
  };

  const handleEnable = async () => {
    if (!installedPlugin) return;
    setBusy(true);
    try {
      await togglePlugin(installedPlugin.dir || installedPlugin.name, true, hostId);
    } finally {
      setBusy(false);
    }
  };

  const handleSignIn = async () => {
    if (!matchingProvider) {
      setPluginsTab('plugins');
      setScreen('plugins');
      return;
    }
    setBusy(true);
    try {
      const res = await api.startPluginAuth(matchingProvider.pluginName, matchingProvider.providerId, { hostId });
      if (res.authUrl) {
        await openExternalUrl(res.authUrl);
      }
      showToast(res.output || '已发起插件账号授权');
      await refreshMeta();
    } catch (e) {
      showToast(e instanceof Error ? e.message : '发起插件授权失败', 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      data-testid="plugin-card-embed"
      className="my-2 r-sm border border-[var(--g-cyan-ring)] g-card p-3 flex items-start justify-between gap-3"
    >
      <div className="flex items-start gap-2.5 min-w-0 flex-1">
        <div className="w-8 h-8 rounded-lg g-card-2 border g-rule flex items-center justify-center g-cyan shrink-0">
          {entry?.kind === 'skill' ? <IconFile className="w-4 h-4" /> : <IconPlugins className="w-4 h-4" />}
        </div>
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="text-[13px] font-semibold g-ink-1 truncate">
              {installedPlugin?.displayName || entry?.displayName || entry?.name || slug}
            </span>
            <span className="text-[9.5px] font-mono px-1.5 py-0.5 rounded bg-[var(--g-glass-card-2)] g-ink-3">
              {entry?.isPartner ? 'Partner' : entry?.kind === 'skill' ? 'Skill' : 'Marketplace'}
            </span>
            {isInstalled && (
              <span className="text-[9.5px] font-mono px-1.5 py-0.5 rounded bg-[var(--g-cyan-soft)] g-cyan">
                {isEnabled ? '已安装' : '已禁用'}
              </span>
            )}
          </div>
          <div className="text-[10.5px] font-mono g-ink-4 truncate">{catalogId}</div>
          {(installedPlugin?.description || entry?.description) && (
            <div className="text-[12px] g-ink-2 line-clamp-2 pt-0.5">
              {installedPlugin?.description || entry?.description}
            </div>
          )}
        </div>
      </div>

      <div className="flex flex-col items-end gap-1.5 shrink-0">
        {!isInstalled ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleInstall()}
            className="g-cta h-8 px-3 text-[11.5px] font-medium flex items-center gap-1"
          >
            {busy ? <IconRestart className="w-3 h-3 animate-spin" /> : <IconPlus className="w-3 h-3" />}
            <span>{busy ? '安装中...' : '添加插件'}</span>
          </button>
        ) : !isEnabled ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleEnable()}
            className="g-cta h-8 px-3 text-[11.5px] font-medium"
          >
            启用插件
          </button>
        ) : needsSignIn ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleSignIn()}
            className="g-cta h-8 px-3 text-[11.5px] font-medium"
          >
            登录连接
          </button>
        ) : (
          <button
            type="button"
            onClick={() => {
              setPluginsTab('plugins');
              setScreen('plugins');
            }}
            className="g-card g-press h-8 px-2.5 text-[11px] font-mono g-cyan"
          >
            管理插件 →
          </button>
        )}
      </div>
    </div>
  );
};
