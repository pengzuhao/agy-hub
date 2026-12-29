import { spawn, type ChildProcess } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getDefaultConfig, loadConfig, loadRuntimeState, saveConfig } from '../src/core/config.js';
import { allocateFreeLoopbackPort } from '../src/daemon/loopback-proxy.js';

const tempDirs: string[] = [];
const childProcs: ChildProcess[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-hub-autoadopt-'));
  tempDirs.push(dir);
  return dir;
}

async function createMockAgyBinary(dir: string, runningCount: number): Promise<string> {
  const binPath = path.join(dir, 'mock-agy');
  const script = `#!/usr/bin/env node
const http = require('node:http');
const portArg = process.argv.find((a) => a.startsWith('--hub-port='));
const port = portArg ? Number(portArg.split('=')[1]) : 0;
const server = http.createServer((req, res) => {
  if (req.url === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok' }));
    return;
  }
  if (req.url === '/product.v1.ConversationService/ListConversations') {
    const conversations = Array.from({ length: ${runningCount} }, (_, i) => ({
      state: { runState: 'RUN_STATE_RUNNING', id: 'c-' + i },
    }));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ conversations }));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('ok');
});
server.listen(port, '127.0.0.1', () => {
  console.log('Mock agy hub listening at http://127.0.0.1:' + port + '/#t=mock-token');
});
process.on('SIGTERM', () => {
  server.close(() => process.exit(0));
});
`;
  await fs.writeFile(binPath, script, { encoding: 'utf8', mode: 0o755 });
  return binPath;
}

async function spawnSupervisor(home: string, env: NodeJS.ProcessEnv): Promise<{
  proc: ChildProcess;
  getStderr: () => string;
}> {
  const tsxCli = path.resolve('node_modules/tsx/dist/cli.mjs');
  const supervisorPath = path.resolve('src/daemon/supervisor.ts');
  const runnerPath = path.join(home, 'run-supervisor.mts');
  const runnerCode = `import { runSupervisor } from ${JSON.stringify(supervisorPath)};\nawait runSupervisor(process.env.AGY_HUB_HOME);\n`;
  await fs.writeFile(runnerPath, runnerCode, 'utf8');

  let stderr = '';
  const proc = spawn(process.execPath, [tsxCli, runnerPath], {
    cwd: process.cwd(),
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stderr?.setEncoding('utf8');
  proc.stderr?.on('data', (chunk: string) => {
    stderr += chunk;
  });
  childProcs.push(proc);
  return { proc, getStderr: () => stderr };
}

async function setupIsolatedEnv(runningCount: number) {
  const root = await makeTempDir();
  const home = path.join(root, 'hub-home');
  const ideUserDir = path.join(root, 'ide-user');
  const settingsPath = path.join(ideUserDir, 'settings.json');
  const activeWs = path.join(root, 'active-ws');
  const historyWs = path.join(root, 'history-ws');
  const initialWs = path.join(root, 'initial-ws');

  await fs.mkdir(home, { recursive: true });
  await fs.mkdir(path.join(ideUserDir, 'globalStorage'), { recursive: true });
  await fs.mkdir(path.join(ideUserDir, 'workspaceStorage', 'h1'), { recursive: true });
  await fs.mkdir(activeWs, { recursive: true });
  await fs.mkdir(historyWs, { recursive: true });
  await fs.mkdir(initialWs, { recursive: true });

  await fs.writeFile(settingsPath, '{}\n', 'utf8');
  await fs.writeFile(
    path.join(ideUserDir, 'globalStorage', 'storage.json'),
    JSON.stringify({
      windowsState: {
        openedWindows: [{ folder: `file://${activeWs}` }],
      },
    }),
    'utf8'
  );
  await fs.writeFile(
    path.join(ideUserDir, 'workspaceStorage', 'h1', 'workspace.json'),
    JSON.stringify({ folder: `file://${historyWs}` }),
    'utf8'
  );

  const mockBin = await createMockAgyBinary(root, runningCount);
  const port = await allocateFreeLoopbackPort();

  const cfg = getDefaultConfig();
  cfg.port = port;
  cfg.agyBinPath = mockBin;
  cfg.ideSettingsPath = settingsPath;
  cfg.dirs = [initialWs];
  cfg.takeoverIde = false;
  cfg.autoAdoptOnIdle = true;
  cfg.pollIntervalSec = 5;
  await saveConfig(cfg, home);

  return {
    home,
    ideUserDir,
    settingsPath,
    activeWs,
    historyWs,
    initialWs,
    mockBin,
    port,
  };
}

afterEach(async () => {
  while (childProcs.length > 0) {
    const p = childProcs.pop()!;
    if (p.exitCode === null) {
      p.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          try {
            p.kill('SIGKILL');
          } catch {
            // ignore
          }
          resolve();
        }, 2000);
        p.once('exit', () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('supervisor autoAdoptOnIdle behavior', () => {
  it('merges only active workspaces (excludes workspace-storage history) and exits 0 when idle', async () => {
    const ctx = await setupIsolatedEnv(0);
    const { proc, getStderr } = await spawnSupervisor(ctx.home, {
      AGY_HUB_HOME: ctx.home,
      AGY_IDE_USER_DIR: ctx.ideUserDir,
      AGY_IDE_SETTINGS_PATH: ctx.settingsPath,
      AGY_BIN_PATH: ctx.mockBin,
    });

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Supervisor did not exit for idle auto-adopt')), 10000);
      proc.once('exit', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });

    expect(exitCode, `stderr: ${getStderr()}`).toBe(0);
    const updatedCfg = await loadConfig(ctx.home);
    expect(updatedCfg.dirs).toContain(ctx.initialWs);
    expect(updatedCfg.dirs).toContain(ctx.activeWs);
    expect(updatedCfg.dirs).not.toContain(ctx.historyWs);
  }, 15000);

  it('defers restart and records pendingAutoAdoptDirs while a conversation is running', async () => {
    const ctx = await setupIsolatedEnv(1);
    const { proc, getStderr } = await spawnSupervisor(ctx.home, {
      AGY_HUB_HOME: ctx.home,
      AGY_IDE_USER_DIR: ctx.ideUserDir,
      AGY_IDE_SETTINGS_PATH: ctx.settingsPath,
      AGY_BIN_PATH: ctx.mockBin,
    });

    const deadline = Date.now() + 8000;
    let state = await loadRuntimeState(ctx.home);
    while (Date.now() < deadline && !state?.lastHealthCheckAt && proc.exitCode === null) {
      await new Promise((r) => setTimeout(r, 200));
      state = await loadRuntimeState(ctx.home);
    }

    expect(proc.exitCode, `stderr: ${getStderr()}`).toBeNull();
    expect(state?.healthy).toBe(true);
    expect(state?.activeRunningConversations).toBe(1);
    expect(state?.pendingAutoAdoptDirs).toContain(ctx.activeWs);
    expect(state?.pendingAutoAdoptDirs).not.toContain(ctx.historyWs);

    const cfgAfter = await loadConfig(ctx.home);
    expect(cfgAfter.dirs).toEqual([ctx.initialWs]);
  }, 15000);
});
