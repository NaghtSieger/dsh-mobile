import { marked } from 'marked';
import DOMPurify from 'dompurify';
import katex from 'katex';
import type {
  ExtendedMentionKind,
  ExtendedSessionFilterMode,
  FileAttachment,
  ImageAttachment,
  MentionItem,
  PastedTextChip,
} from './types';
export * from './parityHelpers';

/** Decode UTF-8 base64url string (used by #pair=<base64url>) */
export function decodeBase64Url(input: string): string {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  const bin = atob(padded + '='.repeat(padLen));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

/** Encode UTF-8 string to base64url */
export function encodeBase64Url(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Parse pairing payload from QR scan text, full URL (#pair=... or ?token=...), or raw JSON */
export function parsePairingPayload(raw: string): { url?: string; token?: string } | null {
  const text = raw.trim();
  if (!text) return null;

  // 1. Direct JSON: {"url": "...", "token": "..."}
  if (text.startsWith('{')) {
    try {
      const obj = JSON.parse(text) as { url?: string; serverUrl?: string; token?: string };
      if (obj.token || obj.url || obj.serverUrl) {
        return {
          url: normalizeServerUrl(obj.url || obj.serverUrl || ''),
          token: obj.token?.trim(),
        };
      }
    } catch {
      // fall through
    }
  }

  // 2. URL containing #pair=<base64url>, ?pair=<base64url>, ?token=<token>, or dshmobile/agymobile://pair?url=...&token=...
  try {
    const u = new URL(text);
    const hash = u.hash.replace(/^#/, '');
    const hashParams = new URLSearchParams(hash);
    const pairParam = hashParams.get('pair') || u.searchParams.get('pair');
    if (pairParam) {
      const decoded = JSON.parse(decodeBase64Url(pairParam)) as { url?: string; serverUrl?: string; token?: string };
      const fallbackOrigin = u.protocol === 'http:' || u.protocol === 'https:' ? `${u.protocol}//${u.host}` : '';
      return {
        url: normalizeServerUrl(decoded.url || decoded.serverUrl || fallbackOrigin),
        token: decoded.token?.trim(),
      };
    }
    const urlParam = u.searchParams.get('url') || hashParams.get('url');
    const tokenParam = u.searchParams.get('token') || hashParams.get('token');
    if (tokenParam || urlParam) {
      const fallbackOrigin = u.protocol === 'http:' || u.protocol === 'https:' ? `${u.protocol}//${u.host}` : '';
      return {
        url: normalizeServerUrl(urlParam || fallbackOrigin),
        token: tokenParam?.trim(),
      };
    }
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      return { url: normalizeServerUrl(`${u.protocol}//${u.host}`) };
    }
  } catch {
    // not a full URL
  }

  // 3. Raw pair=<base64url>
  if (text.startsWith('pair=') || text.startsWith('#pair=')) {
    try {
      const b64 = text.replace(/^#?pair=/, '');
      const decoded = JSON.parse(decodeBase64Url(b64)) as { url?: string; token?: string };
      return {
        url: normalizeServerUrl(decoded.url || ''),
        token: decoded.token?.trim(),
      };
    } catch {
      return null;
    }
  }

  return null;
}

export function normalizeServerUrl(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (!/^https?:\/\//i.test(trimmed)) {
    return `https://${trimmed}`;
  }
  return trimmed;
}

export function buildMediaUrl(
  serverUrl: string,
  token: string,
  hostId: string,
  filePath: string,
): string {
  let cleanPath = filePath.trim();
  if (cleanPath.startsWith('file://')) {
    try {
      cleanPath = decodeURIComponent(cleanPath.replace(/^file:\/\//, ''));
    } catch {
      cleanPath = cleanPath.replace(/^file:\/\//, '');
    }
  }
  const base = serverUrl ? serverUrl.replace(/\/+$/, '') : '';
  const qs = new URLSearchParams();
  qs.set('hostId', hostId);
  qs.set('path', cleanPath);
  if (token) qs.set('token', token);
  return `${base}/api/media?${qs.toString()}`;
}

const BARE_LOCAL_MEDIA_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|avif|bmp|ico|mp4|webm|mov|mp3|wav|m4a|ogg)$/i;

function isBareLocalMediaPath(src: string): boolean {
  if (!src.startsWith('/') || src.startsWith('//') || src.startsWith('/api/')) return false;
  const clean = src.split(/[?#]/)[0] || '';
  return BARE_LOCAL_MEDIA_EXT_RE.test(clean);
}

/** Rewrite file:///... and bare /abs/path.png media paths inside markdown and HTML img tags to authenticated /api/media URLs */
export function rewriteLocalMediaInMarkdown(
  markdown: string,
  hostId: string,
  serverUrl: string,
  token: string,
): string {
  if (!markdown) return '';
  // 1. Rewrite HTML <img ... src="file:///..." ...> and bare local /abs/path.png
  let out = markdown.replace(
    /(<img\b[^>]*?\bsrc=["'])((?:file:\/\/|\/)[^"']+)(["'])/gi,
    (m, pre: string, srcUrl: string, post: string) => {
      if (srcUrl.toLowerCase().startsWith('file://') || isBareLocalMediaPath(srcUrl)) {
        return `${pre}${buildMediaUrl(serverUrl, token, hostId, srcUrl)}${post}`;
      }
      return m;
    },
  );
  // 2. Rewrite Markdown ![alt](file:///...) and ![alt](/abs/path.png)
  out = out.replace(
    /(!\[[^\]]*\]\()((?:file:\/\/|\/)[^)\s]+)(\))/gi,
    (m, pre: string, srcUrl: string, post: string) => {
      if (srcUrl.toLowerCase().startsWith('file://') || isBareLocalMediaPath(srcUrl)) {
        return `${pre}${buildMediaUrl(serverUrl, token, hostId, srcUrl)}${post}`;
      }
      return m;
    },
  );
  return out;
}

// ==================== DSH MEME CATALOG & `[表情: ...]` RENDERING ====================
export interface DshMemeCatalogItem {
  path: string;
  caption?: string;
  keywords?: string;
  tag?: string;
  url?: string;
}

interface MemeIndexEntry {
  url: string;
  caption: string;
  keywords: string;
  file_name: string;
  tag: string;
}

const DSH_MEME_PATTERN = /\[表情\s*[:：]\s*([^\]]+)\](?:\((https?:\/\/[^\s)]+)\))?/g;
let memeCatalogItems: MemeIndexEntry[] = [];
const memeCaptionIndex = new Map<string, string>();
const memeKeywordIndex = new Map<string, string>();

function foldMemeCaption(value: string): string {
  return String(value || '')
    .trim()
    .replace(/[\u201c\u201d\u2018\u2019\u300c\u300d\u300e\u300f\u00ab\u00bb]/g, '"')
    .replace(/\s+/g, ' ');
}

function looseMemeCaption(value: string): string {
  return foldMemeCaption(value).replace(/["'\s]/g, '');
}

function addMemeIndexKey(map: Map<string, string>, key: string | undefined, url: string) {
  const raw = String(key || '').trim();
  if (!raw) return;
  const forms = new Set([
    raw,
    raw.toLowerCase(),
    foldMemeCaption(raw),
    foldMemeCaption(raw).toLowerCase(),
    looseMemeCaption(raw),
    looseMemeCaption(raw).toLowerCase(),
  ]);
  for (const form of forms) {
    if (form && !map.has(form)) map.set(form, url);
  }
}

/** Populate the in-memory meme catalog used by `[表情: ...]` rendering. */
export function setMemeCatalog(items: DshMemeCatalogItem[]): void {
  memeCatalogItems = [];
  memeCaptionIndex.clear();
  memeKeywordIndex.clear();
  for (const item of items || []) {
    if (!item || typeof item !== 'object') continue;
    const rawPath = typeof item.path === 'string' ? item.path : '';
    const rawUrl =
      typeof item.url === 'string' && item.url.trim()
        ? item.url.trim()
        : rawPath
          ? `/dsh-memes/${rawPath
              .split('/')
              .map((seg) => encodeURIComponent(seg))
              .join('/')}`
          : '';
    if (!rawUrl) continue;
    const caption = String(item.caption || '');
    const keywords = String(item.keywords || '');
    const tag = String(item.tag || '');
    const fileName = rawPath ? rawPath.split('/').pop() || '' : '';
    memeCatalogItems.push({ url: rawUrl, caption, keywords, file_name: fileName, tag });
    addMemeIndexKey(memeCaptionIndex, caption, rawUrl);
    addMemeIndexKey(memeCaptionIndex, fileName, rawUrl);
    addMemeIndexKey(memeKeywordIndex, keywords, rawUrl);
    for (const word of keywords.split(/\s+/)) addMemeIndexKey(memeKeywordIndex, word, rawUrl);
    addMemeIndexKey(memeKeywordIndex, tag, rawUrl);
  }
}

function findMemeCatalogUrl(desc: string): string | null {
  const raw = String(desc || '').trim();
  if (!raw) return null;
  const candidates = [
    raw,
    raw.toLowerCase(),
    foldMemeCaption(raw),
    foldMemeCaption(raw).toLowerCase(),
    looseMemeCaption(raw),
    looseMemeCaption(raw).toLowerCase(),
  ];
  for (const key of candidates) {
    if (!key) continue;
    const hit = memeCaptionIndex.get(key) || memeKeywordIndex.get(key);
    if (hit) return hit;
  }
  const target = looseMemeCaption(raw).toLowerCase();
  if (!target) return null;
  for (const item of memeCatalogItems) {
    const hay = [item.caption, item.keywords, item.file_name, item.tag]
      .map((value) => looseMemeCaption(value).toLowerCase())
      .filter(Boolean);
    if (hay.some((value) => value === target || value.includes(target) || target.includes(value))) {
      return item.url;
    }
  }
  for (const item of memeCatalogItems) {
    const tokens = item.keywords
      .split(/\s+/)
      .map((token) => foldMemeCaption(token).toLowerCase())
      .filter((token) => token.length >= 2);
    if (tokens.some((token) => target.includes(token) || token.includes(target))) {
      return item.url;
    }
  }
  return null;
}

function escapeHtmlText(value: string): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeHtmlAttr(value: string): string {
  return escapeHtmlText(value).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function resolveMemeUrl(url: string, serverUrl: string): string {
  const clean = url.trim();
  if (/^https?:\/\//i.test(clean) || clean.startsWith('data:')) return clean;
  if (clean.startsWith('//')) return `https:${clean}`;
  const base = (serverUrl || '').replace(/\/+$/, '');
  if (clean.startsWith('/')) return base ? `${base}${clean}` : clean;
  return base ? `${base}/${clean}` : clean;
}

/**
 * Rewrite DSH `[表情: 描述]` / `[表情: 描述](https://...)` tags into compact meme markup.
 * Known catalog entries render `<img class="dsh-meme" ...>`; unknown entries degrade to a
 * styled pill instead of exposing raw `[表情: ...]` text.
 */
export function rewriteDshMemesInMarkdown(markdown: string, serverUrl = ''): string {
  if (!markdown || !markdown.includes('[表情')) return markdown || '';
  const placeholders: string[] = [];
  const stash = (text: string): string => {
    const idx = placeholders.length;
    placeholders.push(text);
    return `\u0000DSH_MEME_CODE_${idx}\u0000`;
  };
  // Protect fenced code blocks and inline code spans so meme syntax inside code is untouched.
  let working = markdown.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, (m) => stash(m));
  working = working.replace(/(`+)[^\n]*?\1/g, (m) => stash(m));

  working = working.replace(
    DSH_MEME_PATTERN,
    (_match, rawDesc: string, explicitUrl?: string) => {
      const desc = String(rawDesc || '').trim() || '表情';
      const resolvedUrl = explicitUrl?.trim() || findMemeCatalogUrl(desc);
      if (resolvedUrl) {
        const src = resolveMemeUrl(resolvedUrl, serverUrl);
        const safeDesc = escapeHtmlAttr(desc);
        return `<img class="dsh-meme" src="${escapeHtmlAttr(src)}" alt="${safeDesc}" title="${safeDesc}" loading="lazy" decoding="async" data-dsh-meme="${safeDesc}" />`;
      }
      const safeDesc = escapeHtmlAttr(desc);
      return `<span class="dsh-meme-fallback" title="${safeDesc}" data-dsh-meme-fallback="${safeDesc}">🐾 ${escapeHtmlText(desc)}</span>`;
    },
  );
  return working.replace(/\u0000DSH_MEME_CODE_(\d+)\u0000/g, (_m, idxStr: string) => placeholders[Number(idxStr)] ?? '');
}

export interface ParsedMarkdownSegment {
  type: 'html' | 'code' | 'mermaid' | 'carousel' | 'math' | 'agent-embed' | 'plugin-card';
  content: string;
  lang?: string;
  slides?: string[];
  displayMode?: boolean;
  embedSrc?: string;
  catalogId?: string;
  attrs?: Record<string, string>;
}

/** Split carousel content by <!-- slide --> comments while respecting nested 3+ backtick fences */
export function splitCarouselSlides(raw: string): string[] {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  const slides: string[] = [];
  let buf: string[] = [];
  let inNestedFence = false;
  let nestedFenceLen = 3;

  for (const line of lines) {
    if (!inNestedFence) {
      const openFence = line.match(/^\s{0,3}(`{3,})\s*[^\s`]*/);
      if (openFence) {
        inNestedFence = true;
        nestedFenceLen = openFence[1].length;
        buf.push(line);
        continue;
      }
      if (/^\s*<!--\s*slide\s*-->\s*$/i.test(line)) {
        const slideText = buf.join('\n').trim();
        if (slideText) slides.push(slideText);
        buf = [];
        continue;
      }
      buf.push(line);
    } else {
      const closeFence = line.match(/^\s{0,3}(`{3,})\s*$/);
      if (closeFence && closeFence[1].length >= nestedFenceLen) {
        inNestedFence = false;
      }
      buf.push(line);
    }
  }
  const tail = buf.join('\n').trim();
  if (tail || slides.length === 0) {
    slides.push(tail);
  }
  return slides;
}

function parseTagAttributes(rawAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(rawAttrs)) !== null) {
    const key = m[1].toLowerCase();
    const val = m[2] ?? m[3] ?? m[4] ?? '';
    attrs[key] = val;
  }
  return attrs;
}

/** Render LaTeX expression to HTML via KaTeX with \label{...} support */
export function renderLatexMathToHtml(tex: string, displayMode: boolean): string {
  let normalized = tex.trim();
  if (!normalized) return '';
  if (displayMode) {
    if (!/\\tag\s*\{/.test(normalized)) {
      normalized = normalized.replace(/\\label\s*\{([^}]*)\}/g, (_m, lbl: string) => `\\tag{${lbl}}`);
    } else {
      normalized = normalized.replace(/\\label\s*\{[^}]*\}/g, '');
    }
  } else {
    normalized = normalized.replace(/\\label\s*\{[^}]*\}/g, '');
  }
  try {
    return katex.renderToString(normalized, {
      displayMode,
      throwOnError: false,
      strict: false,
      trust: false,
    });
  } catch {
    const escaped = normalized
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    return `<code class="agy-math-fallback">${escaped}</code>`;
  }
}

function splitProseIntoRichSegments(chunk: string): ParsedMarkdownSegment[] {
  const out: ParsedMarkdownSegment[] = [];
  if (!chunk.trim()) return out;

  // Protect inline code spans (`...`) before scanning for <agent-embed>, <plugin-card>, or multi-line $$...$$ blocks
  const codeSpans: string[] = [];
  const protectedChunk = chunk.replace(/(`+)([^`]|(?!\1)`)+?\1/g, (match) => {
    const idx = codeSpans.length;
    codeSpans.push(match);
    return `@@AGY_INLINECODE_${idx}@@`;
  });

  const restoreCodeSpans = (s: string): string =>
    s.replace(/@@AGY_INLINECODE_(\d+)@@/g, (_m, idxStr: string) => codeSpans[Number(idxStr)] ?? '');

  const blockPattern =
    /<agent-embed\b([^>]*?)(?:\/>|>([\s\S]*?)<\/agent-embed>)|<plugin-card\b([^>]*?)(?:\/>|>([\s\S]*?)<\/plugin-card>)|(?:^|\n)\s*\$\$\s*\n([\s\S]+?)\n\s*\$\$\s*(?=\n|$)/gi;

  let lastIdx = 0;
  let match: RegExpExecArray | null;

  const pushHtmlSlice = (rawSlice: string) => {
    const restored = restoreCodeSpans(rawSlice).trim();
    if (restored) {
      out.push({ type: 'html', content: renderSafeMarkdown(restored) });
    }
  };

  while ((match = blockPattern.exec(protectedChunk)) !== null) {
    if (match.index > lastIdx) {
      pushHtmlSlice(protectedChunk.slice(lastIdx, match.index));
    }
    const full = match[0];
    if (/^<agent-embed\b/i.test(full.trim())) {
      const attrs = parseTagAttributes(restoreCodeSpans(match[1] || ''));
      out.push({
        type: 'agent-embed',
        content: restoreCodeSpans(match[2] || '').trim(),
        embedSrc: attrs.src || attrs.href || '',
        attrs,
      });
    } else if (/^<plugin-card\b/i.test(full.trim())) {
      const attrs = parseTagAttributes(restoreCodeSpans(match[3] || ''));
      out.push({
        type: 'plugin-card',
        content: restoreCodeSpans(match[4] || '').trim(),
        catalogId: attrs['catalog-id'] || attrs.id || attrs.plugin || '',
        attrs,
      });
    } else if (match[5] !== undefined) {
      out.push({
        type: 'math',
        lang: 'math',
        displayMode: true,
        content: restoreCodeSpans(match[5]).trim(),
      });
    }
    lastIdx = match.index + full.length;
  }

  if (lastIdx < protectedChunk.length) {
    pushHtmlSlice(protectedChunk.slice(lastIdx));
  }

  return out;
}

/** Split markdown into sanitized HTML segments, interactive code blocks, Mermaid, Carousels, Math, AgentEmbeds & PluginCards.
 * Supports CRLF, 3+ backtick fences, indented fences, info strings, and unclosed streaming fences. */
export function parseMarkdownWithCodeBlocks(
  markdown: string,
  hostId: string,
  serverUrl: string,
  token: string,
): ParsedMarkdownSegment[] {
  const rewritten = rewriteLocalMediaInMarkdown(markdown, hostId, serverUrl, token).replace(/\r\n?/g, '\n');
  const lines = rewritten.split('\n');
  const segments: ParsedMarkdownSegment[] = [];
  let textBuf: string[] = [];
  let codeBuf: string[] = [];
  let inCode = false;
  let fenceLen = 3;
  let codeLang = 'code';

  const flushText = () => {
    const rawChunk = textBuf.join('\n').trim();
    const chunk = rewriteDshMemesInMarkdown(rawChunk, serverUrl);
    if (chunk) {
      segments.push(...splitProseIntoRichSegments(chunk));
    }
    textBuf = [];
  };

  const flushCode = () => {
    const rawContent = codeBuf.join('\n').replace(/\n$/, '');
    const lowerLang = (codeLang || 'code').toLowerCase();
    if (lowerLang === 'mermaid' || lowerLang === 'mmd') {
      segments.push({
        type: 'mermaid',
        lang: 'mermaid',
        content: rawContent,
      });
    } else if (lowerLang === 'carousel') {
      segments.push({
        type: 'carousel',
        lang: 'carousel',
        content: rawContent,
        slides: splitCarouselSlides(rawContent),
      });
    } else if (lowerLang === 'math' || lowerLang === 'latex' || lowerLang === 'tex' || lowerLang === 'katex') {
      segments.push({
        type: 'math',
        lang: lowerLang,
        displayMode: true,
        content: rawContent,
      });
    } else {
      segments.push({
        type: 'code',
        lang: codeLang || 'code',
        content: rawContent,
      });
    }
    codeBuf = [];
  };

  for (const line of lines) {
    if (!inCode) {
      const openMatch = line.match(/^\s{0,3}(`{3,})\s*([^\s`]*).*$/);
      if (openMatch) {
        flushText();
        inCode = true;
        fenceLen = openMatch[1].length;
        codeLang = openMatch[2]?.trim() || 'code';
        continue;
      }
      textBuf.push(line);
    } else {
      const closeMatch = line.match(/^\s{0,3}(`{3,})\s*$/);
      if (closeMatch && closeMatch[1].length >= fenceLen) {
        flushCode();
        inCode = false;
        continue;
      }
      codeBuf.push(line);
    }
  }

  if (inCode) {
    // Handle unclosed streaming fence gracefully as a live block
    flushCode();
  } else {
    flushText();
  }

  if (segments.length === 0 && rewritten.trim()) {
    segments.push({ type: 'html', content: renderSafeMarkdown(rewritten) });
  }
  return segments;
}

