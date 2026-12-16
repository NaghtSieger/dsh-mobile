import React, { useCallback, useEffect, useRef, useState } from 'react';

export interface ResponsiveSheetProps {
  /** Render guard; defaults to true so callers using `{open && <ResponsiveSheet ... />}` work seamlessly */
  open?: boolean;
  onClose: () => void;
  children: React.ReactNode;
  /** Mobile height behavior: 'auto' fits content up to safe clearance; 'tall' expands to full safe height */
  detent?: 'auto' | 'tall';
  /** Desktop (>=768px) layout: centered PRTS tactical modal or right slide-over panel */
  desktopVariant?: 'modal' | 'side';
  /** Desktop width/max-width class (e.g. 'md:max-w-[680px]', 'md:w-[460px]') */
  maxWidthClass?: string;
  /** PRTS top diagonal stripe accent */
  stripe?: 'cyan' | 'band' | 'none';
  /** Luminous cyan top beam rim */
  beamTop?: boolean;
  /** Mobile top drag handle for swipe-down dismiss */
  showGrabber?: boolean;
  /** Dismiss when clicking translucent backdrop (default true) */
  closeOnBackdrop?: boolean;
  /** Dismiss on Escape key press (default true) */
  closeOnEscape?: boolean;
  /** Layer z-index class (default 'z-40') */
  zIndexClass?: string;
  /** Optional data-testid forwarded to the sheet surface */
  testId?: string;
  /** Optional accessible dialog label */
  ariaLabel?: string;
  /** Extra utility classes merged onto the inner PRTS sheet container */
  panelClassName?: string;
}

/* -------------------------------------------------------------------------
   Module-level open-sheet stack + body scroll lock
   - Escape only closes the topmost open sheet.
   - Inner modals that call preventDefault() (React or native) win; the sheet
     waits until the event has fully dispatched (microtask) before acting.
   - Background scroll is locked while any sheet is open and restored after
     the last one closes.
   ------------------------------------------------------------------------- */
interface SheetStackEntry {
  id: number;
  onClose: () => void;
  closeOnEscape: boolean;
}

let nextSheetId = 1;
const sheetStack: SheetStackEntry[] = [];
let scrollLockCount = 0;
let savedBodyOverflow: string | null = null;
let globalKeyHandlerInstalled = false;

function lockBodyScroll() {
  if (typeof document === 'undefined') return;
  if (scrollLockCount === 0) {
    savedBodyOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
  }
  scrollLockCount += 1;
}

function unlockBodyScroll() {
  if (typeof document === 'undefined') return;
  scrollLockCount = Math.max(0, scrollLockCount - 1);
  if (scrollLockCount === 0) {
    document.body.style.overflow = savedBodyOverflow ?? '';
    savedBodyOverflow = null;
  }
}

function handleGlobalKeyDown(e: KeyboardEvent) {
  if (e.key !== 'Escape' || e.defaultPrevented) return;
  const seenTop = sheetStack[sheetStack.length - 1];
  if (!seenTop) return;
  // Defer until the whole event has finished dispatching so inner modal
  // listeners (React or native) get a chance to call preventDefault().
  queueMicrotask(() => {
    if (e.defaultPrevented) return;
    const top = sheetStack[sheetStack.length - 1];
    if (!top || top.id !== seenTop.id) return;
    if (!top.closeOnEscape) return;
    e.preventDefault();
    top.onClose();
  });
}

function ensureGlobalKeyHandler() {
  if (typeof window === 'undefined' || globalKeyHandlerInstalled) return;
  window.addEventListener('keydown', handleGlobalKeyDown);
  globalKeyHandlerInstalled = true;
}

function removeGlobalKeyHandlerIfIdle() {
  if (typeof window === 'undefined' || !globalKeyHandlerInstalled) return;
  if (sheetStack.length > 0) return;
  window.removeEventListener('keydown', handleGlobalKeyDown);
  globalKeyHandlerInstalled = false;
}

/**
 * Unified PRTS-styled ResponsiveSheet primitive:
 * - Mobile (<768px): Sharp PRTS bottom sheet with guaranteed Dynamic Island top clearance,
 *   safe-bottom Home Indicator clearance, optional diagonal PRTS stripe, and grabber swipe-down dismiss.
 * - Desktop (>=768px): Centered tactical modal (`desktopVariant="modal"`) or right slide-over (`desktopVariant="side"`).
 */
