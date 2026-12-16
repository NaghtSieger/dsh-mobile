import type { ChatMessage, SessionSearchMatch, UnifiedSession } from '../../shared/types.js';
import type { DshGatewayManager } from './dsh-gateway.js';
import { makeUnifiedSessionId } from './dsh-peer-ids.js';
import type { MobileStore } from './store.js';

export class DshSessionSync {
  constructor(
    private readonly store: MobileStore,
    private readonly gateway: DshGatewayManager,
  ) {}

  async refreshAllHosts(): Promise<UnifiedSession[]> {
    const hosts = this.store.getHosts();
    await Promise.all(
      hosts.map(async (host) => {
        if (!host.dshUrl) return;
        try {
          await this.gateway.probeAndConnectHost(host);
          if (this.gateway.isHostConnected(host.id)) {
            await this.gateway.refreshHostSessions(host.id);
          }
        } catch {
          // Host offline or unauthenticated; status already recorded on gateway
        }
      }),
    );
    return this.gateway.getSessions();
  }

  async refreshHost(hostId: string): Promise<UnifiedSession[]> {
    const host = this.store.getHost(hostId);
    if (!host) return [];
    await this.gateway.probeAndConnectHost(host);
    if (this.gateway.isHostConnected(hostId)) {
      return this.gateway.refreshHostSessions(hostId);
    }
    return this.gateway.getSessions().filter((s) => s.hostId === hostId);
  }

  async getSessionMessagesPage(
    sessionId: string,
    opts?: { beforeSeq?: number; limit?: number },
  ): Promise<{ messages: ChatMessage[]; hasMore: boolean; nextBeforeSeq?: number }> {
    await this.gateway.followSession(sessionId).catch(() => undefined);
    return this.gateway.loadSessionHistoryPage(sessionId, opts);
  }

  async searchSessions(query: string, hostId?: string, limit = 40): Promise<SessionSearchMatch[]> {
    const q = query.trim();
    if (!q) return [];
    const targetHosts = hostId
      ? this.store.getHosts().filter((h) => h.id === hostId)
      : this.store.getHosts();

    const results: SessionSearchMatch[] = [];
    await Promise.all(
      targetHosts.map(async (host) => {
        if (!this.gateway.isHostConnected(host.id)) return;
        try {
          const rpc = await this.gateway.getRpcClient(host.id);
          const res = await rpc.callRequest<{ hits?: unknown[]; items?: unknown[]; matches?: unknown[] }>(
            'session/search',
            { query: q },
          );
          if (!res.ok) return;
          const rows = Array.isArray(res.value?.hits)
            ? res.value.hits
            : Array.isArray(res.value?.matches)
              ? res.value.matches
              : Array.isArray(res.value?.items)
                ? res.value.items
                : [];
          for (const raw of rows) {
            if (!raw || typeof raw !== 'object') continue;
            const r = raw as Record<string, unknown>;
            const rawId = String(r.sessionId ?? r.id ?? '');
            if (!rawId) continue;
            const sid = makeUnifiedSessionId(host.id, rawId);
            const sess = this.gateway.getSession(sid);
            results.push({
              sessionId: sid,
              rawId,
              hostId: host.id,
              title: String(r.title ?? sess?.title ?? 'Untitled Session'),
              workspace: String(r.cwd ?? sess?.workspace ?? ''),
              snippet: String(r.snippet ?? r.excerpt ?? r.text ?? ''),
              matchedIn:
                r.matchedIn === 'title' || r.matchedIn === 'user' || r.matchedIn === 'assistant'
                  ? r.matchedIn
                  : 'assistant',
              stepIndex: typeof r.seq === 'number' ? r.seq : undefined,
              updatedAt:
                typeof r.updatedAt === 'number'
                  ? new Date(r.updatedAt).toISOString()
                  : sess?.updatedAt || new Date().toISOString(),
            });
          }
        } catch {
          // ignore per-host search errors
        }
      }),
    );

    // Also include local in-memory title/workspace matches as instant fallback
    const lowerQ = q.toLowerCase();
    const seen = new Set(results.map((r) => `${r.sessionId}:${r.stepIndex ?? ''}`));
    for (const sess of this.gateway.getSessions()) {
      if (hostId && sess.hostId !== hostId) continue;
      if (
        sess.title.toLowerCase().includes(lowerQ) ||
        sess.workspace.toLowerCase().includes(lowerQ)
      ) {
        const key = `${sess.id}:`;
        if (!seen.has(key)) {
          seen.add(key);
          results.push({
            sessionId: sess.id,
            rawId: sess.rawId,
            hostId: sess.hostId,
            title: sess.title,
            workspace: sess.workspace,
            snippet: sess.title,
            matchedIn: sess.title.toLowerCase().includes(lowerQ) ? 'title' : 'workspace',
            updatedAt: sess.updatedAt,
          });
        }
      }
    }

    return results
      .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
      .slice(0, limit);
  }
}
