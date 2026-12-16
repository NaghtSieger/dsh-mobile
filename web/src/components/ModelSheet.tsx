import React, { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { useAppStore } from '../store';
import type {
  AgentPresetEntry,
  CustomAgentItem,
  FileTreeEntry,
  ModelInfo,
  PermissionPresetOption,
  ProjectItem,
} from '../types';
import { deriveModelBaseFamily, formatThoughtLevelLabel, workspaceBaseName } from '../utils';
import { ResponsiveSheet } from './ui/ResponsiveSheet';
import {
  IconCheck,
  IconChevDown,
  IconClose,
  IconFolder,
  IconGit,
  IconPin,
  IconPlus,
  IconRestart,
  IconSearch,
  IconTrash,
} from './Icons';

export const DEFAULT_EXECUTION_MODES = [
  { id: 'default', name: 'Default', description: '按权限策略在修改/命令前确认' },
  { id: 'accept-edits', name: 'Accept edits', description: '自动批准工作区文件修改' },
  { id: 'auto', name: 'Auto', description: '自动放行安全命令与编辑' },
  { id: 'plan', name: 'Plan', description: '先制定计划经评审后再执行' },
];

// Fallback only when neither the selected model nor the session reports effort options
const FALLBACK_EFFORT_VALUES = ['low', 'medium', 'high', 'xhigh'];

const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];

function buildEffortChoices(values?: string[]): Array<{ value: string; name: string }> {
  if (!values || values.length === 0) return [];
  const unique = Array.from(new Set(values.map((v) => v.trim().toLowerCase()).filter(Boolean)));
  unique.sort((a, b) => {
    const ia = EFFORT_ORDER.indexOf(a);
    const ib = EFFORT_ORDER.indexOf(b);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });
  return unique.map((value) => ({ value, name: formatThoughtLevelLabel(value) }));
}

const HOST_KIND_SHORT: Record<string, string> = {
  local: '本机',
  ssh: 'SSH',
  'dsh-direct': 'DSH',
  'dsh-relay': 'Relay',
  'dsh-peer': 'Peer',
  'ssh-tunnel': '隧道',
};

interface ModelFamilyGroup {
  familyKey: string;
  provider?: string;
  providerName?: string;
  displayName: string;
  primaryModel: ModelInfo;
  variants: Array<{ effort: string; model: ModelInfo }>;
  remainingPercent?: number;
  remoteAvailable?: boolean;
  isDefault?: boolean;
}

function groupModelsByFamily(models: ModelInfo[], quotaByGroup: Map<string, number>): ModelFamilyGroup[] {
  const map = new Map<string, ModelFamilyGroup>();

  for (const m of models) {
    if (m.remoteAvailable === false) continue;
    const providerRaw = m.provider || (m.id.includes('/') ? m.id.split('/')[0] : '');
    const provider = providerRaw.toLowerCase();
    const rawModelId =
      m.baseId ||
      (providerRaw && m.id.startsWith(`${providerRaw}/`)
        ? m.id.slice(providerRaw.length + 1)
        : m.id);
    const derived = deriveModelBaseFamily(rawModelId);
    const baseKey = (derived.baseId || m.family || rawModelId).toLowerCase();
    // Preserve provider identity: never merge models from different providers
    const familyKey = `${provider}/${baseKey}`;
    const effort = (m.effort || derived.effort || '').toLowerCase();
    const cleanName = m.name
      .replace(/\s*\((?:low|medium|high|xhigh|extra[- ]?high|max)\)\s*$/i, '')
      .replace(/[-_](?:low|medium|high|xhigh|extra[-_]?high|max)$/i, '')
      .trim();

    let quotaPct = m.remainingPercent;
    if (quotaPct === undefined) {
      for (const [grpName, pct] of quotaByGroup.entries()) {
        if (
          provider === grpName ||
          (m.providerName || '').toLowerCase().includes(grpName) ||
          baseKey.includes(grpName) ||
          m.name.toLowerCase().includes(grpName)
        ) {
          quotaPct = pct;
          break;
        }
      }
    }

    let group = map.get(familyKey);
    if (!group) {
      group = {
        familyKey,
        provider: providerRaw || undefined,
        providerName: m.providerName || providerRaw || undefined,
        displayName: cleanName || m.name,
        primaryModel: m,
        variants: [],
        remainingPercent: quotaPct,
        remoteAvailable: m.remoteAvailable,
        isDefault: m.isDefault,
      };
      map.set(familyKey, group);
    } else {
      if (!group.providerName && (m.providerName || providerRaw)) {
        group.providerName = m.providerName || providerRaw;
      }
      if (!group.provider && providerRaw) group.provider = providerRaw;
    }
    if (effort) {
      if (!group.variants.some((v) => v.effort === effort)) {
        group.variants.push({ effort, model: m });
      }
      if (effort === 'high' && !group.primaryModel.isDefault) {
        group.primaryModel = m;
      }
    } else if (group.variants.length === 0) {
      group.primaryModel = m;
    }
    if (m.isDefault) {
      group.isDefault = true;
      group.primaryModel = m;
    }
    if (group.remainingPercent === undefined && quotaPct !== undefined) {
      group.remainingPercent = quotaPct;
    }
    if (m.remoteAvailable !== undefined) {
      group.remoteAvailable = m.remoteAvailable;
    }
  }

  for (const g of map.values()) {
    g.variants.sort((a, b) => EFFORT_ORDER.indexOf(a.effort) - EFFORT_ORDER.indexOf(b.effort));
  }
  return Array.from(map.values());
}