export const SAFE_MARKDOWN_URI_REGEXP =
  /^(?:(?:https?|mailto|tel|file|conversation|sidecar|customization|agymobile|dshmobile):|data:image\/|\/api\/(?:media|sessions|workspace|preview-proxy|sidecar-proxy)|\/dsh-memes\/|#|\.\.?\/)/i;

function sanitizeHtmlUniversal(rawHtml: string): string {
  const dp = DOMPurify as unknown as {
    sanitize?: (dirty: string, cfg?: Record<string, unknown>) => string;
  };
  if (dp && typeof dp.sanitize === 'function') {
    return dp.sanitize(rawHtml, {
      ADD_ATTR: ['target', 'rel', 'loading', 'decoding', 'data-alert', 'id', 'class', 'data-dsh-meme', 'data-dsh-meme-fallback'],
      ALLOWED_URI_REGEXP: SAFE_MARKDOWN_URI_REGEXP,
    });
  }
  // Node.js headless unit-test fallback (when window/document is absent)
  return rawHtml
    .replace(/<(script|iframe|object|embed|style|form|meta|link)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<(script|iframe|object|embed|style|form|meta|link)\b[^>]*\/?>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(
      /\b(href|src)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi,
      (full, attr: string, dq?: string, sq?: string) => {
        const uri = (dq ?? sq ?? '').trim();
        if (!uri || SAFE_MARKDOWN_URI_REGEXP.test(uri)) {
          return full;
        }
        return `${attr}=""`;
      },
    );
}

const GFM_ALERT_META: Record<string, { label: string; colorVar: string; bgVar: string }> = {
  NOTE: { label: 'NOTE', colorVar: 'var(--g-cyan)', bgVar: 'var(--g-cyan-soft)' },
  TIP: { label: 'TIP', colorVar: 'var(--g-green)', bgVar: 'var(--g-green-soft)' },
  IMPORTANT: { label: 'IMPORTANT', colorVar: '#a78bfa', bgVar: 'rgba(167,139,250,0.13)' },
  WARNING: { label: 'WARNING', colorVar: 'var(--g-ochre)', bgVar: 'var(--g-ochre-soft)' },
  CAUTION: { label: 'CAUTION', colorVar: 'var(--g-red)', bgVar: 'var(--g-red-soft)' },
};

function extractGfmAlerts(md: string, alertsOut: Array<{ kind: string; title: string; bodyMd: string }>): string {
  const lines = md.split('\n');
  const result: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const headerMatch = lines[i].match(/^\s*>\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]+(.*))?$/i);
    if (headerMatch) {
      const kind = headerMatch[1].toUpperCase();
      const customTitle = (headerMatch[2] || '').trim();
      const bodyLines: string[] = [];
      i += 1;
      while (i < lines.length && /^\s*>/.test(lines[i])) {
        bodyLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i += 1;
      }
      const tokenIdx = alertsOut.length;
      alertsOut.push({
        kind,
        title: customTitle || GFM_ALERT_META[kind]?.label || kind,
        bodyMd: bodyLines.join('\n').trim(),
      });
      result.push(`\n@@AGY_ALERT_${tokenIdx}@@\n`);
      continue;
    }
    result.push(lines[i]);
    i += 1;
  }
  return result.join('\n');
}

