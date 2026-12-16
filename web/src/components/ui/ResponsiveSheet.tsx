import React, { useEffect, useRef, useState } from 'react';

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
  const [dragOffsetY, setDragOffsetY] = useState(0);

  useEffect(() => {
    if (!open || !closeOnEscape) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, closeOnEscape, onClose]);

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

  const handleGrabberPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    dragStartYRef.current = e.clientY;
    setDragOffsetY(0);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore on environments without pointer capture
    }
  };

  const handleGrabberPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragStartYRef.current === null) return;
    const delta = e.clientY - dragStartYRef.current;
    setDragOffsetY(delta > 0 ? Math.min(delta, 220) : 0);
  };

  const handleGrabberPointerEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragStartYRef.current === null) return;
    const delta = e.clientY - dragStartYRef.current;
    dragStartYRef.current = null;
    setDragOffsetY(0);
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    if (delta > 64) {
      onClose();
    }
  };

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
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        data-testid={testId}
        onClick={(e) => e.stopPropagation()}
        style={
          dragOffsetY > 0
            ? { transform: `translateY(${dragOffsetY}px)`, transition: 'none' }
            : undefined
        }
        className={[
          'g-sheet border-t g-rule-2 w-full flex flex-col overflow-hidden safe-bottom safe-x anim-sheet',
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
            onPointerMove={handleGrabberPointerMove}
            onPointerUp={handleGrabberPointerEnd}
            onPointerCancel={handleGrabberPointerEnd}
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
