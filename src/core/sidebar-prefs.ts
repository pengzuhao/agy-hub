import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { SidebarIsolationStatus } from '../types.js';
import { pathExists, redactSensitive } from './config.js';
import { applyIdeDefaultGroupByNone, readIdeSettingsStatus } from './ide-settings.js';
import { getIdeUserDir } from './workspace-scanner.js';

const execFileAsync = promisify(execFile);

const STORAGE_ROW_KEY = 'google.google-antigravity';
const STORAGE_BUCKET_KEY = 'antigravity-storage';
const GROUP_BY_KEY = 'projectsGroupBy';
const FILTER_BY_KEY = 'projectsFilterBy';
const CURRENT_WORKSPACE_FILTER = 'current_workspace';
const DEFAULT_FILTERS = ['scheduled', 'plugins'];

export function getIdeGlobalStateDbPath(ideUserDir = getIdeUserDir()): string {
  if (process.env.AGY_IDE_STATE_DB_PATH) {
    return path.resolve(process.env.AGY_IDE_STATE_DB_PATH);
  }
  return path.join(ideUserDir, 'globalStorage', 'state.vscdb');
}

/**
 * Pure helper: computes updated antigravity-storage fields without clobbering
 * unrelated keys or existing filter entries (like "scheduled" and "plugins").
 */
export function applyIsolationToStorageBucket(
  bucket: Record<string, unknown>,
  enabled: boolean
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...bucket };

  let filters: string[] = [...DEFAULT_FILTERS];
  const rawFilter = next[FILTER_BY_KEY];
  if (typeof rawFilter === 'string' && rawFilter.trim()) {
    try {
      const parsed = JSON.parse(rawFilter) as unknown;
      if (Array.isArray(parsed)) {
        filters = parsed.filter((x): x is string => typeof x === 'string' && x.length > 0);
      }
    } catch {
      filters = [...DEFAULT_FILTERS];
    }
  }

  if (enabled) {
    if (!filters.includes(CURRENT_WORKSPACE_FILTER)) {
      filters.push(CURRENT_WORKSPACE_FILTER);
    }
    next[GROUP_BY_KEY] = 'project';
  } else {
    filters = filters.filter((f) => f !== CURRENT_WORKSPACE_FILTER);
  }

  next[FILTER_BY_KEY] = JSON.stringify(filters);
  return next;
}

export function parseSidebarBucket(bucket: Record<string, unknown>): {
  groupBy: string | null;
  filters: string[];
} {
  const groupBy = typeof bucket[GROUP_BY_KEY] === 'string' ? bucket[GROUP_BY_KEY] : null;
  let filters: string[] = [];
  const rawFilter = bucket[FILTER_BY_KEY];
  if (typeof rawFilter === 'string' && rawFilter.trim()) {
    try {
      const parsed = JSON.parse(rawFilter) as unknown;
      if (Array.isArray(parsed)) {
        filters = parsed.filter((x): x is string => typeof x === 'string');
      }
    } catch {
      filters = [];
    }
  }
  return { groupBy, filters };
}

