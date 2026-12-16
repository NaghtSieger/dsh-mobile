import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AccountInfo,
  AgentPresetDocument,
  AgentPresetEntry,
  CredentialSlotInfo,
  DshSettingsNamespaceView,
  HostConfig,
  LlmDiscoveredModel,
  LlmProviderInfo,
  MarketplaceCatalogResult,
  MarketplaceEntry,
  McpServerInfo,
  ModelInfo,
  PermissionPresetOption,
  PluginInfo,
  QuotaEntry,
  SlashCommandItem,
  SshConfigHostEntry,
  UsageInfo,
} from '../../shared/types.js';
import type { DshGatewayManager } from './dsh-gateway.js';
import type { RpcResult } from './dsh-rpc-client.js';

export const BUILTIN_SLASH_COMMANDS: SlashCommandItem[] = [
  { name: '/goal', description: '创建、查看或管理当前会话目标', source: 'builtin' },
  { name: '/plan', description: '进入或退出计划模式', source: 'builtin' },
  { name: '/compact', description: '压缩当前对话上下文', source: 'builtin' },
  { name: '/model', description: '切换会话模型与思考强度', source: 'builtin' },
  { name: '/preset', description: '切换会话 Agent Preset', source: 'builtin' },
  { name: '/clear', description: '清空或新建对话', source: 'builtin' },
  { name: '/subagents', description: '查看或引导子代理', source: 'builtin' },
];

export function parseSshConfigHostsFromDisk(homeDir = os.homedir()): SshConfigHostEntry[] {
  const sshConfigPath = path.join(homeDir, '.ssh', 'config');
  if (!fs.existsSync(sshConfigPath)) return [];
  try {
    const raw = fs.readFileSync(sshConfigPath, 'utf8');
    const entries: SshConfigHostEntry[] = [];
    let current: SshConfigHostEntry | null = null;
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.replace(/#.*$/, '').trim();
      if (!line) continue;
      const m = line.match(/^(\S+)\s+(.+)$/);
      if (!m) continue;
      const key = m[1].toLowerCase();
      const val = m[2].trim();
      if (key === 'host') {
        const aliases = val.split(/\s+/).filter((a) => a && !a.includes('*') && !a.includes('?'));
        if (aliases.length > 0) {
          current = { alias: aliases[0], sourceFile: sshConfigPath };
          entries.push(current);
        } else {
          current = null;
        }
      } else if (current) {
        if (key === 'hostname') current.hostname = val;
        else if (key === 'user') current.user = val;
        else if (key === 'port') {
          const p = Number.parseInt(val, 10);
          if (Number.isFinite(p)) current.port = p;
        } else if (key === 'identityfile') current.identityFile = val;
      }
    }
    return entries;
  } catch {
    return [];
  }
}

export class DshHostInspector {
  private readonly modelCache = new Map<string, ModelInfo[]>();
  private readonly pluginCache = new Map<string, PluginInfo[]>();
  private readonly usageCache = new Map<string, UsageInfo>();
  private readonly presetCache = new Map<string, AgentPresetEntry[]>();
  private readonly permPresetCache = new Map<string, PermissionPresetOption[]>();

  constructor(private readonly gateway: DshGatewayManager) {}

  getCachedModels(hostId?: string): ModelInfo[] {
    if (hostId) return this.modelCache.get(hostId) ?? [];
    for (const list of this.modelCache.values()) {
      if (list.length > 0) return list;
    }
    return [];
  }

  getCachedPlugins(hostId?: string): PluginInfo[] {
    if (hostId) return this.pluginCache.get(hostId) ?? [];
    for (const list of this.pluginCache.values()) {
      if (list.length > 0) return list;
    }
    return [];
  }

  getCachedUsage(hostId?: string): UsageInfo | null {
    if (hostId) return this.usageCache.get(hostId) ?? null;
    for (const u of this.usageCache.values()) return u;
    return null;
  }

  getCachedAgentPresets(hostId?: string): AgentPresetEntry[] {
    if (hostId) return this.presetCache.get(hostId) ?? [];
    for (const list of this.presetCache.values()) {
      if (list.length > 0) return list;
    }
    return [];
  }

