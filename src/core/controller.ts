import { promises as fs } from 'node:fs';
import path from 'node:path';
import type {
  ActionResult,
  AgyHubConfig,
  DaemonRunState,
  HubStatusSnapshot,
  LaunchdStatus,
  LogReadResult,
  ManagedDirItem,
} from '../types.js';
import {
  appendRedactedLog,
  dedupeDirs,
  getHomeDir,
  getLogPath,
  isCustomLaunchdLabel,
  isDirectory,
  isIsolatedDataHome,
  loadConfig,
  loadRuntimeState,
  normalizeDirPath,
  probeHealthz,
  redactSensitive,
  saveConfig,
  validatePort,
} from './config.js';
import { clearIdeServerUrl, readIdeSettingsStatus } from './ide-settings.js';
import {
  getIdeBridgeStatus,
  installIdeBridgeExtension,
  triggerIdeWindowsReload,
} from './ide-bridge.js';
import { applySidebarIsolation, readSidebarIsolationStatus } from './sidebar-prefs.js';
import {
  getLaunchdStatus,
  installAndStartLaunchAgent,
  readLaunchAgentEnvVar,
  restartLaunchAgent,
  stopLaunchAgent,
} from './launchd.js';
import {
  getBinaryInfo,
  isProcessAlive,
  scanAgyHubProcesses,
  terminateStrayHubProcesses,
} from './process-scanner.js';
import { sampleHubMemoryTree, terminateMcpChildProcess } from './memory-guard.js';
import {
  restoreMcpMuxConfigs,
  syncMcpMuxConfigs,
  type MuxRestoreResult,
  type MuxSyncResult,
} from './mcp-mux-sync.js';
import { discoverIdeWorkspaces } from './workspace-scanner.js';
import type { HubMemorySnapshot } from '../types.js';

async function waitForHubReady(
  port: number,
  homeDir: string,
  timeoutMs = 9000,
  previousHubPid: number | null = null
): Promise<{ ok: boolean; error: string | null }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rt = await loadRuntimeState(homeDir);
    const replacedPrevious =
      previousHubPid === null ||
      (rt?.hubPid !== null && rt?.hubPid !== undefined && rt.hubPid !== previousHubPid) ||
      !isProcessAlive(previousHubPid);

    if (replacedPrevious && (await probeHealthz(port))) {
      return { ok: true, error: null };
    }
    if (replacedPrevious && rt?.lastError && !isProcessAlive(rt.hubPid)) {
      // Wait one brief cycle in case launchd is retrying, then report if still failing
      await new Promise((r) => setTimeout(r, 400));
      if (await probeHealthz(port)) return { ok: true, error: null };
      return { ok: false, error: rt.lastError };
    }
    await new Promise((r) => setTimeout(r, 350));
  }
  const rt = await loadRuntimeState(homeDir);
  return {
    ok: false,
    error: rt?.lastError || `Timed out waiting for http://127.0.0.1:${port}/healthz`,
  };
}

function setsEqual(a: string[], b: string[]): boolean {
  const sa = new Set(a.map(normalizeDirPath));
  const sb = new Set(b.map(normalizeDirPath));
  if (sa.size !== sb.size) return false;
  for (const x of sa) {
    if (!sb.has(x)) return false;
  }
  return true;
}

export class AgyHubController {
  readonly homeDir: string;

  constructor(homeDir = getHomeDir()) {
    this.homeDir = homeDir;
  }

  private async checkLaunchdOwnership(): Promise<{
    rawLaunchd: LaunchdStatus;
    isolatedHome: boolean;
    customLabel: boolean;
    ownedByCurrentHome: boolean;
  }> {
    const rawLaunchd = await getLaunchdStatus();
    const isolatedHome = isIsolatedDataHome(this.homeDir);
    const customLabel = isCustomLaunchdLabel();
    const isolatedWithoutCustomLabel = isolatedHome && !customLabel;
    const plistHomeDir =
      isolatedWithoutCustomLabel && rawLaunchd.installed
        ? await readLaunchAgentEnvVar(rawLaunchd.plistPath, 'AGY_HUB_HOME')
        : null;
    const ownedByCurrentHome =
      !isolatedWithoutCustomLabel ||
      (plistHomeDir !== null && path.resolve(plistHomeDir) === path.resolve(this.homeDir));

    return { rawLaunchd, isolatedHome, customLabel, ownedByCurrentHome };
  }

