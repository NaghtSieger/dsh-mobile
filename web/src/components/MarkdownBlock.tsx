import React, { useCallback, useMemo, useRef } from 'react';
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

      // 2. Route file://, conversation://, sidecar://, customization:// through unified openAppLink
      if (/^(?:file|conversation|sidecar|customization):\/\//i.test(rawHref)) {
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
