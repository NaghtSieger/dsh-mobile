import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { openExternalUrl } from '../native';
import { useAppStore } from '../store';
import type {
  McpAppCardInstance,
  McpAppCspConfig,
  McpAppEntrypoint,
  McpAppToolBinding,
  McpAppToolCallResult,
  ThemeMode,
} from '../types';
import { getGenUiSemanticTokens, resolveEffectiveLightDark } from './GenUiFrame';
import { IconClose, IconLayers, IconPlugins, IconRestart } from './Icons';

export interface McpAppFrameProps {
  serverName?: string;
  resourceUri?: string;
  uri?: string;
  toolName?: string;
  entrypoint?: McpAppEntrypoint | null;
  binding?: McpAppToolBinding | null;
  card?: McpAppCardInstance | null;
  hostId?: string;
  workspace?: string;
  sessionId?: string;
  surface?: 'inline' | 'aux_pane' | 'global';
  mode?: 'inline' | 'aux_pane' | 'global';
  toolInput?: unknown;
  input?: unknown;
  arguments?: Record<string, unknown>;
  toolResult?: unknown;
  output?: unknown;
  result?: unknown;
  toolCancelled?: boolean;
  cancelled?: boolean;
  isError?: boolean;
  prefersBorder?: boolean;
  csp?: McpAppCspConfig;
  /** Optional pre-fetched HTML document */
  html?: string;
  title?: string;
  theme?: ThemeMode;
  showHeader?: boolean;
  testId?: string;
  className?: string;
  onClose?: () => void;
  onOpenInAux?: () => void;
}

const MAX_IN_FLIGHT_TOOL_CALLS = 24;

function sanitizeCspOrigins(list?: string[], allowWs = false): string[] {
  if (!Array.isArray(list)) return [];
  const valid: string[] = [];
  const schemeRe = allowWs ? /^(?:https?|wss?):\/\//i : /^https?:\/\//i;
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || /[\s'";,]/.test(trimmed)) continue;
    if (!schemeRe.test(trimmed)) continue;
    // Allow optional wildcard subdomain like https://*.example.com:8443 without paths
    const match = trimmed.match(/^((?:https?|wss?):\/\/(?:\*\.)?[a-zA-Z0-9.-]+(?::\d{1,5})?)\/?$/i);
    if (match) {
      valid.push(match[1]);
    }
  }
  return valid;
}

function buildMcpAppCspMeta(csp?: McpAppCspConfig): string {
  const resourceOrigins = sanitizeCspOrigins(csp?.resourceDomains, false).join(' ');
  const connectOrigins = sanitizeCspOrigins(csp?.connectDomains, true).join(' ');
  const frameOrigins = sanitizeCspOrigins(csp?.frameDomains, false).join(' ');
  const baseOrigins = sanitizeCspOrigins(csp?.baseUriDomains, false).join(' ');

  const scriptSrc = `'unsafe-inline' 'unsafe-eval' blob: data:${resourceOrigins ? ` ${resourceOrigins}` : ''}`;
  const styleSrc = `'unsafe-inline' blob: data:${resourceOrigins ? ` ${resourceOrigins}` : ''}`;
  const imgSrc = `data: blob:${resourceOrigins ? ` ${resourceOrigins}` : ''}`;
  const fontSrc = `data: blob:${resourceOrigins ? ` ${resourceOrigins}` : ''}`;
  const mediaSrc = `data: blob:${resourceOrigins ? ` ${resourceOrigins}` : ''}`;
  const connectSrc = connectOrigins || `'none'`;
  const frameSrc = frameOrigins || `'none'`;
  const baseUri = baseOrigins || `'none'`;

  const directives = [
    `default-src 'none'`,
    `script-src ${scriptSrc}`,
    `style-src ${styleSrc}`,
    `img-src ${imgSrc}`,
    `font-src ${fontSrc}`,
    `media-src ${mediaSrc}`,
    `connect-src ${connectSrc}`,
    `frame-src ${frameSrc}`,
    `base-uri ${baseUri}`,
    `form-action 'none'`,
    `object-src 'none'`,
  ].join('; ');

  return `<meta http-equiv="Content-Security-Policy" content="${directives}" />`;
}

