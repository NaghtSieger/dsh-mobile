import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import { openExternalUrl } from '../native';
import { useAppStore } from '../store';
import type {
  AutomationTrigger,
  CustomAgentItem,
  HookItem,
  MarketplaceCatalogResult,
  MarketplaceEntry,
  McpAppEntrypoint,
  McpResourceInfo,
  McpServerInfo,
  McpToolInfo,
  PluginAccountInfo,
  PluginInfo,
  PluginVariableSpec,
  QuotaEntry,
  RuleItem,
  SkillItem,
  WorkflowItem,
} from '../types';
import { copyToClipboard, formatRelativeTime, parseKeyValueLines } from '../utils';
import {
  IconAlert,
  IconBack,
  IconCheck,
  IconChevDown,
  IconChevRight,
  IconClose,
  IconCopy,
  IconEdit,
  IconExternal,
  IconFolder,
  IconKey,
  IconLink,
  IconPlay,
  IconPlus,
  IconRestart,
  IconSearch,
  IconShield,
  IconSpark,
  IconTrash,
  IconUser,
} from './Icons';
import { McpAppFrame } from './McpAppFrame';

type CustomKind = 'skills' | 'rules' | 'agents' | 'hooks' | 'workflows';
type PluginsSubView = 'installed' | 'marketplace' | 'accounts' | 'mcp';

const HOOK_EVENTS = [
  'SessionStart',
  'PreToolUse',
  'PostToolUse',
  'PreInvocation',
  'PostInvocation',
  'Stop',
] as const;

const CADENCE_PRESETS: Array<{ id: string; label: string; cron: string }> = [
  { id: 'hourly', label: '每小时', cron: '0 * * * *' },
  { id: 'daily', label: '每日 09:00', cron: '0 9 * * *' },
  { id: 'weekdays', label: '工作日 09:00', cron: '0 9 * * 1-5' },
  { id: 'weekly', label: '每周一 09:00', cron: '0 9 * * 1' },
];

const RULES_TOKEN_BUDGET = 20_000;
const RULE_FILE_CAP_BYTES = 24 * 1024;

/** Parse shell-quoted arguments without splitting inside single/double quotes (ECO-MCP-01) */
export function parseShellArgs(raw: string): string[] {
  const input = raw.trim();
  if (!input) return [];
  const args: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let hasToken = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === '\\' && i + 1 < input.length && (input[i + 1] === '"' || input[i + 1] === '\\')) {
        current += input[i + 1];
        i += 1;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === '\\' && i + 1 < input.length) {
      current += input[i + 1];
      hasToken = true;
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken || current.length > 0) {
        args.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }

  if (hasToken || current.length > 0) {
    args.push(current);
  }
  return args;
}

