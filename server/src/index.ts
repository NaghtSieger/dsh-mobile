import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DshArtifactWatcher } from './dsh-artifact-watcher.js';
import { DshGatewayManager } from './dsh-gateway.js';
import { DshHostInspector } from './dsh-inspector.js';
import { DshSessionSync } from './dsh-session-sync.js';
import { GitInspector } from './git-inspector.js';
import { MobileHttpServer } from './http-ws.js';
import { MediaProxy } from './media-proxy.js';
import { PushService } from './push.js';
import { DshScheduleBridge } from './schedule-bridge.js';
import { HostExecutor } from './ssh-exec.js';
import { MobileStore } from './store.js';
import { SubagentInspector } from './subagent-inspector.js';
import { TerminalManager } from './terminal-manager.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function resolveWebDistDir(): string {
  if (process.env.DSH_MOBILE_WEB_DIST) {
    return path.resolve(process.env.DSH_MOBILE_WEB_DIST);
  }
  const candidates = [
    path.resolve(__dirname, '..', '..', 'web', 'dist'),
    path.resolve(__dirname, '..', '..', '..', '..', 'web', 'dist'),
    path.resolve(process.cwd(), 'web', 'dist'),
  ];
  return candidates.find((c) => fs.existsSync(c)) ?? candidates[candidates.length - 1];
}

export async function startServer() {
  const store = new MobileStore();
  const executor = new HostExecutor();
  const gateway = new DshGatewayManager(store, executor);
  const sessionSync = new DshSessionSync(store, gateway);
  const inspector = new DshHostInspector(gateway);
  const subagentInspector = new SubagentInspector(gateway);
  const scheduleBridge = new DshScheduleBridge(store, gateway);
  const artifactWatcher = new DshArtifactWatcher(gateway);
  const gitInspector = new GitInspector(executor);
  const mediaProxy = new MediaProxy(executor);
  const pushService = new PushService(store);
  const terminalManager = new TerminalManager(executor, {
    getShellSetupScript: () => store.getSettings().shellSetupScript || '',
    dshGateway: gateway,
  });

  const webDistDir = resolveWebDistDir();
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
      webDistDir,
      terminalManager,
      subagentInspector,
      scheduleBridge,
      artifactWatcher,
    },
  );

  const port = await server.start();
  const pairInfo = await server.getPairInfo();
  console.log(`[dsh-mobile] listening on ${process.env.DSH_MOBILE_HOST ?? '0.0.0.0'}:${port}`);
  console.log(`[dsh-mobile] local: ${pairInfo.localUrl}`);
  if (pairInfo.tailscaleHttpsUrl) {
    console.log(`[dsh-mobile] tailscale: ${pairInfo.tailscaleHttpsUrl}`);
  }
  console.log(`[dsh-mobile] data dir: ${store.dataDir}`);

  // Background host connection & catalog warm-up without blocking server listen
  void (async () => {
    try {
      await server.refreshAllHosts();
      for (const host of store.getHosts()) {
        if (!gateway.isHostConnected(host.id)) continue;
        await Promise.all([
          inspector.getModels(host).catch(() => undefined),
          inspector.getPlugins(host).catch(() => undefined),
          inspector.getAgentPresets(host).catch(() => undefined),
          inspector.getPermissionPresets(host).catch(() => undefined),
        ]);
      }
    } catch (err) {
      console.error('[dsh-mobile] initial warm-up error:', err);
    }
  })();

  const shutdown = async () => {
    console.log('[dsh-mobile] shutting down...');
    terminalManager.shutdownAll();
    gateway.shutdownAll();
    await server.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());

  return {
    server,
    store,
    gateway,
    sessionSync,
    inspector,
    subagentInspector,
    scheduleBridge,
    terminalManager,
    port,
  };
}

const entryArg = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (
  entryArg === __filename ||
  entryArg.endsWith(`${path.sep}server${path.sep}dist${path.sep}index.js`) ||
  entryArg.endsWith(`${path.sep}server${path.sep}src${path.sep}index.ts`)
) {
  void startServer().catch((err) => {
    console.error('[dsh-mobile] fatal startup error:', err);
    process.exit(1);
  });
}
