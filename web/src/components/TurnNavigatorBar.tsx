import React, { useEffect, useMemo, useRef, useState } from 'react';
import { extractConversationTurns, findConversationMatches } from '../utils';
import type { ChatMessage } from '../types';
import { IconChevDown, IconChevRight, IconClose, IconList, IconSearch } from './Icons';

interface TurnNavigatorBarProps {
  messages: ChatMessage[];
  open: boolean;
  activeTurnIndex?: number;
  initialTab?: 'search' | 'turns';
  focusNonce?: number;
  onClose: () => void;
  onJumpToMessage: (messageId: string) => void;
}

export const TurnNavigatorBar: React.FC<TurnNavigatorBarProps> = ({
  messages,
  open,
  activeTurnIndex,
  initialTab = 'turns',
  focusNonce = 0,
  onClose,
  onJumpToMessage,
}) => {
  const [query, setQuery] = useState('');
  const [matchIdx, setMatchIdx] = useState(0);
  const [tab, setTab] = useState<'search' | 'turns'>(initialTab);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setTab(initialTab);
  }, [open, initialTab, focusNonce]);

  useEffect(() => {
    if (open && tab === 'search') {
      window.requestAnimationFrame(() => {
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      });
    }
  }, [open, tab, focusNonce]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const turns = useMemo(() => extractConversationTurns(messages), [messages]);
  const matches = useMemo(() => findConversationMatches(messages, query), [messages, query]);

  if (!open) return null;

  const activeMatch = matches.length > 0 ? matches[matchIdx % matches.length] : null;

  const stepMatch = (delta: number) => {
    if (matches.length === 0) return;
    const nextIdx = (matchIdx + delta + matches.length) % matches.length;
    setMatchIdx(nextIdx);
    onJumpToMessage(matches[nextIdx].messageId);
  };

  return (
    <div className="absolute top-0 left-0 right-0 g-chrome border-b g-rule safe-px-3 py-2 space-y-2 z-30 shadow-lg anim-fade">
      <div className="max-w-[840px] mx-auto w-full space-y-2">
        <div className="flex items-center gap-1.5">
          <div className="flex items-center r-xs border g-rule overflow-hidden shrink-0">
            <button
              type="button"
              onClick={() => setTab('turns')}
              className={`min-h-[34px] px-2.5 text-[11px] font-mono flex items-center gap-1 ${
                tab === 'turns' ? 'g-card-2 g-cyan font-semibold' : 'g-ink-3'
              }`}
            >
              <IconList className="w-3 h-3" />
              <span>轮次 ({turns.length})</span>
            </button>
            <button
              type="button"
              onClick={() => setTab('search')}
              className={`min-h-[34px] px-2.5 text-[11px] font-mono flex items-center gap-1 ${
                tab === 'search' ? 'g-card-2 g-cyan font-semibold' : 'g-ink-3'
              }`}
            >
              <IconSearch className="w-3 h-3" />
              <span>查找</span>
            </button>
          </div>

          {tab === 'search' ? (
            <div className="flex items-center gap-1 flex-1 min-w-0">
              <input
                ref={searchInputRef}
                type="search"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setMatchIdx(0);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    stepMatch(e.shiftKey ? -1 : 1);
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    onClose();
                  }
                }}
                placeholder="在当前会话中搜索..."
                autoFocus
                className="flex-1 min-w-0 h-8 px-2.5 r-xs bg-[var(--g-glass-card)] border g-rule-2 text-[12px] g-ink-1 outline-none focus:border-[var(--g-cyan-ring)]"
              />
              {matches.length > 0 && (
                <span className="text-[10.5px] font-mono g-cyan tabular-nums shrink-0">
                  {(matchIdx % matches.length) + 1}/{matches.length}
                </span>
              )}
              <button
                type="button"
                disabled={matches.length === 0}
                onClick={() => stepMatch(-1)}
                aria-label="上一处匹配"
                className="g-ghost min-w-[34px] min-h-[34px] flex items-center justify-center disabled:opacity-35"
              >
                <IconChevDown className="rotate-180" />
              </button>
              <button
                type="button"
                disabled={matches.length === 0}
                onClick={() => stepMatch(1)}
                aria-label="下一处匹配"
                className="g-ghost min-w-[34px] min-h-[34px] flex items-center justify-center disabled:opacity-35"
              >
                <IconChevDown />
              </button>
            </div>
          ) : (
            <div className="flex-1 text-[11px] font-mono g-ink-3 truncate">
              <span>点击定位轮次</span>
              <span className="hidden sm:inline">
                {' '}
                · 快捷键 <kbd className="px-1 rounded bg-[var(--g-glass-card-2)]">[</kbd> /{' '}
                <kbd className="px-1 rounded bg-[var(--g-glass-card-2)]">]</kbd>
              </span>
            </div>
          )}

          <button
            type="button"
            aria-label="关闭对话导航"
            onClick={onClose}
            className="g-ghost min-w-[34px] min-h-[34px] flex items-center justify-center g-ink-3 shrink-0"
          >
            <IconClose className="w-3.5 h-3.5" />
          </button>
        </div>

        {tab === 'turns' && (
          <div className="max-h-44 overflow-y-auto phone-scroll divide-y divide-[var(--g-rule)] g-card r-sm">
            {turns.length === 0 ? (
              <div className="px-3 py-2 text-[11.5px] g-ink-3">暂无对话轮次</div>
            ) : (
              turns.map((t) => {
                const isCurrent = activeTurnIndex === t.turnIndex;
                return (
                  <button
                    key={t.userMessageId}
                    type="button"
                    onClick={() => {
                      onJumpToMessage(t.userMessageId);
                      onClose();
                    }}
                    className={`w-full px-2.5 py-1.5 flex items-center gap-2 text-left hover:bg-[var(--g-hover)] ${
                      isCurrent ? 'g-card-2' : ''
                    }`}
                  >
                    <span className="text-[10px] font-mono g-cyan shrink-0">T{t.turnIndex}</span>
                    <span className="text-[12px] g-ink-1 truncate flex-1">{t.preview}</span>
                    {t.time && <span className="text-[10px] font-mono g-ink-4 shrink-0">{t.time}</span>}
                    <IconChevRight className="w-3 h-3 g-ink-4 shrink-0" />
                  </button>
                );
              })
            )}
          </div>
        )}

        {tab === 'search' && activeMatch && (
          <button
            type="button"
            onClick={() => onJumpToMessage(activeMatch.messageId)}
            className="w-full px-2.5 py-1.5 r-sm g-card text-left text-[11.5px] g-ink-2 truncate hover:border-[var(--g-cyan-ring)]"
          >
            <span className="font-mono g-cyan mr-1.5">[{activeMatch.role === 'user' ? 'REQ' : '助手'}]</span>
            {activeMatch.snippet}
          </button>
        )}
      </div>
    </div>
  );
};