  private async assertLaunchdOwnership(actionName: string): Promise<ActionResult | null> {
    const { rawLaunchd, isolatedHome, customLabel, ownedByCurrentHome } =
      await this.checkLaunchdOwnership();
    if (isolatedHome && !customLabel && rawLaunchd.installed && !ownedByCurrentHome) {
      return {
        ok: false,
        message: redactSensitive(
          `拒绝执行 ${actionName}：当前 AGY_HUB_HOME（${this.homeDir}）为隔离目录，且全局 LaunchAgent (${rawLaunchd.label}) 的 plist 不归属当前目录。请设置独立的 AGY_HUB_LAUNCHD_LABEL 以避免越权覆写或停止宿主守护进程。`
        ),
        status: await this.getStatus(),
      };
    }
    return null;
  }

  async getStatus(): Promise<HubStatusSnapshot> {
    const [config, runtime, ownership] = await Promise.all([
      loadConfig(this.homeDir),
      loadRuntimeState(this.homeDir),
      this.checkLaunchdOwnership(),
    ]);
    const {
      rawLaunchd,
      isolatedHome,
      customLabel,
      ownedByCurrentHome: launchdOwnedByThisHome,
    } = ownership;

    const launchd = {
      ...rawLaunchd,
      dataHomeDir: this.homeDir,
      isIsolatedHome: isolatedHome,
      isCustomLabel: customLabel,
      ownedByCurrentHome: launchdOwnedByThisHome,
    };

    const [binInfo, ide, ideBridge, sidebarIsolation] = await Promise.all([
      getBinaryInfo(config.agyBinPath),
      readIdeSettingsStatus(config.ideSettingsPath, config.port),
      getIdeBridgeStatus(this.homeDir),
      readSidebarIsolationStatus({
        ideSettingsPath: config.ideSettingsPath,
        managedPort: config.port,
      }),
    ]);

    const managedHubAlive = Boolean(runtime?.hubPid && isProcessAlive(runtime.hubPid));
    const managedHubPid = managedHubAlive ? runtime!.hubPid : null;

    const processes = await scanAgyHubProcesses(managedHubPid, binInfo.inode);
    const liveHealth = managedHubPid ? await probeHealthz(runtime?.port ?? config.port) : false;

    const activeDirSet = new Set(
      (managedHubAlive && runtime ? runtime.activeDirs : []).map(normalizeDirPath)
    );

    const managedDirs: ManagedDirItem[] = await Promise.all(
      config.dirs.map(async (dirPath) => ({
        path: dirPath,
        exists: await isDirectory(dirPath),
        inRunningHub: activeDirSet.has(normalizeDirPath(dirPath)),
      }))
    );

    const discoveredDirs = await discoverIdeWorkspaces({
      processes,
      managedDirs: config.dirs,
      ignoredDirs: config.ignoredDirs,
    });

    let state: DaemonRunState = 'stopped';
    if (managedHubAlive && liveHealth) {
      state = 'running';
    } else if (
      launchdOwnedByThisHome &&
      launchd.loaded &&
      (isProcessAlive(launchd.pid) || isProcessAlive(runtime?.supervisorPid))
    ) {
      state = runtime?.lastError ? 'degraded' : 'starting';
    } else if (launchdOwnedByThisHome && runtime?.lastError && launchd.loaded) {
      state = 'degraded';
    }

    const existingConfiguredDirs = managedDirs.filter((d) => d.exists).map((d) => d.path);
    const configNeedsRestart =
      managedHubAlive &&
      runtime !== null &&
      (runtime.port !== config.port || !setsEqual(existingConfiguredDirs, runtime.activeDirs));

    const binaryUpgradeAvailable = Boolean(
      managedHubAlive &&
        binInfo.inode !== null &&
        runtime?.runningBinaryInode !== null &&
        runtime?.runningBinaryInode !== undefined &&
        runtime.runningBinaryInode !== binInfo.inode
    );

    const strayProcessCount = processes.filter((p) => !p.isManagedHub).length;

    return {
      timestamp: new Date().toISOString(),
      platform: process.platform,
      state,
      config,
      runtime: runtime ? { ...runtime, healthy: liveHealth } : null,
      launchd,
      ide,
      ideBridge,
      sidebarIsolation,
      currentBinaryPath: config.agyBinPath,
      currentBinaryExists: binInfo.exists,
      currentBinaryVersion: binInfo.version,
      currentBinaryInode: binInfo.inode,
      binaryUpgradeAvailable,
      processes,
      strayProcessCount,
      managedDirs,
      discoveredDirs,
      notificationGuardPatched: runtime?.notificationGuardPatched ?? null,
      configNeedsRestart,
    };
  }