export const ResponsiveSheet: React.FC<ResponsiveSheetProps> = ({
  open = true,
  onClose,
  children,
  detent = 'auto',
  desktopVariant = 'modal',
  maxWidthClass,
  stripe = 'cyan',
  beamTop = true,
  showGrabber = true,
  closeOnBackdrop = true,
  closeOnEscape = true,
  zIndexClass = 'z-40',
  testId,
  ariaLabel,
  panelClassName = '',
}) => {
  const dragStartYRef = useRef<number | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const [dragOffsetY, setDragOffsetY] = useState(0);

  const sheetIdRef = useRef<number>(0);
  if (sheetIdRef.current === 0) sheetIdRef.current = nextSheetId++;

  const panelRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Register in module open-sheet stack, lock scroll and listen for Escape.
  useEffect(() => {
    if (!open) return;
    const entry: SheetStackEntry = {
      id: sheetIdRef.current,
      onClose: () => onCloseRef.current(),
      closeOnEscape,
    };
    sheetStack.push(entry);
    lockBodyScroll();
    ensureGlobalKeyHandler();
    return () => {
      const idx = sheetStack.findIndex((s) => s.id === entry.id);
      if (idx >= 0) sheetStack.splice(idx, 1);
      unlockBodyScroll();
      removeGlobalKeyHandlerIfIdle();
    };
    // Intentionally only re-run when open toggles; closeOnEscape is synced via effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Keep the stack entry's closeOnEscape flag fresh without re-registering.
  useEffect(() => {
    const entry = sheetStack.find((s) => s.id === sheetIdRef.current);
    if (entry) entry.closeOnEscape = closeOnEscape;
  }, [closeOnEscape, open]);

  // Move keyboard focus into the sheet when it opens (unless an inner control already focused).
  useEffect(() => {
    if (!open || typeof window === 'undefined') return;
    const raf = window.requestAnimationFrame(() => {
      const el = panelRef.current;
      if (!el) return;
      if (el.contains(document.activeElement)) return;
      try {
        el.focus({ preventScroll: true });
      } catch {
        el.focus();
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [open]);

  // Abort any in-flight grabber drag on unmount.
  useEffect(
    () => () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    },
    [],
  );

  const endGrabberDrag = useCallback(
    (clientY?: number) => {
      const cleanup = dragCleanupRef.current;
      dragCleanupRef.current = null;
      cleanup?.();
      const startY = dragStartYRef.current;
      dragStartYRef.current = null;
      setDragOffsetY(0);
      if (startY !== null && typeof clientY === 'number' && clientY - startY > 64) {
        onCloseRef.current();
      }
    },
    [],
  );

  const handleGrabberPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    dragStartYRef.current = e.clientY;
    setDragOffsetY(0);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Pointer capture unavailable: window-level listeners below act as fallback.
    }
    const onMove = (ev: PointerEvent) => {
      if (dragStartYRef.current === null) return;
      const delta = ev.clientY - dragStartYRef.current;
      setDragOffsetY(delta > 0 ? Math.min(delta, 220) : 0);
    };
    const onUp = (ev: PointerEvent) => endGrabberDrag(ev.clientY);
    const onCancel = () => endGrabberDrag();
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    dragCleanupRef.current = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
    };
  };

  if (!open) return null;

  const backdropLayout =
    desktopVariant === 'side'
      ? 'flex flex-col justify-end md:flex-row md:justify-end md:items-stretch'
      : 'flex flex-col justify-end md:items-center md:justify-center md:p-6';

  const resolvedDesktopWidth =
    maxWidthClass || (desktopVariant === 'side' ? 'md:w-[460px] lg:w-[500px]' : 'md:max-w-[680px]');

  const mobileHeightClass =
    detent === 'tall'
      ? 'h-[calc(var(--app-height,100dvh)-max(64px,calc(var(--sat,env(safe-area-inset-top,0px))+12px)))]'
      : 'max-h-[calc(var(--app-height,100dvh)-max(64px,calc(var(--sat,env(safe-area-inset-top,0px))+12px)))]';

  const desktopSurfaceClass =
    desktopVariant === 'side'
      ? `md:h-full md:max-h-none md:border-t-0 md:border-l md:pb-0 ${resolvedDesktopWidth}`
      : `md:h-auto md:max-h-[84vh] md:border md:r-sm md:pb-0 ${resolvedDesktopWidth}`;

  return (
    <div
      className={`fixed inset-0 ${zIndexClass} ${backdropLayout} anim-fade`}
      style={{
        background: 'var(--g-backdrop)',
        backdropFilter: 'blur(6px)',
        WebkitBackdropFilter: 'blur(6px)',
      }}
      onClick={() => {
        if (closeOnBackdrop) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        tabIndex={-1}
        data-testid={testId}
        onClick={(e) => e.stopPropagation()}
        style={
          dragOffsetY > 0
            ? { transform: `translateY(${dragOffsetY}px)`, transition: 'none' }
            : undefined
        }
        className={[
          'g-sheet border-t g-rule-2 w-full flex flex-col overflow-hidden safe-bottom safe-x anim-sheet outline-none',
          beamTop ? 'g-cyan-beam-top' : '',
          mobileHeightClass,
          desktopSurfaceClass,
          panelClassName,
        ]
          .filter(Boolean)
          .join(' ')}
      >
        {stripe === 'cyan' && <div className="prts-stripe-cyan shrink-0" />}
        {stripe === 'band' && <div className="prts-stripe-band shrink-0" />}

        {showGrabber && (
          <div
            aria-hidden="true"
            onPointerDown={handleGrabberPointerDown}
            onPointerCancel={() => endGrabberDrag()}
            className="md:hidden shrink-0 flex items-center justify-center pt-2 pb-1 cursor-grab active:cursor-grabbing touch-none select-none"
          >
            <span
              className="w-9 h-[3px] r-xs"
              style={{ background: 'var(--g-rule-2)' }}
            />
          </div>
        )}

        {children}
      </div>
    </div>
  );
};

export default ResponsiveSheet;