  getCachedPermissionPresets(hostId?: string): PermissionPresetOption[] {
    if (hostId) return this.permPresetCache.get(hostId) ?? [];
    for (const list of this.permPresetCache.values()) {
      if (list.length > 0) return list;
    }
    return [];
  }

  async getModels(host: HostConfig): Promise<ModelInfo[]> {
    try {
      const rpc = await this.gateway.getRpcClient(host.id);
      type ModelCatalogResp = {
        default?: { provider?: string; model?: string; reasoningEffort?: string };
        routableProviders?: string[];
        groups?: Array<{
          id: string;
          name: string;
          models?: Array<{
            id: string;
            name?: string;
            description?: string;
            reasoning?: {
              efforts?: Array<{ id: string; name?: string }>;
              defaultEffort?: string;
            };
          }>;
        }>;
      };
      let res = await rpc.callEmpty<ModelCatalogResp>('models/catalog');
      if (!res.ok) {
        res = await rpc.callEmpty<ModelCatalogResp>('session/modelCatalog');
      }
      if (!res.ok) return this.modelCache.get(host.id) ?? [];

      const routableSet = Array.isArray(res.value.routableProviders)
        ? new Set(res.value.routableProviders)
        : null;

      const out: ModelInfo[] = [];
      for (const group of res.value.groups ?? []) {
        const groupRoutable = routableSet ? routableSet.has(group.id) : true;
        for (const m of group.models ?? []) {
          const efforts = (m.reasoning?.efforts ?? []).map((e) => e.id).filter(Boolean);
          out.push({
            id: `${group.id}/${m.id}`,
            baseId: m.id,
            name: m.name || m.id,
            provider: group.id,
            providerName: group.name || group.id,
            family: group.name || group.id,
            defaultEffort: m.reasoning?.defaultEffort,
            availableEfforts: efforts.length > 0 ? efforts : undefined,
            remoteAvailable: groupRoutable,
            source: 'dsh',
          });
        }
      }
      this.modelCache.set(host.id, out);
      return out;
    } catch {
      return this.modelCache.get(host.id) ?? [];
    }
  }

  async listProviders(host: HostConfig): Promise<LlmProviderInfo[]> {
    const rpc = await this.gateway.getRpcClient(host.id);
    const [liveRes, cfgRes] = await Promise.all([
      rpc.callEmpty<Array<Record<string, unknown>>>('llm/listProviders'),
      rpc.callEmpty<Array<Record<string, unknown>>>('llm/listConfigurableProviders'),
    ]);

    const byId = new Map<string, LlmProviderInfo>();
    if (liveRes.ok && Array.isArray(liveRes.value)) {
      for (const p of liveRes.value) {
        const id = String(p.id ?? '');
        if (!id) continue;
        byId.set(id, {
          id,
          name: String(p.name ?? id),
          kind: typeof p.kind === 'string' ? p.kind : undefined,
          routable: Boolean(p.routable ?? true),
          configured: true,
          modelsCount: Array.isArray(p.models) ? p.models.length : typeof p.modelsCount === 'number' ? p.modelsCount : undefined,
          error: typeof p.error === 'string' ? p.error : undefined,
        });
      }
    }
    if (cfgRes.ok && Array.isArray(cfgRes.value)) {
      for (const p of cfgRes.value) {
        const id = String(p.id ?? p.settingsNs ?? '');
        if (!id) continue;
        const existing = byId.get(id);
        byId.set(id, {
          ...existing,
          id,
          name: String(p.name ?? existing?.name ?? id),
          settingsNs: typeof p.settingsNs === 'string' ? p.settingsNs : existing?.settingsNs,
          credentialRefs: Array.isArray(p.credentialRefs)
            ? p.credentialRefs.map(String)
            : typeof p.credentialRef === 'string'
              ? [p.credentialRef]
              : existing?.credentialRefs,
          configured: existing?.configured ?? Boolean(p.configured),
          routable: existing?.routable ?? false,
        });
      }
    }
    return [...byId.values()];
  }

