import React, { useEffect, useRef } from 'react';
import { useAppStore } from '../store';
import { IconClose } from './Icons';

const SHORTCUT_GROUPS = [
  {
    group: '全局导航与面板 · Navigation',
    items: [
      { keys: '⌘ K / Ctrl+K', desc: '打开全局命令、文件、设置与主机快速跳转面板' },
      { keys: '⌘ B / Ctrl+B', desc: '打开或收起会话侧栏' },
      { keys: '⌘ J / Ctrl+J', desc: '打开工作区交互式终端 (xterm.js)' },
      { keys: '⌘ ⌥ O / Ctrl+Alt+O', desc: '打开当前会话全局概览面板 (Overview)' },
      { keys: '⌘ , / Ctrl+,', desc: '打开或返回系统设置 (Settings)' },
      { keys: '⌘ / / Ctrl+/', desc: '打开键盘快捷键一览' },
      { keys: 'Esc', desc: '关闭当前弹窗、抽屉或覆盖层' },
    ],
  },
  {
    group: '会话、模式与输入 · Chat & Composer',
    items: [
      { keys: '⌘ N / Ctrl+N', desc: '新建会话' },
      { keys: '⌘ ⇧ N / Ctrl+Shift+N', desc: '新建会话（与 ⌘ N 相同，打开新建会话面板）' },
      { keys: '⌘ F / Ctrl+F', desc: '在当前对话消息与推理记录中搜索' },
      { keys: 'Shift + Tab', desc: '循环切换执行模式 (Default / Accept Edits / Auto / Plan)' },
      { keys: '⌥ M / Alt+M', desc: '反转排队策略（排队中立即插队发送 / 空闲加入队列）' },
      { keys: '[  /  ]', desc: '快速跳转至上一轮 / 下一轮用户提问 (Turn Jump)' },
      { keys: 'Ctrl + M', desc: '开启或停止麦克风语音听写输入' },
      { keys: 'Enter / ⌘+Enter', desc: '发送消息（可在设置中切换快捷键）' },
    ],
  },
];

export const ShortcutsModal: React.FC = () => {
  const { setOverlay } = useAppStore();
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    dialogRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setOverlay(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [setOverlay]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: 'var(--g-drawer-scrim)', backdropFilter: 'blur(6px)' }}
      onClick={() => setOverlay(null)}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="键盘快捷键一览"
        tabIndex={-1}
        className="g-sheet border g-rule-2 rounded-[14px] p-4 w-full max-w-md space-y-3 anim-sheet max-h-[82dvh] flex flex-col outline-none"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2 pb-2 border-b g-rule shrink-0">
          <div className="flex items-center gap-2">
            <span className="prts-inv">KEYS</span>
            <span className="text-[14px] font-semibold g-ink-1">键盘快捷键一览</span>
          </div>
          <button
            type="button"
            aria-label="关闭快捷键面板"
            onClick={() => setOverlay(null)}
            className="g-ghost w-7 h-7 flex items-center justify-center g-ink-3"
          >
            <IconClose />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto phone-scroll space-y-3 pr-0.5">
          {SHORTCUT_GROUPS.map((grp) => (
            <div key={grp.group} className="space-y-1">
              <div className="text-[10.5px] font-mono g-ink-3 px-0.5">{grp.group}</div>
              <div className="g-card r-sm divide-y divide-[var(--g-rule)]">
                {grp.items.map((s) => (
                  <div key={s.keys} className="px-3 py-2 flex items-center justify-between gap-3">
                    <span className="text-[12px] g-ink-2">{s.desc}</span>
                    <kbd className="px-2 py-0.5 rounded bg-[var(--g-glass-card-2)] border g-rule-2 text-[10.5px] font-mono g-cyan shrink-0">
                      {s.keys}
                    </kbd>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};