export function slugifyHeadingId(rawText: string): string {
  const plain = rawText
    .replace(/<[^>]+>/g, '')
    .replace(/&[a-z0-9#]+;/gi, '')
    .trim()
    .toLowerCase();
  const slug = plain
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return slug || 'section';
}

export function renderSafeMarkdown(md: string): string {
  if (!md) return '';

  // 1. Protect inline code spans (`...`) so $VAR, $math$, and [!NOTE] inside backticks remain untouched
  const inlineCodes: string[] = [];
  let working = md.replace(/(`+)([^`]|(?!\1)`)+?\1/g, (m) => {
    const idx = inlineCodes.length;
    inlineCodes.push(m);
    return `@@AGY_CODE_${idx}@@`;
  });

  // 2. Extract GFM Alerts (> [!NOTE] .. > [!CAUTION])
  const alerts: Array<{ kind: string; title: string; bodyMd: string }> = [];
  working = extractGfmAlerts(working, alerts);

  // 3. Extract $$...$$ and $VAR-safe $...$ math expressions into placeholders before marked runs
  const mathTokens: Array<{ tex: string; displayMode: boolean }> = [];

  // 3a. Single/multi-line $$...$$ display math
  working = working.replace(/(?<!\\)\$\$([\s\S]+?)(?<!\\)\$\$/g, (_m, tex: string) => {
    if (!tex.trim()) return _m;
    const idx = mathTokens.length;
    mathTokens.push({ tex, displayMode: true });
    return `@@AGY_MATH_${idx}@@`;
  });

  // 3b. Inline $...$ math with strict shell-variable ($VAR, http://$host:$port, $HOME/foo/$USER, $10 - $20) protection
  working = working.replace(
    /(?<![\\A-Za-z0-9_/$])\$(?!\s)([^\n$]+?)(?<!\s)\$(?![A-Za-z0-9_$])/g,
    (full, tex: string) => {
      // Reject pure currency amounts like $100 or shell variable pairs like $FOO/$BAR
      if (/^\d+(?:[.,]\d+)?$/.test(tex)) return full;
      if (/^[A-Z_][A-Z0-9_]*\/\$?[A-Z_][A-Z0-9_]*$/.test(tex)) return full;
      const idx = mathTokens.length;
      mathTokens.push({ tex, displayMode: false });
      return `@@AGY_MATH_${idx}@@`;
    },
  );

  // 3c. Render `[表情: ...]` meme tags (inline code/fences guarded inside the rewriter)
  working = rewriteDshMemesInMarkdown(working);

  // Restore inline code spans right before marked parses Markdown
  working = working.replace(/@@AGY_CODE_(\d+)@@/g, (_m, idxStr: string) => inlineCodes[Number(idxStr)] ?? '');

  const rawHtml = marked.parse(working, { async: false, gfm: true, breaks: true }) as string;
  let clean = sanitizeHtmlUniversal(rawHtml);

  // 4. Render GFM Alerts placeholders into styled callout cards
  clean = clean.replace(/(?:<p>\s*)?@@AGY_ALERT_(\d+)@@(?:\s*<\/p>)?/g, (_m, idxStr: string) => {
    const item = alerts[Number(idxStr)];
    if (!item) return '';
    const meta = GFM_ALERT_META[item.kind] || GFM_ALERT_META.NOTE;
    const restoredBody = item.bodyMd.replace(
      /@@AGY_CODE_(\d+)@@/g,
      (_c, cIdx: string) => inlineCodes[Number(cIdx)] ?? '',
    );
    const bodyHtml = restoredBody ? renderSafeMarkdown(restoredBody) : '';
    const safeTitle = sanitizeHtmlUniversal(item.title);
    return `<div class="agy-alert agy-alert-${item.kind.toLowerCase()}" data-alert="${item.kind}" style="margin:0.55em 0;padding:0.55em 0.8em;border-left:3px solid ${meta.colorVar};background:${meta.bgVar};border-radius:3px;"><div class="agy-alert-title" style="font-size:11.5px;font-weight:700;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:${meta.colorVar};letter-spacing:0.04em;margin-bottom:${bodyHtml ? '4px' : '0'};">${safeTitle}</div>${bodyHtml ? `<div class="agy-alert-body">${bodyHtml}</div>` : ''}</div>`;
  });

  // 5. Add heading slug IDs for message-scoped #fragment anchor links
  const seenSlugs = new Map<string, number>();
  clean = clean.replace(/<(h[1-6])(\b[^>]*)>([\s\S]*?)<\/\1>/gi, (full, tag: string, attrs: string, inner: string) => {
    if (/\bid\s*=/i.test(attrs)) return full;
    const base = slugifyHeadingId(inner);
    const count = seenSlugs.get(base) || 0;
    seenSlugs.set(base, count + 1);
    const slug = count === 0 ? base : `${base}-${count}`;
    return `<${tag}${attrs} id="${slug}">${inner}</${tag}>`;
  });

  // 6. Wrap wide GFM tables in horizontally scrollable containers
  clean = clean.replace(/<table(\b[\s\S]*?)<\/table>/gi, (tableHtml) => {
    return `<div class="agy-table-scroll" style="overflow-x:auto;-webkit-overflow-scrolling:touch;max-width:100%;margin:0.5em 0;">${tableHtml}</div>`;
  });

  // 7. Ensure external http(s) links never hijack Standalone PWA or Capacitor WKWebView (leave file://, conversation://, sidecar://, customization://, #fragment untouched)
  clean = clean.replace(
    /<a\b([^>]*?)href=["'](https?:\/\/[^"']+)["']([^>]*)>/gi,
    (_m, pre: string, href: string, post: string) => {
      const attrs = `${pre}href="${href}"${post}`.replace(/\b(?:target|rel)=["'][^"']*["']/gi, '').trim();
      return `<a ${attrs} target="_blank" rel="noopener noreferrer">`;
    },
  );

  // 8. Keep short inline code identifiers intact without breaking awkwardly at hyphens
  clean = clean.replace(/<code>([^<]{1,28})<\/code>/g, (_m, inner: string) => {
    if (/@@AGY_MATH_\d+@@/.test(inner)) return `<code>${inner}</code>`;
    return `<code class="code-nowrap">${inner}</code>`;
  });

  // 9. Substitute KaTeX math HTML (trust:false output)
  clean = clean.replace(/@@AGY_MATH_(\d+)@@/g, (_m, idxStr: string) => {
    const tok = mathTokens[Number(idxStr)];
    if (!tok) return '';
    const rendered = renderLatexMathToHtml(tok.tex, tok.displayMode);
    return tok.displayMode
      ? `<div class="agy-math-block" style="overflow-x:auto;padding:4px 0;">${rendered}</div>`
      : `<span class="agy-math-inline">${rendered}</span>`;
  });

  return clean;
}

export function formatRelativeTime(iso?: string): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 45) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h`;
  if (diffSec < 86400 * 30) return `${Math.floor(diffSec / 86400)}d`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function formatLocalizedMessageTime(msg: { createdAt?: string; timestamp?: string; time?: string }): string {
  const iso = msg.createdAt || msg.timestamp;
  if (iso) {
    const ts = Date.parse(iso);
    if (!Number.isNaN(ts)) {
      try {
        return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      } catch {
        // fall back
      }
    }
  }
  return msg.time || '';
}

export function formatBytesSize(bytes?: number): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${Math.round(bytes)} B`;
}

export function workspaceBaseName(workspace: string): string {
  if (!workspace) return 'workspace';
  const cleaned = workspace.replace(/\/+$/, '');
  const idx = cleaned.lastIndexOf('/');
  return idx >= 0 ? cleaned.slice(idx + 1) || cleaned : cleaned;
}

/** Smartly abbreviate verbose model IDs for compact mobile header pills (e.g. deepseek/deepseek-reasoner -> DeepSeek R) */
export function formatCompactModelLabel(model?: string): string {
  if (!model || model === 'default') return 'Model';
  const slashIdx = model.indexOf('/');
  const provider = slashIdx > 0 ? model.slice(0, slashIdx).trim().toLowerCase() : '';
  const raw = (slashIdx > 0 ? model.slice(slashIdx + 1) : model).trim() || model;
  const lower = raw.toLowerCase();

  let effortSuffix = '';
  if (/(?:^|[-_\s(])max(?:$|[-_\s)])/.test(lower)) effortSuffix = '-Max';
  else if (/(?:^|[-_\s(])(?:xhigh|extra[-_\s]?high)(?:$|[-_\s)])/.test(lower)) effortSuffix = '-XH';
  else if (/(?:^|[-_\s(])high(?:$|[-_\s)])/.test(lower)) effortSuffix = '-H';
  else if (/(?:^|[-_\s(])medium(?:$|[-_\s)])/.test(lower)) effortSuffix = '-M';
  else if (/(?:^|[-_\s(])low(?:$|[-_\s)])/.test(lower)) effortSuffix = '-L';
  else if (/(?:^|[-_\s(])minimal(?:$|[-_\s)])/.test(lower)) effortSuffix = '-Min';

  if (lower.includes('neon')) return `Neon${effortSuffix}`;
  if (lower.includes('carbon')) return `Carbon${effortSuffix}`;
  if (lower.includes('opus')) return `Opus${effortSuffix}`;
  if (lower.includes('sonnet')) return `Sonnet${effortSuffix}`;
  if (lower.includes('haiku')) return `Haiku${effortSuffix}`;

  // DSH provider/model IDs (deepseek/deepseek-reasoner, openai/gpt-5, google/gemini-2.5-pro, ...)
  if (lower.includes('deepseek') || provider === 'deepseek') {
    if (lower.includes('reasoner')) return `DeepSeek R${effortSuffix}`;
    if (lower.includes('coder')) return `DeepSeek Coder${effortSuffix}`;
    if (lower.includes('chat')) return `DeepSeek Chat${effortSuffix}`;
    const dsVersion = lower.match(/(?:^|[-_])v?(\d+(?:\.\d+)?)/);
    if (dsVersion) return `DeepSeek V${dsVersion[1]}${effortSuffix}`;
    return `DeepSeek${effortSuffix}`;
  }
  if (lower.includes('grok')) {
    const grokMatch = lower.match(/grok[-_\s]?([0-9]+(?:\.[0-9]+)?)?/);
    return `Grok${grokMatch?.[1] || ''}${effortSuffix}`;
  }
  if (lower.includes('kimi')) {
    const kimiMatch = lower.match(/kimi[-_\s]?([a-z0-9.]*)/);
    const variant = (kimiMatch?.[1] || '').toUpperCase();
    return `Kimi${variant ? `-${variant}` : ''}${effortSuffix}`;
  }
  if (lower.includes('qwen')) {
    const qwenMatch = lower.match(/qwen[-_\s]?([0-9]+(?:\.[0-9]+)?)/);
    return `Qwen${qwenMatch?.[1] || ''}${effortSuffix}`;
  }
  if (lower.includes('glm')) {
    const glmMatch = lower.match(/glm[-_\s]?([0-9]+(?:\.[0-9]+)?)/);
    return `GLM${glmMatch?.[1] || ''}${effortSuffix}`;
  }

  const flashMatch = lower.match(/(\d+(?:\.\d+)?)[-_.\s]*flash/);
  if (flashMatch) return `${flashMatch[1]}F${effortSuffix}`;
  if (lower.includes('flash')) return `Flash${effortSuffix}`;

  const proMatch = lower.match(/(\d+(?:\.\d+)?)[-_.\s]*pro/);
  if (proMatch) return `${proMatch[1]}Pro${effortSuffix}`;

  const gptMatch = lower.match(/gpt[-_\s]?(\d+(?:\.\d+)?|oss)(o)?/);
  if (gptMatch) return `GPT${gptMatch[1].toUpperCase()}${gptMatch[2] ? 'o' : ''}${effortSuffix}`;

  const stripped = raw
    .replace(/^(?:gemini|claude|google|anthropic|deepseek|openai|grok|xai|moonshot|qwen|zhipu|glm)[-_.\s]+/i, '')
    .replace(/[-_\s]*(?:max|xhigh|extra[-_\s]?high|high|medium|low|minimal)$/i, '')
    .trim();
  const base = stripped || raw;
  const providerPrefix = provider && base.toLowerCase() === provider ? '' : '';
  return `${providerPrefix}${base.slice(0, 10)}${effortSuffix}`;
}

export function deriveModelBaseFamily(modelId: string): { baseId: string; effort?: string } {
  const m = modelId.match(/^(.*?)[-_](low|medium|high|xhigh|extra[-_]?high|max)$/i);
  if (m && m[1]) {
    const rawEff = m[2].toLowerCase().replace(/^extra[-_]?high$/, 'xhigh');
    return { baseId: m[1], effort: rawEff };
  }
  return { baseId: modelId };
}

export function formatCompactNumber(n?: number): string {
  if (typeof n !== 'number' || Number.isNaN(n)) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

/** Compress and encode an image File to base64 ImageAttachment (supports Official AGY 2048px high-res images) */
export async function compressImageFile(file: File, maxDim = 2048, quality = 0.86): Promise<ImageAttachment> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('无法读取图片文件'));
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      const img = new Image();
      img.onerror = () => {
        const comma = dataUrl.indexOf(',');
        resolve({
          data: comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl,
          mimeType: file.type || 'image/jpeg',
          name: file.name,
        });
      };
      img.onload = () => {
        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          const scale = maxDim / Math.max(width, height);
          width = Math.round(width * scale);
          height = Math.round(height * scale);
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          const comma = dataUrl.indexOf(',');
          resolve({
            data: comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl,
            mimeType: file.type || 'image/jpeg',
            name: file.name,
          });
          return;
        }
        ctx.drawImage(img, 0, 0, width, height);
        const outMime = file.type === 'image/png' ? 'image/png' : 'image/jpeg';
        const outUrl = canvas.toDataURL(outMime, quality);
        const comma = outUrl.indexOf(',');
        resolve({
          data: comma >= 0 ? outUrl.slice(comma + 1) : outUrl,
          mimeType: outMime,
          name: file.name,
        });
      };
      img.src = dataUrl;
    };
    reader.readAsDataURL(file);
  });
}

/** Convert VAPID base64url public key into Uint8Array for PushManager.subscribe */
export function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const buffer = new ArrayBuffer(raw.length);
  const out = new Uint8Array(buffer);
  for (let i = 0; i < raw.length; i++) {
    out[i] = raw.charCodeAt(i);
  }
  return out;
}

export function formatThoughtLevelLabel(level?: string): string {
  const lower = (level || '').trim().toLowerCase();
  if (lower === 'low') return 'Low';
  if (lower === 'medium' || lower === 'med') return 'Medium';
  if (lower === 'high') return 'High';
  if (lower === 'xhigh' || lower === 'extra' || lower === 'extra_high') return 'Extra';
  if (lower === 'max') return 'Max';
  return level ? level : 'High';
}

export interface BucketableSession {
  id: string;
  rawId?: string;
  hostId: string;
  title: string;
  workspace?: string;
  status?: string;
  pinned?: boolean;
  unread?: boolean;
  starred?: boolean;
  archived?: boolean;
  groupId?: string;
  tags?: string[];
  parentConversationId?: string;
  battleId?: string;
  battleArms?: string[];
  winningConversationId?: string;
  sizeBytes?: number;
  updatedAt: string;
}

export interface SessionBucketFilter {
  filter?: ExtendedSessionFilterMode;
  hostId?: string;
  groupId?: string;
  query?: string;
  includeChildren?: boolean;
  triggerSessionIds?: ReadonlySet<string>;
  extraMatchedIds?: ReadonlySet<string>;
}

export function isTopLevelSessionVisible(
  s: Pick<
    BucketableSession,
    'id' | 'rawId' | 'parentConversationId' | 'battleId' | 'battleArms' | 'winningConversationId'
  >,
  includeChildren = false,
): boolean {
  if (!includeChildren && s.parentConversationId) return false;
  if (s.battleId) {
    if (s.winningConversationId) {
      return s.winningConversationId === s.id || s.winningConversationId === s.rawId;
    }
    if (Array.isArray(s.battleArms) && s.battleArms.length > 1) {
      return s.battleArms[0] === s.id || s.battleArms[0] === s.rawId;
    }
  }
  return true;
}

export function bucketOfficialSessions<T extends BucketableSession>(
  sessions: T[],
  opts: SessionBucketFilter = {},
): { pinned: T[]; unread: T[]; idle: T[] } {
  const filter = opts.filter ?? 'all';
  const hostId = opts.hostId ?? 'all';
  const groupId = opts.groupId ?? '';
  const q = (opts.query ?? '').trim().toLowerCase();
  const includeChildren = Boolean(opts.includeChildren);

  const filtered = sessions
    .filter((s) => {
      if (!isTopLevelSessionVisible(s, includeChildren)) return false;
      if (filter === 'archived') return Boolean(s.archived);
      if (s.archived) return false;
      if (filter === 'active' && s.status !== 'running' && s.status !== 'approval') return false;
      if (filter === 'pinned' && !s.pinned) return false;
      if (filter === 'unread' && !s.unread) return false;
      if (filter === 'starred' && !s.starred) return false;
      if (filter === 'scheduled') {
        const hasTrig = opts.triggerSessionIds?.has(s.id) || (s.rawId ? opts.triggerSessionIds?.has(s.rawId) : false);
        const hasTag = (s.tags || []).some((t) => /sched|auto|cron/i.test(t));
        if (!hasTrig && !hasTag && !/\[cron\]|定时|auto/i.test(s.title)) return false;
      }
      if (filter === 'plugins') {
        const hasTag = (s.tags || []).some((t) => /plugin|mcp/i.test(t));
        if (!hasTag && !/plugin|mcp/i.test(s.title)) return false;
      }
      if (hostId !== 'all' && s.hostId !== hostId) return false;
      if (groupId && s.groupId !== groupId) return false;
      if (q) {
        if (opts.extraMatchedIds?.has(s.id) || (s.rawId && opts.extraMatchedIds?.has(s.rawId))) {
          return true;
        }
        const hay = `${s.title} ${s.workspace || ''} ${s.groupId || ''} ${(s.tags || []).join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    })
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));

  const pinned: T[] = [];
  const unread: T[] = [];
  const idle: T[] = [];
  for (const s of filtered) {
    if (s.pinned) pinned.push(s);
    else if (s.unread) unread.push(s);
    else idle.push(s);
  }
  return { pinned, unread, idle };
}

