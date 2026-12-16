import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { useAppStore } from '../store';
import {
  applyMentionSelection,
  compressImageFile,
  copyToClipboard,
  expandPastedTextChips,
  extractLastCodeBlock,
  extractMentionQuery,
  extractTrailingSlashQuery,
  filterMentions,
  filterSlashCommands,
  formatCompactModelLabel,
  formatPastedChipPlaceholder,
  formatThoughtLevelLabel,
  MAX_ATTACHMENT_BYTES,
  mergeSlashCommands,
  parseInlineBashCommand,
  parseMentionQueryWithLineRange,
  readFileAsAttachment,
  shouldFoldPastedText,
  shouldSendOnKeyDown,
  spliceDictationAtSelection,
  stripMarkdownToPlainText,
  workspaceBaseName,
  type MentionMatch,
} from '../utils';
import type {
  ExtendedMentionKind,
  FileAttachment,
  ImageAttachment,
  MentionItem,
  PastedTextChip,
  ProjectItem,
  SlashCommandItem,
  ThemeMode,
  UnifiedSession,
} from '../types';
import { ContextUsagePopover } from './ContextUsagePopover';
import {
  IconAt,
  IconCheck,
  IconChevDown,
  IconClock,
  IconClose,
  IconCpu,
  IconEdit,
  IconFile,
  IconFolder,
  IconGit,
  IconGlobe,
  IconImage,
  IconMic,
  IconPaperclip,
  IconPlugins,
  IconPlus,
  IconSend,
  IconSlash,
  IconSpark,
  IconStop,
  IconTerm,
  IconTrash,
} from './Icons';

interface ComposerProps {
  session: UnifiedSession | null;
  commands: SlashCommandItem[];
  sessions?: UnifiedSession[];
  allowQuickStart?: boolean;
  quickHostId?: string;
  quickWorkspace?: string;
  draftModel?: string;
  draftThoughtLevel?: string;
  draftMode?: string;
  disabled?: boolean;
  onSend: (text: string, images: ImageAttachment[], attachments?: FileAttachment[]) => Promise<void>;
  onCancel: () => Promise<void>;
  onOpenModelSheet: () => void;
  onOpenSideQuestion?: (initialQuestion?: string) => void;
  onOpenForkSheet?: () => void;
  onOpenRewindSheet?: () => void;
  onOpenRenameModal?: () => void;
  onCompactSession?: () => void;
  onToast: (msg: string, level?: 'info' | 'warning' | 'error') => void;
}