  async startHub(): Promise<ActionResult> {
    const guard = await this.assertLaunchdOwnership('startHub');
    if (guard) return guard;

    let config = await loadConfig(this.homeDir);

    // First-time convenience: seed dirs from currently active IDE windows if list is empty
    if (config.dirs.length === 0) {
      const binInfo = await getBinaryInfo(config.agyBinPath);
      const procs = await scanAgyHubProcesses(null, binInfo.inode);
      const discovered = await discoverIdeWorkspaces({
        processes: procs,
        managedDirs: [],
        ignoredDirs: config.ignoredDirs,
      });
      const initialDirs = discovered
        .filter((d) => d.source === 'running-process' || d.source === 'ide-storage')
        .map((d) => d.path);
      if (initialDirs.length > 0) {
        config = await saveConfig({ ...config, dirs: initialDirs }, this.homeDir);
      } else {
        config = await saveConfig(config, this.homeDir);
      }
    }

    await appendRedactedLog('INFO', 'User requested startHub via controller', this.homeDir);
    if (config.isolateByWorkspace) {
      await applySidebarIsolation({
        enabled: true,
        ideSettingsPath: config.ideSettingsPath,
      }).catch(() => {});
    }
    await installAndStartLaunchAgent(this.homeDir);

    const ready = await waitForHubReady(config.port, this.homeDir);
    if (ready.ok && config.takeoverIde) {
      await triggerIdeWindowsReload({ reason: 'start-hub', homeDir: this.homeDir }).catch(() => {});
      await new Promise((r) => setTimeout(r, 800));
    }
    const status = await this.getStatus();
    if (!ready.ok) {
      return {
        ok: false,
        message: `Hub 启动失败：${ready.error}`,
        status,
      };
    }
    const reloadedNote =
      status.ideBridge.connectedWindows.length > 0
        ? `，已自动触发 IDE 窗口原地重载接入。`
        : `（已安装 IDE Bridge 后可一键自动重载所有窗口）。`;
    return {
      ok: true,
      message: config.takeoverIde
        ? `共享 Hub 已启动在 127.0.0.1:${config.port}${reloadedNote}`
        : `共享 Hub 已启动在 127.0.0.1:${config.port}（未开启 IDE 接管）。`,
      status,
    };
  }

  async restartHub(): Promise<ActionResult> {
    const guard = await this.assertLaunchdOwnership('restartHub');
    if (guard) return guard;

    const [config, prevRuntime] = await Promise.all([
      loadConfig(this.homeDir),
      loadRuntimeState(this.homeDir),
    ]);
    const previousHubPid =
      prevRuntime?.hubPid && isProcessAlive(prevRuntime.hubPid) ? prevRuntime.hubPid : null;
    await appendRedactedLog('INFO', 'User requested restartHub via controller', this.homeDir);
    await restartLaunchAgent(this.homeDir);

    const ready = await waitForHubReady(config.port, this.homeDir, 9000, previousHubPid);
    if (ready.ok && config.takeoverIde) {
      await triggerIdeWindowsReload({ reason: 'restart-hub', homeDir: this.homeDir }).catch(() => {});
      await new Promise((r) => setTimeout(r, 800));
    }
    const status = await this.getStatus();
    if (!ready.ok) {
      return {
        ok: false,
        message: `Hub 重启失败：${ready.error}`,
        status,
      };
    }
    return {
      ok: true,
      message:
        config.takeoverIde && status.ideBridge.installed
          ? `共享 Hub 已重启并在 127.0.0.1:${config.port} 就绪，已通知 IDE 窗口原地重载重连。`
          : `共享 Hub 已重启并在 127.0.0.1:${config.port} 就绪。`,
      status,
    };
  }

