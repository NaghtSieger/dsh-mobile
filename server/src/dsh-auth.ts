import type { DshAuthMode } from '../../shared/types.js';
import { isValidPeerHostId } from './dsh-peer-ids.js';

const DSH_AUTH_COOKIE_PREFIX = 'dsh-auth-';

export type SessionExchangeResult =
  | { ok: true; cookie: string }
  | { ok: false; kind: 'refused' | 'unreachable'; status: number; message: string };

export type RelayClaimResult =
  | { ok: true; token: string; hostName?: string; spkiPin?: string }
  | { ok: false; status: number; message: string };

export interface ParsedDshPairPayload {
  mode: DshAuthMode;
  baseUrl: string;
  token?: string;
  pairingCode?: string;
  hostId?: string;
  label?: string;
  spkiPin?: string;
}

function normalizeBaseUrl(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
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
    return token ? decodeURIComponent(token) : null;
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
  return normalizeBaseUrl(match[0]);
}

/**
 * Parse a DSH pairing payload from:
 * 1) `dsh-peer://pair?url=...&code=...` or `dsh-peer://direct?url=...&token=...`
 * 2) JSON object `{ url|baseUrl, code|token|secret, id, label, spkiPin }`
 * 3) Pasted `dsh web` startup line or URL (`http://127.0.0.1:3080/?token=...`)
 */
export function parseDshPeerPairingPayload(raw: string, explicitPairingCode?: string): ParsedDshPairPayload | null {
  const text = raw.trim();
  if (!text) return null;

  if (/^dsh-peer:\/\//i.test(text)) {
    try {
      const qIdx = text.indexOf('?');
      if (qIdx < 0) return null;
      const action = text.slice('dsh-peer://'.length, qIdx).replace(/^\/+|\/+$/g, '').toLowerCase();
      const params = new URLSearchParams(text.slice(qIdx + 1));
      const baseUrl = normalizeBaseUrl(params.get('url') || '');
      if (!baseUrl) return null;
      const rawId = params.get('id')?.trim();
      const hostId = rawId && isValidPeerHostId(rawId) ? rawId : slugifyHostId(baseUrl);
      const label = params.get('label')?.trim() || humanizeHostId(hostId);
      const spkiPin = params.get('pin')?.trim() || params.get('spkiPin')?.trim() || undefined;
      if (action === 'pair') {
        const code = (params.get('code') || explicitPairingCode || '').trim();
        if (code.length < 4) return null;
        return { mode: 'relay', baseUrl, pairingCode: code, hostId, label, spkiPin };
      }
      if (action === 'direct') {
        const token = (params.get('token') || '').trim();
        if (!token) return null;
        return { mode: 'direct', baseUrl, token, hostId, label, spkiPin };
      }
      return null;
    } catch {
      return null;
    }
  }

  if (text.startsWith('{')) {
    try {
      const obj = JSON.parse(text) as Record<string, unknown>;
      const rawUrl = String(obj.url ?? obj.baseUrl ?? obj.relayUrl ?? '').trim();
      const baseUrl = normalizeBaseUrl(rawUrl);
      if (!baseUrl) return null;
      const rawId = typeof obj.id === 'string' ? obj.id.trim() : '';
      const hostId = rawId && isValidPeerHostId(rawId) ? rawId : slugifyHostId(baseUrl);
      const label = (typeof obj.label === 'string' && obj.label.trim()) || humanizeHostId(hostId);
      const code = String(obj.code ?? obj.pairingCode ?? explicitPairingCode ?? '').trim();
      const token = String(obj.token ?? obj.secret ?? obj.launchToken ?? '').trim();
      const spkiPin = typeof obj.spkiPin === 'string' ? obj.spkiPin.trim() : undefined;
      if (code.length >= 4) {
        return { mode: 'relay', baseUrl, pairingCode: code, hostId, label, spkiPin };
      }
      if (token) {
        const mode: DshAuthMode = obj.mode === 'relay' ? 'relay' : 'direct';
        return { mode, baseUrl, token, hostId, label, spkiPin };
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
    return { mode: 'relay', baseUrl, pairingCode: explicitPairingCode.trim(), hostId, label };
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

export async function probeRelayHealth(
  relayUrl: string,
  timeoutMs = 8_000,
): Promise<{ ok: boolean; status: number }> {
  const cleanBase = normalizeBaseUrl(relayUrl);
  if (!cleanBase) return { ok: false, status: 0 };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${cleanBase}/relay/health`, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
    });
    return { ok: res.ok, status: res.status };
  } catch {
    return { ok: false, status: 0 };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Claim a one-time pairing code against DSH standard multi-host gateway (`POST /_gateway/pair`)
 * or `dsh-relay` (`POST /relay/pair`), automatically falling back when one path returns 404/405.
 */
export async function claimRelayPairingCode(
  relayUrl: string,
  code: string,
  timeoutMs = 12_000,
): Promise<RelayClaimResult> {
  const cleanBase = normalizeBaseUrl(relayUrl);
  if (!cleanBase) {
    return { ok: false, status: 0, message: 'Invalid relay URL' };
  }
  const candidatePaths = ['/_gateway/pair', '/relay/pair'];
  let lastFailure: RelayClaimResult = { ok: false, status: 0, message: 'Pairing failed' };

  for (let i = 0; i < candidatePaths.length; i++) {
    const p = candidatePaths[i];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${cleanBase}${p}`, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ code: code.trim() }),
        signal: controller.signal,
      });
      const text = await res.text();
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        // ignore non-json
      }
      if (res.ok) {
        const token = String(parsed.secret ?? parsed.token ?? parsed.bearer ?? '').trim();
        if (!token) {
          return { ok: false, status: res.status, message: 'Pairing response did not include a token/secret' };
        }
        return {
          ok: true,
          token,
          hostName: typeof parsed.hostName === 'string' ? parsed.hostName : undefined,
          spkiPin: typeof parsed.spkiPin === 'string' ? parsed.spkiPin : undefined,
        };
      }
      const msg =
        (typeof parsed.error === 'string' && parsed.error) ||
        (typeof parsed.message === 'string' && parsed.message) ||
        `Pairing failed (HTTP ${res.status})`;
      lastFailure = { ok: false, status: res.status, message: msg };
      // Try fallback path only if endpoint wasn't found / method not allowed
      if (res.status !== 404 && res.status !== 405 && res.status !== 401) {
        return lastFailure;
      }
      if (res.status === 401 && parsed.error === 'PAIRING_CODE_INVALID') {
        return { ok: false, status: 401, message: '配对码已过期或无效，请在电脑端刷新二维码' };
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
