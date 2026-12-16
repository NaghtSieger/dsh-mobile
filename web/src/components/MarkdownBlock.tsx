import React, { useCallback, useEffect, useMemo, useRef } from 'react';
import { useAppStore } from '../store';
import { parseMarkdownWithCodeBlocks, type ParsedMarkdownSegment } from '../utils';
import {
  AgentEmbedFrame,
  CarouselBlock,
  HighlightedCodeBlock,
  MathBlock,
  MermaidBlock,
  PluginCardEmbed,
} from './RichMarkdownSegments';

interface MarkdownBlockProps {
  text: string;
  hostId: string;
  serverUrl: string;
  token: string;
  onCopied?: (msg: string) => void;
}

const MEME_STYLE_ID = 'endlink-meme-styles';
const MEME_STYLE_CSS = `
.dsh-meme,
.agy-md img[data-dsh-meme] {
  display: inline-block !important;
  width: auto !important;
  height: auto !important;
  max-width: min(100%, 168px) !important;
  max-height: 168px !important;
  object-fit: contain;
  border: none !important;
  border-radius: 10px !important;
  background: transparent !important;
  margin: 4px 2px !important;
  vertical-align: middle;
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.16);
}
.dsh-meme-fallback,
[data-dsh-meme-fallback] {
  display: inline-flex !important;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  padding: 3px 8px;
  margin: 2px;
  border: 1px solid var(--g-rule-2, rgba(128, 128, 128, 0.25));
  border-radius: 999px;
  background: var(--g-glass-card-2, rgba(128, 128, 128, 0.12));
  color: var(--g-ink-2, inherit);
  font-size: 11.5px;
  line-height: 1.4;
  vertical-align: middle;
  word-break: break-word;
}
@media (min-width: 768px) {
  .dsh-meme,
  .agy-md img[data-dsh-meme] {
    max-width: min(100%, 220px) !important;
    max-height: 220px !important;
  }
}
`;

