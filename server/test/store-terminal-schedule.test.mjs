import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { DshGatewayManager } from '../dist/server/src/dsh-gateway.js';
import { DshScheduleBridge } from '../dist/server/src/schedule-bridge.js';
import { HostExecutor } from '../dist/server/src/ssh-exec.js';
import { MobileStore } from '../dist/server/src/store.js';
import { TerminalManager } from '../dist/server/src/terminal-manager.js';

test('MobileStore persists hosts, groups, projects, settings, triggers, and token rotation cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-store-test-'));
  try {
    const store1 = new MobileStore(tmpDir);
    const t1 = store1.getToken();
    assert.ok(t1.length >= 24);

    store1.upsertHost({
      id: 'linux-dsh',
      name: 'Workstation Linux',
      kind: 'dsh-direct',
      platform: 'linux',
      dshUrl: 'http://127.0.0.1:4920',
      authMode: 'direct',
      defaultWorkspaces: ['/home/raphael/Projects'],
    });
    store1.addSessionGroup('Core');
    store1.upsertProject({ id: 'proj-1', hostId: 'linux-dsh', name: 'DSH', folders: ['/home/raphael/Projects'] });
    store1.updateSettings({ theme: 'dsh-dark', compactList: true });
    store1.upsertTrigger({
      id: 'trig-1',
      hostId: 'local',
      workspace: tmpDir,
      name: 'Nightly',
      prompt: 'Check status',
      schedule: '0 2 * * *',
      enabled: true,
      createdAt: new Date().toISOString(),
    });

    const store2 = new MobileStore(tmpDir);
    assert.equal(store2.getToken(), t1);
    assert.equal(store2.getHost('linux-dsh')?.dshUrl, 'http://127.0.0.1:4920');
    assert.ok(store2.getSessionGroups().includes('Core'));
    assert.equal(store2.getProjects().length, 1);
    assert.equal(store2.getSettings().theme, 'dsh-dark');
    assert.equal(store2.getTriggers().length, 1);

    const rotated = store2.rotateToken();
    assert.notEqual(rotated, t1);
    assert.equal(store2.getToken(), rotated);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('TerminalManager creates local tab, executes command, and cleans up cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-term-test-'));
  const executor = new HostExecutor();
  const term = new TerminalManager(executor);
  const localHost = {
    id: 'local',
    name: 'Local',
    kind: 'local',
    platform: process.platform === 'darwin' ? 'darwin' : 'linux',
    defaultWorkspaces: [tmpDir],
  };

  try {
    const tab = term.createTab(localHost, tmpDir, 'Test Shell');
    assert.ok(tab.id);
    const out = await term.execInTab(tab.id, 'echo DSH_TERM_OK');
    assert.equal(out.exitCode, 0);
    assert.ok(out.stdout.includes('DSH_TERM_OK'));
    assert.equal(term.closeTab(tab.id), true);
  } finally {
    term.shutdownAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('DshScheduleBridge returns empty list cleanly without throwing when DSH host is offline', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-sched-test-'));
  try {
    const store = new MobileStore(tmpDir);
    const executor = new HostExecutor();
    const gateway = new DshGatewayManager(store, executor);
    const bridge = new DshScheduleBridge(store, gateway);

    const listed = await bridge.listTriggers('local');
    assert.deepEqual(listed, []);
    gateway.shutdownAll();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
