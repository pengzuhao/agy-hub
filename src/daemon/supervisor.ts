import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import type { AgyHubConfig, DaemonRuntimeState } from '../types.js';
import {
  appendRedactedLog,
  dedupeDirs,
  getHomeDir,
  getLogPath,
  isDirectory,
  loadConfig,
  redactSensitive,
  saveConfig,
  saveRuntimeState,
} from '../core/config.js';
import { applyIdeServerUrl, clearIdeServerUrl } from '../core/ide-settings.js';
import { readLiveIdeBridgeWindows, triggerIdeWindowsReload } from '../core/ide-bridge.js';
import { getBinaryInfo, scanAgyHubProcesses } from '../core/process-scanner.js';
import { discoverIdeWorkspaces } from '../core/workspace-scanner.js';
import {
  allocateFreeLoopbackPort,
  startLoopbackProxy,
  type LoopbackProxyHandle,
} from './loopback-proxy.js';

const MAX_LOG_BYTES = 5 * 1024 * 1024;
const KEEP_LOG_BYTES = 1 * 1024 * 1024;

async function rotateLogIfNeeded(homeDir: string): Promise<void> {
  const logPath = getLogPath(homeDir);
  try {
    const st = await fs.stat(logPath);
    if (st.size <= MAX_LOG_BYTES) return;
    const fh = await fs.open(logPath, 'r');
    try {
      const buf = Buffer.alloc(KEEP_LOG_BYTES);
      await fh.read(buf, 0, KEEP_LOG_BYTES, st.size - KEEP_LOG_BYTES);
      const text = buf.toString('utf8');
      const firstNewline = text.indexOf('\n');
      const trimmed = firstNewline >= 0 ? text.slice(firstNewline + 1) : text;
      await fs.writeFile(logPath, trimmed, { encoding: 'utf8', mode: 0o600 });
    } finally {
      await fh.close();
    }
  } catch {
    // ignore
  }
}

async function probeHealthz(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/healthz`, {
      signal: AbortSignal.timeout(2500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function queryRunningConversationsCount(
  port: number,
  csrfToken: string
): Promise<number | null> {
  try {
    const res = await fetch(
      `http://127.0.0.1:${port}/product.v1.ConversationService/ListConversations`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrfToken,
          'x-codeium-csrf-token': csrfToken,
        },
        body: JSON.stringify({ pageSize: 30, includeArchived: false }),
        signal: AbortSignal.timeout(3000),
      }
    );
    if (!res.ok) return null;
    const data = (await res.json()) as {
      conversations?: Array<{ state?: { runState?: string } }>;
    };
    const list = Array.isArray(data.conversations) ? data.conversations : [];
    return list.filter((c) => c?.state?.runState === 'RUN_STATE_RUNNING').length;
  } catch {
    return null;
  }
}

/**
 * Runs the long-lived supervisor process (typically hosted by macOS launchd).
 * Spawns a single official `agy --hub` child, captures its local bootstrap URL
 * in memory to update Antigravity IDE settings.json (never logging the token),
 * periodically probes /healthz, and optionally auto-adopts new IDE directories
 * when no conversation is actively running.
 */
