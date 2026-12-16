import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { useAppStore, useIsDesktop } from '../store';
import {
  buildMediaUrl,
  compressImageFile,
  copyToClipboard,
  extractConversationTurns,
  extractLastCodeBlock,
  formatCompactModelLabel,
  formatElapsedSeconds,
  formatLocalizedMessageTime,
  formatReviewCommentsPrompt,
  readFileAsAttachment,
  stripMarkdownToPlainText,
  synthesizeApprovalDiff,
  workspaceBaseName,
} from '../utils';
import type {
  ApprovalRequest,
  ArtifactRef,
  ChatMessage,
  FileAttachment,
  ImageAttachment,
  TurnErrorNotice,
  UnifiedSession,
} from '../types';
import { A2UICard } from './A2UICard';
import { AskQuestionCard } from './AskQuestionCard';
import { AuxPaneContent } from './AuxPaneSheet';
import { Composer } from './Composer';
import {
  CortexStepList,
  resolveExtendedStepKind,
  SourcesCitationList,
  WordDiffViewer,
} from './CortexStepCard';
import { MarkdownBlock } from './MarkdownBlock';
import { SideQuestionPanel } from './SideQuestionPanel';
import { TurnNavigatorBar, TurnRail } from './TurnNavigatorBar';
import { ResponsiveSheet } from './ui/ResponsiveSheet';
import {
  IconAgy,
  IconArchive,
  IconArrowDown,
  IconAt,
  IconCheck,
  IconChevDown,
  IconChevRight,
  IconClose,
  IconCopy,
  IconDownload,
  IconEdit,
  IconFile,
  IconFork,
  IconGit,
  IconGlobe,
  IconImage,
  IconLayers,
  IconList,
  IconMessage,
  IconMore,
  IconPaperclip,
  IconPin,
  IconPlay,
  IconPlus,
  IconQr,
  IconRestart,
  IconSend,
  IconSidebar,
  IconSpark,
  IconSplit,
  IconThumbDown,
  IconThumbUp,
  IconTrash,
  IconUndo,
  IconVolume,
} from './Icons';

interface UserPromptBlockProps {
  message: ChatMessage;
  turnNumber: number;
  hostId: string;
  serverUrl: string;
  token: string;
  isHighlighted?: boolean;
  onCopy: (text: string) => void;
  onEditResend: (
    messageId: string,
    text: string,
    extra?: { images?: ImageAttachment[]; attachments?: FileAttachment[] },
  ) => Promise<void>;
  onForkFromHere: (turnIndex: number) => void;
  onRevertToHere: (turnIndex: number, promptText: string, cleared?: boolean) => void;
}