export function reorderCustomSessionIds(
  currentOrder: string[],
  visibleIds: string[],
  draggedId: string,
  targetId: string,
): string[] {
  if (!draggedId || !targetId || draggedId === targetId) return currentOrder;
  const merged = currentOrder.filter((id) => visibleIds.includes(id));
  for (const id of visibleIds) {
    if (!merged.includes(id)) merged.push(id);
  }
  const fromIdx = merged.indexOf(draggedId);
  const toIdx = merged.indexOf(targetId);
  if (fromIdx < 0 || toIdx < 0) return merged;
  const copy = merged.slice();
  const [moved] = copy.splice(fromIdx, 1);
  copy.splice(toIdx, 0, moved);
  return copy;
}

export interface MentionMatch {
  query: string;
  start: number;
  end: number;
}

export function extractMentionQuery(text: string, cursorPos: number): MentionMatch | null {
  const safeCursor = Math.max(0, Math.min(cursorPos, text.length));
  const before = text.slice(0, safeCursor);
  const atIdx = before.lastIndexOf('@');
  if (atIdx < 0) return null;
  // Ignore email-like tokens where '@' is immediately preceded by word/dot characters
  if (atIdx > 0 && /[\w.-]/.test(before[atIdx - 1])) return null;
  const query = before.slice(atIdx + 1);
  if (/\s/.test(query)) return null;
  return { query, start: atIdx, end: safeCursor };
}

