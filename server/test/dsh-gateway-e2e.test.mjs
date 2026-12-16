import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocketServer } from 'ws';

import { DshArtifactWatcher } from '../dist/server/src/dsh-artifact-watcher.js';
import { DshGatewayManager } from '../dist/server/src/dsh-gateway.js';
import { DshHostInspector } from '../dist/server/src/dsh-inspector.js';
import {
  DshMuxClient,
  REMOTE_EVENT_STREAM_ENDPOINT,
  REMOTE_STREAM_MUX_PATH,
} from '../dist/server/src/dsh-mux-client.js';
import { DshRpcClient } from '../dist/server/src/dsh-rpc-client.js';
import { DshSessionSync } from '../dist/server/src/dsh-session-sync.js';
import { GitInspector } from '../dist/server/src/git-inspector.js';
import { MobileHttpServer } from '../dist/server/src/http-ws.js';
import { MediaProxy } from '../dist/server/src/media-proxy.js';
import { PushService } from '../dist/server/src/push.js';
import { DshScheduleBridge } from '../dist/server/src/schedule-bridge.js';
import { HostExecutor } from '../dist/server/src/ssh-exec.js';
import { MobileStore } from '../dist/server/src/store.js';
import { SubagentInspector } from '../dist/server/src/subagent-inspector.js';
import { TerminalManager } from '../dist/server/src/terminal-manager.js';

function waitUntil(predicate, timeoutMs = 3000, label = 'condition') {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      let ok = false;
      try {
        ok = Boolean(predicate());
      } catch {
        ok = false;
      }
      if (ok) {
        resolve();
        return;
      }
      if (Date.now() - started >= timeoutMs) {
        reject(new Error(`Timed out waiting for ${label}`));
        return;
      }
      setTimeout(tick, 15);
    };
    tick();
  });
}

/** Unwrap the RPC request object from the mock's recorded HTTP payload. */
function requestOf(rpcCall) {
  return rpcCall?.payload?.args?.request ?? rpcCall?.payload?.args ?? rpcCall?.payload ?? {};
}

/**
 * Stand up an in-process mock DSH Host server implementing:
 * - GET /?token=<launchToken> -> 302 + Set-Cookie: dsh-auth-mock=...
 * - POST /api/<endpoint> -> DSH server-response envelope
 * - WS /api/remote.mux -> multiplexed logical streams
 */
