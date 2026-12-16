import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  loadA2uiHostHtml,
  MediaProxy,
  parseHttpRangeHeader,
  validateMediaPath,
} from '../dist/server/src/media-proxy.js';
import { HostExecutor } from '../dist/server/src/ssh-exec.js';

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
    assert.ok(fallback.html.includes('data-dsh-mobile-bridge="1"') || fallback.html.includes('data-agy-mobile-bridge="1"'));

    assert.equal(loadA2uiHostHtml('../secret.html', tmpHome), null);
    assert.equal(loadA2uiHostHtml('evil.js', tmpHome), null);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