/** ENDLINK Right-Edge Visual Conversation Turn Rail with Hover Previews (CHAT-10) */
export const TurnRail: React.FC<{
  messages: ChatMessage[];
  activeTurnIndex: number;
  onJumpToMessage: (messageId: string) => void;
}> = ({ messages, activeTurnIndex, onJumpToMessage }) => {
  const turns = useMemo(() => extractConversationTurns(messages), [messages]);
  const [hoveredTurn, setHoveredTurn] = useState<number | null>(null);

  if (turns.length < 2) return null;

  // Keep up to 28 ticks nicely spaced along the right edge
  const displayedTurns =
    turns.length <= 28
      ? turns
      : turns.filter((_, idx) => idx === 0 || idx === turns.length - 1 || idx % Math.ceil(turns.length / 26) === 0);

  const previewTurn = hoveredTurn !== null ? turns.find((t) => t.turnIndex === hoveredTurn) : null;

  return (
    <div
      aria-label="轮次快速导航条"
      className="hidden sm:flex flex-col items-end justify-center gap-1.5 absolute right-1.5 top-1/2 -translate-y-1/2 z-20 py-2 px-1 select-none"
      onMouseLeave={() => setHoveredTurn(null)}
    >
      {previewTurn && (
        <div className="pointer-events-none absolute right-6 top-1/2 -translate-y-1/2 w-56 g-sheet border g-rule-2 r-sm px-2.5 py-1.5 shadow-xl text-left anim-fade">
          <div className="flex items-center justify-between text-[10px] font-mono g-cyan">
            <span>TURN {previewTurn.turnIndex}</span>
            {previewTurn.time && <span className="g-ink-4">{previewTurn.time}</span>}
          </div>
          <div className="text-[11.5px] g-ink-1 line-clamp-2 mt-0.5">{previewTurn.preview}</div>
        </div>
      )}

      {displayedTurns.map((t) => {
        const active = t.turnIndex === activeTurnIndex;
        const hovered = t.turnIndex === hoveredTurn;
        return (
          <button
            key={t.userMessageId}
            type="button"
            aria-label={`跳转到 Turn ${t.turnIndex}`}
            onMouseEnter={() => setHoveredTurn(t.turnIndex)}
            onFocus={() => setHoveredTurn(t.turnIndex)}
            onClick={() => onJumpToMessage(t.userMessageId)}
            className="group py-0.5 px-1 flex items-center justify-end cursor-pointer bg-transparent border-0"
          >
            <span
              className="block rounded-full transition-all"
              style={{
                height: active ? '3px' : '2px',
                width: active ? '16px' : hovered ? '13px' : '8px',
                background: active
                  ? 'var(--g-cyan)'
                  : hovered
                    ? 'var(--g-ink-2)'
                    : 'var(--g-rule-2)',
                boxShadow: active ? '0 0 6px var(--g-cyan-glow)' : 'none',
              }}
            />
          </button>
        );
      })}
    </div>
  );
};