  async stopHub(options: { rollbackIde?: boolean; removePlist?: boolean } = {}): Promise<ActionResult> {
    const guard = await this.assertLaunchdOwnership('stopHub');
    if (guard) return guard;

    const rollbackIde = options.rollbackIde ?? true;
    const config = await loadConfig(this.homeDir);
    await appendRedactedLog('INFO', 'User requested stopHub via controller', this.homeDir);
    await stopLaunchAgent(options.removePlist ?? false);

    let clearedIde = false;
    if (rollbackIde) {
      const res = await clearIdeServerUrl(config.ideSettingsPath);
      clearedIde = res.changed;
      if (clearedIde) {
        await triggerIdeWindowsReload({ reason: 'stop-hub', homeDir: this.homeDir }).catch(() => {});
      }
    }

    const status = await this.getStatus();
    return {
      ok: true,
      message: clearedIde
        ? '已停止共享 Hub，已清除 IDE settings.json 中的 antigravity.serverUrl 并通知 IDE 窗口重载恢复默认模式。'
        : '已停止共享 Hub 守护进程。',
      status,
    };
  }

  async rollbackToIdeDefault(stopDaemon = false): Promise<ActionResult> {
    if (stopDaemon) {
      const guard = await this.assertLaunchdOwnership('rollbackToIdeDefault');
      if (guard) return guard;
    }

    const config = await loadConfig(this.homeDir);
    const updated = await saveConfig({ ...config, takeoverIde: false }, this.homeDir);
    const cleared = await clearIdeServerUrl(updated.ideSettingsPath);
    if (stopDaemon) {
      await stopLaunchAgent(false);
    }
    if (cleared.changed) {
      await triggerIdeWindowsReload({ reason: 'rollback-ide-default', homeDir: this.homeDir }).catch(() => {});
    }
    await appendRedactedLog(
      'INFO',
      `Rolled back IDE to default mode (cleared=${cleared.changed}, stopDaemon=${stopDaemon})`,
      this.homeDir
    );
    const status = await this.getStatus();
    return {
      ok: true,
      message: cleared.changed
        ? '已清除 antigravity.serverUrl 并通知 IDE 窗口重载恢复默认模式。'
        : '当前已是 IDE 默认模式（settings.json 中未设置 antigravity.serverUrl）。',
      status,
    };
  }

  async installIdeBridge(): Promise<ActionResult> {
    const res = await installIdeBridgeExtension();
    await appendRedactedLog(
      res.ok ? 'INFO' : 'ERROR',
      `installIdeBridge: ${res.message}`,
      this.homeDir
    );
    await new Promise((r) => setTimeout(r, 800));
    const status = await this.getStatus();
    return { ok: res.ok, message: res.message, status };
  }

  async reloadIdeWindows(reason = 'manual-reload'): Promise<ActionResult> {
    const bridge = await getIdeBridgeStatus(this.homeDir);
    if (!bridge.installed) {
      return {
        ok: false,
        message: '尚未安装 AGY Hub IDE Bridge 伴侣扩展，请先点击「安装 IDE Bridge」以启用免退出一键重载。',
        status: await this.getStatus(),
      };
    }
    const trigger = await triggerIdeWindowsReload({ reason, homeDir: this.homeDir });
    await appendRedactedLog(
      'INFO',
      `Triggered IDE window reload (reason=${reason}, connectedWindows=${trigger.connectedWindowCount})`,
      this.homeDir
    );
    await new Promise((r) => setTimeout(r, 1500));
    const status = await this.getStatus();
    if (trigger.connectedWindowCount === 0) {
      return {
        ok: false,
        message:
          '已写入重载信号，但当前没有检测到已激活 IDE Bridge 的窗口（刚装完扩展的旧窗口需各执行一次 Reload Window 激活后，后续即可全自动一键重载）。',
        status,
      };
    }
    return {
      ok: true,
      message: `已向 ${trigger.connectedWindowCount} 个 IDE 窗口发送原地重载信号。`,
      status,
    };
  }