async function startMockDshHost() {
  const rpcCalls = [];
  const muxSockets = new Set();
  const muxClients = new Map();
  const mockSessions = [
    {
      id: 'sess-mock-1',
      title: 'Mock DSH Session',
      workspace: '/tmp/mock-ws',
      model: 'deepseek-reasoner',
      status: 'idle',
      updatedAt: '2026-12-16T11:00:00.000Z',
    },
  ];

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');

    // DSH direct launch token exchange: GET /?token=...
    if (req.method === 'GET' && url.pathname === '/' && url.searchParams.has('token')) {
      if (url.searchParams.get('token') === 'valid-launch-token') {
        res.writeHead(302, {
          Location: '/',
          'Set-Cookie': 'dsh-auth-mock=mock_cookie_42; HttpOnly; SameSite=Lax; Path=/',
        });
        res.end();
        return;
      }
      res.writeHead(401, { 'Content-Type': 'text/plain' });
      res.end('invalid token');
      return;
    }

    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        // ignore
      }

      if (url.pathname.startsWith('/api/')) {
        const endpoint = url.pathname.slice('/api/'.length);
        const payload = body.payload ?? body;
        rpcCalls.push({
          endpoint,
          payload,
          cookie: req.headers.cookie || '',
          authorization: req.headers.authorization || '',
          gatewayScope: req.headers['x-dsh-gateway-scope'] || '',
        });

        const ok = (value) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, ok: true, value }));
        };

        if (endpoint === 'runtime/health' || endpoint === 'health' || endpoint === 'host/info') {
          return ok({ version: '0.2.0-mock', home: '/tmp', status: 'ok' });
        }
        if (endpoint === 'sessions/list' || endpoint === 'session/list') {
          return ok({ sessions: mockSessions });
        }
        if (endpoint === 'models/catalog') {
          return ok({
            models: [
              { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', provider: 'deepseek' },
              { id: 'gemini-4-neon', name: 'Gemini 4 Neon', provider: 'google' },
            ],
          });
        }
        if (endpoint === 'providers/list' || endpoint === 'llm/providers') {
          return ok({
            providers: [{ id: 'deepseek', name: 'DeepSeek', configured: true, routable: true, modelsCount: 2 }],
          });
        }
        if (endpoint === 'settings/list' || endpoint === 'settings/listNamespaces') {
          return ok({
            namespaces: [{ ns: 'core', title: 'Core', revision: 1, values: { theme: 'dark' } }],
          });
        }
        if (endpoint === 'presets/agents/list' || endpoint === 'agentPresets/list') {
          return ok({ presets: [{ id: 'coder', name: 'Coder', active: true }] });
        }
        if (endpoint === 'presets/permissions/list' || endpoint === 'permissionPresets/list') {
          return ok({ presets: [{ id: 'default', name: 'Default', active: true }] });
        }
        if (endpoint === 'session/fork') {
          return ok({
            sessionId: 'sess-fork-1',
            title: 'Forked Session',
            cwd: '/tmp/mock-ws',
            updatedAt: Date.now(),
          });
        }
        if (endpoint === 'pluginMarket/listIndexes') {
          return ok([{ url: 'https://market.example/index.json', title: 'Mock Market' }]);
        }
        if (endpoint === 'pluginMarket/search') {
          return ok({
            title: 'Mock Market',
            entries: [
              {
                name: 'demo-plugin',
                title: 'Demo Plugin',
                description: 'A demo plugin',
                defaultVersion: '1.0.0',
                metadata: { keywords: ['demo'] },
              },
            ],
          });
        }
        if (endpoint === 'subscriptions-auth.status') {
          return ok({
            accounts: [{ provider: 'deepseek', account: 'main', label: 'Main', default: true }],
          });
        }
        return ok({ ok: true });
      }

      if (url.pathname === '/_gateway/pair' && req.method === 'POST') {
        if (body.code === 'CODE-58942') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, secret: 'gw_secret_token_9876543210' }));
          return;
        }
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'PAIRING_CODE_INVALID' }));
        return;
      }

      res.writeHead(404);
      res.end('Not Found');
    });
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (u.pathname === REMOTE_STREAM_MUX_PATH) {
      wss.handleUpgrade(req, socket, head, (ws) => {
        muxSockets.add(ws);
        const client = {
          ws,
          streams: new Map(),
          eventsStreamId: null,
          controlStreamId: null,
        };
        muxClients.set(ws, client);
        ws.on('close', () => {
          muxSockets.delete(ws);
          muxClients.delete(ws);
        });
        ws.on('message', (buf) => {
          try {
            const msg = JSON.parse(buf.toString('utf8'));
            if (msg.type !== 'open') return;
            client.streams.set(msg.streamId, msg.endpoint);
            if (msg.endpoint === REMOTE_EVENT_STREAM_ENDPOINT) {
              const args = msg.payload && typeof msg.payload === 'object' ? msg.payload.args : undefined;
              const emptyArgs =
                args !== null &&
                typeof args === 'object' &&
                !Array.isArray(args) &&
                Object.keys(args).length === 0;
              if (emptyArgs) {
                // The mobile gateway gates the connection generation on this opening ready frame.
                client.eventsStreamId = msg.streamId;
                ws.send(
                  JSON.stringify({
                    type: 'item',
                    streamId: msg.streamId,
                    value: { type: 'ready', clientId: 'mock-client-1', hostHome: '/tmp' },
                  }),
                );
              }
            } else if (msg.endpoint === 'session/control') {
              client.controlStreamId = msg.streamId;
            } else if (msg.endpoint === 'session/follow') {
              ws.send(
                JSON.stringify({
                  type: 'item',
                  streamId: msg.streamId,
                  value: {
                    type: 'snapshot',
                    cursor: -1,
                    hasMore: false,
                    records: [],
                    projections: { values: {} },
                  },
                }),
              );
            } else if (msg.endpoint === 'echo/stream') {
              ws.send(JSON.stringify({ type: 'item', streamId: msg.streamId, value: { hello: 'world' } }));
              ws.send(JSON.stringify({ type: 'end', streamId: msg.streamId }));
            }
          } catch {
            // ignore
          }
        });
      });
      return;
    }
    socket.destroy();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const findClient = (key) => {
    for (const client of muxClients.values()) {
      if (client[key]) return client;
    }
    return undefined;
  };

  return {
    baseUrl,
    rpcCalls,
    hasEventsStream() {
      return Boolean(findClient('eventsStreamId'));
    },
    hasControlStream() {
      return Boolean(findClient('controlStreamId'));
    },
    emitEvent(eventName, args) {
      const client = findClient('eventsStreamId');
      if (!client) throw new Error('mock DSH host has no open $events stream');
      client.ws.send(
        JSON.stringify({
          type: 'item',
          streamId: client.eventsStreamId,
          value: { type: 'emit', event: eventName, args },
        }),
      );
    },
    sendProjection(sessionId, changes) {
      const client = findClient('controlStreamId');
      if (!client) throw new Error('mock DSH host has no open session/control stream');
      client.ws.send(
        JSON.stringify({
          type: 'item',
          streamId: client.controlStreamId,
          value: { type: 'projection', sessionId, changes },
        }),
      );
    },
    async close() {
      for (const ws of muxSockets) ws.terminate();
      wss.close();
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}

test('DshRpcClient and DshMuxClient communicate cleanly with mock DSH host', async () => {
  const mock = await startMockDshHost();
  try {
    const rpc = new DshRpcClient({ baseUrl: mock.baseUrl, cookie: 'dsh-auth-mock=mock_cookie_42' });
    const cat = await rpc.call('models/catalog', {});
    assert.equal(cat.ok, true);
    assert.equal(cat.value.models.length, 2);

    const mux = new DshMuxClient({ baseUrl: mock.baseUrl, cookie: 'dsh-auth-mock=mock_cookie_42' });
    await mux.start();
    assert.equal(mux.isOpen(), true);

    const items = [];
    await new Promise((resolve, reject) => {
      mux.openStream('echo/stream', {}, {
        onItem: (v) => items.push(v),
        onEnd: () => resolve(),
        onError: (e) => reject(new Error(e.message)),
      });
    });
    assert.deepEqual(items, [{ hello: 'world' }]);
    mux.close();
  } finally {
    await mock.close();
  }
});

test('Full BFF stack pairs with mock DSH host via launch URL and proxies providers/settings/presets', async () => {
  const mock = await startMockDshHost();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-e2e-test-'));
  const webDistDir = path.join(tmpDir, 'web-dist');
  fs.mkdirSync(webDistDir, { recursive: true });
  fs.writeFileSync(
    path.join(webDistDir, 'index.html'),
    '<!DOCTYPE html><html><body>ENDLINK</body></html>',
  );
  fs.writeFileSync(path.join(webDistDir, 'sw.js'), "self.addEventListener('install', () => {});\n");
  fs.writeFileSync(path.join(webDistDir, 'manifest.webmanifest'), JSON.stringify({ name: 'ENDLINK' }));

  const memePackDir = path.join(tmpDir, '.dsh', 'meme-packs', 'demo');
  fs.mkdirSync(path.join(memePackDir, 'memes', 'happy'), { recursive: true });
  fs.writeFileSync(
    path.join(memePackDir, 'manifest.json'),
    JSON.stringify({ id: 'demo', name: 'Demo Pack', description: 'E2E meme pack' }),
  );
  fs.writeFileSync(
    path.join(memePackDir, 'memes', 'happy', 'smile.png'),
    Buffer.from([0x89, 0x50, 0x4e, 0x47]),
  );

  const store = new MobileStore(tmpDir);
  const executor = new HostExecutor();
  const gateway = new DshGatewayManager(store, executor);
  const sessionSync = new DshSessionSync(store, gateway);
  const inspector = new DshHostInspector(gateway);
  const gitInspector = new GitInspector(executor);
  const mediaProxy = new MediaProxy(executor, { homeDir: tmpDir });
  const pushService = new PushService(store);
  const terminalManager = new TerminalManager(executor, { dshGateway: gateway });
  const subagentInspector = new SubagentInspector(gateway);
  const scheduleBridge = new DshScheduleBridge(store, gateway);
  const artifactWatcher = new DshArtifactWatcher(gateway);

  const bff = new MobileHttpServer(
    store,
    executor,
    gateway,
    sessionSync,
    inspector,
    gitInspector,
    mediaProxy,
    pushService,
    {
      host: '127.0.0.1',
      port: 0,
      webDistDir,
      homeDir: tmpDir,
      terminalManager,
      subagentInspector,
      scheduleBridge,
      artifactWatcher,
    },
  );

  const port = await bff.start();
  const base = `http://127.0.0.1:${port}`;
  const token = store.getToken();
  const authHeaders = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };

  try {
    // 1. Pair mock DSH host using launch URL
    const pairRes = await fetch(`${base}/api/hosts/pair`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        input: `${mock.baseUrl}/?token=valid-launch-token`,
        name: 'Mock DSH Mac',
        hostId: 'mock-mac',
      }),
    });
    assert.equal(pairRes.status, 200);
    const pairData = await pairRes.json();
    assert.equal(pairData.ok, true);
    assert.equal(pairData.host.id, 'mock-mac');

    // 2. Query DSH host providers & settings namespaces through BFF
    const provRes = await fetch(`${base}/api/providers?hostId=mock-mac`, { headers: authHeaders });
    assert.equal(provRes.status, 200);
    const provData = await provRes.json();
    assert.ok(Array.isArray(provData.providers));

    const nsRes = await fetch(`${base}/api/hosts/mock-mac/settings`, { headers: authHeaders });
    assert.equal(nsRes.status, 200);
    const nsData = await nsRes.json();
    assert.ok(Array.isArray(nsData.namespaces));

    // 3. Query DSH presets through BFF
    const presetRes = await fetch(`${base}/api/agent-presets?hostId=mock-mac`, { headers: authHeaders });
    assert.equal(presetRes.status, 200);
    const presetData = await presetRes.json();
    assert.ok(Array.isArray(presetData.presets));

    // 4. Verify exchanged dsh-auth cookie was attached to RPC calls
    assert.ok(
      mock.rpcCalls.some((c) => c.cookie.includes('dsh-auth-mock=mock_cookie_42')),
      'Expected BFF to attach exchanged dsh-auth cookie to RPC calls',
    );

    // 4b. Wait for the control stream, then exercise session/prompt, model select, status events,
    // projections (subagents / inbox queue), and fork wire shapes.
    await waitUntil(() => mock.hasEventsStream(), 3000, 'mock $events stream open');
    await waitUntil(() => mock.hasControlStream(), 3000, 'mock session/control stream open');
    const rawSid = 'sess-mock-1';
    const sid = `dsh:mock-mac:${rawSid}`;
    const encSid = encodeURIComponent(sid);

    const promptRes = await fetch(`${base}/api/sessions/${encSid}/prompt`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ text: 'Hello from e2e' }),
    });
    assert.equal(promptRes.status, 200);
    const promptData = await promptRes.json();
    assert.equal(promptData.ok, true);
    const promptCall = mock.rpcCalls.find((c) => c.endpoint === 'session/prompt');
    assert.ok(promptCall, 'Expected BFF to call session/prompt');
    const promptReq = requestOf(promptCall);
    assert.match(
      promptReq.requestId,
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      'Expected session/prompt to carry a UUID requestId',
    );
    assert.equal(promptReq.sessionId, rawSid);
    assert.equal(promptReq.mode, 'queue');
    assert.equal('delivery' in promptReq, false);
    assert.deepEqual(promptReq.content, [{ type: 'text', text: 'Hello from e2e' }]);

    // api-session/status positional [sessionId, running] boolean updates the running state.
    assert.equal(gateway.getSession(sid)?.status, 'running');
    mock.emitEvent('api-session/status', [rawSid, false]);
    await waitUntil(
      () => gateway.getSession(sid)?.status === 'idle',
      3000,
      'session to become idle after api-session/status false',
    );
    mock.emitEvent('api-session/status', [rawSid, true]);
    await waitUntil(
      () => gateway.getSession(sid)?.status === 'running',
      3000,
      'session to become running after api-session/status true',
    );

    // session/selectModel sends a flat request object.
    const patchRes = await fetch(`${base}/api/sessions/${encSid}`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ model: 'deepseek/deepseek-reasoner', thoughtLevel: 'high' }),
    });
    assert.equal(patchRes.status, 200);
    const selectCall = mock.rpcCalls.find((c) => c.endpoint === 'session/selectModel');
    assert.ok(selectCall, 'Expected BFF to call session/selectModel');
    assert.deepEqual(requestOf(selectCall), {
      sessionId: rawSid,
      provider: 'deepseek',
      model: 'deepseek-reasoner',
      reasoningEffort: 'high',
    });

    // session/fork sends atSeq and allowMigration: false.
    const forkRes = await fetch(`${base}/api/sessions/${encSid}/fork`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ throughSeq: 3 }),
    });
    assert.equal(forkRes.status, 200);
    const forkData = await forkRes.json();
    assert.equal(forkData.session.id, 'dsh:mock-mac:sess-fork-1');
    const forkCall = mock.rpcCalls.find((c) => c.endpoint === 'session/fork');
    assert.ok(forkCall, 'Expected BFF to call session/fork');
    assert.deepEqual(requestOf(forkCall), {
      sessionId: rawSid,
      atSeq: 3,
      allowMigration: false,
    });

    // subagentCatalog array projection populates the subagent tree.
    mock.sendProjection(rawSid, [
      {
        key: 'subagentCatalog',
        val: [
          {
            id: 'sub-sess-1',
            label: 'Researcher',
            mode: 'continuable',
            createdAt: Date.UTC(2026, 11, 16, 12, 0, 0),
            model: 'deepseek-reasoner',
            provider: 'deepseek',
          },
        ],
      },
    ]);
    await waitUntil(
      () => (gateway.getSessionSubagents(sid)?.nodes.length ?? 0) === 1,
      3000,
      'subagentCatalog projection to populate the subagent tree',
    );
    const tree = gateway.getSessionSubagents(sid);
    assert.equal(tree.active, true);
    assert.equal(tree.nodes[0].id, 'sub-sess-1');
    assert.equal(tree.nodes[0].name, 'Researcher');
    assert.equal(tree.nodes[0].mode, 'continuable');
    assert.equal(tree.nodes[0].parentSessionId, rawSid);
    const subagentsRes = await fetch(`${base}/api/sessions/${encSid}/subagents`, {
      headers: authHeaders,
    });
    assert.equal(subagentsRes.status, 200);
    const subagentsData = await subagentsRes.json();
    assert.equal(subagentsData.subagents.nodes.length, 1);
    assert.equal(subagentsData.subagents.nodes[0].id, 'sub-sess-1');

    // inbox projection populates the session queue.
    mock.sendProjection(rawSid, [
      {
        key: 'inbox',
        val: {
          'next-turn': [
            {
              id: 'inbox-q1',
              source: { kind: 'user' },
              content: [{ type: 'text', text: 'Queued follow-up' }],
            },
          ],
          'next-step': [
            {
              id: 'inbox-q2',
              source: { kind: 'user' },
              content: [{ type: 'text', text: 'Steer now' }],
            },
          ],
        },
      },
    ]);
    await waitUntil(
      () => gateway.getSessionQueue(sid).length === 2,
      3000,
      'inbox projection to populate the queue',
    );
    const queue = gateway.getSessionQueue(sid);
    assert.equal(queue[0].id, 'inbox-q1');
    assert.equal(queue[0].text, 'Queued follow-up');
    assert.equal(queue[0].status, 'queued');
    assert.equal(queue[1].id, 'inbox-q2');
    assert.equal(queue[1].text, 'Steer now');
    assert.equal(queue[1].status, 'sending');
    const queueRes = await fetch(`${base}/api/sessions/${encSid}/queue`, {
      headers: authHeaders,
    });
    assert.equal(queueRes.status, 200);
    const queueData = await queueRes.json();
    assert.equal(queueData.queuedMessages.length, 2);

    // Literal plugin routes must not be swallowed by /api/plugins/:name.
    const marketRes = await fetch(`${base}/api/plugins/marketplace?hostId=mock-mac`, {
      headers: authHeaders,
    });
    assert.equal(marketRes.status, 200);
    const marketData = await marketRes.json();
    assert.equal(marketData.entries.length, 1);
    assert.equal(marketData.entries[0].name, 'demo-plugin');
    assert.equal(marketData.entries[0].displayName, 'Demo Plugin');
    assert.equal(marketData.entries[0].version, '1.0.0');
    assert.equal(marketData.linkedMarketplaces.length, 1);

    const accountsRes = await fetch(`${base}/api/plugins/accounts?hostId=mock-mac`, {
      headers: authHeaders,
    });
    assert.equal(accountsRes.status, 200);
    const accountsData = await accountsRes.json();
    assert.equal(accountsData.providers.length, 1);
    assert.equal(accountsData.providers[0].providerId, 'deepseek');
    assert.equal(accountsData.providers[0].accounts[0].identity, 'main');

    // Static shell: service worker & manifest are revalidated, missing assets never become HTML.
    const swRes = await fetch(`${base}/sw.js`);
    assert.equal(swRes.status, 200);
    assert.match(swRes.headers.get('cache-control') || '', /no-cache/);
    assert.match(await swRes.text(), /addEventListener/);

    const manifestRes = await fetch(`${base}/manifest.webmanifest`);
    assert.equal(manifestRes.status, 200);
    assert.match(manifestRes.headers.get('cache-control') || '', /no-cache/);
    assert.match(manifestRes.headers.get('content-type') || '', /manifest\+json/);

    const missingAssetRes = await fetch(`${base}/assets/nope.js`);
    assert.equal(missingAssetRes.status, 404);
    const missingAssetBody = await missingAssetRes.text();
    assert.equal(missingAssetBody.toLowerCase().includes('<html'), false);
    assert.equal(missingAssetBody.includes('<!DOCTYPE'), false);

    // Meme catalog JSON route.
    const memesRes = await fetch(`${base}/dsh-memes-api`);
    assert.equal(memesRes.status, 200);
    const memesData = await memesRes.json();
    assert.equal(memesData.ok, true);
    assert.equal(memesData.total, 1);
    assert.equal(memesData.packs[0].id, 'demo');
    assert.equal(memesData.packs[0].name, 'Demo Pack');
    assert.equal(memesData.memes[0].packId, 'demo');
    assert.equal(memesData.memes[0].file_name, 'smile.png');
    assert.ok(memesData.memes[0].url.includes('/dsh-memes/demo/'));

    // 5. Verify /api/auth/tailscale & /api/auth/pair-peer enforce Tailscale header gate
    const tsNoHeader = await fetch(`${base}/api/auth/tailscale`, { method: 'POST', body: '{}' });
    assert.equal(tsNoHeader.status, 403);

    const pairNoAuth = await fetch(`${base}/api/auth/pair-peer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: `dsh-peer://pair?id=peer-58942&label=Mac+Peer&url=${encodeURIComponent(mock.baseUrl)}&code=CODE-58942` }),
    });
    assert.equal(pairNoAuth.status, 401);

    // 6. One-step dsh-peer://pair redemption over Tailscale Serve returns token and attaches Bearer + X-DSH-Gateway-Scope
    const pairPeerRes = await fetch(`${base}/api/auth/pair-peer`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Tailscale-User-Login': 'raphael@example.com',
      },
      body: JSON.stringify({
        input: `dsh-peer://pair?id=peer-58942&label=Mac+Peer&url=${encodeURIComponent(mock.baseUrl)}&code=CODE-58942`,
      }),
    });
    assert.equal(pairPeerRes.status, 200);
    const pairPeerData = await pairPeerRes.json();
    assert.equal(pairPeerData.ok, true);
    assert.equal(pairPeerData.token, token);
    assert.equal(pairPeerData.host.id, 'peer-58942');
    assert.ok(
      mock.rpcCalls.some(
        (c) => c.authorization === 'Bearer gw_secret_token_9876543210' && c.gatewayScope === 'local',
      ),
      'Expected gateway peer calls to send Bearer secret and X-DSH-Gateway-Scope: local',
    );
  } finally {
    gateway.shutdownAll();
    terminalManager.shutdownAll();
    await bff.close();
    await mock.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
