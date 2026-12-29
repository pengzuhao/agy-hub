import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getIdeWindowsDir,
  getReloadTriggerPath,
  readLiveIdeBridgeWindows,
  triggerIdeWindowsReload,
} from '../src/core/ide-bridge.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-hub-bridge-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('ide-bridge trigger & live window tracking', () => {
  it('filters dead/stale window registrations and writes atomic reload trigger with unique nonce', async () => {
    const home = await makeTempDir();
    const winDir = getIdeWindowsDir(home);
    await fs.mkdir(winDir, { recursive: true });

    // Live registration (current process.pid is alive)
    await fs.writeFile(
      path.join(winDir, 'live.json'),
      JSON.stringify({
        windowId: 'live',
        pid: process.pid,
        dirs: ['/tmp/demo'],
        hasServerUrl: true,
        serverPort: 4400,
        updatedAt: new Date().toISOString(),
      }),
      'utf8'
    );

    // Stale registration (expired timestamp & fake dead pid)
    await fs.writeFile(
      path.join(winDir, 'stale.json'),
      JSON.stringify({
        windowId: 'stale',
        pid: 999999,
        dirs: ['/tmp/old'],
        hasServerUrl: false,
        serverPort: null,
        updatedAt: '2020-01-01T00:00:00.000Z',
      }),
      'utf8'
    );

    const live = await readLiveIdeBridgeWindows(home);
    expect(live).toHaveLength(1);
    expect(live[0].windowId).toBe('live');

    const trig = await triggerIdeWindowsReload({ reason: 'test-reload', homeDir: home });
    expect(trig.connectedWindowCount).toBe(1);
    expect(trig.nonce.length).toBeGreaterThan(10);

    const written = JSON.parse(await fs.readFile(getReloadTriggerPath(home), 'utf8'));
    expect(written.nonce).toBe(trig.nonce);
    expect(written.reason).toBe('test-reload');
  });

  it('does not delete freshly written partial JSON files while pruning old corrupt files', async () => {
    const home = await makeTempDir();
    const winDir = getIdeWindowsDir(home);
    await fs.mkdir(winDir, { recursive: true });

    const freshPartial = path.join(winDir, 'fresh-partial.json');
    const oldCorrupt = path.join(winDir, 'old-corrupt.json');
    const tmpFile = path.join(winDir, 'live.json.tmp.123');
    await fs.writeFile(freshPartial, '{"windowId":', 'utf8');
    await fs.writeFile(oldCorrupt, '{corrupt', 'utf8');
    await fs.writeFile(tmpFile, '{"windowId":"tmp"}', 'utf8');

    const pastDate = new Date(Date.now() - 15_000);
    await fs.utimes(oldCorrupt, pastDate, pastDate);

    const live = await readLiveIdeBridgeWindows(home);
    expect(live).toHaveLength(0);

    // Fresh partial file & .tmp file are preserved; old corrupt file is pruned
    await expect(fs.access(freshPartial)).resolves.toBeUndefined();
    await expect(fs.access(tmpFile)).resolves.toBeUndefined();
    await expect(fs.access(oldCorrupt)).rejects.toThrow();
  });

  it('activates ide-bridge extension.js with nonce dedupe, 60s expiry, targetDirs filter, and cleanup', async () => {
    const home = await makeTempDir();
    const prevHome = process.env.AGY_HUB_HOME;
    process.env.AGY_HUB_HOME = home;

    const require = createRequire(import.meta.url);
    const Module = require('node:module') as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = Module._load;

    const reloadedCalls: string[] = [];
    const workspaceStore = new Map<string, unknown>();
    const disposables: Array<{ dispose: () => void }> = [];
    const mockVscode = {
      workspace: {
        workspaceFolders: [{ uri: { scheme: 'file', fsPath: '/tmp/workspace-a' } }],
        getConfiguration: () => ({
          get: (key: string) => (key === 'serverUrl' ? 'http://127.0.0.1:4400' : undefined),
        }),
        onDidChangeWorkspaceFolders: () => ({ dispose: () => {} }),
        onDidChangeConfiguration: () => ({ dispose: () => {} }),
      },
      commands: {
        registerCommand: () => ({ dispose: () => {} }),
        executeCommand: vi.fn(async (cmd: string) => {
          reloadedCalls.push(cmd);
        }),
      },
    };

    const extPath = path.resolve('ide-bridge/extension.js');
    delete require.cache[extPath];
    Module._load = function (request: string, parent: unknown, isMain: boolean) {
      if (request === 'vscode') return mockVscode;
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const ext = require(extPath) as {
        activate: (ctx: {
          workspaceState: {
            get: (k: string) => unknown;
            update: (k: string, v: unknown) => Promise<void>;
          };
          subscriptions: Array<{ dispose: () => void }>;
        }) => void;
      };

      // Pre-seed a stale (>4s) trigger so activation seeds its nonce instead of reloading
      const stalePreNonce = 'pre-existing-stale-nonce';
      await fs.writeFile(
        path.join(home, 'reload-trigger.json'),
        JSON.stringify({
          nonce: stalePreNonce,
          triggeredAt: new Date(Date.now() - 10_000).toISOString(),
        }),
        'utf8'
      );

      ext.activate({
        workspaceState: {
          get: (k) => workspaceStore.get(k),
          update: async (k, v) => {
            workspaceStore.set(k, v);
          },
        },
        subscriptions: disposables,
      });

      await new Promise((r) => setTimeout(r, 80));

      // 1. Heartbeat registration written cleanly
      const winFiles = await fs.readdir(path.join(home, 'ide-windows'));
      const jsonFiles = winFiles.filter((f) => f.endsWith('.json'));
      expect(jsonFiles).toHaveLength(1);
      const reg = JSON.parse(
        await fs.readFile(path.join(home, 'ide-windows', jsonFiles[0]), 'utf8')
      ) as { dirs: string[]; hasServerUrl: boolean; serverPort: number };
      expect(reg.dirs).toEqual(['/tmp/workspace-a']);
      expect(reg.hasServerUrl).toBe(true);
      expect(reg.serverPort).toBe(4400);

      // 2. Stale pre-existing nonce was seeded and did NOT trigger reload
      expect(workspaceStore.get('agyHubBridge.lastProcessedNonce')).toBe(stalePreNonce);
      expect(reloadedCalls).toHaveLength(0);

      // 3. Expired (>60s) trigger is ignored
      await fs.writeFile(
        path.join(home, 'reload-trigger.json'),
        JSON.stringify({
          nonce: 'expired-nonce-1',
          triggeredAt: new Date(Date.now() - 90_000).toISOString(),
        }),
        'utf8'
      );
      await new Promise((r) => setTimeout(r, 80));
      expect(reloadedCalls).toHaveLength(0);

      // 4. Fresh trigger with non-matching targetDirs is ignored
      await fs.writeFile(
        path.join(home, 'reload-trigger.json'),
        JSON.stringify({
          nonce: 'other-dir-nonce',
          triggeredAt: new Date().toISOString(),
          targetDirs: ['/tmp/workspace-b'],
        }),
        'utf8'
      );
      await new Promise((r) => setTimeout(r, 80));
      expect(reloadedCalls).toHaveLength(0);

      // 5. Fresh matching trigger persists nonce BEFORE reloading and reloads exactly once
      const freshNonce = 'fresh-match-nonce';
      await fs.writeFile(
        path.join(home, 'reload-trigger.json'),
        JSON.stringify({
          nonce: freshNonce,
          triggeredAt: new Date().toISOString(),
          targetDirs: ['/tmp/workspace-a'],
        }),
        'utf8'
      );
      await new Promise((r) => setTimeout(r, 120));
      expect(workspaceStore.get('agyHubBridge.lastProcessedNonce')).toBe(freshNonce);
      expect(reloadedCalls).toEqual(['workbench.action.reloadWindow']);

      // 6. Rewriting same nonce does NOT loop
      await fs.writeFile(
        path.join(home, 'reload-trigger.json'),
        JSON.stringify({
          nonce: freshNonce,
          triggeredAt: new Date().toISOString(),
        }),
        'utf8'
      );
      await new Promise((r) => setTimeout(r, 80));
      expect(reloadedCalls).toHaveLength(1);

      // 7. Dispose removes registration file
      for (const d of disposables) d.dispose();
      const afterDispose = (await fs.readdir(path.join(home, 'ide-windows'))).filter((f) =>
        f.endsWith('.json')
      );
      expect(afterDispose).toHaveLength(0);
    } finally {
      Module._load = origLoad;
      delete require.cache[extPath];
      for (const d of disposables) {
        try {
          d.dispose();
        } catch {
          // ignore
        }
      }
      if (prevHome === undefined) delete process.env.AGY_HUB_HOME;
      else process.env.AGY_HUB_HOME = prevHome;
    }
  });
});