  async discoverModels(
    host: HostConfig,
    settingsNs: string,
    request: Record<string, unknown>,
  ): Promise<LlmDiscoveredModel[]> {
    const rpc = await this.gateway.getRpcClient(host.id);
    const res = await rpc.call<Array<Record<string, unknown>>>('llm/discoverModels', {
      settingsNs,
      request,
    });
    if (!res.ok || !Array.isArray(res.value)) return [];
    return res.value
      .map((m) => ({
        id: String(m.id ?? ''),
        name: typeof m.name === 'string' ? m.name : undefined,
        description: typeof m.description === 'string' ? m.description : undefined,
      }))
      .filter((m) => Boolean(m.id));
  }

  async getCredentials(host: HostConfig, refs: string[]): Promise<CredentialSlotInfo[]> {
    if (refs.length === 0) return [];
    const rpc = await this.gateway.getRpcClient(host.id);
    const res = await rpc.call<Record<string, Record<string, unknown>>>('credentials/describe', { refs });
    if (!res.ok || !res.value || typeof res.value !== 'object') return [];
    return refs.map((ref) => {
      const info = res.value[ref] ?? {};
      return {
        ref,
        configured: Boolean(info.configured ?? info.present ?? info.set),
        source: typeof info.source === 'string' ? info.source : undefined,
        label: typeof info.label === 'string' ? info.label : ref,
        updatedAt: typeof info.updatedAt === 'string' ? info.updatedAt : undefined,
      };
    });
  }

  async setCredential(host: HostConfig, ref: string, value: string): Promise<RpcResult<unknown>> {
    const rpc = await this.gateway.getRpcClient(host.id);
    return rpc.call('credentials/set', { ref, value });
  }

  async unsetCredential(host: HostConfig, ref: string): Promise<RpcResult<unknown>> {
    const rpc = await this.gateway.getRpcClient(host.id);
    return rpc.call('credentials/unset', { ref });
  }

  async getPlugins(host: HostConfig): Promise<PluginInfo[]> {
    try {
      const rpc = await this.gateway.getRpcClient(host.id);
      const [bundlesRes, managedRes, invRes] = await Promise.all([
        rpc.callEmpty<Array<Record<string, unknown>>>('pluginManager/listBundles'),
        rpc.callEmpty<Array<Record<string, unknown>>>('pluginManager/listPlugins'),
        rpc.callEmpty<{ entries?: Array<Record<string, unknown>> }>('pluginInventory/list'),
      ]);

      const byName = new Map<string, PluginInfo>();

      if (bundlesRes.ok && Array.isArray(bundlesRes.value)) {
        for (const b of bundlesRes.value) {
          const name = String(b.name ?? b.id ?? '');
          if (!name) continue;
          byName.set(name, {
            id: name,
            name,
            bundleName: name,
            displayName: typeof b.displayName === 'string' ? b.displayName : name,
            enabled: b.enabled !== false,
            version: typeof b.version === 'string' ? b.version : undefined,
            description: typeof b.description === 'string' ? b.description : undefined,
            source: typeof b.source === 'string' ? b.source : 'dsh-bundle',
            scope: b.builtin ? 'builtin' : 'global',
            isBuiltin: Boolean(b.builtin),
            updatable: Boolean(b.updatable ?? b.updateAvailable),
          });
        }
      }

      if (managedRes.ok && Array.isArray(managedRes.value)) {
        for (const p of managedRes.value) {
          const id = String(p.id ?? p.name ?? '');
          if (!id) continue;
          const existing = byName.get(id);
          byName.set(id, {
            ...existing,
            id,
            name: String(p.name ?? existing?.name ?? id),
            bundleName: typeof p.bundle === 'string' ? p.bundle : existing?.bundleName,
            displayName: typeof p.displayName === 'string' ? p.displayName : existing?.displayName ?? id,
            enabled: p.enabled !== false,
            version: typeof p.version === 'string' ? p.version : existing?.version,
            description: typeof p.description === 'string' ? p.description : existing?.description,
            scope: p.builtin ? 'builtin' : existing?.scope ?? 'global',
            isBuiltin: Boolean(p.builtin ?? existing?.isBuiltin),
          });
        }
      }

      if (invRes.ok && Array.isArray(invRes.value?.entries)) {
        for (const e of invRes.value.entries) {
          const name = String(e.name ?? e.id ?? '');
          if (!name) continue;
          const existing = byName.get(name);
          byName.set(name, {
            ...existing,
            id: existing?.id ?? name,
            name,
            displayName: existing?.displayName ?? (typeof e.displayName === 'string' ? e.displayName : name),
            enabled: existing?.enabled ?? e.fiberPhase !== 'stopped',
            fiberPhase: typeof e.fiberPhase === 'string' ? e.fiberPhase : undefined,
            version: existing?.version ?? (typeof e.version === 'string' ? e.version : undefined),
            description: existing?.description ?? (typeof e.description === 'string' ? e.description : undefined),
            scope: existing?.scope ?? 'global',
          });
        }
      }

      const list = [...byName.values()];
      this.pluginCache.set(host.id, list);
      return list;
    } catch {
      return this.pluginCache.get(host.id) ?? [];
    }
  }

