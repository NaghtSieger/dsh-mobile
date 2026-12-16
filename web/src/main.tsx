import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import { isNativePlatform } from './native';
import './index.css';

let safeAreaProbeEl: HTMLDivElement | null = null;
let nativeKeyboardHeight = 0;
let hadSoftKeyboardInCurrentFocus = false;
let allowPwaAccessoryBar = false;
let lastFocusOutAt = 0;
let focusSyncTimers: number[] = [];
let accessoryBarTimer: number | null = null;
let vvScrollRaf = 0;

function clearFocusTimers(): void {
  for (const id of focusSyncTimers) {
    window.clearTimeout(id);
  }
  focusSyncTimers = [];
  if (accessoryBarTimer !== null) {
    window.clearTimeout(accessoryBarTimer);
    accessoryBarTimer = null;
  }
}

function scheduleViewportSyncs(delaysMs: number[]): void {
  for (const ms of delaysMs) {
    const id = window.setTimeout(() => {
      syncAppViewportHeight();
    }, ms);
    focusSyncTimers.push(id);
  }
}

function isEditableElement(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName;
  if (tag === 'TEXTAREA') return !(el as HTMLTextAreaElement).disabled && !(el as HTMLTextAreaElement).readOnly;
  if (tag === 'INPUT') {
    const input = el as HTMLInputElement;
    if (input.disabled || input.readOnly) return false;
    const nonText = new Set(['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit']);
    return !nonText.has((input.type || 'text').toLowerCase());
  }
  return (el as HTMLElement).isContentEditable === true;
}

function readSafeAreaTopPx(): number {
  if (typeof document === 'undefined' || !document.body) return 0;
  if (!safeAreaProbeEl) {
    safeAreaProbeEl = document.createElement('div');
    safeAreaProbeEl.setAttribute('aria-hidden', 'true');
    safeAreaProbeEl.style.cssText =
      'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none;padding-top:env(safe-area-inset-top,0px);';
    document.body.appendChild(safeAreaProbeEl);
  }
  const probeTop = parseFloat(window.getComputedStyle(safeAreaProbeEl).paddingTop) || 0;
  if (probeTop > 0) return probeTop;
  const headerEl = document.querySelector('header.safe-top');
  if (headerEl) {
    const headerTop = parseFloat(window.getComputedStyle(headerEl).paddingTop) || 0;
    if (headerTop > 0) return headerTop;
  }
  return 0;
}

