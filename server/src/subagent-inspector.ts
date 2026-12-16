import crypto from 'node:crypto';
import type { SubagentNode, SubagentTreeState } from '../../shared/types.js';
import type { DshGatewayManager } from './dsh-gateway.js';
import { parseUnifiedSessionId } from './dsh-peer-ids.js';
import type { RpcResult } from './dsh-rpc-client.js';

export class SubagentInspector {
  constructor(private readonly gateway: DshGatewayManager) {}

  async listSessionSubagents(sessionId: string): Promise<SubagentTreeState> {
    const cached = this.gateway.getSessionSubagents(sessionId);
    const parsed = parseUnifiedSessionId(sessionId);
    if (!parsed) {
      return (
        cached ?? {
          active: false,
          sessionId,
          runningCount: 0,
          nodes: [],
          updatedAt: new Date().toISOString(),
        }
      );
    }

    try {
      const rpc = await this.gateway.getRpcClient(parsed.hostId);
      const res = await rpc.callRequest<{
        kind?: string;
        asOfSeq?: number;
        values?: Record<string, unknown>;
      }>('session/projections', { sessionId: parsed.rawId });

      if (res.ok && res.value) {
        const values = res.value.values ?? {};
        const rawCatalog = values.subagentCatalog;
        let catalogRows: Array<Record<string, unknown>> = [];
        if (Array.isArray(rawCatalog)) {
          catalogRows = rawCatalog.filter(
            (row): row is Record<string, unknown> => Boolean(row) && typeof row === 'object'
          );
        } else if (rawCatalog && typeof rawCatalog === 'object') {
          const cat = rawCatalog as Record<string, unknown>;
          if (Array.isArray(cat.entries)) catalogRows = cat.entries as Array<Record<string, unknown>>;
          else if (Array.isArray(cat.children)) catalogRows = cat.children as Array<Record<string, unknown>>;
        }

        const cachedNodeById = new Map<string, SubagentNode>();
        for (const node of cached?.nodes ?? []) {
          if (node.id) cachedNodeById.set(node.id, node);
          if (node.childSessionId) cachedNodeById.set(node.childSessionId, node);
        }
        const childRunningRawIds = new Set<string>();
        for (const sess of this.gateway.getSessions()) {
          if (sess.hostId !== parsed.hostId) continue;
          if (sess.status === 'running') {
            childRunningRawIds.add(sess.rawId);
            childRunningRawIds.add(sess.id);
          }
        }

        const nodes: SubagentNode[] = [];
        const seenIds = new Set<string>();
        for (let idx = 0; idx < catalogRows.length; idx++) {
          const row = catalogRows[idx]!;
          const id = String(row.id ?? row.childSessionId ?? row.childId ?? '').trim();
          if (!id || seenIds.has(id)) continue;
          seenIds.add(id);
          const cachedNode = cachedNodeById.get(id);
          const rawMode = typeof row.mode === 'string' ? row.mode : '';
          const mode: SubagentNode['mode'] =
            rawMode === 'one-shot' || rawMode === 'continuable' || rawMode === 'external' || rawMode === 'diagnostic'
              ? rawMode
              : 'continuable';
          const label = String(row.label ?? row.name ?? cachedNode?.name ?? id);
          const activity = typeof row.activity === 'string' ? row.activity : undefined;
          const running =
            activity === 'running' ||
            childRunningRawIds.has(id) ||
            cachedNode?.status === 'running';
          const createdAtRaw = row.createdAt ?? row.updatedAt;
          const updatedAt =
            typeof createdAtRaw === 'number'
              ? new Date(createdAtRaw).toISOString()
              : typeof createdAtRaw === 'string'
                ? createdAtRaw
                : cachedNode?.updatedAt;
          const status = running
            ? 'running'
            : cachedNode?.status === 'completed' || cachedNode?.status === 'failed'
              ? cachedNode.status
              : 'inactive';
          nodes.push({
            id,
            name: label,
            childSessionId: id,
            parentSessionId: parsed.rawId,
            mode,
            status,
            ...(typeof row.description === 'string'
              ? { description: row.description }
              : cachedNode?.description
                ? { description: cachedNode.description }
                : {}),
            ...(typeof row.model === 'string'
              ? { model: row.model }
              : cachedNode?.model
                ? { model: cachedNode.model }
                : {}),
            ...(typeof row.provider === 'string'
              ? { provider: row.provider }
              : cachedNode?.provider
                ? { provider: cachedNode.provider }
                : {}),
            ...(typeof row.reasoningEffort === 'string'
              ? { reasoningEffort: row.reasoningEffort }
              : cachedNode?.reasoningEffort
                ? { reasoningEffort: cachedNode.reasoningEffort }
                : {}),
            ...(updatedAt ? { updatedAt } : {}),
          });
        }
        // Merge cached gateway tree entries that the projection has not listed yet.
        for (const node of cached?.nodes ?? []) {
          const id = node.id || node.childSessionId;
          if (!id || seenIds.has(id)) continue;
          seenIds.add(id);
          const running = node.status === 'running' || childRunningRawIds.has(id);
          nodes.push({
            ...node,
            parentSessionId: node.parentSessionId ?? parsed.rawId,
            status: running ? 'running' : node.status,
          });
        }
        return {
          active: nodes.length > 0,
          sessionId,
          runningCount: nodes.filter((n) => n.status === 'running').length,
          concurrencyLimit: cached?.concurrencyLimit,
          nodes,
          updatedAt: new Date().toISOString(),
        };
      }
    } catch {
      // Fall back to live projection cache (DSH 0.1.7+ delivers membership via subagentCatalog projection)
    }

    return (
      cached ?? {
        active: false,
        sessionId,
        runningCount: 0,
        nodes: [],
        updatedAt: new Date().toISOString(),
      }
    );
  }