export function parseMentionQueryWithLineRange(rawQuery: string): {
  cleanQuery: string;
  lineSuffix: string;
  startLine?: number;
  endLine?: number;
} {
  const m = rawQuery.match(/^(.*?)(#L(\d+)(?:-L?(\d+))?)$/i);
  if (!m) {
    return { cleanQuery: rawQuery, lineSuffix: '' };
  }
  const startLine = Number.parseInt(m[3], 10);
  const endLine = m[4] ? Number.parseInt(m[4], 10) : undefined;
  return {
    cleanQuery: m[1],
    lineSuffix: m[2],
    ...(Number.isFinite(startLine) ? { startLine } : {}),
    ...(endLine && Number.isFinite(endLine) ? { endLine } : {}),
  };
}

export function applyMentionSelection(
  text: string,
  match: MentionMatch,
  item:
    | MentionItem
    | {
        kind: ExtendedMentionKind;
        extendedKind?: ExtendedMentionKind;
        label: string;
        value: string;
        startLine?: number;
        endLine?: number;
      },
): { text: string; cursor: number } {
  const effectiveKind: ExtendedMentionKind = item.extendedKind || item.kind;
  const parsedRange = parseMentionQueryWithLineRange(match.query);
  const lineSuffix =
    parsedRange.lineSuffix ||
    (item.startLine
      ? `#L${item.startLine}${item.endLine && item.endLine !== item.startLine ? `-${item.endLine}` : ''}`
      : '');

  let token: string;
  if (effectiveKind === 'conversation') {
    if (/^[A-Za-z0-9_.:-]+$/.test(item.value) && !/\s/.test(item.value)) {
      token = `@conversation:${item.value} `;
    } else {
      token = `@[conversation:"${item.value.replace(/"/g, '\\"')}"] `;
    }
  } else if (effectiveKind === 'agent') {
    token = item.value.startsWith('agent:') ? `@${item.value} ` : `@agent:${item.value} `;
  } else if (effectiveKind === 'rule') {
    token = item.value.startsWith('rule:') ? `@${item.value} ` : `@rule:${item.value} `;
  } else if (effectiveKind === 'mcp') {
    token = item.value.startsWith('mcp:') ? `@${item.value} ` : `@mcp:${item.value} `;
  } else if (effectiveKind === 'diff') {
    token = item.value === 'working-tree' ? '@diff ' : `@diff:${item.value} `;
  } else if (effectiveKind === 'terminal') {
    token = item.value.startsWith('terminal:') ? `@${item.value} ` : `@terminal:${item.value} `;
  } else if (effectiveKind === 'url') {
    token = item.value.startsWith('url:') ? `@${item.value} ` : `@url:${item.value} `;
  } else if (effectiveKind === 'file') {
    const valHasHash = /#L\d+/i.test(item.value);
    token = `@${item.value}${valHasHash ? '' : lineSuffix} `;
  } else {
    token = `@${item.value} `;
  }

  const next = `${text.slice(0, match.start)}${token}${text.slice(match.end)}`;
  return { text: next, cursor: match.start + token.length };
}

export interface StackedSlashMatch {
  query: string;
  start: number;
  end: number;
  stackedCommands: string[];
}

/** Detect active trailing slash command even after stacked leading commands like `/plan /grill` */
export function extractTrailingSlashQuery(text: string, cursorPos = text.length): StackedSlashMatch | null {
  const safeCursor = Math.max(0, Math.min(cursorPos, text.length));
  const before = text.slice(0, safeCursor);
  const leadingWsLen = before.length - before.trimStart().length;
  const trimmed = before.slice(leadingWsLen);
  if (!trimmed.startsWith('/')) return null;

  const tokens = trimmed.split(/\s+/);
  // Every preceding token must be a slash command `/foo` for stacked slash completion to remain active
  for (let i = 0; i < tokens.length - 1; i += 1) {
    if (!/^\/[a-zA-Z0-9_:-]+$/.test(tokens[i])) {
      return null;
    }
  }
  const lastTok = tokens[tokens.length - 1];
  if (before.endsWith(' ') || before.endsWith('\t') || before.endsWith('\n')) {
    return null;
  }
  if (!lastTok.startsWith('/')) return null;

  const start = before.lastIndexOf(lastTok);
  return {
    query: lastTok.toLowerCase(),
    start,
    end: safeCursor,
    stackedCommands: tokens.slice(0, -1),
  };
}

export function parseInlineBashCommand(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('!')) return null;
  const cmd = trimmed.slice(1).trim();
  return cmd ? cmd : null;
}

const CJK_CHAR_RE = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef\u3040-\u30ff\uac00-\ud7af]/;
const ASCII_WORD_RE = /[A-Za-z0-9]/;