const UserPromptBlock: React.FC<UserPromptBlockProps> = ({
  message,
  turnNumber,
  hostId,
  serverUrl,
  token,
  isHighlighted,
  onCopy,
  onEditResend,
  onForkFromHere,
  onRevertToHere,
}) => {
  const isLong = (message.text || '').length > 130 || (message.text || '').split('\n').length > 3;
  const [expanded, setExpanded] = useState(!isLong);
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState(message.text || '');
  const [editImages, setEditImages] = useState<ImageAttachment[]>(message.images || []);
  const [editAttachments, setEditAttachments] = useState<FileAttachment[]>(message.attachments || []);
  const editFileRef = useRef<HTMLInputElement | null>(null);

  const timeLabel = useMemo(() => formatLocalizedMessageTime(message), [message]);

  useEffect(() => {
    if (!lightboxSrc) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        setLightboxSrc(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [lightboxSrc]);

  const handleAddEditFiles = async (ev: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(ev.target.files || []);
    ev.target.value = '';
    for (const f of files) {
      if (f.type.startsWith('image/')) {
        const img = await compressImageFile(f);
        setEditImages((prev) => [...prev, img]);
      } else {
        const att = await readFileAsAttachment(f);
        setEditAttachments((prev) => [...prev, att]);
      }
    }
  };

  return (
    <div
      id={`msg-${message.id}`}
      data-turn-index={turnNumber}
      className={`g-card prts-corner-tri r-sm px-3 py-2.5 relative overflow-hidden ${
        isHighlighted ? 'ring-1 ring-[var(--g-cyan)]' : ''
      }`}
      style={{ borderLeft: '2px solid var(--g-cyan)' }}
    >
      <div className="flex items-center justify-between gap-2 mb-1">
        <div className="flex items-center gap-1.5">
          <span className="prts-inv">REQ</span>
          <span className="text-[10px] font-mono g-ink-3 tabular-nums">TURN {turnNumber}</span>
          {message.editedAt && <span className="text-[9.5px] font-mono g-ink-4">已编辑</span>}
          {message.cleared && (
            <span className="text-[9.5px] font-mono px-1 rounded bg-[var(--g-glass-card-2)] g-ink-4">
              CLEARED
            </span>
          )}
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            title="复制提示词"
            aria-label="复制提示词"
            onClick={() => onCopy(message.text || '')}
            className="g-ghost min-w-[34px] min-h-[34px] flex items-center justify-center g-ink-3"
          >
            <IconCopy className="w-3 h-3" />
          </button>
          <button
            type="button"
            title="编辑提示词与附件并重发"
            aria-label="编辑并重发"
            onClick={() => {
              setEditDraft(message.text || '');
              setEditImages(message.images || []);
              setEditAttachments(message.attachments || []);
              setEditing((v) => !v);
            }}
            className="g-ghost min-w-[34px] min-h-[34px] flex items-center justify-center g-ink-3"
          >
            <IconEdit className="w-3 h-3" />
          </button>
          <button
            type="button"
            title="从此轮 Fork"
            aria-label="从此轮 Fork"
            onClick={() => onForkFromHere(turnNumber)}
            className="g-ghost min-w-[34px] min-h-[34px] flex items-center justify-center g-ink-3"
          >
            <IconFork className="w-3 h-3" />
          </button>
          <button
            type="button"
            title={message.cleared ? '该步骤已被压缩清理，无法回退到此' : '回退到此轮'}
            aria-label="回退到此轮"
            onClick={() => onRevertToHere(turnNumber, message.text || '', message.cleared)}
            className={`g-ghost min-w-[34px] min-h-[34px] flex items-center justify-center ${
              message.cleared ? 'opacity-35' : 'g-ink-3'
            }`}
          >
            <IconUndo className="w-3 h-3" />
          </button>
          {timeLabel && <span className="text-[10px] font-mono g-ink-4 tabular-nums ml-0.5">{timeLabel}</span>}
        </div>
      </div>

      {!editing && message.images && message.images.length > 0 && (
        <div className="flex flex-wrap gap-1.5 mb-2">
          {message.images.map((img, i) => {
            const src = img.data
              ? `data:${img.mimeType};base64,${img.data}`
              : img.url
                ? img.url
                : img.path
                  ? buildMediaUrl(serverUrl, token, hostId, img.path)
                  : '';
            if (!src) return null;
            return (
              <button
                key={i}
                type="button"
                onClick={() => setLightboxSrc(src)}
                aria-label="放大查看图片"
                className="p-0 border-0 bg-transparent cursor-pointer"
              >
                <img
                  src={src}
                  alt={img.name || `upload-${i + 1}`}
                  className="w-16 h-16 object-cover r-sm border g-rule-2"
                />
              </button>
            );
          })}
        </div>
      )}

      {!editing && message.attachments && message.attachments.length > 0 && (
        <div className="flex flex-wrap gap-1.5 mb-2">
          {message.attachments.map((att, i) => (
            <span
              key={i}
              className="px-2 py-0.5 r-xs g-card-2 border g-rule text-[10.5px] font-mono g-ink-2 flex items-center gap-1"
            >
              <IconFile className="w-3 h-3 g-cyan" />
              <span>{att.name}</span>
            </span>
          ))}
        </div>
      )}

      {lightboxSrc && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="图片预览"
          onClick={() => setLightboxSrc(null)}
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/85 anim-fade"
        >
          <img
            src={lightboxSrc}
            alt="preview"
            className="max-w-full max-h-[85dvh] object-contain r-sm border g-rule-2"
          />
          <button
            type="button"
            aria-label="关闭图片预览"
            onClick={(e) => {
              e.stopPropagation();
              setLightboxSrc(null);
            }}
            className="absolute top-4 right-4 min-w-[38px] min-h-[38px] rounded-full bg-black/65 text-white flex items-center justify-center border border-white/25"
          >
            <IconClose className="w-4 h-4" />
          </button>
        </div>
      )}

      {editing ? (
        <div className="space-y-2 mt-1">
          <textarea
            rows={3}
            value={editDraft}
            onChange={(e) => setEditDraft(e.target.value)}
            className="w-full p-2 rounded-lg bg-[var(--g-glass-card-2)] border g-rule-2 text-[13px] g-ink-1 outline-none resize-none"
          />

          {/* Attachment editing on resend (CHAT-09) */}
          {(editImages.length > 0 || editAttachments.length > 0) && (
            <div className="flex flex-wrap gap-1.5">
              {editImages.map((img, i) => (
                <span
                  key={`ei-${i}`}
                  className="px-2 py-0.5 r-xs g-card border g-rule text-[10.5px] font-mono g-ink-1 flex items-center gap-1"
                >
                  <IconImage className="w-3 h-3 g-cyan" />
                  <span className="truncate max-w-[100px]">{img.name || `图片 #${i + 1}`}</span>
                  <button
                    type="button"
                    aria-label={`移除图片 ${img.name || `图片 #${i + 1}`}`}
                    onClick={() => setEditImages((prev) => prev.filter((_, idx) => idx !== i))}
                    className="min-w-[34px] min-h-[34px] text-rose-400"
                  >
                    ×
                  </button>
                </span>
              ))}
              {editAttachments.map((att, i) => (
                <span
                  key={`ea-${i}`}
                  className="px-2 py-0.5 r-xs g-card border g-rule text-[10.5px] font-mono g-ink-1 flex items-center gap-1"
                >
                  <IconFile className="w-3 h-3 g-cyan" />
                  <span className="truncate max-w-[110px]">{att.name}</span>
                  <button
                    type="button"
                    aria-label={`移除附件 ${att.name}`}
                    onClick={() => setEditAttachments((prev) => prev.filter((_, idx) => idx !== i))}
                    className="min-w-[34px] min-h-[34px] text-rose-400"
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}

          <div className="flex items-center justify-between gap-1.5">
            <div>
              <input
                ref={editFileRef}
                type="file"
                multiple
                className="hidden"
                onChange={(e) => void handleAddEditFiles(e)}
              />
              <button
                type="button"
                onClick={() => editFileRef.current?.click()}
                className="g-ghost min-h-[34px] px-2 text-[11px] font-mono g-cyan flex items-center gap-1"
              >
                <IconPaperclip className="w-3 h-3" />
                <span>添加图片/附件</span>
              </button>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setEditing(false)}
                className="g-ghost min-h-[34px] px-2.5 text-[11.5px] g-ink-3"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => {
                  setEditing(false);
                  void onEditResend(message.id, editDraft, {
                    images: editImages,
                    attachments: editAttachments,
                  });
                }}
                className="g-cta min-h-[34px] px-3 text-[11.5px]"
              >
                保存并重发
              </button>
            </div>
          </div>
        </div>
      ) : (
        message.text && (
          <div className="relative">
            <div
              className={`text-[13px] leading-[1.6] g-ink-1 whitespace-pre-wrap break-words select-text ${
                expanded ? '' : 'max-h-[62px] overflow-hidden'
              }`}
            >
              {message.text}
            </div>
            {isLong && !expanded && (
              <div
                className="pointer-events-none absolute left-0 right-0 bottom-0 h-5"
                style={{ background: 'var(--g-fade-mask)' }}
              />
            )}
          </div>
        )
      )}

      {isLong && !editing && (
        <div className="mt-1.5 pt-1 border-t g-rule flex items-center justify-end">
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="text-[11px] g-cyan font-medium leading-none py-0.5"
          >
            {expanded ? '收起' : '展开全文'}
          </button>
        </div>
      )}
    </div>
  );
};

/** DSH Turn Error Recovery Card: retry, switch model, check provider credentials or open settings. */
const TurnErrorActionCard: React.FC<{
  notice: TurnErrorNotice;
  onSwitchModel: () => void;
  onRetry?: () => void;
  onOpenSettings: () => void;
}> = ({ notice, onSwitchModel, onRetry, onOpenSettings }) => {
  const isAuth = notice.kind === 'auth_required';
  const isAccessDenied = notice.kind === 'suspension_403';
  const isQuota = notice.kind === 'quota_billing_403' || notice.kind === 'wallet_empty';

  const borderColor = isAuth || isAccessDenied ? 'var(--g-red)' : isQuota ? 'var(--g-ochre)' : 'var(--g-rule-2)';
  const tagLabel = isAuth
    ? 'AUTH REQUIRED'
    : isAccessDenied
      ? 'ACCESS DENIED'
      : isQuota
        ? 'QUOTA / BILLING'
        : 'TURN ERROR';

  return (
    <div
      data-testid={`turn-error-${notice.kind}`}
      className="g-card r-sm p-3 space-y-2 border"
      style={{ borderColor }}
    >
      <div className="flex items-center justify-between gap-2">
        <span
          className="text-[10px] font-mono font-bold px-1.5 py-0.5 rounded"
          style={{
            color: borderColor,
            background: isAuth || isAccessDenied ? 'var(--g-red-soft)' : isQuota ? 'var(--g-ochre-soft)' : 'var(--g-glass-card-2)',
          }}
        >
          {tagLabel}
        </span>
        {notice.code && <span className="text-[10px] font-mono g-ink-4">Code: {notice.code}</span>}
      </div>

      <div className="text-[13px] font-semibold g-ink-1">{notice.title}</div>
      <div className="text-[12px] g-ink-2 leading-relaxed whitespace-pre-wrap">{notice.message}</div>

      <div className="flex flex-wrap items-center gap-1.5 pt-1">
        {onRetry && notice.canRetry !== false && (
          <button
            type="button"
            onClick={onRetry}
            className="g-cta min-h-[36px] px-3 text-[11.5px] font-medium flex items-center gap-1"
          >
            <IconRestart className="w-3 h-3" />
            <span>重试本轮</span>
          </button>
        )}
        {(notice.canSwitchModel || isQuota) && (
          <button
            type="button"
            onClick={onSwitchModel}
            className="g-card g-press min-h-[36px] px-3 text-[11.5px] font-mono g-cyan"
          >
            切换模型
          </button>
        )}
        <button
          type="button"
          onClick={onOpenSettings}
          className="g-card g-press min-h-[36px] px-3 text-[11.5px] font-mono g-ink-1"
        >
          {isAuth ? '检查提供方凭据' : '打开账号与模型设置'}
        </button>
      </div>
    </div>
  );
};

/** Secondary Split-View Conversation Pane for Wide Screens (CHAT-10) */
const SecondarySplitChatPane: React.FC<{
  session: UnifiedSession;
  serverUrl: string;
  token: string;
  verbosity?: 'low' | 'medium' | 'high';
  showThinking?: boolean;
  onSend: (text: string) => Promise<void>;
  onPromotePrimary: () => void;
  onClose: () => void;
}> = ({
  session,
  serverUrl,
  token,
  verbosity,
  showThinking,
  onSend,
  onPromotePrimary,
  onClose,
}) => {
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);

  const handleSub = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft.trim() || sending) return;
    const msg = draft.trim();
    setDraft('');
    setSending(true);
    try {
      await onSend(msg);
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="flex flex-col flex-1 min-h-0 min-w-0 border-t md:border-t-0 md:border-l g-rule g-sheet overflow-hidden">
      <div className="px-3 h-9 border-b g-rule g-chrome flex items-center justify-between gap-2 shrink-0">
        <button
          type="button"
          onClick={onPromotePrimary}
          title="点击切换为主视图焦点"
          className="min-w-0 flex-1 text-left flex items-center gap-1.5"
        >
          <span className="prts-inv">SPLIT</span>
          <span className="text-[12.5px] font-semibold g-ink-1 truncate">{session.title}</span>
          <span className="text-[10.5px] font-mono g-cyan shrink-0">
            {formatCompactModelLabel(session.model)}
          </span>
        </button>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={onPromotePrimary}
            className="g-ghost px-2 min-h-[34px] text-[10.5px] font-mono g-cyan"
          >
            设为主屏
          </button>
          <button
            type="button"
            aria-label="关闭分屏视图"
            onClick={onClose}
            className="g-ghost min-w-[34px] min-h-[34px] flex items-center justify-center g-ink-3"
          >
            <IconClose className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto phone-scroll p-3 space-y-3">
        {session.messages.map((m) =>
          m.role === 'user' ? (
            <div key={m.id} className="g-card r-sm p-2.5 border-l-2 border-l-[var(--g-cyan)] text-[12.5px] g-ink-1">
              {m.text}
            </div>
          ) : (
            <div key={m.id} className="space-y-1.5 pl-2 border-l g-rule">
              <CortexStepList
                message={m}
                sessionId={session.id}
                hostId={session.hostId}
                serverUrl={serverUrl}
                token={token}
                defaultOpen={false}
                verbosity={verbosity}
                showThinking={showThinking}
              />
              {m.text && (
                <MarkdownBlock
                  text={m.text}
                  hostId={session.hostId}
                  serverUrl={serverUrl}
                  token={token}
                />
              )}
            </div>
          ),
        )}
      </div>

      <form onSubmit={(e) => void handleSub(e)} className="p-2 border-t g-rule flex items-center gap-1.5 shrink-0">
        <input
          type="text"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={`发送到 ${session.title}...`}
          className="flex-1 h-8 px-2.5 rounded-lg bg-[var(--g-glass-card)] border g-rule text-[12.5px] g-ink-1 outline-none"
        />
        <button
          type="submit"
          disabled={sending || !draft.trim()}
          className="g-cta h-8 px-3 text-[11.5px] font-medium flex items-center gap-1 disabled:opacity-40"
        >
          <IconSend className="w-3 h-3" />
          <span>发送</span>
        </button>
      </form>
    </div>
  );
};

export const ChatScreen: React.FC = () => {
  const {
    conn,
    wsStatus,
    hosts,
    hostStates,
    hostFilter,
    sessions,
    groups,
    models,
    modelsByHost,
    swarmBySession,
    activeSession,
    splitSession,
    splitSessionId,
    setSplitSessionId,
    splitDirection,
    setSplitDirection,
    focusedApprovalId,
    approvalDrafts,
    updateApprovalDraft,
    reviewComments,
    clearReviewComments,
    pendingApprovals,
    slashCommands,
    settings,
    prefs,
    updatePrefs,
    sidebarCollapsed,
    toggleSidebarCollapsed,
    draftModel,
    draftThoughtLevel,
    draftMode,
    setScreen,
    setDrawerOpen,
    setOverlay,
    openAuxPane,
    selectSession,
    refreshSwarm,
    loadOlderMessages,
    exportSession,
    sendPrompt,
    quickStartPrompt,
    askSideQuestion,
    cancelSession,
    resolveApproval,
    submitAskQuestion,
    submitFeedback,
    retryMessage,
    editMessage,
    updateSession,
    deleteSession,
    forkSession,
    mutateGoal,
    insertIntoComposer,
    showToast,
  } = useAppStore();

  const isDesktop = useIsDesktop();

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const autoScrollRef = useRef(true);
  const scrollMemoryRef = useRef<Record<string, number>>({});
  const [showJumpBottom, setShowJumpBottom] = useState(false);
  const [unreadDelta, setUnreadDelta] = useState(0);
  const prevMsgCountRef = useRef(0);
  const [gitChangedCount, setGitChangedCount] = useState<number>(0);
  const [streamElapsed, setStreamElapsed] = useState<number>(0);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [copyMenuMsgId, setCopyMenuMsgId] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameText, setRenameText] = useState('');
  const [renameTagsDraft, setRenameTagsDraft] = useState('');
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [planExpanded, setPlanExpanded] = useState(false);
  const [planShowAll, setPlanShowAll] = useState(false);
  const [completedPlanOpen, setCompletedPlanOpen] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  const [navInitialTab, setNavInitialTab] = useState<'turns' | 'search'>('turns');
  const [navFocusNonce, setNavFocusNonce] = useState(0);
  const [activeVisibleTurn, setActiveVisibleTurn] = useState<number>(1);
  const [highlightedMsgId, setHighlightedMsgId] = useState<string | null>(null);
  const [sideOpen, setSideOpen] = useState(false);
  const [sideQuote, setSideQuote] = useState('');
  const [sideAnchorMsgId, setSideAnchorMsgId] = useState<string | undefined>(undefined);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [feedbackModalMsgId, setFeedbackModalMsgId] = useState<string | null>(null);
  const [feedbackReasons, setFeedbackReasons] = useState<string[]>([]);
  const [feedbackComment, setFeedbackComment] = useState('');

  // Fork Options Sheet state (CHAT-07)
  const [forkModalOpen, setForkModalOpen] = useState(false);
  const [forkScope, setForkScope] = useState<'all' | 'digest' | 'turn'>('all');
  const [forkTurnIdx, setForkTurnIdx] = useState<number>(1);
  const [forkTitle, setForkTitle] = useState('');
  const [forkModel, setForkModel] = useState('');
  const [forkWorktree, setForkWorktree] = useState(false);
  const [forkBranch, setForkBranch] = useState('');

  // Rewind Confirmation Modal state (CHAT-08)
  const [rewindModal, setRewindModal] = useState<{
    turnIndex: number;
    promptText: string;
  } | null>(null);
  const [rewindMode, setRewindMode] = useState<'chat_only' | 'chat_and_files'>('chat_only');

  // Split picker modal state (CHAT-10)
  const [splitPickerOpen, setSplitPickerOpen] = useState(false);

  // DSH Goal Modal state
  const [goalModalOpen, setGoalModalOpen] = useState(false);
  const [goalObjectiveDraft, setGoalObjectiveDraft] = useState('');
  const [goalMaxRoundsDraft, setGoalMaxRoundsDraft] = useState('10');

  // Floating text-selection Quote | /btw toolbar state (CHAT-29)
  const [selectionFloating, setSelectionFloating] = useState<{
    text: string;
    messageId?: string;
  } | null>(null);

  const [speakingMsgId, setSpeakingMsgId] = useState<string | null>(null);
  const swipeStart = useRef<{ x: number; y: number } | null>(null);

  const isRunning = activeSession?.status === 'running';
  const hostState = activeSession ? hostStates[activeSession.hostId] : null;
  const hostOnline = hostState?.reachability !== 'offline';
  const isOnline =
    wsStatus === 'connected' &&
    (activeSession
      ? hostState?.reachability !== 'offline'
      : hosts.some((h) => hostStates[h.id]?.reachability !== 'offline'));
  const preferredQuickHost = useMemo(
    () =>
      (hostFilter !== 'all' ? hosts.find((h) => h.id === hostFilter) : null) ||
      (settings.defaultHostId ? hosts.find((h) => h.id === settings.defaultHostId) : null) ||
      hosts.find((h) => hostStates[h.id]?.reachability === 'online') ||
      hosts[0] ||
      null,
    [hostFilter, hosts, hostStates, settings.defaultHostId],
  );
  const preferredQuickWorkspace = preferredQuickHost?.defaultWorkspaces?.[0] || '~';
  const hostModels = useMemo(
    () =>
      activeSession?.hostId && modelsByHost[activeSession.hostId]?.length
        ? modelsByHost[activeSession.hostId]
        : models,
    [activeSession?.hostId, modelsByHost, models],
  );

  const turns = useMemo(
    () => extractConversationTurns(activeSession?.messages || []),
    [activeSession?.messages],
  );

  const currentApprovals = useMemo(
    () =>
      pendingApprovals.filter(
        (a) => a.state === 'pending' && activeSession && a.sessionId === activeSession.id,
      ),
    [pendingApprovals, activeSession],
  );
  const otherApprovals = useMemo(
    () =>
      pendingApprovals.filter(
        (a) => a.state === 'pending' && (!activeSession || a.sessionId !== activeSession.id),
      ),
    [pendingApprovals, activeSession],
  );

  // Active Swarm detection (CHAT-25)
  const activeSwarm = activeSession ? swarmBySession[activeSession.id] || null : null;
  const hasSwarmActivity = useMemo(() => {
    if (!activeSession) return false;
    if (activeSession.hasSwarm || activeSwarm?.active) return true;
    return activeSession.messages.some((m) =>
      (m.tools || []).some((t) => resolveExtendedStepKind(t) === 'swarm'),
    );
  }, [activeSession, activeSwarm]);

  useEffect(() => {
    if (activeSession?.id && hasSwarmActivity && !activeSwarm) {
      void refreshSwarm(activeSession.id);
    }
  }, [activeSession?.id, hasSwarmActivity, activeSwarm, refreshSwarm]);

  useEffect(() => {
    if (!isRunning) {
      setStreamElapsed(0);
      return;
    }
    const t0 = performance.now();
    const timer = window.setInterval(() => {
      setStreamElapsed((performance.now() - t0) / 1000);
    }, 100);
    return () => window.clearInterval(timer);
  }, [isRunning, activeSession?.id]);

  useEffect(() => {
    if (!activeSession?.hostId || !activeSession?.workspace) {
      setGitChangedCount(0);
      return;
    }
    let cancelled = false;
    api
      .gitStatus(activeSession.hostId, activeSession.workspace)
      .then((res) => {
        if (!cancelled) setGitChangedCount(res.isRepo ? res.files.length : 0);
      })
      .catch(() => {
        if (!cancelled) setGitChangedCount(0);
      });
    return () => {
      cancelled = true;
    };
  }, [activeSession?.id, activeSession?.hostId, activeSession?.workspace, activeSession?.status]);

  const messagesKey = useMemo(() => {
    const msgs = activeSession?.messages || [];
    const last = msgs[msgs.length - 1];
    return `${activeSession?.id || ''}:${msgs.length}:${last?.text?.length || 0}:${last?.thinking?.length || 0}:${last?.tools?.length || 0}:${last?.a2uiCards?.length || 0}`;
  }, [activeSession?.id, activeSession?.messages]);

  useEffect(() => {
    const count = activeSession?.messages?.length || 0;
    const el = scrollRef.current;
    if (!el || !autoScrollRef.current) {
      if (count > prevMsgCountRef.current && showJumpBottom) {
        setUnreadDelta((d) => d + (count - prevMsgCountRef.current));
      }
      prevMsgCountRef.current = count;
      return;
    }
    prevMsgCountRef.current = count;
    el.scrollTop = el.scrollHeight;
  }, [messagesKey, isRunning, currentApprovals.length, showJumpBottom]);

  // Restore scroll offset per session or scroll to bottom on initial load (CHAT-10)
  useEffect(() => {
    const sid = activeSession?.id;
    setShowJumpBottom(false);
    setUnreadDelta(0);
    setPlanExpanded(false);
    setPlanShowAll(false);
    setCompletedPlanOpen(false);
    setCopyMenuMsgId(null);
    prevMsgCountRef.current = activeSession?.messages?.length || 0;
    const el = scrollRef.current;
    if (el && sid) {
      const savedTop = scrollMemoryRef.current[sid];
      window.requestAnimationFrame(() => {
        if (typeof savedTop === 'number' && savedTop > 0) {
          el.scrollTop = savedTop;
          const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
          autoScrollRef.current = dist < 72;
          setShowJumpBottom(dist >= 72);
        } else {
          autoScrollRef.current = true;
          el.scrollTop = el.scrollHeight;
        }
      });
    }
  }, [activeSession?.id]);

  // Dismiss the copy-options dropdown on outside tap or Escape.
  useEffect(() => {
    if (!copyMenuMsgId) return;
    const onPointerDown = (ev: MouseEvent) => {
      const target = ev.target as Element | null;
      if (target?.closest?.('[data-copy-menu], [data-copy-menu-trigger]')) return;
      setCopyMenuMsgId(null);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setCopyMenuMsgId(null);
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [copyMenuMsgId]);

  // Escape dismisses whichever custom ChatScreen modal is open.
  useEffect(() => {
    if (
      !confirmDeleteOpen &&
      !forkModalOpen &&
      !rewindModal &&
      !splitPickerOpen &&
      !feedbackModalMsgId &&
      !goalModalOpen &&
      !renameOpen
    ) {
      return;
    }
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape') return;
      ev.preventDefault();
      if (renameOpen) setRenameOpen(false);
      else if (goalModalOpen) setGoalModalOpen(false);
      else if (feedbackModalMsgId) setFeedbackModalMsgId(null);
      else if (splitPickerOpen) setSplitPickerOpen(false);
      else if (rewindModal) setRewindModal(null);
      else if (forkModalOpen) setForkModalOpen(false);
      else if (confirmDeleteOpen) setConfirmDeleteOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    confirmDeleteOpen,
    forkModalOpen,
    rewindModal,
    splitPickerOpen,
    feedbackModalMsgId,
    goalModalOpen,
    renameOpen,
  ]);

  // Track text selection inside message stream for floating Quote | /btw toolbar (CHAT-29)
  useEffect(() => {
    const updateSelection = () => {
      const sel = window.getSelection?.();
      const raw = sel?.toString().trim() || '';
      if (!raw || raw.length < 3 || !scrollRef.current || !sel?.anchorNode) {
        setSelectionFloating(null);
        return;
      }
      if (!scrollRef.current.contains(sel.anchorNode)) {
        setSelectionFloating(null);
        return;
      }
      const anchorEl =
        sel.anchorNode instanceof HTMLElement ? sel.anchorNode : sel.anchorNode.parentElement;
      const msgBox = anchorEl?.closest('[id^="msg-"]') as HTMLElement | null;
      const msgId = msgBox?.id ? msgBox.id.replace(/^msg-/, '') : undefined;
      setSelectionFloating({ text: raw.slice(0, 1200), messageId: msgId });
    };

    document.addEventListener('selectionchange', updateSelection);
    return () => document.removeEventListener('selectionchange', updateSelection);
  }, []);

  const jumpToMessage = useCallback((messageId: string) => {
    const node = document.getElementById(`msg-${messageId}`);
    if (node) {
      node.scrollIntoView({ behavior: 'smooth', block: 'center' });
      setHighlightedMsgId(messageId);
      window.setTimeout(() => setHighlightedMsgId(null), 1800);
    }
  }, []);

  const openNavBar = useCallback((tab: 'turns' | 'search') => {
    setNavInitialTab(tab);
    setNavOpen(true);
    setNavFocusNonce((n) => n + 1);
  }, []);

  // Subscribe to global agy:find-in-chat (Cmd/Ctrl+F) & agy:jump-turn ([ / ]) events
  useEffect(() => {
    const onFindInChat = () => {
      if (!activeSession) return;
      openNavBar('search');
    };
    const onJumpTurn = (ev: Event) => {
      if (turns.length === 0) return;
      const dir = (ev as CustomEvent<{ direction?: 'prev' | 'next' }>).detail?.direction;
      if (dir !== 'prev' && dir !== 'next') return;
      const curIdx = Math.max(
        0,
        turns.findIndex((t) => t.turnIndex === activeVisibleTurn),
      );
      const nextIdx =
        dir === 'prev'
          ? Math.max(0, curIdx - 1)
          : Math.min(turns.length - 1, curIdx + 1);
      const dest = turns[nextIdx];
      if (dest) {
        setActiveVisibleTurn(dest.turnIndex);
        jumpToMessage(dest.userMessageId);
      }
    };
    window.addEventListener('agy:find-in-chat', onFindInChat);
    window.addEventListener('agy:jump-turn', onJumpTurn);
    return () => {
      window.removeEventListener('agy:find-in-chat', onFindInChat);
      window.removeEventListener('agy:jump-turn', onJumpTurn);
    };
  }, [activeSession, turns, activeVisibleTurn, jumpToMessage, openNavBar]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    if (activeSession?.id) {
      scrollMemoryRef.current[activeSession.id] = el.scrollTop;
    }
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceFromBottom < 72;
    autoScrollRef.current = nearBottom;
    setShowJumpBottom(!nearBottom);
    if (nearBottom) setUnreadDelta(0);

    // Compute active visible turn for TurnBadge & TurnRail (CHAT-10)
    const nodes = el.querySelectorAll<HTMLElement>('[data-turn-index]');
    const containerTop = el.getBoundingClientRect().top;
    let currentTurn = 1;
    nodes.forEach((node) => {
      const rect = node.getBoundingClientRect();
      const tIdx = Number(node.getAttribute('data-turn-index') || '1');
      if (rect.top <= containerTop + 36) {
        currentTurn = tIdx;
      }
    });
    setActiveVisibleTurn(currentTurn);
  };

  const scrollToBottom = () => {
    const el = scrollRef.current;
    if (!el) return;
    autoScrollRef.current = true;
    setShowJumpBottom(false);
    setUnreadDelta(0);
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  };

  const handleA2UIAction = useCallback(
    (promptText: string) => {
      if (!activeSession) return;
      void sendPrompt(activeSession.id, promptText);
    },
    [activeSession, sendPrompt],
  );

  const handleCopyReply = async (
    msgId: string,
    rawText: string,
    mode: 'markdown' | 'plain' | 'code' = 'markdown',
  ) => {
    setCopyMenuMsgId(null);
    let out = rawText || '';
    if (mode === 'plain') out = stripMarkdownToPlainText(out);
    else if (mode === 'code') {
      const lastCode = extractLastCodeBlock(out);
      if (!lastCode) {
        showToast('该回复中未找到代码块', 'warning');
        return;
      }
      out = lastCode;
    }
    const ok = await copyToClipboard(out);
    if (ok) {
      setCopiedId(msgId);
      showToast(mode === 'code' ? '已复制最后代码块' : mode === 'plain' ? '已复制纯文本' : '已复制 Markdown');
      window.setTimeout(() => setCopiedId(null), 1400);
    }
  };

  const handleSpeakText = (msg: ChatMessage) => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
      showToast('当前浏览器不支持 TTS 语音播报', 'info');
      return;
    }
    if (speakingMsgId === msg.id) {
      window.speechSynthesis.cancel();
      setSpeakingMsgId(null);
      return;
    }
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance((msg.text || '').slice(0, 2000));
    utter.rate = prefs.ttsVoiceSpeed || 1.0;
    utter.onend = () => setSpeakingMsgId(null);
    utter.onerror = () => setSpeakingMsgId(null);
    setSpeakingMsgId(msg.id);
    window.speechSynthesis.speak(utter);
  };

  const handleLoadOlder = async () => {
    if (!activeSession || loadingOlder) return;
    setLoadingOlder(true);
    try {
      await loadOlderMessages(activeSession.id);
    } finally {
      setLoadingOlder(false);
    }
  };

  const openForkOptionsModal = (turnIndex?: number) => {
    if (!activeSession) return;
    setForkScope(turnIndex ? 'turn' : 'all');
    setForkTurnIdx(turnIndex || Math.max(1, turns.length));
    setForkTitle(`${activeSession.title} (Fork)`);
    setForkModel(activeSession.model || draftModel || '');
    setForkWorktree(false);
    setForkBranch('');
    setForkModalOpen(true);
  };

  const handleConfirmFork = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeSession) return;
    setForkModalOpen(false);
    await forkSession(activeSession.id, {
      title: forkTitle.trim() || undefined,
      model: forkModel || undefined,
      turnIndex: forkScope === 'turn' ? forkTurnIdx : undefined,
      contextMode: forkScope === 'digest' ? 'digest' : 'full',
      createWorktree: forkWorktree || undefined,
      worktreeBranch: forkWorktree && forkBranch.trim() ? forkBranch.trim() : undefined,
    });
  };

  const openRewindConfirmModal = (turnIndex: number, promptText: string, cleared?: boolean) => {
    if (cleared) {
      showToast("该步骤已被压缩清理，无法回退到此 (Cleared to save space, can't rewind here)", 'warning');
      return;
    }
    setRewindMode('chat_only');
    setRewindModal({ turnIndex, promptText });
  };

  const handleConfirmRewind = async () => {
    if (!activeSession || !rewindModal) return;
    const { turnIndex, promptText } = rewindModal;
    const revertFiles = rewindMode === 'chat_and_files';
    setRewindModal(null);
    try {
      const res = await api.revertToTurn(activeSession.id, turnIndex, revertFiles);
      showToast(`已回退到 Turn ${turnIndex}`);
      if (res?.session?.id) {
        await selectSession(res.session.id, false);
      }
      if (!revertFiles && promptText) {
        // Chat-only rewind succeeded: load the rewound prompt back into Composer to edit & resend.
        insertIntoComposer(promptText);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '回退失败', 'error');
    }
  };

  // Plan Mode Exit / Review Approval handler (CHAT-23)
  const handleApprovePlanAndProceed = async (artifactName?: string) => {
    if (!activeSession) return;
    const commentsPrompt = formatReviewCommentsPrompt(reviewComments);
    if (reviewComments.length > 0) {
      clearReviewComments();
    }
    const baseApproval = artifactName
      ? `Approved implementation plan (${artifactName}). Proceed with execution.`
      : 'Approved the plan. Exit plan mode and proceed with implementation.';
    const combined = commentsPrompt ? `${baseApproval}\n\n${commentsPrompt}` : baseApproval;
    await sendPrompt(activeSession.id, combined, undefined, undefined, { exitPlanMode: true });
  };

  const handleSubmitPlanRevisionComments = async () => {
    if (!activeSession) return;
    const commentsPrompt = formatReviewCommentsPrompt(reviewComments);
    if (reviewComments.length > 0) {
      clearReviewComments();
      await sendPrompt(
        activeSession.id,
        `Please revise the plan based on these review comments:\n\n${commentsPrompt}`,
      );
    } else {
      insertIntoComposer('请按以下修改意见调整当前计划：\n- ');
    }
  };

  const handleSaveGoal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeSession || !goalObjectiveDraft.trim()) return;
    const maxGoalRounds = Number.parseInt(goalMaxRoundsDraft, 10) || 10;
    const existing = activeSession.goal;
    const ok = await mutateGoal(activeSession.id, existing ? 'edit' : 'create', {
      objective: goalObjectiveDraft.trim(),
      maxGoalRounds,
      ...(existing ? { goalId: existing.id, revision: existing.revision } : {}),
    });
    if (ok) setGoalModalOpen(false);
  };

  // Plan stats & 7-step windowing + auto-hide logic (CHAT-22)
  const planSummary = useMemo(() => {
    const plan = activeSession?.plan || [];
    if (plan.length === 0) return null;
    const isStepDone = (st: string) => st === 'done' || st === 'completed';
    const doneCount = plan.filter((p) => isStepDone(p.status)).length;
    const skippedCount = plan.filter((p) => p.status === 'skipped').length;
    const failedCount = plan.filter((p) => p.status === 'failed').length;
    const activeIdx = plan.findIndex((p) => p.status === 'in_progress');
    const pendingIdx = plan.findIndex((p) => p.status === 'pending');
    const allFinished =
      doneCount + skippedCount === plan.length && failedCount === 0 && activeIdx === -1 && pendingIdx === -1;

    // 7-step windowing centered around active/pending step
    const centerIdx = activeIdx >= 0 ? activeIdx : pendingIdx >= 0 ? pendingIdx : Math.max(0, plan.length - 4);
    let winStart = 0;
    let winEnd = plan.length;
    if (!planShowAll && plan.length > 7) {
      winStart = Math.max(0, Math.min(centerIdx - 2, plan.length - 7));
      winEnd = Math.min(plan.length, winStart + 7);
    }

    return {
      plan,
      doneCount,
      skippedCount,
      failedCount,
      allFinished,
      activeStep: activeIdx >= 0 ? plan[activeIdx] : null,
      windowed: plan.slice(winStart, winEnd),
      earlierHidden: winStart,
      laterHidden: Math.max(0, plan.length - winEnd),
    };
  }, [activeSession?.plan, planShowAll]);

  // Gate Plan Review strictly on the real DSH planMode.awaitingReview state.
  const needsPlanReview = Boolean(
    activeSession && !isRunning && activeSession.planMode?.awaitingReview,
  );

  const liveLabel = useMemo(() => {
    if (activeSession?.focus) return activeSession.focus;
    const msgs = activeSession?.messages || [];
    const last = msgs[msgs.length - 1];
    const runningTool = last?.tools?.find((t) => t.status === 'running');
    if (runningTool) return `${runningTool.name}${runningTool.target ? ` · ${runningTool.target}` : ''}`;
    if (last?.thinking && !last?.text) return '正在深度思考推理...';
    return 'Agent 正在流式生成响应...';
  }, [activeSession?.focus, activeSession?.messages]);

  const widthClass =
    settings.conversationWidth === 'narrow'
      ? 'max-w-xl mx-auto w-full'
      : settings.conversationWidth === 'wide'
        ? 'max-w-4xl mx-auto w-full'
        : settings.conversationWidth === 'fill'
          ? 'w-full'
          : 'max-w-[840px] mx-auto w-full';

  const artifactBadgeCount = useMemo(() => {
    if (!activeSession) return 0;
    const names = new Set<string>();
    for (const m of activeSession.messages) {
      for (const a of m.artifacts || []) {
        if (a.userFacing !== false && a.metadata?.userFacing !== false) {
          names.add(a.relPath || a.name);
        }
      }
    }
    return names.size;
  }, [activeSession]);
  const auxBadgeCount = gitChangedCount > 0 ? gitChangedCount : artifactBadgeCount;
  const showMergedFocusPlanBar = Boolean(
    activeSession?.focus ||
      (planSummary && (!planSummary.allFinished || isRunning || completedPlanOpen)),
  );

  const fontSizeClass =
    settings.fontSize === 'sm' ? 'text-[13px]' : settings.fontSize === 'lg' ? 'text-[15.5px]' : '';

  const hasOlderMessages =
    Boolean(activeSession?.totalMessages && activeSession.totalMessages > activeSession.messages.length);

  let userTurnCounter = 0;

  return (
    <div
      className={`flex flex-1 min-h-0 w-full relative z-10 overflow-hidden ${
        splitSession && splitDirection === 'vertical' ? 'flex-col' : 'flex-row'
      }`}
    >
      <div
        className="flex flex-col flex-1 min-h-0 min-w-0 relative overflow-hidden"
        onTouchStart={(e) => {
          const t = e.touches[0];
          if (t && t.clientX >= 12 && t.clientX < 44) {
            swipeStart.current = { x: t.clientX, y: t.clientY };
          } else {
            swipeStart.current = null;
          }
        }}
        onTouchCancel={() => {
          swipeStart.current = null;
        }}
        onTouchEnd={(e) => {
          const st = swipeStart.current;
          const t = e.changedTouches[0];
          swipeStart.current = null;
          if (st && t && t.clientX - st.x > 55 && Math.abs(t.clientY - st.y) < 60) {
            setDrawerOpen(true);
          }
        }}
      >
        {/* Crisp Single-Row 46px PRTS Header (Mobile: 4 items; Desktop: inline quick triggers, zero Row 2) */}
        <header className="g-chrome-top border-b g-rule shrink-0 z-20 safe-top safe-x">
          <div className="px-2.5 sm:px-3 h-[46px] flex items-center gap-1.5 relative z-10">
            {!isDesktop ? (
              <button
                type="button"
                onClick={() => setDrawerOpen(true)}
                title="打开会话侧栏"
                aria-label="打开会话侧栏"
                className="g-ghost min-w-[36px] min-h-[36px] w-9 h-9 r-xs flex items-center justify-center relative shrink-0 g-ink-1"
              >
                <IconSidebar />
                {otherApprovals.length > 0 && (
                  <span
                    className="absolute top-1.5 right-1.5 w-1.5 h-1.5 rotate-45"
                    style={{ background: 'var(--g-ochre)', boxShadow: '0 0 6px var(--g-ochre)' }}
                  />
                )}
              </button>
            ) : sidebarCollapsed ? (
              <button
                type="button"
                onClick={() => toggleSidebarCollapsed()}
                title="展开会话侧栏"
                aria-label="展开会话侧栏"
                className="g-ghost min-w-[36px] min-h-[36px] w-9 h-9 r-xs flex items-center justify-center relative shrink-0 g-ink-1"
              >
                <IconSidebar />
                {otherApprovals.length > 0 && (
                  <span
                    className="absolute top-1.5 right-1.5 w-1.5 h-1.5 rotate-45"
                    style={{ background: 'var(--g-ochre)', boxShadow: '0 0 6px var(--g-ochre)' }}
                  />
                )}
              </button>
            ) : null}

            <button
              type="button"
              onClick={() => {
                if (!isDesktop) setDrawerOpen(true);
                else if (sidebarCollapsed) toggleSidebarCollapsed();
              }}
              aria-label="切换会话"
              className="flex-1 min-w-0 cursor-pointer select-none text-left bg-transparent border-0"
            >
              <div className="text-[14px] font-semibold tracking-[-0.01em] truncate g-ink-1 leading-tight">
                {activeSession?.title || 'ENDLINK 终端'}
              </div>
              <div className="flex items-center gap-1.5 text-[11px] g-ink-2 truncate mt-0.5 leading-tight">
                <span
                  className="w-1.5 h-1.5 rounded-full shrink-0"
                  style={{
                    background:
                      wsStatus === 'connected' && hostOnline
                        ? 'var(--g-green)'
                        : wsStatus === 'connecting'
                          ? 'var(--g-ochre)'
                          : 'var(--g-red)',
                    boxShadow: wsStatus === 'connected' && hostOnline ? '0 0 6px var(--g-green-soft)' : 'none',
                  }}
                />
                <span className="truncate">
                  {activeSession
                    ? `${activeSession.hostName} · ${workspaceBaseName(activeSession.workspace)}${
                        activeSession.additionalDirs?.length ? ` (+${activeSession.additionalDirs.length})` : ''
                      }`
                    : wsStatus === 'connected'
                      ? `${hosts.length} 台主机已就绪`
                      : '正在连接服务端...'}
                </span>
              </div>
            </button>

            {/* Desktop (>=1024px) Inline Quick Triggers */}
            {isDesktop && activeSession && (
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={() => (navOpen ? setNavOpen(false) : openNavBar('turns'))}
                  aria-label="对话导航与搜索"
                  className={`h-7 px-2 r-xs text-[11px] font-mono flex items-center gap-1 shrink-0 border ${
                    navOpen
                      ? 'g-card-2 g-cyan border-[var(--g-cyan-ring)]'
                      : 'border-transparent g-ink-3 hover:g-ink-1 hover:bg-[var(--g-hover)]'
                  }`}
                >
                  <IconList className="w-3 h-3" />
                  <span>轮次/查找</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    const sel = window.getSelection?.()?.toString().trim();
                    setSideQuote(sel || '');
                    setSideAnchorMsgId(undefined);
                    setSideOpen(true);
                  }}
                  aria-label="打开旁白追问 (/btw)"
                  className="h-7 px-2 r-xs text-[11px] font-mono g-ink-3 hover:g-cyan hover:bg-[var(--g-hover)] flex items-center gap-1 shrink-0"
                >
                  <IconMessage className="w-3 h-3" />
                  <span>
                    /btw
                    {(activeSession.sideQuestions?.length || 0) > 0
                      ? ` (${activeSession.sideQuestions?.length})`
                      : ''}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setGoalObjectiveDraft(activeSession.goal?.objective || '');
                    setGoalMaxRoundsDraft(String(activeSession.goal?.maxGoalRounds || 10));
                    setGoalModalOpen(true);
                  }}
                  aria-label="DSH 目标管理"
                  className={`h-7 px-2 r-xs text-[11px] font-mono hover:g-cyan hover:bg-[var(--g-hover)] shrink-0 ${
                    activeSession.goal?.phase === 'active' ? 'g-cyan font-semibold' : 'g-ink-3'
                  }`}
                >
                  {activeSession.goal ? `Goal (${activeSession.goal.round ?? 0}/${activeSession.goal.maxGoalRounds ?? '∞'})` : 'Goal'}
                </button>

                <button
                  type="button"
                  onClick={() => {
                    if (splitSessionId) {
                      setSplitSessionId(null);
                    } else {
                      setSplitPickerOpen(true);
                    }
                  }}
                  className={`h-7 px-2 r-xs text-[11px] font-mono flex items-center gap-1 shrink-0 ${
                    splitSessionId ? 'g-card-2 g-cyan' : 'g-ink-3 hover:g-cyan hover:bg-[var(--g-hover)]'
                  }`}
                >
                  <IconSplit className="w-3 h-3" />
                  <span>{splitSessionId ? '关闭分屏' : '分屏'}</span>
                </button>

                {splitSessionId && (
                  <button
                    type="button"
                    onClick={() =>
                      setSplitDirection(splitDirection === 'horizontal' ? 'vertical' : 'horizontal')
                    }
                    className="h-7 px-1.5 r-xs text-[10.5px] font-mono g-ink-3 hover:g-cyan hover:bg-[var(--g-hover)] shrink-0"
                  >
                    {splitDirection === 'horizontal' ? '上下' : '左右'}
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => setOverlay('overview')}
                  className="h-7 px-2 r-xs text-[11px] font-mono g-ink-3 hover:g-cyan hover:bg-[var(--g-hover)] shrink-0"
                >
                  概览
                </button>

                {planSummary?.allFinished && !isRunning && (
                  <button
                    type="button"
                    onClick={() => setCompletedPlanOpen((v) => !v)}
                    className="h-7 px-2 r-xs text-[10.5px] font-mono g-cyan bg-[var(--g-cyan-soft)] shrink-0"
                  >
                    ✓ {planSummary.doneCount}/{planSummary.plan.length}
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => updatePrefs({ auxDocked: !prefs.auxDocked })}
                  title="停靠/收起工作区 Aux 面板 (Files / Git / Terminal / Artifacts / Preview)"
                  aria-label="打开工作区辅助面板"
                  className={`h-7 px-2 r-xs text-[11px] font-mono flex items-center gap-1 shrink-0 border ${
                    prefs.auxDocked
                      ? 'g-card-2 g-cyan border-[var(--g-cyan-ring)]'
                      : 'border-[var(--g-rule-2)] g-ink-2 hover:g-cyan'
                  }`}
                >
                  <IconLayers className="w-3.5 h-3.5" />
                  <span>Aux</span>
                  {auxBadgeCount > 0 && (
                    <span className="text-[10px] g-cyan font-semibold tabular-nums">{auxBadgeCount}</span>
                  )}
                </button>
              </div>
            )}

            {/* Mobile (<1024px) Aux Workspace + Git/Artifact Badge */}
            {!isDesktop && activeSession && (
              <button
                type="button"
                onClick={() => openAuxPane(gitChangedCount > 0 ? 'git' : 'files')}
                title="工作区辅助面板 (Files / Git / Terminal / Artifacts / Preview)"
                aria-label="打开工作区辅助面板"
                className="g-ghost min-w-[36px] min-h-[36px] h-9 px-2 r-xs flex items-center justify-center gap-1 relative shrink-0 g-ink-2"
              >
                <IconLayers className={auxBadgeCount > 0 ? 'g-cyan' : 'g-ink-2'} />
                {auxBadgeCount > 0 && (
                  <span className="text-[10px] font-mono g-cyan font-semibold tabular-nums">
                    {auxBadgeCount}
                  </span>
                )}
              </button>
            )}

            {/* Session Tools & Actions Menu (...) */}
            {activeSession && (
              <button
                type="button"
                onClick={() => setMenuOpen(true)}
                title="会话工具箱与操作"
                aria-label="会话操作"
                className="g-ghost min-w-[36px] min-h-[36px] w-9 h-9 r-xs flex items-center justify-center shrink-0 g-ink-2"
              >
                <IconMore />
              </button>
            )}
          </div>
        </header>

        {/* Archived Session Restore Banner (CHAT-03) */}
        {activeSession?.archived && (
          <div className="safe-px-3 py-1.5 border-b g-rule g-card-2 flex items-center justify-between gap-2 shrink-0 z-10">
            <span className="text-[12px] font-mono g-ink-2">
              This chat is archived · 此会话处于已归档状态
            </span>
            <button
              type="button"
              onClick={() => void updateSession(activeSession.id, { archived: false })}
              className="g-cta h-7 px-3 text-[11px] font-medium shrink-0"
            >
              Restore (恢复)
            </button>
          </div>
        )}

        {/* Subagent Parent Breadcrumb & Fork Lineage Strip (CHAT-24, CHAT-07, VER-08) */}
        {activeSession && (activeSession.parentConversationId || (activeSession.lineage && activeSession.lineage.length > 0)) && (
          <div className="safe-px-3 py-1 border-b g-rule g-chrome flex items-center gap-1.5 overflow-x-auto no-scrollbar text-[11px] font-mono shrink-0 z-10">
            {activeSession.parentConversationId && (
              <button
                type="button"
                onClick={() => void selectSession(activeSession.parentConversationId!, true)}
                className="g-card px-2 min-h-[34px] r-xs g-cyan flex items-center gap-1 shrink-0"
              >
                <span>← 返回父会话</span>
              </button>
            )}
            {(activeSession.lineage || []).map((node) => (
              <button
                key={node.id}
                type="button"
                onClick={() => void selectSession(node.id, true)}
                className="px-2 min-h-[34px] r-xs g-card g-ink-2 hover:g-cyan shrink-0"
              >
                {node.title || node.rawId?.slice(0, 8) || '分支'}
                {node.turnIndex ? ` (T${node.turnIndex})` : ''}
              </button>
            ))}
            <button
              type="button"
              onClick={() => {
                insertIntoComposer(`@conversation:${activeSession.rawId || activeSession.id} `);
                showToast('已引用当前会话 ID');
              }}
              className="ml-auto g-ghost px-2 min-h-[34px] text-[10.5px] g-ink-3 flex items-center gap-1 shrink-0"
            >
              <IconAt className="w-3 h-3" />
              <span>引用 ID</span>
            </button>
          </div>
        )}

        {/* DSH Goal Lifecycle Banner */}
        {activeSession?.goal && (
          <div className="safe-px-3 py-1.5 border-b g-rule g-card-2 flex items-center justify-between gap-2 shrink-0 z-10">
            <div className="flex items-center gap-1.5 min-w-0 text-[11.5px] font-mono">
              <span className="prts-inv">
                GOAL · {activeSession.goal.phase.toUpperCase()}
              </span>
              <span className="g-ink-1 truncate">
                {activeSession.goal.objective}
              </span>
              <span className="g-ink-4 shrink-0">
                ({activeSession.goal.round ?? 0}/{activeSession.goal.maxGoalRounds ?? '∞'})
              </span>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              {activeSession.goal.phase === 'active' && activeSession.goal.armed !== false ? (
                <button
                  type="button"
                  onClick={() =>
                    void mutateGoal(activeSession.id, 'pause', {
                      goalId: activeSession.goal!.id,
                      revision: activeSession.goal!.revision,
                    })
                  }
                  className="g-card min-h-[34px] px-2 r-xs text-[10.5px] font-mono g-ink-2"
                >
                  暂停
                </button>
              ) : activeSession.goal.phase === 'paused' || activeSession.goal.armed === false ? (
                <button
                  type="button"
                  onClick={() =>
                    void mutateGoal(activeSession.id, 'resume', {
                      goalId: activeSession.goal!.id,
                      revision: activeSession.goal!.revision,
                    })
                  }
                  className="g-card min-h-[34px] px-2 r-xs text-[10.5px] font-mono g-cyan"
                >
                  恢复
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => {
                  setGoalObjectiveDraft(activeSession.goal?.objective || '');
                  setGoalMaxRoundsDraft(String(activeSession.goal?.maxGoalRounds || 10));
                  setGoalModalOpen(true);
                }}
                className="g-card min-h-[34px] px-2 r-xs text-[10.5px] font-mono g-cyan"
              >
                管理
              </button>
            </div>
          </div>
        )}

        {/* DSH Plan Mode Banner */}
        {activeSession?.planMode?.active && (
          <div className="safe-px-3 py-1 border-b g-rule g-card flex items-center justify-between gap-2 shrink-0 z-10 text-[11px] font-mono">
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="prts-native-tag">PLAN MODE</span>
              <span className="g-ink-2 truncate">
                {activeSession.planMode.awaitingReview
                  ? '方案已生成，等待评审与确认执行'
                  : '正在制定方案，仅只读分析不修改代码'}
              </span>
            </div>
            {activeSession.planMode.planMarkdown && (
              <button
                type="button"
                onClick={() => openAuxPane('artifacts')}
                className="g-cyan shrink-0"
              >
                查看制品
              </button>
            )}
          </div>
        )}

        {/* Merged Focus + Plan Progress Single Collapsible PRTS Bar (~30px, auto-hidden on soft keyboard via .kb-hide) */}
        {showMergedFocusPlanBar && (
          <div className="kb-hide safe-px-3 py-1 border-b g-rule shrink-0 z-10 g-chrome">
            <div className="max-w-[840px] mx-auto w-full">
              {planSummary ? (
                <button
                  type="button"
                  onClick={() => setPlanExpanded((v) => !v)}
                  aria-expanded={planExpanded}
                  className="w-full min-h-[26px] flex items-center justify-between gap-2 text-left"
                >
                  <div className="flex items-center gap-1.5 min-w-0 flex-1">
                    <span className="prts-inv shrink-0">
                      {activeSession?.focus ? 'FOCUS' : 'STEPS'}
                    </span>
                    <span className="text-[11.5px] font-mono g-cyan truncate">
                      {activeSession?.focus ||
                        planSummary.activeStep?.content ||
                        `执行步骤 (${planSummary.doneCount}/${planSummary.plan.length})`}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5 text-[10.5px] font-mono shrink-0">
                    <span className="px-1.5 py-0.5 r-xs bg-[var(--g-glass-card-2)] g-cyan tabular-nums flex items-center gap-1">
                      <span>
                        {planSummary.allFinished ? '✓ ' : ''}
                        {planSummary.doneCount}/{planSummary.plan.length}
                      </span>
                      <IconChevDown
                        className={`w-2.5 h-2.5 transition-transform ${planExpanded ? 'rotate-180' : ''}`}
                      />
                    </span>
                    {planSummary.failedCount > 0 && (
                      <span style={{ color: 'var(--g-red)' }}>✕{planSummary.failedCount}</span>
                    )}
                  </div>
                </button>
              ) : (
                <div className="min-h-[26px] flex items-center gap-2 text-[11.5px] font-mono">
                  <span className="prts-inv shrink-0">FOCUS</span>
                  <span className="g-cyan truncate flex-1">{activeSession?.focus}</span>
                </div>
              )}

              {planSummary && planExpanded && (
                <div className="mt-1.5 space-y-1 border-t g-rule pt-1.5 pb-0.5">
                  {planSummary.earlierHidden > 0 && (
                    <button
                      type="button"
                      onClick={() => setPlanShowAll(true)}
                      className="text-[10.5px] font-mono g-ink-4 hover:g-cyan"
                    >
                      ⋮ 展开前序 {planSummary.earlierHidden} 步
                    </button>
                  )}
                  {planSummary.windowed.map((step, i) => {
                    const isDone = step.status === 'completed' || step.status === 'done';
                    const isSkipped = step.status === 'skipped';
                    return (
                      <div key={step.id || i} className="flex items-start gap-2 text-[11.5px]">
                        <span className="font-mono text-[10.5px] shrink-0 mt-0.5">
                          {isDone
                            ? '✓'
                            : step.status === 'in_progress'
                              ? '▸'
                              : isSkipped
                                ? '↷'
                                : step.status === 'failed'
                                  ? '✕'
                                  : '○'}
                        </span>
                        <span
                          className={
                            isDone
                              ? 'g-ink-3 line-through'
                              : isSkipped
                                ? 'g-ink-4 italic'
                                : step.status === 'in_progress'
                                  ? 'g-cyan font-medium'
                                  : step.status === 'failed'
                                    ? 'text-rose-400'
                                    : 'g-ink-2'
                          }
                        >
                          {step.content}
                        </span>
                      </div>
                    );
                  })}
                  {planSummary.laterHidden > 0 && (
                    <button
                      type="button"
                      onClick={() => setPlanShowAll(true)}
                      className="text-[10.5px] font-mono g-ink-4 hover:g-cyan"
                    >
                      ⋮ 展开后续 {planSummary.laterHidden} 步
                    </button>
                  )}
                  {planShowAll && planSummary.plan.length > 7 && (
                    <button
                      type="button"
                      onClick={() => setPlanShowAll(false)}
                      className="text-[10.5px] font-mono g-cyan"
                    >
                      收起为 7 步窗口视图
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        )}

        {/* Main Message Stream */}
        <div className="flex-1 min-h-0 relative flex flex-col overflow-hidden">
          {/* Compact Non-Crushing Overlay Turn Navigator & Find in Conversation Bar */}
          {activeSession && (
            <TurnNavigatorBar
              messages={activeSession.messages}
              open={navOpen}
              activeTurnIndex={activeVisibleTurn}
              initialTab={navInitialTab}
              focusNonce={navFocusNonce}
              onClose={() => setNavOpen(false)}
              onJumpToMessage={jumpToMessage}
            />
          )}

          {/* Floating Text-Selection Quote | /btw Pill (CHAT-29) */}
          {selectionFloating && activeSession && (
            <div className="absolute top-2.5 left-1/2 -translate-x-1/2 z-30 g-sheet border border-[var(--g-cyan-ring)] rounded-full px-2.5 py-1 shadow-xl flex items-center gap-1.5 anim-fade">
              <button
                type="button"
                onClick={() => {
                  const quoted = selectionFloating.text
                    .split('\n')
                    .map((l) => `> ${l}`)
                    .join('\n');
                  insertIntoComposer(`${quoted}\n\n`);
                  window.getSelection?.()?.removeAllRanges();
                  setSelectionFloating(null);
                  showToast('已引用选中文本');
                }}
                className="g-ghost min-h-[34px] px-2 rounded-full text-[11px] font-mono g-ink-1 flex items-center gap-1"
              >
                <span>❝ 引用</span>
              </button>
              <span className="w-px h-3.5 bg-[var(--g-rule-2)]" />
              <button
                type="button"
                onClick={() => {
                  setSideQuote(selectionFloating.text);
                  setSideAnchorMsgId(selectionFloating.messageId);
                  setSideOpen(true);
                  window.getSelection?.()?.removeAllRanges();
                  setSelectionFloating(null);
                }}
                className="g-ghost min-h-[34px] px-2 rounded-full text-[11px] font-mono g-cyan font-semibold flex items-center gap-1"
              >
                <IconMessage className="w-3 h-3" />
                <span>Ask /btw</span>
              </button>
            </div>
          )}

          {/* Right-Edge Visual Conversation Turn Rail (CHAT-10) */}
          {activeSession && (
            <TurnRail
              messages={activeSession.messages}
              activeTurnIndex={activeVisibleTurn}
              onJumpToMessage={jumpToMessage}
            />
          )}

          <div
            ref={scrollRef}
            onScroll={handleScroll}
            className={`flex-1 overflow-y-auto phone-scroll safe-px-4 pt-3.5 pb-6 relative ${fontSizeClass}`}
          >
            <div className={`${widthClass} space-y-4`}>
              {!activeSession ? (
                <div className="h-full flex flex-col items-center justify-center text-center px-5 py-12 space-y-4">
                  <div className="g-card prts-corner-tri p-5 r-sm max-w-xs w-full space-y-3">
                    <div className="flex items-center justify-center gap-2 g-cyan">
                      <IconAgy className="w-6 h-6" />
                      <span className="prts-inv">ENDLINK</span>
                    </div>
                    <div className="text-[13px] g-ink-2 leading-relaxed">
                      从左侧抽屉选择工作区会话，或直接在下方发起新对话。
                    </div>
                    <div className="flex gap-2 pt-1">
                      <button
                        type="button"
                        onClick={() => setOverlay('new-session')}
                        className="g-cta flex-1 h-9 text-[12px] font-medium flex items-center justify-center gap-1.5"
                      >
                        <IconPlus />
                        <span>新建会话</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setOverlay('qr')}
                        className="g-card g-press h-9 px-3 text-[12px] g-ink-1 flex items-center justify-center gap-1.5"
                      >
                        <IconQr />
                        <span>扫码</span>
                      </button>
                    </div>
                  </div>
                </div>
              ) : (
                <>
                  {/* Load Older Messages Button */}
                  {hasOlderMessages && (
                    <div className="flex justify-center">
                      <button
                        type="button"
                        disabled={loadingOlder}
                        aria-label="加载更早消息"
                        onClick={() => void handleLoadOlder()}
                        className="g-card g-press h-8 px-3.5 rounded-full text-[11.5px] font-mono g-cyan"
                      >
                        {loadingOlder
                          ? '正在加载历史消息...'
                          : `加载更早消息 (${activeSession.messages.length}/${activeSession.totalMessages})`}
                      </button>
                    </div>
                  )}

                  {activeSession.messages.length === 0 && !isRunning && (
                    <div className="py-12 text-center space-y-1.5">
                      <div className="text-[12.5px] g-ink-2 font-mono">
                        {activeSession.hostName} · {activeSession.workspace}
                      </div>
                      <div className="text-[11.5px] g-ink-3">输入指令、粘贴问题或拖拽文件开始协作</div>
                    </div>
                  )}

                  {activeSession.messages.map((msg) => {
                    if (msg.role === 'user') {
                      userTurnCounter += 1;
                      const turnIdx = userTurnCounter;
                      return (
                        <UserPromptBlock
                          key={msg.id}
                          message={msg}
                          turnNumber={turnIdx}
                          hostId={activeSession.hostId}
                          serverUrl={conn.serverUrl}
                          token={conn.token}
                          isHighlighted={highlightedMsgId === msg.id}
                          onCopy={(txt) => void handleCopyReply(msg.id, txt)}
                          onEditResend={(mid, txt, extra) => editMessage(activeSession.id, mid, txt, extra)}
                          onForkFromHere={(t) => openForkOptionsModal(t)}
                          onRevertToHere={(t, txt, cleared) => openRewindConfirmModal(t, txt, cleared)}
                        />
                      );
                    }

                    const feedback =
                      msg.feedback?.rating || activeSession.feedbackByMessageId?.[msg.id];
                    const localizedTime = formatLocalizedMessageTime(msg);
                    const wasInterrupted =
                      Boolean(msg.interrupted) ||
                      Boolean(
                        !msg.streaming &&
                          msg.tools &&
                          msg.tools.length > 0 &&
                          msg.tools.every((t) => t.status === 'canceled'),
                      );

                    return (
                      <div
                        key={msg.id}
                        id={`msg-${msg.id}`}
                        className={`space-y-2 pl-2.5 border-l g-rule ${
                          highlightedMsgId === msg.id ? 'ring-1 ring-[var(--g-cyan)] rounded p-1' : ''
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span className="prts-inv shrink-0">ENDLINK</span>
                            {localizedTime && (
                              <span className="text-[11px] font-mono tabular-nums g-ink-2 shrink-0">
                                {localizedTime}
                              </span>
                            )}
                            {typeof msg.durationMs === 'number' && msg.durationMs > 0 && (
                              <span className="text-[10px] font-mono g-ink-4 truncate">
                                · {formatElapsedSeconds(msg.durationMs)}
                              </span>
                            )}
                          </div>

                          {!msg.streaming && (
                            <div className="flex items-center gap-0.5 shrink-0 relative">
                              <button
                                type="button"
                                title="朗读回复"
                                aria-label="朗读回复"
                                onClick={() => handleSpeakText(msg)}
                                className={`g-ghost min-w-[34px] min-h-[34px] flex items-center justify-center ${
                                  speakingMsgId === msg.id ? 'g-cyan' : 'g-ink-3'
                                }`}
                              >
                                <IconVolume className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                title="引用选中或首段到输入框"
                                aria-label="引用回复"
                                onClick={() => {
                                  const activeSel = window.getSelection?.()?.toString().trim();
                                  const srcText =
                                    activeSel || (msg.text || '').split('\n').slice(0, 4).join('\n');
                                  const quote = srcText
                                    .split('\n')
                                    .map((l) => `> ${l}`)
                                    .join('\n');
                                  insertIntoComposer(`${quote}\n\n`);
                                  showToast('已引用到输入框');
                                }}
                                className="g-ghost min-w-[34px] min-h-[34px] flex items-center justify-center g-ink-3 text-[11px] font-mono"
                              >
                                ❝
                              </button>
                              <button
                                type="button"
                                title="旁白追问 (/btw)"
                                aria-label="对此条回复旁白追问"
                                onClick={() => {
                                  const activeSel = window.getSelection?.()?.toString().trim();
                                  setSideQuote(activeSel || (msg.text || '').slice(0, 280));
                                  setSideAnchorMsgId(msg.id);
                                  setSideOpen(true);
                                }}
                                className="g-ghost min-w-[34px] min-h-[34px] flex items-center justify-center g-ink-3"
                              >
                                <IconMessage className="w-3 h-3" />
                              </button>
                              <button
                                type="button"
                                title="重试生成"
                                aria-label="重试生成"
                                onClick={() => void retryMessage(activeSession.id, msg.id)}
                                className="g-ghost min-w-[34px] min-h-[34px] flex items-center justify-center g-ink-3"
                              >
                                <IconRestart className="w-3 h-3" />
                              </button>
                              <button
                                type="button"
                                title="复制回复 (长按/右键可选纯文本或代码块)"
                                aria-label="复制回复"
                                onClick={() => void handleCopyReply(msg.id, msg.text || '', 'markdown')}
                                onContextMenu={(e) => {
                                  e.preventDefault();
                                  setCopyMenuMsgId(copyMenuMsgId === msg.id ? null : msg.id);
                                }}
                                className="g-ghost min-h-[34px] px-2 flex items-center gap-1 text-[11px] g-ink-2"
                              >
                                {copiedId === msg.id ? (
                                  <IconCheck className="w-[12px] h-[12px] g-cyan" />
                                ) : (
                                  <IconCopy />
                                )}
                                <span>{copiedId === msg.id ? '已复制' : '复制'}</span>
                              </button>
                              <button
                                type="button"
                                aria-label="更多复制选项"
                                data-copy-menu-trigger="1"
                                aria-expanded={copyMenuMsgId === msg.id}
                                onClick={() => setCopyMenuMsgId(copyMenuMsgId === msg.id ? null : msg.id)}
                                className="g-ghost min-w-[34px] min-h-[34px] flex items-center justify-center g-ink-4"
                              >
                                <IconChevDown className="w-2.5 h-2.5" />
                              </button>

                              {/* Copy Options Dropdown: Markdown | Plain Text | Last Code Block (VER-08) */}
                              {copyMenuMsgId === msg.id && (
                                <div
                                  data-copy-menu="1"
                                  className="absolute right-0 top-full mt-1 w-40 g-sheet border g-rule-2 r-sm py-1 shadow-xl z-30 text-[11.5px]"
                                >
                                  <button
                                    type="button"
                                    onClick={() => void handleCopyReply(msg.id, msg.text || '', 'markdown')}
                                    className="w-full px-3 py-1.5 text-left hover:bg-[var(--g-hover)] g-ink-1"
                                  >
                                    复制 Markdown
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => void handleCopyReply(msg.id, msg.text || '', 'plain')}
                                    className="w-full px-3 py-1.5 text-left hover:bg-[var(--g-hover)] g-ink-1"
                                  >
                                    复制纯文本
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => void handleCopyReply(msg.id, msg.text || '', 'code')}
                                    className="w-full px-3 py-1.5 text-left hover:bg-[var(--g-hover)] g-cyan"
                                  >
                                    复制最后代码块
                                  </button>
                                </div>
                              )}
                            </div>
                          )}
                        </div>

                        <CortexStepList
                          message={msg}
                          sessionId={activeSession.id}
                          hostId={activeSession.hostId}
                          serverUrl={conn.serverUrl}
                          token={conn.token}
                          defaultOpen={!prefs.foldTraceDefault}
                          verbose={Boolean(settings.verboseConversationSteps)}
                          verbosity={settings.verbosity}
                          showThinking={Boolean(settings.showThinking)}
                          onOpenPreview={(url) => openAuxPane('preview', { previewUrl: url })}
                          onOpenFile={(filePath) => openAuxPane('files', { filePath })}
                          onJumpSubagent={(sid) => void selectSession(sid, true)}
                          onReferenceSession={(sid) => {
                            insertIntoComposer(`@conversation:${sid} `);
                            showToast('已引用子代理会话到输入框');
                          }}
                          onOpenSwarm={() => setOverlay('swarm')}
                        />

                        {msg.text && (
                          <MarkdownBlock
                            text={msg.text}
                            hostId={activeSession.hostId}
                            serverUrl={conn.serverUrl}
                            token={conn.token}
                            onCopied={(m) => showToast(m)}
                          />
                        )}

                        {msg.sources && msg.sources.length > 0 && (
                          <SourcesCitationList
                            sources={msg.sources}
                            onOpenPreview={(url) => openAuxPane('preview', { previewUrl: url })}
                          />
                        )}

                        {/* Interrupted Indicator Banner (CHAT-09) */}
                        {wasInterrupted && (
                          <div className="g-card r-sm px-2.5 py-1.5 border g-rule-2 flex items-center justify-between gap-2 text-[11px] font-mono g-ink-3">
                            <span>⏹ Interrupted · 该轮执行已被用户中断</span>
                            <button
                              type="button"
                              onClick={() => void retryMessage(activeSession.id, msg.id)}
                              className="g-ghost px-2 min-h-[34px] g-cyan"
                            >
                              重试本轮
                            </button>
                          </div>
                        )}

                        {/* Message-level Turn Error Recovery Card */}
                        {msg.errorNotice && (
                          <TurnErrorActionCard
                            notice={msg.errorNotice}
                            onSwitchModel={() => setOverlay('model')}
                            onRetry={() => void retryMessage(activeSession.id, msg.id)}
                            onOpenSettings={() => setScreen('settings')}
                          />
                        )}

                        {/* Inline Artifact Cards with RequestFeedback / Plan Proceed (CHAT-23) */}
                        {msg.artifacts && msg.artifacts.length > 0 && (
                          <div className="space-y-1.5 pt-1">
                            {msg.artifacts
                              .filter((art) => art.userFacing !== false && art.metadata?.userFacing !== false)
                              .map((art: ArtifactRef, idx: number) => {
                                const wantsProceed =
                                  Boolean(art.requestFeedback || art.metadata?.requestFeedback) ||
                                  art.kind === 'plan' ||
                                  /plan/i.test(art.name);
                                const summaryText = art.summary || art.metadata?.summary;
                                return (
                                  <div
                                    key={`${art.name}-${idx}`}
                                    className="g-card r-sm px-3 py-2 flex items-center justify-between gap-2 border border-[var(--g-rule-2)]"
                                  >
                                    <button
                                      type="button"
                                      onClick={() => openAuxPane('artifacts', art.relPath || art.name)}
                                      className="flex items-center gap-2 min-w-0 flex-1 text-left"
                                    >
                                      <IconFile className="g-cyan shrink-0" />
                                      <div className="min-w-0">
                                        <div className="text-[12.5px] font-medium g-ink-1 truncate">{art.name}</div>
                                        {summaryText ? (
                                          <div className="text-[11px] g-ink-3 line-clamp-1">{summaryText}</div>
                                        ) : (
                                          <div className="text-[10px] font-mono g-ink-3 uppercase">
                                            {art.kind || 'artifact'} · 点击查看与批注制品
                                          </div>
                                        )}
                                      </div>
                                    </button>
                                    {wantsProceed && (
                                      <button
                                        type="button"
                                        onClick={() => void handleApprovePlanAndProceed(art.name)}
                                        className="g-cta h-7 px-3 text-[11px] font-semibold flex items-center gap-1 shrink-0"
                                      >
                                        <IconPlay className="w-2.5 h-2.5" />
                                        <span>
                                          Proceed{reviewComments.length > 0 ? ` (+${reviewComments.length})` : ''}
                                        </span>
                                      </button>
                                    )}
                                  </div>
                                );
                              })}
                          </div>
                        )}

                        {/* Structured ask_question Multi-Question Interactive Wizard (CHAT-27) */}
                        {msg.askQuestion && (
                          <AskQuestionCard
                            question={msg.askQuestion}
                            hostId={activeSession.hostId}
                            onSubmit={(payload) =>
                              submitAskQuestion(activeSession.id, msg.askQuestion!.id, payload)
                            }
                          />
                        )}

                        {msg.a2uiCards &&
                          msg.a2uiCards.map((card) => (
                            <A2UICard
                              key={card.id}
                              card={card}
                              serverUrl={conn.serverUrl}
                              token={conn.token}
                              theme={prefs.theme || settings.theme || 'terminal'}
                              onAction={handleA2UIAction}
                              onOpenInAux={() => openAuxPane('preview')}
                            />
                          ))}

                        {/* Bottom Clearable/Editable Feedback Bar (Fork/Rewind live on REQ TURN header & ... menu) */}
                        {!msg.streaming && (
                          <div className="flex items-center justify-between gap-2 pt-0.5 text-[10.5px] font-mono g-ink-4">
                            <div className="flex items-center gap-1">
                              <button
                                type="button"
                                aria-label="点赞回复"
                                onClick={() =>
                                  void submitFeedback(activeSession.id, {
                                    messageId: msg.id,
                                    rating: feedback === 'positive' ? null : 'positive',
                                  })
                                }
                                className={`g-ghost min-w-[34px] min-h-[34px] px-1.5 flex items-center gap-1 ${
                                  feedback === 'positive' ? 'g-cyan' : 'g-ink-4'
                                }`}
                              >
                                <IconThumbUp className="w-3 h-3" />
                              </button>
                              <button
                                type="button"
                                aria-label="点踩回复"
                                onClick={() => {
                                  setFeedbackModalMsgId(msg.id);
                                  setFeedbackReasons(msg.feedback?.reasons || []);
                                  setFeedbackComment(msg.feedback?.comment || '');
                                }}
                                className={`g-ghost min-w-[34px] min-h-[34px] px-1.5 flex items-center gap-1 ${
                                  feedback === 'negative' ? 'text-rose-400' : 'g-ink-4'
                                }`}
                              >
                                <IconThumbDown className="w-3 h-3" />
                                {feedback === 'negative' && msg.feedback?.reasons?.length ? (
                                  <span className="text-[9.5px]">({msg.feedback.reasons.length})</span>
                                ) : null}
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}

                  {/* Session-level Turn Error Recovery Card if not already attached to last message */}
                  {activeSession.errorNotice &&
                    !activeSession.messages.some(
                      (m) => m.errorNotice?.createdAt === activeSession.errorNotice?.createdAt,
                    ) && (
                      <TurnErrorActionCard
                        notice={activeSession.errorNotice}
                        onSwitchModel={() => setOverlay('model')}
                        onOpenSettings={() => setScreen('settings')}
                      />
                    )}

                  {/* Slim Luminous Frosted Traveling Laser Stream Indicator (primary Stop lives in Composer) */}
                  {isRunning && (
                    <div
                      className="g-card r-sm overflow-hidden anim-fade"
                      style={{
                        borderColor: 'var(--g-cyan-ring)',
                        boxShadow: '0 4px 16px var(--g-cyan-glow-soft), inset 0 1px 0 var(--g-spec)',
                      }}
                    >
                      <div className="prts-stripe-cyan" />
                      <div className="px-2.5 py-2 space-y-1.5">
                        <div className="flex items-center justify-between gap-2 text-[11.5px]">
                          <span className="flex items-center gap-2 g-ink-1 min-w-0">
                            <span className="g-live-dot shrink-0" />
                            <span className="font-mono truncate">{liveLabel}</span>
                          </span>
                          <span className="font-mono text-[11px] g-cyan tabular-nums shrink-0">
                            {streamElapsed.toFixed(1)}s
                          </span>
                        </div>
                        <div
                          className="relative h-[2px] w-full overflow-hidden r-xs g-laser-bar"
                          style={{ background: 'var(--g-rule)' }}
                        />
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>

          {/* Non-blocking Bottom-Right Floating Turn Badge + Jump-to-Bottom Pill */}
          {(showJumpBottom || (activeSession && turns.length > 0)) && (
            <div
              className="absolute bottom-3 z-20 flex items-center gap-1.5 anim-fade pointer-events-none"
              style={{ right: 'calc(14px + env(safe-area-inset-right, 0px))' }}
            >
              {activeSession && turns.length > 0 && (
                <button
                  type="button"
                  onClick={() => openNavBar('turns')}
                  title="打开轮次导航与搜索"
                  aria-label={`当前第 ${activeVisibleTurn} 轮，共 ${turns.length} 轮`}
                  className="pointer-events-auto g-sheet g-press border g-rule-2 px-2 py-1 r-xs text-[10.5px] font-mono g-cyan shadow-md tabular-nums hover:border-[var(--g-cyan-ring)]"
                >
                  T{Math.min(activeVisibleTurn, turns.length)}/{turns.length}
                </button>
              )}
              {showJumpBottom && (
                <button
                  type="button"
                  onClick={scrollToBottom}
                  className="pointer-events-auto g-sheet g-press border g-rule-2 px-2.5 py-1.5 r-xs flex items-center gap-1.5 text-[11px] font-medium g-cyan shadow-lg"
                >
                  <IconArrowDown className="w-3 h-3" />
                  <span>{unreadDelta > 0 ? `回到底部 (+${unreadDelta})` : '回到底部'}</span>
                </button>
              )}
            </div>
          )}
        </div>

        {/* Dedicated Plan Mode Review & Exit Bar (CHAT-23) */}
        {activeSession && needsPlanReview && (
          <div className="safe-px-3 pb-1.5 shrink-0 z-20 anim-fade">
            <div className="g-card r-sm border border-[var(--g-cyan-ring)] px-3 py-2 flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-2 min-w-0">
                <span className="prts-inv">PLAN REVIEW</span>
                <span className="text-[12px] g-ink-1 truncate">
                  计划已就绪{reviewComments.length > 0 ? ` · 待提交 ${reviewComments.length} 条行内评审意见` : ''}
                </span>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => void handleSubmitPlanRevisionComments()}
                  className="g-card g-press h-7 px-2.5 text-[11px] font-mono g-ink-1"
                >
                  {reviewComments.length > 0 ? `提交修改意见 (${reviewComments.length})` : '要求修订计划'}
                </button>
                <button
                  type="button"
                  onClick={() => void handleApprovePlanAndProceed()}
                  className="g-cta h-7 px-3 text-[11px] font-semibold flex items-center gap-1"
                >
                  <IconPlay className="w-2.5 h-2.5" />
                  <span>批准并开始执行</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Live Subagent Tray Pill above Composer */}
        {activeSession && hasSwarmActivity && (
          <div className="safe-px-3 pb-1.5 shrink-0 z-20">
            <button
              type="button"
              onClick={() => setOverlay('swarm')}
              className="w-full g-card g-press px-3 py-1.5 r-sm border border-[var(--g-cyan-ring)] flex items-center justify-between gap-2 text-left"
            >
              <div className="flex items-center gap-2 min-w-0">
                <span className="g-live-dot" />
                <span className="prts-inv">子代理</span>
                <span className="text-[12px] font-medium g-ink-1 truncate">
                  {activeSwarm?.title || activeSwarm?.overview?.goalTitle || '子代理协同运行中'}
                </span>
                {activeSwarm?.latestPost && (
                  <span className="text-[11px] font-mono g-ink-3 truncate hidden sm:inline">
                    · #{activeSwarm.latestPost.seq} @{activeSwarm.latestPost.agent}
                  </span>
                )}
              </div>
              <span className="text-[10.5px] font-mono g-cyan shrink-0">
                {activeSwarm?.members?.length ? `${activeSwarm.members.length} 成员 · ` : ''}子代理 →
              </span>
            </button>
          </div>
        )}

        {/* High-Priority Rich Approval Banner with Pager, Diff, Editable Scope, forceAsk & Reconnect Persistence (CHAT-28, VER-06) */}
        {currentApprovals.length > 0 && (
          <ApprovalBar
            approvals={currentApprovals}
            focusedApprovalId={focusedApprovalId}
            approvalDrafts={approvalDrafts}
            onUpdateDraft={updateApprovalDraft}
            onResolve={resolveApproval}
          />
        )}

        {/* Other-Session Approval Jump Pill */}
        {currentApprovals.length === 0 && otherApprovals.length > 0 && (
          <div className="safe-px-3 pb-1.5 shrink-0 z-20">
            <button
              type="button"
              onClick={() => void selectSession(otherApprovals[0].sessionId, true)}
              className="w-full g-card g-press px-3 py-2 r-sm flex items-center justify-between gap-2 text-left"
              style={{ borderColor: 'var(--g-ochre)' }}
            >
              <span className="flex items-center gap-2 min-w-0">
                <span className="prts-warn-tag shrink-0">待确认</span>
                <span className="text-[12px] g-ink-1 truncate">
                  {otherApprovals[0].hostName} · {otherApprovals[0].title || otherApprovals[0].command}
                </span>
              </span>
              <span className="text-[11px] font-mono g-cyan shrink-0">
                跳转 ({otherApprovals.length}) →
              </span>
            </button>
          </div>
        )}

        {/* Unified Floating Composer */}
        <Composer
          session={activeSession}
          allowQuickStart={!activeSession}
          quickHostId={preferredQuickHost?.id}
          quickWorkspace={preferredQuickWorkspace}
          draftModel={draftModel}
          draftThoughtLevel={draftThoughtLevel}
          draftMode={draftMode}
          disabled={!isOnline}
          commands={slashCommands}
          sessions={sessions}
          onSend={async (text, images, attachments) => {
            autoScrollRef.current = true;
            if (!activeSession) {
              await quickStartPrompt(text, images, attachments);
              return;
            }
            await sendPrompt(activeSession.id, text, images, attachments);
          }}
          onCancel={async () => {
            if (!activeSession) return;
            await cancelSession(activeSession.id);
          }}
          onOpenModelSheet={() => setOverlay('model')}
          onOpenSideQuestion={(initialQ) => {
            setSideQuote('');
            setSideAnchorMsgId(undefined);
            setSideOpen(true);
            if (initialQ && activeSession) {
              void askSideQuestion(activeSession.id, { question: initialQ });
            }
          }}
          onOpenForkSheet={() => openForkOptionsModal()}
          onOpenRewindSheet={() => {
            const lastT = turns[turns.length - 1];
            if (lastT) openRewindConfirmModal(lastT.turnIndex, lastT.preview);
          }}
          onOpenRenameModal={() => {
            if (!activeSession) return;
            setRenameText(activeSession.title);
            setRenameTagsDraft((activeSession.tags || []).join(', '));
            setRenameOpen(true);
          }}
          onCompactSession={() => {
            if (activeSession) void sendPrompt(activeSession.id, '/compact');
          }}
          onToast={showToast}
        />
      </div>

      {/* Wide-screen Split Right / Split Down Secondary Conversation Pane (CHAT-10) */}
      {splitSession && (
        <SecondarySplitChatPane
          session={splitSession}
          serverUrl={conn.serverUrl}
          token={conn.token}
          verbosity={settings.verbosity}
          showThinking={Boolean(settings.showThinking)}
          onSend={(txt) => sendPrompt(splitSession.id, txt)}
          onPromotePrimary={() => {
            const prevPrimary = activeSession?.id || null;
            void selectSession(splitSession.id, false);
            setSplitSessionId(prevPrimary);
          }}
          onClose={() => setSplitSessionId(null)}
        />
      )}

      {/* Wide-screen (>= 1024px) Docked Right AuxPane */}
      {prefs.auxDocked && activeSession && (
        <aside className="hidden lg:flex w-[420px] xl:w-[480px] border-l g-rule g-sheet flex-col shrink-0">
          <AuxPaneContent mode="dock" />
        </aside>
      )}

      {/* Side Question (/btw) Panel */}
      {activeSession && (
        <SideQuestionPanel
          sessionId={activeSession.id}
          hostId={activeSession.hostId}
          threads={activeSession.sideQuestions || []}
          open={sideOpen}
          initialQuote={sideQuote}
          anchorMessageId={sideAnchorMsgId}
          onClose={() => setSideOpen(false)}
        />
      )}

      {/* Grouped PRTS Session Tools & Actions Sheet (via ResponsiveSheet) */}
      {activeSession && (
        <ResponsiveSheet
          open={menuOpen}
          onClose={() => setMenuOpen(false)}
          detent="auto"
          desktopVariant="modal"
          maxWidthClass="md:max-w-[520px]"
          ariaLabel="会话工具箱与操作"
        >
          <div className="safe-px-4 pt-2 pb-4 space-y-3 overflow-y-auto phone-scroll">
            <div className="flex items-center justify-between gap-2 pb-2 border-b g-rule">
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="prts-inv shrink-0">TOOLS</span>
                <span className="text-[13.5px] font-semibold g-ink-1 truncate">{activeSession.title}</span>
              </div>
              <button
                type="button"
                aria-label="关闭会话操作"
                onClick={() => setMenuOpen(false)}
                className="g-ghost min-w-[34px] min-h-[34px] r-xs flex items-center justify-center g-ink-3 shrink-0"
              >
                <IconClose />
              </button>
            </div>

            {/* Section 1: PRTS Session Tools Grid */}
            <div className="space-y-1.5">
              <div className="text-[10px] font-mono g-ink-4 uppercase tracking-wider">会话工具</div>
              <div className="grid grid-cols-3 gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    openNavBar('turns');
                  }}
                  aria-label="对话导航与搜索"
                  className="g-card g-press r-xs p-2 flex flex-col items-start gap-1 text-left hover:border-[var(--g-cyan-ring)]"
                >
                  <IconList className="w-3.5 h-3.5 g-cyan" />
                  <span className="text-[11.5px] font-mono g-ink-1 truncate w-full">轮次/查找</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    const sel = window.getSelection?.()?.toString().trim();
                    setSideQuote(sel || '');
                    setSideAnchorMsgId(undefined);
                    setSideOpen(true);
                  }}
                  aria-label="打开旁白追问 (/btw)"
                  className="g-card g-press r-xs p-2 flex flex-col items-start gap-1 text-left hover:border-[var(--g-cyan-ring)]"
                >
                  <IconMessage className="w-3.5 h-3.5 g-cyan" />
                  <span className="text-[11.5px] font-mono g-ink-1 truncate w-full">
                    /btw
                    {(activeSession.sideQuestions?.length || 0) > 0
                      ? ` (${activeSession.sideQuestions?.length})`
                      : ''}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    setGoalObjectiveDraft(activeSession.goal?.objective || '');
                    setGoalMaxRoundsDraft(String(activeSession.goal?.maxGoalRounds || 10));
                    setGoalModalOpen(true);
                  }}
                  aria-label="DSH 目标管理"
                  className="g-card g-press r-xs p-2 flex flex-col items-start gap-1 text-left hover:border-[var(--g-cyan-ring)]"
                >
                  <IconSpark className="w-3.5 h-3.5 g-cyan" />
                  <span className="text-[11.5px] font-mono g-ink-1 truncate w-full">Goal 目标</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    setOverlay('overview');
                  }}
                  className="g-card g-press r-xs p-2 flex flex-col items-start gap-1 text-left hover:border-[var(--g-cyan-ring)]"
                >
                  <IconSpark className="w-3.5 h-3.5 g-cyan" />
                  <span className="text-[11.5px] font-mono g-ink-1 truncate w-full">会话概览</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    setOverlay('swarm');
                  }}
                  className="g-card g-press r-xs p-2 flex flex-col items-start gap-1 text-left hover:border-[var(--g-cyan-ring)]"
                >
                  <IconLayers className="w-3.5 h-3.5 g-cyan" />
                  <span className="text-[11.5px] font-mono g-ink-1 truncate w-full">子代理</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    setOverlay('hosts');
                  }}
                  aria-label="主机管理"
                  className="g-card g-press r-xs p-2 flex flex-col items-start gap-1 text-left hover:border-[var(--g-cyan-ring)]"
                >
                  <IconGlobe className="w-3.5 h-3.5 g-cyan" />
                  <span className="text-[11.5px] font-mono g-ink-1 truncate w-full">主机管理</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    setOverlay('git');
                  }}
                  aria-label="查看 Git 变更"
                  className="g-card g-press r-xs p-2 flex flex-col items-start gap-1 text-left hover:border-[var(--g-cyan-ring)]"
                >
                  <IconGit className="w-3.5 h-3.5 g-cyan" />
                  <span className="text-[11.5px] font-mono g-ink-1 truncate w-full">
                    Git 变更{gitChangedCount > 0 ? ` (${gitChangedCount})` : ''}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    setOverlay('artifacts');
                  }}
                  className="g-card g-press r-xs p-2 flex flex-col items-start gap-1 text-left hover:border-[var(--g-cyan-ring)]"
                >
                  <IconFile className="w-3.5 h-3.5 g-cyan" />
                  <span className="text-[11.5px] font-mono g-ink-1 truncate w-full">
                    制品{artifactBadgeCount > 0 ? ` (${artifactBadgeCount})` : ''}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    if (isDesktop) {
                      setSplitDirection('horizontal');
                      setSplitPickerOpen(true);
                    } else {
                      openAuxPane('files');
                    }
                  }}
                  className="g-card g-press r-xs p-2 flex flex-col items-start gap-1 text-left hover:border-[var(--g-cyan-ring)]"
                >
                  <IconLayers className="w-3.5 h-3.5 g-cyan" />
                  <span className="text-[11.5px] font-mono g-ink-1 truncate w-full">
                    {isDesktop ? '分屏对比' : '工作区文件'}
                  </span>
                </button>
              </div>
            </div>

            {/* Section 2: Session Actions List */}
            <div className="space-y-0.5 pt-1 border-t g-rule">
              <div className="text-[10px] font-mono g-ink-4 uppercase tracking-wider pb-1">会话操作</div>

              {planSummary?.allFinished && !isRunning && (
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    setCompletedPlanOpen((v) => !v);
                    setPlanExpanded(true);
                  }}
                  className="w-full h-9 px-2 r-xs flex items-center gap-2.5 text-[13px] g-cyan hover:bg-[var(--g-hover)]"
                >
                  <IconCheck className="w-3.5 h-3.5" />
                  <span>
                    {completedPlanOpen ? '隐藏已完成计划' : '查看已完成计划'} ({planSummary.doneCount}/
                    {planSummary.plan.length})
                  </span>
                </button>
              )}

              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  void exportSession(activeSession.id, 'md');
                }}
                className="w-full h-9 px-2 r-xs flex items-center gap-2.5 text-[13px] g-ink-1 hover:bg-[var(--g-hover)]"
              >
                <IconDownload className="g-ink-2" />
                <span>导出 / 分享 Markdown</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  const url = `${window.location.origin}${window.location.pathname}#session=${encodeURIComponent(activeSession.id)}`;
                  void copyToClipboard(url).then(() => showToast('已复制会话直达链接'));
                }}
                className="w-full h-9 px-2 r-xs flex items-center gap-2.5 text-[13px] g-ink-1 hover:bg-[var(--g-hover)]"
              >
                <IconCopy className="g-ink-2" />
                <span>复制会话链接</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  void updateSession(activeSession.id, { pinned: !activeSession.pinned });
                }}
                className="w-full h-9 px-2 r-xs flex items-center gap-2.5 text-[13px] g-ink-1 hover:bg-[var(--g-hover)]"
              >
                <IconPin className={activeSession.pinned ? 'g-cyan' : 'g-ink-2'} />
                <span>{activeSession.pinned ? '取消置顶' : '置顶会话 (Pin)'}</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  void updateSession(activeSession.id, { starred: !activeSession.starred });
                }}
                className="w-full h-9 px-2 r-xs flex items-center gap-2.5 text-[13px] g-ink-1 hover:bg-[var(--g-hover)]"
              >
                <IconStarIcon active={Boolean(activeSession.starred)} />
                <span>{activeSession.starred ? '取消星标' : '标星收藏 (Star)'}</span>
              </button>

              {groups.length > 0 && (
                <div className="px-2 py-1.5 flex items-center justify-between gap-2">
                  <span className="text-[12.5px] g-ink-2">所属分组</span>
                  <select
                    aria-label="选择会话分组"
                    value={activeSession.groupId || ''}
                    onChange={(e) => void updateSession(activeSession.id, { groupId: e.target.value })}
                    className="no-ios-zoom h-7 px-2 r-xs bg-[var(--g-glass-card)] border g-rule text-[12px] font-mono g-ink-1"
                  >
                    <option value="">无分组</option>
                    {groups.map((g) => (
                      <option key={g} value={g}>
                        #{g}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  setRenameText(activeSession.title);
                  setRenameTagsDraft((activeSession.tags || []).join(', '));
                  setRenameOpen(true);
                }}
                className="w-full h-9 px-2 r-xs flex items-center gap-2.5 text-[13px] g-ink-1 hover:bg-[var(--g-hover)]"
              >
                <span className="w-[13px] text-center font-mono text-[12px] g-ink-2">Aa</span>
                <span>重命名与编辑标签</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  openForkOptionsModal();
                }}
                className="w-full h-9 px-2 r-xs flex items-center gap-2.5 text-[13px] g-ink-1 hover:bg-[var(--g-hover)]"
              >
                <IconFork className="g-ink-2" />
                <span>配置并分叉新会话 (Fork Options)...</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  void updateSession(activeSession.id, { archived: !activeSession.archived });
                }}
                className="w-full h-9 px-2 r-xs flex items-center gap-2.5 text-[13px] g-ink-1 hover:bg-[var(--g-hover)]"
              >
                <IconArchive className="g-ink-2" />
                <span>{activeSession.archived ? '恢复归档 (Restore)' : '归档会话 (Archive)'}</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  setConfirmDeleteOpen(true);
                }}
                className="w-full h-9 px-2 r-xs flex items-center gap-2.5 text-[13px] text-rose-400 hover:bg-[var(--g-hover)]"
              >
                <IconTrash />
                <span>归档并移除会话...</span>
              </button>
            </div>
          </div>
        </ResponsiveSheet>
      )}

      {/* Archive & Remove Confirmation Modal (DSH DELETE archives the session) */}
      {confirmDeleteOpen && activeSession && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ background: 'var(--g-drawer-scrim)' }}
          onClick={() => setConfirmDeleteOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="归档并移除会话"
            className="g-sheet border g-rule-2 rounded-[14px] p-4 w-full max-w-sm max-h-[85dvh] overflow-y-auto space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="text-[14px] font-semibold text-rose-400">归档并移除当前会话？</div>
              <button
                type="button"
                aria-label="关闭归档对话框"
                onClick={() => setConfirmDeleteOpen(false)}
                className="g-ghost min-w-[34px] min-h-[34px] flex items-center justify-center g-ink-3"
              >
                <IconClose className="w-3.5 h-3.5" />
              </button>
            </div>
            <div className="text-[12.5px] g-ink-2 leading-relaxed">
              「<span className="g-ink-1 font-medium">{activeSession.title}</span>」将被归档并移出当前列表。DSH 会保留完整归档记录，可随时在「已归档」筛选下恢复。
            </div>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmDeleteOpen(false)}
                className="g-ghost min-h-[36px] px-3 text-[12px]"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => {
                  setConfirmDeleteOpen(false);
                  void updateSession(activeSession.id, { archived: true });
                }}
                className="g-card min-h-[36px] px-3 text-[12px]"
              >
                仅归档
              </button>
              <button
                type="button"
                onClick={() => {
                  const id = activeSession.id;
                  setConfirmDeleteOpen(false);
                  void deleteSession(id);
                  setScreen('home');
                }}
                className="min-h-[36px] px-3.5 rounded text-[12px] font-medium text-white"
                style={{ background: 'var(--g-red)' }}
              >
                归档并移除
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Fork Options Sheet (All / Plan & Context Digest / From Turn + Worktree, CHAT-07) */}
      {forkModalOpen && activeSession && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ background: 'var(--g-drawer-scrim)' }}
          onClick={() => setForkModalOpen(false)}
        >
          <form
            onSubmit={(e) => void handleConfirmFork(e)}
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="分叉新会话"
            className="g-sheet border g-rule-2 rounded-[14px] p-4 w-full max-w-md max-h-[85dvh] overflow-y-auto space-y-3"
          >
            <div className="flex items-center justify-between">
              <span className="text-[14px] font-semibold g-ink-1">分叉新会话 (Fork Options)</span>
              <button
                type="button"
                aria-label="关闭 Fork 设置"
                onClick={() => setForkModalOpen(false)}
                className="g-ghost min-w-[34px] min-h-[34px] flex items-center justify-center"
              >
                <IconClose />
              </button>
            </div>

            <div className="space-y-1.5 text-[12px]">
              <label className="block text-[11px] font-mono g-ink-3">上下文范围</label>
              {(
                [
                  { id: 'all', title: 'All Conversation (完整上下文分叉)', desc: '保留完整多轮对话、工具结果与制品引用' },
                  { id: 'digest', title: 'Plan & Context Digest (精简摘要分叉)', desc: '提炼核心计划与上下文摘要，释放窗口空间' },
                  { id: 'turn', title: `From Specific Turn (从第 ${forkTurnIdx} 轮分叉)`, desc: '精确截取到指定轮次并从该节点开辟新分支' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setForkScope(opt.id)}
                  className={`w-full p-2.5 r-sm border text-left transition ${
                    forkScope === opt.id ? 'g-card-2 border-[var(--g-cyan-ring)]' : 'g-card'
                  }`}
                >
                  <div className="font-medium g-ink-1">{opt.title}</div>
                  <div className="text-[11px] g-ink-3 mt-0.5">{opt.desc}</div>
                </button>
              ))}
            </div>

            {forkScope === 'turn' && turns.length > 0 && (
              <div className="flex items-center justify-between gap-2 text-[12px]">
                <span className="font-mono g-ink-3">选择截断轮次</span>
                <select
                  value={forkTurnIdx}
                  onChange={(e) => setForkTurnIdx(Number(e.target.value))}
                  className="h-8 px-2 rounded g-card border g-rule font-mono text-[11.5px] g-ink-1"
                >
                  {turns.map((t) => (
                    <option key={t.turnIndex} value={t.turnIndex}>
                      Turn {t.turnIndex}: {t.preview.slice(0, 32)}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <div>
                <label className="block text-[10.5px] font-mono g-ink-3 mb-1">分支标题</label>
                <input
                  type="text"
                  value={forkTitle}
                  onChange={(e) => setForkTitle(e.target.value)}
                  aria-label="分支标题"
                  className="w-full h-8 px-2.5 r-xs g-card border g-rule text-[12px] g-ink-1 outline-none"
                />
              </div>
              <div>
                <label className="block text-[10.5px] font-mono g-ink-3 mb-1">模型覆盖</label>
                <select
                  value={forkModel}
                  onChange={(e) => setForkModel(e.target.value)}
                  aria-label="模型覆盖"
                  className="w-full h-8 px-2 r-xs g-card border g-rule text-[11.5px] font-mono g-ink-1 outline-none"
                >
                  <option value="">保持原模型</option>
                  {hostModels.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="g-card r-sm p-2.5 space-y-2">
              <label className="flex items-center gap-2 text-[12px] g-ink-1 cursor-pointer">
                <input
                  type="checkbox"
                  checked={forkWorktree}
                  onChange={(e) => setForkWorktree(e.target.checked)}
                />
                <span>创建独立 Git Worktree 隔离工作区 (`--worktree`)</span>
              </label>
              {forkWorktree && (
                <input
                  type="text"
                  value={forkBranch}
                  onChange={(e) => setForkBranch(e.target.value)}
                  placeholder="可选新分支名 (如 feat/fork-exp)"
                  aria-label="新分支名"
                  className="w-full h-8 px-2.5 r-xs g-card-2 border g-rule text-[11.5px] font-mono g-ink-1 outline-none"
                />
              )}
            </div>

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setForkModalOpen(false)}
                className="g-ghost min-h-[36px] px-3 text-[12px]"
              >
                取消
              </button>
              <button type="submit" className="g-cta min-h-[36px] px-4 text-[12px] font-medium">
                创建 Fork 分支
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Rewind / Revert Confirmation Modal (Chat-only vs Chat + Workspace Files, CHAT-08) */}
      {rewindModal && activeSession && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ background: 'var(--g-drawer-scrim)' }}
          onClick={() => setRewindModal(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="回退到指定轮次"
            className="g-sheet border g-rule-2 rounded-[14px] p-4 w-full max-w-md max-h-[85dvh] overflow-y-auto space-y-3"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="text-[14px] font-semibold g-ink-1">
                回退到 Turn {rewindModal.turnIndex} (Rewind / Revert)
              </div>
              <button
                type="button"
                aria-label="关闭回退确认框"
                onClick={() => setRewindModal(null)}
                className="g-ghost min-w-[34px] min-h-[34px] flex items-center justify-center g-ink-3"
              >
                <IconClose className="w-3.5 h-3.5" />
              </button>
            </div>
            <div className="space-y-2 text-[12px]">
              <button
                type="button"
                onClick={() => setRewindMode('chat_only')}
                className={`w-full p-2.5 r-sm border text-left transition ${
                  rewindMode === 'chat_only' ? 'g-card-2 border-[var(--g-cyan-ring)]' : 'g-card'
                }`}
              >
                <div className="font-semibold g-cyan">1. Chat-only Rewind (仅回退对话历史)</div>
                <div className="text-[11px] g-ink-2 mt-0.5">
                  保留工作区所有代码文件变更不动，并将该轮提示词重新载入输入框以便修改重发。
                </div>
              </button>

              <button
                type="button"
                onClick={() => setRewindMode('chat_and_files')}
                className={`w-full p-2.5 r-sm border text-left transition ${
                  rewindMode === 'chat_and_files' ? 'g-card-2 border-[var(--g-ochre)]' : 'g-card'
                }`}
              >
                <div className="font-semibold" style={{ color: 'var(--g-ochre)' }}>
                  2. Revert Chat + Workspace Files (回退对话与工作区文件)
                </div>
                <div className="text-[11px] g-ink-2 mt-0.5">
                  通过检查点同时撤销 Turn {rewindModal.turnIndex} 之后的对话步骤与工作区文件编辑。
                </div>
              </button>
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setRewindModal(null)}
                className="g-ghost min-h-[36px] px-3 text-[12px]"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmRewind()}
                className="g-cta min-h-[36px] px-4 text-[12px] font-medium"
              >
                确认回退
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Split View Session Picker Modal (CHAT-10) */}
      {splitPickerOpen && activeSession && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ background: 'var(--g-drawer-scrim)' }}
          onClick={() => setSplitPickerOpen(false)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="选择分屏会话"
            className="g-sheet border g-rule-2 rounded-[14px] p-4 w-full max-w-md max-h-[85dvh] flex flex-col space-y-3"
          >
            <div className="flex items-center justify-between">
              <span className="text-[14px] font-semibold g-ink-1">选择分屏会话 (Split View)</span>
              <button
                type="button"
                aria-label="关闭分屏会话选择"
                onClick={() => setSplitPickerOpen(false)}
                className="g-ghost min-w-[34px] min-h-[34px] flex items-center justify-center"
              >
                <IconClose />
              </button>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setSplitDirection('horizontal')}
                className={`flex-1 h-8 r-xs text-[11.5px] font-mono border ${
                  splitDirection === 'horizontal'
                    ? 'border-[var(--g-cyan-ring)] bg-[var(--g-cyan-soft)] g-cyan'
                    : 'g-rule g-ink-2'
                }`}
              >
                Split Right (左右分屏)
              </button>
              <button
                type="button"
                onClick={() => setSplitDirection('vertical')}
                className={`flex-1 h-8 r-xs text-[11.5px] font-mono border ${
                  splitDirection === 'vertical'
                    ? 'border-[var(--g-cyan-ring)] bg-[var(--g-cyan-soft)] g-cyan'
                    : 'g-rule g-ink-2'
                }`}
              >
                Split Down (上下分屏)
              </button>
            </div>
            <div className="flex-1 overflow-y-auto phone-scroll g-card r-sm divide-y divide-[var(--g-rule)]">
              {sessions
                .filter((s) => !s.archived && s.id !== activeSession.id)
                .slice(0, 25)
                .map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => {
                      setSplitSessionId(s.id);
                      setSplitPickerOpen(false);
                    }}
                    className="w-full px-3 py-2 text-left hover:bg-[var(--g-hover)] flex items-center justify-between gap-2"
                  >
                    <div className="min-w-0">
                      <div className="text-[12.5px] font-medium g-ink-1 truncate">{s.title}</div>
                      <div className="text-[10.5px] font-mono g-ink-3 truncate">
                        {s.hostName} · {workspaceBaseName(s.workspace)}
                      </div>
                    </div>
                    <span className="text-[10.5px] font-mono g-cyan shrink-0">分屏打开</span>
                  </button>
                ))}
            </div>
          </div>
        </div>
      )}

      {/* Negative Feedback Modal with Pre-populated Edit & Clear Rating (CHAT-30) */}
      {feedbackModalMsgId && activeSession && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ background: 'var(--g-drawer-scrim)' }}
          onClick={() => setFeedbackModalMsgId(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="反馈问题原因"
            className="g-sheet border g-rule-2 rounded-[14px] p-4 w-full max-w-sm max-h-[85dvh] overflow-y-auto space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="text-[14px] font-semibold g-ink-1">反馈问题原因</div>
              <button
                type="button"
                aria-label="关闭反馈对话框"
                onClick={() => setFeedbackModalMsgId(null)}
                className="g-ghost min-w-[34px] min-h-[34px] flex items-center justify-center g-ink-3"
              >
                <IconClose className="w-3.5 h-3.5" />
              </button>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {['不准确', '未按指令执行', '幻觉/编造', '代码有误', '格式问题'].map((tag) => {
                const on = feedbackReasons.includes(tag);
                return (
                  <button
                    key={tag}
                    type="button"
                    onClick={() =>
                      setFeedbackReasons((prev) =>
                        prev.includes(tag) ? prev.filter((x) => x !== tag) : [...prev, tag],
                      )
                    }
                    className={`px-2.5 min-h-[34px] rounded-full text-[11.5px] border ${
                      on ? 'border-[var(--g-cyan-ring)] g-cyan bg-[var(--g-cyan-soft)]' : 'g-rule g-ink-2'
                    }`}
                  >
                    {tag}
                  </button>
                );
              })}
            </div>
            <textarea
              rows={2}
              value={feedbackComment}
              onChange={(e) => setFeedbackComment(e.target.value)}
              placeholder="补充说明（可选）..."
              aria-label="补充反馈说明"
              className="w-full p-2.5 rounded-lg bg-[var(--g-glass-card)] border g-rule-2 text-[12.5px] g-ink-1 outline-none resize-none"
            />
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => {
                  const mid = feedbackModalMsgId;
                  setFeedbackModalMsgId(null);
                  void submitFeedback(activeSession.id, {
                    messageId: mid,
                    rating: null,
                  });
                }}
                className="g-ghost min-h-[36px] px-2.5 text-[11.5px] text-rose-400"
              >
                清除评价
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setFeedbackModalMsgId(null)}
                  className="g-ghost min-h-[36px] px-3 text-[12px]"
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const mid = feedbackModalMsgId;
                    setFeedbackModalMsgId(null);
                    void submitFeedback(activeSession.id, {
                      messageId: mid,
                      rating: 'negative',
                      reasons: feedbackReasons,
                      comment: feedbackComment.trim() || undefined,
                    });
                  }}
                  className="g-cta min-h-[36px] px-4 text-[12px]"
                >
                  保存反馈
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* DSH Goal Lifecycle Modal */}
      {goalModalOpen && activeSession && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ background: 'var(--g-drawer-scrim)' }}
          onClick={() => setGoalModalOpen(false)}
        >
          <form
            onSubmit={(e) => void handleSaveGoal(e)}
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="DSH 会话 Goal 管理"
            className="g-sheet border g-rule-2 rounded-[14px] p-4 w-full max-w-md max-h-[85dvh] overflow-y-auto space-y-3"
          >
            <div className="flex items-center justify-between">
              <span className="text-[14px] font-semibold g-ink-1">
                {activeSession.goal ? '编辑 DSH 会话 Goal' : '创建 DSH 会话 Goal'}
              </span>
              <button
                type="button"
                onClick={() => setGoalModalOpen(false)}
                aria-label="关闭 Goal 弹窗"
                className="g-ghost min-w-[34px] min-h-[34px] flex items-center justify-center"
              >
                <IconClose />
              </button>
            </div>
            <textarea
              rows={3}
              value={goalObjectiveDraft}
              onChange={(e) => setGoalObjectiveDraft(e.target.value)}
              placeholder="描述多轮自动续跑的最终达成目标..."
              aria-label="Goal 目标描述"
              required
              className="w-full p-2.5 rounded-lg bg-[var(--g-glass-card)] border g-rule-2 text-[12.5px] g-ink-1 outline-none resize-none"
            />
            <div className="flex items-center justify-between gap-2 text-[12px] font-mono">
              <span className="g-ink-3">最大自动续跑轮数 (maxGoalRounds):</span>
              <input
                type="number"
                min={1}
                max={100}
                value={goalMaxRoundsDraft}
                onChange={(e) => setGoalMaxRoundsDraft(e.target.value)}
                aria-label="最大自动续跑轮数"
                className="w-20 h-8 px-2 rounded g-card border g-rule g-ink-1 text-center"
              />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              {activeSession.goal && (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() =>
                      void mutateGoal(activeSession.id, 'complete', {
                        goalId: activeSession.goal!.id,
                        revision: activeSession.goal!.revision,
                      }).then((ok) => ok && setGoalModalOpen(false))
                    }
                    className="g-card min-h-[36px] px-2.5 text-[11.5px] font-mono text-emerald-400"
                  >
                    标记完成
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void mutateGoal(activeSession.id, 'clear', {
                        goalId: activeSession.goal!.id,
                        revision: activeSession.goal!.revision,
                      }).then((ok) => ok && setGoalModalOpen(false))
                    }
                    className="g-ghost min-h-[36px] px-2.5 text-[11.5px] font-mono text-rose-400"
                  >
                    清除
                  </button>
                </div>
              )}
              <button
                type="submit"
                disabled={!goalObjectiveDraft.trim()}
                className="g-cta ml-auto min-h-[36px] px-4 text-[12px] font-medium disabled:opacity-40"
              >
                {activeSession.goal ? '保存修改' : '启动 Goal'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Rename & Tags Modal (CHAT-06: supports tags editing & unconditional tags: [] clear) */}
      {renameOpen && activeSession && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ background: 'var(--g-drawer-scrim)', backdropFilter: 'blur(6px)' }}
          onClick={() => setRenameOpen(false)}
        >
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              if (!renameText.trim()) return;
              const tags = renameTagsDraft
                .split(',')
                .map((t) => t.trim())
                .filter(Boolean);
              await updateSession(activeSession.id, {
                title: renameText.trim(),
                tags,
              });
              setRenameOpen(false);
            }}
            role="dialog"
            aria-modal="true"
            aria-label="重命名会话与标签"
            className="g-sheet border g-rule-2 rounded-[14px] p-4 w-full max-w-sm max-h-[85dvh] overflow-y-auto space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="text-[14px] font-semibold g-ink-1">重命名会话与标签</div>
              <button
                type="button"
                aria-label="关闭重命名对话框"
                onClick={() => setRenameOpen(false)}
                className="g-ghost min-w-[34px] min-h-[34px] flex items-center justify-center g-ink-3"
              >
                <IconClose className="w-3.5 h-3.5" />
              </button>
            </div>
            <input
              type="text"
              value={renameText}
              onChange={(e) => setRenameText(e.target.value)}
              autoFocus
              aria-label="会话标题"
              className="w-full h-9 px-3 rounded-lg bg-[var(--g-glass-card)] border g-rule-2 text-[14px] g-ink-1 outline-none focus:border-[var(--g-cyan-ring)]"
            />
            <input
              type="text"
              value={renameTagsDraft}
              onChange={(e) => setRenameTagsDraft(e.target.value)}
              placeholder="标签（逗号分隔，清空保存即可清除全部标签）"
              aria-label="会话标签"
              className="w-full h-9 px-3 rounded-lg bg-[var(--g-glass-card)] border g-rule-2 text-[12.5px] font-mono g-ink-1 outline-none"
            />
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setRenameOpen(false)}
                className="g-ghost min-h-[36px] px-3 rounded-lg text-[12.5px] g-ink-2"
              >
                取消
              </button>
              <button type="submit" className="g-cta min-h-[36px] px-4 rounded-lg text-[12.5px] font-medium">
                保存
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};

