import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync, { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { IdeBridgeStatus, IdeBridgeWindow } from '../types.js';
import { atomicWriteFile, getHomeDir, pathExists } from './config.js';
import { isProcessAlive } from './process-scanner.js';

const execFileAsync = promisify(execFile);

export const IDE_BRIDGE_EXT_ID = 'agy-hub-local.agy-hub-bridge';

export function getIdeCliPath(): string {
  if (process.env.AGY_IDE_CLI_PATH) {
    return path.resolve(process.env.AGY_IDE_CLI_PATH);
  }
  return '/Applications/Antigravity IDE.app/Contents/Resources/app/bin/antigravity-ide';
}

export function getIdeExtensionsDir(): string {
  if (process.env.AGY_IDE_EXTENSIONS_DIR) {
    return path.resolve(process.env.AGY_IDE_EXTENSIONS_DIR);
  }
  return path.join(os.homedir(), '.antigravity-ide', 'extensions');
}

export function resolveVsixPath(): string {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const primary = path.resolve(thisDir, '..', 'ide-bridge', 'agy-hub-bridge.vsix');
  if (fsSync.existsSync(primary)) return primary;
  const distFallback = path.resolve(thisDir, '..', '..', 'dist', 'ide-bridge', 'agy-hub-bridge.vsix');
  if (fsSync.existsSync(distFallback)) return distFallback;
  return primary;
}

export function getReloadTriggerPath(homeDir = getHomeDir()): string {
  return path.join(homeDir, 'reload-trigger.json');
}

export function getIdeWindowsDir(homeDir = getHomeDir()): string {
  return path.join(homeDir, 'ide-windows');
}

export async function isIdeBridgeInstalled(): Promise<boolean> {
  const extDir = getIdeExtensionsDir();
  try {
    const entries = await fs.readdir(extDir);
    return entries.some((name) => name.toLowerCase().startsWith(`${IDE_BRIDGE_EXT_ID}-`));
  } catch {
    return false;
  }
}

export async function installIdeBridgeExtension(): Promise<{ ok: boolean; message: string }> {
  const cliPath = getIdeCliPath();
  const vsixPath = resolveVsixPath();

  if (!(await pathExists(cliPath))) {
    return {
      ok: false,
      message: `未找到 Antigravity IDE CLI：${cliPath}`,
    };
  }
  if (!(await pathExists(vsixPath))) {
    return {
      ok: false,
      message: `未找到伴侣扩展包 ${vsixPath}，请先运行 npm run build。`,
    };
  }

  try {
    await execFileAsync(cliPath, ['--install-extension', vsixPath, '--force'], {
      timeout: 20000,
    });
    return {
      ok: true,
      message: '已安装 AGY Hub IDE Bridge 伴侣扩展，无需重启整个 IDE。',
    };
  } catch (err: unknown) {
    return {
      ok: false,
      message: `安装 IDE Bridge 扩展失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export async function readLiveIdeBridgeWindows(homeDir = getHomeDir()): Promise<IdeBridgeWindow[]> {
  const dir = getIdeWindowsDir(homeDir);
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch {
    return [];
  }

  const now = Date.now();
  const live: IdeBridgeWindow[] = [];

  for (const name of entries) {
    if (!name.endsWith('.json')) continue;
    const full = path.join(dir, name);
    try {
      const raw = await fs.readFile(full, 'utf8');
      const item = JSON.parse(raw) as IdeBridgeWindow;
      const updatedMs = item.updatedAt ? Date.parse(item.updatedAt) : 0;
      const stale = !updatedMs || now - updatedMs > 30000 || !isProcessAlive(item.pid);
      if (stale) {
        await fs.unlink(full).catch(() => {});
        continue;
      }
      live.push(item);
    } catch {
      // Only remove unparseable files if they are not freshly being written
      try {
        const st = await fs.stat(full);
        if (now - st.mtimeMs > 5000) {
          await fs.unlink(full).catch(() => {});
        }
      } catch {
        // already gone
      }
    }
  }

  return live.sort((a, b) => a.pid - b.pid);
}

export async function getIdeBridgeStatus(homeDir = getHomeDir()): Promise<IdeBridgeStatus> {
  const [installed, windows] = await Promise.all([
    isIdeBridgeInstalled(),
    readLiveIdeBridgeWindows(homeDir),
  ]);
  return {
    extensionId: IDE_BRIDGE_EXT_ID,
    installed,
    connectedWindows: windows,
  };
}

/**
 * Triggers every Antigravity IDE window with AGY Hub Bridge active to execute
 * native `workbench.action.reloadWindow` in place (no app quit needed).
 */
export async function triggerIdeWindowsReload(
  options: {
    reason: string;
    targetDirs?: string[];
    homeDir?: string;
  }
): Promise<{ nonce: string; connectedWindowCount: number }> {
  const homeDir = options.homeDir ?? getHomeDir();
  const windows = await readLiveIdeBridgeWindows(homeDir);
  const nonce = crypto.randomUUID();
  const payload = {
    nonce,
    reason: options.reason,
    triggeredAt: new Date().toISOString(),
    ...(options.targetDirs && options.targetDirs.length > 0
      ? { targetDirs: options.targetDirs }
      : {}),
  };
  await atomicWriteFile(getReloadTriggerPath(homeDir), `${JSON.stringify(payload, null, 2)}\n`, 0o600);
  return { nonce, connectedWindowCount: windows.length };
}
