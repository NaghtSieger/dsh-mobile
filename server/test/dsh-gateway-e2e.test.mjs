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
import { DshMuxClient, REMOTE_STREAM_MUX_PATH } from '../dist/server/src/dsh-mux-client.js';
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

/**
 * Stand up an in-process mock DSH Host server implementing:
 * - GET /?token=<launchToken> -> 302 + Set-Cookie: dsh-auth-mock=...
 * - POST /api/<endpoint> -> DSH server-response envelope
 * - WS /api/remote.mux -> multiplexed logical streams
 */
async function startMockDshHost() {
  const rpcCalls = [];
  const muxSockets = new Set();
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
        ws.on('close', () => muxSockets.delete(ws));
        ws.on('message', (buf) => {
          try {
            const msg = JSON.parse(buf.toString('utf8'));
            if (msg.type === 'open' && msg.endpoint === 'echo/stream') {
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

  return {
    baseUrl,
    rpcCalls,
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

  const store = new MobileStore(tmpDir);
  const executor = new HostExecutor();
  const gateway = new DshGatewayManager(store, executor);
  const sessionSync = new DshSessionSync(store, gateway);
  const inspector = new DshHostInspector(gateway);
  const gitInspector = new GitInspector(executor);
  const mediaProxy = new MediaProxy(executor);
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
      webDistDir: path.join(tmpDir, 'no-web-dist'),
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
