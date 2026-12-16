import type { DshAuthMode } from '../../shared/types.js';
import { isValidPeerHostId } from './dsh-peer-ids.js';

const DSH_AUTH_COOKIE_PREFIX = 'dsh-auth-';

export type SessionExchangeResult =
  | { ok: true; cookie: string }
  | { ok: false; kind: 'refused' | 'unreachable'; status: number; message: string };

export type RelayClaimResult =
  | { ok: true; token: string; hostName?: string; spkiPin?: string }
  | { ok: false; status: number; message: string; retryAfterSeconds?: number };

export interface ParsedDshPairPayload {
  mode: DshAuthMode;
  /** Host kind to persist (`dsh-peer` for `dsh-peer://`, `dsh-relay` for relay pairing payloads). */
  kind?: 'dsh-peer' | 'dsh-relay';
  baseUrl: string;
  token?: string;
  pairingCode?: string;
  hostId?: string;
  label?: string;
  spkiPin?: string;
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizeBaseUrl(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    // Credentials embedded in a URL are refused: they belong in headers, and storing them in the
    // host config would leak them into logs/proxies.
    if (parsed.username || parsed.password) return null;
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

function slugifyHostId(baseUrl: string): string {
  try {
    const u = new URL(baseUrl);
    const firstLabel = u.hostname.split('.')[0] || 'dsh-host';
    const slug = firstLabel.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[-_]+|[-_]+$/g, '');
    if (slug && isValidPeerHostId(slug)) return slug;
  } catch {
    // ignore
  }
  return 'dsh-host';
}

function humanizeHostId(hostId: string): string {
  return (
    hostId
      .split(/[-_]+/)
      .filter(Boolean)
      .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
      .join(' ') || hostId
  );
}

function readStringField(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

function isPeerPortUrl(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).port === '58942';
  } catch {
    return false;
  }
}

/**
 * Extract a DSH launch token from a startup line (`dsh web: http://.../?token=...`),
 * full URL, or bare token string.
 */