interface SpeechRecognitionLike {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((ev: { results: ArrayLike<{ isFinal?: boolean; 0?: { transcript: string } }> }) => void) | null;
  onerror: ((ev: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

interface SessionComposerDraft {
  text: string;
  images: ImageAttachment[];
  attachments: FileAttachment[];
  pastedChips: PastedTextChip[];
}

const CLIENT_SLASH_COMMANDS: SlashCommandItem[] = [
  { name: '/plan', description: '进入或退出 DSH 计划模式（转发 DSH /plan）', inputHint: '[task]', source: 'builtin' },
  { name: '/btw', description: '打开旁白追问面板 (继承上下文与只读工具)', inputHint: '<question>', source: 'builtin' },
  { name: '/compact', description: '立即压缩当前会话上下文窗口（转发 DSH /compact）', source: 'builtin' },
  { name: '/subagents', description: 'DSH 子代理面板（转发 DSH /subagents）', inputHint: '[list|open]', source: 'builtin' },
  { name: '/model', description: '切换模型或打开模型选择面板', inputHint: '[model-id]', source: 'builtin' },
  { name: '/effort', description: '切换思考强度 (low|medium|high|xhigh|max)', inputHint: '<level>', source: 'builtin' },
  { name: '/thinking', description: '开启或关闭实时推理过程展开 (/thinking on|off)', inputHint: '[on|off]', source: 'builtin' },
  { name: '/voice', description: '切换语音听写输入 (Ctrl+M)', source: 'builtin' },
  { name: '/copy', description: '复制最近回复 (markdown | plain | code | btw)', inputHint: '[code|plain|btw]', source: 'builtin' },
  { name: '/diff', description: '查看当前工作区 Git 变更与 Diff', source: 'builtin' },
  { name: '/fork', description: '配置并分叉当前会话 (All / Digest / Turn / Worktree)', source: 'builtin' },
  { name: '/rewind', description: '回退对话或同时回退工作区文件检查点', source: 'builtin' },
  { name: '/rename', description: '重命名当前会话与编辑标签', inputHint: '[new-title]', source: 'builtin' },
  { name: '/add-dir', description: '向当前会话动态追加工作区目录', inputHint: '<dir-path>', source: 'builtin' },
  { name: '/projects', description: '管理与切换多目录项目', source: 'builtin' },
  { name: '/plugin', description: '打开插件市场与已安装插件管理', source: 'builtin' },
  { name: '/skills', description: '打开 Skills / Rules / Subagents / Hooks 定制中心', source: 'builtin' },
  { name: '/agents', description: '管理 Agent 预设与子代理角色', source: 'builtin' },
  { name: '/mcp', description: '管理 MCP 服务器与 MCP App 视图', source: 'builtin' },
  { name: '/automation', description: '打开定时自动化任务配置', source: 'builtin' },
  { name: '/schedule', description: '创建周期或一次性计划任务', inputHint: '[schedule-prompt]', source: 'builtin' },
  { name: '/browser', description: '打开实时浏览器与本地端口预览面板', inputHint: '[url]', source: 'builtin' },
  { name: '/codesearch', description: '打开工作区文件与代码检索面板', inputHint: '[query]', source: 'builtin' },
  { name: '/tasks', description: '查看后台运行命令与 Schedule 计时器', source: 'builtin' },
  { name: '/overview', description: '打开当前会话全局概览 (制品/变更/子代理/任务)', source: 'builtin' },
  { name: '/context', description: '查看上下文窗口 Token 明细与自动压缩阈值', source: 'builtin' },
  { name: '/usage', description: '查看 DSH 账号与用量', source: 'builtin' },
  { name: '/permissions', description: '配置执行权限与 Allow/Ask/Deny 规则', source: 'builtin' },
  { name: '/theme', description: '切换主题 (terminal | archive | dsh-dark | dsh-light | system)', inputHint: '[theme]', source: 'builtin' },
  { name: '/help', description: '查看全部键盘快捷键与操作说明', source: 'builtin' },
];

const MENTION_CATEGORIES: Array<{ id: 'all' | ExtendedMentionKind; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'file', label: '文件' },
  { id: 'folder', label: '目录' },
  { id: 'conversation', label: '会话' },
  { id: 'skill', label: '技能' },
  { id: 'agent', label: 'Agent' },
  { id: 'rule', label: '规则' },
  { id: 'mcp', label: 'MCP' },
  { id: 'diff', label: 'Git/Diff' },
  { id: 'terminal', label: '终端' },
  { id: 'url', label: 'URL' },
];

const DICTATION_MAX_MS = 210_000; // 3m30s official safety cap

export const Composer: React.FC<ComposerProps> = ({
  session,
  commands,
  sessions = [],
  allowQuickStart = false,
  quickHostId,
  quickWorkspace,
  draftModel,
  draftThoughtLevel,
  draftMode,
  disabled,
  onSend,
  onCancel,
  onOpenModelSheet,
  onOpenSideQuestion,
  onOpenForkSheet,
  onOpenRewindSheet,
  onOpenRenameModal,
  onCompactSession,
  onToast,
}) => {
  const {
    hosts,
    projects,
    models,
    mcpServers,
    terminalTabs,
    tasksBySession,
    swarmBySession,
    settings,
    prefs,
    permissionPresets,
    setTheme,
    updatePrefs,
    updateSettings,
    setDraftModel,
    setDraftThoughtLevel,
    composerPendingInsert,
    clearComposerInsert,
    pendingMcpContexts,
    removeMcpContext,
    clearMcpContexts,
    createSession,
    updateSession,
    updateQueuedPrompt,
    reorderQueuedPrompts,
    deleteQueuedPrompt,
    sendQueuedNow,
    steerQueuedPrompt,
    createTerminal,
    openAuxPane,
    setOverlay,
    setPluginsTab,
    setScreen,
  } = useAppStore();

  const [text, setText] = useState('');
  const [cursorPos, setCursorPos] = useState(0);
  const [images, setImages] = useState<ImageAttachment[]>([]);
  const [attachments, setAttachments] = useState<FileAttachment[]>([]);
  const [pastedChips, setPastedChips] = useState<PastedTextChip[]>([]);
  const [slashOpen, setSlashOpen] = useState(false);
  const [slashDismissedQuery, setSlashDismissedQuery] = useState<string | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);
  const [mentionForced, setMentionForced] = useState(false);
  const [mentionDismissed, setMentionDismissed] = useState(false);
  const [mentionCategory, setMentionCategory] = useState<'all' | ExtendedMentionKind>('all');
  const [mentionIndex, setMentionIndex] = useState(0);
  const [workspaceMentions, setWorkspaceMentions] = useState<MentionItem[]>([]);
  const [extraMentions, setExtraMentions] = useState<MentionItem[]>([]);
  const [searchedConvMentions, setSearchedConvMentions] = useState<MentionItem[]>([]);
  const [sending, setSending] = useState(false);
  const [listening, setListening] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [interimText, setInterimText] = useState('');
  const [speechError, setSpeechError] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [editingQueueId, setEditingQueueId] = useState<string | null>(null);
  const [editingQueueText, setEditingQueueText] = useState('');
  const [editingQueueImages, setEditingQueueImages] = useState<ImageAttachment[]>([]);
  const [editingQueueAttachments, setEditingQueueAttachments] = useState<FileAttachment[]>([]);
  const [draggedQueueId, setDraggedQueueId] = useState<string | null>(null);
  const [contextPopoverOpen, setContextPopoverOpen] = useState(false);
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  const attachBtnRef = useRef<HTMLDivElement | null>(null);
  const attachMenuRef = useRef<HTMLDivElement | null>(null);
  const quickPickerBtnRef = useRef<HTMLButtonElement | null>(null);
  const quickPickerRef = useRef<HTMLDivElement | null>(null);

  // Quick-start inline workspace / project switcher state (CHAT-01)
  const [quickPickerOpen, setQuickPickerOpen] = useState(false);
  const [selectedQuickHostId, setSelectedQuickHostId] = useState<string>('');
  const [selectedQuickWorkspace, setSelectedQuickWorkspace] = useState<string>('');
  const [selectedQuickDirs, setSelectedQuickDirs] = useState<string[]>([]);
  const [selectedQuickProjectId, setSelectedQuickProjectId] = useState<string>('');

  const draftsRef = useRef<Record<string, SessionComposerDraft>>({});
  const pasteCounterRef = useRef(0);
  const prevSessionIdRef = useRef<string | null>(session?.id || null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const docInputRef = useRef<HTMLInputElement | null>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStopPromiseRef = useRef<Promise<string> | null>(null);
  const dictationTimerRef = useRef<number | null>(null);

  const liveStateRef = useRef({ text, images, attachments, pastedChips });
  liveStateRef.current = { text, images, attachments, pastedChips };

  const isRunning = session?.status === 'running';
  const canInteract = Boolean(session || allowQuickStart) && !disabled;
  const effectiveQuickHostId = selectedQuickHostId || quickHostId || hosts[0]?.id || '';
  const effectiveQuickHost = hosts.find((h) => h.id === effectiveQuickHostId) || hosts[0] || null;
  const effectiveQuickWorkspace =
    selectedQuickWorkspace || quickWorkspace || effectiveQuickHost?.defaultWorkspaces?.[0] || '~';

  const targetHostId = session?.hostId || effectiveQuickHostId;
  const targetWorkspace = session?.workspace || effectiveQuickWorkspace;
  const queuedMessages = session?.queuedMessages || [];
  const bashCmd = useMemo(() => parseInlineBashCommand(text), [text]);

  const stopVoiceImmediately = useCallback(async (): Promise<string> => {
    if (dictationTimerRef.current !== null) {
      window.clearTimeout(dictationTimerRef.current);
      dictationTimerRef.current = null;
    }
    try {
      recognitionRef.current?.stop();
    } catch {
      // ignore
    }
    recognitionRef.current = null;

    let pendingTranscript = '';
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      const waitPromise = mediaStopPromiseRef.current;
      try {
        mediaRecorderRef.current.stop();
      } catch {
        // ignore
      }
      if (waitPromise) {
        pendingTranscript = await waitPromise.catch(() => '');
      }
    }
    setListening(false);
    setInterimText('');
    return pendingTranscript;
  }, []);

  // Consume external text insertions (Quote / Aux file snippet / /btw insert / Subagent @reference)
  useEffect(() => {
    if (!composerPendingInsert) return;
    const snippet = composerPendingInsert.text;
    setText((prev) => {
      const sep = prev && !prev.endsWith(' ') && !prev.endsWith('\n') ? '\n' : '';
      const next = prev ? `${prev}${sep}${snippet}` : snippet;
      setCursorPos(next.length);
      return next;
    });
    clearComposerInsert();
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  }, [composerPendingInsert, clearComposerInsert]);

  // Preserve full text + images + attachments + pastedChips per session AND stop dictation on session switch (CHAT-17, CHAT-18)
  useEffect(() => {
    const nextId = session?.id || '__quickstart__';
    if (prevSessionIdRef.current !== nextId) {
      void stopVoiceImmediately();
      if (prevSessionIdRef.current) {
        draftsRef.current[prevSessionIdRef.current] = { ...liveStateRef.current };
      }
      prevSessionIdRef.current = nextId;
      const restored = draftsRef.current[nextId];
      setText(restored?.text || '');
      setCursorPos((restored?.text || '').length);
      setImages(restored?.images || []);
      setAttachments(restored?.attachments || []);
      setPastedChips(restored?.pastedChips || []);
      setSlashOpen(false);
      setSlashDismissedQuery(null);
      setMentionForced(false);
      setMentionDismissed(false);
    }
  }, [session?.id, stopVoiceImmediately]);

  useEffect(() => {
    return () => {
      void stopVoiceImmediately();
    };
  }, [stopVoiceImmediately]);

  const mergedCommands = useMemo(
    () => mergeSlashCommands([...CLIENT_SLASH_COMMANDS, ...commands], session?.availableCommands || []),
    [commands, session?.availableCommands],
  );

  const slashMatch = useMemo(() => extractTrailingSlashQuery(text, cursorPos), [text, cursorPos]);
  const slashQuery = slashMatch?.query ?? null;

  // Detect active leading command with inputHint for inline argument guidance
  const activeHintCommand = useMemo(() => {
    const firstTok = text.trimStart().split(/\s+/)[0]?.toLowerCase();
    if (!firstTok || !firstTok.startsWith('/')) return null;
    return mergedCommands.find((c) => c.name.toLowerCase() === firstTok && c.inputHint) || null;
  }, [text, mergedCommands]);

  const filteredCommands = useMemo(() => {
    if (!slashOpen && slashQuery === null) return [];
    const q = slashQuery || '/';
    return filterSlashCommands(mergedCommands, q).slice(0, 18);
  }, [mergedCommands, slashOpen, slashQuery]);

  const activeMentionMatch: MentionMatch | null = useMemo(() => {
    const detected = extractMentionQuery(text, cursorPos);
    if (detected) return detected;
    if (mentionForced) return { query: '', start: cursorPos, end: cursorPos };
    return null;
  }, [text, cursorPos, mentionForced]);

  const showMentionPopup = Boolean(activeMentionMatch) && !mentionDismissed && canInteract;
  const showSlashPopup =
    !showMentionPopup &&
    !bashCmd &&
    (slashOpen || (slashQuery !== null && slashDismissedQuery !== slashQuery)) &&
    filteredCommands.length > 0;

  // Fetch files, folders, agents, rules, git commits, and full-text conversation hits for @mentions (CHAT-11)
  useEffect(() => {
    if (!showMentionPopup || !targetHostId || !targetWorkspace) return;
    const rawQ = activeMentionMatch?.query || '';
    const { cleanQuery } = parseMentionQueryWithLineRange(rawQ);
    const timer = window.setTimeout(() => {
      api
        .listMentions(targetHostId, targetWorkspace, cleanQuery)
        .then((items) => setWorkspaceMentions(items))
        .catch(() => setWorkspaceMentions([]));

      if (cleanQuery.length >= 2) {
        api
          .searchSessions(cleanQuery, targetHostId, 10)
          .then((hits) =>
            setSearchedConvMentions(
              hits.map((h) => ({
                kind: 'conversation' as const,
                extendedKind: 'conversation' as const,
                label: h.title,
                value: h.rawId || h.sessionId,
                detail: h.snippet || h.workspace,
              })),
            ),
          )
          .catch(() => setSearchedConvMentions([]));
      } else {
        setSearchedConvMentions([]);
      }
    }, 130);
    return () => window.clearTimeout(timer);
  }, [showMentionPopup, targetHostId, targetWorkspace, activeMentionMatch?.query]);

  // Fetch agents, rules, and git commits once when @mention popup opens
  useEffect(() => {
    if (!showMentionPopup || !targetHostId) return;
    let cancelled = false;
    Promise.all([
      api.listAgents(targetHostId, targetWorkspace || undefined).catch(() => []),
      api.listRules(targetHostId, targetWorkspace || undefined).catch(() => []),
      targetWorkspace ? api.gitLog(targetHostId, targetWorkspace, 8).catch(() => []) : Promise.resolve([]),
    ]).then(([ags, rules, commits]) => {
      if (cancelled) return;
      const items: MentionItem[] = [
        ...ags.map((a) => ({
          kind: 'skill' as const,
          extendedKind: 'agent' as const,
          label: `@agent:${a.name}`,
          value: a.name,
          detail: a.description || a.scope,
        })),
        ...rules.map((r) => ({
          kind: 'file' as const,
          extendedKind: 'rule' as const,
          label: `@rule:${r.name}`,
          value: r.name,
          detail: r.trigger || r.scope,
        })),
        {
          kind: 'file' as const,
          extendedKind: 'diff' as const,
          label: '@diff (当前工作区未提交变更)',
          value: 'working-tree',
          detail: 'git diff',
        },
        {
          kind: 'file' as const,
          extendedKind: 'diff' as const,
          label: '@diff:staged (已暂存变更)',
          value: 'staged',
          detail: 'git diff --cached',
        },
        ...commits.map((c) => ({
          kind: 'file' as const,
          extendedKind: 'diff' as const,
          label: `@diff:${c.shortSha} · ${c.subject}`,
          value: c.shortSha,
          detail: c.author,
        })),
      ];
      setExtraMentions(items);
    });
    return () => {
      cancelled = true;
    };
  }, [showMentionPopup, targetHostId, targetWorkspace]);

  const mentionOptions = useMemo<MentionItem[]>(() => {
    if (!showMentionPopup) return [];
    const rawQ = activeMentionMatch?.query || '';
    const { cleanQuery, startLine, endLine, lineSuffix } = parseMentionQueryWithLineRange(rawQ);

    const fileAndFolders = workspaceMentions.map((item) =>
      item.kind === 'file' && lineSuffix
        ? {
            ...item,
            extendedKind: (item.extendedKind || item.kind) as ExtendedMentionKind,
            label: `${item.label}${lineSuffix}`,
            startLine,
            endLine,
          }
        : { ...item, extendedKind: (item.extendedKind || item.kind) as ExtendedMentionKind },
    );

    const seenConvRaw = new Set<string>();
    const convItems: MentionItem[] = [];
    for (const hit of searchedConvMentions) {
      if (!seenConvRaw.has(hit.value)) {
        seenConvRaw.add(hit.value);
        convItems.push(hit);
      }
    }
    for (const s of sessions) {
      if (s.archived) continue;
      const cid = s.rawId || s.id;
      if (seenConvRaw.has(cid)) continue;
      seenConvRaw.add(cid);
      convItems.push({
        kind: 'conversation',
        extendedKind: 'conversation',
        label: s.title,
        value: cid,
        detail: `${s.hostName} · ${workspaceBaseName(s.workspace)}`,
      });
    }

    const skillItems: MentionItem[] = commands
      .filter((c) => c.source === 'skill' || c.source === 'workflow')
      .map((c) => ({
        kind: 'skill',
        extendedKind: 'skill',
        label: c.name.replace(/^\/+/, ''),
        value: c.name.replace(/^\/+/, ''),
        detail: c.description,
      }));

    const mcpItems: MentionItem[] = mcpServers.flatMap((srv) => {
      const base: MentionItem = {
        kind: 'skill',
        extendedKind: 'mcp',
        label: `@mcp:${srv.name}`,
        value: srv.name,
        detail: `${srv.status} · ${srv.toolsCount ?? srv.tools?.length ?? 0} tools`,
      };
      const resItems: MentionItem[] = (srv.resources || []).slice(0, 6).map((r) => ({
        kind: 'file',
        extendedKind: 'mcp',
        label: `@mcp:${srv.name}:${r.name || r.uri}`,
        value: `${srv.name}:${r.uri}`,
        detail: r.description || r.mimeType || 'MCP Resource',
      }));
      return [base, ...resItems];
    });

    const termItems: MentionItem[] = terminalTabs.map((tab) => ({
      kind: 'file',
      extendedKind: 'terminal',
      label: `@terminal:${tab.title || tab.id}`,
      value: tab.id,
      detail: tab.cwd,
    }));

    const urlItems: MentionItem[] =
      /^https?:\/\//i.test(rawQ) || /^localhost:\d+/i.test(rawQ)
        ? [
            {
              kind: 'file',
              extendedKind: 'url',
              label: `@url:${rawQ}`,
              value: /^https?:\/\//i.test(rawQ) ? rawQ : `http://${rawQ}`,
              detail: '抓取网页上下文',
            },
          ]
        : [];

    const all = [
      ...urlItems,
      ...fileAndFolders,
      ...extraMentions,
      ...mcpItems,
      ...termItems,
      ...skillItems,
      ...convItems,
    ];

    const byCat =
      mentionCategory === 'all'
        ? all
        : all.filter((item) => (item.extendedKind || item.kind) === mentionCategory);

    return filterMentions(byCat, cleanQuery).slice(0, 24);
  }, [
    showMentionPopup,
    activeMentionMatch?.query,
    workspaceMentions,
    searchedConvMentions,
    sessions,
    commands,
    extraMentions,
    mcpServers,
    terminalTabs,
    mentionCategory,
  ]);

  useEffect(() => {
    setSlashIndex(0);
  }, [filteredCommands.length]);

  useEffect(() => {
    setMentionIndex(0);
  }, [mentionOptions.length, mentionCategory]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = '30px';
    el.style.height = `${Math.min(136, Math.max(30, el.scrollHeight))}px`;
  }, [text]);

