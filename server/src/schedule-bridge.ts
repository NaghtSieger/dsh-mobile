import type { AutomationTrigger, DshScheduleDelivery } from '../../shared/types.js';
import type { DshGatewayManager } from './dsh-gateway.js';
import type { RpcResult } from './dsh-rpc-client.js';
import type { MobileStore } from './store.js';

function mapDshScheduleTask(hostId: string, raw: Record<string, unknown>): AutomationTrigger {
  const id = String(raw.id ?? '');
  const active = raw.status ? String(raw.status) === 'active' : raw.enabled !== false && !raw.paused;
  return {
    id,
    name: String(raw.title ?? raw.name ?? id),
    hostId,
    workspace: String(raw.cwd ?? raw.workspace ?? ''),
    schedule: String(raw.cron ?? raw.schedule ?? raw.scheduledAt ?? ''),
    scheduleKind: raw.cron ? 'cron' : 'once',
    runAt: typeof raw.scheduledAt === 'string' ? raw.scheduledAt : undefined,
    timezone: typeof raw.timezone === 'string' ? raw.timezone : undefined,
    prompt: String(raw.prompt ?? raw.message ?? ''),
    enabled: active,
    paused: Boolean(raw.paused || raw.status === 'paused'),
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : undefined,
    sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : undefined,
    source: 'dsh',
    lastRunAt: typeof raw.lastRunAt === 'string' ? raw.lastRunAt : undefined,
    nextRunAt: typeof raw.nextRunAt === 'string' ? raw.nextRunAt : undefined,
    lastStatus:
      raw.lastStatus === 'ok' || raw.lastStatus === 'error' || raw.lastStatus === 'running'
        ? raw.lastStatus
        : undefined,
  };
}

export class DshScheduleBridge {
  constructor(
    private readonly store: MobileStore,
    private readonly gateway: DshGatewayManager,
  ) {}

  async listTriggers(hostId?: string): Promise<AutomationTrigger[]> {
    const hosts = hostId
      ? this.store.getHosts().filter((h) => h.id === hostId)
      : this.store.getHosts();
    const out: AutomationTrigger[] = [];

    await Promise.all(
      hosts.map(async (host) => {
        if (!this.gateway.isHostConnected(host.id)) return;
        try {
          const rpc = await this.gateway.getRpcClient(host.id);
          const catRes = await rpc.callEmpty<Array<Record<string, unknown>>>('schedule/catalog');
          if (catRes.ok && Array.isArray(catRes.value)) {
            for (const row of catRes.value) {
              out.push(mapDshScheduleTask(host.id, row));
            }
            return;
          }
          const listRes = await rpc.callRequest<{ items?: Array<Record<string, unknown>> }>('schedule/list', {
            limit: 100,
            offset: 0,
          });
          if (listRes.ok && Array.isArray(listRes.value?.items)) {
            for (const row of listRes.value.items) {
              out.push(mapDshScheduleTask(host.id, row));
            }
          }
        } catch {
          // host may not compose schedule plugin
        }
      }),
    );

    return out;
  }

  async editSchedule(
    hostId: string,
    req: {
      id: string;
      expectedUpdatedAt?: string;
      action?: 'update' | 'pause' | 'resume' | 'delete';
      patch?: Record<string, unknown>;
    },
  ): Promise<RpcResult<unknown>> {
    const rpc = await this.gateway.getRpcClient(hostId);
    return rpc.callRequest('schedule/edit', {
      id: req.id,
      ...(req.expectedUpdatedAt ? { expectedUpdatedAt: req.expectedUpdatedAt } : {}),
      ...(req.action ? { action: req.action } : {}),
      ...(req.patch ? { patch: req.patch } : {}),
    });
  }

  async getScheduleHistory(
    hostId: string,
    id: string,
    before?: string,
  ): Promise<DshScheduleDelivery[]> {
    const rpc = await this.gateway.getRpcClient(hostId);
    const res = await rpc.callRequest<{
      items?: Array<Record<string, unknown>>;
      deliveries?: Array<Record<string, unknown>>;
    }>('schedule/history', {
      id,
      limit: 25,
      ...(before ? { before } : {}),
    });
    if (!res.ok) return [];
    const rows = Array.isArray(res.value?.items)
      ? res.value.items
      : Array.isArray(res.value?.deliveries)
        ? res.value.deliveries
        : [];
    return rows.map((r, i) => ({
      id: String(r.id ?? `del-${i}`),
      taskId: id,
      status: String(r.status ?? 'ok'),
      startedAt: String(r.startedAt ?? r.createdAt ?? new Date().toISOString()),
      finishedAt: typeof r.finishedAt === 'string' ? r.finishedAt : undefined,
      sessionId: typeof r.sessionId === 'string' ? r.sessionId : undefined,
      summary: typeof r.summary === 'string' ? r.summary : undefined,
      error: typeof r.error === 'string' ? r.error : undefined,
    }));
  }
}
