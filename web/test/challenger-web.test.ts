import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DshApiClient } from '../src/api.ts';
import {
  formatBurnForecast,
  formatQuotaCountdown,
  formatShellArgs,
  parseShellArgs,
} from '../src/components/PluginsScreen.tsx';
import {
  normalizeCortexStepKind,
  parseDiffForView,
} from '../src/parityHelpers.ts';
import { bucketOfficialSessions, SAFE_MARKDOWN_URI_REGEXP } from '../src/utils.ts';
import { MobileStore } from '../../server/src/store.ts';
import { HostExecutor } from '../../server/src/ssh-exec.ts';
import { DshGatewayManager } from '../../server/src/dsh-gateway.ts';
import { DshSessionSync } from '../../server/src/dsh-session-sync.ts';
import { DshHostInspector } from '../../server/src/dsh-inspector.ts';
import { DshArtifactWatcher } from '../../server/src/dsh-artifact-watcher.ts';
import { DshScheduleBridge } from '../../server/src/schedule-bridge.ts';
import { SubagentInspector } from '../../server/src/subagent-inspector.ts';
import { TerminalManager } from '../../server/src/terminal-manager.ts';
import { GitInspector } from '../../server/src/git-inspector.ts';
import { MediaProxy } from '../../server/src/media-proxy.ts';
import { PushService } from '../../server/src/push.ts';
import { MobileHttpServer } from '../../server/src/http-ws.ts';

function ensureWindowShim(serverUrl: string) {
  const g = globalThis as Record<string, unknown>;
  if (!g.window) {
    g.window = {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      location: { origin: serverUrl, href: serverUrl },
    };
  }
}

test('normalizeCortexStepKind does not misclassify tool names containing "ls" substring as listDirectory and matches bare "find"/"read"', () => {
  // Tools whose names happen to contain "ls" (tools, details, symbols, emails) must NOT become listDirectory
  assert.equal(normalizeCortexStepKind(undefined, 'mcp_list_tools', 'mcp'), 'mcpTool');
  assert.equal(normalizeCortexStepKind(undefined, 'get_details', ''), 'generic');
  assert.equal(normalizeCortexStepKind(undefined, 'search_symbols', ''), 'generic');
  assert.equal(normalizeCortexStepKind(undefined, 'read_emails', ''), 'generic');

  // Bare toolName without stepKind/rawKind must match 'find' and 'read'
  assert.equal(normalizeCortexStepKind(undefined, 'find', ''), 'find');
  assert.equal(normalizeCortexStepKind(undefined, 'read', ''), 'viewFile');
});

test('parseDiffForView ignores "\\ No newline at end of file" and treats deleted "--- " code lines inside hunks as del', () => {
  const diff = [
    'diff --git a/query.sql b/query.sql',
    '--- a/query.sql',
    '+++ b/query.sql',
    '@@ -1,3 +1,3 @@',
    ' SELECT 1;',
    '--- old sql comment',
    '+-- new sql comment',
    '\\ No newline at end of file',
    ' SELECT 2;',
  ].join('\n');

  const parsed = parseDiffForView(diff);
  const delLine = parsed.unified.find((l) => l.text === '--- old sql comment');
  assert.equal(delLine?.type, 'del');
  assert.equal(delLine?.oldLine, 2);

  const select2 = parsed.unified.find((l) => l.text === ' SELECT 2;');
  assert.equal(select2?.type, 'context');
  assert.equal(select2?.oldLine, 3);
  assert.equal(select2?.newLine, 3);
});

test('bucketOfficialSessions matches session tags in search query consistently with HomeScreen filter', () => {
  const sessions = [
    {
      id: 's1',
      hostId: 'h1',
      title: 'Session One',
      workspace: '/proj/app',
      tags: ['urgent-ios', 'bugfix'],
      updatedAt: '2026-12-05T10:00:00Z',
    },
  ];
  const res = bucketOfficialSessions(sessions, { filter: 'all', hostId: 'all', query: 'urgent-ios' });
  assert.equal(res.idle.length, 1);
  assert.equal(res.idle[0].id, 's1');
});