function ensureMemeStyles(): void {
  if (typeof document === 'undefined') return;
  if (document.getElementById(MEME_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = MEME_STYLE_ID;
  style.textContent = MEME_STYLE_CSS;
  document.head.appendChild(style);
}

export const MarkdownBlock: React.FC<MarkdownBlockProps> = ({
  text,
  hostId,
  serverUrl,
  token,
  onCopied,
}) => {
  const { openAppLink } = useAppStore();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const segments = useMemo(
    () => parseMarkdownWithCodeBlocks(text, hostId, serverUrl, token),
    [text, hostId, serverUrl, token],
  );

  useEffect(() => {
    ensureMemeStyles();
  }, []);

  // Replace failed `[表情: ...]` images with a crisp text fallback pill.
  useEffect(() => {
    const root = containerRef.current;
    if (!root) return;
    const replaceWithFallback = (img: HTMLImageElement) => {
      if (!img.isConnected) return;
      const caption =
        img.getAttribute('data-dsh-meme') ||
        img.getAttribute('alt') ||
        img.getAttribute('title') ||
        '表情';
      const fallback = document.createElement('span');
      fallback.className = 'dsh-meme-fallback';
      fallback.setAttribute('data-dsh-meme-fallback', caption);
      fallback.setAttribute('title', caption);
      fallback.textContent = `🐾 ${caption}`;
      img.replaceWith(fallback);
    };
    const onError = (event: Event) => {
      const target = event.target;
      if (!(target instanceof HTMLImageElement)) return;
      if (!target.classList.contains('dsh-meme') && !target.hasAttribute('data-dsh-meme')) return;
      replaceWithFallback(target);
    };
    root.addEventListener('error', onError, true);
    // Catch images that already failed before the listener attached.
    root.querySelectorAll<HTMLImageElement>('img.dsh-meme, img[data-dsh-meme]').forEach((img) => {
      if (
        img.complete &&
        img.naturalWidth === 0 &&
        img.getAttribute('loading') !== 'lazy'
      ) {
        replaceWithFallback(img);
      }
    });
    return () => root.removeEventListener('error', onError, true);
  }, [segments]);

  const handleContainerClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      const target = e.target as HTMLElement | null;
      const anchor = target?.closest('a[href]') as HTMLAnchorElement | null;
      if (!anchor) return;
      const rawHref = (anchor.getAttribute('href') || '').trim();
      if (!rawHref) return;

      // 1. Message-scoped #fragment anchor jump (never overwrite window.location.hash #session=...)
      if (rawHref.startsWith('#')) {
        e.preventDefault();
        e.stopPropagation();
        const fragId = decodeURIComponent(rawHref.slice(1));
        if (!fragId || !containerRef.current) return;
        const escaped =
          typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
            ? CSS.escape(fragId)
            : fragId.replace(/["\\]/g, '\\$&');
        const dest =
          containerRef.current.querySelector(`#${escaped}`) ||
          containerRef.current.querySelector(`[name="${escaped}"]`);
        if (dest instanceof HTMLElement) {
          dest.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
        return;
      }

      // 2. Route file://, conversation://, sidecar://, customization://, dshmobile:// through unified openAppLink
      if (/^(?:file|conversation|sidecar|customization|dshmobile):\/\//i.test(rawHref)) {
        e.preventDefault();
        e.stopPropagation();
        const normalizedHref = /^file:\/\//i.test(rawHref)
          ? rawHref.replace(/%23(L\d+(?:-L?\d+)?)$/i, '#$1')
          : rawHref;
        openAppLink(normalizedHref, { label: anchor.textContent?.trim() || undefined });
      }
    },
    [openAppLink],
  );

  const renderSegment = (seg: ParsedMarkdownSegment, keyPrefix: string): React.ReactNode => {
    switch (seg.type) {
      case 'code':
        return (
          <HighlightedCodeBlock
            key={`${keyPrefix}-code-${seg.lang || ''}`}
            lang={seg.lang || 'code'}
            code={seg.content}
            onCopied={onCopied}
          />
        );
      case 'mermaid':
        return <MermaidBlock key={`${keyPrefix}-mmd`} code={seg.content} onCopied={onCopied} />;
      case 'math':
        return (
          <MathBlock
            key={`${keyPrefix}-math`}
            tex={seg.content}
            displayMode={seg.displayMode !== false}
            onCopied={onCopied}
          />
        );
      case 'carousel':
        return (
          <CarouselBlock
            key={`${keyPrefix}-carousel`}
            slides={seg.slides || [seg.content]}
            renderSlide={(slideMd, slideIdx) => {
              const innerSegs = parseMarkdownWithCodeBlocks(slideMd, hostId, serverUrl, token);
              return (
                <div className="space-y-1.5">
                  {innerSegs.map((inner, i) => renderSegment(inner, `${keyPrefix}-s${slideIdx}-${i}`))}
                </div>
              );
            }}
          />
        );
      case 'agent-embed':
        return (
          <AgentEmbedFrame
            key={`${keyPrefix}-embed-${seg.embedSrc || ''}`}
            src={seg.embedSrc || ''}
            hostId={hostId}
            title={seg.attrs?.title}
            fallbackHtml={seg.content || undefined}
          />
        );
      case 'plugin-card':
        return (
          <PluginCardEmbed
            key={`${keyPrefix}-plug-${seg.catalogId || ''}`}
            catalogId={seg.catalogId || ''}
            hostId={hostId}
          />
        );
      case 'html':
      default:
        return (
          <div
            key={`${keyPrefix}-html`}
            className="agy-md"
            dangerouslySetInnerHTML={{ __html: seg.content }}
          />
        );
    }
  };

  return (
    <div ref={containerRef} onClick={handleContainerClick} className="space-y-1.5">
      {segments.map((seg, idx) => renderSegment(seg, `seg-${idx}`))}
    </div>
  );
};