  async inspectPlugin(host: HostConfig, spec: string, registry?: string): Promise<RpcResult<unknown>> {
    const rpc = await this.gateway.getRpcClient(host.id);
    return rpc.call('pluginManager/inspect', {
      spec,
      ...(registry ? { options: { registry } } : {}),
    });
  }

  /**
   * Install a plugin bundle, automatically handling DSH 0.2.1+ hot-reload `already-installed`
   * by removing the existing bundle first and re-installing.
   */
  async installOrReplacePlugin(
    host: HostConfig,
    spec: string,
    options: Record<string, unknown> = {},
    replaces?: string,
  ): Promise<RpcResult<Record<string, unknown>>> {
    const rpc = await this.gateway.getRpcClient(host.id);
    const first = await rpc.call<Record<string, unknown>>('pluginManager/installBundle', {
      spec,
      options,
    });
    const errCode = first.ok
      ? ((first.value?.error as Record<string, unknown> | undefined)?.code as string | undefined)
      : first.error.code;
    if (errCode !== 'already-installed' || !replaces) return first;

    const removed = await rpc.call<Record<string, unknown>>('pluginManager/removeBundle', { name: replaces });
    if (!removed.ok) return removed;
    const remErr = (removed.value?.error as Record<string, unknown> | undefined)?.code;
    if (remErr && remErr !== 'stop-profile') return removed;

    return rpc.call<Record<string, unknown>>('pluginManager/installBundle', { spec, options });
  }

  async waitForPluginInstall(host: HostConfig, requestId: string): Promise<RpcResult<unknown>> {
    const rpc = await this.gateway.getRpcClient(host.id);
    return rpc.call('pluginManager/waitForInstall', { requestId });
  }

  async cancelPluginInstall(host: HostConfig, requestId: string): Promise<RpcResult<unknown>> {
    const rpc = await this.gateway.getRpcClient(host.id);
    return rpc.call('pluginManager/cancelInstall', { requestId });
  }

  async setBundleEnabled(host: HostConfig, name: string, enabled: boolean): Promise<RpcResult<unknown>> {
    const rpc = await this.gateway.getRpcClient(host.id);
    const res = await rpc.call('pluginManager/setBundleEnabled', { name, enabled });
    if (!res.ok && res.error.code === 'capability-unavailable') {
      return rpc.call('pluginManager/setPluginEnabled', { id: name, enabled });
    }
    return res;
  }

  async removePluginBundle(host: HostConfig, name: string): Promise<RpcResult<unknown>> {
    const rpc = await this.gateway.getRpcClient(host.id);
    return rpc.call('pluginManager/removeBundle', { name });
  }

