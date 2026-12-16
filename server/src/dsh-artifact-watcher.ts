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
  if (ext === '.json') return 'json';
  if (ext === '.pdf' || ext === '.docx' || ext === '.xlsx' || ext === '.pptx') return 'pdf';
  return 'file';
}

export class DshArtifactWatcher {
  constructor(private readonly gateway: DshGatewayManager) {}

  async listSessionArtifacts(sessionId: string): Promise<ArtifactSummary[]> {
    const out = new Map<string, ArtifactSummary>();
    const session = this.gateway.getSession(sessionId);

    // 1. Collect artifacts surfaced via `present` tool and Plan Mode markdown
    if (session) {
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
    }

    // 2. Append changed workspace files reported by DSH `workspaceFiles/changes`
    const parsed = parseUnifiedSessionId(sessionId);
    if (parsed && this.gateway.isHostConnected(parsed.hostId)) {
      try {
        const rpc = await this.gateway.getRpcClient(parsed.hostId);
        const res = await rpc.call<{ changes?: Array<Record<string, unknown>>; files?: Array<Record<string, unknown>> }>(
          'workspaceFiles/changes',
          { workspaceFileScopeId: parsed.rawId },
        );
        if (res.ok) {
          const list = Array.isArray(res.value?.changes)
            ? res.value.changes
            : Array.isArray(res.value?.files)
              ? res.value.files
              : [];
          for (const entry of list) {
            const rel = String(entry.path ?? entry.relativePath ?? '');
            if (!rel || out.has(rel)) continue;
            out.set(rel, {
              name: path.basename(rel),
              relPath: rel,
              size: typeof entry.size === 'number' ? entry.size : 0,
              updatedAt: session?.updatedAt || new Date().toISOString(),
              kind: inferKind(rel),
              summary: typeof entry.status === 'string' ? `Changed (${entry.status})` : 'Changed file',
            });
          }
        }
      } catch {
        // ignore
      }
    }

    return [...out.values()];
  }

  async readSessionArtifact(sessionId: string, artifactPath: string): Promise<FileContentResult | null> {
    const session = this.gateway.getSession(sessionId);
    if (artifactPath === '__plan__.md' && session?.planMode?.planMarkdown) {
      return {
        path: '__plan__.md',
        name: 'plan.md',
        mimeType: 'text/markdown',
        size: Buffer.byteLength(session.planMode.planMarkdown, 'utf8'),
        binary: false,
        truncated: false,
        content: session.planMode.planMarkdown,
      };
    }

    const parsed = parseUnifiedSessionId(sessionId);
    if (!parsed) return null;
    const rpc = await this.gateway.getRpcClient(parsed.hostId);
    const res = await rpc.call<{ content?: string; text?: string; truncated?: boolean; bytes?: number }>(
      'workspaceFiles/read',
      {
        workspaceFileScopeId: parsed.rawId,
        path: artifactPath,
        range: {},
      },
    );
    if (!res.ok) return null;
    const content = typeof res.value?.content === 'string' ? res.value.content : String(res.value?.text ?? '');
    return {
      path: artifactPath,
      name: path.basename(artifactPath),
      mimeType: artifactPath.endsWith('.md') ? 'text/markdown' : 'text/plain',
      size: typeof res.value?.bytes === 'number' ? res.value.bytes : Buffer.byteLength(content, 'utf8'),
      binary: false,
      truncated: Boolean(res.value?.truncated),
      content,
    };
  }
}
