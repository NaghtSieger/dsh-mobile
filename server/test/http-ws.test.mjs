import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';

import { DshArtifactWatcher } from '../dist/server/src/dsh-artifact-watcher.js';
import { DshGatewayManager } from '../dist/server/src/dsh-gateway.js';
import { DshHostInspector } from '../dist/server/src/dsh-inspector.js';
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

function waitForWsMessage(ws) {
  return new Promise((resolve, reject) => {
    const onMsg = (data) => {
      cleanup();
      resolve(JSON.parse(data.toString('utf8')));
    };
    const onErr = (err) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      ws.off('message', onMsg);
      ws.off('error', onErr);
    };
    ws.on('message', onMsg);
    ws.on('error', onErr);
  });
}

test('MobileHttpServer REST endpoints, auth, tickets, and WS snapshot work end-to-end', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-server-test-'));
  const tmpWs = path.join(tmpData, 'ws');
  fs.mkdirSync(tmpWs, { recursive: true });

  const store = new MobileStore(tmpData);
  const localHost = store.getLocalHost();
  assert.ok(localHost);
  localHost.defaultWorkspaces.push(tmpWs);
  store.upsertHost(localHost);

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

  const server = new MobileHttpServer(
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
      webDistDir: path.join(tmpData, 'no-web-dist'),
      homeDir: tmpData,
      terminalManager,
      subagentInspector,
      scheduleBridge,
      artifactWatcher,
    },
  );

  const port = await server.start();
  const base = `http://127.0.0.1:${port}`;
  const token = store.getToken();

  try {
    // 1. Public health
    const healthRes = await fetch(`${base}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.service, 'dsh-mobile');

    // 2. Auth gate
    const unauth = await fetch(`${base}/api/settings`);
    assert.equal(unauth.status, 401);
    const badAuth = await fetch(`${base}/api/settings`, {
      headers: { Authorization: 'Bearer wrong-token' },
    });
    assert.equal(badAuth.status, 401);

    // 3. Settings GET / PATCH
    const getSettings = await fetch(`${base}/api/settings`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(getSettings.status, 200);

    const patchSettings = await fetch(`${base}/api/settings`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ theme: 'dsh-dark', compactList: true }),
    });
    assert.equal(patchSettings.status, 200);
    const patched = await patchSettings.json();
    assert.equal(patched.settings.theme, 'dsh-dark');
    assert.equal(patched.settings.compactList, true);

    // 4. Pair info & scoped short-lived ticket
    const pairRes = await fetch(`${base}/api/pair/info?token=${encodeURIComponent(token)}`);
    assert.equal(pairRes.status, 200);
    const pairInfo = await pairRes.json();
    assert.equal(pairInfo.token, token);
    assert.equal(pairInfo.port, port);

    const ticketRes = await fetch(`${base}/api/auth/ticket`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'ws' }),
    });
    assert.equal(ticketRes.status, 200);
    const ticketJson = await ticketRes.json();
    assert.ok(typeof ticketJson.ticket === 'string' && ticketJson.ticket.length > 8);

    // 5. WebSocket connection using short-lived ticket receives snapshot
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?ticket=${encodeURIComponent(ticketJson.ticket)}`);
    const firstMsg = await waitForWsMessage(ws);
    assert.equal(firstMsg.type, 'snapshot');
    assert.ok(typeof firstMsg.seq === 'number');
    ws.close();
  } finally {
    gateway.shutdownAll();
    terminalManager.shutdownAll();
    await server.close();
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});
