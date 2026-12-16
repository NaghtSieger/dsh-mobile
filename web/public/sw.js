/* ENDLINK Service Worker — Offline Shell + iOS 16.4+ / Android Web Push + Interactive Approval Actions */
const CACHE_NAME = 'endlink-shell-v5';
const APP_SHELL = [
  './',
  './index.html',
  './manifest.webmanifest?v=4',
  './icons/icon-192.png?v=4',
  './icons/icon-light-192.png?v=4',
  './icons/icon-dark-192.png?v=4',
  './icons/apple-touch-icon.png?v=4',
  './icons/apple-touch-icon-light.png?v=4',
  './icons/apple-touch-icon-dark.png?v=4',
];

let swAuthConfig = { serverUrl: '', token: '' };

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) =>
        Promise.all(
          APP_SHELL.map((u) =>
            cache.add(new Request(u, { cache: 'no-store' })).catch(() => undefined),
          ),
        ),
      )
      .catch(() => undefined)
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('message', (event) => {
  const msg = event.data;
  if (msg && (msg.type === 'dsh_sw_auth' || msg.type === 'agy_sw_auth')) {
    swAuthConfig = {
      serverUrl: typeof msg.serverUrl === 'string' ? msg.serverUrl.replace(/\/+$/, '') : '',
      token: typeof msg.token === 'string' ? msg.token : '',
    };
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/ws')) return;

  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req, { cache: 'no-store' })
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            const copyRoot = res.clone();
            caches.open(CACHE_NAME).then((c) => {
              void c.put('./index.html', copy);
              void c.put('./', copyRoot);
            }).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match('./index.html', { ignoreSearch: true }).then((r) => r || Response.error())),
    );
    return;
  }

  event.respondWith(
    caches.match(req, { ignoreSearch: true }).then((cached) => {
      const networkFetch = fetch(req)
        .then((res) => {
          const contentType = (res.headers && res.headers.get('content-type')) || '';
          // Never poison the shell asset cache with an HTML fallback response (SPA 200 HTML).
          if (res.ok && res.type === 'basic' && !/text\/html/i.test(contentType)) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => cached || Response.error());
      return cached || networkFetch;
    }),
  );
});

self.addEventListener('push', (event) => {
  let payload = {
    title: 'ENDLINK',
    body: '收到新的 DeepSeek Harness 会话状态更新',
    sessionId: '',
    approvalId: '',
    questionId: '',
    kind: '',
    tag: 'endlink',
    url: './',
  };

  if (event.data) {
    try {
      const parsed = event.data.json();
      payload = { ...payload, ...parsed };
    } catch {
      payload.body = event.data.text() || payload.body;
    }
  }

  const actions = payload.approvalId
    ? [
        { action: 'approve', title: '允许执行' },
        { action: 'deny', title: '拒绝' },
      ]
    : payload.questionId
      ? [{ action: 'answer', title: '前往回答' }]
      : [];

  const options = {
    body: payload.body,
    icon: './icons/icon-192.png?v=4',
    badge: './icons/icon-192.png?v=4',
    tag:
      payload.tag ||
      (payload.approvalId
        ? `dsh-approval-${payload.approvalId}`
        : payload.questionId
          ? `dsh-question-${payload.questionId}`
          : payload.sessionId
            ? `dsh-${payload.sessionId}`
            : 'endlink'),
    renotify: true,
    actions,
    data: {
      sessionId: payload.sessionId || '',
      approvalId: payload.approvalId || '',
      questionId: payload.questionId || '',
      kind: payload.kind || '',
      url: payload.url || './',
    },
  };

  event.waitUntil(self.registration.showNotification(payload.title || 'ENDLINK', options));
});

function buildDeepLinkUrl(data) {
  if (!data.sessionId && !data.approvalId && !data.questionId) {
    return data.url || './';
  }
  const params = new URLSearchParams();
  if (data.sessionId) params.set('session', data.sessionId);
  if (data.approvalId) params.set('approval', data.approvalId);
  if (data.questionId) params.set('question', data.questionId);
  return `./#${params.toString()}`;
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const action = event.action || '';
  const targetUrl = buildDeepLinkUrl(data);

  if ((action === 'approve' || action === 'deny') && data.approvalId) {
    const decision = action === 'approve' ? 'allow' : 'deny';
    event.waitUntil(
      (async () => {
        if (swAuthConfig.token) {
          try {
            const base = swAuthConfig.serverUrl || self.location.origin;
            const res = await fetch(`${base}/api/approvals/${encodeURIComponent(data.approvalId)}`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${swAuthConfig.token}`,
              },
              body: JSON.stringify({ decision }),
            });
            if (res.ok) {
              const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
              for (const client of clients) {
                client.postMessage({
                  type: 'approval_resolved_from_sw',
                  approvalId: data.approvalId,
                  sessionId: data.sessionId || '',
                  decision,
                });
              }
              return;
            }
          } catch {
            // Fall through to client handoff
          }
        }

        const clientList = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        for (const client of clientList) {
          client.postMessage({
            type: 'resolve_approval_from_push',
            sessionId: data.sessionId || '',
            approvalId: data.approvalId,
            decision,
          });
          if ('focus' in client) {
            await client.focus();
          }
          return;
        }
        if (self.clients.openWindow) {
          await self.clients.openWindow(targetUrl);
        }
      })(),
    );
    return;
  }

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if ('focus' in client) {
          if (data.sessionId || data.approvalId || data.questionId) {
            client.postMessage({
              type: 'focus_session',
              sessionId: data.sessionId || '',
              approvalId: data.approvalId || '',
              questionId: data.questionId || '',
            });
          }
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    }),
  );
});