  async updateSettings(patch: {
    port?: number;
    takeoverIde?: boolean;
    autoAdoptOnIdle?: boolean;
    isolateByWorkspace?: boolean;
    pollIntervalSec?: number;
    memoryGuardEnabled?: boolean;
    maxHubMemoryMb?: number;
    maxMcpChildMemoryMb?: number;
    memoryRecycleCooldownMin?: number;
  }): Promise<ActionResult> {
    const prev = await loadConfig(this.homeDir);
    const next: AgyHubConfig = {
      ...prev,
      ...(patch.port !== undefined ? { port: validatePort(patch.port) } : {}),
      ...(patch.takeoverIde !== undefined ? { takeoverIde: patch.takeoverIde } : {}),
      ...(patch.autoAdoptOnIdle !== undefined ? { autoAdoptOnIdle: patch.autoAdoptOnIdle } : {}),
      ...(patch.isolateByWorkspace !== undefined
        ? { isolateByWorkspace: patch.isolateByWorkspace }
        : {}),
      ...(patch.pollIntervalSec !== undefined
        ? { pollIntervalSec: Math.max(5, Math.min(300, Math.round(patch.pollIntervalSec))) }
        : {}),
      ...(patch.memoryGuardEnabled !== undefined
        ? { memoryGuardEnabled: patch.memoryGuardEnabled }
        : {}),
      ...(patch.maxHubMemoryMb !== undefined
        ? { maxHubMemoryMb: Math.max(512, Math.min(32768, Math.round(patch.maxHubMemoryMb))) }
        : {}),
      ...(patch.maxMcpChildMemoryMb !== undefined
        ? {
            maxMcpChildMemoryMb: Math.max(
              128,
              Math.min(16384, Math.round(patch.maxMcpChildMemoryMb))
            ),
          }
        : {}),
      ...(patch.memoryRecycleCooldownMin !== undefined
        ? {
            memoryRecycleCooldownMin: Math.max(
              5,
              Math.min(1440, Math.round(patch.memoryRecycleCooldownMin))
            ),
          }
        : {}),
    };
    await saveConfig(next, this.homeDir);

    // If user explicitly turned off IDE takeover, clear any active/drifted serverUrl immediately
    if (patch.takeoverIde === false) {
      try {
        const res = await clearIdeServerUrl(next.ideSettingsPath);
        if (res.changed) {
          await appendRedactedLog(
            'INFO',
            'Cleared antigravity.serverUrl after takeoverIde=false and triggered IDE window reload',
            this.homeDir
          );
          await triggerIdeWindowsReload({
            reason: 'disable-takeover',
            homeDir: this.homeDir,
          }).catch(() => {});
        }
      } catch (err: unknown) {
        const errMsg = redactSensitive(err instanceof Error ? err.message : String(err));
        return {
          ok: false,
          message: `配置已保存，但清理 IDE settings.json 失败：${errMsg}`,
          status: await this.getStatus(),
        };
      }
    }

    if (patch.isolateByWorkspace !== undefined) {
      return this.setWorkspaceIsolation(patch.isolateByWorkspace);
    }

    const status = await this.getStatus();
    const needRestart =
      status.state === 'running' &&
      (prev.port !== next.port || (!prev.takeoverIde && next.takeoverIde));
    const pollChanged = prev.pollIntervalSec !== next.pollIntervalSec;
    const memChanged =
      prev.memoryGuardEnabled !== next.memoryGuardEnabled ||
      prev.maxHubMemoryMb !== next.maxHubMemoryMb ||
      prev.maxMcpChildMemoryMb !== next.maxMcpChildMemoryMb ||
      prev.memoryRecycleCooldownMin !== next.memoryRecycleCooldownMin;

    let msg = '配置已保存。';
    if (needRestart) {
      msg = '配置已保存。点击「重启 Hub」使新端口/接管配置生效。';
    } else if ((pollChanged || memChanged) && status.state === 'running') {
      msg = '配置已保存（将在下次心跳自动热生效）。';
    }

    return {
      ok: true,
      message: msg,
      status,
    };
  }