export function extractLaunchTokenFromInput(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const marker = trimmed.indexOf('token=');
  if (marker >= 0) {
    const rest = trimmed.slice(marker + 'token='.length);
    const token = rest.split(/[&\s#]/)[0]?.trim() ?? '';
    return token ? safeDecodeURIComponent(token) : null;
  }
  // If it's a bare URL without token=, there is no token
  if (/^https?:\/\//i.test(trimmed)) return null;
  const firstToken = trimmed.split(/\s+/)[0]?.trim() ?? '';
  return firstToken || null;
}

/** Extract the first http(s):// base URL found inside arbitrary pasted text. */
export function extractBaseUrlFromInput(input: string): string | null {
  const match = input.match(/https?:\/\/[^\s"'<>]+/i);
  if (!match) return null;
  const cleaned = match[0].replace(/[),.;]+$/g, '');
  return normalizeBaseUrl(cleaned);
}

/**
 * Parse a DSH pairing payload from:
 * 1) `dsh-peer://pair?url=...&code=...` (peer mesh gateway pairing, `POST /_gateway/pair`),
 *    `dsh-peer://direct?url=...&token=...` (direct peer bearer token, no launch-token exchange),
 *    or a dsh-relay QR JSON `{ v: 1, kind: 'dsh-relay-pair', url, fingerprint, code, expiresAt }`
 * 2) JSON object `{ url|baseUrl, code|token|secret, id, label, spkiPin }`
 * 3) Pasted `dsh web` startup line or URL (`http://127.0.0.1:3080/?token=...`)
 */
export function parseDshPeerPairingPayload(raw: string, explicitPairingCode?: string): ParsedDshPairPayload | null {
  const text = raw.trim();
  if (!text) return null;

  if (/^dsh-peer:\/\//i.test(text)) {
    try {
      const u = new URL(text);
      if (u.username || u.password) return null;
      const action = (u.hostname || u.pathname.replace(/^\/+/, '').split('/')[0] || '').toLowerCase();
      const params = u.searchParams;
      const baseUrl = normalizeBaseUrl(params.get('url') || params.get('baseUrl') || '');
      if (!baseUrl) return null;
      const rawId = (params.get('id') || params.get('hostId') || '').trim();
      const hostId = rawId && isValidPeerHostId(rawId) ? rawId : slugifyHostId(baseUrl);
      const label =
        (params.get('label') || params.get('name') || '').trim() || humanizeHostId(hostId);
      const spkiPin =
        (params.get('pin') || params.get('spkiPin') || params.get('fingerprint') || '').trim() ||
        undefined;
      if (action === 'pair') {
        const code = (params.get('code') || explicitPairingCode || '').trim();
        if (code.length < 4) return null;
        return {
          mode: 'peer',
          kind: 'dsh-peer',
          baseUrl,
          pairingCode: code,
          hostId,
          label,
          spkiPin,
        };
      }
      if (action === 'direct') {
        const token = (params.get('token') || params.get('secret') || '').trim();
        if (!token) return null;
        return {
          mode: 'peer',
          kind: 'dsh-peer',
          baseUrl,
          token,
          hostId,
          label,
          spkiPin,
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  if (text.startsWith('{')) {
    try {
      const obj = JSON.parse(text) as Record<string, unknown>;
      const kind = typeof obj.kind === 'string' ? obj.kind.trim() : '';

      // dsh-relay QR payload (`v`, `kind`, `url`, `fingerprint`, `code`, `expiresAt`). This is a
      // credential exchange, so strict on version and discriminator.
      if (kind === 'dsh-relay-pair') {
        const version = typeof obj.v === 'number' ? obj.v : Number.NaN;
        if (!Number.isFinite(version) || version > 1) return null;
        const baseUrl = normalizeBaseUrl(String(obj.url ?? '').trim());
        if (!baseUrl) return null;
        const code = String(obj.code ?? explicitPairingCode ?? '').trim();
        if (code.length < 4) return null;
        const rawId = typeof obj.id === 'string' ? obj.id.trim() : '';
        const hostId = rawId && isValidPeerHostId(rawId) ? rawId : slugifyHostId(baseUrl);
        const label =
          (typeof obj.label === 'string' && obj.label.trim()) ||
          (typeof obj.name === 'string' && obj.name.trim()) ||
          humanizeHostId(hostId);
        const spkiPin =
          (typeof obj.fingerprint === 'string' && obj.fingerprint.trim()) ||
          (typeof obj.spkiPin === 'string' && obj.spkiPin.trim()) ||
          undefined;
        return { mode: 'relay', kind: 'dsh-relay', baseUrl, pairingCode: code, hostId, label, spkiPin };
      }

      // dsh-peer pairing/direct JSON.
      if (kind === 'dsh-peer' || kind === 'dsh-peer-pair' || kind === 'dsh-peer-direct') {
        const rawUrl =
          (typeof obj.url === 'string' && obj.url.trim()) ||
          (typeof obj.baseUrl === 'string' && obj.baseUrl.trim()) ||
          '';
        const baseUrl = normalizeBaseUrl(rawUrl);
        if (!baseUrl) return null;
        const rawId = (typeof obj.id === 'string' ? obj.id : typeof obj.hostId === 'string' ? obj.hostId : '').trim();
        const hostId = rawId && isValidPeerHostId(rawId) ? rawId : slugifyHostId(baseUrl);
        const label =
          (typeof obj.label === 'string' && obj.label.trim()) ||
          (typeof obj.name === 'string' && obj.name.trim()) ||
          humanizeHostId(hostId);
        const spkiPin =
          (typeof obj.spkiPin === 'string' && obj.spkiPin.trim()) ||
          (typeof obj.fingerprint === 'string' && obj.fingerprint.trim()) ||
          undefined;
        const code = String(obj.code ?? obj.pairingCode ?? explicitPairingCode ?? '').trim();
        const token = readStringField(obj, ['token', 'secret', 'launchToken', 'bearer']);
        if (code.length >= 4) {
          return { mode: 'peer', kind: 'dsh-peer', baseUrl, pairingCode: code, hostId, label, spkiPin };
        }
        if (token) {
          return { mode: 'peer', kind: 'dsh-peer', baseUrl, token, hostId, label, spkiPin };
        }
        if (kind === 'dsh-peer-pair') return null;
        return { mode: 'peer', kind: 'dsh-peer', baseUrl, hostId, label, spkiPin };
      }

      // Unknown discriminated payload: refuse rather than guess.
      if (kind) return null;

      const rawUrl = String(obj.url ?? obj.baseUrl ?? obj.relayUrl ?? '').trim();
      const baseUrl = normalizeBaseUrl(rawUrl);
      if (!baseUrl) return null;
      const rawId = typeof obj.id === 'string' ? obj.id.trim() : '';
      const hostId = rawId && isValidPeerHostId(rawId) ? rawId : slugifyHostId(baseUrl);
      const label =
        (typeof obj.label === 'string' && obj.label.trim()) ||
        (typeof obj.name === 'string' && obj.name.trim()) ||
        humanizeHostId(hostId);
      const code = String(obj.code ?? obj.pairingCode ?? explicitPairingCode ?? '').trim();
      const token = readStringField(obj, ['token', 'secret', 'launchToken', 'bearer']);
      const spkiPin =
        (typeof obj.spkiPin === 'string' && obj.spkiPin.trim()) ||
        (typeof obj.fingerprint === 'string' && obj.fingerprint.trim()) ||
        undefined;
      if (code.length >= 4) {
        const mode: DshAuthMode = obj.mode === 'peer' ? 'peer' : 'relay';
        return {
          mode,
          kind: mode === 'peer' ? 'dsh-peer' : 'dsh-relay',
          baseUrl,
          pairingCode: code,
          hostId,
          label,
          spkiPin,
        };
      }
      if (token) {
        const mode: DshAuthMode =
          obj.mode === 'relay' ? 'relay' : obj.mode === 'peer' ? 'peer' : 'direct';
        return {
          mode,
          ...(mode === 'peer'
            ? { kind: 'dsh-peer' as const }
            : mode === 'relay'
              ? { kind: 'dsh-relay' as const }
              : {}),
          baseUrl,
          token,
          hostId,
          label,
          spkiPin,
        };
      }
      return { mode: 'direct', baseUrl, hostId, label, spkiPin };
    } catch {
      return null;
    }
  }

  const baseUrl = extractBaseUrlFromInput(text);
  if (!baseUrl) return null;
  const hostId = slugifyHostId(baseUrl);
  const label = humanizeHostId(hostId);
  if (explicitPairingCode && explicitPairingCode.trim().length >= 4) {
    const isPeer = isPeerPortUrl(baseUrl);
    return {
      mode: isPeer ? 'peer' : 'relay',
      ...(isPeer ? { kind: 'dsh-peer' as const } : { kind: 'dsh-relay' as const }),
      baseUrl,
      pairingCode: explicitPairingCode.trim(),
      hostId,
      label,
    };
  }
  const token = extractLaunchTokenFromInput(text) ?? undefined;
  return { mode: 'direct', baseUrl, token, hostId, label };
}

/**
 * Extract the `dsh-auth-*=<value>` cookie pair from Set-Cookie header values.
 * Handles both multiple header lines and comma-joined Set-Cookie strings.
 */
export function extractDshAuthCookie(setCookieHeaders: string[]): string | null {
  for (const header of setCookieHeaders) {
    const trimmed = header.trim();
    if (trimmed.startsWith(DSH_AUTH_COOKIE_PREFIX)) {
      return trimmed.split(';')[0] ?? null;
    }
    const joinedIdx = trimmed.indexOf(`, ${DSH_AUTH_COOKIE_PREFIX}`);
    if (joinedIdx >= 0) {
      return trimmed.slice(joinedIdx + 2).split(';')[0] ?? null;
    }
  }
  return null;
}

function getSetCookieHeaders(headers: Headers): string[] {
  const anyHeaders = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof anyHeaders.getSetCookie === 'function') {
    const list = anyHeaders.getSetCookie();
    if (Array.isArray(list) && list.length > 0) return list;
  }
  const single = headers.get('set-cookie');
  return single ? [single] : [];
}

/**
 * Exchange a DSH direct launch token via `GET /?token=<token>` without following redirects.
 * DSH responds with 3xx + `Set-Cookie: dsh-auth-...`.
 */
export async function exchangeDirectLaunchToken(
  baseUrl: string,
  token: string,
  timeoutMs = 10_000,
): Promise<SessionExchangeResult> {
  const cleanBase = normalizeBaseUrl(baseUrl);
  if (!cleanBase) {
    return { ok: false, kind: 'unreachable', status: 0, message: 'Invalid DSH base URL' };
  }
  const target = `${cleanBase}/?token=${encodeURIComponent(token.trim())}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(target, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
    });
    const cookie = extractDshAuthCookie(getSetCookieHeaders(res.headers));
    if (cookie) {
      return { ok: true, cookie };
    }
    return {
      ok: false,
      kind: 'refused',
      status: res.status,
      message: `DSH host did not issue a session cookie (HTTP ${res.status}); launch token may have rotated`,
    };
  } catch (err) {
    return {
      ok: false,
      kind: 'unreachable',
      status: 0,
      message: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Probe a `dsh-relay` at (or reachable from) `relayUrl`.
 *
 * Does not chase redirects blindly: a 3xx pointing at the same `/relay/health` path is the
 * harness handing us its relay listener (dsh-relay 0.1.1+), so we read the Location header and
 * probe that origin once. 403 means a relay is there but its DNS-rebinding fence refused the
 * Host; 429 carries a Retry-After hint.
 */
export async function probeRelayHealth(
  relayUrl: string,
  timeoutMs = 8_000,
  spkiPin?: string,
): Promise<{
  ok: boolean;
  status: number;
  redirectedTo?: string;
  retryAfterSeconds?: number;
  reason?: 'redirect' | 'host_refused' | 'rate_limited' | 'not_relay' | 'unreachable';
}> {
  const cleanBase = normalizeBaseUrl(relayUrl);
  if (!cleanBase) return { ok: false, status: 0, reason: 'unreachable' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const requestHeaders: Record<string, string> = { Accept: 'application/json' };
  void spkiPin;

  const fetchOne = async (url: string) => {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'manual',
      headers: requestHeaders,
      signal: controller.signal,
    });
    const text = await res.text().catch(() => '');
    return { res, text };
  };

  try {
    let target = `${cleanBase}/relay/health`;
    let redirectedTo: string | undefined;
    let { res, text } = await fetchOne(target);

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) return { ok: false, status: res.status, reason: 'redirect' };
      let resolved: URL;
      try {
        resolved = new URL(location, target);
      } catch {
        return { ok: false, status: res.status, reason: 'redirect' };
      }
      if (resolved.username || resolved.password) {
        return { ok: false, status: res.status, reason: 'redirect' };
      }
      if (!resolved.pathname.endsWith('/relay/health')) {
        return { ok: false, status: res.status, reason: 'redirect' };
      }
      const origin = `${resolved.protocol}//${resolved.host}${resolved.pathname.replace(/\/relay\/health$/, '').replace(/\/+$/, '')}`;
      redirectedTo = origin;
      target = resolved.toString();
      const second = await fetchOne(target);
      res = second.res;
      text = second.text;
      // Followed redirect target status is what decides ok; keep original status semantics as 200
      // for the resolved relay unless it's an explicit refusal.
    }

    if (res.status === 429) {
      const retryAfter = Number.parseInt(res.headers.get('retry-after') || '', 10);
      return {
        ok: false,
        status: 429,
        ...(redirectedTo ? { redirectedTo } : {}),
        retryAfterSeconds: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 60,
        reason: 'rate_limited',
      };
    }
    if (res.status === 403) {
      return {
        ok: false,
        status: 403,
        ...(redirectedTo ? { redirectedTo } : {}),
        reason: 'host_refused',
      };
    }
    if (res.status !== 200) {
      return { ok: false, status: res.status, ...(redirectedTo ? { redirectedTo } : {}), reason: 'not_relay' };
    }
    let named = false;
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      named = parsed.service === 'dsh-relay';
    } catch {
      named = false;
    }
    if (!named) {
      return { ok: false, status: res.status, ...(redirectedTo ? { redirectedTo } : {}), reason: 'not_relay' };
    }
    return { ok: true, status: res.status, ...(redirectedTo ? { redirectedTo } : {}) };
  } catch {
    return { ok: false, status: 0, reason: 'unreachable' };
  } finally {
    clearTimeout(timer);
  }
}

function parseRetryAfterSeconds(headers: Headers): number | undefined {
  const raw = headers.get('retry-after');
  if (!raw) return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/**
 * Claim a one-time pairing code.
 *
 * - `dsh-peer://pair` / peer gateway: `POST /_gateway/pair` with `{ code }`.
 * - `dsh-relay` pairing payload: `POST /relay/pair` with `{ code, name: 'ENDLINK' }` and plain JSON
 *   response `{ deviceId, token, expiresAt, fingerprint? }` (or 403 `{error:'pairing-failed'}`,
 *   429 with Retry-After).
 */
export async function claimRelayPairingCode(
  relayUrl: string,
  code: string,
  timeoutMs = 12_000,
  opts?: { mode?: 'peer' | 'relay'; name?: string },
): Promise<RelayClaimResult> {
  const cleanBase = normalizeBaseUrl(relayUrl);
  if (!cleanBase) {
    return { ok: false, status: 0, message: 'Invalid relay URL' };
  }
  const mode = opts?.mode;
  const candidatePaths =
    mode === 'peer'
      ? ['/_gateway/pair']
      : mode === 'relay'
        ? ['/relay/pair']
        : ['/_gateway/pair', '/relay/pair'];
  let lastFailure: RelayClaimResult = { ok: false, status: 0, message: 'Pairing failed' };

  for (const p of candidatePaths) {
    const isRelayRoute = p === '/relay/pair';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const body = isRelayRoute
        ? { code: code.trim(), name: opts?.name || 'ENDLINK' }
        : { code: code.trim() };
      const res = await fetch(`${cleanBase}${p}`, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await res.text();
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        // ignore non-json (a relay 403 fence answers plain text)
      }
      if (res.ok) {
        const rawVersion = parsed.v;
        if (typeof rawVersion === 'number' && rawVersion > 1) {
          return {
            ok: false,
            status: res.status,
            message: `Unsupported pairing payload version ${rawVersion}`,
          };
        }
        const rawKind = typeof parsed.kind === 'string' ? parsed.kind : '';
        if (rawKind) {
          const allowed = isRelayRoute
            ? ['dsh-relay-pair']
            : ['dsh-peer', 'dsh-peer-pair', 'dsh-relay-pair'];
          if (!allowed.includes(rawKind)) {
            return {
              ok: false,
              status: res.status,
              message: `Unexpected pairing response kind "${rawKind}"`,
            };
          }
        }
        const token = String(parsed.token ?? parsed.secret ?? parsed.bearer ?? parsed.deviceToken ?? '').trim();
        if (!token) {
          return { ok: false, status: res.status, message: 'Pairing response did not include a token/secret' };
        }
        const spkiPin = String(parsed.fingerprint ?? parsed.spkiPin ?? '').trim() || undefined;
        const hostName = String(parsed.hostName ?? parsed.label ?? parsed.name ?? '').trim() || undefined;
        return { ok: true, token, ...(hostName ? { hostName } : {}), ...(spkiPin ? { spkiPin } : {}) };
      }
      const retryAfterSeconds = res.status === 429 ? parseRetryAfterSeconds(res.headers) ?? 60 : undefined;
      const errCode = typeof parsed.error === 'string' ? parsed.error : '';
      const errMsg = typeof parsed.message === 'string' ? parsed.message : '';
      let message =
        errMsg ||
        (errCode && isRelayRoute ? `Pairing failed: ${errCode}` : '') ||
        (errCode ? errCode : '') ||
        `Pairing failed (HTTP ${res.status})`;
      if (res.status === 403) {
        if (errCode === 'pairing-failed' || /pairing-failed/i.test(text)) {
          message = '配对码已过期或无效，请在电脑端刷新二维码 (pairing-failed)';
        } else if (!errMsg && !errCode) {
          message = '配对请求被拒绝（Host 校验未通过或配对码无效）';
        }
      } else if (res.status === 401 && errCode === 'PAIRING_CODE_INVALID') {
        message = '配对码已过期或无效，请在电脑端刷新二维码';
      } else if (res.status === 429) {
        message = `配对尝试过于频繁，请在 ${retryAfterSeconds} 秒后重试`;
      } else if (res.status === 404) {
        message = '该地址不提供配对端点 (HTTP 404)';
      }
      lastFailure = {
        ok: false,
        status: res.status,
        message,
        ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
      };
      // Try the fallback path only when no explicit mode was given and the endpoint is absent.
      if (mode || (res.status !== 404 && res.status !== 405)) {
        return lastFailure;
      }
    } catch (err) {
      lastFailure = {
        ok: false,
        status: 0,
        message: err instanceof Error ? err.message : String(err),
      };
      return lastFailure;
    } finally {
      clearTimeout(timer);
    }
  }
  return lastFailure;
}
