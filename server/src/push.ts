import webpush from 'web-push';
import type { NativeDevicePushToken, PushSubscriptionInput } from '../../shared/types.js';
import { MobileStore } from './store.js';

export interface PushPayload {
  title: string;
  body: string;
  tag?: string;
  url?: string;
  sessionId?: string;
  approvalId?: string;
  questionId?: string;
  kind?: 'approval' | 'question' | 'plan-review' | 'goal' | 'schedule' | 'complete' | 'error';
  actions?: Array<{ action: string; title: string }>;
}

export class PushService {
  private vapidPublicKey: string;

  constructor(private store: MobileStore) {
    let keys = this.store.getVapidKeys();
    if (!keys) {
      const generated = webpush.generateVAPIDKeys();
      keys = {
        publicKey: generated.publicKey,
        privateKey: generated.privateKey,
        subject: 'mailto:endlink@localhost',
      };
      this.store.saveVapidKeys(keys);
    }
    this.vapidPublicKey = keys.publicKey;
    webpush.setVapidDetails(keys.subject, keys.publicKey, keys.privateKey);
  }

  getVapidPublicKey(): string {
    return this.vapidPublicKey;
  }

  subscribe(sub: PushSubscriptionInput): { count: number } {
    const list = this.store.upsertPushSubscription(sub);
    return { count: list.length };
  }

  unsubscribe(endpoint: string): { count: number } {
    const list = this.store.removePushSubscription(endpoint);
    return { count: list.length };
  }

  registerDevice(input: NativeDevicePushToken): { count: number } {
    const list = this.store.upsertDeviceToken(input);
    return { count: list.length };
  }

  unregisterDevice(token: string): { count: number } {
    const list = this.store.removeDeviceToken(token);
    return { count: list.length };
  }

  async sendToAll(payload: PushPayload): Promise<{
    sent: number;
    failed: number;
    removed: number;
    webPush: {
      subscriptions: number;
      sent: number;
      failed: number;
      removed: number;
    };
    native: {
      total: number;
      ios: number;
      android: number;
      delivered: number;
      skipped: number;
      apnsConfigured: boolean;
      missingApnsEnv: string[];
      note: string;
    };
  }> {
    const subs = this.store.getPushSubscriptions();
    const deviceTokens = this.store.getDeviceTokens();
    const requiredApnsEnv = [
      'ENDLINK_APNS_KEY_PATH',
      'ENDLINK_APNS_KEY_ID',
      'ENDLINK_APNS_TEAM_ID',
      'ENDLINK_APNS_BUNDLE_ID',
    ];
    const missingApnsEnv = requiredApnsEnv.filter((name) => !process.env[name]?.trim());
    const apnsConfigured = missingApnsEnv.length === 0;
    const iosTokens = deviceTokens.filter((t) => t.platform === 'ios').length;
    const androidTokens = deviceTokens.filter((t) => t.platform === 'android').length;
    const nativeStatus = {
      total: deviceTokens.length,
      ios: iosTokens,
      android: androidTokens,
      delivered: 0,
      skipped: deviceTokens.length,
      apnsConfigured,
      missingApnsEnv,
      note: apnsConfigured
        ? 'ENDLINK_APNS_* credentials detected, but APNs delivery is not implemented in this server; native tokens were skipped.'
        : 'APNs credentials (ENDLINK_APNS_*) are not configured; native device tokens are recorded but not delivered.',
    };

    const enriched: PushPayload = {
      ...payload,
      ...(payload.approvalId && !payload.actions
        ? {
            actions: [
              { action: 'approve', title: '批准' },
              { action: 'deny', title: '拒绝' },
            ],
          }
        : {}),
    };

    const body = JSON.stringify(enriched);
    let sent = 0;
    let failed = 0;
    let removed = 0;

    if (subs.length === 0) {
      return {
        sent: 0,
        failed: 0,
        removed: 0,
        webPush: { subscriptions: 0, sent: 0, failed: 0, removed: 0 },
        native: nativeStatus,
      };
    }

    await Promise.all(
      subs.map(async (sub) => {
        try {
          await webpush.sendNotification(sub, body, { TTL: 3600 });
          sent += 1;
        } catch (err: unknown) {
          failed += 1;
          const statusCode =
            typeof err === 'object' && err !== null && 'statusCode' in err
              ? Number((err as { statusCode?: unknown }).statusCode)
              : 0;
          if (statusCode === 404 || statusCode === 410) {
            this.store.removePushSubscription(sub.endpoint);
            removed += 1;
          }
        }
      })
    );

    return {
      sent,
      failed,
      removed,
      webPush: {
        subscriptions: subs.length,
        sent,
        failed,
        removed,
      },
      native: nativeStatus,
    };
  }
}