  async setWorkspaceIsolation(enabled: boolean): Promise<ActionResult> {
    const config = await loadConfig(this.homeDir);
    if (config.isolateByWorkspace !== enabled) {
      await saveConfig({ ...config, isolateByWorkspace: enabled }, this.homeDir);
    }

    const applied = await applySidebarIsolation({
      enabled,
      ideSettingsPath: config.ideSettingsPath,
    });
    if (!applied.ok) {
      return {
        ok: false,
        message: `更新窗口会话隔离配置失败：${applied.error}`,
        status: await this.getStatus(),
      };
    }

    const trig = await triggerIdeWindowsReload({
      reason: enabled ? 'enable-workspace-isolation' : 'disable-workspace-isolation',
      homeDir: this.homeDir,
    }).catch(() => ({ nonce: '', connectedWindowCount: 0 }));

    await appendRedactedLog(
      'INFO',
      `Updated workspace sidebar isolation (enabled=${enabled}, reloadedWindows=${trig.connectedWindowCount})`,
      this.homeDir
    );
    await new Promise((r) => setTimeout(r, 1200));

    const status = await this.getStatus();
    const verified = enabled
      ? status.sidebarIsolation.isolated
      : !status.sidebarIsolation.currentWorkspaceFilter;

    if (!verified) {
      return {
        ok: false,
        message: enabled
          ? '已写入配置并触发重载，但检测到 IDE 仍未保留 Current workspace 筛选（可能被内存态覆盖）。请在侧边栏滑块图标中手动勾选一次 Current workspace。'
          : '已写入配置并触发重载，但 Current workspace 筛选仍处于勾选状态。',
        status,
      };
    }

    return {
      ok: true,
      message: enabled
        ? `已开启窗口会话隔离（按 Projects 分组 + Current workspace 过滤），并已原地重载 ${trig.connectedWindowCount} 个 IDE 窗口。`
        : `已关闭窗口会话隔离（恢复显示全部项目），并已原地重载 ${trig.connectedWindowCount} 个 IDE 窗口。`,
      status,
    };
  }

  async addDir(rawPath: string, restartIfRunning = false): Promise<ActionResult> {
    if (!rawPath || !rawPath.trim()) {
      return { ok: false, message: '目录路径不能为空。' };
    }
    const norm = normalizeDirPath(rawPath);
    if (!(await isDirectory(norm))) {
      return { ok: false, message: `目录不存在或不是文件夹：${norm}` };
    }

    const config = await loadConfig(this.homeDir);
    const nextDirs = dedupeDirs([...config.dirs, norm]);
    const nextIgnored = config.ignoredDirs.filter((d) => normalizeDirPath(d) !== norm);
    await saveConfig({ ...config, dirs: nextDirs, ignoredDirs: nextIgnored }, this.homeDir);

    const before = await this.getStatus();
    if (restartIfRunning && before.state === 'running') {
      return this.restartHub();
    }
    return {
      ok: true,
      message:
        before.state === 'running'
          ? `已添加目录 ${norm}（点击「重启 Hub」后生效）。`
          : `已添加目录 ${norm}。`,
      status: before,
    };
  }

  async removeDir(rawPath: string, restartIfRunning = false): Promise<ActionResult> {
    if (!rawPath || !rawPath.trim()) {
      return { ok: false, message: '目录路径不能为空。' };
    }
    const norm = normalizeDirPath(rawPath);
    const config = await loadConfig(this.homeDir);
    const nextDirs = config.dirs.filter((d) => normalizeDirPath(d) !== norm);
    if (nextDirs.length === config.dirs.length) {
      return { ok: false, message: `目录不在托管列表中：${norm}` };
    }
    await saveConfig({ ...config, dirs: nextDirs }, this.homeDir);

    const before = await this.getStatus();
    if (restartIfRunning && before.state === 'running') {
      return this.restartHub();
    }
    return {
      ok: true,
      message:
        before.state === 'running'
          ? `已移除目录 ${norm}（点击「重启 Hub」后生效）。`
          : `已移除目录 ${norm}。`,
      status: before,
    };
  }