  async getMarketplaceCatalog(host: HostConfig, query = ''): Promise<MarketplaceCatalogResult> {
    const rpc = await this.gateway.getRpcClient(host.id);
    const [idxRes, searchRes] = await Promise.all([
      rpc.callEmpty<Array<Record<string, unknown>>>('pluginMarket/listIndexes'),
      rpc.call<{ items?: Array<Record<string, unknown>>; entries?: Array<Record<string, unknown>> }>(
        'pluginMarket/search',
        { query },
      ),
    ]);

    const installed = new Set((await this.getPlugins(host)).map((p) => p.name));
    const rawItems = searchRes.ok
      ? Array.isArray(searchRes.value?.items)
        ? searchRes.value.items
        : Array.isArray(searchRes.value?.entries)
          ? searchRes.value.entries
          : []
      : [];

    const entries: MarketplaceEntry[] = rawItems.map((item, idx) => {
      const name = String(item.name ?? item.spec ?? `plugin-${idx}`);
      return {
        id: String(item.id ?? name),
        slug: String(item.slug ?? name),
        marketplace: String(item.index ?? item.registry ?? 'dsh-market'),
        name,
        displayName: typeof item.displayName === 'string' ? item.displayName : name,
        kind: 'plugin',
        description: String(item.description ?? ''),
        author: typeof item.author === 'string' ? item.author : undefined,
        version: typeof item.version === 'string' ? item.version : undefined,
        installed: installed.has(name),
        tags: Array.isArray(item.tags) ? item.tags.map(String) : undefined,
      };
    });

    const linkedMarketplaces =
      idxRes.ok && Array.isArray(idxRes.value)
        ? idxRes.value.map((idxObj, i) => ({
            name: String(idxObj.name ?? `index-${i + 1}`),
            target: String(idxObj.url ?? idxObj.source ?? ''),
          }))
        : [];

    return {
      shelves: entries.length > 0 ? [{ id: 'all', name: 'DSH Plugin Market', entries, totalCount: entries.length }] : [],
      entries,
      linkedMarketplaces,
    };
  }

  async setMarketIndexes(host: HostConfig, indexes: unknown[]): Promise<RpcResult<unknown>> {
    const rpc = await this.gateway.getRpcClient(host.id);
    return rpc.call('pluginMarket/setIndexes', { indexes });
  }

  async getUsage(host: HostConfig): Promise<UsageInfo> {
    const rpc = await this.gateway.getRpcClient(host.id);
    const entries: QuotaEntry[] = [];
    const rosterRes = await rpc.callUnary<{
      accounts?: Array<{ provider: string; account: string; label?: string }>;
    }>('subscriptions-auth.status', {});

    if (rosterRes.ok && Array.isArray(rosterRes.value?.accounts)) {
      await Promise.all(
        rosterRes.value.accounts.slice(0, 6).map(async (acc) => {
          const qRes = await rpc.callUnary<Record<string, unknown>>('subscriptions-auth.usage', {
            provider: acc.provider,
            account: acc.account,
            force: false,
          });
          if (!qRes.ok || !qRes.value) return;
          const windows = Array.isArray(qRes.value.windows) ? qRes.value.windows : [];
          for (const wRaw of windows) {
            const w = (wRaw ?? {}) as Record<string, unknown>;
            const pct =
              typeof w.remainingPercent === 'number'
                ? w.remainingPercent
                : typeof w.usedPercent === 'number'
                  ? Math.max(0, 100 - w.usedPercent)
                  : 100;
            entries.push({
              group: `${acc.provider} (${acc.label || acc.account})`,
              window: String(w.name ?? w.window ?? 'quota'),
              remainingPercent: Math.round(pct),
              resetAt: typeof w.resetAt === 'string' ? w.resetAt : '',
            });
          }
        }),
      );
    }

    const info: UsageInfo = {
      hostId: host.id,
      entries,
      raw: JSON.stringify(entries),
      fetchedAt: new Date().toISOString(),
    };
    this.usageCache.set(host.id, info);
    return info;
  }

