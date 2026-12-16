import path from 'node:path';
import type { ArtifactKind, ArtifactSummary, FileContentResult } from '../../shared/types.js';
import type { DshGatewayManager } from './dsh-gateway.js';
import { parseUnifiedSessionId } from './dsh-peer-ids.js';

function inferKind(name: string): ArtifactKind {
  const ext = path.extname(name).toLowerCase();
  if (ext === '.md' || ext === '.markdown') return 'walkthrough';
  if (ext === '.html' || ext === '.htm') return 'html';
  if (['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg'].includes(ext)) return 'image';
  if (['.mp4', '.webm', '.mov'].includes(ext)) return 'video';
  if (['.mp3', '.wav', '.ogg', '.oga', '.m4a', '.aac', '.flac'].includes(ext)) return 'audio';
  if (ext === '.json') return 'json';
  if (ext === '.pdf') return 'pdf';
  // Office documents are not PDFs; the preview layer renders them separately.
  if (ext === '.docx' || ext === '.xlsx' || ext === '.pptx') return 'file';
  return 'file';
}

function artifactMimeType(name: string): string {
  const ext = path.extname(name).toLowerCase();
  const map: Record<string, string> = {
    '.md': 'text/markdown; charset=utf-8',
    '.markdown': 'text/markdown; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.log': 'text/plain; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.jsonl': 'application/x-ndjson; charset=utf-8',
    '.csv': 'text/csv; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
    '.htm': 'text/html; charset=utf-8',
    '.mmd': 'text/vnd.mermaid; charset=utf-8',
    '.mermaid': 'text/vnd.mermaid; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.avif': 'image/avif',
    '.bmp': 'image/bmp',
    '.ico': 'image/x-icon',
    '.pdf': 'application/pdf',
    '.mp4': 'video/mp4',
    '.m4v': 'video/mp4',
    '.webm': 'video/webm',
    '.mov': 'video/quicktime',
    '.mkv': 'video/x-matroska',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.ogg': 'audio/ogg',
    '.oga': 'audio/ogg',
    '.m4a': 'audio/mp4',
    '.aac': 'audio/aac',
    '.flac': 'audio/flac',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  };
  return map[ext] ?? 'application/octet-stream';
}

/**
 * Normalize an artifact path against the session workspace root:
 * absolute paths inside the workspace become workspace-relative, while
 * workspace-relative paths and absolute paths outside remain accepted by
 * `workspaceFiles/read` / `workspaceFiles/readBytes`.
 */
function normalizeArtifactPath(artifactPath: string, workspaceRoot?: string): string {
  let cleaned = artifactPath.trim();
  if (cleaned.startsWith('file://')) {
    cleaned = cleaned.slice('file://'.length);
    try {
      cleaned = decodeURIComponent(cleaned);
    } catch {
      // keep raw
    }
  }
  if (cleaned.startsWith('/') && workspaceRoot && workspaceRoot.trim()) {
    const root = workspaceRoot.trim().replace(/\/+$/, '');
    if (root && cleaned === root) return '';
    if (root && cleaned.startsWith(`${root}/`)) {
      return cleaned.slice(root.length + 1);
    }
  }
  return cleaned;
}

export class DshArtifactWatcher {
  constructor(private readonly gateway: DshGatewayManager) {}

  async listSessionArtifacts(sessionId: string): Promise<ArtifactSummary[]> {
    const out = new Map<string, ArtifactSummary>();
    const session = this.gateway.getSession(sessionId);
    if (!session) return [];

    // Collect artifacts surfaced via `present` tool and Plan Mode markdown.
    // Note: `workspaceFiles/changes` is a streaming (watch) endpoint, not a unary RPC,
    // so it is intentionally not called here.
    if (session.planMode?.planMarkdown) {
      out.set('__plan__.md', {
        name: 'plan.md',
        relPath: '__plan__.md',
        size: Buffer.byteLength(session.planMode.planMarkdown, 'utf8'),
        updatedAt: session.planMode.updatedAt || session.updatedAt,
        kind: 'plan',
        mimeType: 'text/markdown',
        summary: 'Current Session Plan',
        userFacing: true,
      });
    }
    for (const msg of session.messages) {
      for (const ref of msg.artifacts ?? []) {
        const key = ref.path || ref.relPath || ref.name;
        if (!key || out.has(key)) continue;
        out.set(key, {
          name: ref.name,
          relPath: ref.relPath || ref.path || ref.name,
          size: 0,
          updatedAt: msg.timestamp || session.updatedAt,
          kind: ref.kind ?? inferKind(ref.name),
          summary: ref.summary,
          userFacing: ref.userFacing ?? true,
        });
      }
    }

    return [...out.values()];
  }