/** Insert voice transcript at active cursor selection without CJK space corruption */
export function spliceDictationAtSelection(
  currentText: string,
  selStart: number,
  selEnd: number,
  transcript: string,
): { text: string; cursor: number } {
  const chunk = transcript.trim();
  if (!chunk) return { text: currentText, cursor: Math.max(0, Math.min(selEnd, currentText.length)) };
  const s = Math.max(0, Math.min(selStart, currentText.length));
  const e = Math.max(s, Math.min(selEnd, currentText.length));
  const left = currentText.slice(0, s);
  const right = currentText.slice(e);

  const prevChar = left.length > 0 ? left[left.length - 1] : '';
  const firstChar = chunk[0] || '';
  const lastChar = chunk[chunk.length - 1] || '';
  const nextChar = right[0] || '';

  const needLeftSpace =
    prevChar !== '' &&
    !/\s/.test(prevChar) &&
    !CJK_CHAR_RE.test(prevChar) &&
    !CJK_CHAR_RE.test(firstChar) &&
    ASCII_WORD_RE.test(prevChar) &&
    ASCII_WORD_RE.test(firstChar);

  const needRightSpace =
    nextChar !== '' &&
    !/\s/.test(nextChar) &&
    !CJK_CHAR_RE.test(lastChar) &&
    !CJK_CHAR_RE.test(nextChar) &&
    ASCII_WORD_RE.test(lastChar) &&
    ASCII_WORD_RE.test(nextChar);

  const inserted = `${needLeftSpace ? ' ' : ''}${chunk}${needRightSpace ? ' ' : ''}`;
  const nextText = `${left}${inserted}${right}`;
  const nextCursor = left.length + (needLeftSpace ? 1 : 0) + chunk.length;
  return { text: nextText, cursor: nextCursor };
}

