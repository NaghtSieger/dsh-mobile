export type HostKind = 'local' | 'ssh' | 'dsh-direct' | 'dsh-relay' | 'dsh-peer' | 'ssh-tunnel';

export type HostReachability = 'online' | 'offline' | 'unknown';
export type DshAuthMode = 'direct' | 'relay' | 'peer' | 'ssh-tunnel';
export type DshAuthState =
  | 'ready'
  | 'token_required'
  | 'cookie_expired'
  | 'relay_unpaired'
  | 'auth_required'
  | 'offline'
  | 'unknown'
  | 'error';
/** Alias retained for backward-compatible helper signatures */
export type AcpAuthState = DshAuthState;

export type ThemeSettingMode = 'terminal' | 'archive' | 'dsh-dark' | 'dsh-light' | 'system';

export interface PeerHostBadge {
  hostId: string;
  label: string;
  shortName?: string;
  state: 'connected' | 'connecting' | 'offline';
}

export interface HostConfig {
  id: string;
  name: string;
  kind: HostKind;
  platform: 'darwin' | 'linux';
  /** DSH base HTTP(S) URL, e.g. http://127.0.0.1:3080 or https://relay.example.com */
  dshUrl?: string;
  authMode?: DshAuthMode;
  /** Launch token or direct URL pasted by operator; exchanged for dsh-auth-* cookie on BFF */
  launchToken?: string;
  /** Bearer credential obtained from dsh-relay pairing */
  relayToken?: string;
  /** Optional peer hostId inside a multi-host DSH PeerMesh */
  peerHostId?: string;
  /** Optional SPKI SHA-256 certificate pin for relay mode */
  spkiPin?: string;
  /** Optional SSH fallback for Git/remote shell operations */
  sshHost?: string;
  fallbackSshHost?: string;
  sshPort?: number;
  sshUser?: string;
  sshIdentityFile?: string;
  remoteHome?: string;
  defaultWorkspaces: string[];
}

export interface HostCapabilities {
  goals?: boolean;
  schedule?: boolean;
  subagents?: boolean;
  pluginManager?: boolean;
  pluginMarket?: boolean;
  officeKit?: boolean;
  terminal?: boolean;
  a2ui?: boolean;
  workspaceFiles?: boolean;
  subscriptions?: boolean;
  account?: boolean;
  settings?: boolean;
  credentials?: boolean;
  permissions?: boolean;
  agentPresets?: boolean;
  [key: string]: boolean | undefined;
}

export interface HostRuntimeState {
  hostId: string;
  reachability: HostReachability;
  activeRoute: string; // DSH URL or active sshHost
  latencyMs: number | null;
  dshAuthState: DshAuthState;
  /** Backward-compatible mirror of dshAuthState */
  acpAuthState?: DshAuthState;
  harnessVersion?: string;
  hostHome?: string;
  capabilities?: HostCapabilities;
  peerHosts?: PeerHostBadge[];
  remoteHome?: string;
  cliVersion?: string;
  desktopVersion?: string;
  muxConnected?: boolean;
  hasShellAccess?: boolean;
  lastError?: string;
  checkedAt: string;
}

export interface DshPairRequest {
  /** Launch URL, dsh-peer:// URI, relay URL, or JSON payload */
  input: string;
  /** Optional relay pairing code if separate from input */
  pairingCode?: string;
  name?: string;
  hostId?: string;
  platform?: 'darwin' | 'linux';
  sshHost?: string;
}

export interface DshPairResult {
  ok: boolean;
  host: HostConfig;
  state: HostRuntimeState;
  mode: DshAuthMode;
}

export interface SshConfigHostEntry {
  alias: string;
  hostname?: string;
  user?: string;
  port?: number;
  identityFile?: string;
  sourceFile?: string;
}

export interface ChangelogEntry {
  version: string;
  date?: string;
  title?: string;
  items: string[];
  raw?: string;
}

export interface CliVersionInfo {
  cliVersion: string;
  desktopVersion?: string;
  lsVersion?: string;
  latestVersion?: string;
  updateAvailable?: boolean;
  changelog?: ChangelogEntry[];
}

export interface ProjectItem {
  id: string;
  name: string;
  hostId: string;
  folders: string[];
  defaultModel?: string;
  defaultMode?: string;
  defaultAgent?: string;
  pinned?: boolean;
  createdAt?: string;
  updatedAt: string;
}

export interface CloneWorkspaceRequest {
  hostId?: string;
  sourceMode: 'git_url' | 'local_bundle';
  gitUrl?: string;
  localPath?: string;
  targetPath: string;
  branch?: string;
}

export interface CloneWorkspaceResult {
  ok: boolean;
  workspace: string;
  branch?: string;
  output?: string;
}

export interface ImageAttachment {
  /** Base64 data (without data: prefix) for uploads, or omitted when url/path is used */
  data?: string;
  mimeType: string;
  mediaType?: string;
  attachmentId?: string;
  bytes?: number;
  width?: number;
  height?: number;
  originalDimensions?: { width: number; height: number };
  name?: string;
  /** Local/remote path or proxied /api/media URL */
  path?: string;
  url?: string;
}

export interface ToolLocation {
  path?: string;
  line?: number;
  endLine?: number;
  [key: string]: unknown;
}

export type CortexStepKind =
  | 'agencyToolCall'
  | 'askQuestion'
  | 'browserSubagent'
  | 'checkpoint'
  | 'clickBrowserPixel'
  | 'codeAction'
  | 'codeSearch'
  | 'ephemeralMessage'
  | 'errorMessage'
  | 'find'
  | 'generateImage'
  | 'generic'
  | 'grepSearch'
  | 'invokeSubagent'
  | 'listDirectory'
  | 'mcpTool'
  | 'openBrowserUrl'
  | 'plannerResponse'
  | 'runCommand'
  | 'systemMessage'
  | 'userInput'
  | 'viewFile';

export type ExtendedCortexStepKind =
  | CortexStepKind
  | 'bash'
  | 'read'
  | 'write'
  | 'edit'
  | 'applyPatch'
  | 'glob'
  | 'grep'
  | 'webFetch'
  | 'subagent'
  | 'workflow'
  | 'todoWrite'
  | 'goal'
  | 'planMode'
  | 'a2ui'
  | 'present'
  | 'swarm'
  | 'runWorkflow'
  | 'schedule'
  | 'manageTask'
  | 'searchWeb'
  | 'updateSteps'
  | 'updateFocus'
  | 'compaction';
