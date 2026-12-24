import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  getDefaultConfig,
  loadConfig,
  maskServerUrl,
  redactSensitive,
  saveConfig,
  validatePort,
} from '../src/core/config.js';
import { AgyHubController } from '../src/core/controller.js';
import {
  applyIdeServerUrl,
  clearIdeServerUrl,
  readIdeSettingsStatus,
} from '../src/core/ide-settings.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-hub-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('config and sensitive redaction', () => {
  it('redacts bootstrap tokens, csrf tokens, and bearer tokens completely', () => {
    const raw =
      'Open http://localhost:4400/#t=superSecretToken123 --csrf_token=abc-def-999 "csrfToken":"tok_xyz" Bearer eyJhbGciOi.payload.sig';
    const clean = redactSensitive(raw);
    expect(clean).not.toContain('superSecretToken123');
    expect(clean).not.toContain('abc-def-999');
    expect(clean).not.toContain('tok_xyz');
    expect(clean).not.toContain('eyJhbGciOi');
    expect(clean).toContain('#t=<REDACTED>');
    expect(maskServerUrl('http://127.0.0.1:4400/#t=secret123')).toBe(
      'http://127.0.0.1:4400/#t=<REDACTED>'
    );
  });

  it('saves and reloads deduplicated config and rejects invalid ports', async () => {
    const home = await makeTempDir();
    const cfg = getDefaultConfig();
    cfg.port = 4455;
    cfg.dirs = ['/tmp/a/', '/tmp/a', '/tmp/b'];
    await saveConfig(cfg, home);

    const loaded = await loadConfig(home);
    expect(loaded.port).toBe(4455);
    expect(loaded.dirs).toEqual(['/tmp/a', '/tmp/b']);

    expect(() => validatePort(80)).toThrow(/Invalid port/);
    expect(() => validatePort(70000)).toThrow(/Invalid port/);
  });

  it('rejects adding a non-existent directory explicitly', async () => {
    const home = await makeTempDir();
    const ctrl = new AgyHubController(home);
    const res = await ctrl.addDir('/path/that/definitely/does/not/exist-agy-hub');
    expect(res.ok).toBe(false);
    expect(res.message).toContain('不存在');
  });
});

describe('IDE settings.json takeover and rollback', () => {
  it('supports JSONC comments, creates backup, applies loopback serverUrl, and rolls back cleanly', async () => {
    const dir = await makeTempDir();
    const settingsPath = path.join(dir, 'settings.json');
    await fs.writeFile(
      settingsPath,
      `{
  // user comment
  "editor.minimap.enabled": false,
  "antigravity.defaultGroupByNone": false,
}
`,
      'utf8'
    );

    await applyIdeServerUrl(settingsPath, 'http://127.0.0.1:4400/#t=secret-token-xyz');

    const status = await readIdeSettingsStatus(settingsPath, 4400);
    expect(status.takeoverActive).toBe(true);
    expect(status.pointsToManagedPort).toBe(true);
    expect(status.serverUrlMasked).toBe('http://127.0.0.1:4400/#t=<REDACTED>');
    expect(status.serverUrlMasked).not.toContain('secret-token-xyz');
    expect(status.defaultGroupByNone).toBe(false);

    // Backup must exist
    const backup = await fs.readFile(`${settingsPath}.agy-hub.bak`, 'utf8');
    expect(backup).toContain('// user comment');

    // Rollback must remove serverUrl while preserving other settings
    const cleared = await clearIdeServerUrl(settingsPath);
    expect(cleared.changed).toBe(true);

    const after = await readIdeSettingsStatus(settingsPath, 4400);
    expect(after.takeoverActive).toBe(false);
    expect(after.serverUrlMasked).toBeNull();
    expect(after.defaultGroupByNone).toBe(false);
  });

  it('refuses non-loopback serverUrl and never overwrites malformed settings.json', async () => {
    const dir = await makeTempDir();
    const settingsPath = path.join(dir, 'settings.json');
    await fs.writeFile(settingsPath, '{ broken json', 'utf8');

    const status = await readIdeSettingsStatus(settingsPath, 4400);
    expect(status.parseError).toBeTruthy();

    await expect(
      applyIdeServerUrl(settingsPath, 'http://192.168.1.10:4400/#t=abc')
    ).rejects.toThrow(/non-loopback/);

    await expect(
      applyIdeServerUrl(settingsPath, 'http://127.0.0.1:4400/#t=abc')
    ).rejects.toThrow(/Cannot safely update/);

    // Original file content must remain intact
    expect(await fs.readFile(settingsPath, 'utf8')).toBe('{ broken json');
  });
});