// Sync --app-height and --kb-height cleanly for iOS Standalone PWA (default & legacy WebClips),
// Mobile Safari, and Capacitor native WKWebView without triggering the 873pt html overflow-clip bug.
function syncAppViewportHeight(): void {
  const nav = window.navigator as Navigator & { standalone?: boolean };
  const isNative = isNativePlatform();
  const isStandalone =
    !isNative && (Boolean(nav.standalone) || window.matchMedia('(display-mode: standalone)').matches);
  const isIosTouch =
    /iPhone|iPad|iPod/i.test(nav.userAgent) ||
    (nav.platform === 'MacIntel' && nav.maxTouchPoints > 1);
  const vv = window.visualViewport;
  const rawInnerH = window.innerHeight;

  // Detect legacy iOS Home Screen WebClips saved with UIWebClipStatusBarStyleLegacyBlackTranslucent:
  // Fresh WebClips (UIWebClipStatusBarStyleDefault) start at y=59pt with safe-area-inset-top=0px (zero blur)
  // and innerHeight=873pt covers the entire 59..932pt screen.
  // Legacy WebClips start at y=0pt with safe-area-inset-top>=20px, yet WebKit still reports innerHeight=873pt
  // (screen.height - 59pt), which would leave a 59pt+34pt=93pt dead void at the bottom unless expanded to screenH.
  const safeTopPx = isStandalone && isIosTouch ? readSafeAreaTopPx() : 0;
  const isLegacyTranslucentWebClip = isStandalone && isIosTouch && safeTopPx >= 20;
  const screenH =
    rawInnerH >= window.innerWidth
      ? Math.max(window.screen.width, window.screen.height)
      : Math.min(window.screen.width, window.screen.height);
  const baseH = isLegacyTranslucentWebClip ? Math.max(rawInnerH, screenH) : rawInnerH;

  const vvScale = vv && vv.scale > 0 ? vv.scale : 1;
  const isZoomed = vvScale > 1.02;
  // Normalize visualViewport height back to layout pixels so pinch/auto-zoom never mimics a soft keyboard.
  const effectiveVvH = vv ? Math.round(vv.height * vvScale) : rawInnerH;
  const vvDelta = vv ? Math.max(0, Math.round(rawInnerH - effectiveVvH)) : 0;
  let editableFocused = isEditableElement(document.activeElement);

  // Real mobile soft keyboards reduce viewport height by >= 140pt; ignore small Safari bar jitters.
  // After focusout settles (>= 360ms with no editable focus), never stay pinned to a stale WebKit vv.height.
  const focusOutSettled = !editableFocused && lastFocusOutAt > 0 && Date.now() - lastFocusOutAt >= 360;
  const vvShrank = !isZoomed && !focusOutSettled && vvDelta >= 100 && (editableFocused || vvDelta >= 150);

  if (editableFocused && vvShrank) {
    hadSoftKeyboardInCurrentFocus = true;
    allowPwaAccessoryBar = false;
  } else if (hadSoftKeyboardInCurrentFocus && !vvShrank && editableFocused) {
    // Software keyboard was dismissed by the user (hide key / swipe down) while WebKit left focus on the input.
    hadSoftKeyboardInCurrentFocus = false;
    allowPwaAccessoryBar = false;
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
    editableFocused = false;
  }

  const keyboardOpen = vvShrank || (isNative && nativeKeyboardHeight > 0);
  // On iOS 26/27 Standalone PWA with hardware keyboard (or collapsed soft keyboard), iOS renders a ~58pt
  // floating Liquid Glass input accessory bar (^ v ✓) over the bottom edge without resizing visualViewport.
  // Only lift when a genuine hardware-keyboard focus persists without ever shrinking visualViewport.
  const pwaAccessoryBarOverlay =
    isStandalone && isIosTouch && editableFocused && !vvShrank && allowPwaAccessoryBar && !hadSoftKeyboardInCurrentFocus;

  const targetH = vvShrank && vv ? Math.round(vv.height) : Math.round(baseH);
  const offsetTop =
    keyboardOpen && !isZoomed && !isLegacyTranslucentWebClip && vv && vv.offsetTop > 0
      ? Math.round(vv.offsetTop)
      : 0;
  const nativeKbNeedsOffset = isNative && nativeKeyboardHeight > 0 && !vvShrank;
  const kbH = nativeKbNeedsOffset ? nativeKeyboardHeight : vvShrank ? vvDelta : 0;

  document.documentElement.style.setProperty('--app-height', targetH > 0 ? `${targetH}px` : '100dvh');
  document.documentElement.style.setProperty('--app-offset-top', `${offsetTop}px`);
  document.documentElement.style.setProperty('--kb-height', `${kbH}px`);
  document.documentElement.classList.toggle('is-standalone', isStandalone);
  document.documentElement.classList.toggle('is-native-app', isNative);
  document.documentElement.classList.toggle('is-keyboard-open', keyboardOpen);
  document.documentElement.classList.toggle('is-native-kb-offset', nativeKbNeedsOffset);
  document.documentElement.classList.toggle('is-pwa-accessory-bar', pwaAccessoryBarOverlay);
  document.documentElement.classList.toggle('is-legacy-pwa-blur', isLegacyTranslucentWebClip);
  if (isLegacyTranslucentWebClip) {
    document.documentElement.dataset.legacyPwaBlur = '1';
  } else {
    delete document.documentElement.dataset.legacyPwaBlur;
  }
  window.dispatchEvent(new CustomEvent('agy:viewport-sync', { detail: { isLegacyTranslucentWebClip } }));

  // Prevent iOS Safari / WebView from leaving the document scrolled down when soft keyboard opens/closes
  if (!keyboardOpen) {
    if (window.scrollY > 0 || (vv && vv.offsetTop > 0)) {
      window.scrollTo(0, 0);
    }
  } else if (window.scrollY > 0) {
    window.scrollTo(0, 0);
  }
}