export type WorkStepKind = ExtendedCortexStepKind;

export interface FileAttachment {
  name: string;
  path?: string;
  mimeType: string;
  textContent?: string;
  data?: string;
  receiptId?: string;
  attachmentId?: string;
  bytes?: number;
  size: number;
}

export interface PastedTextChip {
  id: string;
  index: number;
  lineCount: number;
  charCount: number;
  text: string;
}

export type ArtifactKind =
  | 'plan'
  | 'walkthrough'
  | 'task'
  | 'image'
  | 'audio'
  | 'video'
  | 'mermaid'
  | 'json'
  | 'code'
  | 'csv'
  | 'html'
  | 'pdf'
  | 'file';

export interface ArtifactMetadata {
  summary?: string;
  userFacing?: boolean;
  requestFeedback?: boolean;
  updatedAt?: string;
  reviewStatus?: 'unreviewed' | 'commented' | 'approved';
}

export interface ArtifactRef {
  name: string;
  relPath?: string;
  path?: string;
  kind?: ArtifactKind;
  summary?: string;
  userFacing?: boolean;
  requestFeedback?: boolean;
  metadata?: ArtifactMetadata;
}

export interface ArtifactSummary {
  name: string;
  relPath?: string;
  size: number;
  updatedAt: string;
  kind?: ArtifactKind;
  mimeType?: string;
  summary?: string;
  userFacing?: boolean;
  requestFeedback?: boolean;
  reviewStatus?: 'unreviewed' | 'commented' | 'approved';
  metadata?: ArtifactMetadata;
}

export interface ArtifactRevision {
  version: number;
  label: string;
  stepIndex?: number;
  createdAt: string;
  content: string;
  summary?: string;
  requestFeedback?: boolean;
  toolName?: string;
}

export interface QueuedMessage {
  id: string;
  text: string;
  images?: ImageAttachment[];
  attachments?: FileAttachment[];
  mcpContexts?: McpAppContextAttachment[];
  createdAt: string;
  status: 'queued' | 'sending';
}

export interface SideQuestionThread {
  id: string;
  sessionId: string;
  anchorMessageId?: string;
  anchorQuote?: string;
  question: string;
  answer: string;
  thinking?: string;
  model?: string;
  thoughtLevel?: string;
  tools?: ToolCallItem[];
  ephemeralSessionId?: string;
  canCancel?: boolean;
  status: 'running' | 'done' | 'error' | 'canceled';
  createdAt: string;
  followUps?: Array<{ q: string; a: string; thinking?: string; tools?: ToolCallItem[] }>;
}

