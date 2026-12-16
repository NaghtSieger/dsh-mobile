import type { A2UICardData, McpAppEntrypoint, ThemeSettingMode } from '../../shared/types';
export * from '../../shared/types';

export type ThemeMode = ThemeSettingMode;
export type ScreenKind = 'home' | 'chat' | 'settings' | 'plugins';
export type PluginsHubTab = 'plugins' | 'customizations' | 'automations';
export type AuxPaneTab = 'files' | 'git' | 'terminal' | 'artifacts' | 'preview' | 'mcp-app';
export type OverlayKind =
  | null
  | 'hosts'
  | 'qr'
  | 'git'
  | 'model'
  | 'new-session'
  | 'restart'
  | 'artifacts'
  | 'aux'
  | 'feeds'
  | 'running'
  | 'palette'
  | 'shortcuts'
  | 'overview'
  | 'swarm';
export type ListViewMode = 'official' | 'project' | 'recent';
export type SessionFilterMode =
  | 'all'
  | 'unread'
  | 'starred'
  | 'archived'
  | 'scheduled'
  | 'plugins';

export type ExtendedSessionFilterMode = SessionFilterMode | 'active' | 'pinned';

export interface ConnectionConfig {
  /** Base URL without trailing slash; empty string means same-origin */
  serverUrl: string;
  token: string;
}

export interface AuxFileSelection {
  path: string;
  startLine?: number;
  endLine?: number;
}

export interface OpenAuxTabItem {
  id: string;
  kind: AuxPaneTab | 'file' | 'artifact' | 'a2ui-dock';
  label: string;
  path?: string;
  filePath?: string;
  previewUrl?: string;
  startLine?: number;
  endLine?: number;
  artifactName?: string;
  sidecarUri?: string;
  mcpApp?: McpAppEntrypoint;
  a2uiCard?: A2UICardData;
}

export interface ApprovalDraftState {
  approvalId: string;
  selectedOptionId?: string;
  editedScope?: string;
  rejectFeedback?: string;
  expanded?: boolean;
  updatedAt?: string;
}

export interface LocalUiPrefs {
  /** Unset by default so server `settings.theme` takes effect on a fresh device. */
  theme?: ThemeMode;
  lightColorScheme?: 'archive' | 'dsh-light';
  darkColorScheme?: 'terminal' | 'dsh-dark';
  compactList: boolean;
  foldTraceDefault: boolean;
  bootSplashEnabled: boolean;
  dictationLang: 'auto' | 'zh-CN' | 'en-US' | 'ja-JP';
  ttsVoiceSpeed: number;
  auxDocked: boolean;
  auxWidthPx?: number;
  auxMaximized?: boolean;
  customSessionOrder: string[];
}

export interface ToastItem {
  id: number;
  message: string;
  level: 'info' | 'warning' | 'error';
}