syncAppViewportHeight();
window.requestAnimationFrame(() => {
  syncAppViewportHeight();
  window.requestAnimationFrame(syncAppViewportHeight);
});
window.setTimeout(syncAppViewportHeight, 200);
window.setTimeout(syncAppViewportHeight, 600);
window.addEventListener('DOMContentLoaded', syncAppViewportHeight);
window.addEventListener('load', syncAppViewportHeight);
window.addEventListener('pageshow', syncAppViewportHeight);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) syncAppViewportHeight();
});
window.addEventListener('resize', syncAppViewportHeight);
window.addEventListener('orientationchange', () => {
  window.setTimeout(syncAppViewportHeight, 120);
  window.setTimeout(syncAppViewportHeight, 320);
});
window.addEventListener('agy:native-keyboard', ((ev: CustomEvent<{ height?: number }>) => {
  nativeKeyboardHeight = Math.max(0, Math.round(ev.detail?.height || 0));
  syncAppViewportHeight();
}) as EventListener);
document.addEventListener('focusin', () => {
  clearFocusTimers();
  lastFocusOutAt = 0;
  hadSoftKeyboardInCurrentFocus = false;
  allowPwaAccessoryBar = false;
  syncAppViewportHeight();
  scheduleViewportSyncs([60, 180, 340, 520]);
  accessoryBarTimer = window.setTimeout(() => {
    accessoryBarTimer = null;
    if (isEditableElement(document.activeElement) && !hadSoftKeyboardInCurrentFocus) {
      allowPwaAccessoryBar = true;
      syncAppViewportHeight();
    }
  }, 360);
});
document.addEventListener('focusout', () => {
  clearFocusTimers();
  hadSoftKeyboardInCurrentFocus = false;
  allowPwaAccessoryBar = false;
  lastFocusOutAt = Date.now();
  syncAppViewportHeight();
  scheduleViewportSyncs([60, 180, 380, 560, 820]);
});
window.visualViewport?.addEventListener('resize', syncAppViewportHeight);
window.visualViewport?.addEventListener('scroll', () => {
  if (vvScrollRaf) return;
  vvScrollRaf = window.requestAnimationFrame(() => {
    vvScrollRaf = 0;
    syncAppViewportHeight();
  });
});

// Register Service Worker for offline shell + iOS 16.4+ Web Push (PWA/browser only, not Capacitor)
if (
  !isNativePlatform() &&
  'serviceWorker' in navigator &&
  (window.isSecureContext || window.location.hostname === 'localhost')
) {
  const hadController = Boolean(navigator.serviceWorker.controller);
  let reloadedOnControllerChange = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloadedOnControllerChange) return;
    reloadedOnControllerChange = true;
    window.location.reload();
  });
  const registerServiceWorker = () => {
    navigator.serviceWorker
      .register('./sw.js', { updateViaCache: 'none' })
      .then((reg) => {
        void reg.update().catch(() => undefined);
        document.addEventListener('visibilitychange', () => {
          if (!document.hidden) {
            void reg.update().catch(() => undefined);
          }
        });
      })
      .catch(() => undefined);
  };
  if (document.readyState === 'complete') {
    registerServiceWorker();
  } else {
    window.addEventListener('load', registerServiceWorker, { once: true });
  }
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