export function shouldFoldPastedText(pasted: string): boolean {
  if (!pasted) return false;
  const lineCount = pasted.split(/\r?\n/).length;
  return lineCount > 15 || pasted.length > 1500;
}

export function formatPastedChipPlaceholder(chip: Pick<PastedTextChip, 'index' | 'lineCount'>): string {
  return `[Pasted text #${chip.index} +${chip.lineCount} lines]`;
}

export function expandPastedTextChips(text: string, chips: PastedTextChip[]): string {
  if (!chips.length) return text;
  let out = text;
  const unused: string[] = [];
  for (const chip of chips) {
    const token = formatPastedChipPlaceholder(chip);
    if (out.includes(token)) {
      out = out.split(token).join(chip.text);
    } else {
      unused.push(chip.text);
    }
  }
  if (unused.length > 0) {
    out = out ? `${out}\n\n${unused.join('\n\n')}` : unused.join('\n\n');
  }
  return out;
}

export interface WordDiffSegment {
  type: 'equal' | 'add' | 'del';
  text: string;
}

/** Compute intra-line word-level diff segments between two modified lines */
export function computeWordDiffSegments(
  oldLine: string,
  newLine: string,
): { oldSegs: WordDiffSegment[]; newSegs: WordDiffSegment[] } {
  const tokenize = (s: string): string[] => s.match(/\s+|\w+|[^\s\w]/g) || [];
  const a = tokenize(oldLine);
  const b = tokenize(newLine);
  if (a.length * b.length > 16000) {
    return {
      oldSegs: [{ type: 'del', text: oldLine }],
      newSegs: [{ type: 'add', text: newLine }],
    };
  }
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? 1 + dp[i + 1][j + 1] : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const oldSegs: WordDiffSegment[] = [];
  const newSegs: WordDiffSegment[] = [];
  const pushSeg = (arr: WordDiffSegment[], type: WordDiffSegment['type'], text: string) => {
    if (!text) return;
    const prev = arr[arr.length - 1];
    if (prev && prev.type === type) prev.text += text;
    else arr.push({ type, text });
  };
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      pushSeg(oldSegs, 'equal', a[i]);
      pushSeg(newSegs, 'equal', b[j]);
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      pushSeg(oldSegs, 'del', a[i]);
      i += 1;
    } else {
      pushSeg(newSegs, 'add', b[j]);
      j += 1;
    }
  }
  while (i < m) {
    pushSeg(oldSegs, 'del', a[i]);
    i += 1;
  }
  while (j < n) {
    pushSeg(newSegs, 'add', b[j]);
    j += 1;
  }
  return { oldSegs, newSegs };
}

