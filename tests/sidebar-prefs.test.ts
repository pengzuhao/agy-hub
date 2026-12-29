import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getDefaultConfig } from '../src/core/config.js';
import {
  applyIsolationToStorageBucket,
  applySidebarIsolation,
  readSidebarIsolationStatus,
} from '../src/core/sidebar-prefs.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-hub-sidebar-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('sidebar workspace isolation defaults & lossless persistence', () => {
  it('defaults to single shared hub + workspace isolation enabled', () => {
    const def = getDefaultConfig();
    expect(def.port).toBe(4400);
    expect(def.takeoverIde).toBe(true);
    expect(def.autoAdoptOnIdle).toBe(false);
    expect(def.isolateByWorkspace).toBe(true);
  });

  it('preserves existing filters (scheduled, plugins) when toggling current_workspace', () => {
    const initial = {
      projectsGroupBy: 'none',
      projectsFilterBy: '["scheduled","plugins"]',
      sidebarWidth: '298',
    };

    const enabled = applyIsolationToStorageBucket(initial, true);
    expect(enabled.projectsGroupBy).toBe('project');
    expect(JSON.parse(String(enabled.projectsFilterBy))).toEqual([
      'scheduled',
      'plugins',
      'current_workspace',
    ]);
    expect(enabled.sidebarWidth).toBe('298');

    const disabled = applyIsolationToStorageBucket(enabled, false);
    expect(JSON.parse(String(disabled.projectsFilterBy))).toEqual(['scheduled', 'plugins']);
    expect(disabled.sidebarWidth).toBe('298');
  });

  it('reads and updates sqlite state.vscdb + settings.json safely and rejects missing db explicitly', async () => {
    const dir = await makeTempDir();
    const settingsPath = path.join(dir, 'settings.json');
    const dbPath = path.join(dir, 'state.vscdb');

    const originalSettings = JSON.stringify({ 'editor.minimap.enabled': false });
    await fs.writeFile(settingsPath, originalSettings, 'utf8');

    // Negative path: missing state.vscdb returns explicit error and leaves settings.json untouched
    const missing = await applySidebarIsolation({
      enabled: true,
      ideSettingsPath: settingsPath,
      stateDbPath: dbPath,
    });
    expect(missing.ok).toBe(false);
    expect(missing.error).toContain('state.vscdb');
    expect(await fs.readFile(settingsPath, 'utf8')).toBe(originalSettings);

    // Create realistic state.vscdb with ItemTable
    execFileSync('python3', [
      '-c',
      `
import sqlite3, json, sys
conn = sqlite3.connect(sys.argv[1])
conn.execute("CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)")
payload = {
  "antigravity-storage": {
    "projectsGroupBy": "none",
    "projectsFilterBy": '["scheduled","plugins"]',
    "sidebarWidth": "298"
  }
}
conn.execute("INSERT INTO ItemTable (key, value) VALUES (?, ?)", ("google.google-antigravity", json.dumps(payload)))
conn.commit()
conn.close()
`,
      dbPath,
    ]);

    const before = await readSidebarIsolationStatus({
      ideSettingsPath: settingsPath,
      managedPort: 4400,
      stateDbPath: dbPath,
    });
    expect(before.isolated).toBe(false);
    expect(before.groupBy).toBe('none');

    const applied = await applySidebarIsolation({
      enabled: true,
      ideSettingsPath: settingsPath,
      stateDbPath: dbPath,
    });
    expect(applied.ok).toBe(true);

    const after = await readSidebarIsolationStatus({
      ideSettingsPath: settingsPath,
      managedPort: 4400,
      stateDbPath: dbPath,
    });
    expect(after.isolated).toBe(true);
    expect(after.groupBy).toBe('project');
    expect(after.currentWorkspaceFilter).toBe(true);
    expect(after.filters).toEqual(['scheduled', 'plugins', 'current_workspace']);
    expect(after.defaultGroupByNone).toBe(false);

    // Disable isolation atomically and verify unrelated bucket keys (sidebarWidth) & filters remain intact
    const disabledRes = await applySidebarIsolation({
      enabled: false,
      ideSettingsPath: settingsPath,
      stateDbPath: dbPath,
    });
    expect(disabledRes.ok).toBe(true);
    const afterDisable = await readSidebarIsolationStatus({
      ideSettingsPath: settingsPath,
      managedPort: 4400,
      stateDbPath: dbPath,
    });
    expect(afterDisable.isolated).toBe(false);
    expect(afterDisable.currentWorkspaceFilter).toBe(false);
    expect(afterDisable.filters).toEqual(['scheduled', 'plugins']);

    const rawRowAfter = execFileSync(
      'sqlite3',
      ['-readonly', dbPath, "SELECT value FROM ItemTable WHERE key = 'google.google-antigravity';"],
      { encoding: 'utf8' }
    ).trim();
    const parsedAfter = JSON.parse(rawRowAfter) as {
      'antigravity-storage': Record<string, unknown>;
    };
    expect(parsedAfter['antigravity-storage'].sidebarWidth).toBe('298');
  });

  it('maintains exact parity between TS applyIsolationToStorageBucket and real sqlite3 writer across edge cases', async () => {
    const cases: Array<{ name: string; initialRow: Record<string, unknown> | null; enabled: boolean }> = [
      { name: 'empty db row enable', initialRow: null, enabled: true },
      { name: 'empty db row disable', initialRow: null, enabled: false },
      {
        name: 'corrupt projectsFilterBy json',
        initialRow: {
          'antigravity-storage': {
            projectsGroupBy: 'none',
            projectsFilterBy: '{not-valid-json',
            sidebarWidth: '320',
          },
          otherRootKey: 'keep-me',
        },
        enabled: true,
      },
      {
        name: 'custom filters preserved on disable',
        initialRow: {
          'antigravity-storage': {
            projectsGroupBy: 'project',
            projectsFilterBy: '["scheduled","plugins","starred","current_workspace"]',
          },
        },
        enabled: false,
      },
      {
        name: 'idempotent double enable',
        initialRow: {
          'antigravity-storage': {
            projectsGroupBy: 'project',
            projectsFilterBy: '["scheduled","current_workspace"]',
          },
        },
        enabled: true,
      },
    ];

    for (const tc of cases) {
      const dir = await makeTempDir();
      const settingsPath = path.join(dir, 'settings.json');
      const dbPath = path.join(dir, 'state.vscdb');
      await fs.writeFile(settingsPath, '{}', 'utf8');

      execFileSync('python3', [
        '-c',
        `
import sqlite3, json, sys
conn = sqlite3.connect(sys.argv[1])
conn.execute("CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)")
if sys.argv[2] != "NONE":
    conn.execute("INSERT INTO ItemTable (key, value) VALUES (?, ?)", ("google.google-antigravity", sys.argv[2]))
conn.commit()
conn.close()
`,
        dbPath,
        tc.initialRow === null ? 'NONE' : JSON.stringify(tc.initialRow),
      ]);

      const prevBucket =
        tc.initialRow &&
        typeof tc.initialRow['antigravity-storage'] === 'object' &&
        tc.initialRow['antigravity-storage'] !== null
          ? (tc.initialRow['antigravity-storage'] as Record<string, unknown>)
          : {};
      const expectedBucket = applyIsolationToStorageBucket(prevBucket, tc.enabled);

      const applied = await applySidebarIsolation({
        enabled: tc.enabled,
        ideSettingsPath: settingsPath,
        stateDbPath: dbPath,
      });
      expect(applied.ok, tc.name).toBe(true);

      const rawAfter = execFileSync(
        'sqlite3',
        ['-readonly', dbPath, "SELECT value FROM ItemTable WHERE key = 'google.google-antigravity';"],
        { encoding: 'utf8' }
      ).trim();
      const parsedAfter = JSON.parse(rawAfter) as Record<string, unknown>;
      expect(parsedAfter['antigravity-storage'], tc.name).toEqual(expectedBucket);
      if (tc.initialRow?.otherRootKey) {
        expect(parsedAfter.otherRootKey, tc.name).toBe('keep-me');
      }
    }
  });

  it('aborts applySidebarIsolation without touching settings.json or state.vscdb when backup copy fails', async () => {
    const dir = await makeTempDir();
    const settingsPath = path.join(dir, 'settings.json');
    const dbPath = path.join(dir, 'state.vscdb');

    const originalSettings = JSON.stringify({ 'editor.minimap.enabled': false });
    await fs.writeFile(settingsPath, originalSettings, 'utf8');

    execFileSync('python3', [
      '-c',
      `
import sqlite3, json, sys
conn = sqlite3.connect(sys.argv[1])
conn.execute("CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)")
payload = {
  "antigravity-storage": {
    "projectsGroupBy": "none",
    "projectsFilterBy": '["scheduled","plugins"]'
  }
}
conn.execute("INSERT INTO ItemTable (key, value) VALUES (?, ?)", ("google.google-antigravity", json.dumps(payload)))
conn.commit()
conn.close()
`,
      dbPath,
    ]);

    const spy = vi
      .spyOn(fs, 'copyFile')
      .mockRejectedValueOnce(new Error('EACCES: copy failed http://127.0.0.1:4400/#t=bakSecret777'));
    try {
      const res = await applySidebarIsolation({
        enabled: true,
        ideSettingsPath: settingsPath,
        stateDbPath: dbPath,
      });
      expect(res.ok).toBe(false);
      expect(res.error).toContain('备份 state.vscdb 失败');
      expect(res.error).not.toContain('bakSecret777');
      expect(await fs.readFile(settingsPath, 'utf8')).toBe(originalSettings);

      const status = await readSidebarIsolationStatus({
        ideSettingsPath: settingsPath,
        managedPort: 4400,
        stateDbPath: dbPath,
      });
      expect(status.isolated).toBe(false);
      expect(status.groupBy).toBe('none');
    } finally {
      spy.mockRestore();
    }
  });
});
