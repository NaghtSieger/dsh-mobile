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
      const res = await rpc.call<{
        entries?: Array<Record<string, unknown>>;
        children?: Array<Record<string, unknown>>;
        limit?: number;
      }>('subagents/list', { parentSessionId: parsed.rawId });

      if (res.ok) {
        const rows = Array.isArray(res.value?.entries)
          ? res.value.entries
          : Array.isArray(res.value?.children)
            ? res.value.children
            : [];
        const nodes: SubagentNode[] = rows.map((row, idx) => ({
          id: String(row.childSessionId ?? row.id ?? row.name ?? `sub-${idx}`),
          name: String(row.name ?? row.label ?? row.childSessionId ?? `subagent-${idx + 1}`),
          childSessionId: typeof row.childSessionId === 'string' ? row.childSessionId : undefined,
          parentSessionId: parsed.rawId,
          mode: (typeof row.mode === 'string' ? row.mode : 'continuable') as SubagentNode['mode'],
          status: String(row.status ?? (row.running ? 'running' : 'inactive')),
          description: typeof row.description === 'string' ? row.description : undefined,
          model: typeof row.model === 'string' ? row.model : undefined,
          provider: typeof row.provider === 'string' ? row.provider : undefined,
          reasoningEffort: typeof row.reasoningEffort === 'string' ? row.reasoningEffort : undefined,
          updatedAt:
            typeof row.updatedAt === 'number'
              ? new Date(row.updatedAt).toISOString()
              : typeof row.updatedAt === 'string'
                ? row.updatedAt
                : undefined,
        }));
        return {
          active: nodes.length > 0,
          sessionId,
          runningCount: nodes.filter((n) => n.status === 'running').length,
          concurrencyLimit: typeof res.value?.limit === 'number' ? res.value.limit : cached?.concurrencyLimit,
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
    return rpc.callRequest('subagents/prompt', {
      parentSessionId: parsed.rawId,
      childSessionId,
      content: [{ type: 'text', text: message }],
    });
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