  async adoptDiscoveredDirs(paths: string[], restartNow = true): Promise<ActionResult> {
    if (!Array.isArray(paths) || paths.length === 0) {
      return { ok: false, message: '没有可纳入的目录。' };
    }

    const valid: string[] = [];
    for (const p of paths) {
      if (typeof p !== 'string' || !p.trim()) continue;
      const norm = normalizeDirPath(p);
      if (await isDirectory(norm)) {
        valid.push(norm);
      }
    }
    if (valid.length === 0) {
      return { ok: false, message: '所选目录在磁盘上均不存在。' };
    }

    const config = await loadConfig(this.homeDir);
    const validSet = new Set(valid);
    const nextDirs = dedupeDirs([...config.dirs, ...valid]);
    const nextIgnored = config.ignoredDirs.filter((d) => !validSet.has(normalizeDirPath(d)));
    await saveConfig({ ...config, dirs: nextDirs, ignoredDirs: nextIgnored }, this.homeDir);

    const current = await this.getStatus();
    if (restartNow && current.state === 'running') {
      const res = await this.restartHub();
      return {
        ...res,
        message: res.ok
          ? `已纳入 ${valid.length} 个目录并重启共享 Hub。`
          : `目录已保存，但重启失败：${res.message}`,
      };
    }
    return {
      ok: true,
      message: `已将 ${valid.length} 个目录加入托管列表。`,
      status: await this.getStatus(),
    };
  }

  async ignoreDiscoveredDir(rawPath: string): Promise<ActionResult> {
    if (!rawPath || !rawPath.trim()) {
      return { ok: false, message: '目录路径不能为空。' };
    }
    const norm = normalizeDirPath(rawPath);
    const config = await loadConfig(this.homeDir);
    const nextIgnored = dedupeDirs([...config.ignoredDirs, norm]);
    await saveConfig({ ...config, ignoredDirs: nextIgnored }, this.homeDir);
    return {
      ok: true,
      message: `已忽略发现目录 ${norm}（不再提醒）。`,
      status: await this.getStatus(),
    };
  }

  async cleanupStrayProcesses(targetPids?: number[]): Promise<ActionResult> {
    const snapshot = await this.getStatus();
    const managedPid = snapshot.runtime?.hubPid ?? null;
    const isBulk = !targetPids || targetPids.length === 0;
    const pids = isBulk
      ? snapshot.processes.filter((p) => !p.isManagedHub).map((p) => p.pid)
      : targetPids;

    if (pids.length === 0) {
      return {
        ok: true,
        message: '当前没有游离的 agy --hub 进程。',
        status: snapshot,
      };
    }

    // When IDE takeover is active and Bridge is online, reload IDE windows first so their
    // extension hosts cleanly drop old child hubs and reconnect to the shared hub instead of respawning.
    let reloadedWindows = 0;
    if (isBulk && snapshot.ide.takeoverActive && snapshot.ideBridge.connectedWindows.length > 0) {
      const trig = await triggerIdeWindowsReload({
        reason: 'cleanup-stray-processes',
        homeDir: this.homeDir,
      });
      reloadedWindows = trig.connectedWindowCount;
      await new Promise((r) => setTimeout(r, 1800));
    }

    // Clean any remaining stray processes
    const midStatus = reloadedWindows > 0 ? await this.getStatus() : snapshot;
    const remainingPids = isBulk
      ? midStatus.processes.filter((p) => !p.isManagedHub).map((p) => p.pid)
      : pids;

    let terminated: number[] = [];
    let skipped: { pid: number; reason: string }[] = [];
    if (remainingPids.length > 0) {
      const res = await terminateStrayHubProcesses(remainingPids, managedPid);
      terminated = res.terminated;
      skipped = res.skipped;
      await appendRedactedLog(
        'INFO',
        `Cleaned stray agy --hub processes: reloadedWindows=${reloadedWindows} terminated=[${terminated.join(',')}] skipped=${skipped.length}`,
        this.homeDir
      );
      await new Promise((r) => setTimeout(r, 1200));
    }

    const after = await this.getStatus();
    if (after.strayProcessCount > 0 && reloadedWindows === 0) {
      return {
        ok: false,
        message: `已终止旧进程，但有 ${after.strayProcessCount} 个游离进程被未重载的旧 IDE 窗口自动复活。请先确保已安装/激活 IDE Bridge，或对对应旧窗口执行一次 Reload Window 接入共享 Hub。`,
        status: after,
      };
    }

    const parts: string[] = [];
    if (reloadedWindows > 0) {
      parts.push(`已触发 ${reloadedWindows} 个 IDE 窗口原地重载切换至共享 Hub`);
    }
    if (terminated.length > 0) {
      parts.push(`清理了 ${terminated.length} 个残留游离进程`);
    }
    if (skipped.length > 0) {
      parts.push(`跳过 ${skipped.length} 个`);
    }
    return {
      ok: after.strayProcessCount === 0,
      message:
        parts.join('，') +
        (after.strayProcessCount > 0 ? `（仍有 ${after.strayProcessCount} 个未激活 Bridge 的旧窗口游离进程）` : '。'),
      status: after,
    };
  }

