import React, { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import { useAppStore } from '../store';
import type { ThemeSettingMode } from '../types';
import { fuzzyFilterCommandPalette, type CommandPaletteItem, workspaceBaseName } from '../utils';
import { IconAt, IconClose, IconCommand, IconSearch } from './Icons';

interface PaletteEntry extends CommandPaletteItem {
  onSelect: () => void;
  onSecondary?: () => void;
  secondaryLabel?: string;
}

const THEME_LABELS: Record<string, string> = {
  'dsh-dark': 'DSH 官方暗',
  'dsh-light': 'DSH 官方亮',
  system: '自适应 (Adaptive)',
  terminal: 'ENDLINK 终端暗',
  archive: 'ENDLINK 档案亮',
};

const SETTING_SEARCH_ROWS: Array<{
  id: string;
  title: string;
  keywords: string;
  category: 'general' | 'appearance' | 'models' | 'permissions' | 'desktop' | 'notifications' | 'account';
  query: string;
}> = [
  { id: 'set-exec', title: '设置: 命令自动放行与沙箱策略 (Execution Policy & Sandbox)', keywords: 'sandbox always-proceed request-review strict', category: 'permissions', query: 'sandbox' },
  { id: 'set-grants', title: '设置: 权限授权规则构建器 (/permissions Grants)', keywords: 'permissions allow ask deny command read_file write_file mcp', category: 'permissions', query: 'permissions' },
  { id: 'set-internet', title: '设置: 互联网访问与域名白名单 (Internet Policy)', keywords: 'internet browser domain allowlist allow ask deny', category: 'permissions', query: 'internet' },
  { id: 'set-artifact', title: '设置: 制品评审策略 (Artifact Review Policy)', keywords: 'artifact review manual auto proceed', category: 'permissions', query: 'artifact' },
  { id: 'set-presets', title: '设置: DSH Agent 预设与权限预设 (Agent & Permission Presets)', keywords: 'preset agent permission models', category: 'models', query: 'preset' },
  { id: 'set-verb', title: '设置: 步骤详尽度与思考展示 (Verbosity & Show Thinking)', keywords: 'verbosity low medium high thinking trace', category: 'appearance', query: 'verbosity' },
  { id: 'set-vim', title: '设置: 编辑器键盘模式 (Default / Vim)', keywords: 'vim editor keybindings mode', category: 'general', query: 'vim' },
  { id: 'set-compact', title: '设置: 自动上下文压缩阈值 (Auto-Compaction Threshold)', keywords: 'compact threshold context tokens', category: 'general', query: 'compact' },
  { id: 'set-host', title: '设置: DSH 宿主配置、Provider 与凭据库 (Settings & Credentials)', keywords: 'settings namespace provider credentials api key', category: 'desktop', query: 'dsh' },
  { id: 'set-quota', title: '设置: 账号余额、配额窗口、版本日志与存储清理 (Account & Quota)', keywords: 'quota account usage balance reset burn changelog update clean compact dry-run', category: 'account', query: '账号' },
];

export const CommandPalette: React.FC = () => {
  const {
    sessions,
    activeSession,
    slashCommands,
    hosts,
    hostStates,
    prefs,
    setOverlay,
    setScreen,
    setPluginsTab,
    setHostFilter,
    selectSession,
    openAuxPane,
    insertIntoComposer,
    setTheme,
    updateSettings,
    updateSession,
    forkSession,
    exportSession,
    probeHosts,
    markAllRead,
    requestSettingsFocus,
    showToast,
  } = useAppStore();

  const [query, setQuery] = useState('');
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [workspaceFiles, setWorkspaceFiles] = useState<string[]>([]);
  const [searchingFiles, setSearchingFiles] = useState(false);

  // Live debounced server workspace file search (ECO-PAL-01)
  useEffect(() => {
    const hostId = activeSession?.hostId || hosts[0]?.id;
    const ws = activeSession?.workspace || hosts[0]?.defaultWorkspaces?.[0];
    if (!hostId || !ws) return;
    let cancelled = false;
    const delay = query.trim() ? 140 : 0;
    const timer = window.setTimeout(() => {
      setSearchingFiles(true);
      api
        .listWorkspaceFiles(hostId, ws, query.trim())
        .then((items) => {
          if (cancelled) return;
          setWorkspaceFiles(
            items
              .filter((i) => i.kind === 'file')
              .slice(0, 80)
              .map((i) => i.value),
          );
        })
        .catch(() => undefined)
        .finally(() => {
          if (!cancelled) setSearchingFiles(false);
        });
    }, delay);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [activeSession?.hostId, activeSession?.workspace, hosts, query]);

  const entries = useMemo<PaletteEntry[]>(() => {
    const list: PaletteEntry[] = [
      {
        id: 'act-new',
        kind: 'action',
        title: '新建会话 (New Session)',
        subtitle: '⌘N · 创建新的工作区对话或远程克隆',
        onSelect: () => setOverlay('new-session'),
      },
      {
        id: 'act-overview',
        kind: 'action',
        title: '打开当前会话全局概览 (Session Overview)',
        subtitle: '⌘⌥O · 制品、变更文件、子代理与后台任务',
        onSelect: () => setOverlay('overview'),
      },
      {
        id: 'act-swarm',
        kind: 'action',
        title: '打开 Swarm 协作面板 (Swarm Board)',
        subtitle: '查看多智能体 Roster、频道与消息板',
        onSelect: () => setOverlay('swarm'),
      },
      {
        id: 'act-home',
        kind: 'action',
        title: '返回所有会话首页',
        subtitle: 'Home Overview',
        onSelect: () => {
          setOverlay(null);
          setScreen('home');
        },
      },
      {
        id: 'act-feeds',
        kind: 'action',
        title: '打开收件箱 / 动态 (Inbox)',
        subtitle: '待审批、结构化提问、异常与近期动态',
        onSelect: () => setOverlay('feeds'),
      },
      {
        id: 'act-running',
        kind: 'action',
        title: '查看运行中任务、定时器与后台终端',
        subtitle: 'Running Tasks & Schedules',
        onSelect: () => setOverlay('running'),
      },
      {
        id: 'act-aux-files',
        kind: 'action',
        title: '打开工作区文件树与代码搜索',
        subtitle: 'Aux Pane · Files',
        onSelect: () => openAuxPane('files'),
      },
      {
        id: 'act-aux-term',
        kind: 'action',
        title: '打开交互式终端 (xterm.js)',
        subtitle: '⌘J · Aux Pane · Terminal',
        onSelect: () => openAuxPane('terminal'),
      },
      {
        id: 'act-aux-git',
        kind: 'action',
        title: '打开 Git 变更、提交历史与分支管理',
        subtitle: 'Aux Pane · Git',
        onSelect: () => openAuxPane('git'),
      },
      {
        id: 'act-plugins',
        kind: 'action',
        title: '打开插件、Agent 市集与 MCP 中心',
        subtitle: 'Plugins · Marketplace · MCP',
        onSelect: () => {
          setOverlay(null);
          setPluginsTab('plugins');
          setScreen('plugins');
        },
      },
      {
        id: 'act-customizations',
        kind: 'action',
        title: '打开 Skills / Rules / Subagents / Hooks 配置',
        subtitle: 'Customizations',
        onSelect: () => {
          setOverlay(null);
          setPluginsTab('customizations');
          setScreen('plugins');
        },
      },
      {
        id: 'act-automations',
        kind: 'action',
        title: '打开定时自动化任务 (/automation)',
        subtitle: 'Scheduled Automations · DSH 定时任务',
        onSelect: () => {
          setOverlay(null);
          setPluginsTab('automations');
          setScreen('plugins');
        },
      },
      {
        id: 'act-hosts',
        kind: 'action',
        title: '管理 DSH 主机与远程节点接入',
        subtitle: 'Hosts · ~/.ssh/config · DSH 远程配对',
        onSelect: () => setOverlay('hosts'),
      },
      {
        id: 'act-mark-read',
        kind: 'action',
        title: '全部会话标为已读',
        subtitle: 'Mark All Read',
        onSelect: () => {
          setOverlay(null);
          void markAllRead();
        },
      },
    ];

    // Active session quick actions (ECO-PAL-01)
    if (activeSession) {
      list.push(
        {
          id: 'sess-act-model',
          kind: 'action',
          title: `切换当前会话模型 / 思考强度 (${activeSession.model})`,
          subtitle: 'Model & Reasoning Effort Picker',
          onSelect: () => setOverlay('model'),
        },
        {
          id: 'sess-act-fork',
          kind: 'action',
          title: `分支当前会话 (Fork: ${activeSession.title})`,
          subtitle: 'Fork Conversation Context',
          onSelect: () => {
            setOverlay(null);
            void forkSession(activeSession.id);
          },
        },
        {
          id: 'sess-act-pin',
          kind: 'action',
          title: activeSession.pinned ? '取消置顶当前会话 (Unpin)' : '置顶当前会话 (Pin Session)',
          subtitle: activeSession.title,
          onSelect: () => {
            setOverlay(null);
            void updateSession(activeSession.id, { pinned: !activeSession.pinned });
          },
        },
        {
          id: 'sess-act-star',
          kind: 'action',
          title: activeSession.starred ? '取消星标当前会话 (Unstar)' : '星标当前会话 (Star Session)',
          subtitle: activeSession.title,
          onSelect: () => {
            setOverlay(null);
            void updateSession(activeSession.id, { starred: !activeSession.starred });
          },
        },
        {
          id: 'sess-act-archive',
          kind: 'action',
          title: activeSession.archived ? '恢复已归档会话 (Restore)' : '归档当前会话 (Archive Session)',
          subtitle: activeSession.title,
          onSelect: () => {
            setOverlay(null);
            void updateSession(activeSession.id, { archived: !activeSession.archived });
          },
        },
        {
          id: 'sess-act-export-md',
          kind: 'action',
          title: '导出当前会话为 Markdown (.md)',
          subtitle: 'Export Transcript Markdown',
          onSelect: () => {
            setOverlay(null);
            void exportSession(activeSession.id, 'md');
          },
        },
        {
          id: 'sess-act-export-json',
          kind: 'action',
          title: '导出当前会话为 JSON (.json)',
          subtitle: 'Export Transcript JSON',
          onSelect: () => {
            setOverlay(null);
            void exportSession(activeSession.id, 'json');
          },
        },
      );
    }

    // All 5 Theme options + Settings rows (ECO-SET-03, ECO-PAL-01)
    const currentTheme: ThemeSettingMode = prefs.theme ?? 'terminal';
    const themeOptions: Array<[ThemeSettingMode, string, string]> = [
      ['dsh-dark', `切换主题: ${THEME_LABELS['dsh-dark']}`, 'theme appearance dsh-dark dark'],
      ['dsh-light', `切换主题: ${THEME_LABELS['dsh-light']}`, 'theme appearance dsh-light light'],
      ['system', `切换主题: ${THEME_LABELS.system}`, 'theme appearance adaptive system auto'],
      ['terminal', `切换主题: ${THEME_LABELS.terminal}`, 'theme appearance endlink terminal dark'],
      ['archive', `切换主题: ${THEME_LABELS.archive}`, 'theme appearance endlink archive light'],
    ];
    for (const [mode, label, kw] of themeOptions) {
      list.push({
        id: `theme-${mode}`,
        kind: 'setting',
        title: `${label}${currentTheme === mode ? ' · 当前' : ''}`,
        subtitle: kw,
        onSelect: () => {
          setTheme(mode);
          void updateSettings({ theme: mode });
          setOverlay(null);
        },
      });
    }

    list.push(
      {
        id: 'act-settings',
        kind: 'setting',
        title: '打开系统设置 (Settings)',
        subtitle: '⌘, · 权限、模型、主题与账号额度',
        onSelect: () => {
          setOverlay(null);
          requestSettingsFocus('');
          setScreen('settings');
        },
      },
      {
        id: 'act-shortcuts',
        kind: 'setting',
        title: '查看键盘快捷键一览',
        subtitle: '⌘/',
        onSelect: () => setOverlay('shortcuts'),
      },
    );

    for (const row of SETTING_SEARCH_ROWS) {
      list.push({
        id: row.id,
        kind: 'setting',
        title: row.title,
        subtitle: row.keywords,
        onSelect: () => {
          requestSettingsFocus(row.query);
          setOverlay(null);
          setScreen('settings');
        },
      });
    }

    // Hosts switching & probing (ECO-PAL-01)
    for (const h of hosts) {
      const st = hostStates[h.id];
      list.push({
        id: `host-${h.id}`,
        kind: 'action',
        title: `切换主机筛选: ${h.name} (${st?.reachability || 'unknown'})`,
        subtitle: `host ${h.sshHost || 'local'} · ${h.platform}`,
        onSelect: () => {
          setHostFilter(h.id);
          setOverlay(null);
          setScreen('home');
          showToast(`已筛选主机：${h.name}`);
        },
        onSecondary: () => {
          void probeHosts(h.id);
        },
        secondaryLabel: '探测',
      });
    }

    // Workspace Files — opens directly in File Viewer WITHOUT polluting composer! (ECO-PAL-01)
    for (const f of workspaceFiles) {
      list.push({
        id: `file-${f}`,
        kind: 'file',
        title: f,
        subtitle: '点击打开文件预览 · 右侧按钮插入 @引用',
        onSelect: () => {
          openAuxPane('files', f);
        },
        onSecondary: () => {
          insertIntoComposer(`@${f} `);
          setOverlay(null);
          showToast(`已插入 @${f}`);
        },
        secondaryLabel: '@引用',
      });
    }

    // All Sessions (including archived!)
    for (const s of sessions) {
      list.push({
        id: `sess-${s.id}`,
        kind: 'session',
        title: `${s.archived ? '[已归档] ' : ''}${s.title}`,
        subtitle: `${s.hostName} · ${workspaceBaseName(s.workspace)}${s.tags?.length ? ` · #${s.tags.join(' #')}` : ''}`,
        onSelect: () => {
          setOverlay(null);
          void selectSession(s.id, true);
        },
      });
    }

    // All Slash Commands
    for (const c of slashCommands) {
      list.push({
        id: `cmd-${c.name}`,
        kind: 'command',
        title: c.name,
        subtitle: `${c.description}${c.pluginName ? ` (${c.pluginName})` : ''}`,
        onSelect: () => {
          insertIntoComposer(`${c.name} `);
          setOverlay(null);
          setScreen('chat');
        },
      });
    }

    return list;
  }, [
    sessions,
    activeSession,
    workspaceFiles,
    slashCommands,
    hosts,
    hostStates,
    prefs.theme,
    setOverlay,
    setScreen,
    setPluginsTab,
    setHostFilter,
    selectSession,
    openAuxPane,
    insertIntoComposer,
    setTheme,
    updateSettings,
    updateSession,
    forkSession,
    exportSession,
    probeHosts,
    markAllRead,
    requestSettingsFocus,
    showToast,
  ]);

  const filtered = useMemo(() => fuzzyFilterCommandPalette(entries, query).slice(0, 60), [entries, query]);

  // Clamp selection whenever the filtered list shrinks (e.g. query typed or data refresh)
  useEffect(() => {
    setSelectedIdx((prev) => Math.min(prev, Math.max(0, filtered.length - 1)));
  }, [filtered.length]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center p-4 pt-14"
      style={{ background: 'var(--g-drawer-scrim)', backdropFilter: 'blur(6px)' }}
      onClick={() => setOverlay(null)}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="命令面板"
        className="g-sheet border g-rule-2 rounded-[14px] w-full max-w-lg overflow-hidden shadow-2xl anim-sheet flex flex-col max-h-[78dvh]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-3 py-2.5 border-b g-rule flex items-center gap-2">
          <IconSearch className="g-cyan shrink-0" />
          <input
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedIdx(0);
            }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setSelectedIdx((i) => Math.min(Math.max(0, filtered.length - 1), i + 1));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setSelectedIdx((i) => Math.max(0, i - 1));
              } else if (e.key === 'Enter' && filtered[selectedIdx]) {
                e.preventDefault();
                if (e.altKey && filtered[selectedIdx].onSecondary) {
                  filtered[selectedIdx].onSecondary!();
                } else {
                  filtered[selectedIdx].onSelect();
                }
              }
            }}
            placeholder="搜索打开工作区文件、会话（含归档）、设置项、主机或斜杠指令..."
            autoFocus
            className="flex-1 bg-transparent border-0 text-[13.5px] g-ink-1 outline-none"
          />
          {searchingFiles && (
            <span className="text-[10px] font-mono g-ink-3 shrink-0">检索中...</span>
          )}
          <button
            type="button"
            aria-label="关闭命令面板"
            onClick={() => setOverlay(null)}
            className="g-ghost w-7 h-7 flex items-center justify-center g-ink-3"
          >
            <IconClose className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto phone-scroll divide-y divide-[var(--g-rule)]">
          {filtered.length === 0 ? (
            <div className="p-6 text-center text-[12px] g-ink-3">未找到匹配项</div>
          ) : (
            filtered.map((item, idx) => (
              <div
                key={item.id}
                className={`w-full px-3 py-2 flex items-center gap-2.5 transition ${
                  idx === selectedIdx ? 'g-card-2' : 'hover:bg-[var(--g-hover)]'
                }`}
              >
                <button
                  type="button"
                  onClick={item.onSelect}
                  className="flex items-center gap-2.5 min-w-0 flex-1 text-left"
                >
                  <span className="prts-inv shrink-0 uppercase">{item.kind}</span>
                  <div className="min-w-0 flex-1">
                    <div className="text-[12.5px] font-medium g-ink-1 truncate">{item.title}</div>
                    {item.subtitle && (
                      <div className="text-[10.5px] font-mono g-ink-3 truncate">{item.subtitle}</div>
                    )}
                  </div>
                </button>
                {item.onSecondary && item.secondaryLabel ? (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      item.onSecondary!();
                    }}
                    className="g-card px-2 h-6 r-xs text-[10px] font-mono g-cyan shrink-0 flex items-center gap-0.5"
                  >
                    {item.kind === 'file' && <IconAt className="w-2.5 h-2.5" />}
                    <span>{item.secondaryLabel}</span>
                  </button>
                ) : (
                  <IconCommand className="w-3 h-3 g-ink-4 shrink-0" />
                )}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
};