export function getSep1865StyleVariables(
  resolvedTheme: 'light' | 'dark',
  themeMode?: ThemeMode,
): Record<string, string> {
  const genTokens = getGenUiSemanticTokens(resolvedTheme, themeMode);
  if (resolvedTheme === 'light') {
    const isArchive = themeMode === 'archive';
    return {
      ...genTokens,
      '--color-background-primary': isArchive ? '#fffdf9' : '#ffffff',
      '--color-background-secondary': isArchive ? '#f6f3eb' : '#f8fafc',
      '--color-background-tertiary': isArchive ? '#ebe5d8' : '#f1f5f9',
      '--color-background-inverse': '#181a18',
      '--color-background-disabled': 'rgba(24, 26, 24, 0.06)',
      '--color-background-info': isArchive ? 'rgba(14, 138, 143, 0.12)' : 'rgba(37, 99, 235, 0.1)',
      '--color-background-danger': 'rgba(201, 55, 44, 0.11)',
      '--color-background-success': 'rgba(13, 138, 106, 0.11)',
      '--color-background-warning': 'rgba(180, 83, 9, 0.11)',
      '--color-text-primary': isArchive ? '#181a18' : '#0f172a',
      '--color-text-secondary': isArchive ? '#3f433e' : '#334155',
      '--color-text-tertiary': isArchive ? '#575b54' : '#64748b',
      '--color-text-inverse': '#f8fafc',
      '--color-text-info': isArchive ? '#0e8a8f' : '#2563eb',
      '--color-text-danger': '#c9372c',
      '--color-text-success': '#0d8a6a',
      '--color-text-warning': '#b45309',
      '--color-text-disabled': '#94a3b8',
      '--color-border-primary': isArchive ? 'rgba(24, 26, 24, 0.16)' : '#cbd5e1',
      '--color-border-secondary': isArchive ? 'rgba(24, 26, 24, 0.1)' : '#e2e8f0',
      '--color-border-inverse': '#1e293b',
      '--color-border-info': isArchive ? '#0e8a8f' : '#3b82f6',
      '--color-border-danger': '#ef4444',
      '--color-border-success': '#10b981',
      '--color-border-warning': '#f59e0b',
      '--color-ring-primary': isArchive ? 'rgba(224, 90, 30, 0.44)' : 'rgba(37, 99, 235, 0.4)',
      '--color-ring-info': 'rgba(59, 130, 246, 0.4)',
      '--color-ring-danger': 'rgba(239, 68, 68, 0.4)',
      '--color-ring-success': 'rgba(16, 185, 129, 0.4)',
      '--color-ring-warning': 'rgba(245, 158, 11, 0.4)',
      '--font-sans':
        '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Segoe UI", Roboto, system-ui, sans-serif',
    };
  }

  return {
    ...genTokens,
    '--color-background-primary': '#0b0f17',
    '--color-background-secondary': '#141a26',
    '--color-background-tertiary': '#1c2433',
    '--color-background-inverse': '#f4f7fb',
    '--color-background-disabled': 'rgba(255, 255, 255, 0.05)',
    '--color-background-info': 'rgba(34, 211, 238, 0.14)',
    '--color-background-danger': 'rgba(244, 63, 94, 0.14)',
    '--color-background-success': 'rgba(16, 185, 129, 0.14)',
    '--color-background-warning': 'rgba(250, 204, 21, 0.14)',
    '--color-text-primary': '#f4f7fb',
    '--color-text-secondary': '#bec8d8',
    '--color-text-tertiary': '#96a4ba',
    '--color-text-inverse': '#080b10',
    '--color-text-info': '#22d3ee',
    '--color-text-danger': '#f43f5e',
    '--color-text-success': '#10b981',
    '--color-text-warning': '#facc15',
    '--color-text-disabled': '#64748b',
    '--color-border-primary': 'rgba(255, 255, 255, 0.16)',
    '--color-border-secondary': 'rgba(255, 255, 255, 0.09)',
    '--color-border-inverse': '#e2e8f0',
    '--color-border-info': 'rgba(34, 211, 238, 0.45)',
    '--color-border-danger': 'rgba(244, 63, 94, 0.45)',
    '--color-border-success': 'rgba(16, 185, 129, 0.45)',
    '--color-border-warning': 'rgba(250, 204, 21, 0.45)',
    '--color-ring-primary': 'rgba(34, 211, 238, 0.45)',
    '--color-ring-info': 'rgba(56, 189, 248, 0.45)',
    '--color-ring-danger': 'rgba(244, 63, 94, 0.45)',
    '--color-ring-success': 'rgba(16, 185, 129, 0.45)',
    '--color-ring-warning': 'rgba(250, 204, 21, 0.45)',
    '--font-sans':
      '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Segoe UI", Roboto, system-ui, sans-serif',
  };
}

function buildInjectedMcpAppHtml(
  rawHtml: string,
  initialTheme: 'light' | 'dark',
  vars: Record<string, string>,
  csp?: McpAppCspConfig,
): string {
  const hasServerCsp = /http-equiv=["']Content-Security-Policy["']/i.test(rawHtml);
  const cspMeta = hasServerCsp ? '' : buildMcpAppCspMeta(csp);
  const cssVars = Object.entries(vars)
    .map(([k, v]) => `${k}: ${v};`)
    .join(' ');

  const headInject = `${cspMeta}
<style id="agy-mcp-app-host-vars">
  :root { color-scheme: ${initialTheme}; ${cssVars} }
</style>
<script data-agy-mcp-size-helper="1">
(function () {
  document.documentElement.dataset.theme = ${JSON.stringify(initialTheme)};
  document.documentElement.classList.add(${JSON.stringify(initialTheme)});
  function reportAutoSize() {
    var h = Math.max(
      document.body ? document.body.scrollHeight : 0,
      document.documentElement ? document.documentElement.offsetHeight : 0
    );
    if (h > 0 && window.parent) {
      try {
        window.parent.postMessage({
          jsonrpc: '2.0',
          method: 'ui/notifications/size-changed',
          params: { height: h }
        }, '*');
      } catch (e) {}
    }
  }
  window.addEventListener('load', function () {
    reportAutoSize();
    if (typeof ResizeObserver !== 'undefined' && document.body) {
      new ResizeObserver(reportAutoSize).observe(document.body);
    }
  });
})();
</script>`;

  if (/<head[\s>]/i.test(rawHtml)) {
    return rawHtml.replace(/<head([^>]*)>/i, `<head$1>\n${headInject}`);
  }
  if (/<html[\s>]/i.test(rawHtml)) {
    return rawHtml.replace(/<html([^>]*)>/i, `<html$1><head>${headInject}</head>`);
  }
  return `<!DOCTYPE html><html data-theme="${initialTheme}"><head><meta charset="UTF-8" />${headInject}</head><body>${rawHtml}</body></html>`;
}

function normalizeToolArguments(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return { input: raw };
    }
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  return { value: raw };
}