  async readLogs(tailLines = 200): Promise<LogReadResult> {
    const logPath = getLogPath(this.homeDir);
    const safeTail = Number.isFinite(tailLines) ? tailLines : 200;
    const limit = Math.max(10, Math.min(1000, Math.round(safeTail)));
    try {
      const raw = await fs.readFile(logPath, 'utf8');
      const allLines = raw.split(/\r?\n/).filter((l) => l.length > 0);
      const sliced = allLines.slice(-limit).map((l) => redactSensitive(l));
      return { logPath, totalLines: allLines.length, lines: sliced };
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        return { logPath, totalLines: 0, lines: [] };
      }
      throw err;
    }
  }

  async inspectMemory(): Promise<{
    hubPid: number | null;
    snapshot: HubMemorySnapshot | null;
  }> {
    const runtime = await loadRuntimeState(this.homeDir);
    const hubPid = runtime?.hubPid && isProcessAlive(runtime.hubPid) ? runtime.hubPid : null;
    if (!hubPid) {
      return { hubPid: null, snapshot: null };
    }
    const snapshot = await sampleHubMemoryTree(hubPid);
    return { hubPid, snapshot };
  }

  async recycleMcpChild(targetPid: number): Promise<ActionResult> {
    const runtime = await loadRuntimeState(this.homeDir);
    const hubPid = runtime?.hubPid && isProcessAlive(runtime.hubPid) ? runtime.hubPid : null;
    if (!hubPid) {
      return {
        ok: false,
        message: '共享 Hub 当前未运行，无法回收 MCP 子进程。',
        status: await this.getStatus(),
      };
    }
    const res = await terminateMcpChildProcess(hubPid, targetPid);
    await appendRedactedLog(
      res.ok ? 'INFO' : 'WARN',
      `User requested recycleMcpChild(pid=${targetPid}): ${res.message}`,
      this.homeDir
    );
    if (res.ok) {
      await new Promise((r) => setTimeout(r, 800));
    }
    return {
      ok: res.ok,
      message: res.message,
      status: await this.getStatus(),
    };
  }

  async syncMcpMux(options: {
    geminiConfigDir?: string;
    dryRun?: boolean;
    includeAll?: boolean;
  } = {}): Promise<MuxSyncResult> {
    return syncMcpMuxConfigs({
      homeDir: this.homeDir,
      geminiConfigDir: options.geminiConfigDir,
      dryRun: options.dryRun,
      includeAll: options.includeAll,
    });
  }

  async restoreMcpMux(options: {
    geminiConfigDir?: string;
    dryRun?: boolean;
  } = {}): Promise<MuxRestoreResult> {
    return restoreMcpMuxConfigs({
      geminiConfigDir: options.geminiConfigDir,
      dryRun: options.dryRun,
    });
  }

  async clearLogs(): Promise<ActionResult> {
    const logPath = getLogPath(this.homeDir);
    try {
      await fs.writeFile(logPath, '', { encoding: 'utf8', mode: 0o600 });
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT') throw err;
    }
    return { ok: true, message: '日志已清空。' };
  }
}