  const insertDictatedTranscript = useCallback((chunk: string) => {
    if (!chunk.trim()) return;
    const el = textareaRef.current;
    setText((prev) => {
      const selStart = el?.selectionStart ?? prev.length;
      const selEnd = el?.selectionEnd ?? selStart;
      const spliced = spliceDictationAtSelection(prev, selStart, selEnd, chunk);
      window.requestAnimationFrame(() => {
        setCursorPos(spliced.cursor);
        if (textareaRef.current) {
          textareaRef.current.setSelectionRange(spliced.cursor, spliced.cursor);
        }
      });
      return spliced.text;
    });
  }, []);

  const startMediaRecorderFallback = useCallback(async () => {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      onToast('当前浏览器不支持麦克风音频采集', 'warning');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : MediaRecorder.isTypeSupported('audio/mp4')
          ? 'audio/mp4'
          : '';
      const rec = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      const chunks: BlobPart[] = [];
      rec.ondataavailable = (ev) => {
        if (ev.data.size > 0) chunks.push(ev.data);
      };

      mediaStopPromiseRef.current = new Promise<string>((resolve) => {
        rec.onstop = async () => {
          stream.getTracks().forEach((t) => t.stop());
          mediaRecorderRef.current = null;
          setListening(false);
          setInterimText('');
          if (chunks.length === 0) {
            resolve('');
            return;
          }
          setTranscribing(true);
          try {
            const blob = new Blob(chunks, { type: rec.mimeType || 'audio/webm' });
            const res = await api.transcribeDictation(blob, {
              lang: prefs.dictationLang === 'auto' ? undefined : prefs.dictationLang,
              hostId: targetHostId || undefined,
              mimeType: blob.type,
            });
            const finalTxt = (res.text || '').trim();
            if (finalTxt) {
              insertDictatedTranscript(finalTxt);
            }
            resolve(finalTxt);
          } catch (err) {
            const msg = err instanceof Error ? err.message : '服务端语音转写失败';
            setSpeechError(msg);
            resolve('');
          } finally {
            setTranscribing(false);
            mediaStopPromiseRef.current = null;
          }
        };
      });

      mediaRecorderRef.current = rec;
      setListening(true);
      setInterimText('录音中（点击麦克风或发送即可完成转写）...');
      rec.start(1000);

      dictationTimerRef.current = window.setTimeout(() => {
        void stopVoiceImmediately();
        onToast('已达 3 分 30 秒单次语音上限，自动完成转写', 'info');
      }, DICTATION_MAX_MS);
    } catch {
      setListening(false);
      setSpeechError('无法获取麦克风权限');
    }
  }, [prefs.dictationLang, targetHostId, insertDictatedTranscript, onToast, stopVoiceImmediately]);

  const handleToggleVoice = useCallback(() => {
    setSpeechError(null);
    if (listening) {
      void stopVoiceImmediately();
      return;
    }

    const win = window as unknown as {
      SpeechRecognition?: new () => SpeechRecognitionLike;
      webkitSpeechRecognition?: new () => SpeechRecognitionLike;
    };
    const Ctor = win.SpeechRecognition || win.webkitSpeechRecognition;
    if (!Ctor) {
      void startMediaRecorderFallback();
      return;
    }
    try {
      const rec = new Ctor();
      rec.lang = prefs.dictationLang === 'auto' ? navigator.language || 'zh-CN' : prefs.dictationLang;
      rec.interimResults = true;
      rec.continuous = true;
      rec.onresult = (ev) => {
        let finalChunk = '';
        let interim = '';
        for (let i = 0; i < ev.results.length; i++) {
          const res = ev.results[i];
          const t = res?.[0]?.transcript || '';
          if (res?.isFinal) finalChunk += t;
          else interim += t;
        }
        setInterimText(interim);
        if (finalChunk.trim()) {
          insertDictatedTranscript(finalChunk);
          setInterimText('');
        }
      };
      rec.onerror = (ev) => {
        recognitionRef.current = null;
        setListening(false);
        setInterimText('');
        if (ev.error === 'service-not-allowed' || ev.error === 'language-not-supported' || ev.error === 'network') {
          void startMediaRecorderFallback();
          return;
        }
        setSpeechError(ev.error || '语音识别失败');
      };
      rec.onend = () => {
        recognitionRef.current = null;
        setListening(false);
        setInterimText('');
      };
      recognitionRef.current = rec;
      setListening(true);
      rec.start();
      dictationTimerRef.current = window.setTimeout(() => {
        void stopVoiceImmediately();
      }, DICTATION_MAX_MS);
    } catch {
      void startMediaRecorderFallback();
    }
  }, [listening, prefs.dictationLang, insertDictatedTranscript, startMediaRecorderFallback, stopVoiceImmediately]);

  useEffect(() => {
    if (!attachMenuOpen) return;
    const onPointerDown = (ev: MouseEvent) => {
      const target = ev.target as Node;
      if (
        attachMenuRef.current &&
        !attachMenuRef.current.contains(target) &&
        (!attachBtnRef.current || !attachBtnRef.current.contains(target))
      ) {
        setAttachMenuOpen(false);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setAttachMenuOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [attachMenuOpen]);

  useEffect(() => {
    if (!quickPickerOpen) return;
    const onPointerDown = (ev: MouseEvent) => {
      const target = ev.target as Node;
      if (
        quickPickerRef.current &&
        !quickPickerRef.current.contains(target) &&
        (!quickPickerBtnRef.current || !quickPickerBtnRef.current.contains(target))
      ) {
        setQuickPickerOpen(false);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setQuickPickerOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [quickPickerOpen]);

  // Subscribe to global agy:toggle-dictation (Ctrl+M) across all engines
  useEffect(() => {
    const onToggleDictation = () => {
      if (!canInteract || transcribing) return;
      handleToggleVoice();
    };
    window.addEventListener('agy:toggle-dictation', onToggleDictation);
    return () => {
      window.removeEventListener('agy:toggle-dictation', onToggleDictation);
    };
  }, [canInteract, transcribing, handleToggleVoice]);

  const processMixedFiles = async (files: File[]) => {
    const oversized = files.find((f) => f.size > MAX_ATTACHMENT_BYTES);
    if (oversized) {
      onToast(`文件 ${oversized.name} 超过 20 MB 上限`, 'error');
      return;
    }

    const imgFiles = files.filter((f) => f.type.startsWith('image/'));
    const docFiles = files.filter((f) => !f.type.startsWith('image/'));

    if (imgFiles.length > 0) {
      const remaining = Math.max(0, 8 - images.length);
      if (remaining === 0) {
        onToast('单条消息最多附加 8 张图片', 'warning');
      } else {
        const batch = imgFiles.slice(0, remaining);
        try {
          const encoded = await Promise.all(batch.map((f) => compressImageFile(f)));
          setImages((prev) => [...prev, ...encoded]);
        } catch (err) {
          onToast(err instanceof Error ? err.message : '图片处理失败', 'error');
        }
      }
    }

    if (docFiles.length > 0) {
      const remaining = Math.max(0, 8 - attachments.length);
      if (remaining === 0) {
        onToast('单条消息最多附加 8 个文件/音视频', 'warning');
      } else {
        const batch = docFiles.slice(0, remaining);
        try {
          const parsed = await Promise.all(
            batch.map(async (f) => {
              const localAtt = await readFileAsAttachment(f);
              // Stream large binary/audio/video/PDF uploads (> 2 MB) to host .user_uploaded when connected
              if (localAtt.data && f.size > 2 * 1024 * 1024 && targetHostId) {
                try {
                  return await api.uploadAttachment(
                    targetHostId,
                    {
                      name: localAtt.name,
                      mimeType: localAtt.mimeType,
                      dataBase64: localAtt.data,
                      size: localAtt.size,
                    },
                    session?.id,
                  );
                } catch {
                  return localAtt;
                }
              }
              return localAtt;
            }),
          );
          setAttachments((prev) => [...prev, ...parsed]);
        } catch (err) {
          onToast(err instanceof Error ? err.message : '文件读取失败', 'error');
        }
      }
    }
  };

  const handleImageChange = async (ev: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(ev.target.files || []);
    ev.target.value = '';
    if (files.length) await processMixedFiles(files);
  };

  const handleDocChange = async (ev: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(ev.target.files || []);
    ev.target.value = '';
    if (files.length) await processMixedFiles(files);
  };

  const handlePaste = (ev: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(ev.clipboardData?.files || []);
    if (items.length > 0) {
      ev.preventDefault();
      void processMixedFiles(items);
      return;
    }
    const pastedText = ev.clipboardData?.getData('text/plain') || '';
    if (shouldFoldPastedText(pastedText)) {
      ev.preventDefault();
      pasteCounterRef.current += 1;
      const chip: PastedTextChip = {
        id: `paste-${Date.now()}-${pasteCounterRef.current}`,
        index: pasteCounterRef.current,
        lineCount: pastedText.split(/\r?\n/).length,
        charCount: pastedText.length,
        text: pastedText,
      };
      const token = formatPastedChipPlaceholder(chip);
      setPastedChips((prev) => [...prev, chip]);
      const el = textareaRef.current;
      const s = el?.selectionStart ?? text.length;
      const e = el?.selectionEnd ?? s;
      const nextText = `${text.slice(0, s)}${token} ${text.slice(e)}`;
      const nextCur = s + token.length + 1;
      setText(nextText);
      setCursorPos(nextCur);
      window.requestAnimationFrame(() => {
        el?.setSelectionRange(nextCur, nextCur);
      });
    }
  };

  // Client-side UI slash command interception (CHAT-12)
  const tryExecuteClientSlashCommand = async (rawInput: string): Promise<boolean> => {
    const trimmed = rawInput.trim();
    if (!trimmed.startsWith('/')) return false;
    const spaceIdx = trimmed.indexOf(' ');
    const cmd = (spaceIdx >= 0 ? trimmed.slice(0, spaceIdx) : trimmed).toLowerCase();
    const arg = spaceIdx >= 0 ? trimmed.slice(spaceIdx + 1).trim() : '';

    if (cmd === '/btw') {
      if (onOpenSideQuestion) {
        onOpenSideQuestion(arg || undefined);
      } else {
        onToast('请先进入一个活跃会话再使用 /btw', 'info');
      }
      return true;
    }
    if (cmd === '/model') {
      if (arg) {
        const hit = models.find((m) => m.id.toLowerCase() === arg.toLowerCase() || m.name.toLowerCase().includes(arg.toLowerCase()));
        if (hit) {
          setDraftModel(hit.id);
          if (session) await updateSession(session.id, { model: hit.id });
          else onToast(`已选模型: ${hit.name}`);
          return true;
        }
      }
      onOpenModelSheet();
      return true;
    }
    if (cmd === '/effort') {
      const lv = arg.toLowerCase();
      if (['low', 'medium', 'high', 'xhigh', 'max'].includes(lv)) {
        setDraftThoughtLevel(lv);
        if (session) {
          // DSH only applies reasoning effort together with an explicit model selection.
          const currentModel =
            (session.model && session.model !== 'default' ? session.model : '') ||
            draftModel ||
            settings.defaultModel ||
            models[0]?.id ||
            '';
          await updateSession(session.id, {
            ...(currentModel ? { model: currentModel } : {}),
            thoughtLevel: lv,
          });
          onToast(`思考强度已设为: ${formatThoughtLevelLabel(lv)}`);
        } else {
          onToast(`思考强度已设为: ${formatThoughtLevelLabel(lv)}`);
        }
        return true;
      }
      onOpenModelSheet();
      return true;
    }
    if (cmd === '/plugin' || cmd === '/plugins' || cmd === '/mcp') {
      setPluginsTab('plugins');
      setScreen('plugins');
      return true;
    }
    if (cmd === '/skills' || cmd === '/rules' || cmd === '/hooks' || (cmd === '/agents' && !arg)) {
      setPluginsTab('customizations');
      setScreen('plugins');
      return true;
    }
    if (cmd === '/automation' || (cmd === '/schedule' && !arg)) {
      setPluginsTab('automations');
      setScreen('plugins');
      return true;
    }
    if (cmd === '/swarm' && !arg && session && (session.hasSwarm || swarmBySession[session.id]?.active)) {
      setOverlay('swarm');
      return true;
    }
    if (cmd === '/diff') {
      setOverlay('git');
      return true;
    }
    if (cmd === '/codesearch') {
      openAuxPane('files');
      return true;
    }
    if (cmd === '/browser') {
      openAuxPane('preview', arg || undefined);
      return true;
    }
    if (cmd === '/context') {
      setContextPopoverOpen(true);
      return true;
    }
    if (cmd === '/usage' || cmd === '/permissions') {
      setScreen('settings');
      return true;
    }
    if (cmd === '/theme') {
      const validThemes: ThemeMode[] = ['terminal', 'archive', 'dsh-dark', 'dsh-light', 'system'];
      const currentTheme = prefs.theme || settings.theme || 'terminal';
      const currIdx = validThemes.indexOf(currentTheme);
      const next = validThemes.includes(arg as ThemeMode)
        ? (arg as ThemeMode)
        : validThemes[(currIdx + 1) % validThemes.length];
      setTheme(next);
      onToast(`已切换主题: ${next}`);
      return true;
    }
    if (cmd === '/thinking') {
      const nextVal = arg === 'on' ? true : arg === 'off' ? false : !settings.showThinking;
      await updateSettings({ showThinking: nextVal });
      onToast(`推理过程常驻展开: ${nextVal ? '开启' : '关闭'}`);
      return true;
    }
    if (cmd === '/voice') {
      handleToggleVoice();
      return true;
    }
    if (cmd === '/copy') {
      const lastReply = [...(session?.messages || [])].reverse().find((m) => m.role === 'assistant');
      const lastBtw = session?.sideQuestions?.[session.sideQuestions.length - 1]?.answer;
      let targetText = lastReply?.text || '';
      if (arg === 'btw') targetText = lastBtw || '';
      else if (arg === 'code') targetText = extractLastCodeBlock(lastReply?.text || '') || '';
      else if (arg === 'plain') targetText = stripMarkdownToPlainText(lastReply?.text || '');
      if (!targetText) {
        onToast('未找到可复制的内容', 'warning');
      } else if (await copyToClipboard(targetText)) {
        onToast(`已复制 (${arg || 'markdown'})`);
      }
      return true;
    }
    if (cmd === '/rename') {
      if (arg && session) {
        await updateSession(session.id, { title: arg });
      } else if (onOpenRenameModal) {
        onOpenRenameModal();
      } else {
        onToast('请先进入一个会话再重命名', 'info');
      }
      return true;
    }
    if (cmd === '/fork') {
      if (onOpenForkSheet) onOpenForkSheet();
      else onToast('请先进入一个会话再使用 /fork', 'info');
      return true;
    }
    if (cmd === '/rewind') {
      if (onOpenRewindSheet) onOpenRewindSheet();
      else onToast('请先进入一个会话再使用 /rewind', 'info');
      return true;
    }
    if (cmd === '/add-dir' && arg && session) {
      const nextDirs = Array.from(new Set([...(session.additionalDirs || []), arg]));
      await updateSession(session.id, { additionalDirs: nextDirs });
      onToast(`已附加目录: ${arg}`);
      return true;
    }
    if (cmd === '/projects') {
      setOverlay('new-session');
      return true;
    }
    if (cmd === '/tasks') {
      setOverlay('running');
      return true;
    }
    if (cmd === '/overview') {
      setOverlay('overview');
      return true;
    }
    if (cmd === '/help' || cmd === '/shortcuts') {
      setOverlay('shortcuts');
      return true;
    }
    return false;
  };

  const handleSubmit = async (opts?: { invertQueueStrategy?: boolean }) => {
    if (!canInteract || sending) return;

    // Await any active voice dictation stream before reading final text (CHAT-17)
    let currentText = text;
    if (listening) {
      const lastChunk = await stopVoiceImmediately();
      if (lastChunk) {
        currentText = spliceDictationAtSelection(currentText, cursorPos, cursorPos, lastChunk).text;
      }
    }

    const expandedText = expandPastedTextChips(currentText, pastedChips).trim();
    if (!expandedText && images.length === 0 && attachments.length === 0) return;

    // 1. Check inline `! <cmd>` bash mode (CHAT-12)
    const inlineShell = parseInlineBashCommand(expandedText);
    if (inlineShell && images.length === 0 && attachments.length === 0) {
      if (!targetHostId) {
        onToast('尚未选择可用主机执行终端命令', 'error');
        return;
      }
      setSending(true);
      setText('');
      setCursorPos(0);
      setPastedChips([]);
      try {
        let tab = terminalTabs.find((t) => t.hostId === targetHostId && t.status === 'running') || null;
        if (!tab) {
          tab = await createTerminal(targetHostId, targetWorkspace || '~', `bash: ${inlineShell.slice(0, 20)}`);
        }
        if (tab) {
          const res = await api.execTerminal(tab.id, inlineShell);
          const out = `${res.stdout || ''}${res.stderr ? `\n${res.stderr}` : ''}`.trim();
          onToast(`! ${inlineShell} (exit ${res.exitCode})${out ? `: ${out.slice(0, 72)}` : ''}`, res.exitCode === 0 ? 'info' : 'warning');
          openAuxPane('terminal');
        }
      } catch (err) {
        setText(`! ${inlineShell}`);
        onToast(err instanceof Error ? err.message : '执行 Shell 命令失败', 'error');
      } finally {
        setSending(false);
      }
      return;
    }

    // 2. Check client-side UI slash commands (CHAT-12)
    if (images.length === 0 && attachments.length === 0 && (await tryExecuteClientSlashCommand(expandedText))) {
      setText('');
      setCursorPos(0);
      setPastedChips([]);
      setSlashOpen(false);
      return;
    }

    // Never turn a session-scoped DSH slash command into a brand-new quick-start session.
    if (
      !session &&
      expandedText.startsWith('/') &&
      !expandedText.startsWith('//') &&
      images.length === 0 &&
      attachments.length === 0
    ) {
      onToast('请先进入一个会话再使用斜杠指令', 'info');
      return;
    }

    setSending(true);
    setSlashOpen(false);
    setMentionForced(false);
    const payloadText = expandedText;
    const payloadImages = images.slice();
    const payloadAttachments = attachments.slice();
    const savedChips = pastedChips.slice();
    setText('');
    setCursorPos(0);
    setImages([]);
    setAttachments([]);
    setPastedChips([]);

    try {
      // Alt+M: send using opposite of Queued Messages strategy (CHAT-16)
      if (opts?.invertQueueStrategy && session) {
        const strategy = settings.queuedMessageDeliveryStrategy || 'queue';
        if (isRunning && strategy === 'queue') {
          await api.sendPrompt(session.id, {
            text: payloadText || undefined,
            images: payloadImages.length ? payloadImages : undefined,
            attachments: payloadAttachments.length ? payloadAttachments : undefined,
            mcpContexts: pendingMcpContexts.length ? pendingMcpContexts : undefined,
            model: draftModel || undefined,
            mode: draftMode || undefined,
            thoughtLevel: draftThoughtLevel || undefined,
            bypassQueue: true,
          });
          if (pendingMcpContexts.length) clearMcpContexts();
          onToast('已越过队列立即发送');
          return;
        }
        if (strategy === 'send_immediately') {
          await api.enqueuePrompt(session.id, {
            text: payloadText,
            images: payloadImages.length ? payloadImages : undefined,
            attachments: payloadAttachments.length ? payloadAttachments : undefined,
            mcpContexts: pendingMcpContexts.length ? pendingMcpContexts : undefined,
          });
          if (pendingMcpContexts.length) clearMcpContexts();
          onToast('已加入待发送队列');
          return;
        }
      }

      // Quick-start with custom selected project / workspace / multi-dirs (CHAT-01)
      if (
        allowQuickStart &&
        !session &&
        (selectedQuickHostId || selectedQuickWorkspace || selectedQuickDirs.length > 0 || selectedQuickProjectId)
      ) {
        await createSession({
          hostId: effectiveQuickHostId,
          workspace: effectiveQuickWorkspace,
          additionalDirs: selectedQuickDirs.length > 0 ? selectedQuickDirs : undefined,
          projectId: selectedQuickProjectId || undefined,
          model: draftModel || settings.defaultModel || undefined,
          thoughtLevel: draftThoughtLevel || settings.defaultThoughtLevel || undefined,
          mode: draftMode || settings.defaultMode || undefined,
          prompt: payloadText || undefined,
          images: payloadImages.length ? payloadImages : undefined,
          attachments: payloadAttachments.length ? payloadAttachments : undefined,
          mcpContexts: pendingMcpContexts.length ? pendingMcpContexts : undefined,
        });
        if (pendingMcpContexts.length) clearMcpContexts();
        return;
      }

      await onSend(payloadText, payloadImages, payloadAttachments);
    } catch {
      setText(currentText);
      setCursorPos(currentText.length);
      setImages(payloadImages);
      setAttachments(payloadAttachments);
      setPastedChips(savedChips);
    } finally {
      setSending(false);
    }
  };

  const handleSelectCommand = (cmd: SlashCommandItem) => {
    if (slashMatch) {
      const next = `${text.slice(0, slashMatch.start)}${cmd.name} ${text.slice(slashMatch.end)}`;
      const nextCur = slashMatch.start + cmd.name.length + 1;
      setText(next);
      setCursorPos(nextCur);
      setSlashOpen(false);
      window.requestAnimationFrame(() => {
        textareaRef.current?.focus();
        textareaRef.current?.setSelectionRange(nextCur, nextCur);
      });
      return;
    }
    const prefix = text.trim() ? `${text.trimEnd()} ` : '';
    const next = `${prefix}${cmd.name} `;
    setText(next);
    setCursorPos(next.length);
    setSlashOpen(false);
    textareaRef.current?.focus();
  };

  const handleSelectMention = (item: MentionItem) => {
    const match = activeMentionMatch || { query: '', start: cursorPos, end: cursorPos };
    const applied = applyMentionSelection(text, match, item);
    setText(applied.text);
    setCursorPos(applied.cursor);
    setMentionForced(false);
    setMentionDismissed(false);
    window.requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(applied.cursor, applied.cursor);
      }
    });
  };

  const handleMoveQueueItem = async (qid: string, dir: 'up' | 'down') => {
    if (!session) return;
    const ids = queuedMessages.map((q) => q.id);
    const idx = ids.indexOf(qid);
    if (idx < 0) return;
    const swap = dir === 'up' ? idx - 1 : idx + 1;
    if (swap < 0 || swap >= ids.length) return;
    const next = ids.slice();
    [next[idx], next[swap]] = [next[swap], next[idx]];
    await reorderQueuedPrompts(session.id, next);
  };

  // Waiting on ... subagent & non-daemon task/timer header (CHAT-16)
  const waitingOnLabel = useMemo(() => {
    if (!session) return '';
    const parts: string[] = [];
    const lastMsg = session.messages[session.messages.length - 1];
    const runningSubagents =
      session.activeSubagentsCount ||
      (lastMsg?.tools || []).filter(
        (t) =>
          (t.stepKind === 'invokeSubagent' || t.name.includes('subagent')) &&
          (t.status === 'running' || t.subagentStatus === 'working'),
      ).length;
    if (runningSubagents > 0) {
      parts.push(`${runningSubagents} 个子代理`);
    }
    const activeNonDaemonTasks = (tasksBySession[session.id] || []).filter(
      (t) => t.status === 'running' && !t.isDaemon && t.kind !== 'daemon',
    );
    if (activeNonDaemonTasks.length > 0) {
      const named = activeNonDaemonTasks
        .slice(0, 2)
        .map((t) =>
          t.kind === 'timer' && typeof t.remainingSec === 'number'
            ? `${t.title} (${Math.ceil(t.remainingSec / 60)}m)`
            : t.title,
        )
        .join(', ');
      const extra = activeNonDaemonTasks.length > 2 ? ` +${activeNonDaemonTasks.length - 2}` : '';
      parts.push(`${named}${extra}`);
    }
    return parts.length > 0 ? `等待 ${parts.join(' · ')}` : '';
  }, [session, tasksBySession]);

  const displayedModel =
    session?.model && session.model !== 'default' ? session.model : draftModel;
  const compactModel = displayedModel ? formatCompactModelLabel(displayedModel) : '选择模型';
  const compactModelBase = compactModel.replace(/-(?:Max|XH|H|M|L|Min)$/, '');
  const displayedEffort =
    session?.thoughtLevel ||
    session?.configOptions?.find((o) => o.id === 'thought_level')?.currentValue ||
    draftThoughtLevel;
  const planActive = Boolean(session?.planMode?.active);
  const planAwaitingReview = Boolean(session?.planMode?.awaitingReview);
  const activePermissionPreset =
    permissionPresets.find((p) => p.id === session?.permissionPresetId) ||
    permissionPresets.find((p) => p.active);
  const permissionLabel =
    activePermissionPreset?.name || session?.permissionPresetId || '';
  const dshStatusLabel = planActive
    ? planAwaitingReview
      ? 'Plan · 待评审'
      : 'Plan'
    : permissionLabel || '默认权限';

  const hasPayload = Boolean(
    text.trim() ||
      images.length > 0 ||
      attachments.length > 0 ||
      pastedChips.length > 0 ||
      pendingMcpContexts.length > 0,
  );
  const canQueueWhileRunning = isRunning && (settings.queuedMessageDeliveryStrategy || 'queue') === 'queue';

  const renderMentionIcon = (item: MentionItem) => {
    const k = item.extendedKind || item.kind;
    if (k === 'folder') return <IconFolder className="w-3.5 h-3.5 g-cyan shrink-0" />;
    if (k === 'skill' || k === 'agent') return <IconSpark className="w-3.5 h-3.5 g-cyan shrink-0" />;
    if (k === 'mcp') return <IconPlugins className="w-3.5 h-3.5 g-cyan shrink-0" />;
    if (k === 'diff') return <IconGit className="w-3.5 h-3.5 g-cyan shrink-0" />;
    if (k === 'terminal') return <IconTerm className="w-3.5 h-3.5 g-cyan shrink-0" />;
    if (k === 'url') return <IconGlobe className="w-3.5 h-3.5 g-cyan shrink-0" />;
    if (k === 'conversation') return <IconAt className="w-3.5 h-3.5 text-amber-400 shrink-0" />;
    return <IconFile className="w-3.5 h-3.5 g-ink-2 shrink-0" />;
  };

  return (
    <div
      className="safe-px-3 pt-1.5 shrink-0 z-20 relative safe-bottom-float"
      onDragOver={(e) => {
        e.preventDefault();
        setDragActive(true);
      }}
      onDragLeave={() => setDragActive(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragActive(false);
        const convRef = e.dataTransfer?.getData('application/x-agy-conversation');
        if (convRef) {
          const token = `@conversation:${convRef.trim()} `;
          setText((prev) => `${prev}${prev && !prev.endsWith(' ') ? ' ' : ''}${token}`);
          textareaRef.current?.focus();
          return;
        }
        const files = Array.from(e.dataTransfer?.files || []);
        if (files.length) void processMixedFiles(files);
      }}
    >
      <div className="max-w-[840px] mx-auto w-full relative">
      {/* Drag-drop overlay */}
      {dragActive && (
        <div
          className="absolute inset-0 z-40 rounded-[18px] border-2 border-dashed flex items-center justify-center text-[12.5px] font-mono g-cyan pointer-events-none"
          style={{ borderColor: 'var(--g-cyan)', background: 'var(--g-cyan-soft)' }}
        >
          松开以附加文件/音视频/PDF 或引用会话 (@conversation)
        </div>
      )}

      {/* Quick-Start Project / Workspace Switcher Pill on Home / Blank Chat (CHAT-01) */}
      {allowQuickStart && !session && (
        <div className="mb-1.5 flex items-center justify-between gap-1.5 relative">
          <button
            ref={quickPickerBtnRef}
            type="button"
            onClick={() => setQuickPickerOpen((v) => !v)}
            aria-label="选择快速启动项目或工作区"
            className="g-card g-press min-h-[34px] px-2.5 rounded-full flex items-center gap-1.5 text-[11px] font-mono g-ink-1 border g-rule-2 max-w-[75%]"
          >
            <IconFolder className="w-3 h-3 g-cyan shrink-0" />
            <span className="truncate">
              {effectiveQuickHost ? `${effectiveQuickHost.name} · ` : ''}
              {workspaceBaseName(effectiveQuickWorkspace)}
              {selectedQuickDirs.length > 0 ? ` (+${selectedQuickDirs.length})` : ''}
            </span>
            <IconChevDown className="w-3 h-3 g-ink-3 shrink-0" />
          </button>

          <button
            type="button"
            onClick={() => setOverlay('new-session')}
            className="g-ghost min-h-[34px] px-2 rounded-full text-[10.5px] font-mono g-cyan flex items-center gap-1 shrink-0"
          >
            <IconPlus className="w-3 h-3" />
            <span>多目录 / 克隆</span>
          </button>

          {quickPickerOpen && (
            <div
              ref={quickPickerRef}
              role="dialog"
              aria-label="选择快速启动环境"
              className="absolute left-0 bottom-full mb-1.5 w-72 max-w-[90vw] max-h-[60dvh] overflow-y-auto g-sheet border g-rule-2 rounded-[14px] p-2.5 space-y-2 shadow-2xl z-30 anim-sheet"
            >
              <div className="flex items-center justify-between text-[10.5px] font-mono g-ink-3">
                <span>选择环境 · 项目 · 工作区</span>
                <button
                  type="button"
                  onClick={() => setQuickPickerOpen(false)}
                  aria-label="关闭快速启动选择器"
                  className="g-ghost min-w-[34px] min-h-[34px] flex items-center justify-center"
                >
                  <IconClose className="w-3 h-3" />
                </button>
              </div>
              {projects.length > 0 && (
                <div className="space-y-1">
                  <div className="text-[10px] font-mono g-cyan">PROJECTS</div>
                  {projects.slice(0, 5).map((p: ProjectItem) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => {
                        setSelectedQuickHostId(p.hostId || effectiveQuickHostId);
                        setSelectedQuickWorkspace(p.folders[0] || '~');
                        setSelectedQuickDirs(p.folders.slice(1));
                        setSelectedQuickProjectId(p.id);
                        setQuickPickerOpen(false);
                      }}
                      className="w-full px-2 py-1.5 r-xs g-card text-left text-[11.5px] hover:border-[var(--g-cyan-ring)] flex items-center justify-between"
                    >
                      <span className="font-medium g-ink-1 truncate">{p.name}</span>
                      <span className="text-[10px] font-mono g-ink-4">{p.folders.length} dirs</span>
                    </button>
                  ))}
                </div>
              )}
              <div className="space-y-1 max-h-40 overflow-y-auto phone-scroll">
                <div className="text-[10px] font-mono g-ink-4">WORKSPACES</div>
                {hosts.flatMap((h) =>
                  (h.defaultWorkspaces.length > 0 ? h.defaultWorkspaces : ['~']).map((ws) => (
                    <button
                      key={`${h.id}:${ws}`}
                      type="button"
                      onClick={() => {
                        setSelectedQuickHostId(h.id);
                        setSelectedQuickWorkspace(ws);
                        setSelectedQuickDirs([]);
                        setSelectedQuickProjectId('');
                        setQuickPickerOpen(false);
                      }}
                      className="w-full px-2 py-1.5 r-xs hover:bg-[var(--g-hover)] text-left text-[11px] font-mono flex items-center justify-between gap-2"
                    >
                      <span className="g-ink-1 truncate">{ws}</span>
                      <span className="text-[10px] g-ink-4 shrink-0">{h.name}</span>
                    </button>
                  )),
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Waiting on Subagents / Background Tasks Strip (CHAT-16) */}
      {waitingOnLabel && queuedMessages.length === 0 && (
        <div className="mb-1.5 px-2.5 py-1 g-card r-sm flex items-center gap-2 text-[11px] font-mono g-cyan">
          <IconClock className="w-3.5 h-3.5 shrink-0" />
          <span className="truncate">{waitingOnLabel}</span>
        </div>
      )}

      {/* Queued Messages Card with Drag/Up/Down Reorder, Attachment Chips & Waiting Header (CHAT-16) */}
      {session && queuedMessages.length > 0 && (
        <div className="mb-1.5 g-card r-sm border border-[var(--g-cyan-ring)] p-2 space-y-1.5">
          <div className="flex items-center justify-between gap-2 text-[10.5px] font-mono g-cyan">
            <span className="truncate">
              待发送队列 ({queuedMessages.length})
              {waitingOnLabel ? ` · ${waitingOnLabel}` : ''}
            </span>
            <span className="g-ink-3 shrink-0 hidden sm:inline">↑键取回 · Alt+M 立即发</span>
          </div>
          {queuedMessages.map((q, qIdx) => (
            <div
              key={q.id}
              draggable={editingQueueId !== q.id}
              onDragStart={() => setDraggedQueueId(q.id)}
              onDragOver={(e) => e.preventDefault()}
              onDrop={() => {
                if (!draggedQueueId || draggedQueueId === q.id) return;
                const ids = queuedMessages.map((item) => item.id);
                const from = ids.indexOf(draggedQueueId);
                const to = ids.indexOf(q.id);
                if (from >= 0 && to >= 0) {
                  const copy = ids.slice();
                  const [moved] = copy.splice(from, 1);
                  copy.splice(to, 0, moved);
                  void reorderQueuedPrompts(session.id, copy);
                }
                setDraggedQueueId(null);
              }}
              className="g-card-2 px-2 py-1.5 r-xs space-y-1"
            >
              {editingQueueId === q.id ? (
                <div className="space-y-1.5">
                  <div className="flex items-center gap-1.5">
                    <input
                      type="text"
                      value={editingQueueText}
                      onChange={(e) => setEditingQueueText(e.target.value)}
                      className="flex-1 h-7 px-2 rounded bg-[var(--g-glass-card)] border g-rule text-[12px] g-ink-1 outline-none"
                    />
                    <button
                      type="button"
                      aria-label="保存队列消息"
                      onClick={() => {
                        void updateQueuedPrompt(session.id, q.id, editingQueueText, {
                          images: editingQueueImages,
                          attachments: editingQueueAttachments,
                        });
                        setEditingQueueId(null);
                      }}
                      className="g-ghost min-w-[34px] min-h-[34px] px-2 text-[11px] g-cyan"
                    >
                      <IconCheck className="w-3 h-3" />
                    </button>
                  </div>
                  {(editingQueueImages.length > 0 || editingQueueAttachments.length > 0) && (
                    <div className="flex flex-wrap gap-1">
                      {editingQueueImages.map((img, ii) => (
                        <span
                          key={`qei-${ii}`}
                          className="px-1.5 py-0.5 rounded g-card text-[10px] font-mono g-ink-2 flex items-center gap-1"
                        >
                          <IconImage className="w-2.5 h-2.5 g-cyan" />
                          <span>{img.name || `图片#${ii + 1}`}</span>
                          <button
                            type="button"
                            aria-label={`移除队列图片 ${img.name || ii + 1}`}
                            onClick={() =>
                              setEditingQueueImages((prev) => prev.filter((_, idx) => idx !== ii))
                            }
                            className="min-w-[34px] min-h-[34px] text-rose-400"
                          >
                            ×
                          </button>
                        </span>
                      ))}
                      {editingQueueAttachments.map((att, ai) => (
                        <span
                          key={`qea-${ai}`}
                          className="px-1.5 py-0.5 rounded g-card text-[10px] font-mono g-ink-2 flex items-center gap-1"
                        >
                          <IconFile className="w-2.5 h-2.5 g-cyan" />
                          <span>{att.name}</span>
                          <button
                            type="button"
                            aria-label={`移除队列附件 ${att.name}`}
                            onClick={() =>
                              setEditingQueueAttachments((prev) => prev.filter((_, idx) => idx !== ai))
                            }
                            className="min-w-[34px] min-h-[34px] text-rose-400"
                          >
                            ×
                          </button>
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                <div className="flex items-center gap-1.5">
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="text-[12px] g-ink-1 truncate">
                      {q.text || '(仅图片/附件消息)'}
                    </div>
                    {((q.images && q.images.length > 0) || (q.attachments && q.attachments.length > 0)) && (
                      <div className="flex flex-wrap gap-1">
                        {(q.images || []).map((img, ii) => (
                          <span
                            key={`qi-${ii}`}
                            className="px-1.5 py-0.5 rounded bg-[var(--g-glass-card)] text-[9.5px] font-mono g-cyan flex items-center gap-1"
                          >
                            <IconImage className="w-2.5 h-2.5" />
                            <span>{img.name || `图片#${ii + 1}`}</span>
                          </span>
                        ))}
                        {(q.attachments || []).map((att, ai) => (
                          <span
                            key={`qa-${ai}`}
                            className="px-1.5 py-0.5 rounded bg-[var(--g-glass-card)] text-[9.5px] font-mono g-ink-2 flex items-center gap-1"
                          >
                            <IconFile className="w-2.5 h-2.5 g-cyan" />
                            <span className="truncate max-w-[96px]">{att.name}</span>
                          </span>
                        ))}
                      </div>
                    )}
                  </div>

                  {queuedMessages.length > 1 && (
                    <div className="flex items-center gap-0.5 shrink-0">
                      <button
                        type="button"
                        disabled={qIdx === 0}
                        aria-label="队列上移"
                        onClick={() => void handleMoveQueueItem(q.id, 'up')}
                        className="g-ghost min-w-[34px] min-h-[34px] text-[10px] font-mono disabled:opacity-30"
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        disabled={qIdx === queuedMessages.length - 1}
                        aria-label="队列下移"
                        onClick={() => void handleMoveQueueItem(q.id, 'down')}
                        className="g-ghost min-w-[34px] min-h-[34px] text-[10px] font-mono disabled:opacity-30"
                      >
                        ↓
                      </button>
                    </div>
                  )}

                  <button
                    type="button"
                    title="插队引导当前运行回合 (DSH Steer)"
                    onClick={() => void steerQueuedPrompt(session.id, q.id)}
                    className="g-ghost min-h-[34px] px-2 text-[10px] font-mono g-ochre shrink-0"
                  >
                    引导
                  </button>
                  <button
                    type="button"
                    title="立即发送"
                    onClick={() => void sendQueuedNow(session.id, q.id)}
                    className="g-ghost min-h-[34px] px-2 text-[10px] font-mono g-cyan shrink-0"
                  >
                    立即发
                  </button>
                  <button
                    type="button"
                    title="编辑队列消息"
                    onClick={() => {
                      setEditingQueueId(q.id);
                      setEditingQueueText(q.text);
                      setEditingQueueImages(q.images || []);
                      setEditingQueueAttachments(q.attachments || []);
                    }}
                    aria-label="编辑队列消息"
                    className="g-ghost min-w-[34px] min-h-[34px] flex items-center justify-center g-ink-3 shrink-0"
                  >
                    <IconEdit className="w-3 h-3" />
                  </button>
                  <button
                    type="button"
                    title="移除队列消息"
                    onClick={() => void deleteQueuedPrompt(session.id, q.id)}
                    aria-label="移除队列消息"
                    className="g-ghost min-w-[34px] min-h-[34px] flex items-center justify-center text-rose-400 shrink-0"
                  >
                    <IconTrash className="w-3 h-3" />
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Voice Active / Interim / Transcribing / Error Strip (with inline dictation language selector) */}
      {(listening || interimText || transcribing || speechError) && (
        <div className="mb-1.5 px-2.5 py-1.5 g-card r-sm border border-[var(--g-cyan-ring)] flex items-center justify-between gap-2 text-[11.5px]">
          <div className="flex items-center gap-1.5 min-w-0 flex-1">
            {listening && <span className="g-live-dot shrink-0" />}
            <span className={speechError ? 'text-rose-400 truncate' : 'g-cyan truncate'}>
              {speechError
                ? `语音听写失败: ${speechError}`
                : transcribing
                  ? '正在转写语音片段...'
                  : interimText
                    ? `正在听写: ${interimText}`
                    : '正在聆听语音输入...'}
            </span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <select
              aria-label="听写语言"
              value={prefs.dictationLang}
              onChange={(e) =>
                updatePrefs({
                  dictationLang: e.target.value as 'auto' | 'zh-CN' | 'en-US' | 'ja-JP',
                })
              }
              className="no-ios-zoom min-h-[34px] px-2 r-xs bg-[var(--g-glass-card-2)] border g-rule text-[10.5px] font-mono g-ink-2 outline-none shrink-0"
            >
              <option value="auto">Auto</option>
              <option value="zh-CN">中文</option>
              <option value="en-US">EN</option>
              <option value="ja-JP">日本語</option>
            </select>
            {listening && (
              <button
                type="button"
                onClick={handleToggleVoice}
                className="g-ghost px-2 min-h-[34px] text-[10.5px] font-mono text-rose-400 shrink-0"
              >
                停止
              </button>
            )}
            {speechError && (
              <button
                type="button"
                onClick={handleToggleVoice}
                className="g-ghost px-2 min-h-[34px] text-[11px] font-mono g-cyan shrink-0"
              >
                重试
              </button>
            )}
          </div>
        </div>
      )}

      {/* @ Mention Autocomplete Popup (All 10 Categories + #L10-20 Line Ranges) */}
      {showMentionPopup && (
        <div className="absolute left-0 right-0 bottom-full mb-1.5 g-sheet border g-rule-2 rounded-[14px] overflow-hidden max-h-68 flex flex-col anim-sheet z-30">
          <div className="px-3 py-1.5 border-b g-rule flex items-center justify-between text-[10px] font-mono g-ink-3">
            <span className="flex items-center gap-1.5">
              <span className="prts-inv">@</span>
              <span>
                引用上下文 (#L10-20 行号支持
                <span className="hidden sm:inline"> · Tab 补全</span>) · {mentionOptions.length}
              </span>
            </span>
            <button
              type="button"
              aria-label="关闭提及面板"
              onClick={() => {
                setMentionForced(false);
                setMentionDismissed(true);
              }}
              className="g-ghost min-w-[34px] min-h-[34px] rounded-lg flex items-center justify-center"
            >
              <IconClose className="w-3.5 h-3.5" />
            </button>
          </div>
          <div className="px-2.5 py-1 border-b g-rule flex items-center gap-1 overflow-x-auto no-scrollbar">
            {MENTION_CATEGORIES.map((cat) => (
              <button
                key={cat.id}
                type="button"
                onClick={() => setMentionCategory(cat.id)}
                className={`min-h-[34px] px-2.5 rounded-full text-[10.5px] font-mono shrink-0 border ${
                  mentionCategory === cat.id
                    ? 'border-[var(--g-cyan-ring)] bg-[var(--g-cyan-soft)] g-cyan font-semibold'
                    : 'border-transparent g-ink-3'
                }`}
              >
                {cat.label}
              </button>
            ))}
          </div>
          <div className="overflow-y-auto phone-scroll divide-y divide-[var(--g-rule)]">
            {mentionOptions.length === 0 ? (
              <div className="px-3 py-3 text-[12px] g-ink-3 text-center">未找到匹配的上下文引用项</div>
            ) : (
              mentionOptions.map((item, idx) => {
                const effKind = item.extendedKind || item.kind;
                return (
                  <button
                    key={`${effKind}:${item.value}:${idx}`}
                    type="button"
                    onClick={() => handleSelectMention(item)}
                    className={`w-full px-3 py-2 text-left flex items-center gap-2 transition ${
                      idx === mentionIndex ? 'g-card-2' : 'hover:bg-[var(--g-hover)]'
                    }`}
                  >
                    {renderMentionIcon(item)}
                    <span className="text-[12.5px] font-medium g-ink-1 truncate flex-1">{item.label}</span>
                    <span className="text-[10px] font-mono g-ink-4 truncate max-w-[160px] shrink-0">
                      {effKind.toUpperCase()}
                      {item.detail ? ` · ${item.detail}` : ''}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}

      {/* Slash Command Autocomplete Popup (supports Stacked Commands, Tab completion & inputHint) */}
      {showSlashPopup && (
        <div className="absolute left-0 right-0 bottom-full mb-1.5 g-sheet border g-rule-2 rounded-[14px] overflow-hidden max-h-60 flex flex-col anim-sheet z-30">
          <div className="px-3 py-1.5 border-b g-rule flex items-center justify-between text-[10px] font-mono g-ink-3">
            <span className="flex items-center gap-1.5">
              <span className="prts-inv">CMD</span>
              <span>
                斜杠指令 · {filteredCommands.length}
                {slashMatch && slashMatch.stackedCommands.length > 0 ? (
                  ` (已叠加: ${slashMatch.stackedCommands.join(' ')})`
                ) : (
                  <span className="hidden sm:inline"> · Tab 补全</span>
                )}
              </span>
            </span>
            <button
              type="button"
              aria-label="关闭斜杠指令面板"
              onClick={() => {
                setSlashOpen(false);
                if (slashQuery !== null) setSlashDismissedQuery(slashQuery);
              }}
              className="g-ghost min-w-[34px] min-h-[34px] rounded-lg flex items-center justify-center"
            >
              <IconClose className="w-3.5 h-3.5" />
            </button>
          </div>
          <div className="overflow-y-auto phone-scroll divide-y divide-[var(--g-rule)]">
            {filteredCommands.map((cmd, idx) => (
              <button
                key={cmd.name}
                type="button"
                onClick={() => handleSelectCommand(cmd)}
                className={`w-full px-3 py-2 text-left flex items-center gap-2 transition ${
                  idx === slashIndex ? 'g-card-2' : 'hover:bg-[var(--g-hover)]'
                }`}
              >
                <span className="font-mono text-[12px] font-semibold g-cyan shrink-0">{cmd.name}</span>
                {cmd.inputHint && (
                  <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[var(--g-glass-card)] g-ink-3 shrink-0">
                    {cmd.inputHint}
                  </span>
                )}
                <span className="text-[11.5px] g-ink-2 truncate flex-1">{cmd.description}</span>
                <span className="text-[9.5px] font-mono g-ink-4 uppercase shrink-0">
                  {cmd.pluginName || cmd.source}
                </span>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Floating Rounded Composer Card */}
      <div
        className="g-float-card rounded-[18px] overflow-hidden"
        style={
          bashCmd
            ? { borderColor: 'var(--g-green)', boxShadow: '0 0 14px var(--g-green-soft)' }
            : undefined
        }
      >
        {/* Inline Bash Mode / Slash inputHint Banner */}
        {(bashCmd || (!showSlashPopup && activeHintCommand)) && (
          <div className="px-3.5 pt-2 flex items-center justify-between text-[10.5px] font-mono">
            {bashCmd ? (
              <span className="flex items-center gap-1.5" style={{ color: 'var(--g-green)' }}>
                <span className="px-1.5 py-0.5 rounded bg-[var(--g-green-soft)] font-bold">! BASH</span>
                <span className="truncate">将在工作区终端直接执行: {bashCmd}</span>
              </span>
            ) : activeHintCommand ? (
              <span className="g-ink-3 truncate">
                <span className="g-cyan font-semibold">{activeHintCommand.name}</span> 参数提示:{' '}
                <code>{activeHintCommand.inputHint}</code> — {activeHintCommand.description}
              </span>
            ) : null}
          </div>
        )}

        {/* Image, Multimodal File, MCP Resource Context & Folded Pasted Text Chips Strip */}
        {(images.length > 0 ||
          attachments.length > 0 ||
          pastedChips.length > 0 ||
          pendingMcpContexts.length > 0) && (
          <div className="px-3 pt-2.5 flex items-center gap-2 overflow-x-auto no-scrollbar">
            {images.map((img, i) => (
              <div key={`img-${i}`} className="relative w-12 h-12 shrink-0 rounded-lg overflow-hidden border g-rule-2 g-card">
                <img
                  src={img.data ? `data:${img.mimeType};base64,${img.data}` : img.url || ''}
                  alt={img.name || `img-${i + 1}`}
                  className="w-full h-full object-cover"
                />
                <button
                  type="button"
                  onClick={() => setImages((prev) => prev.filter((_, idx) => idx !== i))}
                  className="absolute top-0 right-0 min-w-[34px] min-h-[34px] bg-black/80 text-white flex items-center justify-center"
                  title="移除图片"
                  aria-label="移除图片"
                >
                  <IconClose className="w-3 h-3" />
                </button>
              </div>
            ))}

            {attachments.map((att, i) => (
              <div
                key={`att-${i}`}
                className="h-9 px-2.5 shrink-0 rounded-lg border g-rule-2 g-card flex items-center gap-1.5 text-[11px] font-mono g-ink-1"
              >
                <IconFile className="w-3.5 h-3.5 g-cyan shrink-0" />
                <span className="max-w-[120px] truncate">{att.name}</span>
                <button
                  type="button"
                  onClick={() => setAttachments((prev) => prev.filter((_, idx) => idx !== i))}
                  aria-label={`移除附件 ${att.name}`}
                  className="g-ink-3 hover:text-rose-400 min-w-[34px] min-h-[34px] flex items-center justify-center"
                >
                  <IconClose className="w-3 h-3" />
                </button>
              </div>
            ))}

            {pastedChips.map((chip) => {
              const label = formatPastedChipPlaceholder(chip);
              return (
                <div
                  key={chip.id}
                  title={chip.text.slice(0, 240)}
                  className="h-8 px-2.5 shrink-0 rounded-lg border border-[var(--g-cyan-ring)] g-card-2 flex items-center gap-1.5 text-[10.5px] font-mono g-cyan"
                >
                  <span>{label}</span>
                  <button
                    type="button"
                    aria-label={`移除粘贴文本 #${chip.index}`}
                    onClick={() => {
                      setPastedChips((prev) => prev.filter((c) => c.id !== chip.id));
                      setText((prev) => prev.split(label).join('').trim());
                    }}
                    className="g-ink-3 hover:text-rose-400 min-w-[34px] min-h-[34px] flex items-center justify-center"
                  >
                    <IconClose className="w-3 h-3" />
                  </button>
                </div>
              );
            })}

            {pendingMcpContexts.map((ctx) => (
              <div
                key={`${ctx.serverName}:${ctx.uri || ctx.title}`}
                className="h-8 px-2.5 shrink-0 rounded-lg border g-rule-2 g-card flex items-center gap-1.5 text-[10.5px] font-mono g-cyan"
              >
                <IconPlugins className="w-3 h-3 shrink-0" />
                <span className="max-w-[120px] truncate">{ctx.title || `${ctx.serverName} context`}</span>
                <button
                  type="button"
                  aria-label={`移除 MCP 上下文 ${ctx.title || ctx.serverName}`}
                  onClick={() => removeMcpContext(ctx.uri || '')}
                  className="g-ink-3 hover:text-rose-400 min-w-[34px] min-h-[34px] flex items-center justify-center"
                >
                  <IconClose className="w-3 h-3" />
                </button>
              </div>
            ))}
          </div>
        )}

        {/* Row 1: Clean Borderless Input */}
        <div className="px-3.5 pt-2.5 pb-1">
          <textarea
            ref={textareaRef}
            rows={1}
            value={text}
            disabled={!canInteract}
            onChange={(e) => {
              setText(e.target.value);
              setCursorPos(e.target.selectionStart ?? e.target.value.length);
              setSlashDismissedQuery(null);
              setMentionDismissed(false);
            }}
            onPaste={handlePaste}
            onClick={(e) => setCursorPos((e.target as HTMLTextAreaElement).selectionStart ?? text.length)}
            onKeyUp={(e) => setCursorPos((e.target as HTMLTextAreaElement).selectionStart ?? text.length)}
            onKeyDown={(e) => {
              // Ctrl+M toggles voice dictation (CHAT-17)
              if ((e.key === 'm' || e.key === 'M') && e.ctrlKey && !e.metaKey && !e.altKey) {
                e.preventDefault();
                e.stopPropagation();
                handleToggleVoice();
                return;
              }

              // Alt+M (Option+M) sends using opposite of Queued Messages strategy (CHAT-16)
              if ((e.key === 'm' || e.key === 'M' || e.code === 'KeyM') && e.altKey && !e.ctrlKey && !e.metaKey) {
                e.preventDefault();
                void handleSubmit({ invertQueueStrategy: true });
                return;
              }

              if (showMentionPopup && mentionOptions.length > 0) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setMentionIndex((i) => (i + 1) % mentionOptions.length);
                  return;
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setMentionIndex((i) => (i - 1 + mentionOptions.length) % mentionOptions.length);
                  return;
                }
                if ((e.key === 'Enter' && !e.shiftKey) || (e.key === 'Tab' && !e.shiftKey)) {
                  e.preventDefault();
                  handleSelectMention(mentionOptions[mentionIndex]);
                  return;
                }
                if (e.key === 'Escape') {
                  e.preventDefault();
                  setMentionForced(false);
                  setMentionDismissed(true);
                  return;
                }
              }

              if (showSlashPopup && filteredCommands.length > 0) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setSlashIndex((i) => (i + 1) % filteredCommands.length);
                  return;
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setSlashIndex((i) => (i - 1 + filteredCommands.length) % filteredCommands.length);
                  return;
                }
                if ((e.key === 'Enter' && !e.shiftKey) || (e.key === 'Tab' && !e.shiftKey)) {
                  e.preventDefault();
                  handleSelectCommand(filteredCommands[slashIndex]);
                  return;
                }
                if (e.key === 'Escape') {
                  e.preventDefault();
                  setSlashOpen(false);
                  if (slashQuery !== null) setSlashDismissedQuery(slashQuery);
                  return;
                }
              }

              // Up-arrow recall into empty composer from queue or last user prompt (CHAT-16)
              if (e.key === 'ArrowUp' && !text && images.length === 0 && attachments.length === 0 && session) {
                if (queuedMessages.length > 0) {
                  e.preventDefault();
                  const lastQueued = queuedMessages[queuedMessages.length - 1];
                  void deleteQueuedPrompt(session.id, lastQueued.id);
                  setText(lastQueued.text);
                  setCursorPos(lastQueued.text.length);
                  if (lastQueued.images?.length) setImages(lastQueued.images);
                  if (lastQueued.attachments?.length) setAttachments(lastQueued.attachments);
                  return;
                }
                const lastUserMsg = [...session.messages].reverse().find((m) => m.role === 'user' && m.text);
                if (lastUserMsg?.text) {
                  e.preventDefault();
                  setText(lastUserMsg.text);
                  setCursorPos(lastUserMsg.text.length);
                  return;
                }
              }

              const isTouchDevice = typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches;
              if (
                shouldSendOnKeyDown({
                  key: e.key,
                  shiftKey: e.shiftKey,
                  metaKey: e.metaKey,
                  ctrlKey: e.ctrlKey,
                  isComposing: e.nativeEvent.isComposing,
                  isTouchDevice,
                  shortcut: settings.sendMessageShortcut,
                  enterToSendOnMobile: settings.enterToSendOnMobile,
                })
              ) {
                e.preventDefault();
                void handleSubmit();
              }
            }}
            placeholder={
              disabled
                ? '离线：当前无法连接服务端或主机，恢复连接后可继续输入...'
                : !canInteract
                  ? '正在连接服务端...'
                : canQueueWhileRunning
                  ? '运行中：输入将加入待发送队列...'
                  : '发问，@ 引用文件#L10-20/Agent/MCP/Diff，/ 指令，! 执行终端命令...'
            }
            className="w-full min-h-[30px] max-h-[136px] py-0.5 bg-transparent border-0 text-[14.5px] leading-[1.45] g-ink-1 placeholder:text-[var(--g-ink-3)] outline-none resize-none phone-scroll disabled:opacity-50"
          />
        </div>

        {/* Row 2: V2 v1-dedup PRTS single-row toolbar (@ / 📎 [Model] [Mode] ○17% 🎤 ↑) */}
        <div className="px-2.5 pb-2 pt-0.5 flex items-center justify-between gap-1 relative">
          <div className="flex items-center gap-0.5 min-w-0 flex-1 overflow-x-auto no-scrollbar">
            <button
              type="button"
              onClick={() => {
                setMentionDismissed(false);
                setSlashOpen(false);
                setAttachMenuOpen(false);
                setMentionForced((v) => !v);
              }}
              disabled={!canInteract}
              title="引用文件、会话、Agent、MCP 或 Diff (@)"
              aria-label="引用文件或会话"
              className={`g-ghost min-w-[34px] min-h-[34px] rounded-full flex items-center justify-center shrink-0 ${
                showMentionPopup ? 'g-cyan' : 'g-ink-2'
              } disabled:opacity-40`}
            >
              <IconAt />
            </button>

            <button
              type="button"
              onClick={() => {
                setSlashDismissedQuery(null);
                setMentionForced(false);
                setAttachMenuOpen(false);
                setSlashOpen((v) => !v);
              }}
              disabled={!canInteract}
              title="斜杠指令"
              aria-label="斜杠指令"
              className={`g-ghost min-w-[34px] min-h-[34px] rounded-full flex items-center justify-center shrink-0 ${
                showSlashPopup ? 'g-cyan' : 'g-ink-2'
              } disabled:opacity-40`}
            >
              <IconSlash />
            </button>

            {/* Hidden File Inputs for Merged Attach Menu */}
            <input
              ref={imageInputRef}
              type="file"
              accept="image/*"
              multiple
              className="hidden"
              onChange={handleImageChange}
            />
            <input
              ref={cameraInputRef}
              type="file"
              accept="image/*,video/*"
              capture="environment"
              className="hidden"
              onChange={handleDocChange}
            />
            <input
              ref={docInputRef}
              type="file"
              accept="image/*,audio/*,video/*,application/pdf,text/*,.txt,.md,.json,.csv,.pdf,.mp3,.wav,.m4a,.mp4,.mov,.webm,.ts,.tsx,.js,.jsx,.py,.go,.rs,.swift,.yaml,.yml,.toml,.sh,.sql,.log,.zip"
              multiple
              className="hidden"
              onChange={handleDocChange}
            />

            {/* Merged Attach Button (相册 / 拍照 / 文件) */}
            <div ref={attachBtnRef} className="relative shrink-0">
              <button
                type="button"
                onClick={() => {
                  setSlashOpen(false);
                  setMentionForced(false);
                  setAttachMenuOpen((v) => !v);
                }}
                disabled={!canInteract}
                title="附加图片、拍照或文件 (最大 20 MB)"
                aria-label="附加图片或文件"
                aria-expanded={attachMenuOpen}
                className={`g-ghost min-w-[34px] min-h-[34px] rounded-full flex items-center justify-center relative shrink-0 ${
                  images.length > 0 || attachments.length > 0 || attachMenuOpen ? 'g-cyan' : 'g-ink-2'
                } disabled:opacity-40`}
              >
                <IconPaperclip />
                {images.length + attachments.length > 0 && (
                  <span className="absolute -top-0.5 -right-0.5 min-w-[13px] h-[13px] px-0.5 rounded-full bg-[var(--g-cyan)] text-[var(--g-cyan-ink)] text-[8.5px] font-mono font-bold flex items-center justify-center leading-none">
                    {images.length + attachments.length}
                  </span>
                )}
              </button>
            </div>

            {/* Mid-turn unlocked Model & Effort Pill (min-w-[72px] shrink-0 so it never crushes on 430px) */}
            <button
              type="button"
              onClick={onOpenModelSheet}
              disabled={Boolean(disabled)}
              aria-label="切换模型与思考强度"
              className="g-ghost min-h-[34px] px-2 rounded-full flex items-center gap-1 text-[11px] g-ink-2 min-w-[72px] max-w-[140px] sm:max-w-[200px] shrink-0 disabled:opacity-50"
            >
              <IconCpu className="w-[11px] h-[11px] g-cyan shrink-0" />
              <span className="truncate font-medium g-ink-1">
                {displayedEffort ? compactModelBase : compactModel}
              </span>
              {displayedEffort && (
                <span className="text-[10px] g-ink-3 shrink-0">{formatThoughtLevelLabel(displayedEffort)}</span>
              )}
              <IconChevDown className="w-[10px] h-[10px] g-ink-3 shrink-0" />
            </button>

            {/* DSH-native Plan / Permission status pill (opens Model & Presets sheet) */}
            <button
              type="button"
              onClick={onOpenModelSheet}
              disabled={!canInteract}
              aria-label={`查看 DSH 计划模式与权限预设（当前：${dshStatusLabel}）`}
              title={`DSH 计划模式 / 权限预设: ${dshStatusLabel}`}
              style={
                planActive
                  ? { color: 'var(--g-cyan)', borderColor: 'var(--g-cyan-ring)' }
                  : { borderColor: 'var(--g-rule-2)' }
              }
              className="g-ghost min-h-[34px] px-2 rounded-full border flex items-center gap-1 text-[10px] font-mono font-semibold shrink-0 max-w-[150px] disabled:opacity-50"
            >
              <span className="truncate">{dshStatusLabel}</span>
            </button>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            {/* Context Window Usage Indicator with cachedWriteTokens, Threshold & 1-tap /compact */}
            <ContextUsagePopover
              usage={session?.usage}
              enabled={settings.contextUsageIndicatorEnabled !== false}
              autoCompactThreshold={settings.autoCompactThreshold}
              externalOpen={contextPopoverOpen}
              onExternalOpenChange={setContextPopoverOpen}
              onCompactSession={
                session
                  ? () => {
                      if (onCompactSession) onCompactSession();
                      else void onSend('/compact', [], []);
                    }
                  : undefined
              }
              onOpenSettingsQuota={() => setScreen('settings')}
            />

            <button
              type="button"
              onClick={handleToggleVoice}
              disabled={!canInteract || transcribing}
              title="语音输入 (Ctrl+M)"
              aria-label="语音输入"
              className={`g-ghost min-w-[34px] min-h-[34px] rounded-full flex items-center justify-center shrink-0 ${
                listening ? 'text-rose-400 animate-pulse' : transcribing ? 'g-cyan animate-pulse' : 'g-ink-2'
              } disabled:opacity-40`}
            >
              <IconMic />
            </button>

            {isRunning && (
              <button
                type="button"
                onClick={() => void onCancel()}
                title="中断执行"
                aria-label="中断执行"
                className="g-press min-w-[36px] min-h-[36px] rounded-full text-white flex items-center justify-center shrink-0"
                style={{
                  background: 'var(--g-red)',
                  boxShadow: '0 0 10px rgba(244,63,94,0.4)',
                }}
              >
                <IconStop />
              </button>
            )}

            {(!isRunning || hasPayload) && (
              <button
                type="button"
                onClick={() => void handleSubmit()}
                disabled={!canInteract || sending || !hasPayload}
                title={canQueueWhileRunning ? '加入发送队列' : '发送'}
                aria-label="发送"
                className="g-press min-w-[36px] min-h-[36px] rounded-full flex items-center justify-center shrink-0 transition disabled:opacity-35"
                style={{
                  background: !canInteract || !hasPayload ? 'var(--g-glass-card-2)' : 'var(--g-cyan)',
                  color: !canInteract || !hasPayload ? 'var(--g-ink-2)' : 'var(--g-cyan-ink)',
                }}
              >
                <IconSend />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Lightweight PRTS Attach Mini-Menu (outside overflow-hidden card so it floats cleanly above 📎) */}
      {attachMenuOpen && (
        <div
          ref={attachMenuRef}
          className="absolute left-12 bottom-12 z-40 g-sheet border g-rule-2 r-sm p-1 shadow-2xl min-w-[144px] anim-fade"
        >
          <button
            type="button"
            onClick={() => {
              setAttachMenuOpen(false);
              imageInputRef.current?.click();
            }}
            className="w-full px-2.5 py-1.5 r-xs text-left text-[12px] font-mono g-ink-1 hover:bg-[var(--g-hover)] flex items-center gap-2"
          >
            <IconImage className="w-3.5 h-3.5 g-cyan shrink-0" />
            <span>相册图片</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setAttachMenuOpen(false);
              cameraInputRef.current?.click();
            }}
            className="w-full px-2.5 py-1.5 r-xs text-left text-[12px] font-mono g-ink-1 hover:bg-[var(--g-hover)] flex items-center gap-2"
          >
            <IconSpark className="w-3.5 h-3.5 g-cyan shrink-0" />
            <span>拍照 / 录像</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setAttachMenuOpen(false);
              docInputRef.current?.click();
            }}
            className="w-full px-2.5 py-1.5 r-xs text-left text-[12px] font-mono g-ink-1 hover:bg-[var(--g-hover)] flex items-center gap-2"
          >
            <IconFile className="w-3.5 h-3.5 g-cyan shrink-0" />
            <span>本地文件</span>
          </button>
        </div>
      )}
      </div>
    </div>
  );
};