function normalizeToolResult(raw: unknown, isError?: boolean): McpAppToolCallResult {
  if (raw && typeof raw === 'object' && ('content' in raw || 'structuredContent' in raw)) {
    const obj = raw as McpAppToolCallResult;
    return {
      content: Array.isArray(obj.content)
        ? obj.content
        : typeof obj.content === 'string'
          ? [{ type: 'text', text: obj.content }]
          : [],
      structuredContent: obj.structuredContent ?? obj,
      ...(typeof obj.isError === 'boolean' ? { isError: obj.isError } : isError ? { isError: true } : {}),
    };
  }
  if (typeof raw === 'string') {
    let structured: unknown = undefined;
    try {
      structured = JSON.parse(raw);
    } catch {
      structured = { text: raw };
    }
    return {
      content: [{ type: 'text', text: raw }],
      structuredContent: structured,
      ...(isError ? { isError: true } : {}),
    };
  }
  return {
    content: raw !== undefined ? [{ type: 'text', text: JSON.stringify(raw) }] : [],
    structuredContent: raw ?? {},
    ...(isError ? { isError: true } : {}),
  };
}

function extractTextFromMcpContent(content: unknown): string {
  if (!content) return '';
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object' && 'text' in item && typeof (item as { text: unknown }).text === 'string') {
          return (item as { text: string }).text;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n')
      .trim();
  }
  if (typeof content === 'object' && 'text' in content && typeof (content as { text: unknown }).text === 'string') {
    return (content as { text: string }).text.trim();
  }
  return '';
}

