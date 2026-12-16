import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { App as CapApp } from '@capacitor/app';
import { Browser } from '@capacitor/browser';
import { Haptics, ImpactStyle, NotificationType } from '@capacitor/haptics';
import { Keyboard } from '@capacitor/keyboard';
import { StatusBar, Style } from '@capacitor/status-bar';
import type { ThemeMode } from './types';

interface NativePermissionStatus {
  receive?: 'prompt' | 'prompt-with-rationale' | 'granted' | 'denied';
  display?: 'prompt' | 'prompt-with-rationale' | 'granted' | 'denied';
}

interface NativePushPlugin {
  checkPermissions(): Promise<NativePermissionStatus>;
  requestPermissions(): Promise<NativePermissionStatus>;
  register(): Promise<void>;
  addListener(
    eventName: 'registration',
    listenerFunc: (token: { value: string }) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'registrationError',
    listenerFunc: (err: { error: string }) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'pushNotificationActionPerformed',
    listenerFunc: (action: {
      actionId?: string;
      notification?: { data?: Record<string, unknown> };
    }) => void,
  ): Promise<PluginListenerHandle>;
}

interface NativeLocalNotificationsPlugin {
  checkPermissions(): Promise<NativePermissionStatus>;
  requestPermissions(): Promise<NativePermissionStatus>;
  schedule(options: {
    notifications: Array<{
      id: number;
      title: string;
      body: string;
      extra?: Record<string, unknown>;
    }>;
  }): Promise<unknown>;
  addListener(
    eventName: 'localNotificationActionPerformed',
    listenerFunc: (action: {
      actionId?: string;
      notification?: { extra?: Record<string, unknown> };
    }) => void,
  ): Promise<PluginListenerHandle>;
}

const NativePushNotifications = registerPlugin<NativePushPlugin>('PushNotifications');
const NativeLocalNotifications = registerPlugin<NativeLocalNotificationsPlugin>('LocalNotifications');

export function isNativePlatform(): boolean {
  try {
    return Capacitor.isNativePlatform();
  } catch {
    return false;
  }
}

export function isNativeIos(): boolean {
  try {
    return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'ios';
  } catch {
    return false;
  }
}

export function getNativePlatformKind(): 'ios' | 'android' | 'web' {
  try {
    if (!Capacitor.isNativePlatform()) return 'web';
    const p = Capacitor.getPlatform();
    return p === 'ios' ? 'ios' : p === 'android' ? 'android' : 'web';
  } catch {
    return 'web';
  }
}

export function isNativePushAvailable(): boolean {
  if (!isNativePlatform()) return false;
  try {
    return (
      Capacitor.isPluginAvailable('PushNotifications') ||
      Capacitor.isPluginAvailable('LocalNotifications')
    );
  } catch {
    return false;
  }
}

export async function syncNativeStatusBar(theme: ThemeMode): Promise<void> {
  if (!isNativePlatform()) return;
  try {
    const isLight =
      theme === 'archive' ||
      theme === 'dsh-light' ||
      (theme === 'system' &&
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-color-scheme: light)').matches);
    const bg =
      theme === 'archive'
        ? '#faf7f0'
        : theme === 'dsh-light'
          ? '#ffffff'
          : theme === 'dsh-dark'
            ? '#131720'
            : isLight
              ? '#ffffff'
              : '#0b0f17';
    await StatusBar.setOverlaysWebView({ overlay: true });
    // Style.Dark = light status bar text (for dark backgrounds)
    // Style.Light = dark status bar text (for light backgrounds)
    await StatusBar.setStyle({ style: isLight ? Style.Light : Style.Dark });
    await StatusBar.setBackgroundColor({ color: bg });
  } catch {
    // ignore on unsupported environments
  }
}

export async function hapticTap(style: 'light' | 'medium' | 'heavy' = 'light'): Promise<void> {
  if (isNativePlatform()) {
    try {
      const map = {
        light: ImpactStyle.Light,
        medium: ImpactStyle.Medium,
        heavy: ImpactStyle.Heavy,
      };
      await Haptics.impact({ style: map[style] });
      return;
    } catch {
      // fall through to navigator.vibrate
    }
  }
  if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
    try {
      const ms = style === 'heavy' ? 24 : style === 'medium' ? 15 : 8;
      navigator.vibrate(ms);
    } catch {
      // ignore
    }
  }
}

export async function hapticNotify(kind: 'success' | 'warning' | 'error' = 'success'): Promise<void> {
  if (isNativePlatform()) {
    try {
      const map = {
        success: NotificationType.Success,
        warning: NotificationType.Warning,
        error: NotificationType.Error,
      };
      await Haptics.notification({ type: map[kind] });
      return;
    } catch {
      // fall through to navigator.vibrate
    }
  }
  if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
    try {
      const pattern =
        kind === 'error' ? [22, 40, 26] : kind === 'warning' ? [14, 35, 14] : [12];
      navigator.vibrate(pattern);
    } catch {
      // ignore
    }
  }
}