async function readGlobalStorageRow(dbPath: string): Promise<string | null> {
  const { stdout } = await execFileAsync(
    'sqlite3',
    [
      '-readonly',
      '-cmd',
      '.timeout 3000',
      dbPath,
      `SELECT value FROM ItemTable WHERE key = '${STORAGE_ROW_KEY}';`,
    ],
    { timeout: 5000, maxBuffer: 4 * 1024 * 1024 }
  );
  const trimmed = stdout.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Atomically reads, transforms, and updates the `google.google-antigravity` ItemTable row
 * inside a single `BEGIN IMMEDIATE` transaction so concurrent IDE writes to unrelated keys
 * are never clobbered. Schema constants are passed from TS (single source of truth) and
 * parity against `applyIsolationToStorageBucket()` is verified by integration tests.
 */
async function updateSidebarIsolationAtomic(dbPath: string, enabled: boolean): Promise<void> {
  const spec = JSON.stringify({
    rowKey: STORAGE_ROW_KEY,
    bucketKey: STORAGE_BUCKET_KEY,
    groupByKey: GROUP_BY_KEY,
    filterByKey: FILTER_BY_KEY,
    currentWorkspaceFilter: CURRENT_WORKSPACE_FILTER,
    defaultFilters: DEFAULT_FILTERS,
    enabled,
  });
  const script = `
import json, sqlite3, sys
db_path = sys.argv[1]
spec = json.loads(sys.argv[2])

conn = sqlite3.connect(db_path, timeout=5.0)
try:
    conn.execute("PRAGMA busy_timeout = 5000")
    conn.execute("BEGIN IMMEDIATE")
    cur = conn.execute("SELECT value FROM ItemTable WHERE key = ?", (spec["rowKey"],))
    row = cur.fetchone()
    root = {}
    if row and row[0] is not None:
        raw = row[0].decode("utf-8") if isinstance(row[0], (bytes, bytearray)) else str(row[0])
        if raw.strip():
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                root = parsed

    prev_bucket = root.get(spec["bucketKey"])
    bucket = dict(prev_bucket) if isinstance(prev_bucket, dict) else {}

    filters = list(spec["defaultFilters"])
    raw_filter = bucket.get(spec["filterByKey"])
    if isinstance(raw_filter, str) and raw_filter.strip():
        try:
            parsed_filters = json.loads(raw_filter)
            if isinstance(parsed_filters, list):
                filters = [x for x in parsed_filters if isinstance(x, str) and len(x) > 0]
        except Exception:
            filters = list(spec["defaultFilters"])

    cw = spec["currentWorkspaceFilter"]
    if spec["enabled"]:
        if cw not in filters:
            filters.append(cw)
        bucket[spec["groupByKey"]] = "project"
    else:
        filters = [f for f in filters if f != cw]

    bucket[spec["filterByKey"]] = json.dumps(filters, separators=(",", ":"))
    root[spec["bucketKey"]] = bucket
    serialized = json.dumps(root, separators=(",", ":"))

    upd = conn.execute("UPDATE ItemTable SET value = ? WHERE key = ?", (serialized, spec["rowKey"]))
    if upd.rowcount == 0:
        conn.execute("INSERT INTO ItemTable (key, value) VALUES (?, ?)", (spec["rowKey"], serialized))
    conn.commit()
finally:
    conn.close()
`;
  await execFileAsync('python3', ['-c', script, dbPath, spec], { timeout: 8000 });
}

export async function readSidebarIsolationStatus(options: {
  ideSettingsPath: string;
  managedPort: number;
  stateDbPath?: string;
}): Promise<SidebarIsolationStatus> {
  const dbPath = options.stateDbPath ?? getIdeGlobalStateDbPath();
  const ideSettings = await readIdeSettingsStatus(options.ideSettingsPath, options.managedPort);

  if (!(await pathExists(dbPath))) {
    return {
      stateDbPath: dbPath,
      exists: false,
      groupBy: null,
      filters: [],
      currentWorkspaceFilter: false,
      defaultGroupByNone: ideSettings.defaultGroupByNone,
      isolated: false,
      error: null,
    };
  }

  try {
    const rawRow = await readGlobalStorageRow(dbPath);
    if (!rawRow) {
      return {
        stateDbPath: dbPath,
        exists: true,
        groupBy: null,
        filters: [],
        currentWorkspaceFilter: false,
        defaultGroupByNone: ideSettings.defaultGroupByNone,
        isolated: false,
        error: null,
      };
    }

    const parsed = JSON.parse(rawRow) as Record<string, unknown>;
    const bucket =
      parsed[STORAGE_BUCKET_KEY] &&
      typeof parsed[STORAGE_BUCKET_KEY] === 'object' &&
      !Array.isArray(parsed[STORAGE_BUCKET_KEY])
        ? (parsed[STORAGE_BUCKET_KEY] as Record<string, unknown>)
        : {};

    const { groupBy, filters } = parseSidebarBucket(bucket);
    const currentWorkspaceFilter = filters.includes(CURRENT_WORKSPACE_FILTER);
    const isolated = groupBy === 'project' && currentWorkspaceFilter;

    return {
      stateDbPath: dbPath,
      exists: true,
      groupBy,
      filters,
      currentWorkspaceFilter,
      defaultGroupByNone: ideSettings.defaultGroupByNone,
      isolated,
      error: null,
    };
  } catch (err: unknown) {
    return {
      stateDbPath: dbPath,
      exists: true,
      groupBy: null,
      filters: [],
      currentWorkspaceFilter: false,
      defaultGroupByNone: ideSettings.defaultGroupByNone,
      isolated: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Safely updates Antigravity IDE sidebar preferences so each window isolates its
 * conversation list to the active workspace (group by Project + Current workspace filter),
 * while preserving all unrelated storage keys and filter toggles.
 */
export async function applySidebarIsolation(options: {
  enabled: boolean;
  ideSettingsPath: string;
  stateDbPath?: string;
}): Promise<{ ok: boolean; error: string | null }> {
  const dbPath = options.stateDbPath ?? getIdeGlobalStateDbPath();

  // 1. Verify state.vscdb exists before mutating settings.json
  if (!(await pathExists(dbPath))) {
    return {
      ok: false,
      error: `未找到 Antigravity IDE state.vscdb：${dbPath}`,
    };
  }

  // 2. Backup state.vscdb once before first modification; abort on failure
  const backupPath = `${dbPath}.agy-hub.bak`;
  if (!(await pathExists(backupPath))) {
    try {
      await fs.copyFile(dbPath, backupPath);
    } catch (err: unknown) {
      return {
        ok: false,
        error: redactSensitive(
          `备份 state.vscdb 失败（${backupPath}）：${err instanceof Error ? err.message : String(err)}`
        ),
      };
    }
  }

  // 3. Ensure defaultGroupByNone=false in settings.json when enabling isolation
  try {
    if (options.enabled) {
      await applyIdeDefaultGroupByNone(options.ideSettingsPath, false);
    }
    await updateSidebarIsolationAtomic(dbPath, options.enabled);
    return { ok: true, error: null };
  } catch (err: unknown) {
    return {
      ok: false,
      error: redactSensitive(err instanceof Error ? err.message : String(err)),
    };
  }
}
