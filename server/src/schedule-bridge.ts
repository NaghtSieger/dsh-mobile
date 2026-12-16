import type { AutomationTrigger, DshScheduleDelivery } from '../../shared/types.js';
import type { DshGatewayManager } from './dsh-gateway.js';
import type { RpcError, RpcResult } from './dsh-rpc-client.js';
import type { MobileStore } from './store.js';

type ScheduleEditOutcome =
  | { ok: true; trigger: AutomationTrigger | null }
  | { ok: false; error: RpcError };

type ScheduleRunOutcome =
  | { ok: true; trigger: AutomationTrigger | null; pending: boolean; result: unknown }
  | { ok: false; error: RpcError };

function mapDshScheduleTask(
  hostId: string,
  raw: Record<string, unknown>,
  workspaceById?: Map<string, string>,
): AutomationTrigger {
  const id = String(raw.id ?? '');
  const kind = typeof raw.kind === 'string' ? raw.kind : '';
  const status = typeof raw.status === 'string' ? raw.status : '';
  const active = status ? status === 'active' : raw.enabled !== false && !raw.paused;
  const target =
    raw.target && typeof raw.target === 'object' ? (raw.target as Record<string, unknown>) : undefined;
  const targetCreate =
    target?.create && typeof target.create === 'object'
      ? (target.create as Record<string, unknown>)
      : undefined;
  const lastDelivery =
    raw.lastDelivery && typeof raw.lastDelivery === 'object'
      ? (raw.lastDelivery as Record<string, unknown>)
      : undefined;

  let schedule = '';
  let timezone: string | undefined =
    typeof raw.timeZone === 'string'
      ? raw.timeZone
      : typeof raw.timezone === 'string'
        ? raw.timezone
        : undefined;
  let scheduleKind: 'cron' | 'once' = 'once';
  switch (kind) {
    case 'after':
    case 'at': {
      scheduleKind = 'once';
      schedule =
        typeof raw.scheduledAt === 'string'
          ? raw.scheduledAt
          : String(raw.cron ?? raw.schedule ?? raw.scheduledAt ?? '');
      break;
    }
    case 'every': {
      scheduleKind = 'cron';
      const secs = typeof raw.everySeconds === 'number' ? raw.everySeconds : undefined;
      schedule = secs !== undefined ? `every ${secs}s` : String(raw.schedule ?? '');
      break;
    }
    case 'daily': {
      scheduleKind = 'cron';
      const t = typeof raw.time === 'string' ? raw.time : '';
      if (!timezone) timezone = typeof raw.timezone === 'string' ? raw.timezone : undefined;
      schedule = t ? `daily ${t}` : String(raw.schedule ?? '');
      break;
    }
    case 'weekly': {
      scheduleKind = 'cron';
      const t = typeof raw.time === 'string' ? raw.time : '';
      const days = Array.isArray(raw.weekdays) ? raw.weekdays.map(String).join(',') : '';
      if (!timezone) timezone = typeof raw.timezone === 'string' ? raw.timezone : undefined;
      schedule = `weekly${days ? ` ${days}` : ''}${t ? ` ${t}` : ''}`.trim();
      break;
    }
    case 'cron': {
      scheduleKind = 'cron';
      schedule =
        typeof raw.expression === 'string'
          ? raw.expression
          : String(raw.cron ?? raw.schedule ?? '');
      break;
    }
    case 'rrule': {
      scheduleKind = 'cron';
      schedule = typeof raw.rrule === 'string' ? raw.rrule : String(raw.schedule ?? '');
      break;
    }
    default: {
      if (typeof raw.expression === 'string') schedule = raw.expression;
      else if (typeof raw.cron === 'string') schedule = raw.cron;
      else if (typeof raw.schedule === 'string') schedule = raw.schedule;
      else if (typeof raw.scheduledAt === 'string') schedule = raw.scheduledAt;
      if (typeof raw.cron === 'string' || typeof raw.expression === 'string') scheduleKind = 'cron';
      else scheduleKind = raw.scheduledAt ? 'once' : typeof raw.everySeconds === 'number' ? 'cron' : 'once';
      break;
    }
  }

  const sessionId =
    typeof target?.sessionId === 'string'
      ? target.sessionId
      : typeof raw.sessionId === 'string'
        ? raw.sessionId
        : undefined;
  const workspace =
    (typeof targetCreate?.cwd === 'string' && targetCreate.cwd) ||
    (typeof raw.cwd === 'string' && raw.cwd) ||
    (typeof raw.workspace === 'string' && raw.workspace) ||
    (sessionId && workspaceById?.get(sessionId)) ||
    '';
  const lastDeliveryAt =
    lastDelivery && typeof lastDelivery.deliveredAt === 'string'
      ? lastDelivery.deliveredAt
      : undefined;
  const lastTargetSessionId =
    lastDelivery && typeof lastDelivery.targetSessionId === 'string'
      ? lastDelivery.targetSessionId
      : undefined;
  const lastStatus: AutomationTrigger['lastStatus'] =
    raw.executionActive === true
      ? 'running'
      : lastDeliveryAt
        ? 'ok'
        : undefined;
  const scheduledAt = typeof raw.scheduledAt === 'string' ? raw.scheduledAt : undefined;

  return {
    id,
    name: String(raw.title ?? raw.name ?? id),
    hostId,
    workspace,
    schedule,
    scheduleKind,
    ...(scheduledAt ? { runAt: scheduledAt } : {}),
    ...(timezone ? { timezone } : {}),
    prompt: String(raw.prompt ?? raw.message ?? ''),
    enabled: active,
    paused: status === 'paused' || raw.status === 'paused' || Boolean(raw.paused),
    ...(typeof raw.updatedAt === 'string' ? { updatedAt: raw.updatedAt } : {}),
    ...(sessionId ? { sessionId } : {}),
    source: 'dsh',
    ...(lastDeliveryAt ? { lastRunAt: lastDeliveryAt } : {}),
    ...(active && scheduledAt ? { nextRunAt: scheduledAt } : {}),
    ...(lastStatus ? { lastStatus } : {}),
    ...(lastTargetSessionId ? { lastSessionId: lastTargetSessionId } : {}),
    ...(typeof raw.lastError === 'string' ? { lastError: raw.lastError } : {}),
  };
}

