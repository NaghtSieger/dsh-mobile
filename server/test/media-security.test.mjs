import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { DshArtifactWatcher } from '../dist/server/src/dsh-artifact-watcher.js';
import { DshGatewayManager } from '../dist/server/src/dsh-gateway.js';
import { DshHostInspector } from '../dist/server/src/dsh-inspector.js';
import { DshSessionSync } from '../dist/server/src/dsh-session-sync.js';
import { GitInspector } from '../dist/server/src/git-inspector.js';
import { MobileHttpServer } from '../dist/server/src/http-ws.js';
import {
  loadA2uiHostHtml,
  MediaProxy,
  parseHttpRangeHeader,
  validateMediaPath,
} from '../dist/server/src/media-proxy.js';
import { PushService } from '../dist/server/src/push.js';
import { DshScheduleBridge } from '../dist/server/src/schedule-bridge.js';
import { HostExecutor } from '../dist/server/src/ssh-exec.js';
import { MobileStore } from '../dist/server/src/store.js';
import { SubagentInspector } from '../dist/server/src/subagent-inspector.js';
import { TerminalManager } from '../dist/server/src/terminal-manager.js';

const FAKE_HOME = '/Users/alice';
const WORKSPACES = ['/Users/alice/Projects/dsh'];

test('validateMediaPath allows ~/.dsh meme-packs/artifacts and active workspaces while blocking secrets', () => {
  assert.equal(
    validateMediaPath('/Users/alice/.dsh/meme-packs/default/01.png', {
      homeDir: FAKE_HOME,
      allowedWorkspaces: WORKSPACES,
    }).allowed,
    true,
  );

  assert.equal(
    validateMediaPath('/Users/alice/.dsh/artifacts/conv-1/diagram.svg', {
      homeDir: FAKE_HOME,
      allowedWorkspaces: WORKSPACES,
    }).allowed,
    true,
  );

  assert.equal(
    validateMediaPath('/Users/alice/Projects/dsh/screenshots/demo.webp', {
      homeDir: FAKE_HOME,
      allowedWorkspaces: WORKSPACES,
    }).allowed,
    true,
  );

  const blockedPaths = [
    '/Users/alice/.dsh/meme-packs/../../../../.ssh/id_rsa',
    '~/.ssh/id_rsa',
    '/Users/alice/.ssh/id_ed25519',
    '/Users/alice/Projects/dsh/.env',
    '/Users/alice/Projects/dsh/.env.production',
    '/Users/alice/Projects/dsh/server.key',
    '/Users/alice/Projects/dsh/cert.pem',
    '/Users/alice/.dsh-mobile/auth.json',
    '/Users/alice/.dsh-mobile/vapid.json',
    '/etc/passwd',
    '/Users/alice/Documents/private.png',
    'relative/path.png',
    '/Users/alice/Projects/dsh/ok.png\0.jpg',
  ];

  for (const p of blockedPaths) {
    const res = validateMediaPath(p, { homeDir: FAKE_HOME, allowedWorkspaces: WORKSPACES });
    assert.equal(res.allowed, false, `Expected path to be blocked: ${p}`);
  }
});

