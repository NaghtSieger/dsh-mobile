import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { useAppStore } from '../store';
import type { A2UICardData, A2UIFrameToParentMessage, A2UIParentToFrameMessage, ThemeMode } from '../types';
import { resolveEffectiveLightDark } from './GenUiFrame';
import { IconCheck, IconLayers } from './Icons';

export interface A2UICardProps {
  card: A2UICardData;
  serverUrl: string;
  token: string;
  theme: ThemeMode;
  onAction: (promptText: string) => void;
  docked?: boolean;
  hostId?: string;
  sessionId?: string;
  onOpenInAux?: (card: A2UICardData) => void;
}

export const A2UICard: React.FC<A2UICardProps> = ({
  card,
  serverUrl,
  token,
  theme,
  onAction,
  docked = false,
  hostId,
  sessionId,
  onOpenInAux,
}) => {
  const store = useAppStore();
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [height, setHeight] = useState(docked ? 560 : 220);
  const [ready, setReady] = useState(false);
  const [localAnswered, setLocalAnswered] = useState(false);
  const [ticketState, setTicketState] = useState<{ ready: boolean; ticket: string | null }>(() => ({
    ready: !token,
    ticket: null,
  }));

  const frameTheme: 'dark' | 'light' = resolveEffectiveLightDark(theme);
  const isDockCard = card.placement === 'aux_pane' || card.toolName === 'a2ui_dock';
  const effectiveRenderer: 'core' | 'app' = isDockCard || card.renderer === 'app' ? 'app' : 'core';
  const isAskCard = card.toolName === 'a2ui_ask';
  const isAnswered = Boolean(card.answered || localAnswered);

  const effectiveHostId = hostId || store.activeSession?.hostId || store.hosts[0]?.id || 'local';
  const effectiveSessionId = sessionId || store.activeSession?.id;

  // VER-03 Security: Mint a short-lived scoped ticket; NEVER put master bearer token in iframe src!
  useEffect(() => {
    if (!token) {
      setTicketState({ ready: true, ticket: null });
      return;
    }
    let cancelled = false;
    setTicketState((prev) => (prev.ticket ? prev : { ready: false, ticket: null }));
    void api.ensureShortLivedTicket('media').then((t) => {
      if (!cancelled) {
        setTicketState({ ready: true, ticket: t });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [token, serverUrl]);

  // Keep initialThemeRef fixed in URL so dynamic theme changes postMessage without wiping iframe DOM
  const initialThemeRef = useRef<'dark' | 'light'>(frameTheme);
  const iframeSrc = useMemo(() => {
    if (!ticketState.ready) return '';
    if (token && !ticketState.ticket) return '';
    const base = serverUrl ? serverUrl.replace(/\/+$/, '') : '';
    const file = effectiveRenderer === 'app' ? 'app.html' : 'core.html';
    const qs = new URLSearchParams();
    if (ticketState.ticket) {
      qs.set('ticket', ticketState.ticket);
    }
    qs.set('theme', initialThemeRef.current);
    return `${base}/api/a2ui-host/${file}?${qs.toString()}`;
  }, [serverUrl, token, effectiveRenderer, ticketState.ready, ticketState.ticket]);

  const postToFrame = useCallback((msg: A2UIParentToFrameMessage | Record<string, unknown>) => {
    try {
      iframeRef.current?.contentWindow?.postMessage(msg, '*');
    } catch {
      // ignore cross-frame race
    }
  }, []);

  const effectivePayload = useMemo(() => {
    if (isAskCard && isAnswered && card.payload && typeof card.payload === 'object') {
      return { ...card.payload, answered: true };
    }
    return card.payload;
  }, [card.payload, isAskCard, isAnswered]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (!iframeRef.current || event.source !== iframeRef.current.contentWindow) return;
      const raw = event.data as
        | (A2UIFrameToParentMessage & { id?: string | number; name?: string; arguments?: Record<string, unknown> })
        | { jsonrpc?: string; id?: string | number; method?: string; params?: Record<string, unknown> }
        | null;
      if (!raw || typeof raw !== 'object') return;

      // WB-AUX-02: Reactive Chart / Slider SSR tools/call routed to dsh-genui-a2ui MCP server
      if (
        ('jsonrpc' in raw && raw.jsonrpc === '2.0' && raw.method === 'tools/call') ||
        ('type' in raw && (raw as { type?: string }).type === 'a2ui-tool-call')
      ) {
        const rpcId = 'id' in raw ? raw.id : undefined;
        const params =
          'params' in raw && raw.params && typeof raw.params === 'object'
            ? raw.params
            : (raw as Record<string, unknown>);
        const toolName = typeof params.name === 'string' ? params.name : '';
        const toolArgs =
          params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
            ? (params.arguments as Record<string, unknown>)
            : {};

        if (toolName) {
          void api
            .callMcpAppTool({
              hostId: effectiveHostId,
              serverName: 'dsh-genui-a2ui',
              toolName,
              arguments: toolArgs,
              sessionId: effectiveSessionId,
            })
            .then((res) => {
              if (rpcId !== undefined) {
                postToFrame({ jsonrpc: '2.0', id: rpcId, result: res });
                postToFrame({ type: 'a2ui-tool-result', id: rpcId, result: res });
              }
            })
            .catch((err) => {
              if (rpcId !== undefined) {
                const message = err instanceof Error ? err.message : 'A2UI tool call failed';
                postToFrame({ jsonrpc: '2.0', id: rpcId, error: { code: -32000, message } });
              }
            });
          return;
        }
      }

      if (!('type' in raw)) return;
      const data = raw as A2UIFrameToParentMessage;

      if (data.type === 'a2ui-ready') {
        setReady(true);
        postToFrame({
          type: 'a2ui-render',
          payload: effectivePayload,
          theme: frameTheme,
        });
      } else if (data.type === 'a2ui-resize' && typeof data.height === 'number') {
        if (!docked) {
          const clamped = Math.max(96, Math.min(800, Math.ceil(data.height) + 8));
          setHeight(clamped);
        }
      } else if (data.type === 'a2ui-action') {
        // Check if legacy bridge wrapped a reactive tools/call inside a2ui-action
        const maybeParams =
          data.payload && typeof data.payload === 'object'
            ? (data.payload as { name?: string; arguments?: Record<string, unknown> })
            : null;
        if (data.action && maybeParams?.name && data.text?.startsWith('[a2ui-action] {')) {
          void api
            .callMcpAppTool({
              hostId: effectiveHostId,
              serverName: 'dsh-genui-a2ui',
              toolName: maybeParams.name,
              arguments: maybeParams.arguments || {},
              sessionId: effectiveSessionId,
            })
            .then((res) => {
              if (res.structuredContent && typeof res.structuredContent === 'object') {
                postToFrame({
                  type: 'a2ui-render',
                  payload: res.structuredContent as Record<string, unknown>,
                  theme: frameTheme,
                });
              }
            })
            .catch(() => {
              onAction(data.text);
            });
          return;
        }

        if (isAskCard) {
          setLocalAnswered(true);
        }
        const actionText =
          data.text?.trim() ||
          `[a2ui-action] ${data.action || 'submit'}${data.payload ? ` ${JSON.stringify(data.payload)}` : ''}`;
        if (effectiveSessionId && (isAskCard || card.callId)) {
          void store.submitA2uiAnswer(effectiveSessionId, {
            callId: card.callId,
            surfaceId: card.surfaceId || card.id,
            action: data.action || 'submit',
            context:
              data.payload && typeof data.payload === 'object'
                ? (data.payload as Record<string, unknown>)
                : undefined,
            promptText: actionText.startsWith('[a2ui-action]') ? actionText : `[a2ui-action] ${actionText}`,
          });
        } else {
          onAction(actionText.startsWith('[a2ui-action]') ? actionText : `[a2ui-action] ${actionText}`);
        }
      }
    };

    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [
    effectivePayload,
    frameTheme,
    onAction,
    docked,
    isAskCard,
    effectiveHostId,
    effectiveSessionId,
    postToFrame,
  ]);

  // Sync theme changes dynamically
  useEffect(() => {
    if (ready) {
      postToFrame({ type: 'a2ui-theme', theme: frameTheme });
    }
  }, [ready, frameTheme, postToFrame]);

  // Re-send payload on live update=true / streaming updates
  useEffect(() => {
    if (ready) {
      postToFrame({ type: 'a2ui-render', payload: effectivePayload, theme: frameTheme });
    }
  }, [ready, effectivePayload, frameTheme, postToFrame]);

  if (card.deleteSurface && (!card.payload || Object.keys(card.payload).length === 0)) {
    return (
      <div className="g-card r-xs px-2.5 py-1.5 my-1 text-[11px] font-mono g-ink-3 flex items-center gap-2">
        <span className="prts-inv">A2UI</span>
        <span>已关闭面板 Surface: {card.deleteSurface}</span>
      </div>
    );
  }

  if (card.isError) {
    return (
      <div className="g-card r-sm p-2.5 border" style={{ borderColor: 'var(--g-red)' }}>
        <div className="flex items-center gap-2 text-[11px] font-mono mb-1">
          <span className="prts-warn-tag">A2UI ERR</span>
          <span className="g-ink-2 truncate">{card.title || card.toolName}</span>
        </div>
        <div className="text-[12px] g-ink-3 font-mono whitespace-pre-wrap">
          {card.errorText || 'A2UI 卡片渲染失败'}
        </div>
      </div>
    );
  }

  const handleDockOpen = () => {
    if (onOpenInAux) {
      onOpenInAux(card);
      return;
    }
    store.openAuxPane('preview');
  };

  return (
    <div
      className={`g-card prts-corner-tri r-sm overflow-hidden ${
        docked ? 'flex flex-col flex-1 min-h-0 h-full' : 'my-2'
      }`}
    >
      <div className="px-2.5 py-1.5 border-b g-rule g-card-2 flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="prts-inv">A2UI</span>
          <span className="text-[11.5px] font-mono g-ink-2 truncate">
            {card.title || card.surfaceId || card.toolName}
          </span>
          {card.update && (
            <span className="text-[9.5px] font-mono px-1 py-0.5 rounded bg-[var(--g-cyan-soft)] g-cyan shrink-0">
              UPDATED
            </span>
          )}
          {isAskCard && isAnswered && (
            <span className="text-[9.5px] font-mono px-1.5 py-0.5 rounded bg-[var(--g-green-soft)] text-[var(--g-green)] flex items-center gap-0.5 shrink-0">
              <IconCheck className="w-2.5 h-2.5" />
              <span>已回答</span>
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {!docked && isDockCard && (
            <button
              type="button"
              onClick={handleDockOpen}
              className="g-card h-6 px-2 r-xs text-[10px] font-mono g-cyan flex items-center gap-1"
            >
              <IconLayers className="w-3 h-3" />
              <span>侧栏工作区</span>
            </button>
          )}
          <span className="text-[10px] font-mono g-ink-3 uppercase">{effectiveRenderer}</span>
        </div>
      </div>

      {!iframeSrc ? (
        <div className="p-4 text-center text-xs font-mono g-ink-3">
          {ticketState.ready && token ? '无法获取安全渲染票据 (Auth Ticket)' : '正在初始化安全沙箱...'}
        </div>
      ) : (
        /* VER-03 Security: STRICTLY allow-scripts allow-forms ONLY (NEVER allow-same-origin!) */
        <iframe
          ref={iframeRef}
          src={iframeSrc}
          title={card.title || card.toolName}
          sandbox="allow-scripts allow-forms"
          className={`w-full block border-0 bg-transparent ${
            docked ? 'flex-1 min-h-[380px] h-full' : 'transition-[height] duration-150'
          }`}
          style={docked ? undefined : { height: `${height}px` }}
          onLoad={() => {
            window.setTimeout(() => {
              postToFrame({ type: 'a2ui-render', payload: effectivePayload, theme: frameTheme });
            }, 120);
          }}
        />
      )}
    </div>
  );
};

export default A2UICard;
