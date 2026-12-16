import React, { useEffect, useState } from 'react';
import { formatCompactNumber } from '../utils';
import type { SessionUsageStats } from '../types';
import { IconClose, IconSpark } from './Icons';

interface ContextUsagePopoverProps {
  usage?: SessionUsageStats;
  enabled?: boolean;
  autoCompactThreshold?: number;
  externalOpen?: boolean;
  onExternalOpenChange?: (open: boolean) => void;
  onCompactSession?: () => void;
  onOpenSettingsQuota?: () => void;
}

export const ContextUsagePopover: React.FC<ContextUsagePopoverProps> = ({
  usage,
  enabled = true,
  autoCompactThreshold,
  externalOpen,
  onExternalOpenChange,
  onCompactSession,
  onOpenSettingsQuota,
}) => {
  const [internalOpen, setInternalOpen] = useState(false);
  const open = externalOpen !== undefined ? externalOpen : internalOpen;
  const setOpen = (next: boolean) => {
    setInternalOpen(next);
    onExternalOpenChange?.(next);
  };

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        setInternalOpen(false);
        onExternalOpenChange?.(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onExternalOpenChange]);

  if (!enabled && !open) return null;
  if (!usage && !open) return null;

  // Support both legacy AGY field names and DSH-native token field names.
  const cacheReadTokens = usage?.cacheReadTokens ?? usage?.cachedReadTokens;
  const cacheWriteTokens = usage?.cacheWriteTokens ?? usage?.cachedWriteTokens;
  const reasoningTokens = usage?.reasoningTokens ?? usage?.thoughtTokens;
  const hasAnyUsage = Boolean(
    usage &&
      [
        usage.used,
        usage.size,
        usage.totalTokens,
        usage.inputTokens,
        usage.outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        reasoningTokens,
        usage.cwmEstTokens,
      ].some((v) => typeof v === 'number' && v > 0),
  );
  const contextUsed =
    typeof usage?.used === 'number'
      ? usage.used
      : typeof usage?.totalTokens === 'number'
        ? usage.totalTokens
        : undefined;
  const contextSize = typeof usage?.size === 'number' && usage.size > 0 ? usage.size : undefined;
  const pct =
    contextUsed !== undefined && contextSize !== undefined
      ? Math.min(100, Math.round((contextUsed / contextSize) * 100))
      : null;

  if (!open && pct === null && !hasAnyUsage) {
    return null;
  }

  const thresholdPct = (() => {
    const raw = usage?.autoCompactThreshold ?? autoCompactThreshold;
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return 80;
    if (raw <= 1) return Math.round(raw * 100);
    if (raw <= 100) return Math.round(raw);
    if (usage?.size && usage.size > 0) return Math.min(100, Math.round((raw / usage.size) * 100));
    return 80;
  })();

  const nearThreshold = pct !== null && pct >= Math.max(50, thresholdPct - 5);

  const ringColor =
    pct !== null && pct >= thresholdPct
      ? 'var(--g-red)'
      : pct !== null && (pct >= 65 || nearThreshold)
        ? 'var(--g-ochre)'
        : 'var(--g-cyan)';

  return (
    <div className="relative inline-flex items-center">
      {enabled && usage && (
        <button
          type="button"
          onClick={() => setOpen(!open)}
          aria-label="上下文用量详情"
          title="上下文窗口与 Token 用量 (/context)"
          className="g-ghost min-h-[34px] px-2 rounded-full flex items-center gap-1 text-[10.5px] font-mono tabular-nums g-ink-2 shrink-0"
        >
          <span
            className="w-2.5 h-2.5 rounded-full border-2 shrink-0"
            style={{
              borderColor: ringColor,
              background: pct !== null && pct > 50 ? ringColor : 'transparent',
              opacity: 0.9,
            }}
          />
          <span>
            {pct !== null
              ? `${pct}%`
              : formatCompactNumber(contextUsed ?? usage.totalTokens ?? usage.inputTokens ?? 0)}
          </span>
        </button>
      )}

      {open && (
        <div
          className="fixed inset-0 z-40 flex items-center justify-center p-4"
          style={{ background: 'var(--g-drawer-scrim)' }}
          onClick={() => setOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="上下文窗口用量"
            className="g-sheet border g-rule-2 rounded-[14px] p-4 w-full max-w-xs max-h-[85dvh] overflow-y-auto space-y-3 anim-sheet"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <span className="prts-inv">CONTEXT</span>
                <span className="text-[13px] font-semibold g-ink-1">上下文窗口用量</span>
              </div>
              <button
                type="button"
                aria-label="关闭上下文用量面板"
                onClick={() => setOpen(false)}
                className="g-ghost min-w-[34px] min-h-[34px] flex items-center justify-center g-ink-3"
              >
                <IconClose className="w-3.5 h-3.5" />
              </button>
            </div>

            {pct !== null && usage ? (
              <div className="space-y-1.5">
                <div className="flex justify-between text-[11.5px] font-mono">
                  <span className="g-ink-2">已使用上下文</span>
                  <span className="g-cyan">
                    {formatCompactNumber(contextUsed ?? 0)} / {formatCompactNumber(contextSize ?? 0)} ({pct}%)
                  </span>
                </div>
                <div className="relative h-2 rounded-full bg-[var(--g-glass-card-2)] overflow-hidden">
                  <div
                    className="h-full rounded-full transition-all"
                    style={{ width: `${pct}%`, background: ringColor }}
                  />
                  {/* Auto-Compaction Threshold Marker */}
                  <div
                    title={`自动压缩阈值 (${thresholdPct}%)`}
                    className="absolute top-0 bottom-0 w-[2px]"
                    style={{
                      left: `${Math.min(99, Math.max(5, thresholdPct))}%`,
                      background: 'var(--g-ochre)',
                      boxShadow: '0 0 4px var(--g-ochre)',
                    }}
                  />
                </div>
                <div className="flex items-center justify-between text-[10px] font-mono g-ink-4">
                  <span>自动压缩阈值: {thresholdPct}%</span>
                  {pct >= thresholdPct && <span style={{ color: 'var(--g-ochre)' }}>即将触发自动压缩</span>}
                </div>
              </div>
            ) : (
              <div className="text-[11.5px] font-mono g-ink-3">
                自动压缩阈值: {thresholdPct}%
                {hasAnyUsage && contextUsed !== undefined
                  ? ` · 本轮已用 ${formatCompactNumber(contextUsed)} tokens`
                  : ' · 尚无本轮 Token 统计'}
              </div>
            )}

            {usage && (
              <div className="g-card r-sm divide-y divide-[var(--g-rule)] text-[11.5px] font-mono">
                {typeof usage.inputTokens === 'number' && (
                  <div className="px-2.5 py-1.5 flex justify-between">
                    <span className="g-ink-3">Input Tokens</span>
                    <span className="g-ink-1">{usage.inputTokens.toLocaleString()}</span>
                  </div>
                )}
                {typeof usage.outputTokens === 'number' && (
                  <div className="px-2.5 py-1.5 flex justify-between">
                    <span className="g-ink-3">Output Tokens</span>
                    <span className="g-ink-1">{usage.outputTokens.toLocaleString()}</span>
                  </div>
                )}
                {typeof cacheReadTokens === 'number' && (
                  <div className="px-2.5 py-1.5 flex justify-between">
                    <span className="g-ink-3">Cached Read</span>
                    <span className="g-cyan">{cacheReadTokens.toLocaleString()}</span>
                  </div>
                )}
                {typeof cacheWriteTokens === 'number' && (
                  <div className="px-2.5 py-1.5 flex justify-between">
                    <span className="g-ink-3">Cached Write</span>
                    <span style={{ color: 'var(--g-ochre)' }}>{cacheWriteTokens.toLocaleString()}</span>
                  </div>
                )}
                {typeof reasoningTokens === 'number' && (
                  <div className="px-2.5 py-1.5 flex justify-between">
                    <span className="g-ink-3">Reasoning Tokens</span>
                    <span className="g-ink-1">{reasoningTokens.toLocaleString()}</span>
                  </div>
                )}
                {typeof usage.cwmEstTokens === 'number' && (
                  <div className="px-2.5 py-1.5 flex justify-between">
                    <span className="g-ink-3">CWM Est.</span>
                    <span className="g-ink-2">{usage.cwmEstTokens.toLocaleString()}</span>
                  </div>
                )}
                {typeof usage.totalTokens === 'number' && (
                  <div className="px-2.5 py-1.5 flex justify-between">
                    <span className="g-ink-3">Total Tokens</span>
                    <span className="g-ink-1 font-semibold">{usage.totalTokens.toLocaleString()}</span>
                  </div>
                )}
              </div>
            )}

            <div className="space-y-1.5">
              {onCompactSession && (
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    onCompactSession();
                  }}
                  className="g-cta w-full h-8 text-[11.5px] font-mono font-semibold flex items-center justify-center gap-1.5"
                >
                  <IconSpark className="w-3 h-3" />
                  <span>立即压缩上下文 (/compact)</span>
                </button>
              )}

              {onOpenSettingsQuota && (
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    onOpenSettingsQuota();
                  }}
                  className="g-card w-full h-9 text-[11.5px] font-mono g-cyan"
                >
                  查看账号与模型配置 →
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