export interface AskQuestionOption {
  id: string;
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface AskQuestionItem {
  id?: string;
  prompt: string;
  question?: string;
  multiple?: boolean;
  isMultiSelect?: boolean;
  allowWriteIn?: boolean;
  options: AskQuestionOption[];
  selectedIds?: string[];
  writeInText?: string;
}

export interface AskQuestionAnswer {
  questionIndex: number;
  selectedIds?: string[];
  writeInText?: string;
}

export interface PlanReviewPayload {
  approveOptionLabel: string;
  planMarkdown: string;
  title?: string;
}

export interface AskQuestionPayload {
  id: string;
  prompt: string;
  question?: string;
  multiple?: boolean;
  allowWriteIn?: boolean;
  options: AskQuestionOption[];
  questions?: AskQuestionItem[];
  answers?: AskQuestionAnswer[];
  selectedIds?: string[];
  writeInText?: string;
  callId?: string;
  eventId?: string;
  planReview?: PlanReviewPayload;
  continued?: boolean;
  state: 'pending' | 'submitted' | 'dismissed';
}

export interface MessageFeedback {
  rating: 'positive' | 'negative';
  reasons?: string[];
  comment?: string;
}

export interface WorkflowAgentCard {
  id: string;
  role: string;
  conversationId?: string;
  model?: string;
  workspaceMode?: string;
  status: 'running' | 'done' | 'error';
  summary?: string;
}

export interface WorkflowPhaseInfo {
  name: string;
  status: 'pending' | 'running' | 'done' | 'error';
  logs: string[];
  agents: WorkflowAgentCard[];
}

export interface WorkflowRunState {
  description?: string;
  status: 'running' | 'done' | 'error';
  phases: WorkflowPhaseInfo[];
  logs: string[];
  agents: WorkflowAgentCard[];
  output?: string;
}

export interface ScheduleStepInfo {
  kind: 'timer' | 'cron';
  durationSeconds?: number;
  cronExpression?: string;
  prompt: string;
  isDaemon?: boolean;
  exactTiming?: boolean;
  maxIterations?: number;
  expiresAt?: string;
  remainingSec?: number;
}

export interface CompactionStepInfo {
  summarizedSteps?: number;
  savedTokens?: number;
  beforeTokens?: number;
  afterTokens?: number;
  summary?: string;
}

export interface SourceCitation {
  title: string;
  url: string;
  domain?: string;
  snippet?: string;
}

export interface McpAppCspConfig {
  connectDomains?: string[];
  resourceDomains?: string[];
  frameDomains?: string[];
  baseUriDomains?: string[];
}

export interface McpAppToolBinding {
  serverName: string;
  toolName: string;
  resourceUri: string;
  surface?: 'inline' | 'aux_pane' | 'global';
  prefersBorder?: boolean;
  csp?: McpAppCspConfig;
}

export interface McpAppEntrypoint {
  id: string;
  serverName: string;
  toolName?: string;
  title: string;
  description?: string;
  resourceUri: string;
  surface: 'inline' | 'aux_pane' | 'global';
  prefersBorder?: boolean;
  csp?: McpAppCspConfig;
  hostId?: string;
}

export interface McpAppResourceResult {
  uri: string;
  serverName: string;
  mimeType: string;
  html: string;
  prefersBorder?: boolean;
  csp?: McpAppCspConfig;
}

export interface McpAppContextAttachment {
  id?: string;
  serverName: string;
  uri?: string;
  title?: string;
  text?: string;
  resourceUri?: string;
  mimeType?: string;
}

export type McpResourceContext = McpAppContextAttachment;
export type McpAppUiResource = McpAppResourceResult;

export interface McpAppToolCallResult {
  content?: unknown;
  structuredContent?: unknown;
  isError?: boolean;
  [key: string]: unknown;
}

export interface AuthTicketResponse {
  ticket: string;
  expiresAt: string;
}

export type TurnErrorKind =
  | 'suspension_403'
  | 'quota_billing_403'
  | 'wallet_empty'
  | 'auth_required'
  | 'stream_idle'
  | 'generic';

export interface TurnErrorNotice {
  kind: TurnErrorKind;
  code?: number | string;
  title: string;
  message: string;
  appealUrl?: string;
  actionLabel?: string;
  canSwitchModel?: boolean;
  canUseAiCredits?: boolean;
  canReauth?: boolean;
  canRetry?: boolean;
  rawError?: string;
  createdAt: string;
}

export type TrajectorySegment =
  | {
      id: string;
      kind: 'thought';
      text: string;
      startedAt?: string;
      completedAt?: string;
      durationMs?: number;
      streaming?: boolean;
    }
  | {
      id: string;
      kind: 'tool';
      toolCallId: string;
    }
  | {
      id: string;
      kind: 'text';
      text: string;
    }
  | {
      id: string;
      kind: 'compaction';
      info: CompactionStepInfo;
    }
  | {
      id: string;
      kind: 'error';
      notice: TurnErrorNotice;
    };

export interface ToolCallItem {
  id: string;
  name: string;
  kind?: string;
  stepKind?: CortexStepKind;
  extendedStepKind?: ExtendedCortexStepKind;
  target: string;
  status: 'running' | 'done' | 'error' | 'canceled';
  output?: string;
  truncated?: boolean;
  fullStepIndex?: number;
  exitCode?: number;
  cwd?: string;
  diff?: string;
  subagentSessionId?: string;
  subagentRole?: string;
  subagentModel?: string;
  subagentStatus?: 'working' | 'blocked' | 'error' | 'done';
  mediaPaths?: string[];
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: unknown;
  locations?: ToolLocation[];
  meta?: Record<string, unknown>;
  workflowState?: WorkflowRunState;
  scheduleInfo?: ScheduleStepInfo;
  mcpApp?: McpAppToolBinding;
  sources?: SourceCitation[];
  startedAt?: string;
  completedAt?: string;
}

export interface A2UICardData {
  id: string;
  toolCallId?: string;
  callId?: string;
  toolName: string;
  /** 'core' for /api/a2ui-host/core.html, 'app' for /api/a2ui-host/app.html (Mermaid / heavy visual / a2ui_dock) */
  renderer: 'core' | 'app';
  placement?: 'answer' | 'inline' | 'aux_pane' | 'dock';
  surfaceId?: string;
  surfaceIds?: string[];
  update?: boolean;
  deleteSurface?: string;
  answered?: boolean;
  isAsk?: boolean;
  askStatus?: 'pending' | 'submitted' | 'answered' | 'skipped' | 'timeout' | 'timed_out';
  askToken?: string;
  title?: string;
  /** Compiled A2UI 1.0 JSON messages (from DSH dsh-genui-a2ui meta.messages) */
  messages?: unknown[];
  /** Streaming raw A2UI Express DSL for live pending a2ui_ask */
  expressUi?: string;
  /** Structured A2UI payload / surface JSON passed into the renderer iframe */
  payload: Record<string, unknown>;
  rawInput?: unknown;
  isError?: boolean;
  errorText?: string;
  createdAt: string;
}

export interface SandboxRefusalInfo {
  toolName: string;
  reason: string;
  command?: string;
  suggestedAction?: string;
}

export interface ApprovalOption {
  optionId: string;
  name: string;
  kind: string; // e.g. 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always'
}

export interface ApprovalRequest {
  id: string;
  sessionId: string;
  hostId: string;
  hostName: string;
  eventId?: string;
  clientId?: string;
  title: string;
  toolName?: string;
  command: string;
  cwd: string;
  toolCallId?: string;
  rawInput?: unknown;
  diff?: string;
  locations?: ToolLocation[];
  reason?: string;
  subagentTitle?: string;
  subagentSessionId?: string;
  forceAsk?: boolean;
  suggestedScope?: string;
  scopeKind?: 'command_prefix' | 'path_glob' | 'domain' | 'tool';
  editedScope?: string;
  rejectFeedback?: string;
  sandboxRefusal?: SandboxRefusalInfo;
  options: ApprovalOption[];
  state: 'pending' | 'approved' | 'rejected' | 'cancelled';
  createdAt: string;
}

export interface PlanStep {
  id?: string;
  content: string;
  status: 'pending' | 'in_progress' | 'completed' | 'done' | 'skipped' | 'failed';
  priority?: string;
}

// ======================== DSH Native Domain Types ========================

export type GoalPhase = 'active' | 'paused' | 'completed' | 'blocked' | 'cleared';

export interface GoalSnapshot {
  id: string;
  revision: number;
  objective: string;
  phase: GoalPhase;
  armed?: boolean;
  round?: number;
  roundsStarted?: number;
  maxGoalRounds?: number;
  blockedReason?: string;
  blockedReasonCode?: string;
  updatedAt?: string;
}

export interface TodoItem {
  id?: string;
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export interface PlanModeState {
  active: boolean;
  planMarkdown?: string;
  awaitingReview?: boolean;
  updatedAt?: string;
}

export interface SubagentNode {
  id: string;
  name: string;
  childSessionId?: string;
  parentSessionId?: string;
  mode: 'one-shot' | 'continuable' | 'external' | 'diagnostic';
  status: 'running' | 'inactive' | 'completed' | 'failed' | 'corrupt' | 'unavailable' | string;
  description?: string;
  model?: string;
  provider?: string;
  reasoningEffort?: string;
  updatedAt?: string;
}

export interface SubagentTreeState {
  active: boolean;
  sessionId: string;
  runningCount: number;
  concurrencyLimit?: number;
  nodes: SubagentNode[];
  updatedAt: string;
}

export interface AgentPresetEntry {
  id: string;
  name: string;
  description?: string;
  trust?: string;
  builtin?: boolean;
  isDefault?: boolean;
  broken?: boolean;
  active?: boolean;
}

export interface AgentPresetDocument {
  id: string;
  name: string;
  description?: string;
  content?: string;
  raw?: unknown;
}

export interface PermissionPresetOption {
  id: string;
  name: string;
  description?: string;
  active?: boolean;
}

export interface LlmProviderInfo {
  id: string;
  name: string;
  kind?: string;
  configured?: boolean;
  routable?: boolean;
  settingsNs?: string;
  credentialRefs?: string[];
  modelsCount?: number;
  error?: string;
}

export interface LlmDiscoveredModel {
  id: string;
  name?: string;
  description?: string;
}

export interface CredentialSlotInfo {
  ref: string;
  configured: boolean;
  source?: string;
  label?: string;
  updatedAt?: string;
}

export interface DshSettingsNamespaceView {
  ns: string;
  title?: string;
  description?: string;
  revision?: number;
  values: Record<string, unknown>;
  schema?: Record<string, unknown>;
}

export interface DshScheduleDelivery {
  id: string;
  taskId: string;
  status: string;
  startedAt: string;
  finishedAt?: string;
  sessionId?: string;
  summary?: string;
  error?: string;
}

export interface OfficeRenderResult {
  path: string;
  mimeType: string;
  pdfUrl: string;
  bytes: number;
}

export interface SessionConfigOptionValue {
  value: string;
  name?: string;
  description?: string;
}

export interface SessionConfigOption {
  id: string;
  name?: string;
  category?: string;
  type?: string;
  currentValue?: string;
  options?: SessionConfigOptionValue[];
}

export interface SlashCommandItem {
  name: string; // Always starts with '/'
  description: string;
  inputHint?: string;
  source: 'dsh' | 'acp' | 'plugin' | 'builtin' | 'workflow' | 'skill' | 'mcp';
  pluginName?: string;
  clientAction?: string;
}

export interface SessionModeInfo {
  id: string;
  name: string;
  description?: string;
}

export interface SessionUsageStats {
  used?: number;
  size?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cacheReadTokens?: number;
  cachedWriteTokens?: number;
  cacheWriteTokens?: number;
  thoughtTokens?: number;
  reasoningTokens?: number;
  totalTokens?: number;
  cwmEstTokens?: number;
  autoCompactThreshold?: number;
}

export interface McpAppCardInstance {
  id: string;
  toolCallId: string;
  binding: McpAppToolBinding;
  title?: string;
  input?: unknown;
  output?: unknown;
  isError?: boolean;
  createdAt: string;
}

export interface ChatMessage {
  id: string;
  /** Original DSH host MessageData.id for feedback/reference correlation */
  hostMessageId?: string;
  /** Sequence number from DSH event log */
  seq?: number;
  role: 'user' | 'assistant';
  time: string;
  timestamp?: string;
  createdAt?: string;
  startStepIndex?: number;
  endStepIndex?: number;
  text: string;
  thinking?: string;
  stepKind?: CortexStepKind;
  extendedStepKind?: ExtendedCortexStepKind;
  durationMs?: number;
  thoughtDurationMs?: number;
  interrupted?: boolean;
  cleared?: boolean;
  images?: ImageAttachment[];
  attachments?: FileAttachment[];
  tools?: ToolCallItem[];
  segments?: TrajectorySegment[];
  a2uiCards?: A2UICardData[];
  mcpAppCards?: McpAppCardInstance[];
  artifacts?: ArtifactRef[];
  askQuestion?: AskQuestionPayload;
  errorNotice?: TurnErrorNotice;
  compactionInfo?: CompactionStepInfo;
  sources?: SourceCitation[];
  feedback?: MessageFeedback;
  editedAt?: string;
  streaming?: boolean;
  approval?: ApprovalRequest;
}

export type SessionEngine = 'dsh-live' | 'dsh-peer' | 'dsh-archived';
export type SessionStatus = 'running' | 'approval' | 'idle' | 'readonly';

export interface SwarmMemberInfo {
  name: string;
  conversationId?: string;
  sessionId?: string;
  role?: string;
  state: 'waiting' | 'working' | 'stopped' | 'killed' | string;
  model?: string;
  workspaceMode?: 'inherit' | 'share' | 'branch' | string;
  phase?: string;
  channels?: string[];
  nowBlurb?: string;
  lastSeq?: number;
}

export interface SwarmBoardMessage {
  seq: number;
  agent: string;
  text: string;
  time?: string;
  channel?: string;
  isDone?: boolean;
  isStall?: boolean;
  mentions?: string[];
  requestId?: string;
}

export interface SwarmReelFrame {
  id: string;
  path: string;
  caption?: string;
  agent?: string;
  seq?: number;
  timestamp?: string;
}

export interface SwarmOverviewData {
  goalTitle?: string;
  goalLine?: string;
  runningSummary?: string;
  tasksDone?: number;
  tasksTotal?: number;
  tasksBlocked?: number;
  tasks?: Record<string, string>;
  threads?: Array<{ id?: string; title: string; status?: string; summary?: string }>;
  attention?: Array<{ title: string; detail?: string; agent?: string; severity?: string }>;
  milestones?: Array<{ title: string; done?: boolean; time?: string }>;
  risks?: string[];
  now?: Record<string, string>;
  hasViewHtml?: boolean;
  viewHtml?: string;
}

export interface SwarmState {
  active: boolean;
  swarmId?: string;
  title?: string;
  backend?: string;
  createdAt?: string;
  overview: SwarmOverviewData;
  members: SwarmMemberInfo[];
  messages: SwarmBoardMessage[];
  channels: string[];
  reel: SwarmReelFrame[];
  latestPost?: SwarmBoardMessage;
  updatedAt: string;
}

export interface BgTaskItem {
  id: string;
  sessionId: string;
  hostId: string;
  kind: 'command' | 'daemon' | 'timer' | 'cron';
  title: string;
  command?: string;
  status: 'running' | 'done' | 'error' | 'killed';
  pid?: number;
  isDaemon?: boolean;
  startedAt: string;
  finishedAt?: string;
  durationSeconds?: number;
  remainingSec?: number;
  cronExpression?: string;
  logPath?: string;
  logTail?: string;
  canSendInput?: boolean;
}

export interface SessionLineageNode {
  id: string;
  rawId?: string;
  title?: string;
  turnIndex?: number;
}

export interface UnifiedSession {
  id: string; // e.g. dsh:<hostId>:<rawId>
  rawId: string;
  hostId: string;
  hostName: string;
  peerHostId?: string;
  workspaceId?: string;
  platform: 'darwin' | 'linux';
  engine: SessionEngine;
  title: string;
  workspace: string;
  additionalDirs?: string[];
  projectId?: string;
  parentConversationId?: string;
  rootConversationId?: string;
  nestingDepth?: number;
  agent?: string;
  model: string;
  mode?: string;
  focus?: string;
  sizeBytes?: number;
  agentPresetId?: string;
  permissionPresetId?: string;
  goal?: GoalSnapshot | null;
  planMode?: PlanModeState | null;
  todos?: TodoItem[];
  availableModes?: SessionModeInfo[];
  configOptions?: SessionConfigOption[];
  availableCommands?: SlashCommandItem[];
  plan?: PlanStep[];
  usage?: SessionUsageStats;
  errorNotice?: TurnErrorNotice;
  status: SessionStatus;
  archived: boolean;
  pinned?: boolean;
  starred?: boolean;
  unread?: boolean;
  unreadCount?: number;
  lastViewedAt?: string;
  groupId?: string;
  tags?: string[];
  thoughtLevel?: string;
  activeTasksCount?: number;
  activeSubagentsCount?: number;
  hasSwarm?: boolean;
  subagents?: SubagentTreeState;
  requiresBranchConfirmation?: boolean;
  lineage?: SessionLineageNode[];
  updatedAt: string;
  messages: ChatMessage[];
  totalMessages?: number;
  queuedMessages?: QueuedMessage[];
  sideQuestions?: SideQuestionThread[];
  feedbackByMessageId?: Record<string, 'positive' | 'negative'>;
  terminalLog: string[];
}

export interface SessionSearchMatch {
  sessionId: string;
  rawId: string;
  hostId: string;
  title: string;
  workspace: string;
  snippet: string;
  matchedIn: 'title' | 'user' | 'assistant' | 'workspace';
  stepIndex?: number;
  updatedAt: string;
}

export interface SessionMetaOverride {
  title?: string;
  archived?: boolean;
  pinned?: boolean;
  starred?: boolean;
  unread?: boolean;
  lastViewedAt?: string;
  groupId?: string;
  tags?: string[];
  model?: string;
  mode?: string;
  thoughtLevel?: string;
  workspace?: string;
  additionalDirs?: string[];
  projectId?: string;
  agent?: string;
  parentConversationId?: string;
  rootConversationId?: string;
  agentPresetId?: string;
  permissionPresetId?: string;
}

export type ExtendedMentionKind =
  | 'file'
  | 'folder'
  | 'conversation'
  | 'skill'
  | 'agent'
  | 'rule'
  | 'mcp'
  | 'diff'
  | 'terminal'
  | 'url';

export interface MentionItem {
  kind: 'file' | 'folder' | 'conversation' | 'skill';
  extendedKind?: ExtendedMentionKind;
  label: string;
  value: string;
  detail?: string;
  uri?: string;
  mimeType?: string;
  startLine?: number;
  endLine?: number;
}

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  eager?: boolean;
  enabled?: boolean;
  hasUi?: boolean;
  uiResourceUri?: string;
}

export interface McpResourceInfo {
  uri: string;
  name?: string;
  description?: string;
  mimeType?: string;
  isApp?: boolean;
}

export interface McpPromptInfo {
  name: string;
  description?: string;
  arguments?: Array<{ name: string; description?: string; required?: boolean }>;
}

export interface McpVariableSpec {
  name: string;
  title?: string;
  description?: string;
  secret?: boolean;
  required?: boolean;
  value?: string;
}

export type PluginVariableSpec = McpVariableSpec;

export interface McpServerInfo {
  name: string;
  status: string;
  scope?: 'global' | 'workspace' | 'plugin';
  pluginDir?: string;
  transport?: string;
  source?: string;
  toolsCount?: number;
  type?: 'stdio' | 'http';
  commandOrUrl?: string;
  args?: string[];
  cwd?: string;
  timeoutSeconds?: number;
  disabled?: boolean;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  tools?: string[];
  enabledTools?: string[];
  eagerTools?: string[];
  toolDetails?: McpToolInfo[];
  resources?: McpResourceInfo[];
  prompts?: McpPromptInfo[];
  variables?: McpVariableSpec[];
  errorMessage?: string;
  authRequired?: boolean;
  oauthUrl?: string;
}

export interface ModelInfo {
  id: string;
  name: string;
  provider?: string;
  providerName?: string;
  family?: string;
  baseId?: string;
  effort?: string;
  defaultEffort?: string;
  availableEfforts?: string[];
  remainingPercent?: number;
  remoteAvailable?: boolean;
  isDefault?: boolean;
  source?: 'dsh' | 'cli' | 'acp';
}

export interface PluginInfo {
  name: string;
  dir?: string;
  id?: string;
  displayName?: string;
  enabled: boolean;
  version?: string;
  bundleName?: string;
  fiberPhase?: string;
  source?: string;
  scope?: 'builtin' | 'global' | 'workspace';
  isBuiltin?: boolean;
  updatable?: boolean;
  needsSetup?: boolean;
  needsSignIn?: boolean;
  logo?: string;
  author?: string;
  homepage?: string;
  repository?: string;
  readme?: string;
  suggestedPrompts?: string[];
  components?: string;
  description?: string;
  skills?: string[];
  agents?: string[];
  rules?: string[];
  hooks?: string[];
  mcpServers?: string[];
  variables?: McpVariableSpec[];
}

export interface MarketplaceEntry {
  id: string;
  slug: string;
  marketplace: string;
  name: string;
  displayName?: string;
  kind: 'plugin' | 'skill';
  description: string;
  shelf?: string;
  author?: string;
  isPartner?: boolean;
  version?: string;
  logo?: string;
  installed?: boolean;
  enabled?: boolean;
  installDir?: string;
  tags?: string[];
}

export interface MarketplaceShelf {
  id: string;
  name: string;
  description?: string;
  entries: MarketplaceEntry[];
  totalCount?: number;
}

export interface MarketplaceCatalogResult {
  shelves: MarketplaceShelf[];
  entries: MarketplaceEntry[];
  linkedMarketplaces?: Array<{ name: string; target: string }>;
  marketplaceDisabled?: boolean;
  pluginsDisabled?: boolean;
}

export interface PluginAccountEntry {
  name: string;
  label?: string;
  identity?: string;
  isDefault?: boolean;
  connectedAt?: string;
}

export interface PluginAccountInfo {
  providerId: string;
  pluginDir: string;
  pluginName: string;
  displayName: string;
  signedIn: boolean;
  identity?: string;
  clis?: string[];
  accounts: PluginAccountEntry[];
  authUrl?: string;
}

export type PluginAuthProviderInfo = PluginAccountInfo;

export interface FeedItem {
  id: string;
  sessionId: string;
  hostId: string;
  hostName: string;
  sessionTitle: string;
  workspace: string;
  kind: 'approval' | 'question' | 'running' | 'completed' | 'error';
  summary: string;
  planProgress?: { done: number; total: number };
  approval?: ApprovalRequest;
  askQuestion?: AskQuestionPayload;
  errorNotice?: TurnErrorNotice;
  unread?: boolean;
  dismissed?: boolean;
  updatedAt: string;
}

export interface FileTreeEntry {
  name: string;
  path: string;
  kind: 'file' | 'dir';
  size?: number;
  vcsStatus?: string;
  children?: FileTreeEntry[];
}

export interface FileContentResult {
  path: string;
  name: string;
  mimeType: string;
  size: number;
  binary: boolean;
  truncated: boolean;
  offset?: number;
  nextOffset?: number;
  totalLines?: number;
  content?: string;
  mediaUrl?: string;
}

export interface CodeSearchMatch {
  path: string;
  line: number;
  column?: number;
  preview: string;
}

export interface GitBranchInfo {
  name: string;
  current: boolean;
  remote?: string;
  ahead?: number;
  behind?: number;
}

export interface ReviewComment {
  id: string;
  targetType: 'file' | 'diff' | 'artifact';
  path: string;
  line?: number;
  endLine?: number;
  side?: 'left' | 'right';
  snippet?: string;
  text: string;
  createdAt: string;
  updatedAt?: string;
}

export interface SkillItem {
  id: string;
  name: string;
  scope: 'global' | 'workspace' | 'plugin';
  originScope?: 'global' | 'workspace' | 'plugin' | 'builtin' | 'cross-agent';
  isBuiltin?: boolean;
  isCrossAgent?: boolean;
  hostId: string;
  path: string;
  description?: string;
  inputHint?: string;
  disableSlashCommand?: boolean;
  companionFiles?: string[];
  content?: string;
  enabled?: boolean;
}

export interface RuleItem {
  id: string;
  name: string;
  scope: 'global' | 'workspace' | 'plugin';
  originScope?: 'global' | 'workspace' | 'plugin' | 'ancestor' | 'subdirectory';
  tier?: 1 | 2 | 3 | 4 | 5;
  trigger?: 'always_on' | 'model_decision' | 'glob' | 'manual';
  globs?: string[];
  sizeBytes?: number;
  estTokens?: number;
  overCapWarning?: boolean;
  hostId: string;
  path: string;
  description?: string;
  content?: string;
  enabled?: boolean;
}

export interface WorkflowItem {
  id: string;
  name: string;
  scope: 'global' | 'workspace' | 'plugin';
  hostId: string;
  path: string;
  kind?: 'markdown' | 'python';
  legacy?: boolean;
  schema?: Record<string, unknown>;
  migratedToSkillPath?: string;
  description?: string;
  content?: string;
  enabled?: boolean;
}

export interface CustomAgentItem {
  id: string;
  name: string;
  scope: 'global' | 'workspace' | 'plugin' | 'builtin';
  hostId: string;
  path: string;
  description?: string;
  model?: string;
  subagent?: boolean;
  mainAgent?: boolean;
  tools?: string[];
  skills?: string[];
  plugins?: string[];
  rules?: string[];
  excludeDefaultComponents?: boolean;
  content?: string;
  promptBody?: string;
  enabled?: boolean;
}

export interface HookItem {
  id: string;
  event: 'SessionStart' | 'PreToolUse' | 'PostToolUse' | 'PreInvocation' | 'PostInvocation' | 'Stop' | string;
  name?: string;
  matcher?: string;
  command: string;
  timeout?: number;
  enabled: boolean;
  scope: 'global' | 'workspace' | 'plugin';
  hostId: string;
  configPath: string;
  pluginDir?: string;
  misplacedWarning?: boolean;
}

export interface AutomationAgentPermissions {
  workspaceUris?: string[];
  accessGrants?: string[];
}

export interface AutomationTriggerRun {
  id: string;
  startedAt: string;
  finishedAt?: string;
  status: 'ok' | 'error' | 'running';
  sessionId?: string;
  error?: string;
}

export interface AutomationTrigger {
  id: string;
  name: string;
  hostId: string;
  workspace: string;
  schedule: string;
  scheduleKind?: 'cron' | 'once';
  runAt?: string;
  durationSeconds?: number;
  exactTiming?: boolean;
  maxIterations?: number;
  reuseConversation?: boolean;
  agentPermissions?: AutomationAgentPermissions;
  timezone?: string;
  prompt: string;
  model?: string;
  mode?: string;
  enabled: boolean;
  paused?: boolean;
  updatedAt?: string;
  sessionId?: string;
  source: 'dsh' | 'dsh-mobile';
  lastRunAt?: string;
  lastStatus?: 'ok' | 'error' | 'running';
  lastError?: string;
  lastSessionId?: string;
  nextRunAt?: string;
  runs?: AutomationTriggerRun[];
}

export interface TerminalTab {
  id: string;
  hostId: string;
  sessionId?: string;
  dshTerminalId?: string;
  backend?: 'dsh-mux' | 'ssh-pty';
  cwd: string;
  title: string;
  status: 'running' | 'closed';
  createdAt: string;
}

export interface AccountInfo {
  name?: string;
  email?: string;
  planName?: string;
  signedIn?: boolean;
  balance?: number;
  currency?: string;
  grantedBalance?: number;
  toppedUpBalance?: number;
  hasRunningTasks?: boolean;
  promptCredits?: number;
  flowCredits?: number;
  monthlyPromptCredits?: number;
  monthlyFlowCredits?: number;
  walletEmpty?: boolean;
  authNotice?: string;
  source: 'dsh' | 'cli';
}

export interface DiagnosticsInfo {
  uptimeSec: number;
  seq: number;
  hosts: HostConfig[];
  hostStates: HostRuntimeState[];
  harnessVersions?: Record<string, string>;
  acpVersions?: Record<string, string>;
  cliVersions?: Record<string, string>;
  desktopVersions?: Record<string, string>;
  recentErrors?: Array<{ ts: string; source: string; message: string }>;
}

export interface QuotaEntry {
  group: string;
  window: string;
  remainingPercent: number;
  resetAt: string;
  burnRatePerHour?: number;
  estimatedDepletionAt?: string;
}

export interface UsageInfo {
  hostId?: string;
  entries: QuotaEntry[];
  promptCredits?: number;
  flowCredits?: number;
  raw: string;
  fetchedAt: string;
}

export interface PermissionGrantRule {
  id?: string;
  effect: 'allow' | 'ask' | 'deny';
  tool: string;
  pattern?: string;
  scope?: 'global' | 'workspace';
  workspace?: string;
}

export interface MobileSettings {
  notificationsEnabled: boolean;
  pushEnabled: boolean;
  pushOnApproval: boolean;
  pushOnComplete: boolean;
  pushOnQuestion?: boolean;
  pushOnError?: boolean;
  defaultHostId?: string;
  defaultModel?: string;
  defaultThoughtLevel?: string;
  defaultMode?: string;
  defaultAgent?: string;
  turboSkipPermissions?: boolean;
  theme?: ThemeSettingMode;
  lightColorScheme?: 'archive' | 'dsh-light';
  darkColorScheme?: 'terminal' | 'dsh-dark';
  oledBlack?: boolean;
  accentColor?: string;
  hapticsEnabled?: boolean;
  compactList?: boolean;
  foldTraceDefault?: boolean;
  bootSplashEnabled?: boolean;
  conversationWidth?: 'narrow' | 'default' | 'wide' | 'fill';
  artifactWidth?: 'default' | 'wide' | 'fill';
  fontSize?: 'sm' | 'md' | 'lg';
  verboseConversationSteps?: boolean;
  verbosity?: 'low' | 'medium' | 'high';
  showThinking?: boolean;
  contextUsageIndicatorEnabled?: boolean;
  queuedMessageDeliveryStrategy?: 'queue' | 'send_immediately';
  sendMessageShortcut?: 'enter' | 'modEnter';
  enterToSendOnMobile?: boolean;
  cascadeAutoExecutionPolicy?:
    | 'eager'
    | 'sandbox'
    | 'auto'
    | 'off'
    | 'always-proceed'
    | 'request-review'
    | 'strict'
    | 'proceed-in-sandbox';
  enableTerminalSandbox?: boolean;
  nonWorkspaceFileAccessPolicy?: 'ask' | 'allow' | 'deny';
  internetAccessPolicy?: 'allow' | 'ask' | 'deny';
  artifactReviewPolicy?: 'manual' | 'auto';
  permissionGrants?: PermissionGrantRule[];
  commandAllowlist?: string[];
  commandDenylist?: string[];
  autoCompactThreshold?: number;
  editorMode?: 'default' | 'vim';
  useAiCredits?: boolean;
  enableTelemetry?: boolean;
  shellSetupScript?: string;
  defaultLinkOpenTarget?: 'preview' | 'external';
  soundEnabled?: boolean;
  soundVolume?: number;
  hideAccountInfo?: boolean;
  sortBy?: 'last_updated' | 'last_user_prompt' | 'size' | 'custom' | 'device';
  groupBy?: 'workspace' | 'host' | 'groupId' | 'none';
  sessionGroups?: string[];
  customSessionOrder?: string[];
}

export interface PushSubscriptionInput {
  endpoint: string;
  expirationTime?: number | null;
  keys: {
    p256dh: string;
    auth: string;
  };
}

export interface NativeDevicePushToken {
  token: string;
  platform: 'ios' | 'android';
  label?: string;
  registeredAt?: string;
}

export interface PairInfo {
  token: string;
  localUrl: string;
  lanUrls: string[];
  tailscaleUrls: string[];
  tailscaleHttpsUrl: string | null;
  port: number;
}

export interface GitChangedFile {
  path: string;
  status: string;
  indexStatus?: string;
  worktreeStatus?: string;
  origPath?: string;
  adds: number;
  dels: number;
  staged?: boolean;
  untracked?: boolean;
}

export interface GitStatusResult {
  isRepo: boolean;
  repoRoot: string;
  branch: string;
  ahead?: number;
  behind?: number;
  files: GitChangedFile[];
}

export interface GitDiffResult {
  diff: string;
  truncated: boolean;
  cached?: boolean;
}

export interface GitCommitInfo {
  sha: string;
  shortSha: string;
  author: string;
  email?: string;
  date: string;
  message: string;
  subject: string;
  refs?: string[];
  parents?: string[];
  graphPrefix?: string;
}

export interface GitCommitDetail {
  commit: GitCommitInfo;
  files: GitChangedFile[];
  diff: string;
  stat?: string;
}

export interface BootstrapPayload {
  hosts: HostConfig[];
  hostStates: HostRuntimeState[];
  sessions: UnifiedSession[];
  pendingApprovals: ApprovalRequest[];
  settings: MobileSettings;
  models: ModelInfo[];
  plugins: PluginInfo[];
  slashCommands: SlashCommandItem[];
  usage: UsageInfo | null;
  vapidPublicKey: string;
  pairInfo: PairInfo;
  seq: number;
  groups?: string[];
  triggers?: AutomationTrigger[];
  feeds?: FeedItem[];
  projects?: ProjectItem[];
  agentPresets?: AgentPresetEntry[];
  permissionPresets?: PermissionPresetOption[];
}

export type WsEvent =
  | {
      type: 'snapshot';
      hosts: HostConfig[];
      hostStates: HostRuntimeState[];
      sessions: UnifiedSession[];
      pendingApprovals: ApprovalRequest[];
      settings: MobileSettings;
      models: ModelInfo[];
      plugins?: PluginInfo[];
      slashCommands: SlashCommandItem[];
      usage?: UsageInfo | null;
      groups?: string[];
      triggers?: AutomationTrigger[];
      feeds?: FeedItem[];
      projects?: ProjectItem[];
      agentPresets?: AgentPresetEntry[];
      permissionPresets?: PermissionPresetOption[];
      vapidPublicKey: string;
      seq?: number;
      ts?: string;
    }
  | {
      type: 'catchup';
      events: WsEnvelope[];
      currentSeq: number;
      seq?: number;
      ts?: string;
    }
  | {
      type: 'host_state';
      hostState: HostRuntimeState;
      seq?: number;
      ts?: string;
    }
  | {
      type: 'session_upsert';
      session: UnifiedSession;
      seq?: number;
      ts?: string;
    }
  | {
      type: 'session_remove';
      sessionId: string;
      seq?: number;
      ts?: string;
    }
  | {
      type: 'session_delta';
      sessionId: string;
      messageId: string;
      textDelta?: string;
      thinkingDelta?: string;
      seq?: number;
      ts?: string;
    }
  | {
      type: 'focus_updated';
      sessionId: string;
      focus?: string;
      plan?: PlanStep[];
      seq?: number;
      ts?: string;
    }
  | {
      type: 'swarm_updated';
      sessionId: string;
      swarm: SwarmState;
      seq?: number;
      ts?: string;
    }
  | {
      type: 'subagents_updated';
      sessionId: string;
      subagents: SubagentTreeState;
      seq?: number;
      ts?: string;
    }
  | {
      type: 'goal_updated';
      sessionId: string;
      goal: GoalSnapshot | null;
      seq?: number;
      ts?: string;
    }
  | {
      type: 'plan_mode_updated';
      sessionId: string;
      planMode: PlanModeState | null;
      seq?: number;
      ts?: string;
    }
  | {
      type: 'todo_updated';
      sessionId: string;
      todos: TodoItem[];
      seq?: number;
      ts?: string;
    }
  | {
      type: 'a2ui_surface_updated';
      sessionId: string;
      card: A2UICardData;
      seq?: number;
      ts?: string;
    }
  | {
      type: 'plugin_install_progress';
      hostId: string;
      requestId: string;
      stage: string;
      message: string;
      done?: boolean;
      error?: string;
      seq?: number;
      ts?: string;
    }
  | {
      type: 'task_updated';
      sessionId: string;
      tasks: BgTaskItem[];
      seq?: number;
      ts?: string;
    }
  | {
      type: 'approval_required';
      approval: ApprovalRequest;
      seq?: number;
      ts?: string;
    }
  | {
      type: 'approval_resolved';
      approvalId: string;
      sessionId: string;
      state: ApprovalRequest['state'];
      seq?: number;
      ts?: string;
    }
  | {
      type: 'settings_updated';
      settings: MobileSettings;
      seq?: number;
      ts?: string;
    }
  | {
      type: 'toast';
      level: 'info' | 'warning' | 'error';
      message: string;
      seq?: number;
      ts?: string;
    }
  | {
      type: 'queue_updated';
      sessionId: string;
      queuedMessages: QueuedMessage[];
      seq?: number;
      ts?: string;
    }
  | {
      type: 'side_question_upsert';
      sessionId: string;
      thread: SideQuestionThread;
      seq?: number;
      ts?: string;
    }
  | {
      type: 'feed_updated';
      items: FeedItem[];
      seq?: number;
      ts?: string;
    }
  | {
      type: 'trigger_updated';
      trigger: AutomationTrigger;
      seq?: number;
      ts?: string;
    }
  | {
      type: 'terminal_created';
      tab: TerminalTab;
      seq?: number;
      ts?: string;
    }
  | {
      type: 'terminal_closed';
      tabId: string;
      seq?: number;
      ts?: string;
    }
  | {
      type: 'pong';
      ts: number;
      seq?: number;
    };

export type BroadcastWsEvent = Exclude<WsEvent, { type: 'pong' }>;
export type WsEnvelope = BroadcastWsEvent & { seq: number; ts: string };

/** Requests sent by the client */
export interface CreateSessionRequest {
  hostId: string;
  workspace: string;
  additionalDirs?: string[];
  projectId?: string;
  title?: string;
  model?: string;
  provider?: string;
  mode?: string;
  thoughtLevel?: string;
  agent?: string;
  agentPresetId?: string;
  permissionPresetId?: string;
  parentConversationId?: string;
  prompt?: string;
  images?: ImageAttachment[];
  attachments?: FileAttachment[];
  mcpContexts?: McpAppContextAttachment[];
}

export interface SendPromptRequest {
  text?: string;
  images?: ImageAttachment[];
  attachments?: FileAttachment[];
  mcpContexts?: McpAppContextAttachment[];
  model?: string;
  provider?: string;
  mode?: string;
  thoughtLevel?: string;
  agent?: string;
  deliveryMode?: 'send' | 'queue' | 'steer';
  bypassQueue?: boolean;
  exitPlanMode?: boolean;
  confirmBranchFallback?: boolean;
}

export interface UpdateSessionRequest {
  title?: string;
  archived?: boolean;
  stopActivity?: boolean;
  pinned?: boolean;
  starred?: boolean;
  unread?: boolean;
  lastViewedAt?: string;
  groupId?: string;
  tags?: string[];
  model?: string;
  provider?: string;
  mode?: string;
  thoughtLevel?: string;
  agent?: string;
  agentPresetId?: string;
  permissionPresetId?: string;
  workspace?: string;
  additionalDirs?: string[];
  projectId?: string;
  configOption?: {
    configId: string;
    value: string;
  };
}

export interface ForkSessionRequest {
  workspace?: string;
  title?: string;
  model?: string;
  provider?: string;
  thoughtLevel?: string;
  mode?: string;
  prompt?: string;
  turnIndex?: number;
  throughSeq?: number;
  contextMode?: 'auto' | 'full' | 'digest';
  createWorktree?: boolean;
  worktreeBranch?: string;
}

export interface ResolveApprovalRequest {
  decision: 'allow' | 'deny';
  optionId?: string;
  editedScope?: string;
  feedback?: string;
}

/** A2UI iframe <-> parent postMessage protocol */
export type A2UIParentToFrameMessage =
  | {
      type: 'a2ui-render';
      payload: Record<string, unknown>;
      theme?: 'dark' | 'light';
    }
  | {
      type: 'a2ui-theme';
      theme: 'dark' | 'light';
    };

export type A2UIFrameToParentMessage =
  | {
      type: 'a2ui-ready';
    }
  | {
      type: 'a2ui-resize';
      height: number;
      width?: number;
    }
  | {
      type: 'a2ui-action';
      text: string;
      action?: string;
      payload?: unknown;
    };