  async readSessionArtifact(
    sessionId: string,
    artifactPath: string,
    _revision?: string | { revisionId?: string },
  ): Promise<FileContentResult | null> {
    const session = this.gateway.getSession(sessionId);
    if (artifactPath === '__plan__.md' && session?.planMode?.planMarkdown) {
      return {
        path: '__plan__.md',
        name: 'plan.md',
        mimeType: 'text/markdown; charset=utf-8',
        size: Buffer.byteLength(session.planMode.planMarkdown, 'utf8'),
        binary: false,
        truncated: false,
        content: session.planMode.planMarkdown,
      };
    }

    const parsed = parseUnifiedSessionId(sessionId);
    if (!parsed) return null;
    try {
      const rpc = await this.gateway.getRpcClient(parsed.hostId);
      const normalizedPath = normalizeArtifactPath(artifactPath, session?.workspace);
      if (!normalizedPath) return null;
      const res = await rpc.call<{
        content?: string;
        text?: string;
        truncated?: boolean;
        eof?: boolean;
        bytes?: number;
        lines?: number;
        absolutePath?: string;
      }>('workspaceFiles/read', {
        workspaceFileScopeId: parsed.rawId,
        path: normalizedPath,
        range: {},
      });
      if (!res.ok || !res.value) return null;
      const content =
        typeof res.value.text === 'string'
          ? res.value.text
          : typeof res.value.content === 'string'
            ? res.value.content
            : '';
      const truncated = res.value.eof === false || res.value.truncated === true;
      return {
        path: artifactPath,
        name: path.basename(artifactPath),
        mimeType: artifactMimeType(artifactPath),
        size:
          typeof res.value.bytes === 'number'
            ? res.value.bytes
            : Buffer.byteLength(content, 'utf8'),
        binary: false,
        truncated,
        content,
      };
    } catch {
      return null;
    }
  }

  /**
   * Read a session artifact's raw bytes via DSH `workspaceFiles/readBytes`
   * (multipart response with binary attachment), suitable for images, PDF,
   * audio, video and office documents.
   */
  async readSessionArtifactRaw(
    sessionId: string,
    artifactPath: string,
  ): Promise<{ buffer: Buffer; mimeType: string; name: string } | null> {
    const session = this.gateway.getSession(sessionId);
    if (artifactPath === '__plan__.md' && session?.planMode?.planMarkdown) {
      return {
        buffer: Buffer.from(session.planMode.planMarkdown, 'utf8'),
        mimeType: 'text/markdown; charset=utf-8',
        name: 'plan.md',
      };
    }
    const parsed = parseUnifiedSessionId(sessionId);
    if (!parsed) return null;
    try {
      const rpc = await this.gateway.getRpcClient(parsed.hostId);
      const normalizedPath = normalizeArtifactPath(artifactPath, session?.workspace);
      if (!normalizedPath) return null;
      const res = await rpc.callUnaryWithAttachments<{ buffer: Buffer }>(
        'workspaceFiles/readBytes',
        {
          args: {
            workspaceFileScopeId: parsed.rawId,
            path: normalizedPath,
            options: {},
          },
        },
        (value, attachments) => {
          const v = (value ?? {}) as Record<string, unknown>;
          let buf =
            attachments.get('data') ??
            attachments.get('value.data') ??
            attachments.get('result.value.data') ??
            [...attachments.values()][attachments.size - 1];
          if (!buf) {
            const rawData = v.data;
            if (rawData instanceof Uint8Array) {
              buf = Buffer.from(rawData);
            } else if (Array.isArray(rawData) && rawData.every((n) => typeof n === 'number')) {
              buf = Buffer.from(rawData as number[]);
            } else if (typeof rawData === 'string') {
              buf = Buffer.from(rawData, 'base64');
            }
          }
          return { buffer: buf ?? Buffer.alloc(0) };
        },
      );
      if (!res.ok) return null;
      return {
        buffer: res.value.buffer,
        mimeType: artifactMimeType(artifactPath),
        name: path.basename(artifactPath),
      };
    } catch {
      return null;
    }
  }
}