  async getAccountInfo(host: HostConfig): Promise<AccountInfo> {
    const rpc = await this.gateway.getRpcClient(host.id);
    const clientMeta = { app: 'dsh-mobile', version: '1.0.0' };
    const [stateRes, profileRes, balanceRes, tasksRes] = await Promise.all([
      rpc.callEmpty<Record<string, unknown>>('account/getState'),
      rpc.call<Record<string, unknown> | null>('account/getProfile', { client: clientMeta }),
      rpc.call<Record<string, unknown> | null>('account/getBalance', { client: clientMeta }),
      rpc.callEmpty<boolean>('account/hasRunningAccountTasks'),
    ]);

    const profile = (profileRes.ok && profileRes.value ? profileRes.value : {}) as Record<string, unknown>;
    const wallet = (balanceRes.ok && balanceRes.value ? balanceRes.value : {}) as Record<string, unknown>;
    const state = (stateRes.ok && stateRes.value ? stateRes.value : {}) as Record<string, unknown>;

    const balanceNum =
      typeof wallet.totalBalance === 'number'
        ? wallet.totalBalance
        : typeof wallet.balance === 'number'
          ? wallet.balance
          : undefined;

    return {
      signedIn: Boolean(state.signedIn ?? profile.email ?? profile.name),
      name: typeof profile.name === 'string' ? profile.name : undefined,
      email: typeof profile.email === 'string' ? profile.email : undefined,
      planName: typeof profile.tier === 'string' ? profile.tier : typeof profile.plan === 'string' ? profile.plan : 'DSH Account',
      balance: balanceNum,
      currency: typeof wallet.currency === 'string' ? wallet.currency : 'CNY',
      grantedBalance: typeof wallet.grantedBalance === 'number' ? wallet.grantedBalance : undefined,
      toppedUpBalance: typeof wallet.toppedUpBalance === 'number' ? wallet.toppedUpBalance : undefined,
      hasRunningTasks: tasksRes.ok ? Boolean(tasksRes.value) : false,
      walletEmpty: balanceNum !== undefined ? balanceNum <= 0 : false,
      source: 'dsh',
    };
  }

  async getSlashCommands(host: HostConfig, rawSessionId?: string): Promise<SlashCommandItem[]> {
    const merged = new Map<string, SlashCommandItem>();
    for (const b of BUILTIN_SLASH_COMMANDS) merged.set(b.name, b);

    if (!rawSessionId) return [...merged.values()];

    try {
      const rpc = await this.gateway.getRpcClient(host.id);
      const [cmdRes, skillRes] = await Promise.all([
        rpc.call<Array<Record<string, unknown>>>('commands/list', { agentId: rawSessionId }),
        rpc.callRequest<{ skills?: Array<Record<string, unknown>>; items?: Array<Record<string, unknown>> }>(
          'skills/list',
          { sessionId: rawSessionId },
        ),
      ]);

      if (cmdRes.ok && Array.isArray(cmdRes.value)) {
        for (const c of cmdRes.value) {
          const rawName = String(c.name ?? '').trim();
          if (!rawName) continue;
          const name = rawName.startsWith('/') ? rawName : `/${rawName}`;
          merged.set(name, {
            name,
            description: String(c.description ?? ''),
            inputHint: typeof c.argumentHint === 'string' ? c.argumentHint : undefined,
            source: 'dsh',
          });
        }
      }

      if (skillRes.ok) {
        const skills = Array.isArray(skillRes.value?.skills)
          ? skillRes.value.skills
          : Array.isArray(skillRes.value?.items)
            ? skillRes.value.items
            : [];
        for (const s of skills) {
          const rawName = String(s.name ?? '').trim();
          if (!rawName) continue;
          const name = rawName.startsWith('/') ? rawName : `/${rawName}`;
          if (!merged.has(name)) {
            merged.set(name, {
              name,
              description: String(s.description ?? 'Skill'),
              source: 'skill',
            });
          }
        }
      }
    } catch {
      // fall back to builtin commands
    }
    return [...merged.values()];
  }