  async promptSubagent(
    sessionId: string,
    childSessionId: string,
    message: string,
  ): Promise<RpcResult<unknown>> {
    const parsed = parseUnifiedSessionId(sessionId);
    if (!parsed) return { ok: false, error: { code: 'invalid-argument', message: 'Invalid sessionId' } };
    const rpc = await this.gateway.getRpcClient(parsed.hostId);
    const baseRequest = {
      requestId: crypto.randomUUID(),
      childSessionId,
      delivery: 'queue',
      content: [{ type: 'text', text: message }],
    };
    const first = await rpc.callRequest('subagents/prompt', {
      ...baseRequest,
      mode: 'continuable',
    });
    if (first.ok) return first;
    // Some DSH protocol versions reject the extra legacy `mode` key under strict decoding;
    // retry once with the exact protocol payload before surfacing the error.
    if (
      first.error.code === 'invalid-argument' ||
      first.error.code === 'bad-request' ||
      first.error.code === 'gateway/bad-request' ||
      /mode|additional|unexpected|strict|validation/i.test(first.error.message)
    ) {
      const retry = await rpc.callRequest('subagents/prompt', baseRequest);
      if (retry.ok) return retry;
    }
    return first;
  }

  async sendSubagentMessage(
    sessionId: string,
    childSessionId: string,
    message: string,
  ): Promise<RpcResult<unknown>> {
    return this.promptSubagent(sessionId, childSessionId, message);
  }

  async interruptSubagent(sessionId: string, childSessionId: string): Promise<RpcResult<unknown>> {
    const parsed = parseUnifiedSessionId(sessionId);
    if (!parsed) return { ok: false, error: { code: 'invalid-argument', message: 'Invalid sessionId' } };
    const rpc = await this.gateway.getRpcClient(parsed.hostId);
    const modern = await rpc.call('subagents/interruptByUser', { childSessionId });
    if (modern.ok || modern.error.code !== 'capability-unavailable') return modern;
    return rpc.call('subagents/interruptByParent', {
      childSessionId,
      parentSessionId: parsed.rawId,
      mode: 'continuable',
    });
  }

  async selectSubagentModel(
    sessionId: string,
    childSessionId: string,
    provider: string,
    model: string,
    reasoningEffort?: string,
  ): Promise<RpcResult<unknown>> {
    const parsed = parseUnifiedSessionId(sessionId);
    if (!parsed) return { ok: false, error: { code: 'invalid-argument', message: 'Invalid sessionId' } };
    const rpc = await this.gateway.getRpcClient(parsed.hostId);
    return rpc.callRequest('subagents/selectModelByUser', {
      childSessionId,
      provider,
      model,
      ...(reasoningEffort ? { reasoningEffort } : {}),
    });
  }
}