test('DshApiClient saveSkill and deleteSkill round-trip non-empty updated list against MobileHttpServer', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-challenger-cust-'));
  const dataDir = path.join(tmpHome, '.dsh-mobile');
  const wsDir = path.join(tmpHome, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });

  const store = new MobileStore(dataDir);
  store.upsertHost({
    id: 'mac-local',
    name: 'Local',
    kind: 'local',
    platform: 'darwin',
    defaultWorkspaces: [wsDir],
  });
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
  const srv = new MobileHttpServer(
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
      homeDir: tmpHome,
      webDistDir: path.join(tmpHome, 'no-web-dist'),
      terminalManager,
      subagentInspector,
      scheduleBridge,
      artifactWatcher,
    },
  );

  const port = await srv.start();
  const baseUrl = `http://127.0.0.1:${port}`;
  ensureWindowShim(baseUrl);
  const client = new DshApiClient();
  client.configure({ serverUrl: baseUrl, token: store.getToken() });

  try {
    const afterSave = await client.saveSkill({
      name: 'challenger-skill',
      content: '# Challenger Skill\nHello',
      hostId: 'mac-local',
      scope: 'global',
    });
    assert.ok(
      afterSave.some((s) => s.name === 'challenger-skill'),
      `Expected saveSkill() to return list containing saved skill, got ${JSON.stringify(afterSave)}`,
    );

    const savedItem = afterSave.find((s) => s.name === 'challenger-skill')!;
    const afterDelete = await client.deleteSkill({
      path: savedItem.path,
      hostId: 'mac-local',
    });
    assert.equal(
      afterDelete.some((s) => s.name === 'challenger-skill'),
      false,
      'Expected deleteSkill() to remove challenger-skill cleanly',
    );
  } finally {
    await srv.close();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('parseShellArgs and formatShellArgs preserve quoted paths with spaces and escaped quotes (ECO-MCP-01)', () => {
  const parsed = parseShellArgs(`-y @modelcontextprotocol/server-filesystem "/Users/raphael/Projects/dsh-mobile" '--flag=a b' path\\ with\\ space`);
  assert.deepEqual(parsed, [
    '-y',
    '@modelcontextprotocol/server-filesystem',
    '/Users/raphael/Projects/dsh-mobile',
    '--flag=a b',
    'path with space',
  ]);

  const formatted = formatShellArgs(parsed);
  assert.deepEqual(parseShellArgs(formatted), parsed);
});

test('formatQuotaCountdown and formatBurnForecast render Xd Xh Xm countdowns and depletion pace (ECO-ACCT-01)', () => {
  const now = Date.parse('2026-12-07T10:00:00Z');
  const future = '2026-12-09T13:25:00Z'; // 2d 3h 25m later
  const info = formatQuotaCountdown(future, now);
  assert.ok(info, 'Expected non-null countdown info');
  assert.equal(info.countdown, 'in 2d 3h 25m');

  const pastInfo = formatQuotaCountdown('2026-12-07T09:59:00Z', now);
  assert.equal(pastInfo?.countdown, '即将重置');

  const depleteSoon = formatBurnForecast(
    {
      group: 'Claude / Gemini',
      window: '5h',
      remainingPercent: 30,
      resetAt: '2026-12-07T15:00:00Z',
      burnRatePerHour: 15,
    },
    now,
  );
  assert.ok(depleteSoon?.includes('15.0%/h') && depleteSoon?.includes('2.0h'), `Unexpected forecast: ${depleteSoon}`);

  const ample = formatBurnForecast(
    {
      group: 'Weekly',
      window: '7d',
      remainingPercent: 90,
      resetAt: '2026-12-08T10:00:00Z',
      estimatedDepletionAt: '2026-12-12T10:00:00Z',
    },
    now,
  );
  assert.equal(ample, '预计重置前充足');
});

test('SAFE_MARKDOWN_URI_REGEXP permits dshmobile:// deep links alongside legacy agymobile:// and blocks javascript:', () => {
  assert.equal(
    SAFE_MARKDOWN_URI_REGEXP.test('dshmobile://session/conv-1?approval=approval-1&question=question-1'),
    true,
  );
  assert.equal(SAFE_MARKDOWN_URI_REGEXP.test('dshmobile://pair?url=https%3A%2F%2Fsrv.example&token=tok'), true);
  assert.equal(SAFE_MARKDOWN_URI_REGEXP.test('agymobile://session/conv-legacy'), true);
  assert.equal(SAFE_MARKDOWN_URI_REGEXP.test('javascript:alert(1)'), false);
});

test('Track 5 ENDLINK PWA Service Worker, Manifest, Viewport, iOS adaptive shell, and Ecosystem UI contracts hold', () => {
  const repoRoot = path.resolve(import.meta.dirname, '..', '..');

  const swJs = fs.readFileSync(path.join(repoRoot, 'web/public/sw.js'), 'utf8');
  assert.ok(swJs.includes("const CACHE_NAME = 'endlink-shell-v6'"), 'sw.js must use the ENDLINK v6 shell cache');
  assert.ok(swJs.includes('ENDLINK'), 'sw.js must use ENDLINK branding');
  assert.ok(swJs.includes('./icons/icon-192.png'), 'sw.js must precache icon-192.png');
  assert.ok(swJs.includes('approvalId: payload.approvalId'), 'sw.js must preserve approvalId in notification data');
  assert.ok(swJs.includes('questionId: payload.questionId'), 'sw.js must preserve questionId in notification data');
  assert.ok(swJs.includes("action: 'approve'") && swJs.includes("action: 'deny'"), 'sw.js must expose approve/deny actions');

  const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'web/public/manifest.webmanifest'), 'utf8')) as {
    name?: string;
    short_name?: string;
    orientation?: string;
  };
  assert.equal(manifest.name, 'ENDLINK', 'manifest.webmanifest must use ENDLINK name');
  assert.equal(manifest.short_name, 'ENDLINK', 'manifest.webmanifest must use ENDLINK short_name');
  assert.equal(manifest.orientation, 'any', 'manifest.webmanifest must unlock orientation: any');

  const indexHtml = fs.readFileSync(path.join(repoRoot, 'web/index.html'), 'utf8');
  assert.ok(indexHtml.includes('<title>ENDLINK'), 'web/index.html must use ENDLINK title');
  assert.ok(
    indexHtml.includes('name="apple-mobile-web-app-title" content="ENDLINK"'),
    'web/index.html must use ENDLINK apple-mobile-web-app-title',
  );
  assert.ok(indexHtml.includes('./manifest.webmanifest?v=4'), 'web/index.html must link the v4 ENDLINK manifest');
  assert.ok(indexHtml.includes('maximum-scale=1.0'), 'web/index.html must prevent iOS input focus auto-zoom');
  assert.ok(!indexHtml.includes('user-scalable=no'), 'web/index.html must not block pinch-zoom');

  const indexCss = fs.readFileSync(path.join(repoRoot, 'web/src/index.css'), 'utf8');
  assert.ok(indexCss.includes('katex/dist/katex.min.css'), 'index.css must import KaTeX CSS');
  assert.ok(indexCss.includes('@xterm/xterm/css/xterm.css'), 'index.css must import xterm CSS');
  assert.ok(indexCss.includes('.t-dsh-dark') && indexCss.includes('.t-dsh-light'), 'index.css must define official DSH themes');

  const appTsx = fs.readFileSync(path.join(repoRoot, 'web/src/App.tsx'), 'utf8');
  assert.ok(appTsx.includes('SwarmSheet') && appTsx.includes('OverviewSheet'), 'App.tsx must mount SwarmSheet and OverviewSheet');
  assert.ok(appTsx.includes('global-offline-strip'), 'App.tsx must render global offline/reconnecting strip');
  for (const scheme of ['file:\\/\\/', 'conversation:\\/\\/', 'customization:\\/\\/']) {
    assert.ok(appTsx.includes(scheme), `App.tsx must intercept ${scheme} deep-links`);
  }

  const pluginsTsx = fs.readFileSync(path.join(repoRoot, 'web/src/components/PluginsScreen.tsx'), 'utf8');
  assert.ok(pluginsTsx.includes('<McpAppFrame'), 'PluginsScreen must render real <McpAppFrame>');
  assert.ok(!pluginsTsx.includes('mcpAppHtml'), 'PluginsScreen must not use fake mcpAppHtml stub');
  assert.ok(pluginsTsx.includes('data-testid="mcp-app-slot"'), 'PluginsScreen must preserve mcp-app-slot testid');

  const paletteTsx = fs.readFileSync(path.join(repoRoot, 'web/src/components/CommandPalette.tsx'), 'utf8');
  assert.ok(
    paletteTsx.includes('listWorkspaceFiles(hostId, ws, query.trim())'),
    'CommandPalette must live-query workspace files with search query',
  );
  assert.ok(
    paletteTsx.includes("openAuxPane('files', f)"),
    'CommandPalette must open selected file directly in AuxPane',
  );

  const entitlements = fs.readFileSync(path.join(repoRoot, 'ios/App/App/App.entitlements'), 'utf8');
  assert.ok(entitlements.includes('aps-environment'), 'App.entitlements must declare aps-environment');

  const swiftVc = fs.readFileSync(path.join(repoRoot, 'ios/App/App/AgyViewController.swift'), 'utf8');
  assert.ok(
    swiftVc.includes('final class EndlinkViewController: CAPBridgeViewController'),
    'iOS bridge must define EndlinkViewController',
  );
  assert.ok(
    swiftVc.includes('userInterfaceStyle == .light'),
    'EndlinkViewController must adapt to light/dark userInterfaceStyle',
  );
  assert.ok(
    swiftVc.includes('typealias AgyViewController = EndlinkViewController'),
    'legacy AgyViewController alias must remain for compatibility',
  );

  const sceneDelegate = fs.readFileSync(path.join(repoRoot, 'ios/App/App/SceneDelegate.swift'), 'utf8');
  assert.ok(sceneDelegate.includes('EndlinkViewController()'), 'SceneDelegate must root EndlinkViewController');

  const splashDir = path.join(repoRoot, 'ios/App/App/Assets.xcassets/Splash.imageset');
  const splash = JSON.parse(fs.readFileSync(path.join(splashDir, 'Contents.json'), 'utf8')) as {
    images?: Array<{
      filename?: string;
      scale?: string;
      appearances?: Array<{ appearance?: string; value?: string }>;
    }>;
  };
  const splashImages = splash.images || [];
  const lightEntries = splashImages.filter((img) => !img.appearances || img.appearances.length === 0);
  const darkEntries = splashImages.filter((img) =>
    img.appearances?.some((app) => app.appearance === 'luminosity' && app.value === 'dark'),
  );
  assert.deepEqual(
    lightEntries.map((img) => img.filename).sort(),
    ['splash-light-1x.png', 'splash-light-2x.png', 'splash-light-3x.png'],
    'Splash.imageset must include light splash entries for 1x/2x/3x',
  );
  assert.deepEqual(
    darkEntries.map((img) => img.filename).sort(),
    ['splash-2732x2732-1.png', 'splash-2732x2732-2.png', 'splash-2732x2732.png'],
    'Splash.imageset must include dark luminosity splash entries for 1x/2x/3x',
  );
  for (const img of splashImages) {
    assert.ok(
      img.filename && fs.existsSync(path.join(splashDir, img.filename)),
      `Splash.imageset referenced file ${img.filename} must exist`,
    );
  }
});
