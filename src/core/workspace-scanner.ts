import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgyHubProcessInfo, DiscoveredWorkspace } from '../types.js';
import { isDirectory, normalizeDirPath } from './config.js';
import { parseJsoncObject } from './ide-settings.js';

export function getIdeUserDir(): string {
  if (process.env.AGY_IDE_USER_DIR) {
    return path.resolve(process.env.AGY_IDE_USER_DIR);
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Antigravity IDE', 'User');
  }
  return path.join(os.homedir(), '.config', 'Antigravity IDE', 'User');
}

export function uriToLocalPath(uriOrPath: string): string | null {
  if (!uriOrPath || typeof uriOrPath !== 'string') return null;
  const trimmed = uriOrPath.trim();
  if (trimmed.startsWith('file://')) {
    try {
      return normalizeDirPath(fileURLToPath(trimmed));
    } catch {
      return null;
    }
  }
  if (trimmed.startsWith('/')) {
    return normalizeDirPath(trimmed);
  }
  return null;
}

/**
 * Expands a VS Code / Antigravity `.code-workspace` file into its concrete local folder paths.
 */
async function expandCodeWorkspaceFile(wsFilePath: string): Promise<string[]> {
  try {
    const raw = await fs.readFile(wsFilePath, 'utf8');
    const obj = parseJsoncObject(raw);
    const folders = Array.isArray(obj.folders) ? obj.folders : [];
    const baseDir = path.dirname(wsFilePath);
    const out: string[] = [];
    for (const item of folders) {
      if (!item || typeof item !== 'object') continue;
      const folderPath = (item as Record<string, unknown>).path;
      const folderUri = (item as Record<string, unknown>).uri;
      if (typeof folderPath === 'string' && folderPath.trim()) {
        out.push(normalizeDirPath(path.resolve(baseDir, folderPath.trim())));
      } else if (typeof folderUri === 'string') {
        const local = uriToLocalPath(folderUri);
        if (local) out.push(local);
      }
    }
    return out;
  } catch {
    return [];
  }
}

async function resolveWorkspaceTarget(uriOrPath: string): Promise<string[]> {
  const local = uriToLocalPath(uriOrPath);
  if (!local) return [];
  if (local.endsWith('.code-workspace')) {
    return expandCodeWorkspaceFile(local);
  }
  return [local];
}

/**
 * Discovers workspace directories from:
 * 1. Currently running `agy --hub` processes' `--add-dir` flags
 * 2. Antigravity IDE's `globalStorage/storage.json` currently open windows
 * 3. Antigravity IDE's `workspaceStorage/<hash>/workspace.json` (recently active within 14 days)
 */
export async function discoverIdeWorkspaces(options: {
  processes: AgyHubProcessInfo[];
  managedDirs: string[];
  ignoredDirs: string[];
  ideUserDir?: string;
  recentDays?: number;
}): Promise<DiscoveredWorkspace[]> {
  const ideUserDir = options.ideUserDir ?? getIdeUserDir();
  const recentCutoffMs = Date.now() - (options.recentDays ?? 14) * 24 * 60 * 60 * 1000;

  const excluded = new Set<string>([
    ...options.managedDirs.map(normalizeDirPath),
    ...options.ignoredDirs.map(normalizeDirPath),
  ]);

  const found = new Map<string, DiscoveredWorkspace>();

  const recordCandidate = async (
    dirPath: string,
    source: DiscoveredWorkspace['source'],
    lastSeenAt: string | null
  ) => {
    const norm = normalizeDirPath(dirPath);
    if (excluded.has(norm)) return;
    if (!(await isDirectory(norm))) return;
    const prev = found.get(norm);
    // Priority: running-process > ide-storage > workspace-storage
    const rank = { 'running-process': 3, 'ide-storage': 2, 'workspace-storage': 1 };
    if (!prev || rank[source] > rank[prev.source]) {
      found.set(norm, { path: norm, source, lastSeenAt });
    }
  };

  // 1. Running processes' --add-dir
  for (const proc of options.processes) {
    for (const dir of proc.dirs) {
      await recordCandidate(dir, 'running-process', new Date().toISOString());
    }
  }

  // 2. globalStorage/storage.json -> windowsState.openedWindows / lastActiveWindow
  const storageJsonPath = path.join(ideUserDir, 'globalStorage', 'storage.json');
  try {
    const raw = await fs.readFile(storageJsonPath, 'utf8');
    const obj = JSON.parse(raw) as Record<string, unknown>;
    const windowsState = obj.windowsState as Record<string, unknown> | undefined;
    const windows: unknown[] = [];
    if (windowsState?.lastActiveWindow) windows.push(windowsState.lastActiveWindow);
    if (Array.isArray(windowsState?.openedWindows)) {
      windows.push(...windowsState.openedWindows);
    }
    for (const win of windows) {
      if (!win || typeof win !== 'object') continue;
      const w = win as Record<string, unknown>;
      if (typeof w.folder === 'string') {
        for (const p of await resolveWorkspaceTarget(w.folder)) {
          await recordCandidate(p, 'ide-storage', new Date().toISOString());
        }
      }
      const ws = w.workspace as Record<string, unknown> | undefined;
      if (ws && typeof ws.configPath === 'string') {
        for (const p of await resolveWorkspaceTarget(ws.configPath)) {
          await recordCandidate(p, 'ide-storage', new Date().toISOString());
        }
      }
    }
  } catch {
    // storage.json missing or unreadable; continue gracefully
  }

  // 3. workspaceStorage/*/workspace.json (only recent)
  const wsStorageDir = path.join(ideUserDir, 'workspaceStorage');
  try {
    const entries = await fs.readdir(wsStorageDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const entryDir = path.join(wsStorageDir, entry.name);
      const wsJsonPath = path.join(entryDir, 'workspace.json');
      const stateDbPath = path.join(entryDir, 'state.vscdb');
      try {
        const stat = await fs.stat(stateDbPath).catch(() => fs.stat(wsJsonPath));
        if (stat.mtimeMs < recentCutoffMs) continue;
        const raw = await fs.readFile(wsJsonPath, 'utf8');
        const obj = JSON.parse(raw) as Record<string, unknown>;
        const target =
          typeof obj.folder === 'string'
            ? obj.folder
            : typeof obj.workspace === 'string'
              ? obj.workspace
              : null;
        if (!target) continue;
        for (const p of await resolveWorkspaceTarget(target)) {
          await recordCandidate(p, 'workspace-storage', stat.mtime.toISOString());
        }
      } catch {
        continue;
      }
    }
  } catch {
    // workspaceStorage missing; ignore
  }

  return Array.from(found.values()).sort((a, b) => {
    const rank = { 'running-process': 3, 'ide-storage': 2, 'workspace-storage': 1 };
    if (rank[a.source] !== rank[b.source]) return rank[b.source] - rank[a.source];
    return (b.lastSeenAt ?? '').localeCompare(a.lastSeenAt ?? '');
  });
}