export async function runSupervisor(homeDir = getHomeDir()): Promise<void> {
  await rotateLogIfNeeded(homeDir);
  const config = await loadConfig(homeDir);
  const startedAt = new Date().toISOString();

  const binInfo = await getBinaryInfo(config.agyBinPath);
  if (!binInfo.exists) {
    const msg = `agy binary not found at ${config.agyBinPath}`;
    await appendRedactedLog('ERROR', msg, homeDir);
    await saveRuntimeState(
      {
        supervisorPid: process.pid,
        hubPid: null,
        port: config.port,
        startedAt,
        hubStartedAt: null,
        agyVersion: null,
        serverVersion: null,
        runningBinaryInode: null,
        activeDirs: [],
        healthy: false,
        lastHealthCheckAt: new Date().toISOString(),
        lastError: msg,
        activeRunningConversations: null,
        pendingAutoAdoptDirs: [],
        updatedAt: new Date().toISOString(),
      },
      homeDir
    );
    process.exit(1);
  }

  const csrfToken = crypto.randomUUID();
  const internalHubPort = await allocateFreeLoopbackPort(config.port);
  let liveIsolateByWorkspace = config.isolateByWorkspace;

  let proxy: LoopbackProxyHandle;
  try {
    proxy = await startLoopbackProxy({
      listenPort: config.port,
      upstreamPort: internalHubPort,
      hubCsrfToken: csrfToken,
      isWorkspaceIsolationEnabled: () => liveIsolateByWorkspace,
      getActiveWindowDirs: async () => {
        const windows = await readLiveIdeBridgeWindows(homeDir);
        return windows.flatMap((w) => w.dirs);
      },
      onError: (msg) => {
        void appendRedactedLog('WARN', `[proxy] ${msg}`, homeDir);
      },
    });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    const msg =
      code === 'EADDRINUSE'
        ? `Port 127.0.0.1:${config.port} is already in use by another process.`
        : `Failed to bind loopback proxy on 127.0.0.1:${config.port}: ${err instanceof Error ? err.message : String(err)}`;
    await appendRedactedLog('ERROR', msg, homeDir);
    await saveRuntimeState(
      {
        supervisorPid: process.pid,
        hubPid: null,
        port: config.port,
        internalHubPort: null,
        startedAt,
        hubStartedAt: null,
        agyVersion: binInfo.version,
        serverVersion: null,
        runningBinaryInode: binInfo.inode,
        activeDirs: [],
        healthy: false,
        lastHealthCheckAt: new Date().toISOString(),
        lastError: msg,
        activeRunningConversations: null,
        pendingAutoAdoptDirs: [],
        updatedAt: new Date().toISOString(),
      },
      homeDir
    );
    process.exit(1);
  }

  // Filter to directories that currently exist on disk
  const validDirs: string[] = [];
  for (const d of config.dirs) {
    if (await isDirectory(d)) {
      validDirs.push(d);
    } else {
      await appendRedactedLog('WARN', `Skipping missing directory: ${d}`, homeDir);
    }
  }

  const hubArgs = [
    '--hub',
    `--hub-port=${internalHubPort}`,
    `--app_data_dir=${config.appDataDir}`,
    ...validDirs.map((d) => `--add-dir=${d}`),
  ];

  const state: DaemonRuntimeState = {
    supervisorPid: process.pid,
    hubPid: null,
    port: config.port,
    internalHubPort,
    startedAt,
    hubStartedAt: null,
    agyVersion: binInfo.version,
    serverVersion: null,
    runningBinaryInode: binInfo.inode,
    activeDirs: validDirs,
    healthy: false,
    lastHealthCheckAt: null,
    lastError: null,
    activeRunningConversations: null,
    pendingAutoAdoptDirs: [],
    updatedAt: startedAt,
  };

  await appendRedactedLog(
    'INFO',
    `Starting shared agy --hub behind loopback proxy 127.0.0.1:${config.port} -> 127.0.0.1:${internalHubPort} (app_data_dir=${config.appDataDir}, dirs=${validDirs.length})`,
    homeDir
  );

  const child: ChildProcess = spawn(config.agyBinPath, hubArgs, {
    env: {
      ...process.env,
      ANTIGRAVITY_SERVER_CSRF_TOKEN: csrfToken,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  state.hubPid = child.pid ?? null;
  state.hubStartedAt = new Date().toISOString();
  state.updatedAt = state.hubStartedAt;
  await saveRuntimeState(state, homeDir);

  let bootstrapApplied = false;
  let shuttingDown = false;
  let restartingForAdopt = false;
  let stdoutBuf = '';
  let stderrBuf = '';

  const applyCleanIdeTakeoverOnce = async () => {
    if (bootstrapApplied) return;
    bootstrapApplied = true;
    const cleanProxyUrl = `http://127.0.0.1:${config.port}`;
    const latestConfig = await loadConfig(homeDir).catch(() => config);
    if (latestConfig.takeoverIde) {
      try {
        await applyIdeServerUrl(latestConfig.ideSettingsPath, cleanProxyUrl);
        await appendRedactedLog(
          'INFO',
          `Applied clean loopback antigravity.serverUrl (${cleanProxyUrl}) to IDE settings.json`,
          homeDir
        );
        const trig = await triggerIdeWindowsReload({
          reason: 'hub-bootstrap-updated',
          homeDir,
        }).catch(() => null);
        if (trig && trig.connectedWindowCount > 0) {
          await appendRedactedLog(
            'INFO',
            `Triggered reload for ${trig.connectedWindowCount} connected IDE window(s) after hub startup`,
            homeDir
          );
        }
      } catch (err: unknown) {
        const errMsg = err instanceof Error ? err.message : String(err);
        state.lastError = `Failed to update IDE settings.json: ${errMsg}`;
        await appendRedactedLog('ERROR', state.lastError, homeDir);
      }
    } else {
      await appendRedactedLog(
        'INFO',
        'Hub ready behind loopback proxy (takeoverIde=false; IDE settings.json untouched)',
        homeDir
      );
    }
    state.updatedAt = new Date().toISOString();
    await saveRuntimeState(state, homeDir);
  };

  const handleOutputLine = async (source: 'stdout' | 'stderr', rawLine: string) => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;

    const serverVerMatch = trimmed.match(/Server version:\s*([^\s]+)/i);
    if (serverVerMatch) {
      state.serverVersion = serverVerMatch[1];
    }
    const cliVerMatch = trimmed.match(/CLI version:\s*([^\s]+)/i);
    if (cliVerMatch) {
      state.agyVersion = cliVerMatch[1];
    }

    // Detect hub readiness from startup URL without ever writing #t= into settings.json or logs
    const urlMatch = trimmed.match(/https?:\/\/(?:localhost|127\.0\.0\.1):\d+(?:\/#t=[^\s"'<>]+)?/);
    if (urlMatch && !bootstrapApplied) {
      await applyCleanIdeTakeoverOnce();
    }

    await appendRedactedLog(
      source === 'stderr' ? 'WARN' : 'INFO',
      `[agy] ${redactSensitive(trimmed)}`,
      homeDir
    );
  };

  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    stdoutBuf += chunk;
    const lines = stdoutBuf.split(/\r?\n/);
    stdoutBuf = lines.pop() ?? '';
    for (const l of lines) {
      void handleOutputLine('stdout', l);
    }
  });

  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    stderrBuf += chunk;
    const lines = stderrBuf.split(/\r?\n/);
    stderrBuf = lines.pop() ?? '';
    for (const l of lines) {
      void handleOutputLine('stderr', l);
    }
  });

  const stopChildGracefully = async (reason: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    await appendRedactedLog('INFO', `Stopping agy --hub and loopback proxy (${reason})`, homeDir);
    await proxy.close().catch(() => {});
    if (child.pid && child.exitCode === null) {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            if (child.exitCode === null) child.kill('SIGKILL');
          } catch {
            // ignore
          }
          resolve();
        }, 4000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  };

  const handleSignal = (sig: NodeJS.Signals) => {
    void (async () => {
      await stopChildGracefully(`received ${sig}`);
      state.healthy = false;
      state.hubPid = null;
      state.internalHubPort = null;
      state.supervisorPid = null;
      state.updatedAt = new Date().toISOString();
      await saveRuntimeState(state, homeDir);
      process.exit(0);
    })();
  };

  process.on('SIGTERM', () => handleSignal('SIGTERM'));
  process.on('SIGINT', () => handleSignal('SIGINT'));

  const pollOnce = async () => {
    if (shuttingDown) return;
    const healthy = await probeHealthz(config.port);
    state.healthy = healthy;
    state.lastHealthCheckAt = new Date().toISOString();

    if (healthy) {
      if (!bootstrapApplied) {
        await applyCleanIdeTakeoverOnce();
      }
      state.lastError = null;
      state.activeRunningConversations = await queryRunningConversationsCount(
        internalHubPort,
        csrfToken
      );

      // Re-read config live to honor autoAdoptOnIdle / takeoverIde / isolateByWorkspace toggles
      let liveConfig: AgyHubConfig = config;
      try {
        liveConfig = await loadConfig(homeDir);
        liveIsolateByWorkspace = liveConfig.isolateByWorkspace;
      } catch {
        // keep startup config on transient error
      }

      if (!liveConfig.takeoverIde) {
        await clearIdeServerUrl(liveConfig.ideSettingsPath).catch(() => {});
      }

      if (liveConfig.autoAdoptOnIdle && !restartingForAdopt) {
        try {
          const procs = await scanAgyHubProcesses(state.hubPid, state.runningBinaryInode);
          const discovered = await discoverIdeWorkspaces({
            processes: procs,
            managedDirs: liveConfig.dirs,
            ignoredDirs: liveConfig.ignoredDirs,
          });
          // Auto-adopt only active/opened workspaces (not stale 14-day history)
          const activeNew = discovered
            .filter((d) => d.source === 'ide-storage' || d.source === 'running-process')
            .map((d) => d.path);

          state.pendingAutoAdoptDirs = activeNew;

          if (activeNew.length > 0 && state.activeRunningConversations === 0) {
            restartingForAdopt = true;
            const merged = dedupeDirs([...liveConfig.dirs, ...activeNew]);
            await saveConfig({ ...liveConfig, dirs: merged }, homeDir);
            await appendRedactedLog(
              'INFO',
              `Auto-adopted ${activeNew.length} new workspace(s) while idle (${activeNew.join(', ')}); restarting daemon via launchd`,
              homeDir
            );
            await stopChildGracefully('auto-adopt restart');
            // Exit 0 -> launchd KeepAlive=true restarts supervisor with updated dirs
            process.exit(0);
          }
        } catch (err: unknown) {
          await appendRedactedLog(
            'WARN',
            `Workspace auto-discovery tick error: ${err instanceof Error ? err.message : String(err)}`,
            homeDir
          );
        }
      } else {
        state.pendingAutoAdoptDirs = [];
      }
    }

    state.updatedAt = new Date().toISOString();
    await saveRuntimeState(state, homeDir);
    await rotateLogIfNeeded(homeDir);
  };

  // Run initial health check quickly after startup
  setTimeout(() => void pollOnce(), 1800);
  const pollTimer = setInterval(() => void pollOnce(), config.pollIntervalSec * 1000);
  pollTimer.unref();

  child.once('exit', (code, signal) => {
    clearInterval(pollTimer);
    if (shuttingDown) return;
    void (async () => {
      await proxy.close().catch(() => {});
      const msg = `agy --hub exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'null'})`;
      await appendRedactedLog('ERROR', msg, homeDir);
      state.healthy = false;
      state.hubPid = null;
      state.internalHubPort = null;
      state.lastError = msg;
      state.updatedAt = new Date().toISOString();
      await saveRuntimeState(state, homeDir);
      process.exit(code && code !== 0 ? code : 1);
    })();
  });
}