export function formatShellArgs(args?: string[]): string {
  if (!args || args.length === 0) return '';
  return args
    .map((a) => (/[\s"'\\]/.test(a) ? `"${a.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : a))
    .join(' ');
}

/** Format Quota resetAt into localized time + `Xd Xh Xm` countdown (ECO-ACCT-01) */
export function formatQuotaCountdown(resetAt?: string, nowMs = Date.now()): {
  countdown: string;
  localizedReset: string;
} | null {
  if (!resetAt || !resetAt.trim()) return null;
  const parsed = Date.parse(resetAt);
  if (Number.isNaN(parsed)) {
    return { countdown: resetAt.trim(), localizedReset: resetAt.trim() };
  }
  const diffMs = Math.max(0, parsed - nowMs);
  const totalMinutes = Math.floor(diffMs / 60_000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const mins = totalMinutes % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0 || days > 0) parts.push(`${hours}h`);
  parts.push(`${mins}m`);
  const d = new Date(parsed);
  const localizedReset = d.toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
  return {
    countdown: diffMs <= 0 ? '即将重置' : `in ${parts.join(' ')}`,
    localizedReset,
  };
}

/** Format burn-rate / depletion forecast for QuotaEntry (ECO-ACCT-01) */
export function formatBurnForecast(entry: QuotaEntry, nowMs = Date.now()): string | null {
  if (entry.estimatedDepletionAt) {
    const depMs = Date.parse(entry.estimatedDepletionAt);
    const rstMs = entry.resetAt ? Date.parse(entry.resetAt) : NaN;
    if (!Number.isNaN(depMs) && depMs > nowMs) {
      if (!Number.isNaN(rstMs) && depMs > rstMs) {
        return '预计重置前充足';
      }
      const remHrs = (depMs - nowMs) / 3_600_000;
      if (remHrs < 1) return `预计 ~${Math.max(1, Math.round(remHrs * 60))}m 耗尽`;
      return `预计 ~${remHrs.toFixed(1)}h 耗尽`;
    }
  }
  if (typeof entry.burnRatePerHour === 'number' && entry.burnRatePerHour > 0) {
    const hrsLeft = entry.remainingPercent / entry.burnRatePerHour;
    if (Number.isFinite(hrsLeft) && hrsLeft > 0 && hrsLeft < 168) {
      return `速率 ${entry.burnRatePerHour.toFixed(1)}%/h · 约 ${hrsLeft < 1 ? `${Math.round(hrsLeft * 60)}m` : `${hrsLeft.toFixed(1)}h`} 耗尽`;
    }
    return `速率 ${entry.burnRatePerHour.toFixed(1)}%/h`;
  }
  return null;
}

function detectBrowserTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/** Split leading YAML frontmatter from markdown body while preserving unknown keys. */
function splitMarkdownFrontmatter(raw: string): { fmLines: string[]; body: string; hasFrontmatter: boolean } {
  const text = raw.replace(/^\uFEFF/, '');
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return { fmLines: [], body: text.trim(), hasFrontmatter: false };
  return {
    fmLines: match[1].split(/\r?\n/),
    body: text.slice(match[0].length).trim(),
    hasFrontmatter: true,
  };
}

/** Update/merge top-level YAML frontmatter keys; `null` removes a key. */
function applyFrontmatterUpdates(
  fmLines: string[],
  updates: Array<[string, string | null]>,
): string[] {
  const updateByKey = new Map(updates.map(([key, value]) => [key.toLowerCase(), { key, value }]));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of fmLines) {
    const match = line.match(/^([A-Za-z0-9_-]+)\s*:/);
    if (match) {
      const lower = match[1].toLowerCase();
      const update = updateByKey.get(lower);
      if (update) {
        seen.add(lower);
        if (update.value !== null) out.push(`${update.key}: ${update.value}`);
        continue;
      }
    }
    out.push(line);
  }
  for (const [key, value] of updates) {
    const lower = key.toLowerCase();
    if (!seen.has(lower) && value !== null) out.push(`${key}: ${value}`);
  }
  return out;
}

function mergeFrontmatterMarkdown(
  raw: string,
  updates: Array<[string, string | null]>,
  defaultBody: string,
): string {
  const { fmLines, body, hasFrontmatter } = splitMarkdownFrontmatter(raw);
  const mergedLines = applyFrontmatterUpdates(hasFrontmatter ? fmLines : [], updates);
  const finalBody = body || defaultBody;
  return ['---', ...mergedLines, '---', '', finalBody].join('\n');
}

function buildRuleMarkdown(
  body: string,
  meta: { trigger: RuleItem['trigger']; description: string; globs: string },
): string {
  const globArr = meta.globs
    .split(',')
    .map((g) => g.trim())
    .filter(Boolean);
  const updates: Array<[string, string | null]> = [
    ['trigger', meta.trigger || 'always_on'],
    ['description', meta.description.trim() ? JSON.stringify(meta.description.trim()) : null],
    ['globs', globArr.length > 0 ? `[${globArr.map((g) => JSON.stringify(g)).join(', ')}]` : null],
  ];
  return mergeFrontmatterMarkdown(body, updates, '');
}

function buildSkillMarkdown(
  body: string,
  meta: { name: string; description: string; inputHint: string; disableSlashCommand: boolean },
): string {
  const { fmLines, hasFrontmatter } = splitMarkdownFrontmatter(body);
  const existingKeys = (hasFrontmatter ? fmLines : [])
    .map((line) => line.match(/^([A-Za-z0-9_-]+)\s*:/)?.[1]?.toLowerCase())
    .filter((k): k is string => Boolean(k));
  const hintValue = meta.inputHint.trim() ? JSON.stringify(meta.inputHint.trim()) : null;
  const updates: Array<[string, string | null]> = [
    ['name', meta.name.trim()],
    ['description', meta.description.trim() ? JSON.stringify(meta.description.trim()) : null],
  ];
  if (existingKeys.includes('argument-hint')) updates.push(['argument-hint', hintValue]);
  if (!existingKeys.includes('argument-hint') || existingKeys.includes('input-hint')) {
    updates.push(['input-hint', hintValue]);
  }
  updates.push(['disable-slash-command', meta.disableSlashCommand ? 'true' : null]);
  return mergeFrontmatterMarkdown(body, updates, `# ${meta.name.trim()}\n`);
}

function buildAgentMarkdown(
  body: string,
  meta: {
    name: string;
    description: string;
    model: string;
    subagent: boolean;
    mainAgent: boolean;
    toolsCsv: string;
    skillsCsv: string;
    excludeDefaultComponents: boolean;
  },
): string {
  const tools = meta.toolsCsv.split(',').map((s) => s.trim()).filter(Boolean);
  const skills = meta.skillsCsv.split(',').map((s) => s.trim()).filter(Boolean);
  const updates: Array<[string, string | null]> = [
    ['name', meta.name.trim()],
    ['description', meta.description.trim() ? JSON.stringify(meta.description.trim()) : null],
    ['model', meta.model.trim() ? meta.model.trim() : null],
    ['subagent', meta.subagent ? 'true' : 'false'],
    ['mainAgent', meta.mainAgent ? 'true' : null],
    ['excludeDefaultComponents', meta.excludeDefaultComponents ? 'true' : null],
    ['tools', tools.length > 0 ? `[${tools.map((t) => JSON.stringify(t)).join(', ')}]` : null],
    ['skills', skills.length > 0 ? `[${skills.map((s) => JSON.stringify(s)).join(', ')}]` : null],
  ];
  return mergeFrontmatterMarkdown(
    body,
    updates,
    `You are ${meta.name.trim()}, a specialized ENDLINK agent.`,
  );
}

function isSkillReadOnly(item: SkillItem): boolean {
  return Boolean(
    item.isBuiltin ||
      item.scope === 'plugin' ||
      item.originScope === 'plugin' ||
      item.originScope === 'builtin',
  );
}

function isRuleReadOnly(item: RuleItem): boolean {
  return item.scope === 'plugin' || item.originScope === 'plugin';
}

function isAgentReadOnly(item: CustomAgentItem): boolean {
  return item.scope === 'plugin' || item.scope === 'builtin';
}

const TIER_LABELS: Record<number, string> = {
  1: 'Tier 1 · 全局 Global (AGENTS.md)',
  2: 'Tier 2 · 插件 Plugin (rules/AGENTS.md)',
  3: 'Tier 3 · 父级目录 Ancestor (AGENTS.md)',
  4: 'Tier 4 · 工作区 Workspace (.agents/rules/*.md)',
  5: 'Tier 5 · 子目录按需 Subdirectory (.agents/rules/*.md)',
};

export const PluginsScreen: React.FC = () => {
  const {
    hosts,
    projects,
    sessions,
    activeSession,
    models,
    modelsByHost,
    plugins,
    mcpServers,
    triggers,
    pluginsTab: tab,
    setPluginsTab: setTab,
    setScreen,
    goBackScreen,
    openAuxPane,
    insertIntoComposer,
    addMcpContext,
    createSession,
    togglePlugin,
    refreshPlugins,
    installPlugin,
    validatePlugin,
    uninstallPlugin,
    addMcpServer,
    toggleMcpServer,
    removeMcpServer,
    refreshMcpServers,
    refreshAutomations,
    deleteAutomation,
    refreshUsage,
    refreshBootstrap,
    selectSession,
    showToast,
  } = useAppStore();

  const [selectedHostId, setSelectedHostId] = useState<string>(
    () => activeSession?.hostId || hosts[0]?.id || '',
  );
  useEffect(() => {
    if (hosts.length === 0) return;
    if (!selectedHostId || !hosts.some((h) => h.id === selectedHostId)) {
      setSelectedHostId(hosts[0].id);
    }
  }, [hosts, selectedHostId]);
  const selectedHost = useMemo(
    () => hosts.find((h) => h.id === selectedHostId) || hosts[0],
    [hosts, selectedHostId],
  );

  const availableWorkspaces = useMemo(() => {
    const set = new Set<string>();
    if (activeSession?.hostId === selectedHostId && activeSession.workspace) {
      set.add(activeSession.workspace);
    }
    for (const w of selectedHost?.defaultWorkspaces || []) {
      if (w) set.add(w);
    }
    for (const p of projects) {
      if (p.hostId === selectedHostId) {
        for (const f of p.folders) if (f) set.add(f);
      }
    }
    for (const s of sessions) {
      if (s.hostId === selectedHostId && s.workspace) set.add(s.workspace);
    }
    if (set.size === 0) set.add('~');
    return Array.from(set);
  }, [activeSession, selectedHost, selectedHostId, projects, sessions]);

  const [selectedWorkspace, setSelectedWorkspace] = useState<string>(
    () => activeSession?.workspace || hosts[0]?.defaultWorkspaces?.[0] || '~',
  );
  const [customWsEditing, setCustomWsEditing] = useState(false);
  const [contextPopoverOpen, setContextPopoverOpen] = useState(false);

  useEffect(() => {
    if (!availableWorkspaces.includes(selectedWorkspace) && !customWsEditing) {
      setSelectedWorkspace(availableWorkspaces[0] || '~');
    }
  }, [availableWorkspaces, selectedWorkspace, customWsEditing]);

  const [refreshing, setRefreshing] = useState(false);
  const [busyPlugin, setBusyPlugin] = useState<string | null>(null);

  // Plugins sub-view: Installed | Marketplace | Accounts
  const [pluginsSubView, setPluginsSubView] = useState<PluginsSubView>('installed');
  const [expandedPluginKey, setExpandedPluginKey] = useState<string | null>(null);
  const [pluginDetails, setPluginDetails] = useState<Record<string, PluginInfo>>({});
  const [pluginInspections, setPluginInspections] = useState<Record<string, unknown>>({});
  const [pluginDetailErrors, setPluginDetailErrors] = useState<Record<string, string>>({});
  const [ecoError, setEcoError] = useState<string | null>(null);
  const [customError, setCustomError] = useState<string | null>(null);
  const [marketError, setMarketError] = useState<string | null>(null);

  // Marketplace catalog state (ECO-PLUG-01)
  const [marketQuery, setMarketQuery] = useState('');
  const [marketKind, setMarketKind] = useState<'all' | 'plugin' | 'skill'>('all');
  const [marketLoading, setMarketLoading] = useState(false);
  const [marketplace, setMarketplace] = useState<MarketplaceCatalogResult | null>(null);
  const [expandedShelves, setExpandedShelves] = useState<Record<string, boolean>>({});
  const [linkModalOpen, setLinkModalOpen] = useState(false);
  const [linkName, setLinkName] = useState('');
  const [linkTarget, setLinkTarget] = useState('');
  const [linking, setLinking] = useState(false);

  // Plugin install / create / migrate / validate / variables / accounts state
  const [installTarget, setInstallTarget] = useState('');
  const [installing, setInstalling] = useState(false);
  const [validating, setValidating] = useState(false);
  const [validateStrict, setValidateStrict] = useState(false);
  const [validateOutput, setValidateOutput] = useState<string | null>(null);

  const [migrateModalOpen, setMigrateModalOpen] = useState(false);
  const [migrateSource, setMigrateSource] = useState<'claude' | 'codex' | 'cursor' | 'gemini'>('claude');
  const [migrating, setMigrating] = useState(false);
  const [migrateOutput, setMigrateOutput] = useState<string | null>(null);

  const [createPluginOpen, setCreatePluginOpen] = useState(false);
  const [newPlugName, setNewPlugName] = useState('');
  const [newPlugDesc, setNewPlugDesc] = useState('');
  const [newPlugIncludeSkill, setNewPlugIncludeSkill] = useState(true);
  const [newPlugIncludeMcp, setNewPlugIncludeMcp] = useState(false);
  const [newPlugIncludeAgent, setNewPlugIncludeAgent] = useState(false);
  const [creatingPlug, setCreatingPlug] = useState(false);

  // Plugin MCP Variables setup modal (ECO-PLUG-04)
  const [varModalPlugin, setVarModalPlugin] = useState<PluginInfo | null>(null);
  const [varSpecs, setVarSpecs] = useState<PluginVariableSpec[]>([]);
  const [varValues, setVarValues] = useState<Record<string, string>>({});
  const [savingVars, setSavingVars] = useState(false);

  // Plugin Accounts & OAuth (ECO-PLUG-05)
  const [pluginAccounts, setPluginAccounts] = useState<PluginAccountInfo[]>([]);
  const [accountLabelsDraft, setAccountLabelsDraft] = useState<Record<string, string>>({});
  const [connectingProvider, setConnectingProvider] = useState<string | null>(null);

  // MCP Servers state + real <McpAppFrame> (ECO-MCP-01, ECO-MCP-02)
  const [mcpAddOpen, setMcpAddOpen] = useState(false);
  const [editingMcpName, setEditingMcpName] = useState<string | null>(null);
  const [mcpName, setMcpName] = useState('');
  const [mcpType, setMcpType] = useState<'stdio' | 'http'>('stdio');
  const [mcpScope, setMcpScope] = useState<'global' | 'workspace'>('global');
  const [mcpCmdOrUrl, setMcpCmdOrUrl] = useState('');
  const [mcpArgs, setMcpArgs] = useState('');
  const [mcpCwd, setMcpCwd] = useState('');
  const [mcpTimeout, setMcpTimeout] = useState('');
  const [mcpEnvText, setMcpEnvText] = useState('');
  const [mcpHeadersText, setMcpHeadersText] = useState('');
  const [expandedMcp, setExpandedMcp] = useState<string | null>(null);
  const [mcpResourceErrors, setMcpResourceErrors] = useState<Record<string, string>>({});
  const [mcpInspectTab, setMcpInspectTab] = useState<'tools' | 'resources' | 'prompts'>('tools');
  const [expandedToolSchema, setExpandedToolSchema] = useState<string | null>(null);
  const [mcpResourcesByServer, setMcpResourcesByServer] = useState<Record<string, McpResourceInfo[]>>({});
  const [readingResourceContent, setReadingResourceContent] = useState<{
    serverName: string;
    uri: string;
    text: string;
  } | null>(null);
  const [mcpEntrypoints, setMcpEntrypoints] = useState<McpAppEntrypoint[]>([]);
  const [activeMcpApp, setActiveMcpApp] = useState<{
    serverName: string;
    resourceUri: string;
    title: string;
    entrypoint?: McpAppEntrypoint;
  } | null>(null);

  // Customizations: Skills | Rules | Subagents | Hooks | Workflows (ECO-CUST-01..06)
  const [customKind, setCustomKind] = useState<CustomKind>('skills');
  const [skills, setSkills] = useState<SkillItem[]>([]);
  const [rules, setRules] = useState<RuleItem[]>([]);
  const [agents, setAgents] = useState<CustomAgentItem[]>([]);
  const [hooks, setHooks] = useState<HookItem[]>([]);
  const [workflows, setWorkflows] = useState<WorkflowItem[]>([]);

  const [customEditOpen, setCustomEditOpen] = useState(false);
  const [customReadOnly, setCustomReadOnly] = useState(false);
  const [customName, setCustomName] = useState('');
  const [customScope, setCustomScope] = useState<'global' | 'workspace'>('global');
  const [customContent, setCustomContent] = useState('');
  // Structured frontmatter fields
  const [skillDesc, setSkillDesc] = useState('');
  const [skillHint, setSkillHint] = useState('');
  const [skillDisableSlash, setSkillDisableSlash] = useState(false);
  const [ruleTrigger, setRuleTrigger] = useState<RuleItem['trigger']>('always_on');
  const [ruleDesc, setRuleDesc] = useState('');
  const [ruleGlobs, setRuleGlobs] = useState('');
  const [agentDesc, setAgentDesc] = useState('');
  const [agentModel, setAgentModel] = useState('');
  const [agentSubagent, setAgentSubagent] = useState(true);
  const [agentMainAgent, setAgentMainAgent] = useState(false);
  const [agentToolsCsv, setAgentToolsCsv] = useState('');
  const [agentSkillsCsv, setAgentSkillsCsv] = useState('');
  const [agentExcludeDefaults, setAgentExcludeDefaults] = useState(false);

  // Companion file viewer/editor for multi-file Skills (ECO-CUST-02)
  const [companionModal, setCompanionModal] = useState<{
    skill: SkillItem;
    relFile: string;
    content: string;
    readOnly: boolean;
  } | null>(null);

  // Hook editor modal (ECO-CUST-05)
  const [hookModalOpen, setHookModalOpen] = useState(false);
  const [editingHookId, setEditingHookId] = useState<string | null>(null);
  const [hookEvent, setHookEvent] = useState<string>('PreToolUse');
  const [hookName, setHookName] = useState('');
  const [hookMatcher, setHookMatcher] = useState('');
  const [hookCommand, setHookCommand] = useState('');
  const [hookTimeout, setHookTimeout] = useState('15');
  const [hookScope, setHookScope] = useState<'global' | 'workspace'>('global');
  const [hookEnabled, setHookEnabled] = useState(true);

  // Automations create/edit form + runs expand (ECO-AUTO-01, ECO-AUTO-02)
  const [autoFormOpen, setAutoFormOpen] = useState(false);
  const [editingTrigger, setEditingTrigger] = useState<AutomationTrigger | null>(null);
  const [autoName, setAutoName] = useState('');
  const [autoHostId, setAutoHostId] = useState(selectedHostId);
  const [autoWorkspace, setAutoWorkspace] = useState(selectedWorkspace);
  const [autoModel, setAutoModel] = useState('');
  const [autoMode, setAutoMode] = useState('default');
  const [autoScheduleKind, setAutoScheduleKind] = useState<'cron' | 'once'>('cron');
  const [autoSchedule, setAutoSchedule] = useState('0 9 * * *');
  const [autoRunAt, setAutoRunAt] = useState('');
  const [autoTimezone, setAutoTimezone] = useState<string>(() => detectBrowserTimezone());
  const [autoReuseConv, setAutoReuseConv] = useState(false);
  const [autoExactTiming, setAutoExactTiming] = useState(false);
  const [autoMaxIterations, setAutoMaxIterations] = useState('');
  const [autoAccessGrants, setAutoAccessGrants] = useState<string[]>([]);
  const [autoExtraWorkspaces, setAutoExtraWorkspaces] = useState('');
  const [autoPrompt, setAutoPrompt] = useState('');
  const [expandedRunsId, setExpandedRunsId] = useState<string | null>(null);
  const [autoStatus, setAutoStatus] = useState<{ level: 'info' | 'error'; message: string } | null>(null);
  const [autoRunBusyId, setAutoRunBusyId] = useState<string | null>(null);
  const [autoSaving, setAutoSaving] = useState(false);

  const pluginsDisabled = Boolean(marketplace?.pluginsDisabled);
  const marketplaceDisabled = Boolean(marketplace?.marketplaceDisabled);

  const loadCustomizations = useCallback(async () => {
    setCustomError(null);
    const [skRes, ruRes, agRes, hkRes, wfRes] = await Promise.allSettled([
      api.listSkills(selectedHostId, selectedWorkspace),
      api.listRules(selectedHostId, selectedWorkspace),
      api.listAgents(selectedHostId, selectedWorkspace),
      api.listHooks(selectedHostId, selectedWorkspace),
      api.listWorkflows(selectedHostId, selectedWorkspace),
    ]);
    const failures: string[] = [];
    if (skRes.status === 'fulfilled') setSkills(skRes.value);
    else failures.push('Skills');
    if (ruRes.status === 'fulfilled') setRules(ruRes.value);
    else failures.push('Rules');
    if (agRes.status === 'fulfilled') setAgents(agRes.value);
    else failures.push('Subagents');
    if (hkRes.status === 'fulfilled') setHooks(hkRes.value);
    else failures.push('Hooks');
    if (wfRes.status === 'fulfilled') setWorkflows(wfRes.value);
    else failures.push('Workflows');
    if (failures.length > 0) {
      const first =
        [skRes, ruRes, agRes, hkRes, wfRes].find((r) => r.status === 'rejected') as
          | PromiseRejectedResult
          | undefined;
      setCustomError(
        `部分定制项加载失败：${failures.join('、')}${first?.reason instanceof Error ? ` — ${first.reason.message}` : ''}`,
      );
    }
  }, [selectedHostId, selectedWorkspace]);

  const loadPluginEcosystemMeta = useCallback(async () => {
    setEcoError(null);
    const [accRes, epRes] = await Promise.allSettled([
      api.getPluginAccounts(selectedHostId),
      api.listMcpAppEntrypoints(selectedHostId, selectedWorkspace),
    ]);
    const failures: string[] = [];
    if (accRes.status === 'fulfilled') setPluginAccounts(accRes.value);
    else {
      setPluginAccounts([]);
      failures.push('插件账号');
    }
    if (epRes.status === 'fulfilled') setMcpEntrypoints(epRes.value);
    else {
      setMcpEntrypoints([]);
      failures.push('MCP App 入口');
    }
    if (failures.length > 0) {
      const first = accRes.status === 'rejected' ? accRes.reason : epRes.status === 'rejected' ? epRes.reason : null;
      setEcoError(
        `加载失败：${failures.join('、')}${first instanceof Error ? ` — ${first.message}` : ''}`,
      );
    }
  }, [selectedHostId, selectedWorkspace]);

  const loadMarketplace = useCallback(
    async (refresh = false) => {
      setMarketLoading(true);
      setMarketError(null);
      try {
        const res = await api.getMarketplace({
          q: marketQuery.trim() || undefined,
          kind: marketKind,
          hostId: selectedHostId,
          refresh,
        });
        setMarketplace(res);
      } catch (err) {
        setMarketError(err instanceof Error ? err.message : '加载 Agent Marketplace 失败');
        setMarketplace((prev) => prev || { shelves: [], entries: [] });
      } finally {
        setMarketLoading(false);
      }
    },
    [marketQuery, marketKind, selectedHostId],
  );

  useEffect(() => {
    void refreshPlugins(selectedHostId);
    void refreshMcpServers(selectedHostId);
    void refreshAutomations();
    void refreshUsage(selectedHostId);
    void loadPluginEcosystemMeta();
  }, [
    selectedHostId,
    refreshPlugins,
    refreshMcpServers,
    refreshAutomations,
    refreshUsage,
    loadPluginEcosystemMeta,
  ]);

  useEffect(() => {
    if (tab === 'customizations') void loadCustomizations();
  }, [tab, selectedHostId, selectedWorkspace, loadCustomizations]);

  useEffect(() => {
    if (tab === 'plugins' && pluginsSubView === 'marketplace') {
      const timer = window.setTimeout(() => {
        void loadMarketplace(false);
      }, 200);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [tab, pluginsSubView, marketQuery, marketKind, selectedHostId, loadMarketplace]);

  // Handle customization://<dir> deep-link focus (ECO-PLUG-02)
  const loadPluginDetail = useCallback(
    async (pluginKey: string) => {
      const hostId = selectedHostId;
      const cacheKey = `${hostId}:${pluginKey}`;
      setPluginDetailErrors((prev) => ({ ...prev, [cacheKey]: '' }));
      const [detailRes, inspectRes] = await Promise.allSettled([
        api.getPluginDetail(pluginKey, hostId),
        api.inspectPlugin(pluginKey, hostId),
      ]);
      const errors: string[] = [];
      if (detailRes.status === 'fulfilled') {
        setPluginDetails((prev) => ({ ...prev, [cacheKey]: detailRes.value }));
      } else {
        errors.push(
          detailRes.reason instanceof Error ? detailRes.reason.message : '插件详情加载失败',
        );
      }
      if (inspectRes.status === 'fulfilled') {
        if (inspectRes.value?.inspection !== undefined) {
          setPluginInspections((prev) => ({ ...prev, [cacheKey]: inspectRes.value.inspection }));
        }
      } else {
        errors.push(inspectRes.reason instanceof Error ? inspectRes.reason.message : '插件 inspect 失败');
      }
      if (errors.length > 0) {
        setPluginDetailErrors((prev) => ({ ...prev, [cacheKey]: errors.join(' · ') }));
      }
    },
    [selectedHostId],
  );

  const focusPluginByDir = useCallback(
    (dir: string) => {
      if (!dir) return;
      setPluginsSubView('installed');
      const matched = plugins.find((p) => p.dir === dir || p.name === dir || p.id === dir);
      const key = matched ? matched.dir || matched.name : dir;
      setExpandedPluginKey(`${selectedHostId}:${key}`);
      void loadPluginDetail(key);
    },
    [plugins, selectedHostId, loadPluginDetail],
  );

  useEffect(() => {
    try {
      const pendingDir = sessionStorage.getItem('agy_focus_plugin_dir');
      if (pendingDir) {
        sessionStorage.removeItem('agy_focus_plugin_dir');
        focusPluginByDir(pendingDir);
      }
    } catch {
      // ignore
    }
    const onFocusEv = (ev: Event) => {
      const dir = (ev as CustomEvent<{ dir?: string }>).detail?.dir;
      if (dir) focusPluginByDir(dir);
    };
    window.addEventListener('agy:focus-plugin', onFocusEv);
    return () => window.removeEventListener('agy:focus-plugin', onFocusEv);
  }, [focusPluginByDir]);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await Promise.all([
        refreshBootstrap(),
        refreshPlugins(selectedHostId),
        refreshMcpServers(selectedHostId),
        refreshAutomations(),
        refreshUsage(selectedHostId),
        loadPluginEcosystemMeta(),
        pluginsSubView === 'marketplace' ? loadMarketplace(true) : Promise.resolve(),
        tab === 'customizations' ? loadCustomizations() : Promise.resolve(),
      ]);
    } finally {
      setRefreshing(false);
    }
  };

  const handleTogglePlugin = async (key: string, enabled: boolean) => {
    if (pluginsDisabled && enabled) {
      showToast('组织策略已禁用外部插件', 'warning');
      return;
    }
    setBusyPlugin(key);
    try {
      await togglePlugin(key, enabled, selectedHostId);
    } finally {
      setBusyPlugin(null);
    }
  };

  const handleExpandPlugin = async (p: PluginInfo) => {
    const key = p.dir || p.name;
    const cacheKey = `${selectedHostId}:${key}`;
    if (expandedPluginKey === cacheKey) {
      setExpandedPluginKey(null);
      return;
    }
    setExpandedPluginKey(cacheKey);
    if (!pluginDetails[cacheKey] || !(cacheKey in pluginInspections)) {
      await loadPluginDetail(key);
    }
  };

  const handleUpdatePlugin = async (p: PluginInfo) => {
    const key = p.dir || p.name;
    setBusyPlugin(key);
    try {
      const res = await api.updatePlugin(key, selectedHostId);
      await refreshPlugins(selectedHostId);
      showToast(res.output || `已更新插件：${p.displayName || p.name}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '更新插件失败', 'error');
    } finally {
      setBusyPlugin(null);
    }
  };

  const handleOpenVariablesModal = async (p: PluginInfo) => {
    const key = p.dir || p.name;
    setVarModalPlugin(p);
    const initialSpecs = p.variables || [];
    setVarSpecs(initialSpecs);
    const initMap: Record<string, string> = {};
    for (const v of initialSpecs) initMap[v.name] = v.value || '';
    setVarValues(initMap);
    try {
      const res = await api.getPluginVariables(key, selectedHostId);
      if (Array.isArray(res.variables)) {
        setVarSpecs(res.variables);
        const map: Record<string, string> = {};
        for (const v of res.variables) map[v.name] = v.value || '';
        setVarValues(map);
      }
    } catch {
      // keep manifest variables
    }
  };

  const handleSaveVariables = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!varModalPlugin) return;
    const key = varModalPlugin.dir || varModalPlugin.name;
    setSavingVars(true);
    try {
      await api.savePluginVariables(key, varValues, selectedHostId);
      await refreshPlugins(selectedHostId);
      await refreshMcpServers(selectedHostId);
      setVarModalPlugin(null);
      showToast('已保存插件 MCP 变量并重载服务');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '保存变量失败', 'error');
    } finally {
      setSavingVars(false);
    }
  };

  const handleInstallPlugin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!installTarget.trim() || installing || pluginsDisabled) return;
    setInstalling(true);
    try {
      const ok = await installPlugin(installTarget.trim(), selectedHostId);
      if (ok) {
        setInstallTarget('');
        void loadPluginEcosystemMeta();
      }
    } finally {
      setInstalling(false);
    }
  };

  const handleInstallFromMarketplace = async (entry: MarketplaceEntry) => {
    if (pluginsDisabled) {
      showToast('组织策略已禁用插件安装', 'warning');
      return;
    }
    setBusyPlugin(entry.id);
    try {
      const ok = await installPlugin(entry.id, selectedHostId);
      if (ok) {
        await loadMarketplace(true);
        await loadPluginEcosystemMeta();
      }
    } finally {
      setBusyPlugin(null);
    }
  };

  const handleLinkMarketplace = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!linkName.trim() || !linkTarget.trim()) return;
    setLinking(true);
    try {
      const res = await api.linkMarketplace(linkName.trim(), linkTarget.trim(), selectedHostId);
      showToast(res.output || `已链接市集：${linkName.trim()}`);
      setLinkModalOpen(false);
      setLinkName('');
      setLinkTarget('');
      await loadMarketplace(true);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '链接市集失败', 'error');
    } finally {
      setLinking(false);
    }
  };

  const handleMigrateAgentSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setMigrating(true);
    setMigrateOutput(null);
    try {
      const res = await api.importPlugins(migrateSource, selectedHostId);
      await refreshPlugins(selectedHostId);
      setMigrateOutput(res.output || `已从 ${migrateSource} 导入配置并生成插件包`);
      showToast(`已完成 ${migrateSource} 配置迁移`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '迁移导入失败';
      setMigrateOutput(msg);
      showToast(msg, 'error');
    } finally {
      setMigrating(false);
    }
  };

  const handleCreatePlugin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newPlugName.trim()) return;
    setCreatingPlug(true);
    try {
      const res = await api.createPlugin({
        name: newPlugName.trim(),
        description: newPlugDesc.trim() || undefined,
        includeSkill: newPlugIncludeSkill,
        includeMcp: newPlugIncludeMcp,
        includeAgent: newPlugIncludeAgent,
        workspace: selectedWorkspace,
        hostId: selectedHostId,
      });
      await refreshPlugins(selectedHostId);
      setCreatePluginOpen(false);
      setNewPlugName('');
      setNewPlugDesc('');
      showToast(res.pluginDir ? `已创建插件脚手架：${res.pluginDir}` : '已创建新插件');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '创建插件失败', 'error');
    } finally {
      setCreatingPlug(false);
    }
  };

  const handleValidatePlugins = async (target?: string) => {
    setValidating(true);
    try {
      const res = await validatePlugin(target, selectedHostId, validateStrict);
      setValidateOutput(res.output || (res.ok ? '校验通过' : '校验失败'));
    } finally {
      setValidating(false);
    }
  };

  const handleConnectPluginAccount = async (prov: PluginAccountInfo) => {
    setConnectingProvider(prov.providerId);
    try {
      const label = (accountLabelsDraft[prov.providerId] || '').trim() || undefined;
      const res = await api.startPluginAuth(prov.pluginDir || prov.pluginName, prov.providerId, {
        label,
        hostId: selectedHostId,
      });
      if (res.providers) setPluginAccounts(res.providers);
      if (res.authUrl) {
        await openExternalUrl(res.authUrl);
        showToast('已在浏览器打开 OAuth 授权页面');
      } else {
        await loadPluginEcosystemMeta();
        showToast(res.output || '已连接账号');
      }
      setAccountLabelsDraft((prev) => ({ ...prev, [prov.providerId]: '' }));
    } catch (err) {
      showToast(err instanceof Error ? err.message : '账号授权失败', 'error');
    } finally {
      setConnectingProvider(null);
    }
  };

  const handleDisconnectPluginAccount = async (prov: PluginAccountInfo, accountName: string) => {
    try {
      const res = await api.disconnectPluginAccount(
        prov.pluginDir || prov.pluginName,
        prov.providerId,
        accountName,
        selectedHostId,
      );
      if (res.providers) setPluginAccounts(res.providers);
      else await loadPluginEcosystemMeta();
      showToast(`已断开账号 ${accountName}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '断开账号失败', 'error');
    }
  };

  const handleLaunchSuggestedPrompt = async (promptText: string) => {
    if (activeSession && activeSession.hostId === selectedHostId) {
      insertIntoComposer(promptText);
      setScreen('chat');
      showToast('已填入推荐提示词');
      return;
    }
    await createSession({
      hostId: selectedHostId,
      workspace: selectedWorkspace,
      prompt: promptText,
    });
  };

  // ==================== MCP Handlers ====================
  const openAddMcpModal = () => {
    setEditingMcpName(null);
    setMcpName('');
    setMcpType('stdio');
    setMcpScope('global');
    setMcpCmdOrUrl('');
    setMcpArgs('');
    setMcpCwd('');
    setMcpTimeout('');
    setMcpEnvText('');
    setMcpHeadersText('');
    setMcpAddOpen(true);
  };

  const openEditMcpModal = (s: McpServerInfo) => {
    setEditingMcpName(s.name);
    setMcpName(s.name);
    setMcpType(s.type || (s.transport === 'http' ? 'http' : 'stdio'));
    setMcpScope(s.scope === 'workspace' ? 'workspace' : 'global');
    setMcpCmdOrUrl(s.commandOrUrl || '');
    setMcpArgs(formatShellArgs(s.args));
    setMcpCwd(s.cwd || '');
    setMcpTimeout(typeof s.timeoutSeconds === 'number' ? String(s.timeoutSeconds) : '');
    setMcpEnvText(
      s.env
        ? Object.entries(s.env)
            .map(([k, v]) => `${k}=${v}`)
            .join('\n')
        : '',
    );
    setMcpHeadersText(
      s.headers
        ? Object.entries(s.headers)
            .map(([k, v]) => `${k}: ${v}`)
            .join('\n')
        : '',
    );
    setMcpAddOpen(true);
  };

  const handleSaveMcp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!mcpName.trim() || !mcpCmdOrUrl.trim()) return;
    const args = mcpArgs.trim() ? parseShellArgs(mcpArgs) : undefined;
    const env = parseKeyValueLines(mcpEnvText);
    const headers = parseKeyValueLines(mcpHeadersText);
    const timeoutSeconds = mcpTimeout.trim() ? Number.parseInt(mcpTimeout.trim(), 10) : undefined;
    const extraPatch = {
      scope: mcpScope,
      workspace: mcpScope === 'workspace' ? selectedWorkspace : undefined,
      cwd: mcpCwd.trim() || undefined,
      ...(timeoutSeconds && !Number.isNaN(timeoutSeconds) ? { timeoutSeconds } : {}),
    };

    try {
      if (editingMcpName) {
        await api.updateMcpServer(editingMcpName, {
          hostId: selectedHostId,
          type: mcpType,
          commandOrUrl: mcpCmdOrUrl.trim(),
          args,
          env,
          headers,
          ...extraPatch,
        } as Parameters<typeof api.updateMcpServer>[1]);
        await refreshMcpServers(selectedHostId);
        showToast(`已更新 MCP：${editingMcpName}`);
        setMcpAddOpen(false);
        setEditingMcpName(null);
        return;
      }

      const ok = await addMcpServer({
        hostId: selectedHostId,
        name: mcpName.trim(),
        type: mcpType,
        commandOrUrl: mcpCmdOrUrl.trim(),
        args,
        env,
        headers,
      });
      if (ok) {
        if (extraPatch.cwd || extraPatch.timeoutSeconds || mcpScope === 'workspace') {
          await api
            .updateMcpServer(mcpName.trim(), {
              hostId: selectedHostId,
              type: mcpType,
              commandOrUrl: mcpCmdOrUrl.trim(),
              args,
              env,
              headers,
              ...extraPatch,
            } as Parameters<typeof api.updateMcpServer>[1])
            .catch(() => undefined);
          await refreshMcpServers(selectedHostId);
        }
        setMcpAddOpen(false);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '保存 MCP 失败', 'error');
    }
  };

  const handleReloadMcp = async (serverName: string) => {
    try {
      await api.reloadMcpServer(serverName, selectedHostId);
      await refreshMcpServers(selectedHostId);
      showToast(`已重载 MCP：${serverName}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '重载 MCP 失败', 'error');
    }
  };

  const handleStartMcpOAuth = async (serverName: string, directUrl?: string) => {
    if (directUrl) {
      await openExternalUrl(directUrl);
      return;
    }
    try {
      const res = await api.startMcpOAuth(serverName, selectedHostId);
      if (res.authUrl) {
        await openExternalUrl(res.authUrl);
        showToast('已在浏览器打开 MCP OAuth 登录');
      } else {
        showToast(res.output || '已触发 MCP OAuth 认证');
      }
      await refreshMcpServers(selectedHostId);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'MCP OAuth 失败', 'error');
    }
  };

  const handleToggleMcpToolPref = async (
    server: McpServerInfo,
    toolName: string,
    field: 'enabledTools' | 'eagerTools',
  ) => {
    const allToolNames = server.toolDetails?.map((t) => t.name) || server.tools || [];
    const currentList =
      field === 'enabledTools'
        ? server.enabledTools || allToolNames
        : server.eagerTools || server.toolDetails?.filter((t) => t.eager).map((t) => t.name) || [];
    const exists = currentList.includes(toolName);
    const nextList = exists ? currentList.filter((t) => t !== toolName) : [...currentList, toolName];
    try {
      await api.updateMcpServer(server.name, {
        hostId: selectedHostId,
        [field]: nextList,
      } as Parameters<typeof api.updateMcpServer>[1]);
      await refreshMcpServers(selectedHostId);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '更新工具配置失败', 'error');
    }
  };

  const handleExpandMcp = async (server: McpServerInfo) => {
    const mcpKey = `${selectedHostId}:${server.name}`;
    if (expandedMcp === mcpKey) {
      setExpandedMcp(null);
      return;
    }
    setExpandedMcp(mcpKey);
    if (!mcpResourcesByServer[mcpKey]) {
      await loadMcpResources(server);
    }
  };

  const loadMcpResources = async (server: McpServerInfo) => {
    const hostId = selectedHostId;
    const mcpKey = `${hostId}:${server.name}`;
    setMcpResourceErrors((prev) => ({ ...prev, [mcpKey]: '' }));
    try {
      const fetched = await api.listMcpResources(server.name, hostId);
      setMcpResourcesByServer((prev) => ({
        ...prev,
        [mcpKey]: fetched.length > 0 ? fetched : server.resources || [],
      }));
    } catch (err) {
      setMcpResourcesByServer((prev) => ({
        ...prev,
        [mcpKey]: server.resources || [],
      }));
      setMcpResourceErrors((prev) => ({
        ...prev,
        [mcpKey]: err instanceof Error ? err.message : '读取 MCP 资源失败',
      }));
    }
  };

  const handleOpenMcpApp = (server: McpServerInfo, overrideUri?: string) => {
    const entry = mcpEntrypoints.find(
      (ep) => ep.serverName === server.name && (!overrideUri || ep.resourceUri === overrideUri),
    );
    const uiRes =
      overrideUri ||
      entry?.resourceUri ||
      server.resources?.find((r) => r.uri.startsWith('ui://') || r.isApp)?.uri ||
      server.toolDetails?.find((t) => t.uiResourceUri)?.uiResourceUri ||
      `ui://${server.name}/index.html`;
    setActiveMcpApp({
      serverName: server.name,
      resourceUri: uiRes,
      title: entry?.title || `${server.name} · MCP App`,
      entrypoint: entry,
    });
  };

  const handleReadMcpResource = async (serverName: string, uri: string) => {
    if (uri.startsWith('ui://')) {
      const srv = mcpServers.find((s) => s.name === serverName);
      if (srv) handleOpenMcpApp(srv, uri);
      return;
    }
    try {
      const res = await api.readMcpResource(serverName, uri, selectedHostId);
      setReadingResourceContent({
        serverName,
        uri,
        text: res.text || JSON.stringify(res, null, 2),
      });
    } catch (err) {
      showToast(err instanceof Error ? err.message : '读取 MCP 资源失败', 'error');
    }
  };

  // ==================== Customizations Handlers ====================
  const openNewCustomization = (presetName?: string) => {
    setCustomReadOnly(false);
    setCustomName(presetName || '');
    setCustomScope('workspace');
    setCustomContent('');
    setSkillDesc('');
    setSkillHint('');
    setSkillDisableSlash(false);
    setRuleTrigger('always_on');
    setRuleDesc('');
    setRuleGlobs('');
    setAgentDesc('');
    setAgentModel('');
    setAgentSubagent(true);
    setAgentMainAgent(false);
    setAgentToolsCsv('');
    setAgentSkillsCsv('');
    setAgentExcludeDefaults(false);
    setCustomEditOpen(true);
  };

  const handleSaveCustom = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!customName.trim() || customReadOnly) return;
    try {
      if (customKind === 'skills') {
        const finalContent = buildSkillMarkdown(customContent, {
          name: customName.trim(),
          description: skillDesc,
          inputHint: skillHint,
          disableSlashCommand: skillDisableSlash,
        });
        const list = await api.saveSkill({
          name: customName.trim(),
          content: finalContent,
          description: skillDesc.trim() || undefined,
          inputHint: skillHint.trim() || undefined,
          disableSlashCommand: skillDisableSlash,
          hostId: selectedHostId,
          workspace: selectedWorkspace,
          scope: customScope,
        });
        setSkills(list);
      } else if (customKind === 'rules') {
        const finalContent = buildRuleMarkdown(customContent, {
          trigger: ruleTrigger,
          description: ruleDesc,
          globs: ruleGlobs,
        });
        const list = await api.saveRule({
          name: customName.trim(),
          content: finalContent,
          trigger: ruleTrigger,
          description: ruleDesc.trim() || undefined,
          globs: ruleGlobs
            .split(',')
            .map((g) => g.trim())
            .filter(Boolean),
          hostId: selectedHostId,
          workspace: selectedWorkspace,
          scope: customScope,
        });
        setRules(list);
      } else if (customKind === 'agents') {
        const finalContent = buildAgentMarkdown(customContent, {
          name: customName.trim(),
          description: agentDesc,
          model: agentModel,
          subagent: agentSubagent,
          mainAgent: agentMainAgent,
          toolsCsv: agentToolsCsv,
          skillsCsv: agentSkillsCsv,
          excludeDefaultComponents: agentExcludeDefaults,
        });
        const list = await api.saveAgent({
          name: customName.trim(),
          content: finalContent,
          description: agentDesc.trim() || undefined,
          model: agentModel.trim() || undefined,
          subagent: agentSubagent,
          mainAgent: agentMainAgent,
          tools: agentToolsCsv.split(',').map((t) => t.trim()).filter(Boolean),
          skills: agentSkillsCsv.split(',').map((s) => s.trim()).filter(Boolean),
          excludeDefaultComponents: agentExcludeDefaults,
          hostId: selectedHostId,
          workspace: selectedWorkspace,
          scope: customScope,
        });
        setAgents(list);
      } else if (customKind === 'workflows') {
        const list = await api.saveWorkflow({
          name: customName.trim(),
          content: customContent,
          hostId: selectedHostId,
          workspace: selectedWorkspace,
          scope: customScope,
        });
        setWorkflows(list);
      }
      setCustomEditOpen(false);
      showToast('已保存配置');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '保存失败', 'error');
    }
  };

  const handleToggleSkillEnabled = async (item: SkillItem) => {
    if (isSkillReadOnly(item)) {
      showToast('内置或插件提供的 Skill 为只读项，请通过启用/停用对应插件管理', 'warning');
      return;
    }
    const nextEnabled = item.enabled === false;
    try {
      const list = await api.saveSkill({
        ...item,
        name: item.name,
        content: item.content || '',
        enabled: nextEnabled,
        hostId: selectedHostId,
        workspace: selectedWorkspace,
        scope: item.scope === 'workspace' ? 'workspace' : 'global',
      });
      setSkills(list);
      showToast(`${item.name} 已${nextEnabled ? '启用' : '停用'}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '切换 Skill 状态失败', 'error');
    }
  };

  const handleToggleRuleEnabled = async (item: RuleItem) => {
    if (isRuleReadOnly(item)) {
      showToast('插件或内置 Rule 为只读项，无法切换启用状态', 'warning');
      return;
    }
    const nextEnabled = item.enabled === false;
    try {
      const list = await api.saveRule({
        ...item,
        name: item.name,
        content: item.content || '',
        enabled: nextEnabled,
        hostId: selectedHostId,
        workspace: selectedWorkspace,
        scope: item.scope === 'workspace' ? 'workspace' : 'global',
      });
      setRules(list);
      showToast(`${item.name} 已${nextEnabled ? '启用' : '停用'}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '切换 Rule 状态失败', 'error');
    }
  };

  const handleToggleAgentEnabled = async (item: CustomAgentItem) => {
    if (isAgentReadOnly(item)) {
      showToast('插件或内置 Subagent 为只读项，无法切换启用状态', 'warning');
      return;
    }
    const nextEnabled = item.enabled === false;
    try {
      const list = await api.saveAgent({
        ...item,
        name: item.name,
        content: item.content || item.promptBody || '',
        enabled: nextEnabled,
        hostId: selectedHostId,
        workspace: selectedWorkspace,
        scope: item.scope === 'workspace' ? 'workspace' : 'global',
      });
      setAgents(list);
      showToast(`${item.name} 已${nextEnabled ? '启用' : '停用'}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '切换 Agent 状态失败', 'error');
    }
  };

  const handleOpenCompanionFile = async (skill: SkillItem, relFile: string) => {
    const dirPath = skill.path.replace(/\/SKILL\.md$/i, '');
    const fullPath = `${dirPath}/${relFile}`;
    try {
      const res = await api.readWorkspaceFile(selectedHostId, dirPath, relFile);
      setCompanionModal({
        skill,
        relFile,
        content: res.content || '',
        readOnly: Boolean(skill.isBuiltin || skill.scope === 'plugin'),
      });
    } catch {
      openAuxPane('files', fullPath);
    }
  };

  const handleSaveCompanionFile = async () => {
    if (!companionModal || companionModal.readOnly) return;
    const dirPath = companionModal.skill.path.replace(/\/SKILL\.md$/i, '');
    try {
      await api.writeWorkspaceFile(selectedHostId, dirPath, companionModal.relFile, companionModal.content);
      setCompanionModal(null);
      showToast(`已保存附属文件 ${companionModal.relFile}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '保存附属文件失败', 'error');
    }
  };

  const handleDeleteCustom = async (item: { name: string; scope: string; path: string }) => {
    const scope: 'global' | 'workspace' = item.scope === 'workspace' ? 'workspace' : 'global';
    try {
      if (customKind === 'skills') {
        setSkills(
          await api.deleteSkill({
            path: item.path,
            name: item.name,
            scope,
            workspace: selectedWorkspace,
            hostId: selectedHostId,
          }),
        );
      } else if (customKind === 'rules') {
        setRules(
          await api.deleteRule({
            path: item.path,
            name: item.name,
            scope,
            workspace: selectedWorkspace,
            hostId: selectedHostId,
          }),
        );
      } else if (customKind === 'agents') {
        setAgents(
          await api.deleteAgent({
            path: item.path,
            name: item.name,
            scope,
            workspace: selectedWorkspace,
            hostId: selectedHostId,
          }),
        );
      } else if (customKind === 'workflows') {
        setWorkflows(
          await api.deleteWorkflow({
            path: item.path,
            name: item.name,
            scope,
            workspace: selectedWorkspace,
            hostId: selectedHostId,
          }),
        );
      }
      showToast('已删除');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '删除失败', 'error');
    }
  };

  const handleSaveHook = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!hookCommand.trim()) return;
    try {
      const timeoutNum = hookTimeout.trim() ? Number.parseInt(hookTimeout.trim(), 10) : undefined;
      const list = await api.saveHook({
        ...(editingHookId ? { id: editingHookId } : {}),
        event: hookEvent,
        name: hookName.trim() || undefined,
        matcher: hookMatcher.trim() || undefined,
        command: hookCommand.trim(),
        timeout: timeoutNum && !Number.isNaN(timeoutNum) ? timeoutNum : undefined,
        enabled: hookEnabled,
        scope: hookScope,
        workspace: selectedWorkspace,
        hostId: selectedHostId,
      });
      setHooks(list);
      setHookModalOpen(false);
      setEditingHookId(null);
      showToast('已保存事件钩子 (hooks.json)');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '保存 Hook 失败', 'error');
    }
  };

  const handleToggleHook = async (h: HookItem) => {
    if (h.scope === 'plugin') {
      showToast('插件内置 Hook 请通过启用/停用对应插件管理', 'warning');
      return;
    }
    try {
      const list = await api.saveHook({
        ...h,
        enabled: !h.enabled,
        scope: h.scope === 'workspace' ? 'workspace' : 'global',
        workspace: selectedWorkspace,
        hostId: selectedHostId,
      });
      setHooks(list);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '切换 Hook 失败', 'error');
    }
  };

  const handleDeleteHook = async (h: HookItem) => {
    try {
      const list = await api.deleteHook({
        id: h.id,
        event: h.event,
        command: h.command,
        scope: h.scope === 'workspace' ? 'workspace' : 'global',
        workspace: selectedWorkspace,
        hostId: selectedHostId,
      });
      setHooks(list);
      showToast('已移除事件钩子');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '删除 Hook 失败', 'error');
    }
  };

  const handleMigrateWorkflows = async (wf?: WorkflowItem) => {
    try {
      const res = await api.migrateWorkflows({
        hostId: selectedHostId,
        workspace: selectedWorkspace,
        ...(wf ? { name: wf.name, path: wf.path } : {}),
      });
      if (res.skills) setSkills(res.skills);
      if (res.workflows) setWorkflows(res.workflows);
      else await loadCustomizations();
      showToast(
        res.migrated?.length
          ? `已迁移 ${res.migrated.length} 个旧版 Workflow 为 SKILL.md`
          : '已完成 Workflow 迁移检查',
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : '迁移 Workflow 失败', 'error');
    }
  };

  // ==================== Automations Handlers ====================
  const openCreateAutomation = () => {
    setEditingTrigger(null);
    setAutoName('');
    setAutoHostId(selectedHostId);
    setAutoWorkspace(selectedWorkspace);
    setAutoModel('');
    setAutoMode('default');
    setAutoScheduleKind('cron');
    setAutoSchedule('0 9 * * *');
    setAutoRunAt('');
    setAutoTimezone(detectBrowserTimezone());
    setAutoReuseConv(false);
    setAutoExactTiming(false);
    setAutoMaxIterations('');
    setAutoAccessGrants([]);
    setAutoExtraWorkspaces('');
    setAutoPrompt('');
    setAutoFormOpen(true);
  };

  const openEditAutomation = (t: AutomationTrigger) => {
    setEditingTrigger(t);
    setAutoName(t.name);
    setAutoHostId(t.hostId || selectedHostId);
    setAutoWorkspace(t.workspace || selectedWorkspace);
    setAutoModel(t.model || '');
    setAutoMode(t.mode || 'default');
    setAutoScheduleKind(t.scheduleKind || 'cron');
    setAutoSchedule(t.schedule || '0 9 * * *');
    setAutoRunAt(t.runAt || '');
    setAutoTimezone(t.timezone || detectBrowserTimezone());
    setAutoReuseConv(Boolean(t.reuseConversation));
    setAutoExactTiming(Boolean(t.exactTiming));
    setAutoMaxIterations(typeof t.maxIterations === 'number' ? String(t.maxIterations) : '');
    setAutoAccessGrants(t.agentPermissions?.accessGrants || []);
    setAutoExtraWorkspaces((t.agentPermissions?.workspaceUris || []).join(', '));
    setAutoPrompt(t.prompt);
    setAutoFormOpen(true);
  };

  const handleSaveAutomation = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!autoName.trim() || !autoPrompt.trim()) return;
    const maxIter = autoMaxIterations.trim() ? Number.parseInt(autoMaxIterations.trim(), 10) : undefined;
    const extraUris = autoExtraWorkspaces
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const primaryWs = autoWorkspace.trim() || selectedWorkspace;
    const workspaceUris = Array.from(new Set([primaryWs, ...extraUris]));

    const payload: Omit<AutomationTrigger, 'id' | 'source'> = {
      name: autoName.trim(),
      hostId: autoHostId || selectedHostId,
      workspace: primaryWs,
      scheduleKind: autoScheduleKind,
      schedule:
        autoScheduleKind === 'once'
          ? autoRunAt.trim() || 'once'
          : autoSchedule.trim() || '0 9 * * *',
      ...(autoScheduleKind === 'once' && autoRunAt.trim() ? { runAt: autoRunAt.trim() } : {}),
      timezone: autoTimezone.trim() || detectBrowserTimezone(),
      model: autoModel || undefined,
      mode: autoMode || undefined,
      reuseConversation: autoReuseConv,
      exactTiming: autoExactTiming,
      ...(maxIter && !Number.isNaN(maxIter) ? { maxIterations: maxIter } : {}),
      agentPermissions: {
        workspaceUris,
        accessGrants: autoAccessGrants,
      },
      prompt: autoPrompt.trim(),
      enabled: editingTrigger ? editingTrigger.enabled : true,
    };

    setAutoSaving(true);
    setAutoStatus(null);
    try {
      if (editingTrigger) {
        if (editingTrigger.source === 'dsh') {
          await api.updateAutomation(editingTrigger.id, {
            hostId: editingTrigger.hostId || payload.hostId,
            enabled: payload.enabled,
            ...(editingTrigger.updatedAt ? { expectedUpdatedAt: editingTrigger.updatedAt } : {}),
            patch: payload as unknown as Record<string, unknown>,
          } as unknown as Partial<AutomationTrigger>);
        } else {
          await api.updateAutomation(editingTrigger.id, payload);
        }
        await refreshAutomations();
        setAutoFormOpen(false);
        setEditingTrigger(null);
        setAutoStatus({ level: 'info', message: `已更新 DSH 定时任务：${payload.name}` });
        showToast('已更新 DSH 定时任务');
        return;
      }
      const created = await api.createAutomation(payload);
      await refreshAutomations();
      const createdName = created?.name || payload.name;
      setAutoFormOpen(false);
      setAutoName('');
      setAutoPrompt('');
      setAutoStatus({ level: 'info', message: `已创建定时任务：${createdName}` });
      showToast(`已创建定时任务：${createdName}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '保存定时任务失败';
      setAutoStatus({ level: 'error', message: `${editingTrigger ? '更新' : '创建'}定时任务失败：${msg}` });
      showToast(msg, 'error');
    } finally {
      setAutoSaving(false);
    }
  };

  const handleRunAutomationNow = async (t: AutomationTrigger) => {
    setAutoRunBusyId(t.id);
    setAutoStatus(null);
    try {
      const res = await api.runAutomation(t.id);
      await refreshAutomations();
      const name = res?.name || t.name;
      setAutoStatus({ level: 'info', message: `已触发执行：${name}` });
      showToast(`已触发执行：${name}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '触发执行失败';
      setAutoStatus({ level: 'error', message: `立即运行失败（${t.name}）：${msg}` });
      showToast(msg, 'error');
    } finally {
      setAutoRunBusyId(null);
    }
  };

  const handleToggleAutomationEnabled = async (t: AutomationTrigger) => {
    const nextEnabled = !t.enabled;
    try {
      await api.updateAutomation(t.id, {
        hostId: t.hostId,
        enabled: nextEnabled,
      });
      await refreshAutomations();
      setAutoStatus({
        level: 'info',
        message: `${t.name} 已${nextEnabled ? '启用' : '暂停'}`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : '更新任务状态失败';
      setAutoStatus({ level: 'error', message: `更新定时任务失败：${msg}` });
      showToast(msg, 'error');
    }
  };

  const enabledPlugins = plugins.filter((p) => p.enabled).length;
  const hostModels = modelsByHost[autoHostId] || models;
  const shortWorkspaceLabel =
    selectedWorkspace === '~'
      ? '~'
      : selectedWorkspace.split('/').filter(Boolean).pop() || selectedWorkspace;

  // Compute 20k Rule Token Budget (ECO-CUST-03)
  const totalRuleTokens = useMemo(() => {
    return rules
      .filter((r) => r.enabled !== false)
      .reduce((acc, r) => {
        if (typeof r.estTokens === 'number') return acc + r.estTokens;
        if (typeof r.sizeBytes === 'number') return acc + Math.ceil(r.sizeBytes / 4);
        return acc + Math.ceil((r.content?.length || 0) / 4);
      }, 0);
  }, [rules]);

  const legacyWorkflowsCount = useMemo(
    () => workflows.filter((w) => w.legacy || w.kind !== 'python').length,
    [workflows],
  );

  return (
    <div className="flex flex-col h-full w-full relative z-10 overflow-hidden anim-in">
      {/* Top Chrome Header — 2 clean PRTS bars */}
      <div className="g-chrome-top prts-halftone border-b g-rule shrink-0 z-20 safe-top safe-x relative">
        {/* Bar 1 (46px): Back + Title + compact Host·Workspace chip + Refresh */}
        <div className="px-2.5 h-[46px] flex items-center gap-1.5 relative z-10">
          <button
            type="button"
            onClick={() => goBackScreen('home')}
            aria-label="返回上一页"
            className="g-ghost w-9 h-9 flex items-center justify-center shrink-0"
          >
            <IconBack />
          </button>
          <span className="text-[14px] font-semibold tracking-[-0.01em] g-ink-1 shrink-0">
            扩展中心
          </span>
          <button
            type="button"
            onClick={() => setContextPopoverOpen((v) => !v)}
            aria-label="切换目标主机与工作区"
            aria-expanded={contextPopoverOpen}
            className={`flex-1 min-w-0 h-8 px-2 r-xs border font-mono text-[11px] flex items-center gap-1.5 truncate transition ${
              contextPopoverOpen
                ? 'g-card-2 border-[var(--g-cyan-ring)] g-cyan'
                : 'g-card border-[var(--g-rule)] g-ink-2'
            }`}
          >
            <IconFolder className="w-3.5 h-3.5 g-cyan shrink-0" />
            <span className="truncate">
              {selectedHost?.name || selectedHostId} · {shortWorkspaceLabel}
            </span>
          </button>
          <button
            type="button"
            onClick={() => void handleRefresh()}
            aria-label="刷新插件与 MCP"
            className="g-ghost w-9 h-9 flex items-center justify-center g-cyan shrink-0"
          >
            <IconRestart className={refreshing ? 'animate-spin' : ''} />
          </button>
        </div>

        {/* Collapsible Host · Workspace Context Picker Popover */}
        {contextPopoverOpen && (
          <div className="px-3 pb-2.5 pt-2 border-t g-rule bg-[var(--g-surface-2)] space-y-2 relative z-20">
            {hosts.length > 0 && (
              <div className="flex items-center gap-2 text-[11px] font-mono">
                <span className="g-ink-3 w-12 shrink-0">主机:</span>
                <select
                  aria-label="选择目标主机"
                  value={selectedHostId}
                  onChange={(e) => setSelectedHostId(e.target.value)}
                  className="flex-1 h-8 px-2 r-xs bg-[var(--g-glass-card)] border g-rule text-[11.5px] font-mono g-ink-1 no-ios-zoom"
                >
                  {hosts.map((h) => (
                    <option key={h.id} value={h.id}>
                      {h.name}
                    </option>
                  ))}
                </select>
              </div>
            )}
            <div className="flex items-center gap-2 text-[11px] font-mono">
              <span className="g-ink-3 w-12 shrink-0">工作区:</span>
              {customWsEditing ? (
                <input
                  type="text"
                  value={selectedWorkspace}
                  onChange={(e) => setSelectedWorkspace(e.target.value)}
                  onBlur={() => setCustomWsEditing(false)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') setCustomWsEditing(false);
                  }}
                  autoFocus
                  className="flex-1 h-8 px-2 r-xs bg-[var(--g-glass-card)] border g-rule-2 text-[11.5px] font-mono g-ink-1 outline-none"
                />
              ) : (
                <select
                  aria-label="选择目标工作区"
                  value={selectedWorkspace}
                  onChange={(e) => {
                    if (e.target.value === '__custom__') {
                      setCustomWsEditing(true);
                    } else {
                      setSelectedWorkspace(e.target.value);
                    }
                  }}
                  className="flex-1 min-w-0 h-8 px-2 r-xs bg-[var(--g-glass-card)] border g-rule text-[11.5px] font-mono g-ink-1 truncate no-ios-zoom"
                >
                  {availableWorkspaces.map((w) => (
                    <option key={w} value={w}>
                      {w}
                    </option>
                  ))}
                  <option value="__custom__">+ 输入自定义路径...</option>
                </select>
              )}
              <button
                type="button"
                onClick={() => setContextPopoverOpen(false)}
                className="g-ghost h-8 px-2 text-[11px] g-cyan shrink-0"
              >
                完成
              </button>
            </div>
          </div>
        )}

        {/* Bar 2: Single scrollable PRTS segmented tab strip */}
        <div className="px-2.5 h-10 border-t g-rule flex items-center gap-1 overflow-x-auto no-scrollbar relative z-10">
          {(
            [
              {
                id: 'plugins-installed',
                label: `插件 ${enabledPlugins}/${plugins.length}`,
                active: tab === 'plugins' && (pluginsSubView === 'installed' || pluginsSubView === 'accounts'),
                onClick: () => {
                  setTab('plugins');
                  if (pluginsSubView !== 'accounts') setPluginsSubView('installed');
                },
              },
              {
                id: 'marketplace',
                label: '市集',
                active: tab === 'plugins' && pluginsSubView === 'marketplace',
                onClick: () => {
                  setTab('plugins');
                  setPluginsSubView('marketplace');
                },
              },
              {
                id: 'mcp',
                label: `MCP ${mcpServers.length}`,
                active: tab === 'plugins' && pluginsSubView === 'mcp',
                onClick: () => {
                  setTab('plugins');
                  setPluginsSubView('mcp');
                },
              },
              {
                id: 'customizations',
                label: '定制',
                active: tab === 'customizations',
                onClick: () => setTab('customizations'),
              },
              {
                id: 'automations',
                label: `自动 ${triggers.length}`,
                active: tab === 'automations',
                onClick: () => setTab('automations'),
              },
            ] as const
          ).map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={item.onClick}
              className={`relative h-full px-2 sm:px-2.5 text-[11.5px] sm:text-[12px] font-mono whitespace-nowrap shrink-0 transition flex items-center ${
                item.active ? 'g-cyan font-semibold' : 'g-ink-3 hover:g-ink-1'
              }`}
            >
              <span>{item.label}</span>
              {item.active && <span className="g-tab-glow" />}
            </button>
          ))}
        </div>
        <div className="prts-stripe-cyan" />
      </div>

      <div className="flex-1 overflow-y-auto phone-scroll safe-px-35 py-3.5 safe-bottom">
        <div className="max-w-[920px] mx-auto space-y-4">
        {/* ==================== TAB 1: PLUGINS, MARKETPLACE, ACCOUNTS & MCP ==================== */}
        {tab === 'plugins' && (
          <>
            {pluginsDisabled && (
              <div
                className="g-card r-sm p-2.5 border flex items-center gap-2 text-[11.5px]"
                style={{ borderColor: 'var(--g-ochre)', background: 'var(--g-ochre-soft)' }}
              >
                <IconShield className="g-ink-1 shrink-0" />
                <span className="g-ink-1">
                  企业管理员策略已启用 <code className="font-mono">pluginControls.pluginsDisabled</code>，外部插件安装与启用已锁定。
                </span>
              </div>
            )}

            {ecoError && (
              <div
                className="g-card r-sm p-2.5 border flex items-center justify-between gap-2 text-[11px] font-mono text-rose-400"
                style={{ borderColor: 'var(--g-red)', background: 'var(--g-red-soft)' }}
              >
                <span className="break-words">{ecoError}</span>
                <button
                  type="button"
                  onClick={() => void loadPluginEcosystemMeta()}
                  className="g-card h-6 px-2 r-xs text-[10px] font-mono g-cyan shrink-0"
                >
                  重试
                </button>
              </div>
            )}

            {pluginsSubView !== 'mcp' && (
            <section className="space-y-2.5">
              {/* Compact Inline Sub-Actions Bar */}
              <div className="flex items-center justify-between gap-2 flex-wrap">
                {pluginsSubView !== 'marketplace' ? (
                  <div className="flex items-center gap-1 p-0.5 r-xs g-card border g-rule">
                    {(
                      [
                        ['installed', `已安装 (${enabledPlugins}/${plugins.length})`],
                        ['accounts', `账号授权 (${pluginAccounts.length})`],
                      ] as Array<[PluginsSubView, string]>
                    ).map(([id, lbl]) => (
                      <button
                        key={id}
                        type="button"
                        onClick={() => setPluginsSubView(id)}
                        className={`h-7 px-2.5 r-xs text-[11px] font-mono transition ${
                          pluginsSubView === id
                            ? 'bg-[var(--g-cyan-soft)] g-cyan font-semibold'
                            : 'g-ink-3 hover:g-ink-1'
                        }`}
                      >
                        {lbl}
                      </button>
                    ))}
                  </div>
                ) : (
                  <span className="text-[11px] font-mono g-ink-3">AGENT MARKETPLACE · 插件与技能市集</span>
                )}

                <div className="flex items-center gap-2 text-[11px] font-mono">
                  <button
                    type="button"
                    onClick={() => setCreatePluginOpen(true)}
                    className="g-cyan hover:underline flex items-center gap-0.5"
                  >
                    <IconPlus className="w-3 h-3" />
                    <span>创建</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setMigrateModalOpen(true)}
                    className="g-cyan hover:underline"
                  >
                    迁移导入
                  </button>
                  <button
                    type="button"
                    onClick={() => setLinkModalOpen(true)}
                    className="g-ink-2 hover:g-cyan"
                  >
                    链接市集
                  </button>
                  <button
                    type="button"
                    disabled={validating}
                    onClick={() => void handleValidatePlugins(installTarget.trim() || undefined)}
                    className="g-ink-2 hover:g-cyan"
                  >
                    {validating ? '校验中...' : '校验'}
                  </button>
                </div>
              </div>

              {/* ---------------- Sub-View A: Installed Plugins ---------------- */}
              {pluginsSubView === 'installed' && (
                <>
                  <form onSubmit={(e) => void handleInstallPlugin(e)} className="flex items-center gap-1.5">
                    <input
                      type="text"
                      value={installTarget}
                      onChange={(e) => setInstallTarget(e.target.value)}
                      disabled={pluginsDisabled}
                      placeholder="安装插件 ID (marketplace/plugin/slug)、Git URL 或本地路径..."
                      className="flex-1 h-8 px-2.5 rounded-lg bg-[var(--g-glass-card)] border g-rule-2 text-[12px] font-mono g-ink-1 outline-none disabled:opacity-50"
                    />
                    <button
                      type="submit"
                      disabled={installing || !installTarget.trim() || pluginsDisabled}
                      aria-label="安装插件"
                      className="g-cta h-8 px-3 text-[11.5px] font-medium shrink-0"
                    >
                      {installing ? '安装中' : '安装'}
                    </button>
                  </form>

                  {validateOutput && (
                    <div className="g-card r-sm p-2.5 space-y-1.5">
                      <div className="flex items-center justify-between text-[10.5px] font-mono g-cyan">
                        <div className="flex items-center gap-2">
                          <span>校验插件</span>
                          <label className="flex items-center gap-1 g-ink-3 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={validateStrict}
                              onChange={(e) => setValidateStrict(e.target.checked)}
                            />
                            <span>--strict</span>
                          </label>
                        </div>
                        <button type="button" onClick={() => setValidateOutput(null)} className="g-ink-3">
                          关闭
                        </button>
                      </div>
                      <pre className="m-0 text-[10.5px] font-mono g-ink-2 whitespace-pre-wrap max-h-32 overflow-y-auto">
                        {validateOutput}
                      </pre>
                    </div>
                  )}

                  <div className="g-card r-sm divide-y divide-[var(--g-rule)] overflow-hidden">
                    {plugins.length === 0 ? (
                      <div className="p-5 text-center text-[12.5px] g-ink-3 space-y-2">
                        <div>暂无已安装插件</div>
                        <button
                          type="button"
                          onClick={() => setPluginsSubView('marketplace')}
                          className="g-cta h-7 px-3 text-[11px] font-mono"
                        >
                          浏览 Agent Marketplace →
                        </button>
                      </div>
                    ) : (
                      plugins.map((p) => {
                        const key = p.dir || p.name;
                        const cacheKey = `${selectedHostId}:${key}`;
                        const detail = pluginDetails[cacheKey] || p;
                        const isExpanded = expandedPluginKey === cacheKey;
                        const detailError = pluginDetailErrors[cacheKey];
                        const inspection = pluginInspections[cacheKey];
                        const hasInspection = cacheKey in pluginInspections;
                        const isBuiltin = Boolean(p.isBuiltin || p.scope === 'builtin');
                        const matchingProviders = pluginAccounts.filter(
                          (pa) => pa.pluginDir === key || pa.pluginName === p.name,
                        );

                        return (
                          <div key={key} className="px-3 py-2.5 space-y-2">
                            <div className="flex items-center justify-between gap-2">
                              <button
                                type="button"
                                onClick={() => void handleExpandPlugin(p)}
                                className="min-w-0 flex-1 text-left"
                              >
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  {isExpanded ? (
                                    <IconChevDown className="g-cyan" />
                                  ) : (
                                    <IconChevRight className="g-ink-3" />
                                  )}
                                  <span className="text-[13px] font-semibold g-ink-1 truncate">
                                    {p.displayName || p.name}
                                  </span>
                                  {p.dir && p.dir !== (p.displayName || p.name) && (
                                    <span className="text-[10px] font-mono g-ink-4 truncate">({p.dir})</span>
                                  )}
                                  {p.version && (
                                    <span className="text-[10px] font-mono g-ink-3 shrink-0">v{p.version}</span>
                                  )}
                                  {p.scope && (
                                    <span className="prts-native-tag uppercase shrink-0">{p.scope}</span>
                                  )}
                                  {p.needsSetup && (
                                    <span className="prts-warn-tag shrink-0">⚠ 待配置</span>
                                  )}
                                  {p.needsSignIn && (
                                    <span className="prts-warn-tag shrink-0">⚠ 待登录</span>
                                  )}
                                </div>
                                {(p.description || p.components || p.source) && (
                                  <div className="text-[11px] g-ink-3 truncate mt-0.5">
                                    {p.description || p.components || p.source}
                                  </div>
                                )}
                              </button>

                              <div className="flex items-center gap-1 shrink-0">
                                {(p.needsSetup || (p.variables && p.variables.length > 0)) && (
                                  <button
                                    type="button"
                                    onClick={() => void handleOpenVariablesModal(p)}
                                    className="g-card h-6 px-2 r-xs text-[10px] font-mono g-cyan"
                                  >
                                    配置变量
                                  </button>
                                )}

                                {!isBuiltin && (
                                  <button
                                    type="button"
                                    disabled={busyPlugin === key}
                                    onClick={() => void handleUpdatePlugin(p)}
                                    title="从市集或源更新插件"
                                    className={`g-card h-6 px-2 r-xs text-[10px] font-mono ${
                                      p.updatable ? 'g-cyan border-[var(--g-cyan-ring)]' : 'g-ink-2'
                                    }`}
                                  >
                                    更新
                                  </button>
                                )}

                                {isBuiltin ? (
                                  <span
                                    title="内置官方插件仅支持停用，不可卸载"
                                    className="px-1.5 py-0.5 text-[9.5px] font-mono g-ink-4 border g-rule r-xs"
                                  >
                                    内置
                                  </span>
                                ) : (
                                  <button
                                    type="button"
                                    aria-label={`卸载插件 ${p.name}`}
                                    onClick={() => void uninstallPlugin(key, selectedHostId)}
                                    className="g-ghost w-7 h-7 flex items-center justify-center text-rose-400 shrink-0"
                                  >
                                    <IconTrash className="w-3.5 h-3.5" />
                                  </button>
                                )}

                                <button
                                  type="button"
                                  disabled={busyPlugin === key || (pluginsDisabled && !p.enabled)}
                                  aria-label={`${p.enabled ? '停用' : '启用'}插件 ${p.name}`}
                                  onClick={() => void handleTogglePlugin(key, !p.enabled)}
                                  className={`g-tog ${p.enabled ? 'on' : ''} disabled:opacity-50`}
                                >
                                  <span className="g-tog-knob" />
                                </button>
                              </div>
                            </div>

                            {/* Component count badges */}
                            {(detail.skills?.length ||
                              detail.agents?.length ||
                              detail.mcpServers?.length ||
                              detail.hooks?.length ||
                              detail.rules?.length) ? (
                              <div className="flex flex-wrap gap-1 text-[9.5px] font-mono g-ink-3">
                                {detail.skills?.length ? (
                                  <span className="px-1.5 py-0.5 rounded bg-[var(--g-glass-card-2)]">
                                    Skills: {detail.skills.length}
                                  </span>
                                ) : null}
                                {detail.agents?.length ? (
                                  <span className="px-1.5 py-0.5 rounded bg-[var(--g-glass-card-2)]">
                                    Agents: {detail.agents.length}
                                  </span>
                                ) : null}
                                {detail.mcpServers?.length ? (
                                  <span className="px-1.5 py-0.5 rounded bg-[var(--g-glass-card-2)]">
                                    MCP: {detail.mcpServers.length}
                                  </span>
                                ) : null}
                                {detail.rules?.length ? (
                                  <span className="px-1.5 py-0.5 rounded bg-[var(--g-glass-card-2)]">
                                    Rules: {detail.rules.length}
                                  </span>
                                ) : null}
                                {detail.hooks?.length ? (
                                  <span className="px-1.5 py-0.5 rounded bg-[var(--g-glass-card-2)]">
                                    Hooks: {detail.hooks.length}
                                  </span>
                                ) : null}
                              </div>
                            ) : null}

                            {/* Expanded Plugin Detail Drawer (ECO-PLUG-03) */}
                            {isExpanded && (
                              <div className="pt-2 border-t g-rule space-y-2.5 text-[11.5px]">
                                {detailError && (
                                  <div className="p-2 r-xs text-[10.5px] font-mono text-rose-400 border border-[var(--g-red)] bg-[var(--g-red-soft)] flex items-center justify-between gap-2">
                                    <span className="break-words">插件详情加载失败：{detailError}</span>
                                    <button
                                      type="button"
                                      onClick={() => void loadPluginDetail(key)}
                                      className="g-card h-6 px-2 r-xs text-[10px] font-mono g-cyan shrink-0"
                                    >
                                      重试
                                    </button>
                                  </div>
                                )}
                                {!hasInspection && !detailError && (
                                  <div className="text-[10.5px] font-mono g-ink-3">
                                    正在读取插件详情与 inspect 信息...
                                  </div>
                                )}
                                <div className="flex flex-wrap items-center gap-3 text-[10.5px] font-mono g-ink-3">
                                  <span>目录: customization://{key}</span>
                                  {detail.author && <span>作者: {detail.author}</span>}
                                  {detail.homepage && (
                                    <a
                                      href={detail.homepage}
                                      target="_blank"
                                      rel="noreferrer"
                                      className="g-cyan flex items-center gap-0.5"
                                    >
                                      <span>主页</span>
                                      <IconExternal className="w-2.5 h-2.5" />
                                    </a>
                                  )}
                                  {detail.repository && (
                                    <a
                                      href={detail.repository}
                                      target="_blank"
                                      rel="noreferrer"
                                      className="g-cyan flex items-center gap-0.5"
                                    >
                                      <span>仓库</span>
                                      <IconExternal className="w-2.5 h-2.5" />
                                    </a>
                                  )}
                                </div>

                                {/* Suggested Starter Prompts -> Launch in Chat */}
                                {detail.suggestedPrompts && detail.suggestedPrompts.length > 0 && (
                                  <div className="space-y-1">
                                    <div className="text-[10.5px] font-mono g-ink-3">推荐启动提示词 (点击立即对话):</div>
                                    <div className="flex flex-wrap gap-1.5">
                                      {detail.suggestedPrompts.slice(0, 4).map((sp) => (
                                        <button
                                          key={sp}
                                          type="button"
                                          onClick={() => void handleLaunchSuggestedPrompt(sp)}
                                          className="g-card-2 px-2 py-1 r-xs text-[11px] g-cyan text-left hover:border-[var(--g-cyan-ring)] border g-rule flex items-center gap-1"
                                        >
                                          <IconSpark className="w-3 h-3 shrink-0" />
                                          <span className="truncate max-w-[260px]">{sp}</span>
                                        </button>
                                      ))}
                                    </div>
                                  </div>
                                )}

                                {/* Bundled Component Breakdown */}
                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-[10.5px] font-mono">
                                  {detail.skills && detail.skills.length > 0 && (
                                    <div className="p-2 r-xs g-card-2">
                                      <div className="g-ink-3 mb-0.5">Skills</div>
                                      <div className="g-ink-1 break-words">{detail.skills.join(', ')}</div>
                                    </div>
                                  )}
                                  {detail.agents && detail.agents.length > 0 && (
                                    <div className="p-2 r-xs g-card-2">
                                      <div className="g-ink-3 mb-0.5">Subagents</div>
                                      <div className="g-ink-1 break-words">{detail.agents.join(', ')}</div>
                                    </div>
                                  )}
                                  {detail.mcpServers && detail.mcpServers.length > 0 && (
                                    <div className="p-2 r-xs g-card-2">
                                      <div className="g-ink-3 mb-0.5">MCP Servers</div>
                                      <div className="g-ink-1 break-words">{detail.mcpServers.join(', ')}</div>
                                    </div>
                                  )}
                                </div>

                                {/* Inline Auth Providers if any */}
                                {matchingProviders.length > 0 && (
                                  <div className="p-2 r-xs g-card-2 space-y-1.5">
                                    <div className="flex items-center justify-between text-[10.5px] font-mono">
                                      <span className="g-ink-2">账号连接状态</span>
                                      <button
                                        type="button"
                                        onClick={() => setPluginsSubView('accounts')}
                                        className="g-cyan hover:underline"
                                      >
                                        多账号管理 →
                                      </button>
                                    </div>
                                    {matchingProviders.map((prov) => (
                                      <div key={prov.providerId} className="flex items-center justify-between gap-2 text-[11px]">
                                        <span className="g-ink-1 truncate">
                                          {prov.displayName} ·{' '}
                                          <span className={prov.signedIn ? 'text-emerald-400' : 'text-amber-400'}>
                                            {prov.signedIn ? prov.identity || '已登录' : '未登录'}
                                          </span>
                                        </span>
                                        <button
                                          type="button"
                                          disabled={connectingProvider === prov.providerId}
                                          onClick={() => void handleConnectPluginAccount(prov)}
                                          className="g-card px-2 py-0.5 r-xs text-[10px] font-mono g-cyan"
                                        >
                                          {prov.signedIn ? '添加账号' : 'OAuth 登录'}
                                        </button>
                                      </div>
                                    ))}
                                  </div>
                                )}

                                {/* README preview */}
                                {detail.readme && (
                                  <div className="space-y-1">
                                    <div className="text-[10.5px] font-mono g-ink-3">README.md</div>
                                    <pre className="m-0 p-2.5 r-xs g-code border g-rule text-[11px] font-mono g-ink-2 whitespace-pre-wrap max-h-56 overflow-y-auto phone-scroll select-text">
                                      {detail.readme}
                                    </pre>
                                  </div>
                                )}
                                {/* Rich DSH pluginManager/inspect details */}
                                {inspection !== undefined && (
                                  <div className="space-y-1">
                                    <div className="text-[10.5px] font-mono g-ink-3">
                                      插件检查详情 (pluginManager/inspect)
                                    </div>
                                    <pre className="m-0 p-2.5 r-xs g-code border g-rule text-[10.5px] font-mono g-ink-2 whitespace-pre-wrap max-h-40 overflow-y-auto phone-scroll select-text">
                                      {JSON.stringify(inspection, null, 2)}
                                    </pre>
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })
                    )}
                  </div>
                </>
              )}

              {/* ---------------- Sub-View B: Agent Marketplace Catalog Browser (ECO-PLUG-01) ---------------- */}
              {pluginsSubView === 'marketplace' && (
                <div className="space-y-3">
                  {marketplaceDisabled ? (
                    <div className="g-card r-sm p-5 text-center space-y-1.5">
                      <IconShield className="w-6 h-6 mx-auto text-amber-400" />
                      <div className="text-[13px] font-semibold g-ink-1">Agent Marketplace 已由组织策略禁用</div>
                      <div className="text-[11.5px] g-ink-3 font-mono">pluginControls.marketplaceDisabled = true</div>
                    </div>
                  ) : (
                    <>
                      {marketError && (
                        <div
                          className="g-card r-sm p-2.5 border flex items-center justify-between gap-2 text-[11px] font-mono text-rose-400"
                          style={{ borderColor: 'var(--g-red)', background: 'var(--g-red-soft)' }}
                        >
                          <span className="break-words">市集加载失败：{marketError}</span>
                          <button
                            type="button"
                            onClick={() => void loadMarketplace(true)}
                            className="g-card h-6 px-2 r-xs text-[10px] font-mono g-cyan shrink-0"
                          >
                            重试
                          </button>
                        </div>
                      )}
                      <div className="flex items-center gap-1.5">
                        <div className="flex-1 h-8 px-2.5 rounded-lg bg-[var(--g-glass-card)] border g-rule-2 flex items-center gap-1.5">
                          <IconSearch className="w-3.5 h-3.5 g-ink-3 shrink-0" />
                          <input
                            type="text"
                            value={marketQuery}
                            onChange={(e) => setMarketQuery(e.target.value)}
                            placeholder="搜索官方与合作伙伴插件、Skill..."
                            className="flex-1 bg-transparent border-0 text-[12px] g-ink-1 outline-none"
                          />
                          {marketQuery && (
                            <button type="button" onClick={() => setMarketQuery('')} className="g-ink-3">
                              <IconClose className="w-3 h-3" />
                            </button>
                          )}
                        </div>
                        <div className="flex items-center gap-0.5 p-0.5 rounded-lg g-card border g-rule text-[10.5px] font-mono shrink-0">
                          {(['all', 'plugin', 'skill'] as const).map((k) => (
                            <button
                              key={k}
                              type="button"
                              onClick={() => setMarketKind(k)}
                              className={`px-2 py-1 rounded ${
                                marketKind === k ? 'bg-[var(--g-cyan-soft)] g-cyan font-semibold' : 'g-ink-3'
                              }`}
                            >
                              {k}
                            </button>
                          ))}
                        </div>
                      </div>

                      {marketplace?.linkedMarketplaces && marketplace.linkedMarketplaces.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-mono g-ink-3">
                          <span>已链接自定义市集:</span>
                          {marketplace.linkedMarketplaces.map((lm) => (
                            <span key={lm.name} className="px-1.5 py-0.5 rounded g-card-2 g-cyan">
                              {lm.name} ({lm.target})
                            </span>
                          ))}
                        </div>
                      )}

                      {marketLoading && !marketplace ? (
                        <div className="g-card r-sm p-6 text-center text-[12px] g-ink-3">正在加载 Agent Marketplace 目录...</div>
                      ) : marketQuery.trim() || marketKind !== 'all' || !(marketplace?.shelves?.length) ? (
                        <div className="g-card r-sm divide-y divide-[var(--g-rule)] overflow-hidden">
                          {(marketplace?.entries || []).length === 0 ? (
                            <div className="p-6 text-center text-[12px] g-ink-3">未找到匹配的市集条目</div>
                          ) : (
                            (marketplace?.entries || []).map((entry) => (
                              <MarketplaceCardRow
                                key={entry.id}
                                entry={entry}
                                busy={busyPlugin === entry.id}
                                disabled={pluginsDisabled}
                                onInstall={() => void handleInstallFromMarketplace(entry)}
                                onManage={() => focusPluginByDir(entry.installDir || entry.slug)}
                              />
                            ))
                          )}
                        </div>
                      ) : (
                        <div className="space-y-3">
                          {marketplace.shelves.map((shelf) => {
                            const showAll = Boolean(expandedShelves[shelf.id]);
                            const visible = showAll ? shelf.entries : shelf.entries.slice(0, 6);
                            const hiddenCount = Math.max(0, shelf.entries.length - 6);
                            return (
                              <div key={shelf.id} className="space-y-1.5">
                                <div className="px-0.5 flex items-center justify-between gap-2">
                                  <div>
                                    <div className="text-[12px] font-semibold g-ink-1">{shelf.name}</div>
                                    {shelf.description && (
                                      <div className="text-[10.5px] g-ink-3">{shelf.description}</div>
                                    )}
                                  </div>
                                  {hiddenCount > 0 && (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setExpandedShelves((prev) => ({ ...prev, [shelf.id]: !showAll }))
                                      }
                                      className="text-[10.5px] font-mono g-cyan shrink-0 hover:underline"
                                    >
                                      {showAll ? '收起' : `展开其余 ${hiddenCount} 个`}
                                    </button>
                                  )}
                                </div>
                                <div className="g-card r-sm divide-y divide-[var(--g-rule)] overflow-hidden">
                                  {visible.map((entry) => (
                                    <MarketplaceCardRow
                                      key={entry.id}
                                      entry={entry}
                                      busy={busyPlugin === entry.id}
                                      disabled={pluginsDisabled}
                                      onInstall={() => void handleInstallFromMarketplace(entry)}
                                      onManage={() => focusPluginByDir(entry.installDir || entry.slug)}
                                    />
                                  ))}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}

              {/* ---------------- Sub-View C: Plugin Accounts & Multi-Account OAuth (ECO-PLUG-05) ---------------- */}
              {pluginsSubView === 'accounts' && (
                <div className="space-y-2.5">
                  <div className="text-[11px] g-ink-3">
                    管理已安装插件的 OAuth 认证提供商与多账号标签（如 <code className="font-mono">personal</code> /{' '}
                    <code className="font-mono">work</code>，用于在 DSH 插件 CLI 中区分不同账号）。
                  </div>
                  {pluginAccounts.length === 0 ? (
                    <div className="g-card r-sm p-6 text-center text-[12px] g-ink-3">
                      当前已安装插件暂无需额外 OAuth 账号连接
                    </div>
                  ) : (
                    pluginAccounts.map((prov) => (
                      <div key={`${prov.pluginDir}-${prov.providerId}`} className="g-card r-sm p-3 space-y-2.5">
                        <div className="flex items-center justify-between gap-2">
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <IconUser className="g-cyan" />
                              <span className="text-[13px] font-semibold g-ink-1 truncate">{prov.displayName}</span>
                              <span className="prts-native-tag">{prov.pluginName}</span>
                            </div>
                            {prov.clis && prov.clis.length > 0 && (
                              <div className="text-[10.5px] font-mono g-ink-3 mt-0.5">
                                驱动 CLI: {prov.clis.join(', ')}
                              </div>
                            )}
                          </div>
                          <span
                            className="text-[10.5px] font-mono px-2 py-0.5 rounded shrink-0"
                            style={{
                              color: prov.signedIn ? 'var(--g-green)' : 'var(--g-ochre)',
                              background: prov.signedIn ? 'var(--g-green-soft)' : 'var(--g-ochre-soft)',
                            }}
                          >
                            {prov.signedIn ? '已连接' : '待登录'}
                          </span>
                        </div>

                        {prov.accounts.length > 0 && (
                          <div className="divide-y divide-[var(--g-rule)] border g-rule r-xs overflow-hidden">
                            {prov.accounts.map((acc) => (
                              <div
                                key={acc.name}
                                className="px-2.5 py-2 flex items-center justify-between gap-2 text-[11.5px] g-card-2"
                              >
                                <div className="min-w-0">
                                  <div className="flex items-center gap-1.5">
                                    <span className="font-mono font-semibold g-ink-1">{acc.name}</span>
                                    {acc.label && (
                                      <span className="px-1.5 py-0.5 rounded bg-[var(--g-cyan-soft)] g-cyan text-[10px] font-mono">
                                        {acc.label}
                                      </span>
                                    )}
                                    {acc.isDefault && <span className="prts-inv">DEFAULT</span>}
                                  </div>
                                  {acc.identity && (
                                    <div className="text-[10.5px] font-mono g-ink-3 truncate">{acc.identity}</div>
                                  )}
                                </div>
                                <div className="flex items-center gap-1.5 shrink-0">
                                  <button
                                    type="button"
                                    onClick={() => {
                                      void copyToClipboard(acc.name);
                                      showToast(`已复制账号标识：${acc.name}`);
                                    }}
                                    title="复制账号标识"
                                    className="g-ghost px-1.5 h-6 text-[10px] font-mono g-ink-2 flex items-center gap-1"
                                  >
                                    <IconCopy className="w-3 h-3" />
                                    <span>复制账号</span>
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => void handleDisconnectPluginAccount(prov, acc.name)}
                                    className="g-ghost px-1.5 h-6 text-[10.5px] text-rose-400"
                                  >
                                    断开
                                  </button>
                                </div>
                              </div>
                            ))}
                          </div>
                        )}

                        <div className="flex items-center gap-1.5">
                          <input
                            type="text"
                            value={accountLabelsDraft[prov.providerId] || ''}
                            onChange={(e) =>
                              setAccountLabelsDraft((prev) => ({ ...prev, [prov.providerId]: e.target.value }))
                            }
                            placeholder="账号标签 (可选，如 personal / work)"
                            className="flex-1 h-7 px-2 rounded bg-[var(--g-glass-card-2)] border g-rule text-[11.5px] font-mono g-ink-1 outline-none"
                          />
                          <button
                            type="button"
                            disabled={connectingProvider === prov.providerId}
                            onClick={() => void handleConnectPluginAccount(prov)}
                            className="g-cta h-7 px-2.5 text-[11px] font-medium shrink-0"
                          >
                            {connectingProvider === prov.providerId
                              ? '授权中...'
                              : prov.signedIn
                                ? '+ 添加多账号'
                                : 'OAuth 登录'}
                          </button>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              )}
            </section>
            )}

            {/* ==================== 02 Multi-Scope MCP Servers (ECO-MCP-01/02) ==================== */}
            {pluginsSubView === 'mcp' && (
            <section className="space-y-1.5">
              <div className="flex items-center justify-between text-[11px] font-mono g-ink-3 px-0.5">
                <span>02 MCP 服务器 ({mcpServers.length})</span>
                <button
                  type="button"
                  aria-label="添加 MCP 服务器"
                  onClick={() => (mcpAddOpen ? setMcpAddOpen(false) : openAddMcpModal())}
                  className="g-cyan flex items-center gap-1"
                >
                  <IconPlus className="w-3 h-3" />
                  <span>添加 MCP</span>
                </button>
              </div>

              {mcpAddOpen && (
                <form onSubmit={(e) => void handleSaveMcp(e)} className="g-card r-sm p-3 space-y-2">
                  <div className="text-[11px] font-mono g-cyan">
                    {editingMcpName ? `编辑 MCP 服务器 · ${editingMcpName}` : '添加外部 MCP 服务器'}
                  </div>
                  <div className="grid grid-cols-4 gap-1.5">
                    <input
                      type="text"
                      value={mcpName}
                      onChange={(e) => setMcpName(e.target.value)}
                      placeholder="服务名称"
                      disabled={Boolean(editingMcpName)}
                      required
                      className="col-span-2 h-8 px-2 rounded bg-[var(--g-glass-card-2)] border g-rule text-[12px] g-ink-1 disabled:opacity-60"
                    />
                    <select
                      value={mcpType}
                      onChange={(e) => setMcpType(e.target.value as 'stdio' | 'http')}
                      className="h-8 px-1.5 rounded bg-[var(--g-glass-card-2)] border g-rule text-[11.5px] font-mono g-ink-1"
                    >
                      <option value="stdio">stdio</option>
                      <option value="http">http</option>
                    </select>
                    <select
                      value={mcpScope}
                      onChange={(e) => setMcpScope(e.target.value as 'global' | 'workspace')}
                      className="h-8 px-1.5 rounded bg-[var(--g-glass-card-2)] border g-rule text-[11.5px] font-mono g-ink-1"
                    >
                      <option value="global">global</option>
                      <option value="workspace">workspace</option>
                    </select>
                  </div>
                  <input
                    type="text"
                    value={mcpCmdOrUrl}
                    onChange={(e) => setMcpCmdOrUrl(e.target.value)}
                    placeholder={mcpType === 'stdio' ? '命令（如 npx 或 uvx）' : 'URL（https://...）'}
                    required
                    className="w-full h-8 px-2 rounded bg-[var(--g-glass-card-2)] border g-rule text-[12px] font-mono g-ink-1"
                  />
                  {mcpType === 'stdio' ? (
                    <>
                      <input
                        type="text"
                        value={mcpArgs}
                        onChange={(e) => setMcpArgs(e.target.value)}
                        placeholder='参数（支持引号包裹带空格路径，如 -y @mcp/server "/path/with space"）'
                        className="w-full h-8 px-2 rounded bg-[var(--g-glass-card-2)] border g-rule text-[12px] font-mono g-ink-1"
                      />
                      <div className="grid grid-cols-3 gap-1.5">
                        <input
                          type="text"
                          value={mcpCwd}
                          onChange={(e) => setMcpCwd(e.target.value)}
                          placeholder="工作目录 cwd (可选)"
                          className="col-span-2 h-8 px-2 rounded bg-[var(--g-glass-card-2)] border g-rule text-[11.5px] font-mono g-ink-1"
                        />
                        <input
                          type="number"
                          min={1}
                          value={mcpTimeout}
                          onChange={(e) => setMcpTimeout(e.target.value)}
                          placeholder="超时(秒)"
                          className="h-8 px-2 rounded bg-[var(--g-glass-card-2)] border g-rule text-[11.5px] font-mono g-ink-1"
                        />
                      </div>
                      <textarea
                        rows={2}
                        value={mcpEnvText}
                        onChange={(e) => setMcpEnvText(e.target.value)}
                        placeholder="环境变量 Env（每行 KEY=VALUE 或 JSON）"
                        className="w-full p-2 rounded bg-[var(--g-glass-card-2)] border g-rule text-[11.5px] font-mono g-ink-1 resize-none"
                      />
                    </>
                  ) : (
                    <>
                      <input
                        type="number"
                        min={1}
                        value={mcpTimeout}
                        onChange={(e) => setMcpTimeout(e.target.value)}
                        placeholder="请求超时 timeoutSeconds (可选)"
                        className="w-full h-8 px-2 rounded bg-[var(--g-glass-card-2)] border g-rule text-[11.5px] font-mono g-ink-1"
                      />
                      <textarea
                        rows={2}
                        value={mcpHeadersText}
                        onChange={(e) => setMcpHeadersText(e.target.value)}
                        placeholder="HTTP Headers（每行 Header: Value 或 JSON）"
                        className="w-full p-2 rounded bg-[var(--g-glass-card-2)] border g-rule text-[11.5px] font-mono g-ink-1 resize-none"
                      />
                    </>
                  )}
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setMcpAddOpen(false);
                        setEditingMcpName(null);
                      }}
                      className="g-ghost h-7 px-2.5 text-[11.5px]"
                    >
                      取消
                    </button>
                    <button type="submit" className="g-cta h-7 px-3 text-[11.5px]">
                      {editingMcpName ? '保存修改' : '保存添加'}
                    </button>
                  </div>
                </form>
              )}

              <div className="g-card r-sm divide-y divide-[var(--g-rule)] overflow-hidden">
                {mcpServers.length === 0 ? (
                  <div className="p-4 text-center text-[12.5px] g-ink-3">未检测到外部 MCP 服务器配置</div>
                ) : (
                  mcpServers.map((s) => {
                    const mcpKey = `${selectedHostId}:${s.name}`;
                    const isEnabled = !s.disabled && !/disable|off|stopped/i.test(s.status);
                    const isExpanded = expandedMcp === mcpKey;
                    const hasError = Boolean(s.errorMessage || /error|fail/i.test(s.status));
                    const serverEntrypoints = mcpEntrypoints.filter((ep) => ep.serverName === s.name);
                    const hasUiApp =
                      serverEntrypoints.length > 0 ||
                      Boolean(s.resources?.some((r) => r.uri.startsWith('ui://') || r.isApp)) ||
                      Boolean(s.toolDetails?.some((t) => t.hasUi || t.uiResourceUri));
                    const serverResources = mcpResourcesByServer[mcpKey] || s.resources || [];
                    const mcpResourceError = mcpResourceErrors[mcpKey];

                    return (
                      <div key={`${s.scope || 'global'}-${s.name}`} className="px-3 py-2.5 space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <button
                            type="button"
                            onClick={() => void handleExpandMcp(s)}
                            className="min-w-0 flex-1 text-left"
                          >
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="text-[13px] font-semibold g-ink-1 truncate">{s.name}</span>
                              {s.scope && (
                                <span className="prts-native-tag uppercase">{s.scope}</span>
                              )}
                              <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[var(--g-glass-card-2)] g-ink-3">
                                {s.transport || s.type || 'stdio'}
                              </span>
                              <span
                                className="text-[10px] font-mono px-1.5 py-0.5 rounded"
                                style={{
                                  color: s.authRequired
                                    ? 'var(--g-ochre)'
                                    : hasError
                                      ? 'var(--g-red)'
                                      : isEnabled
                                        ? 'var(--g-green)'
                                        : 'var(--g-ink-4)',
                                  background: s.authRequired
                                    ? 'var(--g-ochre-soft)'
                                    : hasError
                                      ? 'var(--g-red-soft)'
                                      : 'var(--g-glass-card-2)',
                                }}
                              >
                                {s.authRequired ? '待登录' : s.status || (isEnabled ? 'Ready' : 'Disabled')}
                              </span>
                              {typeof s.toolsCount === 'number' && (
                                <span className="text-[10px] font-mono g-cyan">{s.toolsCount} tools</span>
                              )}
                            </div>
                            {(s.commandOrUrl || s.source) && (
                              <div className="text-[10.5px] font-mono g-ink-3 truncate mt-0.5">
                                {s.commandOrUrl || s.source}
                                {s.args?.length ? ` ${formatShellArgs(s.args)}` : ''}
                              </div>
                            )}
                          </button>

                          <div className="flex items-center gap-1 shrink-0">
                            {(s.authRequired || Boolean(s.oauthUrl)) && (
                              <button
                                type="button"
                                onClick={() => void handleStartMcpOAuth(s.name, s.oauthUrl)}
                                className="g-card h-6 px-2 r-xs text-[10px] font-mono text-amber-400"
                              >
                                OAuth
                              </button>
                            )}
                            {hasUiApp && (
                              <button
                                type="button"
                                onClick={() => handleOpenMcpApp(s)}
                                className="g-card h-6 px-2 r-xs text-[10px] font-mono shrink-0 g-cyan border-[var(--g-cyan-ring)]"
                              >
                                UI App
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => void handleReloadMcp(s.name)}
                              title="重载 MCP 服务"
                              className="g-ghost w-7 h-7 flex items-center justify-center g-ink-2"
                            >
                              <IconRestart className="w-3.5 h-3.5" />
                            </button>
                            {s.scope !== 'plugin' && (
                              <button
                                type="button"
                                onClick={() => openEditMcpModal(s)}
                                title={`编辑 MCP ${s.name}`}
                                className="g-ghost w-7 h-7 flex items-center justify-center g-ink-2"
                              >
                                <IconEdit className="w-3.5 h-3.5" />
                              </button>
                            )}
                            {s.scope !== 'plugin' && (
                              <button
                                type="button"
                                aria-label={`移除 MCP ${s.name}`}
                                onClick={() => void removeMcpServer(s.name, selectedHostId)}
                                className="g-ghost w-7 h-7 flex items-center justify-center text-rose-400 shrink-0"
                              >
                                <IconTrash className="w-3.5 h-3.5" />
                              </button>
                            )}
                            <button
                              type="button"
                              aria-label={`${isEnabled ? '停用' : '启用'} MCP ${s.name}`}
                              onClick={() => void toggleMcpServer(s.name, !isEnabled, selectedHostId)}
                              className={`g-tog ${isEnabled ? 'on' : ''}`}
                            >
                              <span className="g-tog-knob" />
                            </button>
                          </div>
                        </div>

                        {s.errorMessage && (
                          <div className="p-2 r-xs text-[10.5px] font-mono text-rose-400 bg-[var(--g-red-soft)] break-words">
                            {s.errorMessage}
                          </div>
                        )}

                        {/* Expanded Tools / Schemas / Eager / Resources / Prompts Inspector */}
                        {isExpanded && (
                          <div className="pt-2 border-t g-rule space-y-2">
                            {mcpResourceError && (
                              <div className="p-2 r-xs text-[10.5px] font-mono text-rose-400 border border-[var(--g-red)] bg-[var(--g-red-soft)] flex items-center justify-between gap-2">
                                <span className="break-words">MCP 资源加载失败：{mcpResourceError}</span>
                                <button
                                  type="button"
                                  onClick={() => void loadMcpResources(s)}
                                  className="g-card h-6 px-2 r-xs text-[10px] font-mono g-cyan shrink-0"
                                >
                                  重试
                                </button>
                              </div>
                            )}
                            <div className="flex items-center gap-1.5 text-[10.5px] font-mono">
                              {(
                                [
                                  ['tools', `工具 (${s.toolDetails?.length || s.tools?.length || 0})`],
                                  ['resources', `资源 (${serverResources.length})`],
                                  ['prompts', `提示词 (${s.prompts?.length || 0})`],
                                ] as const
                              ).map(([k, lbl]) => (
                                <button
                                  key={k}
                                  type="button"
                                  onClick={() => setMcpInspectTab(k)}
                                  className={`px-2 py-0.5 rounded border ${
                                    mcpInspectTab === k
                                      ? 'border-[var(--g-cyan-ring)] bg-[var(--g-cyan-soft)] g-cyan'
                                      : 'border-[var(--g-rule)] g-ink-3'
                                  }`}
                                >
                                  {lbl}
                                </button>
                              ))}
                            </div>

                            {mcpInspectTab === 'tools' && (
                              <div className="space-y-1.5">
                                {(s.toolDetails && s.toolDetails.length > 0
                                  ? s.toolDetails
                                  : (s.tools || []).map((tName): McpToolInfo => ({ name: tName }))
                                ).map((tool: McpToolInfo) => {
                                  const toolKey = `${s.name}:${tool.name}`;
                                  const toolEnabled =
                                    tool.enabled !== undefined
                                      ? tool.enabled
                                      : !s.enabledTools || s.enabledTools.includes(tool.name);
                                  const isEager = Boolean(
                                    tool.eager || (s.eagerTools && s.eagerTools.includes(tool.name)),
                                  );
                                  const schemaOpen = expandedToolSchema === toolKey;
                                  return (
                                    <div key={tool.name} className="p-2 r-xs g-card-2 space-y-1">
                                      <div className="flex items-center justify-between gap-2">
                                        <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                                          <code className="text-[11px] font-mono font-semibold g-ink-1">
                                            {tool.name}
                                          </code>
                                          <button
                                            type="button"
                                            onClick={() => void handleToggleMcpToolPref(s, tool.name, 'eagerTools')}
                                            title="切换 Eager / Lazy 加载策略"
                                            className={`px-1.5 py-0.5 rounded text-[9.5px] font-mono ${
                                              isEager ? 'bg-[var(--g-cyan-soft)] g-cyan' : 'g-card g-ink-3'
                                            }`}
                                          >
                                            {isEager ? 'EAGER' : 'LAZY'}
                                          </button>
                                          {(tool.hasUi || tool.uiResourceUri) && (
                                            <button
                                              type="button"
                                              onClick={() => handleOpenMcpApp(s, tool.uiResourceUri)}
                                              className="px-1.5 py-0.5 rounded bg-[var(--g-cyan-soft)] g-cyan text-[9.5px] font-mono"
                                            >
                                              ui:// 打开
                                            </button>
                                          )}
                                        </div>
                                        <div className="flex items-center gap-1.5 shrink-0">
                                          {tool.inputSchema && (
                                            <button
                                              type="button"
                                              onClick={() => setExpandedToolSchema(schemaOpen ? null : toolKey)}
                                              className="text-[10px] font-mono g-cyan hover:underline"
                                            >
                                              {schemaOpen ? '收起 Schema' : 'Schema'}
                                            </button>
                                          )}
                                          <button
                                            type="button"
                                            onClick={() => void handleToggleMcpToolPref(s, tool.name, 'enabledTools')}
                                            className={`g-tog ${toolEnabled ? 'on' : ''}`}
                                            title={`${toolEnabled ? '禁用' : '启用'}工具 ${tool.name}`}
                                          >
                                            <span className="g-tog-knob" />
                                          </button>
                                        </div>
                                      </div>
                                      {tool.description && (
                                        <div className="text-[10.5px] g-ink-3">{tool.description}</div>
                                      )}
                                      {schemaOpen && tool.inputSchema && (
                                        <pre className="m-0 p-2 r-xs g-code border g-rule text-[10px] font-mono g-ink-2 overflow-x-auto max-h-40">
                                          {JSON.stringify(tool.inputSchema, null, 2)}
                                        </pre>
                                      )}
                                    </div>
                                  );
                                })}
                                {(s.toolDetails?.length || s.tools?.length || 0) === 0 && (
                                  <div className="text-[11px] g-ink-3 py-2">暂无暴露的工具定义</div>
                                )}
                              </div>
                            )}

                            {mcpInspectTab === 'resources' && (
                              <div className="space-y-1.5">
                                {serverResources.length === 0 ? (
                                  <div className="text-[11px] g-ink-3 py-2">该 MCP 服务未暴露 Resources</div>
                                ) : (
                                  serverResources.map((res) => (
                                    <div
                                      key={res.uri}
                                      className="p-2 r-xs g-card-2 flex items-center justify-between gap-2 text-[11px]"
                                    >
                                      <div className="min-w-0">
                                        <div className="font-mono g-ink-1 truncate">{res.name || res.uri}</div>
                                        <div className="text-[10px] font-mono g-ink-3 truncate">{res.uri}</div>
                                      </div>
                                      <div className="flex items-center gap-1 shrink-0">
                                        <button
                                          type="button"
                                          onClick={() => void handleReadMcpResource(s.name, res.uri)}
                                          className="g-card px-2 py-0.5 r-xs text-[10px] font-mono g-cyan"
                                        >
                                          {res.uri.startsWith('ui://') ? '启动 UI' : '读取'}
                                        </button>
                                        {!res.uri.startsWith('ui://') && (
                                          <button
                                            type="button"
                                            onClick={async () => {
                                              try {
                                                const ctx = await api.readMcpResource(s.name, res.uri, selectedHostId);
                                                addMcpContext({ ...ctx, serverName: s.name, uri: res.uri });
                                                showToast(`已附加 @mcp:${s.name} 资源至输入框`);
                                              } catch {
                                                addMcpContext({
                                                  serverName: s.name,
                                                  uri: res.uri,
                                                  title: res.name || res.uri,
                                                });
                                                showToast(`已附加 @mcp:${s.name} 引用`);
                                              }
                                            }}
                                            className="g-card px-2 py-0.5 r-xs text-[10px] font-mono g-ink-2"
                                          >
                                            +对话
                                          </button>
                                        )}
                                      </div>
                                    </div>
                                  ))
                                )}
                              </div>
                            )}

                            {mcpInspectTab === 'prompts' && (
                              <div className="space-y-1.5">
                                {!s.prompts || s.prompts.length === 0 ? (
                                  <div className="text-[11px] g-ink-3 py-2">该 MCP 服务未暴露 Prompts</div>
                                ) : (
                                  s.prompts.map((pr) => (
                                    <div
                                      key={pr.name}
                                      className="p-2 r-xs g-card-2 flex items-center justify-between gap-2 text-[11px]"
                                    >
                                      <div className="min-w-0">
                                        <div className="font-mono font-semibold g-ink-1">{pr.name}</div>
                                        {pr.description && (
                                          <div className="text-[10.5px] g-ink-3">{pr.description}</div>
                                        )}
                                      </div>
                                      <button
                                        type="button"
                                        onClick={() => {
                                          insertIntoComposer(`/${pr.name} `);
                                          setScreen('chat');
                                        }}
                                        className="g-card px-2 py-0.5 r-xs text-[10px] font-mono g-cyan shrink-0"
                                      >
                                        调用
                                      </button>
                                    </div>
                                  ))
                                )}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>

              {/* Real SEP-1865 ui:// <McpAppFrame> slot (ECO-MCP-02) */}
              {activeMcpApp && (
                <div
                  data-testid="mcp-app-slot"
                  className="g-card r-sm overflow-hidden border border-[var(--g-cyan-ring)]"
                >
                  <div className="px-3 py-1.5 border-b g-rule flex items-center justify-between text-[11px] font-mono">
                    <span className="g-cyan truncate">
                      {activeMcpApp.title} · {activeMcpApp.resourceUri}
                    </span>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => {
                          const ep: McpAppEntrypoint =
                            activeMcpApp.entrypoint || {
                              id: `${activeMcpApp.serverName}:${activeMcpApp.resourceUri}`,
                              serverName: activeMcpApp.serverName,
                              title: activeMcpApp.title,
                              resourceUri: activeMcpApp.resourceUri,
                              surface: 'aux_pane',
                              hostId: selectedHostId,
                            };
                          openAuxPane('mcp-app', { mcpApp: ep, label: ep.title });
                        }}
                        className="g-cyan hover:underline"
                      >
                        停靠侧栏 →
                      </button>
                      <button type="button" onClick={() => setActiveMcpApp(null)} className="g-ink-3">
                        关闭
                      </button>
                    </div>
                  </div>
                  <McpAppFrame
                    serverName={activeMcpApp.serverName}
                    resourceUri={activeMcpApp.resourceUri}
                    entrypoint={activeMcpApp.entrypoint}
                    hostId={selectedHostId}
                    workspace={selectedWorkspace}
                    sessionId={activeSession?.id}
                    surface="global"
                    showHeader={false}
                    onClose={() => setActiveMcpApp(null)}
                  />
                </div>
              )}
            </section>
            )}
          </>
        )}

        {/* ==================== TAB 2: 5 CUSTOMIZATIONS SUB-TABS ==================== */}
        {tab === 'customizations' && (
          <section className="space-y-3">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-1 overflow-x-auto no-scrollbar">
                {(
                  [
                    ['skills', `Skills (${skills.length})`],
                    ['rules', `Rules (${rules.length})`],
                    ['agents', `Subagents (${agents.length})`],
                    ['hooks', `Hooks (${hooks.length})`],
                    ['workflows', `Workflows (${workflows.length})`],
                  ] as Array<[CustomKind, string]>
                ).map(([k, label]) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setCustomKind(k)}
                    className={`h-7 px-2.5 rounded-lg text-[11px] font-mono border shrink-0 ${
                      customKind === k
                        ? 'border-[var(--g-cyan-ring)] bg-[var(--g-cyan-soft)] g-cyan font-semibold'
                        : 'border-[var(--g-rule)] g-ink-2'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {customKind === 'hooks' ? (
                <button
                  type="button"
                  onClick={() => {
                    setEditingHookId(null);
                    setHookEvent('PreToolUse');
                    setHookName('');
                    setHookMatcher('');
                    setHookCommand('');
                    setHookTimeout('15');
                    setHookScope('workspace');
                    setHookEnabled(true);
                    setHookModalOpen(true);
                  }}
                  className="g-cta h-7 px-3 text-[11px] flex items-center gap-1 shrink-0"
                >
                  <IconPlus className="w-3 h-3" />
                  <span>新建 Hook</span>
                </button>
              ) : (
                <div className="flex items-center gap-1.5 shrink-0">
                    {customKind === 'rules' && (
                    <button
                      type="button"
                      onClick={() => openNewCustomization('AGENTS.md')}
                      className="g-card h-7 px-2.5 r-xs text-[10.5px] font-mono g-cyan"
                    >
                      + AGENTS.md
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => openNewCustomization()}
                    className="g-cta h-7 px-3 text-[11px] flex items-center gap-1"
                  >
                    <IconPlus className="w-3 h-3" />
                    <span>新建</span>
                  </button>
                </div>
              )}
            </div>

            {customError && (
              <div
                className="g-card r-sm p-2.5 border flex items-center justify-between gap-2 text-[11px] font-mono text-rose-400"
                style={{ borderColor: 'var(--g-red)', background: 'var(--g-red-soft)' }}
              >
                <span className="break-words">{customError}</span>
                <button
                  type="button"
                  onClick={() => void loadCustomizations()}
                  className="g-card h-6 px-2 r-xs text-[10px] font-mono g-cyan shrink-0"
                >
                  重试
                </button>
              </div>
            )}

            {/* 20k Token Budget Meter for 5-Tier Rules (ECO-CUST-03) */}
            {customKind === 'rules' && (
              <div className="g-card r-sm p-3 space-y-1.5">
                <div className="flex items-center justify-between text-[11px] font-mono">
                  <span className="g-ink-2">5-Tier Rules Token 预算占用 (defaultRulesBudget)</span>
                  <span
                    style={{
                      color: totalRuleTokens > RULES_TOKEN_BUDGET ? 'var(--g-red)' : 'var(--g-cyan)',
                    }}
                  >
                    {totalRuleTokens.toLocaleString()} / {RULES_TOKEN_BUDGET.toLocaleString()} tokens
                  </span>
                </div>
                <div className="h-1.5 rounded-full bg-[var(--g-glass-card-2)] overflow-hidden">
                  <div
                    className="h-full rounded-full transition-all"
                    style={{
                      width: `${Math.min(100, Math.round((totalRuleTokens / RULES_TOKEN_BUDGET) * 100))}%`,
                      background: totalRuleTokens > RULES_TOKEN_BUDGET ? 'var(--g-red)' : 'var(--g-cyan)',
                    }}
                  />
                </div>
              </div>
            )}

            {/* Legacy Workflow Deprecation & 1-Click Migration Banner (ECO-CUST-06) */}
            {customKind === 'workflows' && legacyWorkflowsCount > 0 && (
              <div
                className="g-card r-sm p-2.5 border flex items-center justify-between gap-2 text-[11.5px]"
                style={{ borderColor: 'var(--g-ochre)', background: 'var(--g-ochre-soft)' }}
              >
                <div className="min-w-0">
                  <div className="font-semibold g-ink-1">
                    检测到 {legacyWorkflowsCount} 个旧版 Markdown Workflow（官方已弃用）
                  </div>
                  <div className="text-[10.5px] g-ink-2">
                    现代工作流使用 <code className="font-mono">SKILL.md</code> 或 Python{' '}
                    <code className="font-mono">run_workflow</code> (<code className="font-mono">workflow.json</code>)
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void handleMigrateWorkflows()}
                  className="g-cta h-7 px-2.5 text-[10.5px] font-mono shrink-0"
                >
                  一键全部迁移为 Skill
                </button>
              </div>
            )}

            {/* 1. SKILLS LIST */}
            {customKind === 'skills' && (
              <div className="g-card r-sm divide-y divide-[var(--g-rule)] overflow-hidden">
                {skills.length === 0 ? (
                  <div className="p-6 text-center text-xs g-ink-3">暂无 Skills 配置</div>
                ) : (
                  skills.map((item) => {
                    const isReadOnly = isSkillReadOnly(item);
                    const isEnabled = item.enabled !== false;
                    return (
                      <div key={item.id} className="px-3 py-2.5 space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              setCustomReadOnly(isReadOnly);
                              setCustomName(item.name);
                              setCustomScope(item.scope === 'workspace' ? 'workspace' : 'global');
                              setCustomContent(item.content || '');
                              setSkillDesc(item.description || '');
                              setSkillHint(item.inputHint || '');
                              setSkillDisableSlash(Boolean(item.disableSlashCommand));
                              setCustomEditOpen(true);
                            }}
                            className="min-w-0 flex-1 text-left"
                          >
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="text-[13px] font-medium g-ink-1 truncate">{item.name}</span>
                              <span className="prts-inv shrink-0 uppercase">
                                {item.originScope || item.scope}
                              </span>
                              {item.isCrossAgent && (
                                <span className="prts-native-tag">~/.agents</span>
                              )}
                              {item.disableSlashCommand && (
                                <span className="prts-native-tag">no-slash</span>
                              )}
                            </div>
                            {item.description && (
                              <div className="text-[11px] g-ink-2 truncate mt-0.5">{item.description}</div>
                            )}
                            <div className="text-[10px] font-mono g-ink-4 truncate">{item.path}</div>
                          </button>

                          <div className="flex items-center gap-1.5 shrink-0">
                            {!isReadOnly && (
                              <button
                                type="button"
                                aria-label={`删除 ${item.name}`}
                                onClick={() => void handleDeleteCustom(item)}
                                className="g-ghost w-7 h-7 flex items-center justify-center text-rose-400"
                              >
                                <IconTrash className="w-3.5 h-3.5" />
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={isReadOnly}
                              onClick={() => void handleToggleSkillEnabled(item)}
                              aria-label={`${isEnabled ? '停用' : '启用'} Skill ${item.name}`}
                              title={isReadOnly ? '内置或插件提供的 Skill 为只读项' : undefined}
                              className={`g-tog ${isEnabled ? 'on' : ''} disabled:opacity-40`}
                            >
                              <span className="g-tog-knob" />
                            </button>
                          </div>
                        </div>

                        {item.companionFiles && item.companionFiles.length > 0 && (
                          <div className="flex flex-wrap items-center gap-1 pt-0.5">
                            <span className="text-[9.5px] font-mono g-ink-4">附属文件:</span>
                            {item.companionFiles.map((cf) => (
                              <button
                                key={cf}
                                type="button"
                                onClick={() => void handleOpenCompanionFile(item, cf)}
                                className="px-1.5 py-0.5 rounded bg-[var(--g-glass-card-2)] text-[10px] font-mono g-cyan hover:underline"
                              >
                                {cf}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            )}

            {/* 2. RULES LIST (5-Tier Precedence + AGENTS.md + 24KB warning + rules.json toggle) */}
            {customKind === 'rules' && (
              <div className="g-card r-sm divide-y divide-[var(--g-rule)] overflow-hidden">
                {rules.length === 0 ? (
                  <div className="p-6 text-center text-xs g-ink-3">暂无 Rules 或 AGENTS.md 规则</div>
                ) : (
                  rules.map((item) => {
                    const isReadOnly = isRuleReadOnly(item);
                    const isEnabled = item.enabled !== false;
                    const overCap = Boolean(
                      item.overCapWarning || (item.sizeBytes && item.sizeBytes > RULE_FILE_CAP_BYTES),
                    );
                    return (
                      <div key={item.id} className="px-3 py-2.5 flex items-center justify-between gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            setCustomReadOnly(isReadOnly);
                            setCustomName(item.name);
                            setCustomScope(item.scope === 'workspace' ? 'workspace' : 'global');
                            setCustomContent(item.content || '');
                            setRuleTrigger(item.trigger || 'always_on');
                            setRuleDesc(item.description || '');
                            setRuleGlobs((item.globs || []).join(', '));
                            setCustomEditOpen(true);
                          }}
                          className="min-w-0 flex-1 text-left space-y-0.5"
                        >
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="text-[13px] font-medium g-ink-1 truncate">{item.name}</span>
                            {item.tier && (
                              <span className="prts-inv shrink-0">T{item.tier}</span>
                            )}
                            <span className="prts-native-tag uppercase">
                              {item.originScope || item.scope}
                            </span>
                            {item.trigger && (
                              <span className="px-1.5 py-0.5 rounded bg-[var(--g-cyan-soft)] g-cyan text-[9.5px] font-mono">
                                {item.trigger}
                              </span>
                            )}
                            {typeof item.estTokens === 'number' && (
                              <span className="text-[10px] font-mono g-ink-3">~{item.estTokens} tok</span>
                            )}
                            {overCap && (
                              <span className="prts-warn-tag">&gt;24KB 截断告警</span>
                            )}
                          </div>
                          {item.tier && TIER_LABELS[item.tier] && (
                            <div className="text-[10px] font-mono g-ink-3">{TIER_LABELS[item.tier]}</div>
                          )}
                          {item.globs && item.globs.length > 0 && (
                            <div className="text-[10px] font-mono g-cyan truncate">
                              globs: {item.globs.join(', ')}
                            </div>
                          )}
                          <div className="text-[10px] font-mono g-ink-4 truncate">{item.path}</div>
                        </button>

                        <div className="flex items-center gap-1.5 shrink-0">
                          {!isReadOnly && (
                            <button
                              type="button"
                              aria-label={`删除 ${item.name}`}
                              onClick={() => void handleDeleteCustom(item)}
                              className="g-ghost w-7 h-7 flex items-center justify-center text-rose-400"
                            >
                              <IconTrash className="w-3.5 h-3.5" />
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={isReadOnly}
                            onClick={() => void handleToggleRuleEnabled(item)}
                            aria-label={`${isEnabled ? '停用' : '启用'} Rule ${item.name}`}
                            title={isReadOnly ? '插件或内置 Rule 为只读项' : undefined}
                            className={`g-tog ${isEnabled ? 'on' : ''} disabled:opacity-40`}
                          >
                            <span className="g-tog-knob" />
                          </button>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            )}

            {/* 3. SUBAGENTS LIST (ECO-CUST-04) */}
            {customKind === 'agents' && (
              <div className="g-card r-sm divide-y divide-[var(--g-rule)] overflow-hidden">
                {agents.length === 0 ? (
                  <div className="p-6 text-center text-xs g-ink-3">暂无自定义 Subagents (agents/*.md)</div>
                ) : (
                  agents.map((ag) => {
                    const isReadOnly = isAgentReadOnly(ag);
                    const isEnabled = ag.enabled !== false;
                    return (
                      <div key={ag.id} className="px-3 py-2.5 flex items-center justify-between gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            setCustomReadOnly(isReadOnly);
                            setCustomName(ag.name);
                            setCustomScope(ag.scope === 'workspace' ? 'workspace' : 'global');
                            setCustomContent(ag.content || ag.promptBody || '');
                            setAgentDesc(ag.description || '');
                            setAgentModel(ag.model || '');
                            setAgentSubagent(ag.subagent !== false);
                            setAgentMainAgent(Boolean(ag.mainAgent));
                            setAgentToolsCsv((ag.tools || []).join(', '));
                            setAgentSkillsCsv((ag.skills || []).join(', '));
                            setAgentExcludeDefaults(Boolean(ag.excludeDefaultComponents));
                            setCustomEditOpen(true);
                          }}
                          className="min-w-0 flex-1 text-left space-y-0.5"
                        >
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="text-[13px] font-semibold g-ink-1 truncate">{ag.name}</span>
                            <span className="prts-inv uppercase">{ag.scope}</span>
                            {ag.model && <span className="prts-native-tag">{ag.model}</span>}
                            {ag.mainAgent && <span className="prts-native-tag">main</span>}
                            {ag.subagent !== false && <span className="prts-native-tag">subagent</span>}
                          </div>
                          {ag.description && (
                            <div className="text-[11px] g-ink-2 truncate">{ag.description}</div>
                          )}
                          <div className="text-[10px] font-mono g-ink-4 truncate">{ag.path}</div>
                        </button>

                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={() =>
                              void createSession({
                                hostId: selectedHostId,
                                workspace: selectedWorkspace,
                                agent: ag.name,
                                model: ag.model || undefined,
                                title: `@${ag.name} 会话`,
                              })
                            }
                            className="g-card h-7 px-2 r-xs text-[10.5px] font-mono g-cyan flex items-center gap-1"
                          >
                            <IconPlay className="w-2.5 h-2.5" />
                            <span>启动</span>
                          </button>
                          {!isReadOnly && (
                            <button
                              type="button"
                              aria-label={`删除 ${ag.name}`}
                              onClick={() => void handleDeleteCustom(ag)}
                              className="g-ghost w-7 h-7 flex items-center justify-center text-rose-400"
                            >
                              <IconTrash className="w-3.5 h-3.5" />
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={isReadOnly}
                            onClick={() => void handleToggleAgentEnabled(ag)}
                            aria-label={`${isEnabled ? '停用' : '启用'} Subagent ${ag.name}`}
                            title={isReadOnly ? '插件或内置 Subagent 为只读项' : undefined}
                            className={`g-tog ${isEnabled ? 'on' : ''} disabled:opacity-40`}
                          >
                            <span className="g-tog-knob" />
                          </button>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            )}

            {/* 4. LIFECYCLE HOOKS LIST (hooks.json, ECO-CUST-05) */}
            {customKind === 'hooks' && (
              <div className="g-card r-sm divide-y divide-[var(--g-rule)] overflow-hidden">
                {hooks.length === 0 ? (
                  <div className="p-6 text-center text-xs g-ink-3">暂无生命周期事件钩子 (hooks.json)</div>
                ) : (
                  hooks.map((h) => (
                    <div key={h.id} className="px-3 py-2.5 space-y-1.5">
                      {h.misplacedWarning && (
                        <div className="p-1.5 r-xs text-[10.5px] font-mono text-amber-400 bg-[var(--g-ochre-soft)] flex items-center gap-1.5">
                          <IconAlert className="w-3.5 h-3.5 shrink-0" />
                          <span>
                            路径无效 ({h.configPath})：插件 hooks.json 必须位于插件根目录而非 hooks/ 子目录！
                          </span>
                        </div>
                      )}
                      <div className="flex items-center justify-between gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            if (h.scope === 'plugin') return;
                            setEditingHookId(h.id);
                            setHookEvent(h.event);
                            setHookName(h.name || '');
                            setHookMatcher(h.matcher || '');
                            setHookCommand(h.command);
                            setHookTimeout(h.timeout ? String(h.timeout) : '15');
                            setHookScope(h.scope === 'workspace' ? 'workspace' : 'global');
                            setHookEnabled(h.enabled);
                            setHookModalOpen(true);
                          }}
                          className="min-w-0 flex-1 text-left"
                        >
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="prts-inv">{h.event}</span>
                            {h.name && <span className="text-[12.5px] font-medium g-ink-1">{h.name}</span>}
                            <span className="prts-native-tag uppercase">{h.scope}</span>
                            {h.matcher && (
                              <span className="text-[10px] font-mono g-cyan">matcher: /{h.matcher}/</span>
                            )}
                            {typeof h.timeout === 'number' && (
                              <span className="text-[10px] font-mono g-ink-3">{h.timeout}s</span>
                            )}
                          </div>
                          <div className="text-[11px] font-mono g-ink-2 truncate mt-0.5">$ {h.command}</div>
                          <div className="text-[10px] font-mono g-ink-4 truncate">{h.configPath}</div>
                        </button>

                        <div className="flex items-center gap-1.5 shrink-0">
                          {h.scope !== 'plugin' && (
                            <button
                              type="button"
                              aria-label={`删除 ${h.name || h.event}`}
                              onClick={() => void handleDeleteHook(h)}
                              className="g-ghost w-7 h-7 flex items-center justify-center text-rose-400"
                            >
                              <IconTrash className="w-3.5 h-3.5" />
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={h.scope === 'plugin'}
                            onClick={() => void handleToggleHook(h)}
                            title={h.scope === 'plugin' ? '插件内置 Hook 请通过启用/停用对应插件管理' : undefined}
                            className={`g-tog ${h.enabled ? 'on' : ''} disabled:opacity-40`}
                          >
                            <span className="g-tog-knob" />
                          </button>
                        </div>
                      </div>
                    </div>
                  ))
                )}
              </div>
            )}

            {/* 5. WORKFLOWS LIST (Python workflow.json + Legacy Migrate to Skill, ECO-CUST-06) */}
            {customKind === 'workflows' && (
              <div className="g-card r-sm divide-y divide-[var(--g-rule)] overflow-hidden">
                {workflows.length === 0 ? (
                  <div className="p-6 text-center text-xs g-ink-3">暂无 Workflows 配置</div>
                ) : (
                  workflows.map((wf) => {
                    const isPython = wf.kind === 'python';
                    return (
                      <div key={wf.id} className="px-3 py-2.5 space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              setCustomReadOnly(wf.scope === 'plugin');
                              setCustomName(wf.name);
                              setCustomScope(wf.scope === 'workspace' ? 'workspace' : 'global');
                              setCustomContent(wf.content || '');
                              setCustomEditOpen(true);
                            }}
                            className="min-w-0 flex-1 text-left"
                          >
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="text-[13px] font-medium g-ink-1 truncate">{wf.name}</span>
                              <span className="prts-inv uppercase">{wf.scope}</span>
                              {isPython ? (
                                <span className="px-1.5 py-0.5 rounded bg-[var(--g-cyan-soft)] g-cyan text-[9.5px] font-mono">
                                  Python run_workflow
                                </span>
                              ) : (
                                <span className="prts-warn-tag">Legacy .md</span>
                              )}
                            </div>
                            {wf.description && (
                              <div className="text-[11px] g-ink-2 truncate mt-0.5">{wf.description}</div>
                            )}
                            <div className="text-[10px] font-mono g-ink-4 truncate">{wf.path}</div>
                          </button>

                          <div className="flex items-center gap-1.5 shrink-0">
                            {!isPython && (
                              <button
                                type="button"
                                onClick={() => void handleMigrateWorkflows(wf)}
                                className="g-card h-7 px-2 r-xs text-[10px] font-mono g-cyan"
                              >
                                迁移为 Skill
                              </button>
                            )}
                            {wf.scope !== 'plugin' && (
                              <button
                                type="button"
                                aria-label={`删除 ${wf.name}`}
                                onClick={() => void handleDeleteCustom(wf)}
                                className="g-ghost w-7 h-7 flex items-center justify-center text-rose-400"
                              >
                                <IconTrash className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </div>
                        </div>

                        {isPython && wf.schema && (
                          <pre className="m-0 p-2 r-xs g-code border g-rule text-[10px] font-mono g-ink-2 overflow-x-auto max-h-28">
                            workflow.json: {JSON.stringify(wf.schema, null, 2)}
                          </pre>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            )}
          </section>
        )}

        {/* ==================== TAB 3: FULL /AUTOMATION EDITOR ==================== */}
        {tab === 'automations' && (
          <section className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-mono g-ink-3 min-w-0">
                DSH 定时任务 (宿主 schedule 与移动端任务统一管理)
              </span>
              <button
                type="button"
                aria-label="新建自动化"
                onClick={openCreateAutomation}
                className="g-cta h-7 px-2.5 text-[11px] flex items-center gap-1 whitespace-nowrap shrink-0"
              >
                <IconPlus className="w-3 h-3" />
                <span>新建任务</span>
              </button>
            </div>

            {autoStatus && (
              <div
                className={`g-card r-sm p-2 text-[11px] font-mono border ${
                  autoStatus.level === 'error' ? 'text-rose-400' : 'g-cyan'
                }`}
                style={
                  autoStatus.level === 'error'
                    ? { borderColor: 'var(--g-red)' }
                    : { borderColor: 'var(--g-cyan-ring)' }
                }
              >
                {autoStatus.message}
              </div>
            )}

            {autoFormOpen && (
              <form onSubmit={(e) => void handleSaveAutomation(e)} className="g-card r-sm p-3 space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-[11.5px] font-mono g-cyan">
                    {editingTrigger ? `编辑自动化: ${editingTrigger.name}` : '新建 /automation 定时触发器'}
                  </span>
                  <div className="flex items-center gap-1 text-[10.5px] font-mono">
                    {(['cron', 'once'] as const).map((sk) => (
                      <button
                        key={sk}
                        type="button"
                        onClick={() => setAutoScheduleKind(sk)}
                        className={`px-2 py-0.5 rounded border ${
                          autoScheduleKind === sk
                            ? 'border-[var(--g-cyan-ring)] bg-[var(--g-cyan-soft)] g-cyan'
                            : 'border-[var(--g-rule)] g-ink-3'
                        }`}
                      >
                        {sk === 'cron' ? '周期 Cron' : '单次 One-Shot'}
                      </button>
                    ))}
                  </div>
                </div>

                <input
                  type="text"
                  value={autoName}
                  onChange={(e) => setAutoName(e.target.value)}
                  placeholder="任务名称（如 每日早间 PR 巡检）"
                  required
                  className="w-full h-8 px-2.5 rounded bg-[var(--g-glass-card-2)] border g-rule text-[12px] g-ink-1"
                />

                {/* Host / Workspace / Model / Mode */}
                <div className="grid grid-cols-2 gap-1.5">
                  <select
                    value={autoHostId}
                    onChange={(e) => setAutoHostId(e.target.value)}
                    aria-label="自动化执行主机"
                    className="h-8 px-2 rounded bg-[var(--g-glass-card-2)] border g-rule text-[11.5px] font-mono g-ink-1"
                  >
                    {hosts.map((h) => (
                      <option key={h.id} value={h.id}>
                        主机: {h.name}
                      </option>
                    ))}
                  </select>
                  <input
                    type="text"
                    value={autoWorkspace}
                    onChange={(e) => setAutoWorkspace(e.target.value)}
                    placeholder="工作区路径"
                    className="h-8 px-2.5 rounded bg-[var(--g-glass-card-2)] border g-rule text-[11.5px] font-mono g-ink-1"
                  />
                </div>

                <div className="grid grid-cols-2 gap-1.5">
                  <select
                    value={autoModel}
                    onChange={(e) => setAutoModel(e.target.value)}
                    aria-label="自动化模型"
                    className="h-8 px-2 rounded bg-[var(--g-glass-card-2)] border g-rule text-[11.5px] font-mono g-ink-1"
                  >
                    <option value="">默认模型</option>
                    {hostModels.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name}
                      </option>
                    ))}
                  </select>
                  <select
                    value={autoMode}
                    onChange={(e) => setAutoMode(e.target.value)}
                    aria-label="自动化执行模式"
                    className="h-8 px-2 rounded bg-[var(--g-glass-card-2)] border g-rule text-[11.5px] font-mono g-ink-1"
                  >
                    <option value="default">Mode: Default</option>
                    <option value="accept-edits">Mode: Accept Edits</option>
                    <option value="auto">Mode: Auto</option>
                    <option value="plan">Mode: Plan</option>
                    <option value="turbo">Mode: ⚡ Turbo</option>
                  </select>
                </div>

                {/* Cadence Presets or One-shot Datetime */}
                {autoScheduleKind === 'cron' ? (
                  <>
                    <div className="flex flex-wrap items-center gap-1">
                      <span className="text-[10.5px] font-mono g-ink-3">频率预设:</span>
                      {CADENCE_PRESETS.map((cp) => (
                        <button
                          key={cp.id}
                          type="button"
                          onClick={() => setAutoSchedule(cp.cron)}
                          className={`px-2 py-0.5 rounded text-[10.5px] font-mono border ${
                            autoSchedule === cp.cron
                              ? 'border-[var(--g-cyan-ring)] bg-[var(--g-cyan-soft)] g-cyan'
                              : 'border-[var(--g-rule)] g-ink-2'
                          }`}
                        >
                          {cp.label}
                        </button>
                      ))}
                    </div>
                    <div className="grid grid-cols-2 gap-1.5">
                      <input
                        type="text"
                        value={autoSchedule}
                        onChange={(e) => setAutoSchedule(e.target.value)}
                        placeholder="Cron: 0 9 * * *"
                        required
                        className="h-8 px-2.5 rounded bg-[var(--g-glass-card-2)] border g-rule text-[12px] font-mono g-ink-1"
                      />
                      <input
                        type="text"
                        value={autoTimezone}
                        onChange={(e) => setAutoTimezone(e.target.value)}
                        placeholder="IANA 时区"
                        className="h-8 px-2.5 rounded bg-[var(--g-glass-card-2)] border g-rule text-[12px] font-mono g-ink-1"
                      />
                    </div>
                  </>
                ) : (
                  <div className="grid grid-cols-2 gap-1.5">
                    <input
                      type="datetime-local"
                      value={autoRunAt}
                      onChange={(e) => setAutoRunAt(e.target.value)}
                      required
                      className="h-8 px-2 rounded bg-[var(--g-glass-card-2)] border g-rule text-[11.5px] font-mono g-ink-1"
                    />
                    <input
                      type="text"
                      value={autoTimezone}
                      onChange={(e) => setAutoTimezone(e.target.value)}
                      placeholder="IANA 时区"
                      className="h-8 px-2.5 rounded bg-[var(--g-glass-card-2)] border g-rule text-[12px] font-mono g-ink-1"
                    />
                  </div>
                )}

                {/* Advanced Schedule Flags: --reuse-conversation, ExactTiming, MaxIterations */}
                <div className="flex flex-wrap items-center gap-3 text-[11px] font-mono g-ink-2">
                  <label className="flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={autoReuseConv}
                      onChange={(e) => setAutoReuseConv(e.target.checked)}
                    />
                    <span>复用同一会话 (--reuse-conversation)</span>
                  </label>
                  <label className="flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={autoExactTiming}
                      onChange={(e) => setAutoExactTiming(e.target.checked)}
                    />
                    <span>精确整点触发 (ExactTiming)</span>
                  </label>
                  <div className="flex items-center gap-1">
                    <span>最大次数:</span>
                    <input
                      type="number"
                      min={1}
                      value={autoMaxIterations}
                      onChange={(e) => setAutoMaxIterations(e.target.value)}
                      placeholder="不限"
                      className="w-16 h-6 px-1.5 rounded bg-[var(--g-glass-card-2)] border g-rule text-[11px] font-mono g-ink-1"
                    />
                  </div>
                </div>

                {/* agent_permissions: access_grants & extra workspace_uris */}
                <div className="space-y-1">
                  <div className="text-[10.5px] font-mono g-ink-3">后台执行权限授权 (agent_permissions):</div>
                  <div className="flex flex-wrap gap-1">
                    {['read_workspace', 'write_files', 'run_commands', 'internet_access', 'mcp_tools'].map((grant) => {
                      const active = autoAccessGrants.includes(grant);
                      return (
                        <button
                          key={grant}
                          type="button"
                          onClick={() =>
                            setAutoAccessGrants((prev) =>
                              active ? prev.filter((g) => g !== grant) : [...prev, grant],
                            )
                          }
                          className={`px-2 py-0.5 rounded text-[10px] font-mono border ${
                            active
                              ? 'border-[var(--g-cyan-ring)] bg-[var(--g-cyan-soft)] g-cyan'
                              : 'border-[var(--g-rule)] g-ink-3'
                          }`}
                        >
                          {active ? '✓ ' : '+ '}
                          {grant}
                        </button>
                      );
                    })}
                  </div>
                  <input
                    type="text"
                    value={autoExtraWorkspaces}
                    onChange={(e) => setAutoExtraWorkspaces(e.target.value)}
                    placeholder="附加授权目录 workspace_uris (逗号分隔，可选)"
                    className="w-full h-7 px-2 rounded bg-[var(--g-glass-card-2)] border g-rule text-[11px] font-mono g-ink-1"
                  />
                </div>

                <textarea
                  rows={3}
                  value={autoPrompt}
                  onChange={(e) => setAutoPrompt(e.target.value)}
                  placeholder="触发执行的 Prompt 指令..."
                  required
                  className="w-full p-2.5 rounded bg-[var(--g-glass-card-2)] border g-rule text-[12px] g-ink-1 resize-none"
                />
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setAutoFormOpen(false);
                      setEditingTrigger(null);
                    }}
                    className="g-ghost h-7 px-2.5 text-[11.5px]"
                  >
                    取消
                  </button>
                  <button type="submit" disabled={autoSaving} className="g-cta h-7 px-3 text-[11.5px] disabled:opacity-50">
                    {autoSaving ? '保存中...' : editingTrigger ? '保存修改' : '创建触发器'}
                  </button>
                </div>
              </form>
            )}

            <div className="space-y-2">
              {triggers.length === 0 ? (
                <div className="g-card r-sm p-6 text-center text-xs g-ink-3">暂无定时自动化任务</div>
              ) : (
                triggers.map((t) => {
                  const showRuns = expandedRunsId === t.id;
                  return (
                    <div key={t.id} className="g-card r-sm p-3 space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="text-[13px] font-semibold g-ink-1 truncate">{t.name}</span>
                            <span className="prts-inv shrink-0">
                              {t.scheduleKind === 'once' ? `ONCE ${t.runAt || t.schedule}` : t.schedule}
                            </span>
                            <span className="prts-native-tag">{t.source}</span>
                            {t.reuseConversation && <span className="prts-native-tag">reuse</span>}
                            {t.exactTiming && <span className="prts-native-tag">exact</span>}
                            {t.lastStatus && (
                              <span
                                className="text-[9.5px] font-mono px-1.5 py-0.5 rounded shrink-0"
                                style={{
                                  color:
                                    t.lastStatus === 'error'
                                      ? 'var(--g-red)'
                                      : t.lastStatus === 'running'
                                        ? 'var(--g-cyan)'
                                        : 'var(--g-green)',
                                  background:
                                    t.lastStatus === 'error'
                                      ? 'var(--g-red-soft)'
                                      : 'var(--g-glass-card-2)',
                                }}
                              >
                                {t.lastStatus}
                              </span>
                            )}
                          </div>
                          <div className="text-[10.5px] font-mono g-ink-3 truncate">
                            {t.hostId} · {t.workspace} · {t.timezone || 'UTC'}
                            {t.model ? ` · ${t.model}` : ''}
                            {t.mode ? ` · ${t.mode}` : ''} ·{' '}
                            {t.lastRunAt ? `上次 ${formatRelativeTime(t.lastRunAt)}` : '未运行'}
                            {t.nextRunAt ? ` · 下次 ${formatRelativeTime(t.nextRunAt)}` : ''}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => openEditAutomation(t)}
                          title="编辑任务"
                          className="g-ghost w-7 h-7 flex items-center justify-center g-ink-2 shrink-0"
                        >
                          <IconEdit className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={autoRunBusyId === t.id}
                          onClick={() => void handleRunAutomationNow(t)}
                          title="立即运行"
                          className="g-card h-7 px-2 r-xs text-[11px] font-mono g-cyan flex items-center gap-1 shrink-0 disabled:opacity-50"
                        >
                          <IconPlay className="w-2.5 h-2.5" />
                          <span>{autoRunBusyId === t.id ? '运行中...' : '立即跑'}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => void deleteAutomation(t.id, t.hostId)}
                          aria-label={`删除任务 ${t.name}`}
                          className="g-ghost w-7 h-7 flex items-center justify-center text-rose-400 shrink-0"
                        >
                          <IconTrash className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          aria-label={`${t.enabled ? '停用' : '启用'}任务 ${t.name}`}
                          onClick={() => void handleToggleAutomationEnabled(t)}
                          className={`g-tog ${t.enabled ? 'on' : ''}`}
                        >
                          <span className="g-tog-knob" />
                        </button>
                      </div>
                      <div className="text-[11.5px] g-ink-2 line-clamp-2">{t.prompt}</div>
                      {t.lastError && (
                        <div className="text-[10.5px] font-mono text-rose-400 truncate">
                          上次错误: {t.lastError}
                        </div>
                      )}
                      <div className="flex items-center gap-3 text-[11px] font-mono">
                        {t.lastSessionId && (
                          <button
                            type="button"
                            onClick={() => void selectSession(t.lastSessionId!, true)}
                            className="g-cyan hover:underline"
                          >
                            查看最近执行会话 →
                          </button>
                        )}
                        {t.runs && t.runs.length > 0 && (
                          <button
                            type="button"
                            onClick={() => setExpandedRunsId(showRuns ? null : t.id)}
                            className="g-ink-3 hover:g-ink-1"
                          >
                            {showRuns ? '收起历史' : `运行历史 (${t.runs.length})`}
                          </button>
                        )}
                      </div>
                      {showRuns && t.runs && (
                        <div className="pt-1.5 border-t g-rule space-y-1 text-[10.5px] font-mono">
                          {t.runs.slice(0, 15).map((run) => (
                            <div key={run.id} className="flex items-center justify-between gap-2">
                              <span className="g-ink-2">{formatRelativeTime(run.startedAt)}</span>
                              <div className="flex items-center gap-2">
                                <span
                                  style={{
                                    color:
                                      run.status === 'error'
                                        ? 'var(--g-red)'
                                        : run.status === 'running'
                                          ? 'var(--g-cyan)'
                                          : 'var(--g-green)',
                                  }}
                                >
                                  {run.status}
                                </span>
                                {run.sessionId && (
                                  <button
                                    type="button"
                                    onClick={() => void selectSession(run.sessionId!, true)}
                                    className="g-cyan hover:underline"
                                  >
                                    进入会话 →
                                  </button>
                                )}
                              </div>
                              {run.error && <span className="text-rose-400 truncate max-w-[160px]">{run.error}</span>}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </section>
        )}

        </div>
      </div>

      {/* ==================== MODALS ==================== */}

      {/* 1. Plugin MCP Variables Setup Modal (ECO-PLUG-04) */}
      {varModalPlugin && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ background: 'var(--g-drawer-scrim)' }}
          onClick={() => setVarModalPlugin(null)}
        >
          <form
            onSubmit={(e) => void handleSaveVariables(e)}
            onClick={(e) => e.stopPropagation()}
            className="g-sheet border g-rule-2 rounded-[14px] p-4 w-full max-w-md space-y-3"
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <IconKey className="g-cyan" />
                <span className="text-[14px] font-semibold g-ink-1">
                  配置 MCP 变量 · {varModalPlugin.displayName || varModalPlugin.name}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setVarModalPlugin(null)}
                className="g-ghost w-7 h-7 flex items-center justify-center"
              >
                <IconClose />
              </button>
            </div>
            {varSpecs.length === 0 ? (
              <div className="text-[12px] g-ink-3 py-3">该插件未声明待填写的 ${'{VAR}'} 占位变量。</div>
            ) : (
              <div className="space-y-2.5 max-h-[55dvh] overflow-y-auto phone-scroll">
                {varSpecs.map((spec) => (
                  <div key={spec.name} className="space-y-1">
                    <label className="block text-[11.5px] font-mono g-ink-1">
                      {spec.title || spec.name}{' '}
                      <span className="g-ink-4">(${`{${spec.name}}`})</span>
                    </label>
                    {spec.description && <div className="text-[10.5px] g-ink-3">{spec.description}</div>}
                    <input
                      type={spec.secret !== false && /key|token|secret|password/i.test(spec.name) ? 'password' : 'text'}
                      value={varValues[spec.name] || ''}
                      onChange={(e) => setVarValues((prev) => ({ ...prev, [spec.name]: e.target.value }))}
                      placeholder={`输入 ${spec.name}`}
                      className="w-full h-8 px-2.5 rounded bg-[var(--g-glass-card)] border g-rule-2 text-[12px] font-mono g-ink-1"
                    />
                  </div>
                ))}
              </div>
            )}
            <div className="flex justify-end gap-2 pt-1">
              <button type="button" onClick={() => setVarModalPlugin(null)} className="g-ghost h-8 px-3 text-[12px]">
                取消
              </button>
              <button type="submit" disabled={savingVars} className="g-cta h-8 px-4 text-[12px]">
                {savingVars ? '保存中...' : '保存并启用'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* 2. Multi-Agent Settings Migration Wizard Modal (ECO-PLUG-06) */}
      {migrateModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ background: 'var(--g-drawer-scrim)' }}
          onClick={() => setMigrateModalOpen(false)}
        >
          <form
            onSubmit={(e) => void handleMigrateAgentSettings(e)}
            onClick={(e) => e.stopPropagation()}
            className="g-sheet border g-rule-2 rounded-[14px] p-4 w-full max-w-md space-y-3"
          >
            <div className="flex items-center justify-between">
              <span className="text-[14px] font-semibold g-ink-1">跨工具 Agent 配置迁移向导</span>
              <button
                type="button"
                onClick={() => setMigrateModalOpen(false)}
                className="g-ghost w-7 h-7 flex items-center justify-center"
              >
                <IconClose />
              </button>
            </div>
            <div className="text-[11.5px] g-ink-3">
              从其他 AI 编程助手自动扫描并打包 MCP 服务器、Skills、Slash 命令、Subagents、Hooks 与规则至{' '}
              <code className="font-mono">imported-&lt;source&gt;-settings</code> 插件：
            </div>
            <div className="grid grid-cols-2 gap-1.5">
              {(
                [
                  ['claude', 'Claude Code (~/.claude)'],
                  ['codex', 'Codex CLI (~/.codex)'],
                  ['cursor', 'Cursor (~/.cursor)'],
                  ['gemini', 'Gemini CLI (~/.gemini)'],
                ] as const
              ).map(([src, lbl]) => (
                <button
                  key={src}
                  type="button"
                  onClick={() => setMigrateSource(src)}
                  className={`p-2.5 rounded-lg border text-left text-[11.5px] font-mono transition ${
                    migrateSource === src
                      ? 'border-[var(--g-cyan-ring)] bg-[var(--g-cyan-soft)] g-cyan font-semibold'
                      : 'border-[var(--g-rule)] g-card g-ink-2'
                  }`}
                >
                  {lbl}
                </button>
              ))}
            </div>
            {migrateOutput && (
              <pre className="p-2 r-xs g-code border g-rule text-[10.5px] font-mono g-ink-2 whitespace-pre-wrap max-h-32 overflow-y-auto">
                {migrateOutput}
              </pre>
            )}
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setMigrateModalOpen(false)}
                className="g-ghost h-8 px-3 text-[12px]"
              >
                关闭
              </button>
              <button type="submit" disabled={migrating} className="g-cta h-8 px-4 text-[12px]">
                {migrating ? '迁移打包中...' : `从 ${migrateSource} 导入`}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* 3. Create New Plugin Scaffold Modal (ECO-PLUG-06) */}
      {createPluginOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ background: 'var(--g-drawer-scrim)' }}
          onClick={() => setCreatePluginOpen(false)}
        >
          <form
            onSubmit={(e) => void handleCreatePlugin(e)}
            onClick={(e) => e.stopPropagation()}
            className="g-sheet border g-rule-2 rounded-[14px] p-4 w-full max-w-md space-y-3"
          >
            <div className="flex items-center justify-between">
              <span className="text-[14px] font-semibold g-ink-1">创建新插件脚手架 (Agent Plugins 1.1)</span>
              <button
                type="button"
                onClick={() => setCreatePluginOpen(false)}
                className="g-ghost w-7 h-7 flex items-center justify-center"
              >
                <IconClose />
              </button>
            </div>
            <input
              type="text"
              value={newPlugName}
              onChange={(e) => setNewPlugName(e.target.value)}
              placeholder="插件目录名 (如 my-team-tools)"
              required
              className="w-full h-8 px-2.5 rounded bg-[var(--g-glass-card)] border g-rule-2 text-[12px] font-mono g-ink-1"
            />
            <input
              type="text"
              value={newPlugDesc}
              onChange={(e) => setNewPlugDesc(e.target.value)}
              placeholder="插件简述 (description)"
              className="w-full h-8 px-2.5 rounded bg-[var(--g-glass-card)] border g-rule-2 text-[12px] g-ink-1"
            />
            <div className="flex flex-wrap gap-3 text-[11.5px] font-mono g-ink-2">
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={newPlugIncludeSkill}
                  onChange={(e) => setNewPlugIncludeSkill(e.target.checked)}
                />
                <span>生成示例 SKILL.md</span>
              </label>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={newPlugIncludeMcp}
                  onChange={(e) => setNewPlugIncludeMcp(e.target.checked)}
                />
                <span>生成 mcp.json</span>
              </label>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={newPlugIncludeAgent}
                  onChange={(e) => setNewPlugIncludeAgent(e.target.checked)}
                />
                <span>生成 agents/*.md</span>
              </label>
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setCreatePluginOpen(false)}
                className="g-ghost h-8 px-3 text-[12px]"
              >
                取消
              </button>
              <button type="submit" disabled={creatingPlug} className="g-cta h-8 px-4 text-[12px]">
                {creatingPlug ? '创建中...' : '创建插件'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* 4. Link Custom Marketplace Modal (ECO-PLUG-01) */}
      {linkModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ background: 'var(--g-drawer-scrim)' }}
          onClick={() => setLinkModalOpen(false)}
        >
          <form
            onSubmit={(e) => void handleLinkMarketplace(e)}
            onClick={(e) => e.stopPropagation()}
            className="g-sheet border g-rule-2 rounded-[14px] p-4 w-full max-w-md space-y-3"
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5">
                <IconLink className="g-cyan" />
                <span className="text-[14px] font-semibold g-ink-1">链接插件市集</span>
              </div>
              <button
                type="button"
                onClick={() => setLinkModalOpen(false)}
                className="g-ghost w-7 h-7 flex items-center justify-center"
              >
                <IconClose />
              </button>
            </div>
            <input
              type="text"
              value={linkName}
              onChange={(e) => setLinkName(e.target.value)}
              placeholder="市集命名空间 (如 acme-internal)"
              required
              className="w-full h-8 px-2.5 rounded bg-[var(--g-glass-card)] border g-rule-2 text-[12px] font-mono g-ink-1"
            />
            <input
              type="text"
              value={linkTarget}
              onChange={(e) => setLinkTarget(e.target.value)}
              placeholder="Git 仓库 URL 或本地目录路径"
              required
              className="w-full h-8 px-2.5 rounded bg-[var(--g-glass-card)] border g-rule-2 text-[12px] font-mono g-ink-1"
            />
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setLinkModalOpen(false)} className="g-ghost h-8 px-3 text-[12px]">
                取消
              </button>
              <button type="submit" disabled={linking} className="g-cta h-8 px-4 text-[12px]">
                {linking ? '链接中...' : '保存链接'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* 5. Skill / Rule / Subagent / Workflow Editor Modal */}
      {customEditOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ background: 'var(--g-drawer-scrim)' }}
          onClick={() => setCustomEditOpen(false)}
        >
          <form
            onSubmit={(e) => void handleSaveCustom(e)}
            onClick={(e) => e.stopPropagation()}
            className="g-sheet border g-rule-2 rounded-[14px] p-4 w-full max-w-lg space-y-2.5 max-h-[85dvh] overflow-y-auto phone-scroll"
          >
            <div className="flex items-center justify-between">
              <span className="text-[14px] font-semibold g-ink-1">
                {customReadOnly ? `查看只读 ${customKind}` : `编辑 ${customKind}`}
              </span>
              <button
                type="button"
                onClick={() => setCustomEditOpen(false)}
                className="g-ghost w-7 h-7 flex items-center justify-center"
              >
                <IconClose />
              </button>
            </div>

            <div className="grid grid-cols-3 gap-1.5">
              <input
                type="text"
                value={customName}
                onChange={(e) => setCustomName(e.target.value)}
                placeholder={customKind === 'rules' ? '名称（如 AGENTS.md 或 clean-code）' : '名称'}
                disabled={customReadOnly}
                required
                className="col-span-2 h-8 px-2.5 rounded bg-[var(--g-glass-card)] border g-rule-2 text-[12.5px] font-mono g-ink-1"
              />
              <select
                value={customScope}
                disabled={customReadOnly}
                onChange={(e) => setCustomScope(e.target.value as 'global' | 'workspace')}
                className="h-8 px-2 rounded bg-[var(--g-glass-card)] border g-rule-2 text-[12px] font-mono g-ink-1"
              >
                <option value="global">global</option>
                <option value="workspace">workspace</option>
              </select>
            </div>

            {customKind === 'skills' && (
              <div className="space-y-1.5">
                <input
                  type="text"
                  value={skillDesc}
                  disabled={customReadOnly}
                  onChange={(e) => setSkillDesc(e.target.value)}
                  placeholder="触发描述 description (供 Agent 自动发现激活)"
                  className="w-full h-8 px-2.5 rounded bg-[var(--g-glass-card)] border g-rule text-[12px] g-ink-1"
                />
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={skillHint}
                    disabled={customReadOnly}
                    onChange={(e) => setSkillHint(e.target.value)}
                    placeholder="斜杠参数提示 input-hint (可选)"
                    className="flex-1 h-8 px-2.5 rounded bg-[var(--g-glass-card)] border g-rule text-[11.5px] font-mono g-ink-1"
                  />
                  <label className="flex items-center gap-1 text-[11px] font-mono g-ink-2 shrink-0">
                    <input
                      type="checkbox"
                      disabled={customReadOnly}
                      checked={skillDisableSlash}
                      onChange={(e) => setSkillDisableSlash(e.target.checked)}
                    />
                    <span>隐藏 /命令</span>
                  </label>
                </div>
              </div>
            )}

            {customKind === 'rules' && (
              <div className="grid grid-cols-2 gap-1.5">
                <select
                  value={ruleTrigger || 'always_on'}
                  disabled={customReadOnly}
                  onChange={(e) => setRuleTrigger(e.target.value as RuleItem['trigger'])}
                  className="h-8 px-2 rounded bg-[var(--g-glass-card)] border g-rule text-[11.5px] font-mono g-ink-1"
                >
                  <option value="always_on">trigger: always_on</option>
                  <option value="model_decision">trigger: model_decision</option>
                  <option value="glob">trigger: glob</option>
                  <option value="manual">trigger: manual</option>
                </select>
                <input
                  type="text"
                  value={ruleGlobs}
                  disabled={customReadOnly}
                  onChange={(e) => setRuleGlobs(e.target.value)}
                  placeholder="globs: src/**/*.ts, *.py"
                  className="h-8 px-2.5 rounded bg-[var(--g-glass-card)] border g-rule text-[11.5px] font-mono g-ink-1"
                />
                <input
                  type="text"
                  value={ruleDesc}
                  disabled={customReadOnly}
                  onChange={(e) => setRuleDesc(e.target.value)}
                  placeholder="规则简述 description (model_decision 时必填)"
                  className="col-span-2 h-8 px-2.5 rounded bg-[var(--g-glass-card)] border g-rule text-[12px] g-ink-1"
                />
              </div>
            )}

            {customKind === 'agents' && (
              <div className="space-y-1.5">
                <div className="grid grid-cols-2 gap-1.5">
                  <input
                    type="text"
                    value={agentDesc}
                    disabled={customReadOnly}
                    onChange={(e) => setAgentDesc(e.target.value)}
                    placeholder="职责描述 description"
                    className="h-8 px-2.5 rounded bg-[var(--g-glass-card)] border g-rule text-[12px] g-ink-1"
                  />
                  <input
                    type="text"
                    value={agentModel}
                    disabled={customReadOnly}
                    onChange={(e) => setAgentModel(e.target.value)}
                    placeholder="指定模型 (留空继承当前会话)"
                    className="h-8 px-2.5 rounded bg-[var(--g-glass-card)] border g-rule text-[11.5px] font-mono g-ink-1"
                  />
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  <input
                    type="text"
                    value={agentToolsCsv}
                    disabled={customReadOnly}
                    onChange={(e) => setAgentToolsCsv(e.target.value)}
                    placeholder="允许工具 tools (逗号分隔)"
                    className="h-8 px-2.5 rounded bg-[var(--g-glass-card)] border g-rule text-[11.5px] font-mono g-ink-1"
                  />
                  <input
                    type="text"
                    value={agentSkillsCsv}
                    disabled={customReadOnly}
                    onChange={(e) => setAgentSkillsCsv(e.target.value)}
                    placeholder="绑定 Skills (逗号分隔)"
                    className="h-8 px-2.5 rounded bg-[var(--g-glass-card)] border g-rule text-[11.5px] font-mono g-ink-1"
                  />
                </div>
                <div className="flex flex-wrap gap-3 text-[11px] font-mono g-ink-2">
                  <label className="flex items-center gap-1">
                    <input
                      type="checkbox"
                      disabled={customReadOnly}
                      checked={agentSubagent}
                      onChange={(e) => setAgentSubagent(e.target.checked)}
                    />
                    <span>subagent</span>
                  </label>
                  <label className="flex items-center gap-1">
                    <input
                      type="checkbox"
                      disabled={customReadOnly}
                      checked={agentMainAgent}
                      onChange={(e) => setAgentMainAgent(e.target.checked)}
                    />
                    <span>mainAgent</span>
                  </label>
                  <label className="flex items-center gap-1">
                    <input
                      type="checkbox"
                      disabled={customReadOnly}
                      checked={agentExcludeDefaults}
                      onChange={(e) => setAgentExcludeDefaults(e.target.checked)}
                    />
                    <span>excludeDefaultComponents</span>
                  </label>
                </div>
              </div>
            )}

            <textarea
              rows={9}
              value={customContent}
              readOnly={customReadOnly}
              onChange={(e) => setCustomContent(e.target.value)}
              placeholder="Markdown / 系统提示词正文..."
              className="w-full p-2.5 rounded-lg bg-[var(--g-glass-card)] border g-rule-2 text-[12px] font-mono g-ink-1 resize-none"
            />
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setCustomEditOpen(false)} className="g-ghost h-8 px-3 text-[12px]">
                {customReadOnly ? '关闭' : '取消'}
              </button>
              {!customReadOnly && (
                <button type="submit" className="g-cta h-8 px-4 text-[12px]">
                  保存
                </button>
              )}
            </div>
          </form>
        </div>
      )}

      {/* 6. Lifecycle Hook Create/Edit Modal (ECO-CUST-05) */}
      {hookModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ background: 'var(--g-drawer-scrim)' }}
          onClick={() => setHookModalOpen(false)}
        >
          <form
            onSubmit={(e) => void handleSaveHook(e)}
            onClick={(e) => e.stopPropagation()}
            className="g-sheet border g-rule-2 rounded-[14px] p-4 w-full max-w-md space-y-2.5"
          >
            <div className="flex items-center justify-between">
              <span className="text-[14px] font-semibold g-ink-1">
                {editingHookId ? '编辑事件钩子 (hooks.json)' : '新建事件钩子 (hooks.json)'}
              </span>
              <button
                type="button"
                onClick={() => setHookModalOpen(false)}
                className="g-ghost w-7 h-7 flex items-center justify-center"
              >
                <IconClose />
              </button>
            </div>
            <div className="grid grid-cols-2 gap-1.5">
              <select
                value={hookEvent}
                onChange={(e) => setHookEvent(e.target.value)}
                className="h-8 px-2 rounded bg-[var(--g-glass-card)] border g-rule-2 text-[12px] font-mono g-ink-1"
              >
                {HOOK_EVENTS.map((ev) => (
                  <option key={ev} value={ev}>
                    {ev}
                  </option>
                ))}
              </select>
              <select
                value={hookScope}
                onChange={(e) => setHookScope(e.target.value as 'global' | 'workspace')}
                className="h-8 px-2 rounded bg-[var(--g-glass-card)] border g-rule-2 text-[12px] font-mono g-ink-1"
              >
                <option value="workspace">workspace (.agents/hooks.json)</option>
                <option value="global">global (~/.dsh/config/hooks.json)</option>
              </select>
            </div>
            <div className="grid grid-cols-3 gap-1.5">
              <input
                type="text"
                value={hookName}
                onChange={(e) => setHookName(e.target.value)}
                placeholder="钩子名称 (可选)"
                className="col-span-2 h-8 px-2.5 rounded bg-[var(--g-glass-card)] border g-rule text-[12px] g-ink-1"
              />
              <input
                type="number"
                min={1}
                value={hookTimeout}
                onChange={(e) => setHookTimeout(e.target.value)}
                placeholder="超时(s)"
                className="h-8 px-2 rounded bg-[var(--g-glass-card)] border g-rule text-[12px] font-mono g-ink-1"
              />
            </div>
            <input
              type="text"
              value={hookMatcher}
              onChange={(e) => setHookMatcher(e.target.value)}
              placeholder="工具匹配正则 matcher (如 run_command|edit_file，留空匹配全部)"
              className="w-full h-8 px-2.5 rounded bg-[var(--g-glass-card)] border g-rule text-[12px] font-mono g-ink-1"
            />
            <input
              type="text"
              value={hookCommand}
              onChange={(e) => setHookCommand(e.target.value)}
              placeholder="Shell 执行命令 command..."
              required
              className="w-full h-8 px-2.5 rounded bg-[var(--g-glass-card)] border g-rule-2 text-[12px] font-mono g-ink-1"
            />
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setHookModalOpen(false)} className="g-ghost h-8 px-3 text-[12px]">
                取消
              </button>
              <button type="submit" className="g-cta h-8 px-4 text-[12px]">
                保存 Hook
              </button>
            </div>
          </form>
        </div>
      )}

      {/* 7. Skill Companion File Viewer / Editor Modal (ECO-CUST-02) */}
      {companionModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ background: 'var(--g-drawer-scrim)' }}
          onClick={() => setCompanionModal(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="g-sheet border g-rule-2 rounded-[14px] p-4 w-full max-w-lg space-y-3"
          >
            <div className="flex items-center justify-between">
              <span className="text-[13px] font-mono font-semibold g-ink-1 truncate">
                {companionModal.skill.name} / {companionModal.relFile}
              </span>
              <button
                type="button"
                onClick={() => setCompanionModal(null)}
                className="g-ghost w-7 h-7 flex items-center justify-center"
              >
                <IconClose />
              </button>
            </div>
            <textarea
              rows={12}
              value={companionModal.content}
              readOnly={companionModal.readOnly}
              onChange={(e) => setCompanionModal({ ...companionModal, content: e.target.value })}
              className="w-full p-2.5 rounded-lg bg-[var(--g-glass-card)] border g-rule-2 text-[11.5px] font-mono g-ink-1 resize-none"
            />
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setCompanionModal(null)} className="g-ghost h-8 px-3 text-[12px]">
                关闭
              </button>
              {!companionModal.readOnly && (
                <button
                  type="button"
                  onClick={() => void handleSaveCompanionFile()}
                  className="g-cta h-8 px-4 text-[12px]"
                >
                  保存文件
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 8. MCP Resource Content Reader Modal (ECO-MCP-02) */}
      {readingResourceContent && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ background: 'var(--g-drawer-scrim)' }}
          onClick={() => setReadingResourceContent(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="g-sheet border g-rule-2 rounded-[14px] p-4 w-full max-w-lg space-y-3 max-h-[80dvh] flex flex-col"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-[12.5px] font-mono font-semibold g-cyan truncate">
                {readingResourceContent.serverName} · {readingResourceContent.uri}
              </span>
              <button
                type="button"
                onClick={() => setReadingResourceContent(null)}
                className="g-ghost w-7 h-7 flex items-center justify-center shrink-0"
              >
                <IconClose />
              </button>
            </div>
            <pre className="flex-1 overflow-auto phone-scroll p-3 r-sm g-code border g-rule text-[11px] font-mono g-ink-2 whitespace-pre-wrap select-text">
              {readingResourceContent.text}
            </pre>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  addMcpContext({
                    serverName: readingResourceContent.serverName,
                    uri: readingResourceContent.uri,
                    text: readingResourceContent.text,
                  });
                  setReadingResourceContent(null);
                  showToast('已将该 MCP 资源附加至对话输入框');
                }}
                className="g-cta h-8 px-3.5 text-[12px]"
              >
                附加至对话 (@mcp)
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

interface MarketplaceCardRowProps {
  entry: MarketplaceEntry;
  busy: boolean;
  disabled: boolean;
  onInstall: () => void;
  onManage: () => void;
}

const MarketplaceCardRow: React.FC<MarketplaceCardRowProps> = ({
  entry,
  busy,
  disabled,
  onInstall,
  onManage,
}) => {
  const isPartner = Boolean(entry.isPartner || entry.marketplace.includes('partners'));
  return (
    <div className="px-3 py-2.5 flex items-start justify-between gap-2.5">
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex items-center gap-1.5 flex-wrap">
          <span className="text-[13px] font-semibold g-ink-1">{entry.displayName || entry.name}</span>
          <span className="prts-inv uppercase">{entry.kind}</span>
          {isPartner && (
            <span
              title="第三方合作伙伴开发与维护 (Partner Developer)"
              className="px-1.5 py-0.5 rounded text-[9.5px] font-mono border border-[var(--g-rule-2)] g-ink-2"
            >
              Partner · {entry.author || '第三方开发者'}
            </span>
          )}
          {entry.installed && (
            <span className="px-1.5 py-0.5 rounded bg-[var(--g-green-soft)] text-emerald-400 text-[9.5px] font-mono flex items-center gap-0.5">
              <IconCheck className="w-2.5 h-2.5" />
              <span>{entry.enabled === false ? '已安装 (已停用)' : '已安装'}</span>
            </span>
          )}
        </div>
        <div className="text-[11.5px] g-ink-2 line-clamp-2">{entry.description}</div>
        <div className="text-[10px] font-mono g-ink-4 truncate">{entry.id}</div>
      </div>

      <div className="shrink-0 pt-0.5">
        {entry.installed ? (
          <button
            type="button"
            onClick={onManage}
            className="g-card h-7 px-2.5 r-xs text-[11px] font-mono g-cyan"
          >
            管理
          </button>
        ) : (
          <button
            type="button"
            disabled={busy || disabled}
            onClick={onInstall}
            className="g-cta h-7 px-2.5 text-[11px] font-medium"
          >
            {busy ? '安装中...' : '安装'}
          </button>
        )}
      </div>
    </div>
  );
};
