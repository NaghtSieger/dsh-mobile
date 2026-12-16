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

function localizedText(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const rec = value as Record<string, unknown>;
    const en = typeof rec.en === 'string' ? rec.en : undefined;
    const zh = typeof rec['zh-CN'] === 'string' ? rec['zh-CN'] : typeof rec.zh === 'string' ? rec.zh : undefined;
    return zh || en || (Object.values(rec).find((v) => typeof v === 'string') as string | undefined);
  }
  return undefined;
}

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
      const defaultSelection = res.value.default;

      const out: ModelInfo[] = [];
      for (const group of res.value.groups ?? []) {
        const groupRoutable = routableSet ? routableSet.has(group.id) : true;
        for (const m of group.models ?? []) {
          const efforts = (m.reasoning?.efforts ?? []).map((e) => e.id).filter(Boolean);
          const isDefault =
            Boolean(defaultSelection) &&
            defaultSelection?.provider === group.id &&
            defaultSelection?.model === m.id;
          out.push({
            id: `${group.id}/${m.id}`,
            baseId: m.id,
            name: m.name || m.id,
            provider: group.id,
            providerName: group.name || group.id,
            family: group.name || group.id,
            defaultEffort: m.reasoning?.defaultEffort,
            availableEfforts: efforts.length > 0 ? efforts : undefined,
            ...(isDefault && defaultSelection?.reasoningEffort
              ? { effort: defaultSelection.reasoningEffort }
              : {}),
            ...(isDefault ? { isDefault: true } : {}),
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

    const byId = new Map<string, LlmProviderInfo & Record<string, unknown>>();
    if (liveRes.ok && Array.isArray(liveRes.value)) {
      for (const p of liveRes.value) {
        const id = String(p.id ?? '');
        if (!id) continue;
        byId.set(id, {
          id,
          name: String(p.name ?? id),
          kind: typeof p.kind === 'string' ? p.kind : undefined,
          routable: Boolean(p.routable),
          configured: true,
          modelsCount: Array.isArray(p.models) ? p.models.length : typeof p.modelsCount === 'number' ? p.modelsCount : undefined,
          error: typeof p.error === 'string' ? p.error : undefined,
        });
      }
    }
    if (cfgRes.ok && Array.isArray(cfgRes.value)) {
      for (const p of cfgRes.value) {
        const id = String(p.provider ?? p.id ?? p.settingsNs ?? '');
        if (!id) continue;
        const existing = byId.get(id);
        byId.set(id, {
          ...existing,
          id,
          name: String(p.displayName ?? p.name ?? existing?.name ?? id),
          settingsNs: typeof p.settingsNs === 'string' ? p.settingsNs : existing?.settingsNs,
          settingsPath: Array.isArray(p.settingsPath) ? p.settingsPath.map(String) : existing?.settingsPath,
          active: Boolean(p.active ?? existing?.active ?? false),
          declared: typeof p.declared === 'boolean' ? p.declared : existing?.declared,
          credentialRefs: Array.isArray(p.credentialRefs)
            ? p.credentialRefs.map(String)
            : typeof p.credentialRef === 'string'
              ? [p.credentialRef]
              : existing?.credentialRefs,
          configured: existing?.configured ?? Boolean(p.configured),
          routable: existing?.routable ?? Boolean(p.routable),
          error: typeof p.error === 'string' ? p.error : existing?.error,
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
      const [bundlesRes, managedRes] = await Promise.all([
        rpc.callEmpty<Array<Record<string, unknown>>>('pluginManager/listBundles'),
        rpc.callEmpty<Array<Record<string, unknown>>>('pluginManager/listPlugins'),
      ]);

      const byName = new Map<string, PluginInfo & Record<string, unknown>>();

      if (bundlesRes.ok && Array.isArray(bundlesRes.value)) {
        for (const b of bundlesRes.value) {
          const name = String(b.name ?? b.id ?? '');
          if (!name) continue;
          const meta = b.meta && typeof b.meta === 'object' ? (b.meta as Record<string, unknown>) : {};
          const metaTitle = localizedText(meta.title);
          const metaDesc = localizedText(meta.description);
          const readOnlyReason = typeof b.readOnlyReason === 'string' ? b.readOnlyReason : undefined;
          const official = Boolean(b.official);
          const installed = Boolean(b.installed);
          const removable = Boolean(b.removable);
          const update = typeof b.update === 'string' ? b.update : undefined;
          const rows = Array.isArray(b.rows) ? (b.rows as Array<Record<string, unknown>>) : [];
          const firstEntryId = rows.find((r) => typeof r.entryId === 'string')?.entryId;
          byName.set(name, {
            id: name,
            name,
            bundleName: name,
            displayName: metaTitle ?? (typeof b.displayName === 'string' ? b.displayName : name),
            enabled: b.enabled !== false,
            version: typeof b.version === 'string' ? b.version : undefined,
            description:
              metaDesc ?? (typeof b.description === 'string' ? b.description : undefined),
            source: typeof b.source === 'string' ? b.source : 'dsh-bundle',
            scope: official || readOnlyReason ? 'builtin' : 'global',
            isBuiltin: official || Boolean(readOnlyReason),
            updatable: Boolean(update),
            logo: typeof meta.icon === 'string' ? meta.icon : undefined,
            ...(typeof firstEntryId === 'string' ? { entryId: firstEntryId } : {}),
            official,
            installed,
            removable,
            update,
            readOnlyReason,
            availability: typeof b.availability === 'string' ? b.availability : undefined,
            error: b.error ?? undefined,
          });
        }
      }

      if (managedRes.ok && Array.isArray(managedRes.value)) {
        for (const p of managedRes.value) {
          const entryId = String(p.entryId ?? '');
          const moduleName = String(p.moduleName ?? p.name ?? entryId);
          const key = moduleName || entryId;
          if (!key) continue;
          const meta = p.meta && typeof p.meta === 'object' ? (p.meta as Record<string, unknown>) : {};
          const metaTitle = localizedText(meta.title);
          const metaDesc = localizedText(meta.description);
          const existing =
            byName.get(moduleName) ??
            byName.get(entryId) ??
            [...byName.values()].find((b) => b.bundleName === moduleName);
          const base: PluginInfo & Record<string, unknown> = {
            ...existing,
            id: existing?.id ?? (entryId || moduleName),
            name: existing?.name ?? moduleName,
            entryId: entryId || existing?.entryId,
            bundleName: existing?.bundleName ?? (moduleName || undefined),
            displayName: metaTitle ?? existing?.displayName ?? moduleName,
            enabled: p.enabled !== false,
            version: typeof p.version === 'string' ? p.version : existing?.version,
            fiberPhase: typeof p.fiberPhase === 'string' ? p.fiberPhase : existing?.fiberPhase,
            description: metaDesc ?? existing?.description,
            scope: existing?.scope ?? 'global',
            isBuiltin: existing?.isBuiltin ?? false,
            logo: existing?.logo ?? (typeof meta.icon === 'string' ? meta.icon : undefined),
            readOnlyReason:
              typeof p.readOnlyReason === 'string' ? p.readOnlyReason : existing?.readOnlyReason,
            ...(typeof p.diagnostic === 'string' ? { diagnostic: p.diagnostic } : {}),
            ...(typeof p.patchId === 'string' ? { patchId: p.patchId } : {}),
            source: existing?.source ?? 'dsh-plugin',
          };
          if (existing) {
            const existingKey = [...byName.entries()].find(([, v]) => v === existing)?.[0] ?? key;
            byName.set(existingKey, base);
          } else {
            byName.set(key, base);
          }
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
    if (!res.ok && (res.error.code === 'capability-unavailable' || res.error.code === 'not-bundle')) {
      let entryId = name;
      try {
        const pluginsRes = await rpc.callEmpty<Array<Record<string, unknown>>>('pluginManager/listPlugins');
        if (pluginsRes.ok && Array.isArray(pluginsRes.value)) {
          const rows = pluginsRes.value;
          const match =
            rows.find((p) => String(p.entryId ?? '') === name) ??
            rows.find((p) => String(p.moduleName ?? '') === name) ??
            rows.find((p) => String(p.moduleName ?? '').startsWith(`${name}/`));
          if (match && typeof match.entryId === 'string' && match.entryId) {
            entryId = match.entryId;
          }
        }
        const cached = this.pluginCache.get(host.id) ?? [];
        const cachedMatch = cached.find(
          (p) => p.name === name || p.bundleName === name || p.id === name
        ) as (PluginInfo & Record<string, unknown>) | undefined;
        if (entryId === name && cachedMatch) {
          const candidate = cachedMatch.entryId ?? cachedMatch.id;
          if (typeof candidate === 'string' && candidate && candidate !== cachedMatch.bundleName) {
            entryId = candidate;
          }
        }
      } catch {
        // fall through with the original name
      }
      return rpc.call('pluginManager/setPluginEnabled', { id: entryId, enabled });
    }
    return res;
  }

  async removePluginBundle(host: HostConfig, name: string): Promise<RpcResult<unknown>> {
    const rpc = await this.gateway.getRpcClient(host.id);
    return rpc.call('pluginManager/removeBundle', { name });
  }

  async getMarketplaceCatalog(host: HostConfig, query = ''): Promise<MarketplaceCatalogResult> {
    const rpc = await this.gateway.getRpcClient(host.id);
    const q = query.trim();
    const idxRes = await rpc.callEmpty<Array<Record<string, unknown>>>('pluginMarket/listIndexes');
    const indexes =
      idxRes.ok && Array.isArray(idxRes.value)
        ? idxRes.value.filter((i) => i && typeof i.url === 'string' && String(i.url).trim())
        : [];
    const installed = new Set((await this.getPlugins(host)).map((p) => p.name));
    const entries: MarketplaceEntry[] = [];
    const seenKeys = new Set<string>();
    const linkedMarketplaces: Array<{ name: string; target: string }> = [];

    for (let i = 0; i < indexes.length; i++) {
      const idxObj = indexes[i]!;
      const idxUrl = String(idxObj.url ?? '').trim();
      if (!idxUrl) continue;
      const idxTitle =
        localizedText(idxObj.title) ?? localizedText(idxObj.name) ?? idxUrl ?? `index-${i + 1}`;
      linkedMarketplaces.push({ name: idxTitle, target: idxUrl });
      const searchRes = await rpc.call<{
        entries?: Array<Record<string, unknown>>;
        items?: Array<Record<string, unknown>>;
        metadata?: Record<string, unknown>;
        title?: unknown;
      }>('pluginMarket/search', {
        url: idxUrl,
        query: {
          sort: { kind: q ? 'relevance' : 'index' },
          offset: 0,
          limit: 50,
          ...(q ? { text: q, query: q } : {}),
        },
      });
      if (!searchRes.ok || !searchRes.value) continue;
      const rawItems = Array.isArray(searchRes.value.entries)
        ? searchRes.value.entries
        : Array.isArray(searchRes.value.items)
          ? searchRes.value.items
          : [];
      const marketTitle = localizedText(searchRes.value.title) ?? idxTitle;
      for (let j = 0; j < rawItems.length; j++) {
        const item = rawItems[j]!;
        const name = String(item.name ?? item.spec ?? `plugin-${j}`);
        const key = `${idxUrl}::${name}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        const metadata =
          item.metadata && typeof item.metadata === 'object'
            ? (item.metadata as Record<string, unknown>)
            : {};
        const versions = Array.isArray(item.versions)
          ? (item.versions as Array<Record<string, unknown>>)
          : [];
        const defaultVersion = typeof item.defaultVersion === 'string' ? item.defaultVersion : undefined;
        const latestVersion =
          defaultVersion ??
          versions
            .map((v) => (typeof v.version === 'string' ? v.version : undefined))
            .filter((v): v is string => Boolean(v))[0];
        const installation =
          item.installation && typeof item.installation === 'object'
            ? (item.installation as Record<string, unknown>)
            : {};
        const installStatus = typeof installation.status === 'string' ? installation.status : '';
        const isInstalled =
          installed.has(name) ||
          installStatus === 'installed' ||
          installStatus === 'update-available' ||
          installStatus === 'different-version' ||
          installStatus === 'provided';
        const keywords = Array.isArray(metadata.keywords) ? metadata.keywords.map(String) : [];
        const labels = Array.isArray(metadata.labels) ? metadata.labels.map(String) : [];
        const tags = [...keywords, ...labels];
        entries.push({
          id: String(item.id ?? name),
          slug: String(item.slug ?? name),
          marketplace: marketTitle,
          name,
          displayName: localizedText(item.title) ?? (typeof item.displayName === 'string' ? item.displayName : name),
          kind: 'plugin',
          description: localizedText(item.description) ?? String(item.description ?? ''),
          author: typeof item.author === 'string' ? item.author : undefined,
          version: latestVersion,
          logo: typeof item.icon === 'string' ? item.icon : undefined,
          installed: isInstalled,
          tags: tags.length > 0 ? tags : undefined,
          ...(installStatus ? { installStatus } : {}),
        });
      }
    }

    return {
      shelves: entries.length > 0 ? [{ id: 'all', name: 'DSH Plugin Market', entries, totalCount: entries.length }] : [],
      entries,
      linkedMarketplaces,
    };
  }

  async setMarketIndexes(host: HostConfig, indexes: unknown[]): Promise<RpcResult<unknown>> {
    const rpc = await this.gateway.getRpcClient(host.id);
    const urls = indexes
      .map((item) => {
        if (typeof item === 'string') return item.trim();
        if (item && typeof item === 'object') {
          const rec = item as Record<string, unknown>;
          return String(rec.url ?? rec.target ?? rec.source ?? '').trim();
        }
        return '';
      })
      .filter(Boolean);
    return rpc.call('pluginMarket/setIndexes', { urls });
  }

  async getUsage(host: HostConfig): Promise<UsageInfo> {
    const rpc = await this.gateway.getRpcClient(host.id);
    const entries: QuotaEntry[] = [];
    const rosterRes = await rpc.callUnary<{
      providers?: Record<
        string,
        {
          displayName?: string;
          accounts?: Array<{ key?: string; account?: string; label?: string; plan?: string }>;
        }
      >;
    }>('subscriptions-auth.status', {});

    if (rosterRes.ok && rosterRes.value?.providers && typeof rosterRes.value.providers === 'object') {
      const providerEntries = Object.entries(rosterRes.value.providers);
      await Promise.all(
        providerEntries.map(async ([provider, status]) => {
          const accounts = Array.isArray(status?.accounts) ? status.accounts : [];
          await Promise.all(
            accounts.map(async (acc) => {
              const accountKey = String(acc?.key ?? acc?.account ?? '').trim();
              if (!accountKey) return;
              const qRes = await rpc.callUnary<Record<string, unknown>>('subscriptions-auth.usage', {
                provider,
                account: accountKey,
                force: false,
              });
              if (!qRes.ok || !qRes.value) return;
              if (qRes.value.supported === false) return;
              const windows = Array.isArray(qRes.value.windows) ? qRes.value.windows : [];
              const groupLabel = status?.displayName || provider;
              const accountLabel = acc?.account || acc?.label || accountKey;
              for (const wRaw of windows) {
                const w = (wRaw ?? {}) as Record<string, unknown>;
                const used = typeof w.usedPercent === 'number' ? w.usedPercent : 0;
                const remainingPercent = Math.max(0, 100 - used);
                const kind = String(w.kind ?? w.scope ?? w.name ?? w.window ?? 'quota');
                const scope = typeof w.scope === 'string' && w.scope ? ` (${w.scope})` : '';
                const resetsAtRaw = w.resetsAt ?? w.resetAt;
                let resetAt = '';
                if (typeof resetsAtRaw === 'number' && Number.isFinite(resetsAtRaw)) {
                  resetAt = new Date(resetsAtRaw).toISOString();
                } else if (typeof resetsAtRaw === 'string') {
                  resetAt = resetsAtRaw;
                }
                entries.push({
                  group: `${groupLabel} (${accountLabel})`,
                  window: `${kind}${scope}`,
                  remainingPercent: Math.round(remainingPercent),
                  resetAt,
                });
              }
            }),
          );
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
    const clientMeta = {
      version: '1.0.0',
      locale: 'zh-CN',
      timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
    };
    const [stateRes, profileRes, balanceRes, tasksRes] = await Promise.all([
      rpc.callEmpty<Record<string, unknown>>('account/getState'),
      rpc.call<Record<string, unknown> | null>('account/getProfile', { client: clientMeta }),
      rpc.call<Record<string, unknown> | null>('account/getBalance', { client: clientMeta }),
      rpc.callEmpty<boolean>('account/hasRunningAccountTasks'),
    ]);

    const state = (stateRes.ok && stateRes.value ? stateRes.value : {}) as Record<string, unknown>;
    const profileOutcome =
      profileRes.ok && profileRes.value && typeof profileRes.value === 'object'
        ? (profileRes.value as Record<string, unknown>)
        : null;
    const profile =
      profileOutcome?.status === 'ready' && profileOutcome.value && typeof profileOutcome.value === 'object'
        ? (profileOutcome.value as Record<string, unknown>)
        : (profileOutcome ?? {});
    const balanceOutcome =
      balanceRes.ok && balanceRes.value && typeof balanceRes.value === 'object'
        ? (balanceRes.value as Record<string, unknown>)
        : null;

    const walletList = (raw: unknown): Array<{ currency: string; balance: number }> => {
      if (!Array.isArray(raw)) return [];
      const out: Array<{ currency: string; balance: number }> = [];
      for (const item of raw) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const currency = typeof rec.currency === 'string' ? rec.currency : 'CNY';
        const rawBalance = rec.balance;
        const balance =
          typeof rawBalance === 'number'
            ? rawBalance
            : typeof rawBalance === 'string'
              ? Number.parseFloat(rawBalance)
              : Number.NaN;
        if (Number.isFinite(balance)) out.push({ currency, balance });
      }
      return out;
    };

    let balanceNum: number | undefined;
    let grantedBalance: number | undefined;
    let toppedUpBalance: number | undefined;
    let currency = 'CNY';
    if (balanceOutcome?.status === 'ready' || Array.isArray(balanceOutcome?.value)) {
      const toppedWallets = walletList(balanceOutcome?.value);
      const bonusWallets = walletList(balanceOutcome?.bonusWallets);
      currency = toppedWallets[0]?.currency ?? bonusWallets[0]?.currency ?? 'CNY';
      const sumCurrency = (list: Array<{ currency: string; balance: number }>) =>
        list.filter((w) => w.currency === currency).reduce((acc, w) => acc + w.balance, 0);
      if (toppedWallets.length > 0 || bonusWallets.length > 0) {
        toppedUpBalance = sumCurrency(toppedWallets);
        grantedBalance = sumCurrency(bonusWallets);
        balanceNum = toppedUpBalance + grantedBalance;
      }
    } else if (balanceOutcome) {
      const wallet = balanceOutcome;
      if (typeof wallet.totalBalance === 'number') balanceNum = wallet.totalBalance;
      else if (typeof wallet.balance === 'number') balanceNum = wallet.balance;
      else if (typeof wallet.balance === 'string') {
        const parsed = Number.parseFloat(wallet.balance);
        balanceNum = Number.isFinite(parsed) ? parsed : undefined;
      }
      if (typeof wallet.currency === 'string') currency = wallet.currency;
      if (typeof wallet.grantedBalance === 'number') grantedBalance = wallet.grantedBalance;
      if (typeof wallet.toppedUpBalance === 'number') toppedUpBalance = wallet.toppedUpBalance;
    }

    const signedIn =
      typeof state.status === 'string'
        ? state.status === 'credential-stored'
        : Boolean(state.signedIn ?? profile.email ?? profile.name);
    const email =
      typeof profile.contact === 'string'
        ? profile.contact
        : typeof profile.email === 'string'
          ? profile.email
          : undefined;
    return {
      signedIn,
      name: typeof profile.name === 'string' ? profile.name : (typeof profile.id === 'string' ? profile.id : undefined),
      email,
      planName: typeof profile.tier === 'string' ? profile.tier : typeof profile.plan === 'string' ? profile.plan : 'DSH Account',
      balance: balanceNum,
      currency,
      grantedBalance,
      toppedUpBalance,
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
          builtin: r.trust === 'system',
          isDefault: Boolean(r.isDefault),
          active: Boolean(r.isDefault || r.active),
          broken: Boolean(r.broken),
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
      const res = await rpc.callEmpty<{
        presets?: Array<Record<string, unknown>>;
        options?: Array<Record<string, unknown>>;
        defaultPreset?: string;
      }>(
        'permissionPresets/catalog',
      );
      if (!res.ok) return this.permPresetCache.get(host.id) ?? [];
      const rows = Array.isArray(res.value?.presets)
        ? res.value.presets
        : Array.isArray(res.value?.options)
          ? res.value.options
          : [];
      const defaultPreset = typeof res.value?.defaultPreset === 'string' ? res.value.defaultPreset : undefined;
      const out: PermissionPresetOption[] = rows
        .map((r) => ({
          id: String(r.value ?? r.id ?? ''),
          name: String(r.name ?? r.label ?? r.value ?? r.id ?? ''),
          description: typeof r.description === 'string' ? r.description : undefined,
          active: Boolean(r.active || (defaultPreset !== undefined && String(r.value ?? '') === defaultPreset)),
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
    return res.value.namespaces.map((ns) => {
      const valuesRaw = ns.value ?? ns.values ?? ns.effective ?? {};
      const view: DshSettingsNamespaceView & Record<string, unknown> = {
        ns: String(ns.ns ?? ns.id ?? ''),
        title: typeof ns.title === 'string' ? ns.title : undefined,
        description: typeof ns.description === 'string' ? ns.description : undefined,
        revision: typeof ns.revision === 'number' ? ns.revision : undefined,
        values:
          valuesRaw && typeof valuesRaw === 'object' && !Array.isArray(valuesRaw)
            ? (valuesRaw as Record<string, unknown>)
            : {},
        schema: (ns.schema ?? undefined) as Record<string, unknown> | undefined,
      };
      if ('base' in ns) view.base = ns.base;
      if ('user' in ns) view.user = ns.user;
      if ('applies' in ns) view.applies = ns.applies;
      if ('secrets' in ns) view.secrets = ns.secrets;
      if ('autoGenerate' in ns) view.autoGenerate = ns.autoGenerate;
      return view;
    });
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
    const byName = new Map<string, McpServerInfo>();
    const asStringRecord = (raw: unknown): Record<string, string> | undefined => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof v === 'string') out[k] = v;
      }
      return Object.keys(out).length > 0 ? out : undefined;
    };
    const addFromConfig = (nameKey: string, cfgRaw: unknown) => {
      if (!cfgRaw || typeof cfgRaw !== 'object' || Array.isArray(cfgRaw)) return;
      const cfg = cfgRaw as Record<string, unknown>;
      const hasServerShape =
        typeof cfg.command === 'string' ||
        typeof cfg.url === 'string' ||
        typeof cfg.transport === 'string' ||
        typeof cfg.serverName === 'string';
      if (!hasServerShape) return;
      const name = String(cfg.serverName ?? cfg.name ?? nameKey ?? '').trim();
      if (!name) return;
      const transport = typeof cfg.transport === 'string' ? cfg.transport : undefined;
      const isStdio =
        transport === 'stdio' ||
        (!transport && typeof cfg.command === 'string') ||
        transport === 'stdio';
      const enabled = cfg.enabled !== false && cfg.disabled !== true;
      const commandOrUrl =
        typeof cfg.command === 'string'
          ? cfg.command
          : typeof cfg.url === 'string'
            ? cfg.url
            : undefined;
      const timeoutMs =
        typeof cfg.toolCallTimeoutMs === 'number'
          ? cfg.toolCallTimeoutMs
          : typeof cfg.timeoutMs === 'number'
            ? cfg.timeoutMs
            : undefined;
      const existing = byName.get(name);
      byName.set(name, {
        ...existing,
        name,
        status: existing?.status ?? (enabled ? 'connected' : 'disabled'),
        scope: 'global',
        source: 'dsh',
        type: isStdio ? 'stdio' : 'http',
        transport: transport ?? (isStdio ? 'stdio' : 'streamable-http'),
        ...(commandOrUrl ? { commandOrUrl } : {}),
        ...(Array.isArray(cfg.args) ? { args: cfg.args.map(String) } : {}),
        ...(typeof cfg.cwd === 'string' && cfg.cwd ? { cwd: cfg.cwd } : {}),
        ...(timeoutMs !== undefined ? { timeoutSeconds: Math.round(timeoutMs / 1000) } : {}),
        ...(asStringRecord(cfg.env) ? { env: asStringRecord(cfg.env) } : {}),
        ...(asStringRecord(cfg.headers) ? { headers: asStringRecord(cfg.headers) } : {}),
        enabled,
        disabled: !enabled,
      } as McpServerInfo & Record<string, unknown>);
    };
    const ingestSettingsValue = (nsKey: string, valueRaw: unknown, resetOnly = false) => {
      if (!valueRaw || typeof valueRaw !== 'object') return;
      const value = valueRaw as Record<string, unknown>;
      const containers: Array<{ keyPrefix: string; raw: unknown }> = [
        { keyPrefix: nsKey, raw: value.servers },
        { keyPrefix: nsKey, raw: value.mcpServers },
        { keyPrefix: nsKey, raw: value.mcp },
      ];
      if (!value.servers && !value.mcpServers && !value.mcp) {
        containers.push({ keyPrefix: nsKey, raw: value });
      }
      for (const { keyPrefix, raw } of containers) {
        if (!raw) continue;
        if (Array.isArray(raw)) {
          for (const item of raw) {
            if (!item || typeof item !== 'object') continue;
            const rec = item as Record<string, unknown>;
            addFromConfig(String(rec.serverName ?? rec.name ?? keyPrefix), rec);
          }
        } else if (typeof raw === 'object') {
          for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
            addFromConfig(k, v);
          }
        }
      }
      if (resetOnly) return;
    };

    try {
      const rpc = await this.gateway.getRpcClient(host.id);
      try {
        const describeRes = await rpc.callEmpty<{ namespaces?: Array<Record<string, unknown>> }>(
          'settings/describe'
        );
        if (describeRes.ok && Array.isArray(describeRes.value?.namespaces)) {
          for (const ns of describeRes.value.namespaces) {
            const nsKey = String(ns.ns ?? ns.id ?? '');
            const value = ns.value ?? ns.values ?? ns.effective;
            const looksMcp =
              /mcp/i.test(nsKey) ||
              /mcp/i.test(String(ns.title ?? '')) ||
              /mcp/i.test(String(ns.description ?? '')) ||
              (value &&
                typeof value === 'object' &&
                ('mcpServers' in (value as Record<string, unknown>) ||
                  'servers' in (value as Record<string, unknown>)));
            if (!looksMcp && !(value && typeof value === 'object' && 'servers' in (value as Record<string, unknown>))) {
              continue;
            }
            ingestSettingsValue(nsKey, value);
          }
        }
      } catch {
        // settings/describe unavailable on this host
      }

      // Merge runtime status from the DSH MCP manager watch stream (first snapshot only).
      try {
        const mux = this.gateway.getMuxClient(host.id);
        if (mux?.isOpen()) {
          const runtimeViews = await new Promise<Array<Record<string, unknown>> | null>((resolve) => {
            let settled = false;
            let handle: { cancel: () => void } | null = null;
            const timer = setTimeout(() => {
              if (!settled) {
                settled = true;
                try {
                  handle?.cancel();
                } catch {
                  // ignore
                }
                resolve(null);
              }
            }, 1200);
            const finish = (views: Array<Record<string, unknown>> | null) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              try {
                handle?.cancel();
              } catch {
                // ignore
              }
              resolve(views);
            };
            handle = mux.openStream('mcpManager/watch', {}, {
              onItem: (item) => {
                if (Array.isArray(item)) {
                  finish(item as Array<Record<string, unknown>>);
                }
              },
              onEnd: () => finish(null),
              onError: () => finish(null),
            });
          });
          if (runtimeViews) {
            for (const view of runtimeViews) {
              const name = String(view.name ?? '').trim();
              if (!name) continue;
              const statusObj =
                view.status && typeof view.status === 'object'
                  ? (view.status as Record<string, unknown>)
                  : {};
              const state = typeof statusObj.state === 'string' ? statusObj.state : '';
              const existing = byName.get(name);
              const mappedStatus =
                state === 'connected'
                  ? 'connected'
                  : state === 'disabled'
                    ? 'disabled'
                    : state === 'failed'
                      ? 'error'
                      : state === 'waiting-authorization'
                        ? 'auth-required'
                        : state === 'waiting-credentials'
                          ? 'credentials-missing'
                          : state === 'connecting' || state === 'reconnecting'
                            ? 'connecting'
                            : existing?.status ?? (view.configured ? 'unknown' : 'disabled');
              const authorization =
                view.authorization && typeof view.authorization === 'object'
                  ? (view.authorization as Record<string, unknown>)
                  : undefined;
              const errorMsg =
                typeof statusObj.lastError === 'string'
                  ? statusObj.lastError
                  : authorization && typeof authorization.lastError === 'string'
                    ? authorization.lastError
                    : existing?.errorMessage;
              const oauthUrl =
                authorization && typeof authorization.authorizationUrl === 'string'
                  ? authorization.authorizationUrl
                  : existing?.oauthUrl;
              const entry: McpServerInfo & Record<string, unknown> = {
                ...(existing ?? {
                  name,
                  scope: 'global',
                  source: 'dsh',
                }),
                name,
                status: mappedStatus,
                disabled: state === 'disabled' || view.configured === false,
                ...(state === 'connected' && typeof statusObj.toolCount === 'number'
                  ? { toolsCount: statusObj.toolCount }
                  : {}),
                ...(errorMsg ? { errorMessage: errorMsg } : {}),
                ...(state === 'waiting-authorization'
                  ? { authRequired: true }
                  : authorization
                    ? { authRequired: true }
                    : {}),
                ...(oauthUrl ? { oauthUrl } : {}),
                configured: Boolean(view.configured),
              } as McpServerInfo & Record<string, unknown>;
              byName.set(name, entry);
            }
          }
        }
      } catch {
        // MCP manager stream unavailable
      }
    } catch {
      return [];
    }

    return [...byName.values()];
  }
}