function deriveTimingFromInput(input: CreateScheduleInput): Record<string, unknown> | undefined {
  if (input.timing && typeof input.timing === 'object' && !Array.isArray(input.timing)) {
    return input.timing as Record<string, unknown>;
  }
  const timeZone = input.timeZone || 'UTC';
  if (input.runAt) {
    return { kind: 'at', at: input.runAt };
  }
  const schedule = typeof input.schedule === 'string' ? input.schedule.trim() : '';
  if (!schedule) return undefined;
  if (input.scheduleKind === 'once') {
    if (/^\d{4}-\d{2}-\d{2}T/.test(schedule)) {
      return { kind: 'at', at: schedule };
    }
    return { kind: 'cron', cron: { expression: schedule, time_zone: timeZone } };
  }
  return { kind: 'cron', cron: { expression: schedule, time_zone: timeZone } };
}

export interface CreateScheduleInput {
  title?: string;
  name?: string;
  prompt: string;
  timing?: Record<string, unknown>;
  schedule?: string;
  scheduleKind?: 'cron' | 'once';
  runAt?: string;
  timeZone?: string;
  workspace?: string;
  target?: Record<string, unknown>;
  enabled?: boolean;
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
              if (row && typeof row === 'object') out.push(mapDshScheduleTask(host.id, row));
            }
            return;
          }
          const listRes = await rpc.callRequest<{ items?: Array<Record<string, unknown>> }>('schedule/list', {
            limit: 100,
            offset: 0,
          });
          if (listRes.ok && Array.isArray(listRes.value?.items)) {
            for (const row of listRes.value.items) {
              if (row && typeof row === 'object') out.push(mapDshScheduleTask(host.id, row));
            }
          }
        } catch {
          // host may not compose schedule plugin
        }
      }),
    );

    return out;
  }

  private async refreshTrigger(hostId: string, id: string): Promise<AutomationTrigger | null> {
    try {
      const rpc = await this.gateway.getRpcClient(hostId);
      const viewRes = await rpc.callRequest<Record<string, unknown>>('schedule/view', { id });
      if (
        viewRes.ok &&
        viewRes.value &&
        typeof viewRes.value === 'object' &&
        typeof viewRes.value.id === 'string' &&
        typeof viewRes.value.kind === 'string'
      ) {
        return mapDshScheduleTask(hostId, viewRes.value);
      }
      if (viewRes.ok && viewRes.value && typeof viewRes.value.code === 'string') {
        return null;
      }
    } catch {
      // fall back to catalog lookup
    }
    try {
      const rpc = await this.gateway.getRpcClient(hostId);
      const catRes = await rpc.callEmpty<Array<Record<string, unknown>>>('schedule/catalog');
      if (catRes.ok && Array.isArray(catRes.value)) {
        const found = catRes.value.find((row) => row && String(row.id ?? '') === id);
        if (found) return mapDshScheduleTask(hostId, found);
      }
    } catch {
      // ignore
    }
    return null;
  }

  async createSchedule(hostId: string, input: CreateScheduleInput): Promise<ScheduleEditOutcome> {
    const title = String(input.title ?? input.name ?? '').trim() || 'Scheduled Task';
    const prompt = String(input.prompt ?? '').trim();
    if (!prompt) {
      return {
        ok: false,
        error: { code: 'invalid-argument', message: 'Schedule prompt is required' },
      };
    }
    const timing = deriveTimingFromInput(input);
    if (!timing) {
      return {
        ok: false,
        error: { code: 'invalid-argument', message: 'Schedule timing is required' },
      };
    }
    let target: Record<string, unknown> | undefined;
    if (input.target && typeof input.target === 'object' && !Array.isArray(input.target)) {
      target = input.target;
    } else if (input.workspace) {
      target = { kind: 'new_once', create: { cwd: input.workspace } };
    }
    try {
      const rpc = await this.gateway.getRpcClient(hostId);
      const request: Record<string, unknown> = {
        title: title.slice(0, 120),
        prompt,
        timing,
        ...(target ? { target } : {}),
      };
      const res = await rpc.callRequest<Record<string, unknown>>('schedule/create', request);
      if (!res.ok) return { ok: false, error: res.error };
      const val = res.value && typeof res.value === 'object' ? res.value : null;
      let trigger: AutomationTrigger | null = null;
      if (val && typeof val.id === 'string' && typeof val.kind === 'string') {
        trigger = mapDshScheduleTask(hostId, val);
      } else if (val && typeof val.id === 'string') {
        trigger = await this.refreshTrigger(hostId, val.id);
      }
      return { ok: true, trigger };
    } catch (err) {
      return {
        ok: false,
        error: { code: 'transport', message: err instanceof Error ? err.message : String(err) },
      };
    }
  }

  async runSchedule(hostId: string, id: string): Promise<ScheduleRunOutcome> {
    try {
      const rpc = await this.gateway.getRpcClient(hostId);
      const res = await rpc.callRequest<Record<string, unknown>>('schedule/run', { id });
      if (!res.ok) return { ok: false, error: res.error };
      const val = res.value && typeof res.value === 'object' ? res.value : null;
      if (val && val.code === 'schedule_not_found') {
        return {
          ok: false,
          error: { code: 'schedule_not_found', message: `Schedule task not found: ${id}` },
        };
      }
      if (val && val.code === 'schedule_execution_pending') {
        return {
          ok: true,
          trigger: await this.refreshTrigger(hostId, id),
          pending: true,
          result: val,
        };
      }
      let trigger: AutomationTrigger | null = null;
      if (val && typeof val.id === 'string' && typeof val.kind === 'string') {
        trigger = mapDshScheduleTask(hostId, val);
      } else {
        trigger = await this.refreshTrigger(hostId, id);
      }
      return { ok: true, trigger, pending: false, result: val };
    } catch (err) {
      return {
        ok: false,
        error: { code: 'transport', message: err instanceof Error ? err.message : String(err) },
      };
    }
  }

  async editSchedule(
    hostId: string,
    req: {
      id: string;
      expectedUpdatedAt?: string;
      action?: 'update' | 'pause' | 'resume' | 'delete';
      patch?: Record<string, unknown>;
    },
  ): Promise<ScheduleEditOutcome> {
    const rpc = await this.gateway.getRpcClient(hostId);
    const action = req.action ?? 'update';
    const expectedPart =
      typeof req.expectedUpdatedAt === 'string' && req.expectedUpdatedAt
        ? { expectedUpdatedAt: req.expectedUpdatedAt }
        : {};

    if (action === 'delete') {
      const res = await rpc.callRequest<Record<string, unknown>>('schedule/edit', {
        id: req.id,
        action: 'delete',
        ...expectedPart,
      });
      if (!res.ok) return { ok: false, error: res.error };
      return { ok: true, trigger: null };
    }

    const patch: Record<string, unknown> = {};
    const src = req.patch && typeof req.patch === 'object' ? req.patch : {};
    if (typeof src.title === 'string') patch.title = src.title;
    else if (typeof src.name === 'string') patch.title = src.name;
    if (typeof src.prompt === 'string') patch.prompt = src.prompt;
    if (src.timing && typeof src.timing === 'object' && !Array.isArray(src.timing)) {
      patch.timing = src.timing;
    } else if (typeof src.schedule === 'string' || typeof src.runAt === 'string') {
      const derived = deriveTimingFromInput({
        prompt: typeof src.prompt === 'string' ? src.prompt : 'schedule',
        schedule: typeof src.schedule === 'string' ? src.schedule : undefined,
        scheduleKind: src.scheduleKind === 'once' ? 'once' : undefined,
        runAt: typeof src.runAt === 'string' ? src.runAt : undefined,
        timeZone: typeof src.timeZone === 'string' ? src.timeZone : typeof src.timezone === 'string' ? src.timezone : undefined,
      });
      if (derived) patch.timing = derived;
    }
    if (src.target && typeof src.target === 'object' && !Array.isArray(src.target)) {
      patch.target = src.target;
    }
    if (typeof src.active === 'boolean') patch.active = src.active;
    if (typeof src.enabled === 'boolean') patch.active = src.enabled;
    if (typeof src.paused === 'boolean') patch.active = !src.paused;
    if (action === 'pause') patch.active = false;
    if (action === 'resume') patch.active = true;

    if (Object.keys(patch).length === 0) {
      return {
        ok: false,
        error: { code: 'invalid-argument', message: 'Schedule update requires at least one patch field' },
      };
    }

    const res = await rpc.callRequest<Record<string, unknown>>('schedule/edit', {
      id: req.id,
      action: 'update',
      patch,
      ...expectedPart,
    });
    if (!res.ok) return { ok: false, error: res.error };
    const val = res.value && typeof res.value === 'object' ? res.value : null;
    if (val && typeof val.code === 'string') {
      if (val.code === 'schedule_conflict' || val.code === 'schedule_not_found') {
        return {
          ok: false,
          error: { code: val.code, message: `Schedule ${val.code.replace(/_/g, ' ')}` },
        };
      }
    }
    let trigger: AutomationTrigger | null = null;
    if (val && typeof val.id === 'string' && typeof val.kind === 'string') {
      trigger = mapDshScheduleTask(hostId, val);
    } else {
      trigger = await this.refreshTrigger(hostId, req.id);
    }
    return { ok: true, trigger };
  }

  async deleteSchedule(
    hostId: string,
    id: string,
    expectedUpdatedAt?: string,
  ): Promise<RpcResult<unknown>> {
    const res = await this.editSchedule(hostId, {
      id,
      action: 'delete',
      ...(expectedUpdatedAt ? { expectedUpdatedAt } : {}),
    });
    if (!res.ok) return { ok: false, error: res.error };
    return { ok: true, value: { deleted: true, id } };
  }

  async getScheduleHistory(
    hostId: string,
    id: string,
    before?: string,
  ): Promise<DshScheduleDelivery[]> {
    const rpc = await this.gateway.getRpcClient(hostId);
    const res = await rpc.callRequest<{
      records?: Array<Record<string, unknown>>;
      items?: Array<Record<string, unknown>>;
      deliveries?: Array<Record<string, unknown>>;
      code?: string;
    }>('schedule/history', {
      id,
      limit: 25,
      ...(before ? { before } : {}),
    });
    if (!res.ok || !res.value) return [];
    if (typeof res.value.code === 'string') return [];
    const rows = Array.isArray(res.value.records)
      ? res.value.records
      : Array.isArray(res.value.items)
        ? res.value.items
        : Array.isArray(res.value.deliveries)
          ? res.value.deliveries
          : [];
    return rows.map((r, i) => ({
      id: String(r.messageId ?? r.id ?? `del-${i}`),
      taskId: id,
      status: String(r.status ?? (r.error ? 'error' : 'ok')),
      startedAt: String(r.scheduledAt ?? r.startedAt ?? r.createdAt ?? new Date().toISOString()),
      finishedAt:
        typeof r.deliveredAt === 'string'
          ? r.deliveredAt
          : typeof r.finishedAt === 'string'
            ? r.finishedAt
            : undefined,
      sessionId:
        typeof r.targetSessionId === 'string'
          ? r.targetSessionId
          : typeof r.sessionId === 'string'
            ? r.sessionId
            : undefined,
      summary:
        typeof r.summary === 'string'
          ? r.summary
          : typeof r.prompt === 'string'
            ? r.prompt
            : undefined,
      error: typeof r.error === 'string' ? r.error : undefined,
    }));
  }
}