export const ModelSheet: React.FC = () => {
  const {
    hosts,
    activeSession,
    agentPresets,
    permissionPresets,
    models,
    modelsByHost,
    usage,
    usageByHost,
    settings,
    hostFilter,
    draftModel,
    setDraftModel,
    draftThoughtLevel,
    setDraftThoughtLevel,
    draftMode,
    setDraftMode,
    setOverlay,
    updateSession,
    updateSettings,
    refreshModels,
    refreshUsage,
    showToast,
  } = useAppStore();

  const [refreshing, setRefreshing] = useState(false);
  const [activeTab, setActiveTab] = useState<'models' | 'mode' | 'presets'>('models');
  const [searchQuery, setSearchQuery] = useState('');
  const [showRawIds, setShowRawIds] = useState(false);
  const [agents, setAgents] = useState<CustomAgentItem[]>([]);
  const [hostPresets, setHostPresets] = useState<{
    agent: AgentPresetEntry[];
    permission: PermissionPresetOption[];
  } | null>(null);

  const targetHostId =
    activeSession?.hostId ||
    (hostFilter !== 'all' ? hostFilter : '') ||
    settings.defaultHostId ||
    hosts[0]?.id ||
    '';

  const hostModels = useMemo(
    () => (targetHostId ? modelsByHost[targetHostId] || [] : models),
    [targetHostId, modelsByHost, models],
  );
  const hostUsage = targetHostId && targetHostId in usageByHost ? usageByHost[targetHostId] : usage;

  useEffect(() => {
    if (targetHostId && !modelsByHost[targetHostId]) {
      void refreshModels(targetHostId);
    }
  }, [targetHostId, modelsByHost, refreshModels]);

  useEffect(() => {
    if (!targetHostId) {
      setHostPresets(null);
      return undefined;
    }
    let cancelled = false;
    Promise.all([
      api.getAgentPresets(targetHostId).catch(() => null),
      api.getPermissionPresets(targetHostId).catch(() => null),
    ]).then(([agentList, permissionList]) => {
      if (cancelled) return;
      setHostPresets({
        agent: agentList ?? agentPresets,
        permission: permissionList ?? permissionPresets,
      });
    });
    return () => {
      cancelled = true;
    };
  }, [targetHostId, agentPresets, permissionPresets]);

  const effectiveAgentPresets = hostPresets?.agent ?? agentPresets;
  const effectivePermissionPresets = hostPresets?.permission ?? permissionPresets;

  useEffect(() => {
    if (!targetHostId) return;
    let cancelled = false;
    api
      .listAgents(targetHostId, activeSession?.workspace)
      .then((list) => {
        if (!cancelled) setAgents(list);
      })
      .catch(() => {
        if (!cancelled) setAgents([]);
      });
    return () => {
      cancelled = true;
    };
  }, [targetHostId, activeSession?.workspace]);

  const baseModes =
    activeSession?.availableModes && activeSession.availableModes.length > 0
      ? activeSession.availableModes
      : DEFAULT_EXECUTION_MODES;
  const modes = baseModes;
  const currentMode = activeSession?.mode || draftMode || settings.defaultMode || 'default';

  const thoughtConfig = activeSession?.configOptions?.find((o) => o.id === 'thought_level');
  const currentModel = activeSession?.model || draftModel;
  const currentModelEntry = useMemo(
    () =>
      hostModels.find((m) => m.id === currentModel || m.name === currentModel) ||
      hostModels.find((m) => m.id === draftModel || m.name === draftModel) ||
      null,
    [hostModels, currentModel, draftModel],
  );
  const effortChoices = useMemo(() => {
    const perModel = buildEffortChoices(currentModelEntry?.availableEfforts);
    if (perModel.length > 0) return perModel;
    if (thoughtConfig?.options && thoughtConfig.options.length > 0) {
      return thoughtConfig.options.map((o) => ({
        value: o.value,
        name: o.name || formatThoughtLevelLabel(o.value),
      }));
    }
    return buildEffortChoices(FALLBACK_EFFORT_VALUES);
  }, [currentModelEntry?.availableEfforts, thoughtConfig?.options]);

  const currentEffort =
    activeSession?.thoughtLevel ||
    thoughtConfig?.currentValue ||
    draftThoughtLevel ||
    currentModelEntry?.defaultEffort ||
    'high';

  const extraConfigs = (activeSession?.configOptions || []).filter(
    (opt) =>
      opt.id !== 'model' &&
      opt.id !== 'mode' &&
      opt.id !== 'thought_level' &&
      opt.options &&
      opt.options.length > 0,
  );
  const currentAgent = activeSession?.agent || settings.defaultAgent || '';

  const quotaByGroup = useMemo(() => {
    const map = new Map<string, number>();
    for (const entry of hostUsage?.entries || []) {
      map.set(entry.group.toLowerCase(), entry.remainingPercent);
    }
    return map;
  }, [hostUsage]);

  const routableModels = useMemo(
    () => hostModels.filter((m) => m.remoteAvailable !== false),
    [hostModels],
  );

  const filteredModels = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return routableModels;
    return routableModels.filter(
      (m) =>
        m.name.toLowerCase().includes(q) ||
        m.id.toLowerCase().includes(q) ||
        (m.family || '').toLowerCase().includes(q) ||
        (m.provider || '').toLowerCase().includes(q) ||
        (m.providerName || '').toLowerCase().includes(q),
    );
  }, [routableModels, searchQuery]);

  const familyGroups = useMemo(
    () => groupModelsByFamily(filteredModels, quotaByGroup),
    [filteredModels, quotaByGroup],
  );

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await Promise.all([refreshModels(targetHostId), refreshUsage(targetHostId)]);
    } finally {
      setRefreshing(false);
    }
  };

  const handleSelectMode = async (modeId: string) => {
    setDraftMode(modeId);
    if (modeId === 'auto' && !settings.enableTerminalSandbox) {
      showToast('Auto 模式已启用（当前未开启 --sandbox 终端沙箱）', 'warning');
    }
    if (activeSession) {
      await updateSession(activeSession.id, { mode: modeId });
    } else {
      await updateSettings({ defaultMode: modeId });
      showToast(`已设默认模式：${modeId}`);
    }
  };

  const handleSelectEffort = async (level: string) => {
    setDraftThoughtLevel(level);
    // Reconcile suffixed CLI model ID if matching family variant exists (CHAT-13)
    let reconciledModelId: string | undefined;
    if (currentModel) {
      const { baseId } = deriveModelBaseFamily(currentModel);
      const matchingVariant = hostModels.find((m) => {
        if (m.remoteAvailable === false) return false;
        const d = deriveModelBaseFamily(m.id);
        return d.baseId.toLowerCase() === baseId.toLowerCase() && (m.effort || d.effort) === level;
      });
      if (matchingVariant && matchingVariant.id !== currentModel) {
        reconciledModelId = matchingVariant.id;
        setDraftModel(reconciledModelId);
      }
    }

    // DSH session/selectModel requires the model to be sent alongside reasoningEffort;
    // sending thoughtLevel alone is ignored by the gateway.
    const modelForEffort =
      reconciledModelId ||
      currentModel ||
      activeSession?.model ||
      draftModel ||
      currentModelEntry?.id ||
      routableModels[0]?.id ||
      '';

    if (activeSession) {
      await updateSession(activeSession.id, {
        model: modelForEffort,
        thoughtLevel: level,
      });
    } else {
      await updateSettings({ defaultThoughtLevel: level });
      showToast(`已设思考强度：${formatThoughtLevelLabel(level)}`);
    }
  };

  const handleSelectModel = async (modelId: string, explicitEffort?: string) => {
    const targetModel = hostModels.find((m) => m.id === modelId);
    if (targetModel?.remoteAvailable === false) {
      showToast('该模型当前不可路由，请先配置对应 Provider 凭据', 'warning');
      return;
    }
    setDraftModel(modelId);
    const nextEffort = explicitEffort || targetModel?.defaultEffort;
    if (nextEffort) setDraftThoughtLevel(nextEffort);
    if (activeSession) {
      await updateSession(activeSession.id, {
        model: modelId,
        ...(nextEffort ? { thoughtLevel: nextEffort } : {}),
      });
    } else {
      await updateSettings({ defaultModel: modelId });
      showToast(`已选模型：${modelId}`);
    }
    setOverlay(null);
  };

  const handleSelectAgent = async (agentName: string) => {
    if (activeSession) {
      await updateSession(activeSession.id, { agent: agentName });
    } else {
      await updateSettings({ defaultAgent: agentName || undefined });
      showToast(agentName ? `已选默认 Agent: ${agentName}` : '已恢复标准默认 Agent');
    }
  };

  return (
    <ResponsiveSheet
      open
      onClose={() => setOverlay(null)}
      detent="tall"
      desktopVariant="modal"
      maxWidthClass="lg:max-w-[740px]"
      stripe="band"
      ariaLabel="模型与执行配置"
      panelClassName="h-[86dvh]"
    >
        <div className="prts-halftone px-4 py-2.5 border-b g-rule flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2 relative z-10 min-w-0">
            <span className="prts-inv shrink-0">MODEL</span>
            <span className="text-[14px] font-semibold g-ink-1 truncate">模型 · 强度 · 模式 · 编排</span>
          </div>
          <div className="flex items-center gap-1 relative z-10 shrink-0">
            <button
              type="button"
              onClick={() => void handleRefresh()}
              className="g-ghost px-2.5 h-8 flex items-center gap-1 text-[11px] font-mono g-cyan"
            >
              <IconRestart className={refreshing ? 'animate-spin' : ''} />
              <span>刷新</span>
            </button>
            <button
              type="button"
              onClick={() => setOverlay(null)}
              aria-label="关闭模型面板"
              className="g-ghost w-9 h-9 flex items-center justify-center"
            >
              <IconClose />
            </button>
          </div>
        </div>

        {/* 3 PRTS Tabs: 模型 | 模式与思考 | 编排 & Agent */}
        <div className="px-3 h-10 border-b g-rule flex items-center gap-1 shrink-0 overflow-x-auto no-scrollbar">
          {(
            [
              { id: 'models', label: `模型 (${hostModels.length})` },
              { id: 'mode', label: '模式与思考' },
              { id: 'presets', label: `DSH 预设 (${effectiveAgentPresets.length})` },
            ] as const
          ).map((t) => {
            const on = activeTab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => setActiveTab(t.id)}
                className={`relative h-full px-3 text-[12px] font-medium whitespace-nowrap transition shrink-0 ${
                  on ? 'g-cyan font-semibold' : 'g-ink-3 hover:g-ink-1'
                }`}
              >
                {t.label}
                {on && <span className="g-tab-glow" />}
              </button>
            );
          })}
        </div>

        {/* Pinned Search inside 模型 tab */}
        {activeTab === 'models' && (
          <div className="px-4 py-2.5 border-b g-rule space-y-2 shrink-0 bg-[var(--g-surface-2)]">
            <div className="flex items-center justify-between text-[11px] font-mono g-ink-3">
              <span>
                可用模型家族 ({familyGroups.length} 组 / {routableModels.length})
              </span>
              <button
                type="button"
                onClick={() => setShowRawIds((v) => !v)}
                className="g-ghost px-2 h-6 text-[10.5px] g-cyan"
              >
                {showRawIds ? '按家族分组' : '查看全部原始 ID'}
              </button>
            </div>
            <div className="relative">
              <IconSearch className="w-3.5 h-3.5 g-ink-4 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="搜索模型名称或家族 (如 Neon, Sonnet, Opus, Flash)..."
                className="w-full h-9 pl-8 pr-3 r-sm g-card text-[12.5px] g-ink-1 outline-none focus:border-[var(--g-cyan-ring)]"
              />
            </div>
            {hostModels.length > routableModels.length && (
              <div className="text-[10px] font-mono g-ink-4">
                已隐藏 {hostModels.length - routableModels.length} 个不可路由模型（请先配置对应 Provider 凭据）
              </div>
            )}
          </div>
        )}

        <div className="flex-1 min-h-0 overflow-y-auto phone-scroll p-4 space-y-4">
          {/* Mid-turn model switch notice (VER-06) */}
          {activeSession?.status === 'running' && (
            <div className="px-3 py-2 r-sm g-card border border-[var(--g-cyan-ring)] text-[11.5px] g-cyan flex items-center gap-2">
              <span className="g-live-dot" />
              <span>运行中切换已解锁：新模型将立即用于 `/btw` 旁白，并在当前轮次边界应用。</span>
            </div>
          )}

          {activeTab === 'mode' && (
            <div className="space-y-4">
          {/* Thinking Level / Reasoning Effort (includes 'max') */}
          <div className="space-y-1.5">
            <div className="text-[11px] font-mono g-ink-3">THINKING LEVEL · 思考强度</div>
            <div className="grid grid-cols-5 gap-1.5">
              {effortChoices.map((choice) => {
                const on = currentEffort === choice.value;
                return (
                  <button
                    key={choice.value}
                    type="button"
                    onClick={() => void handleSelectEffort(choice.value)}
                    className={`h-8 r-sm text-[11.5px] font-mono border transition ${
                      on
                        ? 'g-card-2 border-[var(--g-cyan-ring)] g-cyan font-semibold'
                        : 'g-card g-ink-2'
                    }`}
                  >
                    {choice.name || formatThoughtLevelLabel(choice.value)}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Agent Execution Modes + Sandbox Toggle & Auto Warning */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <div className="text-[11px] font-mono g-ink-3">EXECUTION MODE · 运行模式 (Shift+Tab)</div>
              <button
                type="button"
                onClick={() =>
                  void updateSettings({ enableTerminalSandbox: !settings.enableTerminalSandbox })
                }
                className={`text-[10px] font-mono px-2 py-0.5 rounded border transition ${
                  settings.enableTerminalSandbox
                    ? 'border-[var(--g-cyan-ring)] bg-[var(--g-cyan-soft)] g-cyan'
                    : 'g-rule g-ink-3'
                }`}
              >
                --sandbox: {settings.enableTerminalSandbox ? 'ON' : 'OFF'}
              </button>
            </div>
            <div className="grid grid-cols-2 gap-1.5">
              {modes.map((m) => {
                const isTurbo = m.id === 'turbo';
                const active = currentMode === m.id;
                return (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => void handleSelectMode(m.id)}
                    style={
                      isTurbo && active
                        ? { borderColor: 'var(--g-ochre)', color: 'var(--g-ochre)' }
                        : undefined
                    }
                    className={`g-card g-press px-2.5 py-2 r-sm text-left ${isTurbo ? 'col-span-2' : ''} ${
                      active ? (isTurbo ? 'g-card-2' : 'border-[var(--g-cyan-ring)] g-cyan') : 'g-ink-2'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="text-[12px] font-medium truncate">{m.name}</div>
                      {isTurbo && (
                        <span
                          className="text-[9.5px] font-mono uppercase px-1.5 py-0.5 r-xs shrink-0"
                          style={{
                            color: active ? 'var(--g-ochre)' : 'var(--g-ink-3)',
                            border: `1px solid ${active ? 'var(--g-ochre)' : 'var(--g-rule-2)'}`,
                          }}
                        >
                          AUTO-APPROVE
                        </span>
                      )}
                    </div>
                    {m.description && <div className="text-[10px] g-ink-3 truncate mt-0.5">{m.description}</div>}
                  </button>
                );
              })}
            </div>
            {currentMode === 'auto' && !settings.enableTerminalSandbox && (
              <div
                className="px-2.5 py-1.5 r-xs border text-[11px] font-mono flex items-center justify-between gap-2"
                style={{ borderColor: 'var(--g-ochre)', background: 'var(--g-ochre-soft)', color: 'var(--g-ochre)' }}
              >
                <span>⚠ Auto 模式未开启 OS 终端沙箱 (--sandbox)，命令直接在宿主环境执行。</span>
                <button
                  type="button"
                  onClick={() => void updateSettings({ enableTerminalSandbox: true })}
                  className="underline shrink-0"
                >
                  开启沙箱
                </button>
              </div>
            )}
          </div>
            </div>
          )}

          {activeTab === 'presets' && (
            <div className="space-y-4">
          {/* DSH Native Agent Presets */}
          <div className="space-y-1.5">
            <div className="text-[11px] font-mono g-ink-3">DSH AGENT PRESETS · 代理预设</div>
            {effectiveAgentPresets.length > 0 ? (
              <div className="space-y-1.5">
                {effectiveAgentPresets.map((preset) => {
                  const active = activeSession?.agentPresetId === preset.id;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() => {
                        if (activeSession) {
                          void updateSession(activeSession.id, { agentPresetId: preset.id });
                        } else {
                          showToast(`已选中预设: ${preset.name}`);
                        }
                      }}
                      className={`w-full text-left p-2.5 r-sm border transition ${
                        active ? 'g-card border-[var(--g-cyan-ring)]' : 'g-card g-rule hover:border-[var(--g-cyan-ring)]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[12.5px] font-semibold g-ink-1">{preset.name}</span>
                        <span className="text-[10px] font-mono g-cyan">
                          {active ? 'ACTIVE' : preset.trust || (preset.builtin ? 'BUILTIN' : 'CUSTOM')}
                        </span>
                      </div>
                      {preset.description && (
                        <div className="text-[11px] g-ink-3 mt-0.5 line-clamp-2">{preset.description}</div>
                      )}
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="text-[11.5px] g-ink-4 g-card r-sm p-3">当前 DSH 宿主未返回自定义 Agent Presets</div>
            )}
          </div>

          {/* DSH Permission Presets */}
          {effectivePermissionPresets.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-[11px] font-mono g-ink-3">PERMISSION PRESETS · 权限预设</div>
              <div className="flex flex-wrap gap-1.5">
                {effectivePermissionPresets.map((pp) => {
                  const active = activeSession?.permissionPresetId === pp.id;
                  return (
                    <button
                      key={pp.id}
                      type="button"
                      onClick={() => {
                        if (activeSession) {
                          void updateSession(activeSession.id, { permissionPresetId: pp.id });
                        }
                      }}
                      className={`px-2.5 h-8 r-sm text-[11.5px] font-mono border transition ${
                        active ? 'border-[var(--g-cyan-ring)] g-cyan font-semibold' : 'g-card g-rule g-ink-2'
                      }`}
                    >
                      {pp.name}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Custom Agents */}
          <div className="space-y-1.5">
            <div className="text-[11px] font-mono g-ink-3">CUSTOM AGENTS · 工作区角色</div>
            <select
              aria-label="选择自定义角色代理"
              value={currentAgent}
              onChange={(e) => void handleSelectAgent(e.target.value)}
              className="w-full h-9 px-2.5 r-sm g-card text-[12px] font-mono g-ink-1 outline-none focus:border-[var(--g-cyan-ring)]"
            >
              <option value="">默认通用 Agent (DSH Default)</option>
              {agents.map((ag) => (
                <option key={ag.id || ag.name} value={ag.name}>
                  {ag.name} ({ag.scope}){ag.description ? ` — ${ag.description.slice(0, 36)}` : ''}
                </option>
              ))}
            </select>
          </div>

          {/* Extra Config Options */}
          {activeSession && extraConfigs.length > 0 && (
            <div className="space-y-2.5">
              {extraConfigs.map((opt) => (
                <div key={opt.id} className="space-y-1.5">
                  <div className="text-[11px] font-mono g-ink-3 uppercase">{opt.name || opt.id}</div>
                  <div className="flex flex-wrap gap-1.5">
                    {opt.options!.map((choice) => {
                      const on = opt.currentValue === choice.value;
                      return (
                        <button
                          key={choice.value}
                          type="button"
                          onClick={() =>
                            void updateSession(activeSession.id, {
                              configOption: { configId: opt.id, value: choice.value },
                            })
                          }
                          className={`px-2.5 py-1.5 r-sm text-[11.5px] font-mono border transition ${
                            on
                              ? 'g-card-2 border-[var(--g-cyan-ring)] g-cyan font-medium'
                              : 'g-card g-ink-2'
                          }`}
                        >
                          {choice.name || choice.value}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          )}
            </div>
          )}

          {/* Grouped Models List with Search & Quota Badges */}
          {activeTab === 'models' && (
          <div className="space-y-2">
            <div className="g-card r-sm divide-y divide-[var(--g-rule)] overflow-hidden">
              {routableModels.length === 0 ? (
                <div className="p-4 text-center text-xs g-ink-3">暂无模型列表，点击右上角刷新</div>
              ) : showRawIds ? (
                filteredModels.map((m) => {
                  const selected = currentModel === m.id || currentModel === m.name;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => void handleSelectModel(m.id, m.effort)}
                      className={`w-full px-3 py-2.5 flex items-center justify-between gap-2 text-left transition ${
                        selected ? 'g-card-2' : 'hover:bg-[var(--g-hover)]'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className={`text-[12.5px] truncate ${selected ? 'font-semibold g-cyan' : 'g-ink-1'}`}>
                          {m.name}
                        </div>
                        <div className="text-[10.5px] font-mono g-ink-3 truncate">
                          {m.id}
                          {m.effort ? ` · ${m.effort}` : ''}
                        </div>
                        <div className="flex flex-wrap items-center gap-1 mt-0.5">
                          {(m.providerName || m.provider) && (
                            <span className="prts-native-tag uppercase">{m.providerName || m.provider}</span>
                          )}
                          {m.isDefault && <span className="prts-inv">默认</span>}
                        </div>
                      </div>
                      {selected && <IconCheck className="w-4 h-4 g-cyan shrink-0" />}
                    </button>
                  );
                })
              ) : (
                familyGroups.map((fam) => {
                  const isFamilySelected =
                    currentModel === fam.primaryModel.id ||
                    currentModel === fam.primaryModel.name ||
                    fam.variants.some((v) => v.model.id === currentModel || v.model.name === currentModel);

                  const preferredVariant =
                    fam.variants.find((v) => v.effort === currentEffort)?.model || fam.primaryModel;

                  return (
                    <div
                      key={fam.familyKey}
                      className={`px-3 py-2.5 space-y-1.5 transition ${
                        isFamilySelected ? 'g-card-2' : 'hover:bg-[var(--g-hover)]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <button
                          type="button"
                          onClick={() => void handleSelectModel(preferredVariant.id)}
                          className="min-w-0 flex-1 text-left"
                        >
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span
                              className={`text-[13px] truncate ${
                                isFamilySelected ? 'font-semibold g-cyan' : 'g-ink-1'
                              }`}
                            >
                              {fam.displayName}
                            </span>
                            {typeof fam.remainingPercent === 'number' && (
                              <span
                                className="text-[9.5px] font-mono px-1.5 py-0.5 rounded tabular-nums"
                                style={
                                  fam.remainingPercent <= 15
                                    ? { color: 'var(--g-red)', background: 'var(--g-red-soft)' }
                                    : fam.remainingPercent <= 40
                                      ? { color: 'var(--g-ochre)', background: 'var(--g-ochre-soft)' }
                                      : { color: 'var(--g-green)', background: 'var(--g-green-soft)' }
                                }
                              >
                                {Math.round(fam.remainingPercent)}% 配额
                              </span>
                            )}
                            {(fam.providerName || fam.provider) && (
                              <span className="prts-native-tag uppercase shrink-0">
                                {fam.providerName || fam.provider}
                              </span>
                            )}
                            {fam.isDefault && <span className="prts-inv shrink-0">默认</span>}
                            {fam.remoteAvailable === false && (
                              <span className="text-[9.5px] font-mono px-1.5 py-0.5 rounded bg-[var(--g-glass-card)] g-ink-4">
                                仅本地
                              </span>
                            )}
                          </div>
                          <div className="text-[10.5px] font-mono g-ink-4 truncate">{fam.familyKey}</div>
                        </button>
                        {isFamilySelected && <IconCheck className="w-4 h-4 g-cyan shrink-0" />}
                      </div>

                      {fam.variants.length > 0 && (
                        <div className="flex items-center flex-wrap gap-1">
                          {fam.variants.map((v) => {
                            const exactSelected = currentModel === v.model.id;
                            return (
                              <button
                                key={v.model.id}
                                type="button"
                                onClick={() => void handleSelectModel(v.model.id, v.effort)}
                                className={`h-6 px-2 r-xs text-[10.5px] font-mono border transition ${
                                  exactSelected
                                    ? 'border-[var(--g-cyan-ring)] bg-[var(--g-cyan-soft)] g-cyan font-semibold'
                                    : 'g-rule g-ink-3 hover:g-ink-1'
                                }`}
                              >
                                {formatThoughtLevelLabel(v.effort)}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>
          )}
        </div>
    </ResponsiveSheet>
  );
};

export const NewSessionSheet: React.FC = () => {
  const {
    hosts,
    hostStates,
    projects,
    models,
    modelsByHost,
    agentPresets,
    permissionPresets,
    settings,
    draftModel,
    draftThoughtLevel,
    draftMode,
    setOverlay,
    createSession,
    saveProject,
    deleteProject,
    refreshProjects,
    refreshModels,
    showToast,
  } = useAppStore();

  const initialHost = useMemo(
    () =>
      hosts.find((h) => h.id === settings.defaultHostId) ||
      hosts.find((h) => hostStates[h.id]?.reachability === 'online') ||
      hosts[0] ||
      null,
    [hosts, hostStates, settings.defaultHostId],
  );

  const [hostId, setHostId] = useState(initialHost?.id || '');
  const selectedHost = hosts.find((h) => h.id === hostId) || initialHost;

  const [sourceTab, setSourceTab] = useState<'folders' | 'projects' | 'clone'>('folders');
  const [workspace, setWorkspace] = useState(selectedHost?.defaultWorkspaces?.[0] || '');
  const [additionalDirs, setAdditionalDirs] = useState<string[]>([]);
  const [newExtraDir, setNewExtraDir] = useState('');
  const [selectedProjectId, setSelectedProjectId] = useState<string>('');
  const [projectNameDraft, setProjectNameDraft] = useState('');

  // Remote directory tree browser state
  const [browserOpenFor, setBrowserOpenFor] = useState<'primary' | 'extra' | null>(null);
  const [browserPath, setBrowserPath] = useState('');
  const [browserEntries, setBrowserEntries] = useState<FileTreeEntry[]>([]);
  const [browserLoading, setBrowserLoading] = useState(false);

  // Clone from Git URL state (server clone endpoint supports git_url only)
  const [cloneGitUrl, setCloneGitUrl] = useState('');
  const [cloneTargetPath, setCloneTargetPath] = useState('');
  const [cloneBranch, setCloneBranch] = useState('');
  const [cloning, setCloning] = useState(false);
  const [cloneLog, setCloneLog] = useState('');

  const hostModels = useMemo(
    () => (hostId ? modelsByHost[hostId] || [] : models).filter((m) => m.remoteAvailable !== false),
    [hostId, modelsByHost, models],
  );

  const [model, setModel] = useState(draftModel || settings.defaultModel || hostModels[0]?.id || '');
  const [thoughtLevel, setThoughtLevel] = useState(
    draftThoughtLevel || settings.defaultThoughtLevel || 'high',
  );
  const [mode, setMode] = useState(draftMode || settings.defaultMode || 'default');
  const [agent, setAgent] = useState(settings.defaultAgent || '');
  const [agentPresetId, setAgentPresetId] = useState('');
  const [permissionPresetId, setPermissionPresetId] = useState('');
  const [hostAgentPresets, setHostAgentPresets] = useState<AgentPresetEntry[] | null>(null);
  const [hostPermissionPresets, setHostPermissionPresets] = useState<PermissionPresetOption[] | null>(null);
  const [agents, setAgents] = useState<CustomAgentItem[]>([]);
  const [title, setTitle] = useState('');
  const [prompt, setPrompt] = useState('');
  const [creating, setCreating] = useState(false);
  const initializedHostRef = useRef<string>('');

  useEffect(() => {
    if (!hostId && initialHost) {
      setHostId(initialHost.id);
      if (!workspace && initialHost.defaultWorkspaces?.[0]) {
        setWorkspace(initialHost.defaultWorkspaces[0]);
      }
    }
  }, [hostId, initialHost, workspace]);

  useEffect(() => {
    if (!hostId) return;
    void refreshProjects(hostId);
    if (!modelsByHost[hostId]) void refreshModels(hostId);
    api
      .listAgents(hostId, workspace || undefined)
      .then((list) => setAgents(list))
      .catch(() => setAgents([]));
  }, [hostId, workspace, refreshProjects, refreshModels, modelsByHost]);

  useEffect(() => {
    if (!hostId) {
      setHostAgentPresets(null);
      setHostPermissionPresets(null);
      return undefined;
    }
    let cancelled = false;
    Promise.all([
      api.getAgentPresets(hostId).catch(() => null),
      api.getPermissionPresets(hostId).catch(() => null),
    ]).then(([agentList, permissionList]) => {
      if (cancelled) return;
      setHostAgentPresets(agentList);
      setHostPermissionPresets(permissionList);
    });
    return () => {
      cancelled = true;
    };
  }, [hostId]);

  const availableAgentPresets = hostAgentPresets ?? agentPresets;
  const availablePermissionPresets = hostPermissionPresets ?? permissionPresets;

  // Initialize/reset model + effort for the selected host using per-model defaults
  useEffect(() => {
    if (!hostId || initializedHostRef.current === hostId) return;
    if (hostModels.length === 0) return;
    initializedHostRef.current = hostId;
    const preferred =
      hostModels.find((m) => m.id === model) ||
      hostModels.find((m) => m.isDefault) ||
      hostModels.find((m) => m.id === (settings.defaultModel || '')) ||
      hostModels[0];
    if (!preferred) return;
    setModel(preferred.id);
    setThoughtLevel(preferred.defaultEffort || 'high');
  }, [hostId, hostModels, model, settings.defaultModel]);

  const selectedModelInfo = useMemo(
    () => hostModels.find((m) => m.id === model) || null,
    [hostModels, model],
  );
  const effortChoices = useMemo(() => {
    const perModel = buildEffortChoices(selectedModelInfo?.availableEfforts);
    if (perModel.length > 0) return perModel;
    return buildEffortChoices(FALLBACK_EFFORT_VALUES);
  }, [selectedModelInfo?.availableEfforts]);

  const hostProjects = useMemo(
    () =>
      projects
        .filter((p) => !p.hostId || p.hostId === hostId)
        .sort((a, b) => {
          if (a.pinned && !b.pinned) return -1;
          if (!a.pinned && b.pinned) return 1;
          return Date.parse(b.updatedAt || '0') - Date.parse(a.updatedAt || '0');
        }),
    [projects, hostId],
  );

  const handleHostChange = (nextId: string) => {
    setHostId(nextId);
    setSelectedProjectId('');
    const nextHost = hosts.find((h) => h.id === nextId);
    setWorkspace(nextHost?.defaultWorkspaces?.[0] || '');
    setAdditionalDirs([]);
    setAgentPresetId('');
    setPermissionPresetId('');
    // Reset model/effort from the new host's catalog
    initializedHostRef.current = '';
    const nextModels = (modelsByHost[nextId] || []).filter((m) => m.remoteAvailable !== false);
    const nextModel = nextModels.find((m) => m.isDefault) || nextModels[0];
    setModel(nextModel?.id || '');
    setThoughtLevel(nextModel?.defaultEffort || 'high');
  };

  const handleModelChange = (nextId: string) => {
    setModel(nextId);
    const info = hostModels.find((m) => m.id === nextId);
    if (info?.defaultEffort) {
      setThoughtLevel(info.defaultEffort);
      return;
    }
    if (info?.availableEfforts?.length && !info.availableEfforts.includes(thoughtLevel)) {
      setThoughtLevel(info.availableEfforts.includes('high') ? 'high' : info.availableEfforts[0]);
    }
  };

  const loadRemoteDir = async (dirPath: string) => {
    if (!hostId) return;
    setBrowserLoading(true);
    try {
      const targetRoot = dirPath.trim() || hostStates[hostId]?.remoteHome || selectedHost?.remoteHome || '~';
      const res = await api.getWorkspaceTree(hostId, targetRoot);
      setBrowserPath(res.path || targetRoot);
      setBrowserEntries((res.entries || []).filter((e) => e.kind === 'dir'));
    } catch (err) {
      showToast(err instanceof Error ? err.message : '读取远程目录失败', 'error');
    } finally {
      setBrowserLoading(false);
    }
  };

  const openDirBrowser = (target: 'primary' | 'extra') => {
    setBrowserOpenFor(target);
    const startDir = workspace.trim() || selectedHost?.defaultWorkspaces?.[0] || '~';
    void loadRemoteDir(startDir);
  };

  const handleApplyProject = (proj: ProjectItem) => {
    setSelectedProjectId(proj.id);
    if (proj.folders[0]) setWorkspace(proj.folders[0]);
    setAdditionalDirs(proj.folders.slice(1));
    if (proj.defaultModel) setModel(proj.defaultModel);
    if (proj.defaultMode) setMode(proj.defaultMode);
    if (proj.defaultAgent) setAgent(proj.defaultAgent);
    showToast(`已载入项目: ${proj.name} (${proj.folders.length} 个目录)`);
  };

  const handleSaveAsProject = async () => {
    const primary = workspace.trim();
    if (!primary) return;
    const name = projectNameDraft.trim() || workspaceBaseName(primary);
    const saved = await saveProject({
      name,
      hostId,
      folders: [primary, ...additionalDirs.filter(Boolean)],
      defaultModel: model || undefined,
      defaultMode: mode || undefined,
      defaultAgent: agent || undefined,
    });
    if (saved) {
      setSelectedProjectId(saved.id);
      setProjectNameDraft('');
    }
  };

  const handleExecuteClone = async (): Promise<string | null> => {
    if (!cloneTargetPath.trim()) {
      showToast('请输入目标克隆路径', 'warning');
      return null;
    }
    if (!cloneGitUrl.trim()) {
      showToast('请输入 Git 仓库 URL', 'warning');
      return null;
    }
    setCloning(true);
    setCloneLog('正在克隆/同步仓库到目标主机...');
    try {
      const res = await api.cloneWorkspace({
        hostId,
        sourceMode: 'git_url',
        gitUrl: cloneGitUrl.trim(),
        targetPath: cloneTargetPath.trim(),
        branch: cloneBranch.trim() || undefined,
      });
      const destWs = res.workspace || cloneTargetPath.trim();
      setWorkspace(destWs);
      setCloneLog(res.output || `✓ 仓库已就绪: ${destWs}`);
      showToast(`已克隆到 ${destWs}`);
      return destWs;
    } catch (err) {
      const msg = err instanceof Error ? err.message : '克隆失败';
      setCloneLog(`✕ ${msg}`);
      showToast(msg, 'error');
      return null;
    } finally {
      setCloning(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!hostId || creating || cloning) return;

    let finalWorkspace = workspace.trim();
    if (sourceTab === 'clone') {
      const clonedWs = await handleExecuteClone();
      if (!clonedWs) return;
      finalWorkspace = clonedWs;
    }

    setCreating(true);
    try {
      const cleanExtras = additionalDirs.map((d) => d.trim()).filter(Boolean);
      await createSession({
        hostId,
        workspace: finalWorkspace || selectedHost?.defaultWorkspaces?.[0] || '~',
        additionalDirs: cleanExtras.length > 0 ? cleanExtras : undefined,
        projectId: selectedProjectId || undefined,
        model: model || undefined,
        thoughtLevel: thoughtLevel || undefined,
        mode: mode || undefined,
        agent: agent || undefined,
        agentPresetId: agentPresetId || undefined,
        permissionPresetId: permissionPresetId || undefined,
        title: title.trim() || undefined,
        prompt: prompt.trim() || undefined,
      });
    } finally {
      setCreating(false);
    }
  };

  return (
    <>
      <ResponsiveSheet
        open
        onClose={() => setOverlay(null)}
        detent="tall"
        desktopVariant="modal"
        maxWidthClass="lg:max-w-[720px]"
        stripe="cyan"
        ariaLabel="新建会话"
      >
        <div className="prts-halftone px-4 py-2.5 border-b g-rule flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2 relative z-10 min-w-0">
            <span className="prts-inv shrink-0">NEW</span>
            <span className="text-[14px] font-semibold g-ink-1 truncate">新建会话 · 多目录项目 · 远程克隆</span>
          </div>
          <button
            type="button"
            onClick={() => setOverlay(null)}
            aria-label="关闭新建会话面板"
            className="g-ghost w-9 h-9 flex items-center justify-center relative z-10 shrink-0"
          >
            <IconClose />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="p-4 space-y-3 overflow-y-auto phone-scroll">
          {/* Target Environment / Host Picker */}
          <div>
            <label className="block text-[11px] font-mono g-ink-3 mb-1">目标环境 (This Computer / Remote SSH)</label>
            <div className="flex flex-wrap gap-1.5">
              {hosts.map((h) => {
                const on = h.id === hostId;
                const online = hostStates[h.id]?.reachability === 'online';
                return (
                  <button
                    key={h.id}
                    type="button"
                    onClick={() => handleHostChange(h.id)}
                    className={`px-2.5 py-1.5 r-sm text-[12px] flex items-center gap-1.5 border transition ${
                      on ? 'g-card-2 border-[var(--g-cyan-ring)] g-ink-1 font-medium' : 'g-card g-ink-2'
                    }`}
                  >
                    <span
                      className="w-1.5 h-1.5 rotate-45"
                      style={{ background: online ? 'var(--g-online)' : 'var(--g-ink-4)' }}
                    />
                    <span>{h.name}</span>
                    <span className="text-[10px] font-mono g-ink-4">
                      {HOST_KIND_SHORT[h.kind] || h.kind}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 3-Way Source Switcher: Folders | Projects | Clone Repo */}
          <div className="grid grid-cols-3 gap-1 p-1 rounded-lg g-card border g-rule text-[11.5px] font-medium">
            <button
              type="button"
              onClick={() => setSourceTab('folders')}
              className={`h-7 rounded flex items-center justify-center gap-1 transition ${
                sourceTab === 'folders' ? 'g-card-2 g-cyan font-semibold' : 'g-ink-3'
              }`}
            >
              <IconFolder className="w-3.5 h-3.5" />
              <span>工作区/多目录</span>
            </button>
            <button
              type="button"
              onClick={() => setSourceTab('projects')}
              className={`h-7 rounded flex items-center justify-center gap-1 transition ${
                sourceTab === 'projects' ? 'g-card-2 g-cyan font-semibold' : 'g-ink-3'
              }`}
            >
              <IconPin className="w-3 h-3" />
              <span>项目 ({hostProjects.length})</span>
            </button>
            <button
              type="button"
              onClick={() => setSourceTab('clone')}
              className={`h-7 rounded flex items-center justify-center gap-1 transition ${
                sourceTab === 'clone' ? 'g-card-2 g-cyan font-semibold' : 'g-ink-3'
              }`}
            >
              <IconGit className="w-3.5 h-3.5" />
              <span>克隆仓库</span>
            </button>
          </div>

          {sourceTab === 'folders' && (
            <div className="space-y-2.5">
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-[11px] font-mono g-ink-3">主工作区路径</label>
                  <button
                    type="button"
                    onClick={() => openDirBrowser('primary')}
                    className="text-[10.5px] font-mono g-cyan hover:underline"
                  >
                    浏览远程目录...
                  </button>
                </div>
                <input
                  value={workspace}
                  onChange={(e) => setWorkspace(e.target.value)}
                  placeholder="~/Projects/my-app"
                  required
                  className="w-full px-2.5 py-2 r-sm g-card text-[12px] font-mono g-ink-1 outline-none focus:border-[var(--g-cyan-ring)]"
                />
                {selectedHost && selectedHost.defaultWorkspaces.length > 0 && (
                  <div className="flex flex-wrap gap-1 mt-1.5">
                    {selectedHost.defaultWorkspaces.map((ws) => (
                      <button
                        key={ws}
                        type="button"
                        onClick={() => setWorkspace(ws)}
                        className={`px-2 py-0.5 r-xs g-card text-[10.5px] font-mono ${
                          workspace === ws ? 'g-cyan border-[var(--g-cyan-ring)]' : 'g-ink-3'
                        }`}
                      >
                        {ws}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* Multi-Directory Workspaces (--add-dir, CHAT-01) */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[11px] font-mono g-ink-3">
                  <span>附加目录 (--add-dir · {additionalDirs.length})</span>
                  <button
                    type="button"
                    onClick={() => openDirBrowser('extra')}
                    className="text-[10.5px] g-cyan hover:underline"
                  >
                    + 从目录树添加
                  </button>
                </div>
                {additionalDirs.map((dir, i) => (
                  <div key={`${dir}-${i}`} className="flex items-center gap-1.5">
                    <span className="flex-1 px-2.5 py-1.5 r-xs g-card-2 border g-rule text-[11.5px] font-mono g-ink-1 truncate">
                      {dir}
                    </span>
                    <button
                      type="button"
                      onClick={() => setAdditionalDirs((prev) => prev.filter((_, idx) => idx !== i))}
                      aria-label={`移除附加目录 ${dir}`}
                      className="g-ghost w-7 h-7 flex items-center justify-center text-rose-400"
                    >
                      <IconTrash className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    value={newExtraDir}
                    onChange={(e) => setNewExtraDir(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && newExtraDir.trim()) {
                        e.preventDefault();
                        setAdditionalDirs((prev) => [...prev, newExtraDir.trim()]);
                        setNewExtraDir('');
                      }
                    }}
                    placeholder="输入额外工作区目录并点击 + 添加..."
                    className="flex-1 h-8 px-2.5 r-sm g-card text-[11.5px] font-mono g-ink-1 outline-none"
                  />
                  <button
                    type="button"
                    disabled={!newExtraDir.trim()}
                    onClick={() => {
                      if (!newExtraDir.trim()) return;
                      setAdditionalDirs((prev) => [...prev, newExtraDir.trim()]);
                      setNewExtraDir('');
                    }}
                    className="g-card h-8 px-2.5 text-[11px] font-mono g-cyan disabled:opacity-40"
                  >
                    + 添加
                  </button>
                </div>
              </div>

              {/* Save current folder tuple as named Project */}
              <div className="flex items-center gap-1.5 pt-0.5">
                <input
                  type="text"
                  value={projectNameDraft}
                  onChange={(e) => setProjectNameDraft(e.target.value)}
                  placeholder={`保存为项目 (默认名: ${workspaceBaseName(workspace || 'project')})`}
                  className="flex-1 h-7 px-2 r-xs g-card text-[11px] g-ink-1 outline-none"
                />
                <button
                  type="button"
                  disabled={!workspace.trim()}
                  onClick={() => void handleSaveAsProject()}
                  className="g-card h-7 px-2.5 text-[10.5px] font-mono g-cyan shrink-0 disabled:opacity-40"
                >
                  保存项目
                </button>
              </div>
            </div>
          )}

          {sourceTab === 'projects' && (
            <div className="space-y-2">
              {hostProjects.length === 0 ? (
                <div className="p-4 r-sm g-card text-center text-[12px] g-ink-3">
                  尚无保存的多目录项目。可在「工作区/多目录」页配置后点击「保存项目」。
                </div>
              ) : (
                <div className="g-card r-sm divide-y divide-[var(--g-rule)] max-h-44 overflow-y-auto phone-scroll">
                  {hostProjects.map((proj) => {
                    const active = selectedProjectId === proj.id;
                    return (
                      <div
                        key={proj.id}
                        className={`px-3 py-2 flex items-center justify-between gap-2 ${
                          active ? 'g-card-2' : 'hover:bg-[var(--g-hover)]'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => handleApplyProject(proj)}
                          className="min-w-0 flex-1 text-left"
                        >
                          <div className="flex items-center gap-1.5">
                            <span className={`text-[12.5px] font-semibold truncate ${active ? 'g-cyan' : 'g-ink-1'}`}>
                              {proj.name}
                            </span>
                            {proj.folders.length > 1 && (
                              <span className="text-[9.5px] font-mono px-1.5 py-0.5 rounded bg-[var(--g-cyan-soft)] g-cyan">
                                {proj.folders.length} dirs
                              </span>
                            )}
                          </div>
                          <div className="text-[10.5px] font-mono g-ink-3 truncate">
                            {proj.folders.join(' + ')}
                          </div>
                        </button>
                        <button
                          type="button"
                          onClick={() => void deleteProject(proj.id)}
                          aria-label={`删除项目 ${proj.name}`}
                          className="g-ghost w-7 h-7 flex items-center justify-center text-rose-400 shrink-0"
                        >
                          <IconTrash className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {sourceTab === 'clone' && (
            /* Clone Git URL (VER-04) — server clone endpoint only supports git_url */
            <div className="g-card r-sm p-3 space-y-2.5">
              <div className="text-[11px] font-mono g-cyan">Clone Git URL</div>
              <div>
                <label className="block text-[10.5px] font-mono g-ink-3 mb-1">远程 Git 仓库 URL</label>
                <input
                  type="text"
                  value={cloneGitUrl}
                  onChange={(e) => setCloneGitUrl(e.target.value)}
                  placeholder="git@github.com:org/repo.git 或 https://..."
                  className="w-full h-8 px-2.5 r-xs g-card-2 border g-rule text-[11.5px] font-mono g-ink-1 outline-none"
                />
              </div>

              <div className="grid grid-cols-3 gap-1.5">
                <div className="col-span-2">
                  <label className="block text-[10.5px] font-mono g-ink-3 mb-1">
                    目标主机路径 ({selectedHost?.name})
                  </label>
                  <input
                    type="text"
                    value={cloneTargetPath}
                    onChange={(e) => setCloneTargetPath(e.target.value)}
                    placeholder="~/Projects/cloned-repo"
                    className="w-full h-8 px-2.5 r-xs g-card-2 border g-rule text-[11.5px] font-mono g-ink-1 outline-none"
                  />
                </div>
                <div>
                  <label className="block text-[10.5px] font-mono g-ink-3 mb-1">分支 (可选)</label>
                  <input
                    type="text"
                    value={cloneBranch}
                    onChange={(e) => setCloneBranch(e.target.value)}
                    placeholder="main"
                    className="w-full h-8 px-2 r-xs g-card-2 border g-rule text-[11.5px] font-mono g-ink-1 outline-none"
                  />
                </div>
              </div>

              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  disabled={cloning}
                  onClick={() => void handleExecuteClone()}
                  className="g-card h-8 px-3 text-[11px] font-mono g-cyan"
                >
                  {cloning ? '正在克隆传输...' : '仅预克隆仓库'}
                </button>
                {cloneLog && <span className="text-[10.5px] font-mono g-ink-3 truncate flex-1">{cloneLog}</span>}
              </div>
            </div>
          )}

          {/* Model + Thinking Effort + Mode + Agent (VER-01, CHAT-14) */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <div>
              <label className="block text-[11px] font-mono g-ink-3 mb-1">模型</label>
              <select
                value={model}
                onChange={(e) => handleModelChange(e.target.value)}
                className="w-full h-9 px-2.5 r-sm g-card text-[12px] font-mono g-ink-1 outline-none focus:border-[var(--g-cyan-ring)]"
              >
                <option value="">默认模型</option>
                {hostModels.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name} ({m.id}){m.isDefault ? ' · 默认' : ''}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-[11px] font-mono g-ink-3 mb-1">角色 Agent (--agent)</label>
              <select
                value={agent}
                onChange={(e) => setAgent(e.target.value)}
                className="w-full h-9 px-2.5 r-sm g-card text-[12px] font-mono g-ink-1 outline-none focus:border-[var(--g-cyan-ring)]"
              >
                <option value="">默认通用 Agent</option>
                {agents.map((ag) => (
                  <option key={ag.id || ag.name} value={ag.name}>
                    {ag.name} ({ag.scope})
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <div>
              <label className="block text-[11px] font-mono g-ink-3 mb-1">DSH Agent 预设 (agentPresetId)</label>
              <select
                value={agentPresetId}
                onChange={(e) => setAgentPresetId(e.target.value)}
                className="w-full h-9 px-2.5 r-sm g-card text-[12px] font-mono g-ink-1 outline-none focus:border-[var(--g-cyan-ring)]"
              >
                <option value="">默认预设</option>
                {availableAgentPresets.map((preset) => (
                  <option key={preset.id} value={preset.id}>
                    {preset.name}
                    {preset.isDefault ? ' (默认)' : ''}
                    {preset.builtin ? ' · 内置' : ''}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-[11px] font-mono g-ink-3 mb-1">DSH 权限预设 (permissionPresetId)</label>
              <select
                value={permissionPresetId}
                onChange={(e) => setPermissionPresetId(e.target.value)}
                className="w-full h-9 px-2.5 r-sm g-card text-[12px] font-mono g-ink-1 outline-none focus:border-[var(--g-cyan-ring)]"
              >
                <option value="">继承默认权限</option>
                {availablePermissionPresets.map((preset) => (
                  <option key={preset.id} value={preset.id}>
                    {preset.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="space-y-1">
            <label className="block text-[11px] font-mono g-ink-3">思考强度 (Thinking Effort)</label>
            <div className="grid grid-cols-5 gap-1">
              {effortChoices.map((ef) => (
                <button
                  key={ef.value}
                  type="button"
                  onClick={() => setThoughtLevel(ef.value)}
                  className={`h-7 r-xs text-[11px] font-mono border transition ${
                    thoughtLevel === ef.value
                      ? 'g-card-2 border-[var(--g-cyan-ring)] g-cyan font-semibold'
                      : 'g-card g-ink-3'
                  }`}
                >
                  {ef.name}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-1">
            <label className="block text-[11px] font-mono g-ink-3">执行模式 (Execution Mode)</label>
            <div className="flex flex-wrap gap-1">
              {DEFAULT_EXECUTION_MODES.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => setMode(m.id)}
                  className={`h-7 px-2.5 r-xs text-[11px] font-mono border transition ${
                    mode === m.id
                      ? 'g-card-2 border-[var(--g-cyan-ring)] g-cyan font-semibold'
                      : 'g-card g-ink-3'
                  }`}
                >
                  {m.name}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="block text-[11px] font-mono g-ink-3 mb-1">会话标题 (可选)</label>
            <input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="留空则按首条指令自动命名"
              className="w-full px-2.5 py-2 r-sm g-card text-[12.5px] g-ink-1 outline-none focus:border-[var(--g-cyan-ring)]"
            />
          </div>

          <div>
            <label className="block text-[11px] font-mono g-ink-3 mb-1">初始指令 (可选)</label>
            <textarea
              rows={2}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="留空则创建空白会话，立即进入对话"
              className="w-full px-2.5 py-2 r-sm g-card text-[12.5px] g-ink-1 outline-none focus:border-[var(--g-cyan-ring)] resize-none"
            />
          </div>

          <button
            type="submit"
            disabled={creating || cloning || !hostId}
            className="g-cta w-full h-9 text-[12.5px] font-medium flex items-center justify-center gap-1.5"
          >
            <IconPlus />
            <span>
              {cloning
                ? '正在克隆仓库...'
                : creating
                  ? '正在创建会话...'
                  : sourceTab === 'clone'
                    ? '克隆并启动会话'
                    : '启动会话'}
            </span>
          </button>
        </form>
      </ResponsiveSheet>

      {/* Remote Directory Tree Picker Sub-Modal (CHAT-01) */}
      {browserOpenFor && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ background: 'var(--g-drawer-scrim)' }}
          onClick={() => setBrowserOpenFor(null)}
        >
          <div
            className="g-sheet border g-rule-2 rounded-[14px] p-3.5 w-full max-w-md max-h-[75dvh] flex flex-col space-y-2.5"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-[13px] font-semibold g-ink-1">选择远程目录 ({selectedHost?.name})</span>
              <button
                type="button"
                onClick={() => setBrowserOpenFor(null)}
                className="g-ghost w-7 h-7 flex items-center justify-center"
              >
                <IconClose />
              </button>
            </div>

            <div className="flex items-center gap-1.5">
              <input
                type="text"
                value={browserPath}
                onChange={(e) => setBrowserPath(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void loadRemoteDir(browserPath);
                  }
                }}
                className="flex-1 h-8 px-2.5 r-xs g-card border g-rule text-[11.5px] font-mono g-ink-1 outline-none"
              />
              <button
                type="button"
                onClick={() => {
                  const parent = browserPath.replace(/\/+$/, '').replace(/\/[^/]+$/, '') || '/';
                  void loadRemoteDir(parent);
                }}
                className="g-card h-8 px-2 text-[11px] font-mono g-ink-2"
              >
                上级 ↑
              </button>
              <button
                type="button"
                onClick={() => void loadRemoteDir(browserPath)}
                className="g-card h-8 px-2 text-[11px] font-mono g-cyan"
              >
                跳转
              </button>
            </div>

            <div className="flex-1 overflow-y-auto phone-scroll g-card r-sm divide-y divide-[var(--g-rule)] min-h-[160px]">
              {browserLoading ? (
                <div className="p-6 text-center text-xs font-mono g-ink-3">正在读取目录树...</div>
              ) : browserEntries.length === 0 ? (
                <div className="p-6 text-center text-xs font-mono g-ink-3">当前目录下没有子文件夹</div>
              ) : (
                browserEntries.map((entry) => (
                  <button
                    key={entry.path}
                    type="button"
                    onClick={() => void loadRemoteDir(entry.path)}
                    className="w-full px-3 py-2 flex items-center gap-2 text-left hover:bg-[var(--g-hover)] text-[12px] font-mono g-ink-1"
                  >
                    <IconFolder className="w-3.5 h-3.5 g-cyan shrink-0" />
                    <span className="truncate flex-1">{entry.name}</span>
                    <IconChevDown className="-rotate-90 w-3 h-3 g-ink-4" />
                  </button>
                ))
              )}
            </div>

            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setBrowserOpenFor(null)}
                className="g-ghost h-8 px-3 text-[12px]"
              >
                取消
              </button>
              <button
                type="button"
                disabled={!browserPath.trim()}
                onClick={() => {
                  const chosen = browserPath.trim();
                  if (browserOpenFor === 'primary') {
                    setWorkspace(chosen);
                  } else if (chosen && !additionalDirs.includes(chosen)) {
                    setAdditionalDirs((prev) => [...prev, chosen]);
                  }
                  setBrowserOpenFor(null);
                }}
                className="g-cta h-8 px-4 text-[12px] font-medium"
              >
                选择当前目录
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
};