test('MediaProxy blocks symlink escapes and serves allowed local PNGs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-media-test-'));
  const allowedWs = path.join(tmpDir, 'workspace');
  const outsideDir = path.join(tmpDir, 'secret');
  fs.mkdirSync(allowedWs, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const goodPng = path.join(allowedWs, 'ok.png');
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  fs.writeFileSync(goodPng, pngBytes);

  const secretFile = path.join(outsideDir, 'secret.txt');
  fs.writeFileSync(secretFile, 'top-secret');
  const escapeLink = path.join(allowedWs, 'escape.png');
  fs.symlinkSync(secretFile, escapeLink);

  const proxy = new MediaProxy(new HostExecutor());
  const localHost = {
    id: 'local',
    name: 'Local',
    kind: 'local',
    platform: 'darwin',
    defaultWorkspaces: [allowedWs],
  };

  try {
    const okRes = await proxy.readMedia(localHost, goodPng, []);
    assert.equal(okRes.status, 200);
    assert.equal(okRes.mimeType, 'image/png');
    assert.deepEqual(okRes.buffer, pngBytes);

    const symRes = await proxy.readMedia(localHost, escapeLink, []);
    assert.equal(symRes.status, 403);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('parseHttpRangeHeader handles valid, suffix, and out-of-bounds byte ranges', () => {
  const r1 = parseHttpRangeHeader('bytes=0-99', 1000);
  assert.equal(r1.status, 206);
  assert.equal(r1.start, 0);
  assert.equal(r1.end, 99);

  const r2 = parseHttpRangeHeader('bytes=-50', 1000);
  assert.equal(r2.status, 206);
  assert.equal(r2.start, 950);
  assert.equal(r2.end, 999);

  const r3 = parseHttpRangeHeader('bytes=2000-3000', 1000);
  assert.equal(r3.status, 416);
});

test('loadA2uiHostHtml injects postMessage bridge and rejects invalid file names', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-a2ui-test-'));
  try {
    const fallback = loadA2uiHostHtml('core.html', tmpHome);
    assert.ok(fallback);
    assert.equal(fallback.found, false);
    assert.ok(fallback.html.includes('data-dsh-mobile-bridge="1"'));
    assert.equal(fallback.html.includes('data-agy-mobile-bridge'), false);
    // The fallback ships the real ENDLINK A2UI 1.0 renderer, not the legacy AGY placeholder.
    assert.ok(fallback.html.includes('data-a2ui-renderer="endlink-a2ui-1.0"'));
    assert.ok(fallback.html.includes('ENDLINK A2UI Renderer'));
    assert.equal(fallback.html.includes('AGY A2UI Fallback'), false);
    assert.ok(fallback.html.includes('function renderSurface('));

    assert.equal(loadA2uiHostHtml('../secret.html', tmpHome), null);
    assert.equal(loadA2uiHostHtml('evil.js', tmpHome), null);

    // A real plugin bundle on disk is loaded and gets the strict bridge injected into <head>.
    const pluginDir = path.join(tmpHome, '.dsh', 'plugins', 'dsh-genui-a2ui', 'dist');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(
      path.join(pluginDir, 'core.html'),
      '<html><head><title>Real A2UI</title></head><body><div id="real-a2ui-marker"></div></body></html>',
    );
    const real = loadA2uiHostHtml('core.html', tmpHome);
    assert.ok(real);
    assert.equal(real.found, true);
    assert.ok(real.html.includes('data-dsh-mobile-bridge="1"'));
    assert.equal(real.html.includes('data-agy-mobile-bridge'), false);
    assert.ok(real.html.includes('real-a2ui-marker'));
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('preview proxy accepts dsh_mobile_ticket cookies and strips mobile auth cookies/query tokens upstream', async () => {
  const upstreamHit = { cookie: '', path: '' };
  const upstream = http.createServer((req, res) => {
    upstreamHit.cookie = req.headers.cookie || '';
    upstreamHit.path = req.url || '';
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('upstream-ok');
  });

  let upstreamPort = 0;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    upstreamPort = upstream.address().port;
    if (![22, 3080, 47910, 58942].includes(upstreamPort)) break;
    upstreamPort = 0;
    await new Promise((resolve) => upstream.close(resolve));
  }
  assert.ok(upstreamPort > 0, 'failed to bind a non-protected upstream port');

  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-preview-test-'));
  const store = new MobileStore(tmpData);
  const localHost = store.getLocalHost();
  assert.ok(localHost);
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
  const mountPrefix = `/api/preview-proxy/${encodeURIComponent(localHost.id)}/${upstreamPort}`;
  const minted = store.mintAuthTicket({ scope: 'preview', pathPrefix: mountPrefix, ttlSec: 600 });

  try {
    const res = await fetch(`${base}${mountPrefix}/hello?foo=bar&token=leak`, {
      headers: {
        // Valid ticket is last so it wins if several legacy/mobile tickets are present.
        Cookie: `agy_ticket=legacy_stale; app_session=keep; dsh_mobile_ticket=${encodeURIComponent(minted.ticket)}`,
      },
    });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'upstream-ok');
    assert.equal(upstreamHit.path, '/hello?foo=bar');
    assert.ok(upstreamHit.cookie.includes('app_session=keep'));
    assert.equal(upstreamHit.cookie.includes('dsh_mobile_ticket'), false);
    assert.equal(upstreamHit.cookie.includes('agy_ticket'), false);
  } finally {
    gateway.shutdownAll();
    terminalManager.shutdownAll();
    await server.close();
    await new Promise((resolve) => upstream.close(resolve));
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});