  async getAgentPresets(host: HostConfig): Promise<AgentPresetEntry[]> {
    try {
      const rpc = await this.gateway.getRpcClient(host.id);
      const res = await rpc.callEmpty<{ items?: Array<Record<string, unknown>>; presets?: Array<Record<string, unknown>> }>(
        'agentPresets/list',
      );
      if (!res.ok) return this.presetCache.get(host.id) ?? [];
      const rows = Array.isArray(res.value?.items)
        ? res.value.items
        : Array.isArray(res.value?.presets)
          ? res.value.presets
          : [];
      const out: AgentPresetEntry[] = rows
        .map((r) => ({
          id: String(r.id ?? r.name ?? ''),
          name: String(r.name ?? r.id ?? ''),
          description: typeof r.description === 'string' ? r.description : undefined,
          trust: typeof r.trust === 'string' ? r.trust : undefined,
          builtin: Boolean(r.builtin),
          active: Boolean(r.active),
        }))
        .filter((x) => Boolean(x.id));
      this.presetCache.set(host.id, out);
      return out;
    } catch {
      return this.presetCache.get(host.id) ?? [];
    }
  }

  async readAgentPreset(host: HostConfig, presetId: string): Promise<AgentPresetDocument | null> {
    const rpc = await this.gateway.getRpcClient(host.id);
    const res = await rpc.call<Record<string, unknown>>('agentPresets/read', { agentPreset: presetId });
    if (!res.ok || !res.value) return null;
    return {
      id: presetId,
      name: String(res.value.name ?? presetId),
      description: typeof res.value.description === 'string' ? res.value.description : undefined,
      content: typeof res.value.content === 'string' ? res.value.content : JSON.stringify(res.value, null, 2),
      raw: res.value,
    };
  }

  async getPermissionPresets(host: HostConfig): Promise<PermissionPresetOption[]> {
    try {
      const rpc = await this.gateway.getRpcClient(host.id);
      const res = await rpc.callEmpty<{ presets?: Array<Record<string, unknown>>; options?: Array<Record<string, unknown>> }>(
        'permissionPresets/catalog',
      );
      if (!res.ok) return this.permPresetCache.get(host.id) ?? [];
      const rows = Array.isArray(res.value?.presets)
        ? res.value.presets
        : Array.isArray(res.value?.options)
          ? res.value.options
          : [];
      const out: PermissionPresetOption[] = rows
        .map((r) => ({
          id: String(r.id ?? r.name ?? ''),
          name: String(r.name ?? r.label ?? r.id ?? ''),
          description: typeof r.description === 'string' ? r.description : undefined,
          active: Boolean(r.active),
        }))
        .filter((x) => Boolean(x.id));
      this.permPresetCache.set(host.id, out);
      return out;
    } catch {
      return this.permPresetCache.get(host.id) ?? [];
    }
  }

  async getHostSettings(host: HostConfig): Promise<DshSettingsNamespaceView[]> {
    const rpc = await this.gateway.getRpcClient(host.id);
    const res = await rpc.callEmpty<{ namespaces?: Array<Record<string, unknown>> }>('settings/describe');
    if (!res.ok || !Array.isArray(res.value?.namespaces)) return [];
    return res.value.namespaces.map((ns) => ({
      ns: String(ns.ns ?? ns.id ?? ''),
      title: typeof ns.title === 'string' ? ns.title : undefined,
      description: typeof ns.description === 'string' ? ns.description : undefined,
      revision: typeof ns.revision === 'number' ? ns.revision : undefined,
      values: (ns.values ?? ns.effective ?? {}) as Record<string, unknown>,
      schema: (ns.schema ?? undefined) as Record<string, unknown> | undefined,
    }));
  }

  async updateHostSettings(
    host: HostConfig,
    ns: string,
    patch: Record<string, unknown>,
    expectedRevision?: number,
  ): Promise<RpcResult<unknown>> {
    const rpc = await this.gateway.getRpcClient(host.id);
    return rpc.call('settings/update', {
      ns,
      patch,
      ...(typeof expectedRevision === 'number' ? { expectedRevision } : {}),
    });
  }

  async getMcpServers(host: HostConfig): Promise<McpServerInfo[]> {
    const plugins = await this.getPlugins(host);
    return plugins
      .filter((p) => p.name.toLowerCase().includes('mcp') || p.source === 'mcp')
      .map((p) => ({
        name: p.name,
        status: p.enabled ? 'connected' : 'disabled',
        scope: 'plugin',
        disabled: !p.enabled,
        source: 'dsh',
      }));
  }
}
