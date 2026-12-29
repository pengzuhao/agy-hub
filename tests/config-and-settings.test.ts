import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  LAUNCHD_LABEL,
  atomicWriteFile,
  getDefaultConfig,
  getLaunchdLabel,
  isCustomLaunchdLabel,
  isIsolatedDataHome,
  loadConfig,
  maskServerUrl,
  parseLogLinesOption,
  redactSensitive,
  saveConfig,
  saveRuntimeState,
  validatePort,
} from '../src/core/config.js';
import { AgyHubController } from '../src/core/controller.js';
import {
  applyIdeDefaultGroupByNone,
  applyIdeServerUrl,
  clearIdeServerUrl,
  parseJsoncObject,
  readIdeSettingsStatus,
} from '../src/core/ide-settings.js';
import { createAgyHubMcpServer } from '../src/mcp/server.js';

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
  it('redacts bootstrap tokens, csrf tokens, JSON header tokens, query tokens, and bearer tokens completely', () => {
    const raw =
      'Open http://localhost:4400/#t=superSecretToken123 http://127.0.0.1:4400/?t=queryTok1&access_token=queryTok2 --csrf_token=abc-def-999 --csrf-token=hyph-888 ANTIGRAVITY_SERVER_CSRF_TOKEN=envTok777 {"x-codeium-csrf-token": "hdrTok444", "csrfToken":"tok_xyz", "api_key":"key_555"} Bearer eyJhbGciOi.payload.sig safeField=visible';
    const clean = redactSensitive(raw);
    expect(clean).not.toContain('superSecretToken123');
    expect(clean).not.toContain('queryTok1');
    expect(clean).not.toContain('queryTok2');
    expect(clean).not.toContain('abc-def-999');
    expect(clean).not.toContain('hyph-888');
    expect(clean).not.toContain('envTok777');
    expect(clean).not.toContain('hdrTok444');
    expect(clean).not.toContain('tok_xyz');
    expect(clean).not.toContain('key_555');
    expect(clean).not.toContain('eyJhbGciOi');
    expect(clean).toContain('#t=<REDACTED>');
    expect(clean).toContain('safeField=visible');
    expect(maskServerUrl('http://127.0.0.1:4400/#t=secret123')).toBe(
      'http://127.0.0.1:4400/#t=<REDACTED>'
    );
  });

  it('handles concurrent atomicWriteFile calls without ENOENT or orphan tmp files', async () => {
    const dir = await makeTempDir();
    const target = path.join(dir, 'state.json');

    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        atomicWriteFile(target, JSON.stringify({ seq: i }), 0o600)
      )
    );

    const parsed = JSON.parse(await fs.readFile(target, 'utf8')) as { seq: number };
    expect(typeof parsed.seq).toBe('number');
    const files = await fs.readdir(dir);
    expect(files).toEqual(['state.json']);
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

  it('rejects adding, removing, adopting, or ignoring empty/whitespace paths and clamps NaN log lines', async () => {
    const home = await makeTempDir();
    const ctrl = new AgyHubController(home);
    const res = await ctrl.addDir('/path/that/definitely/does/not/exist-agy-hub');
    expect(res.ok).toBe(false);
    expect(res.message).toContain('不存在');

    // Empty paths must NEVER resolve to process.cwd()
    const rmEmpty = await ctrl.removeDir('   ');
    expect(rmEmpty.ok).toBe(false);
    expect(rmEmpty.message).toContain('不能为空');

    const ignoreEmpty = await ctrl.ignoreDiscoveredDir('');
    expect(ignoreEmpty.ok).toBe(false);
    expect(ignoreEmpty.message).toContain('不能为空');

    const adoptEmpty = await ctrl.adoptDiscoveredDirs(['', '   '], false);
    expect(adoptEmpty.ok).toBe(false);

    // Log reading with NaN must fall back to default limit (200), never returning unbounded lines
    const logDir = path.join(home, 'logs');
    await fs.mkdir(logDir, { recursive: true });
    const manyLines = Array.from({ length: 250 }, (_, i) => `2026-01-01T00:00:00Z [INFO] line ${i}`).join('\n');
    await fs.writeFile(path.join(logDir, 'agy-hub.log'), `${manyLines}\n`, 'utf8');
    const logs = await ctrl.readLogs(Number.NaN);
    expect(logs.totalLines).toBe(250);
    expect(logs.lines).toHaveLength(200);
  });

  it('strictly validates CLI --lines option and rejects non-numeric/negative/out-of-range values', () => {
    expect(parseLogLinesOption('10')).toBe(10);
    expect(parseLogLinesOption('120')).toBe(120);
    expect(parseLogLinesOption('1000')).toBe(1000);
    expect(parseLogLinesOption(' 50 ')).toBe(50);

    for (const bad of ['abc', '-5', '0', '9', '1001', '12.5', '10abc', '', '   ']) {
      expect(() => parseLogLinesOption(bad)).toThrow(/Invalid --lines value/);
    }
  });

  it('supports AGY_HUB_LAUNCHD_LABEL override and distinguishes isolated AGY_HUB_HOME in status', async () => {
    const prevLabel = process.env.AGY_HUB_LAUNCHD_LABEL;
    try {
      delete process.env.AGY_HUB_LAUNCHD_LABEL;
      expect(getLaunchdLabel()).toBe(LAUNCHD_LABEL);
      expect(isCustomLaunchdLabel()).toBe(false);

      process.env.AGY_HUB_LAUNCHD_LABEL = 'com.test.agy-hub-sandbox';
      expect(getLaunchdLabel()).toBe('com.test.agy-hub-sandbox');
      expect(isCustomLaunchdLabel()).toBe(true);

      // Invalid label with spaces/slashes falls back safely
      process.env.AGY_HUB_LAUNCHD_LABEL = 'bad label/../../x';
      expect(getLaunchdLabel()).toBe(LAUNCHD_LABEL);

      const home = await makeTempDir();
      process.env.AGY_HUB_LAUNCHD_LABEL = 'com.test.agy-hub-sandbox';
      await saveRuntimeState(
        {
          supervisorPid: null,
          hubPid: null,
          port: 4400,
          startedAt: new Date().toISOString(),
          hubStartedAt: null,
          agyVersion: null,
          serverVersion: null,
          runningBinaryInode: null,
          activeDirs: [],
          healthy: false,
          lastHealthCheckAt: null,
          lastError: null,
          activeRunningConversations: null,
          pendingAutoAdoptDirs: [],
          notificationGuardPatched: false,
          updatedAt: new Date().toISOString(),
        },
        home
      );
      expect(isIsolatedDataHome(home)).toBe(true);
      const ctrl = new AgyHubController(home);
      const status = await ctrl.getStatus();
      expect(status.launchd.label).toBe('com.test.agy-hub-sandbox');
      expect(status.launchd.isCustomLabel).toBe(true);
      expect(status.launchd.isIsolatedHome).toBe(true);
      expect(status.launchd.dataHomeDir).toBe(home);
      expect(status.notificationGuardPatched).toBe(false);

      const pollRes = await ctrl.updateSettings({ pollIntervalSec: 45 });
      expect(pollRes.ok).toBe(true);
      expect(pollRes.status?.config.pollIntervalSec).toBe(45);
    } finally {
      if (prevLabel === undefined) delete process.env.AGY_HUB_LAUNCHD_LABEL;
      else process.env.AGY_HUB_LAUNCHD_LABEL = prevLabel;
    }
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

  it('preserves string literals containing ",}" or ",]" and UTF-8 BOM in JSONC settings.json', async () => {
    const dir = await makeTempDir();
    const settingsPath = path.join(dir, 'settings.json');
    const sampleJsonc = `\uFEFF{
  // comment with ,}
  "editor.wordSeparators": "\`~!@#$%^&*()-=+[{]}\\\\|;:'\\",.<>/?",
  "custom.pattern": "a,}",
  "custom.arrayLiteral": "[1,2,]",
  "nested": [1, 2,],
}
`;
    const parsed = parseJsoncObject(sampleJsonc);
    expect(parsed['custom.pattern']).toBe('a,}');
    expect(parsed['custom.arrayLiteral']).toBe('[1,2,]');
    expect(parsed.nested).toEqual([1, 2]);

    await fs.writeFile(settingsPath, sampleJsonc, 'utf8');
    await applyIdeServerUrl(settingsPath, 'http://127.0.0.1:4400');

    const saved = JSON.parse(await fs.readFile(settingsPath, 'utf8')) as Record<string, unknown>;
    expect(saved['custom.pattern']).toBe('a,}');
    expect(saved['custom.arrayLiteral']).toBe('[1,2,]');
    expect(saved['antigravity.serverUrl']).toBe('http://127.0.0.1:4400');
  });

  it('refuses non-loopback host, unsupported protocol, embedded credentials, and never overwrites malformed settings.json', async () => {
    const dir = await makeTempDir();
    const settingsPath = path.join(dir, 'settings.json');
    await fs.writeFile(settingsPath, '{ broken json', 'utf8');

    const status = await readIdeSettingsStatus(settingsPath, 4400);
    expect(status.parseError).toBeTruthy();

    await expect(
      applyIdeServerUrl(settingsPath, 'http://192.168.1.10:4400/#t=abc')
    ).rejects.toThrow(/non-loopback/);

    await expect(
      applyIdeServerUrl(settingsPath, 'http://[::2]:4400')
    ).rejects.toThrow(/non-loopback/);

    await expect(
      applyIdeServerUrl(settingsPath, 'file://localhost/etc/passwd')
    ).rejects.toThrow(/unsupported serverUrl protocol/);

    await expect(
      applyIdeServerUrl(settingsPath, 'javascript://127.0.0.1/alert(1)')
    ).rejects.toThrow(/unsupported serverUrl protocol/);

    await expect(
      applyIdeServerUrl(settingsPath, 'http://user:pass@127.0.0.1:4400')
    ).rejects.toThrow(/embedded credentials/);

    await expect(
      applyIdeServerUrl(settingsPath, 'http://127.0.0.1:4400/#t=abc')
    ).rejects.toThrow(/Cannot safely update/);

    // Original file content must remain intact
    expect(await fs.readFile(settingsPath, 'utf8')).toBe('{ broken json');

    // Controller updateSettings(takeoverIde=false) surfaces malformed settings gracefully instead of throwing
    const home = await makeTempDir();
    const cfg = getDefaultConfig();
    cfg.ideSettingsPath = settingsPath;
    cfg.takeoverIde = true;
    await saveConfig(cfg, home);
    const ctrl = new AgyHubController(home);
    const updateRes = await ctrl.updateSettings({ takeoverIde: false });
    expect(updateRes.ok).toBe(false);
    expect(updateRes.message).toContain('清理 IDE settings.json 失败');
  });

  it('accepts IPv6 loopback http://[::1]:4400 in applyIdeServerUrl and readIdeSettingsStatus', async () => {
    const dir = await makeTempDir();
    const settingsPath = path.join(dir, 'settings.json');
    await fs.writeFile(settingsPath, '{}\n', 'utf8');

    await applyIdeServerUrl(settingsPath, 'http://[::1]:4400');

    const status = await readIdeSettingsStatus(settingsPath, 4400);
    expect(status.takeoverActive).toBe(true);
    expect(status.pointsToManagedPort).toBe(true);
    expect(status.serverUrlMasked).toBe('http://[::1]:4400');

    const otherPortStatus = await readIdeSettingsStatus(settingsPath, 5500);
    expect(otherPortStatus.pointsToManagedPort).toBe(false);

    const saved = JSON.parse(await fs.readFile(settingsPath, 'utf8')) as Record<string, unknown>;
    expect(saved['antigravity.serverUrl']).toBe('http://[::1]:4400');
  });

  it('aborts settings.json writes when creating .agy-hub.bak fails', async () => {
    const dir = await makeTempDir();
    const settingsPath = path.join(dir, 'settings.json');
    const original = JSON.stringify({ 'antigravity.serverUrl': 'http://127.0.0.1:4400' });
    await fs.writeFile(settingsPath, original, 'utf8');

    const spy = vi.spyOn(fs, 'copyFile').mockRejectedValue(new Error('ENOSPC: disk full'));
    try {
      await expect(applyIdeServerUrl(settingsPath, 'http://127.0.0.1:4401')).rejects.toThrow(
        /Failed to back up/
      );
      await expect(applyIdeDefaultGroupByNone(settingsPath, false)).rejects.toThrow(
        /Failed to back up/
      );
      await expect(clearIdeServerUrl(settingsPath)).rejects.toThrow(/Failed to back up/);
      expect(await fs.readFile(settingsPath, 'utf8')).toBe(original);
    } finally {
      spy.mockRestore();
    }
  });

  it('redacts sensitive #t= tokens in malformed JSONC parseError, updateSettings error, and MCP errorResult', async () => {
    const dir = await makeTempDir();
    const settingsPath = path.join(dir, 'settings.json');
    const brokenWithToken = '#t=settingsSecret123 { broken';
    await fs.writeFile(settingsPath, brokenWithToken, 'utf8');

    const status = await readIdeSettingsStatus(settingsPath, 4400);
    expect(status.parseError).toBeTruthy();
    expect(status.parseError).not.toContain('settingsSecret123');
    expect(status.parseError).toContain('<REDACTED>');

    const home = await makeTempDir();
    const cfg = getDefaultConfig();
    cfg.ideSettingsPath = settingsPath;
    cfg.takeoverIde = true;
    await saveConfig(cfg, home);
    const ctrl = new AgyHubController(home);
    const updateRes = await ctrl.updateSettings({ takeoverIde: false });
    expect(updateRes.ok).toBe(false);
    expect(updateRes.message).toContain('清理 IDE settings.json 失败');
    expect(updateRes.message).not.toContain('settingsSecret123');
    expect(updateRes.message).toContain('<REDACTED>');

    // Verify MCP server errorResult redacts tokens end-to-end
    const server = createAgyHubMcpServer(home);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '0.0.1' });
    const spy = vi
      .spyOn(AgyHubController.prototype, 'getStatus')
      .mockRejectedValueOnce(new Error('boom http://127.0.0.1:4400/#t=mcpSecret999'));
    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      const callRes = await client.callTool({ name: 'hub_status', arguments: {} });
      expect(callRes.isError).toBe(true);
      const serialized = JSON.stringify(callRes);
      expect(serialized).not.toContain('mcpSecret999');
      expect(serialized).toContain('#t=<REDACTED>');
    } finally {
      spy.mockRestore();
      await client.close();
      await server.close();
    }
  });
});