const IconStarIcon: React.FC<{ active: boolean }> = ({ active }) => (
  <span className={active ? 'text-amber-400' : 'g-ink-2'}>★</span>
);

interface ApprovalBarProps {
  approvals: ApprovalRequest[];
  focusedApprovalId: string | null;
  approvalDrafts: Record<
    string,
    {
      approvalId: string;
      selectedOptionId?: string;
      editedScope?: string;
      rejectFeedback?: string;
      expanded?: boolean;
    }
  >;
  onUpdateDraft: (
    approvalId: string,
    patch: {
      selectedOptionId?: string;
      editedScope?: string;
      rejectFeedback?: string;
      expanded?: boolean;
    },
  ) => void;
  onResolve: (
    id: string,
    decision: 'allow' | 'deny',
    optionId?: string,
    extra?: { editedScope?: string; feedback?: string },
  ) => Promise<void>;
}

const ApprovalBar: React.FC<ApprovalBarProps> = ({
  approvals,
  focusedApprovalId,
  approvalDrafts,
  onUpdateDraft,
  onResolve,
}) => {
  const [pageIdx, setPageIdx] = useState(0);
  const [showRejectBox, setShowRejectBox] = useState(false);

  useEffect(() => {
    if (!focusedApprovalId) return;
    const idx = approvals.findIndex((a) => a.id === focusedApprovalId);
    if (idx >= 0) setPageIdx(idx);
  }, [focusedApprovalId, approvals]);

  const safeIdx = Math.min(pageIdx, Math.max(0, approvals.length - 1));
  const approval = approvals[safeIdx];

  const defaultScope = useMemo(() => {
    if (!approval) return '';
    if (approval.suggestedScope) return approval.suggestedScope;
    if (approval.locations?.[0]?.path) return approval.locations[0].path;
    const cmdTokens = (approval.command || '').trim().split(/\s+/).filter(Boolean);
    if (cmdTokens.length >= 2) return `${cmdTokens[0]} ${cmdTokens[1]}`;
    return cmdTokens[0] || '';
  }, [approval]);

  const previewDiff = useMemo(
    () => (approval ? approval.diff || synthesizeApprovalDiff(approval.rawInput) : ''),
    [approval],
  );

  const fullCommandDetail = useMemo(() => {
    if (!approval) return '';
    const rawStr =
      approval.rawInput && typeof approval.rawInput === 'object'
        ? JSON.stringify(approval.rawInput, null, 2)
        : typeof approval.rawInput === 'string'
          ? approval.rawInput
          : '';
    if (approval.command && rawStr.length > approval.command.length + 30 && approval.command.length <= 145) {
      return `${approval.command}\n\n${rawStr}`;
    }
    return approval.command || rawStr;
  }, [approval]);

  if (!approval) return null;

  const draft = approvalDrafts[approval.id];
  const expanded = draft?.expanded ?? false;
  const editedScope = draft?.editedScope ?? defaultScope;
  const rejectFeedback = draft?.rejectFeedback ?? '';

  // Filter out "Always allow" options when forceAsk (Ask rule / hook) is active (VER-06)
  const rawOptions =
    approval.options && approval.options.length > 0
      ? approval.options
      : [
          { optionId: 'allow_once', name: '允许一次', kind: 'allow_once' },
          { optionId: 'reject_once', name: '拒绝', kind: 'reject_once' },
        ];
  const options = approval.forceAsk
    ? rawOptions.filter((o) => !o.kind.toLowerCase().includes('always'))
    : rawOptions;

  const hasAlwaysOption = options.some((o) => o.kind.toLowerCase().includes('always'));

  return (
    <div className="safe-px-3 pb-1.5 shrink-0 z-20 anim-sheet">
      <div
        className="g-sheet r-sm border overflow-hidden"
        style={{
          borderColor: 'var(--g-ochre)',
          boxShadow: '0 8px 26px rgba(0, 0, 0, 0.36)',
        }}
      >
        <div
          className="h-[3px] w-full"
          style={{
            background:
              'repeating-linear-gradient(-45deg, var(--g-ochre) 0 4px, transparent 4px 8px)',
          }}
        />
        <div className="p-2.5 space-y-2 max-h-[56dvh] overflow-y-auto phone-scroll">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
              <span className="prts-warn-tag shrink-0">待确认</span>
              {approval.subagentTitle && (
                <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[var(--g-cyan-soft)] g-cyan shrink-0">
                  @{approval.subagentTitle}
                </span>
              )}
              <span className="text-[12.5px] font-semibold g-ink-1 truncate">
                {approval.title || approval.toolName || '请求执行权限'}
              </span>
            </div>

            {approvals.length > 1 && (
              <div className="flex items-center gap-1 text-[10.5px] font-mono shrink-0">
                <button
                  type="button"
                  disabled={safeIdx === 0}
                  aria-label="上一条审批"
                  onClick={() => setPageIdx((i) => Math.max(0, i - 1))}
                  className="g-ghost min-w-[34px] min-h-[34px] flex items-center justify-center disabled:opacity-30"
                >
                  ←
                </button>
                <span className="g-cyan tabular-nums">
                  {safeIdx + 1}/{approvals.length}
                </span>
                <button
                  type="button"
                  disabled={safeIdx >= approvals.length - 1}
                  aria-label="下一条审批"
                  onClick={() => setPageIdx((i) => Math.min(approvals.length - 1, i + 1))}
                  className="g-ghost min-w-[34px] min-h-[34px] flex items-center justify-center disabled:opacity-30"
                >
                  →
                </button>
              </div>
            )}
          </div>

          {approval.reason && (
            <div className="text-[11.5px] g-ink-2 border-l-2 pl-2" style={{ borderLeftColor: 'var(--g-ochre)' }}>
              <span className="font-mono font-semibold g-ink-1">Reason: </span>
              {approval.reason}
            </div>
          )}

          {/* Inline Edit Diff Preview for edit_file / write_file approvals (CHAT-28) */}
          {previewDiff ? (
            <WordDiffViewer diff={previewDiff} initialLimit={80} />
          ) : (
            fullCommandDetail && (
              <div className="space-y-1">
                <pre
                  className={`m-0 p-2 r-xs g-code border g-rule text-[11px] font-mono g-ink-1 whitespace-pre-wrap break-all overflow-y-auto phone-scroll select-text ${
                    expanded ? 'max-h-56' : 'max-h-24'
                  }`}
                >
                  {fullCommandDetail}
                </pre>
                {fullCommandDetail.length > 160 && (
                  <button
                    type="button"
                    onClick={() => onUpdateDraft(approval.id, { expanded: !expanded })}
                    className="text-[10px] font-mono g-cyan"
                  >
                    {expanded ? '收起完整命令' : '展开完整命令与参数'}
                  </button>
                )}
              </div>
            )
          )}

          {/* Editable Command-Prefix / Folder Scope Input persisted across WS reconnects (CHAT-28, VER-06) */}
          {hasAlwaysOption && defaultScope && (
            <div className="flex items-center gap-1.5 text-[11px] font-mono">
              <span className="g-ink-3 shrink-0">允许范围:</span>
              <input
                type="text"
                aria-label="编辑始终允许范围前缀"
                value={editedScope}
                onChange={(e) => onUpdateDraft(approval.id, { editedScope: e.target.value })}
                className="flex-1 h-7 px-2 rounded bg-[var(--g-glass-card)] border g-rule text-[11px] font-mono g-cyan outline-none focus:border-[var(--g-cyan-ring)]"
              />
            </div>
          )}

          {approval.forceAsk && (
            <div className="text-[10px] font-mono g-ink-4">
              当前命令命中 Ask 规则或 Hook 强制确认，仅允许本次确认。
            </div>
          )}

          {/* Optional Reject Feedback Box: only when the provider supports persistent approval rules. */}
          {hasAlwaysOption && (showRejectBox || Boolean(rejectFeedback)) && (
            <div className="flex items-center gap-1.5">
              <input
                type="text"
                aria-label="拒绝原因或修正反馈"
                value={rejectFeedback}
                onChange={(e) => onUpdateDraft(approval.id, { rejectFeedback: e.target.value })}
                placeholder="输入拒绝原因或替代指令反馈给 Agent (可选)..."
                className="flex-1 h-7 px-2.5 rounded bg-[var(--g-glass-card)] border g-rule-2 text-[11.5px] g-ink-1 outline-none"
              />
            </div>
          )}

          <div className="flex flex-wrap items-center gap-1.5">
            {options.map((opt) => {
              const lowerKind = opt.kind.toLowerCase();
              const isDeny = lowerKind.includes('reject') || lowerKind.includes('deny');
              const isAlways = lowerKind.includes('always');
              return (
                <button
                  key={opt.optionId}
                  type="button"
                  onClick={() => {
                    onUpdateDraft(approval.id, { selectedOptionId: opt.optionId });
                    void onResolve(approval.id, isDeny ? 'deny' : 'allow', opt.optionId, {
                      editedScope: isAlways && editedScope.trim() ? editedScope.trim() : undefined,
                      feedback: isDeny && rejectFeedback.trim() ? rejectFeedback.trim() : undefined,
                    });
                  }}
                  className={
                    isDeny
                      ? 'g-press prts-cut h-8 px-3 text-[11.5px] font-medium text-white shrink-0'
                      : isAlways
                        ? 'g-card g-press h-8 px-2.5 text-[11.5px] g-cyan border hover:border-[var(--g-cyan)] shrink-0 max-w-full truncate'
                        : 'g-cta h-8 px-3 text-[11.5px] font-medium flex-1 min-w-[84px]'
                  }
                  style={isDeny ? { background: 'var(--g-red)' } : undefined}
                >
                  {isAlways && editedScope.trim() ? (
                    <span>
                      <strong className="font-bold">Always allow</strong>{' '}
                      <strong className="font-mono font-bold underline">{editedScope.trim()}</strong>
                    </span>
                  ) : isAlways ? (
                    <strong className="font-bold">{opt.name}</strong>
                  ) : (
                    opt.name
                  )}
                </button>
              );
            })}

            {hasAlwaysOption && (
              <button
                type="button"
                onClick={() => setShowRejectBox((v) => !v)}
                className="g-ghost min-h-[36px] px-2 text-[10.5px] font-mono g-ink-3"
              >
                {showRejectBox ? '收起附言' : '+ 拒绝附言'}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