export function McpAppFrame(props: McpAppFrameProps) {
  const store = useAppStore();
  const iframeRef = useRef<HTMLIFrameElement | null>(null);

  const effectiveServerName =
    props.serverName ||
    props.entrypoint?.serverName ||
    props.binding?.serverName ||
    props.card?.binding.serverName ||
    '';

  const effectiveUri =
    props.resourceUri ||
    props.uri ||
    props.entrypoint?.resourceUri ||
    props.binding?.resourceUri ||
    props.card?.binding.resourceUri ||
    '';

  const effectiveToolName =
    props.toolName ||
    props.entrypoint?.toolName ||
    props.binding?.toolName ||
    props.card?.binding.toolName ||
    '';

  const effectiveSurface: 'inline' | 'aux_pane' | 'global' =
    props.surface ||
    props.mode ||
    props.entrypoint?.surface ||
    props.binding?.surface ||
    props.card?.binding.surface ||
    'inline';

  const effectiveHostId =
    props.hostId ||
    props.entrypoint?.hostId ||
    store.activeSession?.hostId ||
    store.hosts[0]?.id ||
    'local';

  const effectiveWorkspace =
    props.workspace ||
    store.activeSession?.workspace ||
    store.hosts[0]?.defaultWorkspaces?.[0] ||
    '~';

  const effectiveSessionId =
    effectiveSurface === 'global' ? undefined : props.sessionId ?? store.activeSession?.id ?? undefined;

  const effectiveTitle =
    props.title ||
    props.entrypoint?.title ||
    props.card?.title ||
    effectiveToolName ||
    effectiveServerName ||
    'MCP App';

  const effectiveThemeMode = props.theme ?? store.prefs.theme;
  const resolvedTheme = resolveEffectiveLightDark(effectiveThemeMode);
  const initialThemeRef = useRef<'light' | 'dark'>(resolvedTheme);
  const initialThemeModeRef = useRef<ThemeMode | undefined>(effectiveThemeMode);

  const rawInput = props.toolInput ?? props.input ?? props.arguments ?? props.card?.input;
  const rawResult = props.toolResult ?? props.result ?? props.output ?? props.card?.output;
  const isCancelled = Boolean(props.toolCancelled || props.cancelled);
  const isErr = Boolean(props.isError ?? props.card?.isError);

  const [fetchedHtml, setFetchedHtml] = useState<string | null>(null);
  const [resourceCsp, setResourceCsp] = useState<McpAppCspConfig | undefined>(
    props.csp || props.entrypoint?.csp || props.binding?.csp || props.card?.binding.csp,
  );
  const [prefersBorder, setPrefersBorder] = useState<boolean>(
    props.prefersBorder ??
      props.entrypoint?.prefersBorder ??
      props.binding?.prefersBorder ??
      props.card?.binding.prefersBorder ??
      true,
  );
  const [entrypointToolResult, setEntrypointToolResult] = useState<McpAppToolCallResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [inlineHeight, setInlineHeight] = useState(180);
  const [displayMode, setDisplayMode] = useState<'inline' | 'fullscreen'>('inline');

  const appReadyRef = useRef(false);
  const deliveredInputJsonRef = useRef<string | null>(null);
  const deliveredResultJsonRef = useRef<string | null>(null);
  const deliveredCancelRef = useRef(false);
  const inFlightCountRef = useRef(0);
  const abortSetRef = useRef<Set<AbortController>>(new Set());
  const inFlightByRequestIdRef = useRef<Map<string, AbortController>>(new Map());
  const attachedContextUrisRef = useRef<Set<string>>(new Set());

  const postRpcToApp = useCallback((payload: Record<string, unknown>) => {
    try {
      iframeRef.current?.contentWindow?.postMessage({ jsonrpc: '2.0', ...payload }, '*');
    } catch {
      // ignore cross-origin teardown race
    }
  }, []);

  const buildHostContext = useCallback(
    (modeOverride?: 'inline' | 'fullscreen') => {
      const dMode = modeOverride || displayMode;
      const vars = getSep1865StyleVariables(resolvedTheme, effectiveThemeMode);
      return {
        theme: resolvedTheme,
        styles: { variables: vars },
        platform: 'web',
        displayMode: dMode,
        availableDisplayModes: ['inline', 'fullscreen'],
        locale: typeof navigator !== 'undefined' ? navigator.language || 'zh-CN' : 'zh-CN',
        timeZone:
          typeof Intl !== 'undefined' ? Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' : 'UTC',
        ...(effectiveSurface === 'inline' && dMode === 'inline'
          ? { containerDimensions: { maxHeight: 800 } }
          : {}),
      };
    },
    [resolvedTheme, effectiveThemeMode, displayMode, effectiveSurface],
  );

  // Abort any in-flight tools/call when view unmounts or reloads (SEP-1865 lifecycle rule)
  useEffect(() => {
    return () => {
      for (const ctrl of abortSetRef.current) {
        ctrl.abort();
      }
      abortSetRef.current.clear();
      inFlightByRequestIdRef.current.clear();
      inFlightCountRef.current = 0;
    };
  }, [reloadNonce, effectiveServerName, effectiveUri]);

  // Fetch ui:// HTML resource (and trigger {} entrypoint tool call if launched from "+" / global menu)
  useEffect(() => {
    appReadyRef.current = false;
    deliveredInputJsonRef.current = null;
    deliveredResultJsonRef.current = null;
    deliveredCancelRef.current = false;
    setEntrypointToolResult(null);

    if (props.html !== undefined) {
      setFetchedHtml(props.html);
      setError(null);
      setLoading(false);
      return;
    }

    if (!effectiveServerName || !effectiveUri) {
      setFetchedHtml(null);
      setError('未指定 MCP App serverName 或 ui:// resourceUri');
      return;
    }

    if (!effectiveUri.startsWith('ui://')) {
      setFetchedHtml(null);
      setError(`无效的 MCP App URI（必须以 ui:// 开头）: ${effectiveUri}`);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setError(null);

    const loadResource = async () => {
      try {
        const res = await api.getMcpAppResource(effectiveServerName, effectiveUri, effectiveHostId);
        if (cancelled) return;
        setFetchedHtml(res.html || '');
        if (res.csp) setResourceCsp(res.csp);
        if (typeof res.prefersBorder === 'boolean') setPrefersBorder(res.prefersBorder);

        // Entrypoint launches (aux_pane / global) with no existing result invoke the tool with `{}`
        if (
          rawResult === undefined &&
          rawInput === undefined &&
          effectiveToolName &&
          (effectiveSurface === 'aux_pane' || effectiveSurface === 'global')
        ) {
          api
            .callMcpAppTool({
              hostId: effectiveHostId,
              serverName: effectiveServerName,
              toolName: effectiveToolName,
              arguments: {},
              sessionId: effectiveSessionId,
            })
            .then((toolRes) => {
              if (!cancelled) setEntrypointToolResult(toolRes);
            })
            .catch(() => undefined);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : '无法加载 MCP App 资源');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void loadResource();
    return () => {
      cancelled = true;
    };
  }, [
    props.html,
    effectiveServerName,
    effectiveUri,
    effectiveHostId,
    effectiveToolName,
    effectiveSurface,
    effectiveSessionId,
    reloadNonce,
  ]);

  const effectivePayloadInput = useMemo(() => {
    if (rawInput !== undefined) return normalizeToolArguments(rawInput);
    if (effectiveToolName && (effectiveSurface === 'aux_pane' || effectiveSurface === 'global')) {
      return {};
    }
    return undefined;
  }, [rawInput, effectiveToolName, effectiveSurface]);

  const effectivePayloadResult = useMemo(() => {
    if (rawResult !== undefined) return normalizeToolResult(rawResult, isErr);
    if (entrypointToolResult) return normalizeToolResult(entrypointToolResult, entrypointToolResult.isError);
    return undefined;
  }, [rawResult, isErr, entrypointToolResult]);

  const flushToolNotificationsToApp = useCallback(() => {
    if (!appReadyRef.current) return;

    if (effectivePayloadInput !== undefined) {
      const inputJson = JSON.stringify(effectivePayloadInput);
      if (deliveredInputJsonRef.current !== inputJson) {
        deliveredInputJsonRef.current = inputJson;
        postRpcToApp({
          method: 'ui/notifications/tool-input',
          params: { arguments: effectivePayloadInput },
        });
      }
    }

    if (isCancelled && !deliveredCancelRef.current) {
      deliveredCancelRef.current = true;
      postRpcToApp({
        method: 'ui/notifications/tool-cancelled',
        params: { reason: 'Tool execution was cancelled' },
      });
    } else if (effectivePayloadResult !== undefined) {
      const resJson = JSON.stringify(effectivePayloadResult);
      if (deliveredResultJsonRef.current !== resJson) {
        deliveredResultJsonRef.current = resJson;
        postRpcToApp({
          method: 'ui/notifications/tool-result',
          params: effectivePayloadResult,
        });
      }
    }
  }, [effectivePayloadInput, effectivePayloadResult, isCancelled, postRpcToApp]);

  useEffect(() => {
    flushToolNotificationsToApp();
  }, [flushToolNotificationsToApp]);

  // Push host-context-changed whenever theme or displayMode changes
  useEffect(() => {
    if (!appReadyRef.current) return;
    postRpcToApp({
      method: 'ui/notifications/host-context-changed',
      params: buildHostContext(),
    });
  }, [resolvedTheme, effectiveThemeMode, displayMode, buildHostContext, postRpcToApp]);

  // SEP-1865 JSON-RPC postMessage handler
  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      if (!iframeRef.current || ev.source !== iframeRef.current.contentWindow) return;
      const msg = ev.data as {
        jsonrpc?: string;
        id?: string | number | null;
        method?: string;
        params?: Record<string, unknown>;
      } | null;
      if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
        return;
      }

      const { id, method, params = {} } = msg;
      const hasId = id !== undefined && id !== null;

      if (method === 'ui/initialize') {
        const canConversation = effectiveSurface !== 'global';
        const hostCapabilities: Record<string, unknown> = {
          openLinks: {},
          ...(effectiveServerName
            ? {
                serverTools: { listChanged: false },
                serverResources: { listChanged: false },
              }
            : {}),
          ...(canConversation
            ? {
                message: { text: {} },
                updateModelContext: { text: {}, resourceLink: {} },
              }
            : {}),
        };

        if (hasId) {
          postRpcToApp({
            id,
            result: {
              protocolVersion:
                typeof params.protocolVersion === 'string' ? params.protocolVersion : '2026-01-26',
              hostInfo: { name: 'endlink', version: '1.0.0' },
              hostCapabilities,
              hostContext: buildHostContext(),
            },
          });
        }

        // Fallback if app doesn't emit ui/notifications/initialized separately
        window.setTimeout(() => {
          if (!appReadyRef.current) {
            appReadyRef.current = true;
            flushToolNotificationsToApp();
          }
        }, 40);
        return;
      }

      if (method === 'ui/notifications/initialized') {
        appReadyRef.current = true;
        flushToolNotificationsToApp();
        return;
      }

      if (method === 'ping') {
        if (hasId) postRpcToApp({ id, result: {} });
        return;
      }

      if (method === 'notifications/cancelled') {
        const requestIdVal = params.requestId ?? params.id;
        if (requestIdVal !== undefined && requestIdVal !== null) {
          const key = String(requestIdVal);
          const ctrl = inFlightByRequestIdRef.current.get(key);
          if (ctrl) {
            ctrl.abort();
            inFlightByRequestIdRef.current.delete(key);
          }
        }
        return;
      }

      if (method === 'ui/notifications/size-changed') {
        if (effectiveSurface === 'inline' && displayMode === 'inline') {
          const h = Number(params.height || 0);
          if (Number.isFinite(h) && h > 0) {
            setInlineHeight(Math.max(120, Math.min(800, Math.ceil(h))));
          }
        }
        return;
      }

      if (method === 'ui/request-display-mode') {
        const reqMode = params.mode === 'fullscreen' ? 'fullscreen' : 'inline';
        setDisplayMode(reqMode);
        if (hasId) postRpcToApp({ id, result: { mode: reqMode } });
        return;
      }

      if (method === 'ui/open-link') {
        const url = typeof params.url === 'string' ? params.url.trim() : '';
        const label = typeof params.label === 'string' && params.label.trim() ? params.label.trim() : undefined;
        if (/^https?:\/\//i.test(url)) {
          void openExternalUrl(url);
          if (hasId) postRpcToApp({ id, result: {} });
        } else if (/^(?:file|conversation|customization|dshmobile):\/\//i.test(url)) {
          const handled = store.openAppLink(url, { label });
          const isDeepLink = /^dshmobile:\/\//i.test(url);
          if (!handled && isDeepLink) {
            void openExternalUrl(url);
          }
          if (hasId) postRpcToApp({ id, result: handled || isDeepLink ? {} : { isError: true } });
        } else if (hasId) {
          postRpcToApp({ id, result: { isError: true } });
        }
        return;
      }

      if (method === 'toggle-aux-pane' || method === 'ui/toggle-aux-pane') {
        const uri = typeof params.uri === 'string' ? params.uri.trim() : '';
        const tabType = typeof params.tabType === 'string' ? params.tabType : 'fileView';
        if (effectiveSurface === 'global' || !uri) {
          if (hasId) postRpcToApp({ id, result: { isError: true } });
          return;
        }
        if (tabType === 'sidecar' && /^sidecar:\/\//i.test(uri)) {
          store.openAuxPane('preview', uri);
          if (hasId) postRpcToApp({ id, result: { isError: false } });
          return;
        }
        if (/^file:\/\//i.test(uri)) {
          store.openAuxPane('files', uri);
          if (hasId) postRpcToApp({ id, result: { isError: false } });
          return;
        }
        if (/^(?:conversation|customization|dshmobile):\/\//i.test(uri)) {
          const handled = store.openAppLink(uri);
          if (hasId) postRpcToApp({ id, result: { isError: !handled } });
          return;
        }
        if (hasId) postRpcToApp({ id, result: { isError: true } });
        return;
      }

      if (method === 'ui/update-model-context') {
        if (effectiveSurface === 'global') {
          if (hasId) {
            postRpcToApp({
              id,
              error: { code: -32601, message: 'updateModelContext is not available on global views' },
            });
          }
          return;
        }

        // Clear previously attached contexts from this app instance first
        for (const prevUri of attachedContextUrisRef.current) {
          store.removeMcpContext(prevUri);
        }
        attachedContextUrisRef.current.clear();

        const rawBlocks = Array.isArray(params.content)
          ? params.content
          : params.content
            ? [params.content]
            : [];

        rawBlocks.forEach((blk, idx) => {
          if (!blk) return;
          if (typeof blk === 'string' && blk.trim()) {
            const syntheticUri = `mcp-ctx://${effectiveServerName || 'app'}/text-${idx}`;
            attachedContextUrisRef.current.add(syntheticUri);
            store.addMcpContext({
              id: `${effectiveServerName}:${idx}`,
              serverName: effectiveServerName || 'mcp-app',
              uri: syntheticUri,
              title: effectiveTitle,
              text: blk.trim(),
            });
            return;
          }
          if (typeof blk === 'object') {
            const b = blk as {
              type?: string;
              text?: string;
              uri?: string;
              resourceUri?: string;
              name?: string;
              title?: string;
              mimeType?: string;
              resource?: { uri?: string; text?: string; mimeType?: string; name?: string };
            };
            const targetUri =
              b.uri ||
              b.resourceUri ||
              b.resource?.uri ||
              `mcp-ctx://${effectiveServerName || 'app'}/block-${idx}`;
            const textVal = b.text ?? b.resource?.text;
            attachedContextUrisRef.current.add(targetUri);
            store.addMcpContext({
              id: `${effectiveServerName}:${targetUri}`,
              serverName: effectiveServerName || 'mcp-app',
              uri: targetUri,
              resourceUri: b.uri || b.resourceUri || b.resource?.uri,
              title: b.title || b.name || b.resource?.name || effectiveTitle,
              text: typeof textVal === 'string' ? textVal : undefined,
              mimeType: b.mimeType || b.resource?.mimeType,
            });
          }
        });

        if (hasId) postRpcToApp({ id, result: {} });
        return;
      }

      if (method === 'ui/message') {
        const text = extractTextFromMcpContent(params.content);

        if (!text) {
          if (hasId) postRpcToApp({ id, result: { isError: true } });
          return;
        }

        if (effectiveSurface === 'global' || (!effectiveSessionId && !store.activeSession)) {
          if (hasId) {
            postRpcToApp({
              id,
              error: { code: -32601, message: 'message capability is unavailable without an active conversation' },
            });
          }
          return;
        }

        const targetSid = effectiveSessionId || store.activeSession!.id;
        void store
          .sendPrompt(targetSid, text)
          .then(() => {
            if (hasId) postRpcToApp({ id, result: { isError: false } });
          })
          .catch((err) => {
            if (hasId) {
              postRpcToApp({
                id,
                error: { code: -32000, message: err instanceof Error ? err.message : 'Failed to send message' },
              });
            }
          });
        return;
      }

      if (method === 'tools/call') {
        if (!effectiveServerName) {
          if (hasId) {
            postRpcToApp({
              id,
              error: { code: -32602, message: 'No owning MCP server bound to this app frame' },
            });
          }
          return;
        }

        const callToolName = typeof params.name === 'string' ? params.name.trim() : '';
        if (!callToolName) {
          if (hasId) {
            postRpcToApp({
              id,
              error: { code: -32602, message: 'Missing tool name in tools/call' },
            });
          }
          return;
        }

        if (inFlightCountRef.current >= MAX_IN_FLIGHT_TOOL_CALLS) {
          if (hasId) {
            postRpcToApp({
              id,
              error: {
                code: -32000,
                message: `Too many concurrent tools/call requests (limit ${MAX_IN_FLIGHT_TOOL_CALLS})`,
              },
            });
          }
          return;
        }

        const callArgs = normalizeToolArguments(params.arguments);
        const ctrl = new AbortController();
        abortSetRef.current.add(ctrl);
        inFlightCountRef.current += 1;
        const requestKey = hasId ? String(id) : '';
        if (requestKey) {
          inFlightByRequestIdRef.current.set(requestKey, ctrl);
        }

        void api
          .callMcpAppTool({
            hostId: effectiveHostId,
            serverName: effectiveServerName,
            toolName: callToolName,
            arguments: callArgs,
            sessionId: effectiveSessionId,
          })
          .then((res) => {
            if (ctrl.signal.aborted) return;
            if (hasId) {
              postRpcToApp({
                id,
                result: normalizeToolResult(res, res.isError),
              });
            }
          })
          .catch((err) => {
            if (ctrl.signal.aborted) return;
            if (hasId) {
              postRpcToApp({
                id,
                error: {
                  code: -32000,
                  message: err instanceof Error ? err.message : 'MCP tools/call failed',
                },
              });
            }
          })
          .finally(() => {
            if (requestKey) {
              inFlightByRequestIdRef.current.delete(requestKey);
            }
            if (abortSetRef.current.has(ctrl)) {
              abortSetRef.current.delete(ctrl);
              inFlightCountRef.current = Math.max(0, inFlightCountRef.current - 1);
            }
          });
        return;
      }

      if (method === 'tools/list') {
        if (!effectiveServerName) {
          if (hasId) {
            postRpcToApp({
              id,
              error: { code: -32602, message: 'No owning MCP server bound to this app frame' },
            });
          }
          return;
        }
        void (async () => {
          let server = store.mcpServers.find((s) => s.name === effectiveServerName);
          if (!server) {
            try {
              const servers = await api.getMcpServers(effectiveHostId);
              server = servers.find((s) => s.name === effectiveServerName);
            } catch {
              // fall through to an empty tool list
            }
          }
          const details = server?.toolDetails || [];
          const tools =
            details.length > 0
              ? details.map((t) => ({
                  name: t.name,
                  ...(t.description ? { description: t.description } : {}),
                  ...(t.inputSchema ? { inputSchema: t.inputSchema } : {}),
                  ...(t.uiResourceUri
                    ? { _meta: { ui: { resourceUri: t.uiResourceUri } } }
                    : {}),
                }))
              : (server?.tools || []).map((name) => ({ name }));
          if (hasId) postRpcToApp({ id, result: { tools } });
        })().catch((err) => {
          if (hasId) {
            postRpcToApp({
              id,
              error: {
                code: -32000,
                message: err instanceof Error ? err.message : 'MCP tools/list failed',
              },
            });
          }
        });
        return;
      }

      if (method === 'resources/list') {
        if (!effectiveServerName) {
          if (hasId) {
            postRpcToApp({
              id,
              error: { code: -32602, message: 'No owning MCP server bound to this app frame' },
            });
          }
          return;
        }
        void api
          .listMcpResources(effectiveServerName, effectiveHostId)
          .then((resources) => {
            if (hasId) postRpcToApp({ id, result: { resources } });
          })
          .catch((err) => {
            if (hasId) {
              postRpcToApp({
                id,
                error: {
                  code: -32000,
                  message: err instanceof Error ? err.message : 'MCP resources/list failed',
                },
              });
            }
          });
        return;
      }

      if (method === 'resources/read') {
        if (!effectiveServerName) {
          if (hasId) {
            postRpcToApp({
              id,
              error: { code: -32602, message: 'No owning MCP server bound to this app frame' },
            });
          }
          return;
        }
        const resourceUri = typeof params.uri === 'string' ? params.uri.trim() : '';
        if (!resourceUri) {
          if (hasId) {
            postRpcToApp({
              id,
              error: { code: -32602, message: 'Missing resource uri in resources/read' },
            });
          }
          return;
        }
        void api
          .readMcpResource(effectiveServerName, resourceUri, effectiveHostId)
          .then((res) => {
            const obj = res as unknown as Record<string, unknown>;
            const contents = Array.isArray(obj.contents)
              ? obj.contents
              : [
                  {
                    uri: typeof obj.uri === 'string' ? obj.uri : resourceUri,
                    ...(res.mimeType ? { mimeType: res.mimeType } : {}),
                    ...(typeof res.text === 'string' ? { text: res.text } : {}),
                    ...(typeof obj.blob === 'string' ? { blob: obj.blob } : {}),
                  },
                ];
            if (hasId) postRpcToApp({ id, result: { contents } });
          })
          .catch((err) => {
            if (hasId) {
              postRpcToApp({
                id,
                error: {
                  code: -32000,
                  message: err instanceof Error ? err.message : 'MCP resources/read failed',
                },
              });
            }
          });
        return;
      }

      // Unknown request -> standard JSON-RPC -32601 Method not found
      if (hasId) {
        postRpcToApp({
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        });
      }
    };

    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [
    effectiveServerName,
    effectiveSurface,
    effectiveHostId,
    effectiveWorkspace,
    effectiveSessionId,
    effectiveTitle,
    displayMode,
    buildHostContext,
    flushToolNotificationsToApp,
    postRpcToApp,
    store,
  ]);

  const compiledSrcDoc = useMemo(() => {
    if (!fetchedHtml) return '';
    const initVars = getSep1865StyleVariables(initialThemeRef.current, initialThemeModeRef.current);
    return buildInjectedMcpAppHtml(fetchedHtml, initialThemeRef.current, initVars, resourceCsp);
  }, [fetchedHtml, resourceCsp, reloadNonce]);

  const showChrome = props.showHeader ?? true;
  const isFullHeightSurface =
    effectiveSurface === 'aux_pane' || effectiveSurface === 'global' || displayMode === 'fullscreen';

  const handleOpenAuxPane = () => {
    if (props.onOpenInAux) {
      props.onOpenInAux();
      return;
    }
    if (effectiveServerName && effectiveUri) {
      store.openAuxPane('mcp-app', {
        mcpApp: {
          id: props.entrypoint?.id || `${effectiveServerName}:${effectiveToolName || effectiveUri}`,
          serverName: effectiveServerName,
          toolName: effectiveToolName || undefined,
          title: effectiveTitle,
          resourceUri: effectiveUri,
          surface: 'aux_pane',
          prefersBorder,
          csp: resourceCsp,
          hostId: effectiveHostId,
        },
        label: effectiveTitle,
      });
    }
  };

  return (
    <div
      data-testid={props.testId || (showChrome ? 'mcp-app-slot' : 'mcp-app-frame')}
      className={`${
        displayMode === 'fullscreen'
          ? 'fixed inset-3 z-50 g-sheet border g-rule-2 rounded-xl shadow-2xl flex flex-col overflow-hidden'
          : isFullHeightSurface
            ? 'flex flex-col flex-1 min-h-0 w-full overflow-hidden'
            : `my-2 w-full overflow-hidden r-sm ${prefersBorder ? 'g-card border g-rule-2' : ''}`
      } ${props.className || ''}`}
    >
      {showChrome && (
        <div className="px-2.5 py-1.5 border-b g-rule g-card-2 flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-1.5 min-w-0">
            <IconPlugins className="w-3.5 h-3.5 g-cyan shrink-0" />
            <span className="prts-inv shrink-0">MCP APP</span>
            <span className="text-[11.5px] font-mono g-ink-1 truncate">{effectiveTitle}</span>
            {effectiveServerName && (
              <span className="text-[10px] font-mono g-ink-3 truncate hidden sm:inline">
                ({effectiveServerName})
              </span>
            )}
          </div>
          <div className="flex items-center gap-1 shrink-0">
            {effectiveSurface === 'inline' && effectiveServerName && effectiveUri && (
              <button
                type="button"
                onClick={handleOpenAuxPane}
                title="在侧栏打开 MCP App"
                className="g-card h-6 px-2 r-xs text-[10px] font-mono g-cyan flex items-center gap-1"
              >
                <IconLayers className="w-3 h-3" />
                <span>Dock</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setDisplayMode((m) => (m === 'fullscreen' ? 'inline' : 'fullscreen'))}
              className="g-ghost h-6 px-1.5 text-[10px] font-mono g-ink-3"
            >
              {displayMode === 'fullscreen' ? '退出全屏' : '全屏'}
            </button>
            <button
              type="button"
              onClick={() => setReloadNonce((n) => n + 1)}
              title="重新加载 MCP App"
              className="g-ghost w-6 h-6 flex items-center justify-center g-ink-3"
            >
              <IconRestart className="w-3 h-3" />
            </button>
            {props.onClose && (
              <button
                type="button"
                onClick={props.onClose}
                aria-label="关闭 MCP App"
                className="g-ghost w-6 h-6 flex items-center justify-center g-ink-3"
              >
                <IconClose className="w-3 h-3" />
              </button>
            )}
          </div>
        </div>
      )}

      {error ? (
        <div className="p-3 text-[12px] font-mono space-y-2" style={{ color: 'var(--g-red)' }}>
          <div>MCP App 加载失败: {error}</div>
          <button
            type="button"
            onClick={() => setReloadNonce((n) => n + 1)}
            className="g-card h-7 px-2.5 r-xs text-[11px] g-ink-1"
          >
            重试加载
          </button>
        </div>
      ) : loading && !compiledSrcDoc ? (
        <div className="p-6 text-center text-xs font-mono g-ink-3">
          正在加载 MCP App ({effectiveUri || effectiveServerName})...
        </div>
      ) : (
        /* VER-03 Security: STRICTLY allow-scripts allow-forms ONLY (NEVER allow-same-origin!) */
        <iframe
          ref={iframeRef}
          key={`${effectiveServerName}:${effectiveUri}:${reloadNonce}`}
          title={`mcp-app-${effectiveTitle}`}
          sandbox="allow-scripts allow-forms"
          srcDoc={compiledSrcDoc}
          className={`w-full block border-0 bg-transparent ${
            isFullHeightSurface ? 'flex-1 min-h-[260px]' : 'transition-[height] duration-150'
          }`}
          style={isFullHeightSurface ? undefined : { height: `${inlineHeight}px` }}
        />
      )}
    </div>
  );
}

export default McpAppFrame;
