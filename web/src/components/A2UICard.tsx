import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { openExternalUrl } from '../native';
import { useAppStore } from '../store';
import type {
  A2UICardData,
  A2UIFrameToParentMessage,
  A2UIParentToFrameMessage,
  McpResourceContext,
  ThemeMode,
} from '../types';
import { resolveEffectiveLightDark } from './GenUiFrame';
import { IconCheck, IconLayers, IconRestart } from './Icons';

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

type LooseRecord = Record<string, unknown>;

const PENDING_DOCK_SURFACE_STORAGE_KEY = 'endlink:pendingAuxA2uiSurface';

function asRecord(value: unknown): LooseRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as LooseRecord;
}

function pickString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (typeof item === 'string') return item;
        const rec = asRecord(item);
        if (!rec) return '';
        return typeof rec.text === 'string' ? rec.text : '';
      })
      .filter(Boolean)
      .join('\n')
      .trim();
  }
  const rec = asRecord(content);
  return rec && typeof rec.text === 'string' ? rec.text.trim() : '';
}

function parseA2uiActionHeader(
  text: string,
): { surfaceId?: string; action?: string; sourceComponentId?: string } | null {
  if (!text.trim().startsWith('[a2ui-action]')) return null;
  const attr = (key: string): string | undefined => {
    const match = text.match(new RegExp(`${key}="([^"]*)"`));
    return match ? match[1] : undefined;
  };
  return {
    surfaceId: attr('surface'),
    action: attr('action'),
    sourceComponentId: attr('component'),
  };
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
  const {
    activeSession,
    hosts,
    addMcpContext,
    removeMcpContext,
    openAppLink,
    openAuxPane,
    submitA2uiAnswer,
    showToast,
  } = store;
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const submittingRef = useRef(false);
  const attachedContextUrisRef = useRef<Set<string>>(new Set());
  const [height, setHeight] = useState(docked ? 560 : 220);
  const [ready, setReady] = useState(false);
  const [localAnswered, setLocalAnswered] = useState(false);
  const [localSkipped, setLocalSkipped] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [ticketState, setTicketState] = useState<{ ready: boolean; ticket: string | null }>(() => ({
    ready: !token,
    ticket: null,
  }));

  const frameTheme: 'dark' | 'light' = resolveEffectiveLightDark(theme);
  const isDockCard =
    card.placement === 'dock' || card.placement === 'aux_pane' || card.toolName === 'a2ui_dock';
  const effectiveRenderer: 'core' | 'app' = isDockCard || card.renderer === 'app' ? 'app' : 'core';
  const isAskCard = card.toolName === 'a2ui_ask' || card.isAsk === true;
  const effectiveAskStatus: string =
    localSkipped
      ? 'skipped'
      : localAnswered
        ? 'answered'
        : card.askStatus || (card.answered ? 'answered' : 'pending');
  const isAnswered = Boolean(
    localAnswered ||
      card.askStatus === 'submitted' ||
      card.askStatus === 'answered' ||
      (!card.askStatus && card.answered),
  );
  const isSkipped = effectiveAskStatus === 'skipped';
  const isTimedOut = effectiveAskStatus === 'timeout' || effectiveAskStatus === 'timed_out';
  const showAnsweredBadge =
    localAnswered ||
    effectiveAskStatus === 'submitted' ||
    effectiveAskStatus === 'answered';
  const isAskResolved =
    showAnsweredBadge ||
    isSkipped ||
    isTimedOut ||
    card.askStatus === 'submitted' ||
    card.askStatus === 'answered' ||
    card.askStatus === 'skipped';
  const isResolvedAsk = isAskResolved;

  const effectiveHostId = hostId || activeSession?.hostId || hosts[0]?.id || 'local';
  const effectiveSessionId = sessionId || activeSession?.id;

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

  // Remove any MCP context attachments this card contributed when it unmounts
  useEffect(() => {
    const attached = attachedContextUrisRef.current;
    return () => {
      for (const uri of attached) {
        removeMcpContext(uri);
      }
      attached.clear();
    };
  }, [removeMcpContext]);

  const effectivePayload = useMemo(() => {
    if (isAskCard && isAnswered && card.payload && typeof card.payload === 'object') {
      return { ...card.payload, answered: true };
    }
    return card.payload;
  }, [card.payload, isAskCard, isAnswered]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (!iframeRef.current || event.source !== iframeRef.current.contentWindow) return;
      const rawValue = event.data as unknown;
      const raw = asRecord(rawValue);
      if (!raw) return;
      const msgType = pickString(raw.type);

      // ------------------------------------------------------------------
      // A2UI reactive bridge: `a2ui-tool-call` -> `a2ui-tool-result`
      // The host bridge sends `{ type, requestId, serverName, toolName, arguments }`
      // and ALWAYS awaits `{ type: 'a2ui-tool-result', requestId, id: requestId, result, error }`.
      // ------------------------------------------------------------------
      if (msgType === 'a2ui-tool-call') {
        const params = asRecord(raw.params) ?? {};
        const requestId = raw.requestId ?? raw.id;
        const toolName = pickString(raw.toolName, params.name, raw.name);
        const toolArgs = asRecord(raw.arguments) ?? asRecord(params.arguments) ?? {};
        const serverName = pickString(raw.serverName) || 'dsh-genui-a2ui';
        const reply = (payload: { result: unknown; error: string | null }) => {
          postToFrame({
            type: 'a2ui-tool-result',
            requestId,
            id: requestId,
            result: payload.result,
            error: payload.error,
          });
        };
        if (!toolName) {
          reply({ result: null, error: 'Missing toolName in a2ui-tool-call' });
          return;
        }
        void api
          .callMcpAppTool({
            hostId: effectiveHostId,
            serverName,
            toolName,
            arguments: toolArgs,
            sessionId: effectiveSessionId,
          })
          .then((res) => reply({ result: res, error: null }))
          .catch((err) => {
            reply({
              result: null,
              error: err instanceof Error ? err.message : 'A2UI tool call failed',
            });
          });
        return;
      }

      // ------------------------------------------------------------------
      // Raw MCP JSON-RPC `tools/call` (if an app posts directly to parent)
      // ------------------------------------------------------------------
      if (raw.jsonrpc === '2.0' && raw.method === 'tools/call') {
        const rpcId = raw.id;
        const params = asRecord(raw.params) ?? {};
        const toolName = pickString(params.name);
        const toolArgs = asRecord(params.arguments) ?? {};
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
                postToFrame({
                  type: 'a2ui-tool-result',
                  requestId: rpcId,
                  id: rpcId,
                  result: res,
                  error: null,
                });
              }
            })
            .catch((err) => {
              if (rpcId !== undefined) {
                const message = err instanceof Error ? err.message : 'A2UI tool call failed';
                postToFrame({ jsonrpc: '2.0', id: rpcId, error: { code: -32000, message } });
                postToFrame({
                  type: 'a2ui-tool-result',
                  requestId: rpcId,
                  id: rpcId,
                  result: null,
                  error: message,
                });
              }
            });
          return;
        }
      }

      if (!msgType) return;
      const data = raw as unknown as A2UIFrameToParentMessage & LooseRecord;

      if (msgType === 'a2ui-ready') {
        setReady(true);
        postToFrame({
          type: 'a2ui-render',
          payload: effectivePayload,
          theme: frameTheme,
        });
        return;
      }

      if (msgType === 'a2ui-resize' && typeof data.height === 'number') {
        if (!docked) {
          const clamped = Math.max(96, Math.min(800, Math.ceil(data.height) + 8));
          setHeight(clamped);
        }
        return;
      }

      if (msgType === 'a2ui-open-link') {
        const payload = asRecord(raw.payload) ?? {};
        const url = pickString(raw.url, payload.url, payload.href, raw.href);
        if (!url) return;
        const label = pickString(raw.label, payload.label) || undefined;
        if (/^https?:\/\//i.test(url)) {
          void openExternalUrl(url);
        } else if (/^(?:file|conversation|customization|dshmobile|sidecar):\/\//i.test(url)) {
          const handled = openAppLink(url, { label });
          if (!handled && /^dshmobile:\/\//i.test(url)) {
            void openExternalUrl(url);
          }
        } else {
          const handled = openAppLink(url, { label });
          if (!handled) void openExternalUrl(url);
        }
        return;
      }

      if (msgType === 'a2ui-model-context') {
        const payload = asRecord(raw.payload) ?? {};
        const text =
          pickString(raw.text) ||
          pickString(payload.text) ||
          extractTextFromContent(payload.content) ||
          extractTextFromContent(raw.content);
        const resourceLink = asRecord(payload.resourceLink) ?? asRecord(raw.resourceLink) ?? {};
        const uri = pickString(
          resourceLink.uri,
          payload.uri,
          raw.uri,
          payload.resourceUri,
          raw.resourceUri,
        );
        if (!text && !uri) return;
        // Replace contexts previously attached by this card instance with the latest set
        for (const prevUri of attachedContextUrisRef.current) {
          removeMcpContext(prevUri);
        }
        attachedContextUrisRef.current.clear();
        const contextUri =
          uri ||
          `a2ui-context://${encodeURIComponent(card.surfaceId || card.id)}/${Date.now()}`;
        const ctx: McpResourceContext = {
          id: `${card.id}:${contextUri}`,
          serverName: 'dsh-genui-a2ui',
          uri: contextUri,
          ...(uri ? { resourceUri: uri } : {}),
          title:
            pickString(
              resourceLink.name,
              resourceLink.title,
              payload.title,
              raw.title,
              card.title,
            ) || 'A2UI 上下文',
          ...(text ? { text } : {}),
        };
        attachedContextUrisRef.current.add(contextUri);
        addMcpContext(ctx);
        return;
      }

      if (msgType === 'a2ui-toggle-aux-pane') {
        const payload = asRecord(raw.payload) ?? {};
        const uri = pickString(payload.uri, raw.uri);
        const tabType = pickString(payload.tabType, raw.tabType, payload.tab, raw.tab).toLowerCase();
        if (tabType === 'sidecar' && /^sidecar:\/\//i.test(uri)) {
          openAuxPane('preview', uri);
          return;
        }
        if (/^file:\/\//i.test(uri)) {
          openAuxPane('files', uri);
          return;
        }
        if (/^sidecar:\/\//i.test(uri)) {
          openAuxPane('preview', uri);
          return;
        }
        if (uri) {
          openAuxPane('preview', uri);
          return;
        }
        if (tabType === 'files' || tabType === 'file') {
          openAuxPane('files');
        } else if (tabType === 'git') {
          openAuxPane('git');
        } else if (tabType === 'terminal') {
          openAuxPane('terminal');
        } else if (tabType === 'artifacts' || tabType === 'artifact' || tabType === 'fileview') {
          openAuxPane('artifacts');
        } else {
          openAuxPane('preview');
        }
        return;
      }

      if (msgType === 'a2ui-action') {
        const payloadRec = asRecord(data.payload) ?? {};
        const nestedAction = asRecord(payloadRec.action);
        const actionSource = nestedAction ?? payloadRec;
        const rawActionText = typeof data.text === 'string' ? data.text : '';
        const actionHeader = parseA2uiActionHeader(rawActionText);
        const actionName =
          pickString(
            typeof data.action === 'string' ? data.action : '',
            actionSource.action,
            actionSource.name,
            payloadRec.actionName,
            data.name,
            actionHeader?.action,
          ) || 'submit';
        const surfaceId = pickString(
          actionSource.surfaceId,
          payloadRec.surfaceId,
          data.surfaceId,
          actionHeader?.surfaceId,
        );
        const sourceComponentId = pickString(
          actionSource.sourceComponentId,
          payloadRec.sourceComponentId,
          data.sourceComponentId,
          actionHeader?.sourceComponentId,
        );
        const userMessage = pickString(
          actionSource.userMessage,
          payloadRec.userMessage,
          data.userMessage,
        );
        const dataModels =
          asRecord(actionSource.dataModels) ??
          asRecord(payloadRec.dataModels) ??
          asRecord(data.dataModels);
        const context =
          asRecord(actionSource.context) ??
          asRecord(payloadRec.context) ??
          asRecord(data.context);
        const skipped = Boolean(
          actionSource.skipped ?? payloadRec.skipped ?? data.skipped ?? /^skip$/i.test(actionName),
        );
        const actionText =
          rawActionText.trim() ||
          `[a2ui-action] ${actionName}${data.payload ? ` ${JSON.stringify(data.payload)}` : ''}`;
        const promptText = actionText.startsWith('[a2ui-action]')
          ? actionText
          : `[a2ui-action] ${actionText}`;

        if (isAskCard) {
          if (!effectiveSessionId) {
            const message = '缺少当前会话，无法提交 A2UI 交互';
            setSubmitError(message);
            showToast(message, 'error');
            return;
          }
          if (submittingRef.current || isResolvedAsk) return;
          submittingRef.current = true;
          setSubmitting(true);
          setSubmitError(null);
          const callId = card.callId || pickString(actionSource.callId, payloadRec.callId);
          const resolvedSurfaceId = surfaceId || card.surfaceId || '';
          const body = {
            ...(callId ? { callId } : {}),
            // Only send surfaceId when actually present (never synthesize from card.id).
            ...(resolvedSurfaceId ? { surfaceId: resolvedSurfaceId } : {}),
            action: actionName,
            ...(context ? { context } : {}),
            ...(sourceComponentId ? { sourceComponentId } : {}),
            ...(dataModels ? { dataModels } : {}),
            ...(skipped ? { skipped: true } : {}),
            ...(userMessage ? { userMessage } : {}),
            ...(card.askToken ? { token: card.askToken } : {}),
            promptText,
          };
          void (async () => {
            try {
              const result: unknown = await submitA2uiAnswer(effectiveSessionId, body);
              if (result !== false) {
                if (skipped) setLocalSkipped(true);
                else setLocalAnswered(true);
                setSubmitError(null);
              } else {
                setSubmitError('提交失败，请稍后重试');
              }
            } catch (err) {
              const message = err instanceof Error ? err.message : '提交 A2UI 交互失败';
              setSubmitError(message);
              showToast(message, 'error');
            } finally {
              submittingRef.current = false;
              setSubmitting(false);
            }
          })();
          return;
        }

        if (effectiveSessionId && card.callId) {
          void submitA2uiAnswer(effectiveSessionId, {
            callId: card.callId,
            ...(surfaceId || card.surfaceId ? { surfaceId: surfaceId || card.surfaceId } : {}),
            action: actionName,
            ...(context ? { context } : {}),
            ...(sourceComponentId ? { sourceComponentId } : {}),
            ...(dataModels ? { dataModels } : {}),
            ...(skipped ? { skipped: true } : {}),
            ...(userMessage ? { userMessage } : {}),
            promptText,
          })
            .then((result: unknown) => {
              if (result === false) onAction(promptText);
            })
            .catch(() => {
              onAction(promptText);
            });
        } else {
          onAction(promptText);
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
    isResolvedAsk,
    effectiveHostId,
    effectiveSessionId,
    postToFrame,
    openAppLink,
    openAuxPane,
    removeMcpContext,
    addMcpContext,
    submitA2uiAnswer,
    showToast,
    card,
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
    const surfaceId = card.surfaceId || card.id;
    // Persist the target surface before opening so AuxPaneSheet can select it even when it mounts later.
    try {
      sessionStorage.setItem(
        PENDING_DOCK_SURFACE_STORAGE_KEY,
        JSON.stringify({ surfaceId, card, ts: Date.now() }),
      );
    } catch {
      // ignore storage restrictions
    }
    openAuxPane('preview');
    const announce = () => {
      try {
        window.dispatchEvent(
          new CustomEvent('endlink:open-a2ui-dock', { detail: { surfaceId, card } }),
        );
        window.dispatchEvent(
          new CustomEvent('agy:open-a2ui-dock', { detail: { surfaceId, card } }),
        );
      } catch {
        // ignore custom event errors
      }
    };
    announce();
    // Cover the case where AuxPaneSheet mounts on the next render after openAuxPane
    window.setTimeout(announce, 60);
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
          {isAskCard && submitting && (
            <span className="text-[9.5px] font-mono px-1.5 py-0.5 rounded bg-[var(--g-cyan-soft)] g-cyan flex items-center gap-1 shrink-0">
              <IconRestart className="w-2.5 h-2.5 animate-spin" />
              <span>提交中...</span>
            </span>
          )}
          {isAskCard && !submitting && showAnsweredBadge && (
            <span className="text-[9.5px] font-mono px-1.5 py-0.5 rounded bg-[var(--g-green-soft)] text-[var(--g-green)] flex items-center gap-0.5 shrink-0">
              <IconCheck className="w-2.5 h-2.5" />
              <span>已回答</span>
            </span>
          )}
          {isAskCard && !submitting && isSkipped && (
            <span className="text-[9.5px] font-mono px-1.5 py-0.5 rounded bg-[var(--g-glass-card-2)] g-ink-3 shrink-0">
              已跳过
            </span>
          )}
          {isAskCard && !submitting && isTimedOut && (
            <span className="text-[9.5px] font-mono px-1.5 py-0.5 rounded bg-[var(--g-ochre-soft)] text-[var(--g-ochre)] shrink-0">
              已超时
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

      {submitError && (
        <div
          className="px-2.5 py-1.5 border-b g-rule text-[11px] font-mono whitespace-pre-wrap"
          style={{ color: 'var(--g-red)' }}
        >
          {submitError}
        </div>
      )}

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
