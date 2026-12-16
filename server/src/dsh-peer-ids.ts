const PEER_HOST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

const SCALAR_ID_KEYS = new Set([
  'sessionId',
  'agentId',
  'parentSessionId',
  'childSessionId',
  'childId',
  'workspaceId',
  'beforeWorkspaceId',
  'beforeSessionId',
  'workspaceFileScopeId',
]);

const ARRAY_ID_KEYS = new Set([
  'sessionIds',
  'workspaceIds',
  'archivedSessionIds',
  'pinnedSessionIds',
  'involvedSessionIds',
  'pins',
]);

/**
 * `$events` emit notifications whose first positional argument is a session id.
 * The host forwards its listener's own argument list, so the composite id is not carried in a
 * named field for these frames (`args: ["<rawId>__<hostId>", running]`).
 */
const SESSION_FIRST_ARG_EVENTS = new Set([
  'api-session/removed',
  'api-session/status',
  'api-session/activity',
  'api-session/error',
]);

export function isValidPeerHostId(hostId: string): boolean {
  return PEER_HOST_ID_RE.test(hostId) && !hostId.includes('__');
}

function decodeBase64UrlUtf8(input: string): string | null {
  try {
    const padded = input.replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (padded.length % 4)) % 4;
    return Buffer.from(padded + '='.repeat(padLen), 'base64').toString('utf8');
  } catch {
    return null;
  }
}

/** Encode a DSH PeerMesh composite ID (`<rawId>__<hostId>`), idempotent if already encoded. */
export function encodePeerCompositeId(hostId: string, rawId: string): string {
  if (!rawId || !isValidPeerHostId(hostId)) return rawId;
  const existing = decodePeerCompositeId(rawId);
  if (existing && existing.hostId === hostId) return rawId;
  if (rawId.includes('__') || rawId.startsWith('rh1.')) return rawId;
  return `${rawId}__${hostId}`;
}

/**
 * Decode a composite peer ID in `__`, `rh1.<b64>.<b64>`, or `@` form.
 * Returns `{ hostId, rawId }` or null if plain local ID.
 */
export function decodePeerCompositeId(value: string): { hostId: string; rawId: string } | null {
  if (!value) return null;
  if (value.startsWith('rh1.')) {
    const secondDot = value.indexOf('.', 4);
    if (secondDot <= 4 || secondDot >= value.length - 1 || value.indexOf('.', secondDot + 1) !== -1) {
      return null;
    }
    const hostId = decodeBase64UrlUtf8(value.slice(4, secondDot));
    const rawId = decodeBase64UrlUtf8(value.slice(secondDot + 1));
    if (!hostId || !rawId || !isValidPeerHostId(hostId)) return null;
    return { hostId, rawId };
  }
  const dunder = value.indexOf('__');
  if (dunder > 0 && dunder < value.length - 2 && value.indexOf('__', dunder + 2) === -1) {
    const rawId = value.slice(0, dunder);
    const hostId = value.slice(dunder + 2);
    if (isValidPeerHostId(hostId) && !rawId.startsWith('rh1.')) {
      return { hostId, rawId };
    }
  }
  const at = value.indexOf('@');
  if (at > 0 && at < value.length - 1 && value.indexOf('@', at + 1) === -1) {
    const rawId = value.slice(0, at);
    const hostId = value.slice(at + 1);
    if (isValidPeerHostId(hostId) && !rawId.startsWith('rh1.')) {
      return { hostId, rawId };
    }
  }
  return null;
}

/** Walk a JSON payload and return the first composite peer hostId found in known ID fields. */
export function extractPeerHostIdFromPayload(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  if (Array.isArray(payload)) {
    for (const item of payload) {
      const found = extractPeerHostIdFromPayload(item);
      if (found) return found;
    }
    return null;
  }
  const record = payload as Record<string, unknown>;
  // `$events` emit frames carry positional args: the first argument is the session id for the
  // `api-session/*` notifications.
  if (
    typeof record.event === 'string' &&
    SESSION_FIRST_ARG_EVENTS.has(record.event) &&
    Array.isArray(record.args) &&
    typeof record.args[0] === 'string'
  ) {
    const decoded = decodePeerCompositeId(record.args[0]);
    if (decoded) return decoded.hostId;
  }
  for (const [key, value] of Object.entries(record)) {
    if (SCALAR_ID_KEYS.has(key) && typeof value === 'string') {
      const decoded = decodePeerCompositeId(value);
      if (decoded) return decoded.hostId;
    } else if (ARRAY_ID_KEYS.has(key) && Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string') {
          const decoded = decodePeerCompositeId(item);
          if (decoded) return decoded.hostId;
        }
      }
    }
  }
  for (const value of Object.values(record)) {
    if (value && typeof value === 'object') {
      const found = extractPeerHostIdFromPayload(value);
      if (found) return found;
    }
  }
  return null;
}

export function makeUnifiedSessionId(hostId: string, rawId: string): string {
  return `dsh:${hostId}:${rawId}`;
}

export function parseUnifiedSessionId(sessionId: string): { hostId: string; rawId: string } | null {
  if (sessionId.startsWith('dsh:')) {
    const rest = sessionId.slice(4);
    const idx = rest.indexOf(':');
    if (idx <= 0 || idx >= rest.length - 1) return null;
    return { hostId: rest.slice(0, idx), rawId: rest.slice(idx + 1) };
  }
  return null;
}