/** Synthesize unified diff from edit_file / write_file rawInput when approval.diff is absent */
export function synthesizeApprovalDiff(rawInput: unknown): string | undefined {
  if (!rawInput || typeof rawInput !== 'object') return undefined;
  const obj = rawInput as Record<string, unknown>;
  const filePath = String(obj.Path || obj.path || obj.TargetFile || obj.file_path || 'file');

  const formatHunk = (target: string, replacement: string, idx = 1): string => {
    const oldLines = target ? target.split('\n') : [];
    const newLines = replacement ? replacement.split('\n') : [];
    return [
      `@@ -${idx},${oldLines.length} +${idx},${newLines.length} @@`,
      ...oldLines.map((l) => `-${l}`),
      ...newLines.map((l) => `+${l}`),
    ].join('\n');
  };

  if (Array.isArray(obj.Edits) || Array.isArray(obj.edits) || Array.isArray(obj.ReplacementChunks)) {
    const list = (obj.Edits || obj.edits || obj.ReplacementChunks) as Array<Record<string, unknown>>;
    const hunks = list
      .map((item, idx) => {
        const t = String(item.Target ?? item.target ?? item.TargetContent ?? item.old_string ?? '');
        const r = String(item.Replacement ?? item.replacement ?? item.ReplacementContent ?? item.new_string ?? '');
        if (!t && !r) return '';
        return formatHunk(t, r, idx + 1);
      })
      .filter(Boolean);
    if (hunks.length > 0) {
      return [`--- a/${filePath}`, `+++ b/${filePath}`, ...hunks].join('\n');
    }
  }

  const singleTarget = obj.Target ?? obj.target ?? obj.old_string ?? obj.oldText;
  const singleRepl = obj.Replacement ?? obj.replacement ?? obj.new_string ?? obj.newText;
  if (typeof singleTarget === 'string' || typeof singleRepl === 'string') {
    return [`--- a/${filePath}`, `+++ b/${filePath}`, formatHunk(String(singleTarget ?? ''), String(singleRepl ?? ''))].join('\n');
  }

  const writeContent = obj.Content ?? obj.content ?? obj.CodeContent;
  if (typeof writeContent === 'string' && writeContent.length > 0) {
    const lines = writeContent.split('\n').slice(0, 80);
    return [`--- /dev/null`, `+++ b/${filePath}`, `@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`)].join('\n');
  }

  return undefined;
}

export function stripMarkdownToPlainText(md: string): string {
  if (!md) return '';
  return md
    .replace(/```[\w-]*\n([\s\S]*?)```/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^>\s*\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/gim, '')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(\*|_)(.*?)\1/g, '$2')
    .replace(/`([^`]+)`/g, '$1')
    .trim();
}

export function extractLastCodeBlock(md: string): string | null {
  if (!md) return null;
  const re = /`{3,}[^\n]*\n([\s\S]*?)`{3,}/g;
  let last: string | null = null;
  let m: RegExpExecArray | null;
  while ((m = re.exec(md)) !== null) {
    last = m[1].replace(/\n$/, '');
  }
  return last;
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fallback below
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024; // 20 MB official multimodal upload limit

export async function readFileAsAttachment(
  file: Pick<File, 'name' | 'type' | 'size' | 'text' | 'arrayBuffer'>,
): Promise<FileAttachment> {
  if (file.size > MAX_ATTACHMENT_BYTES) {
    throw new Error(`文件 ${file.name} 超过 20 MB 限制`);
  }
  const mime = file.type || 'application/octet-stream';
  const isPdf = mime === 'application/pdf' || /\.pdf$/i.test(file.name);
  const isAudio = mime.startsWith('audio/') || /\.(?:mp3|wav|m4a|ogg|flac|aac|webm)$/i.test(file.name);
  const isVideo = mime.startsWith('video/') || /\.(?:mp4|mov|m4v|avi|mkv)$/i.test(file.name);
  const isTextLike =
    !isPdf &&
    !isAudio &&
    !isVideo &&
    (mime.startsWith('text/') ||
      /\.(md|txt|json|csv|ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|swift|kt|c|cpp|h|hpp|css|scss|html|xml|yaml|yml|toml|sh|zsh|sql|log|graphql|proto)$/i.test(
        file.name,
      ));
  if (isTextLike && file.size <= 1024 * 1024) {
    const textContent = await file.text();
    return {
      name: file.name,
      mimeType: mime,
      textContent,
      size: file.size,
    };
  }
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  const chunks: string[] = [];
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length));
    chunks.push(String.fromCharCode(...slice));
  }
  const inferredMime = isPdf
    ? 'application/pdf'
    : mime !== 'application/octet-stream'
      ? mime
      : isAudio
        ? 'audio/mpeg'
        : isVideo
          ? 'video/mp4'
          : mime;
  return {
    name: file.name,
    mimeType: inferredMime,
    data: btoa(chunks.join('')),
    size: file.size,
  };
}

export function triggerTextDownload(filename: string, content: string, mimeType = 'text/plain;charset=utf-8'): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