export async function openExternalUrl(url: string): Promise<void> {
  if (!url) return;
  if (isNativePlatform()) {
    try {
      await Browser.open({ url, presentationStyle: 'popover' });
      return;
    } catch {
      // fallback below
    }
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

export async function registerNativeNotifications(handlers: {
  onDeviceToken?: (token: string, platform: 'ios' | 'android') => void;
  onNotificationAction?: (payload: {
    sessionId?: string;
    approvalId?: string;
    questionId?: string;
    actionId?: string;
  }) => void;
  onRegistrationError?: (error: string) => void;
}): Promise<{ granted: boolean; cleanups: Array<() => void> }> {
  const cleanups: Array<() => void> = [];
  if (!isNativePlatform()) return { granted: false, cleanups };

  let granted = false;
  const platformKind = getNativePlatformKind();

  if (Capacitor.isPluginAvailable('LocalNotifications')) {
    try {
      const perm = await NativeLocalNotifications.requestPermissions();
      if (perm.display === 'granted') granted = true;
      const h = await NativeLocalNotifications.addListener('localNotificationActionPerformed', (ev) => {
        const extra = ev.notification?.extra || {};
        handlers.onNotificationAction?.({
          sessionId: typeof extra.sessionId === 'string' ? extra.sessionId : undefined,
          approvalId: typeof extra.approvalId === 'string' ? extra.approvalId : undefined,
          questionId: typeof extra.questionId === 'string' ? extra.questionId : undefined,
          actionId: ev.actionId,
        });
      });
      cleanups.push(() => void h.remove());
    } catch {
      // ignore
    }
  }

  if (Capacitor.isPluginAvailable('PushNotifications')) {
    try {
      const perm = await NativePushNotifications.requestPermissions();
      if (perm.receive === 'granted') {
        granted = true;
        const regHandle = await NativePushNotifications.addListener('registration', (tok) => {
          if (tok?.value && (platformKind === 'ios' || platformKind === 'android')) {
            handlers.onDeviceToken?.(tok.value, platformKind);
          }
        });
        cleanups.push(() => void regHandle.remove());

        const regErrorHandle = await NativePushNotifications.addListener('registrationError', (err) => {
          const message = err?.error || '推送注册失败';
          console.warn('[ENDLINK] Native push registration error:', message);
          handlers.onRegistrationError?.(message);
        });
        cleanups.push(() => void regErrorHandle.remove());

        const actHandle = await NativePushNotifications.addListener('pushNotificationActionPerformed', (ev) => {
          const data = ev.notification?.data || {};
          handlers.onNotificationAction?.({
            sessionId: typeof data.sessionId === 'string' ? data.sessionId : undefined,
            approvalId: typeof data.approvalId === 'string' ? data.approvalId : undefined,
            questionId: typeof data.questionId === 'string' ? data.questionId : undefined,
            actionId: ev.actionId,
          });
        });
        cleanups.push(() => void actHandle.remove());

        await NativePushNotifications.register();
      }
    } catch (err) {
      // ignore if APNs entitlement is absent on unsigned simulator build
      const message = err instanceof Error ? err.message : String(err);
      console.warn('[ENDLINK] Native push setup failed:', message);
      handlers.onRegistrationError?.(message);
    }
  }

  return { granted, cleanups };
}

export async function scheduleNativeLocalNotification(opts: {
  title: string;
  body: string;
  sessionId?: string;
  approvalId?: string;
  questionId?: string;
}): Promise<void> {
  if (!isNativePlatform() || !Capacitor.isPluginAvailable('LocalNotifications')) return;
  try {
    const id = Math.floor((Date.now() % 2_000_000_000) + Math.random() * 1000);
    await NativeLocalNotifications.schedule({
      notifications: [
        {
          id,
          title: opts.title,
          body: opts.body,
          extra: {
            sessionId: opts.sessionId || '',
            approvalId: opts.approvalId || '',
            questionId: opts.questionId || '',
          },
        },
      ],
    });
  } catch {
    // ignore
  }
}

export function attachNativeAppListeners(handlers: {
  onUrlOpen?: (url: string) => void;
  onKeyboardHeightChange?: (height: number) => void;
  onBackButton?: () => boolean;
}): () => void {
  if (!isNativePlatform()) return () => {};
  const cleanups: Array<() => void> = [];

  if (handlers.onUrlOpen) {
    const cb = handlers.onUrlOpen;
    void CapApp.getLaunchUrl()
      .then((res) => {
        if (res?.url) cb(res.url);
      })
      .catch(() => undefined);

    void CapApp.addListener('appUrlOpen', (ev) => {
      if (ev.url) cb(ev.url);
    })
      .then((handle) => {
        cleanups.push(() => void handle.remove());
      })
      .catch(() => undefined);
  }

  if (handlers.onKeyboardHeightChange) {
    const onKb = handlers.onKeyboardHeightChange;
    void Keyboard.addListener('keyboardWillShow', (info) => {
      onKb(Math.max(0, Math.round(info.keyboardHeight || 0)));
    })
      .then((h) => cleanups.push(() => void h.remove()))
      .catch(() => undefined);
    void Keyboard.addListener('keyboardWillHide', () => {
      onKb(0);
    })
      .then((h) => cleanups.push(() => void h.remove()))
      .catch(() => undefined);
  }

  if (handlers.onBackButton) {
    const onBack = handlers.onBackButton;
    void CapApp.addListener('backButton', ({ canGoBack }) => {
      const handled = onBack();
      if (handled) return;
      if (canGoBack) {
        window.history.back();
      } else {
        void CapApp.minimizeApp().catch(() => undefined);
      }
    })
      .then((h) => cleanups.push(() => void h.remove()))
      .catch(() => undefined);
  }

  return () => {
    for (const fn of cleanups) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
  };
}
