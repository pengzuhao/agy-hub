import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LaunchdStatus } from '../src/types.js';

const mockLaunchdState = vi.hoisted(() => ({
  status: {
    label: 'com.local.agy-hub',
    plistPath: '/tmp/fake-launchd.plist',
    installed: false,
    loaded: false,
    pid: null,
    detail: 'not installed',
  } as LaunchdStatus,
  stopCalls: [] as Array<boolean | undefined>,
  installCalls: 0,
  restartCalls: 0,
}));

vi.mock('../src/core/launchd.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/launchd.js')>();
  return {
    ...actual,
    getLaunchdStatus: vi.fn(async () => mockLaunchdState.status),
    installAndStartLaunchAgent: vi.fn(async () => {
      mockLaunchdState.installCalls += 1;
    }),
    restartLaunchAgent: vi.fn(async () => {
      mockLaunchdState.restartCalls += 1;
    }),
    stopLaunchAgent: vi.fn(async (removePlist?: boolean) => {
      mockLaunchdState.stopCalls.push(removePlist);
    }),
  };
});

import { getDefaultConfig, saveConfig } from '../src/core/config.js';
import { AgyHubController } from '../src/core/controller.js';
import { getReloadTriggerPath } from '../src/core/ide-bridge.js';
import { readIdeSettingsStatus } from '../src/core/ide-settings.js';
import { readLaunchAgentEnvVar, renderLaunchAgentPlist } from '../src/core/launchd.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-hub-ctrl-'));
  tempDirs.push(dir);
  return dir;
}

const origEnv = {
  AGY_IDE_USER_DIR: process.env.AGY_IDE_USER_DIR,
  AGY_IDE_STATE_DB_PATH: process.env.AGY_IDE_STATE_DB_PATH,
  AGY_IDE_EXTENSIONS_DIR: process.env.AGY_IDE_EXTENSIONS_DIR,
  AGY_BIN_PATH: process.env.AGY_BIN_PATH,
};

let perTestIsolationDir = '';

beforeEach(async () => {
  perTestIsolationDir = await makeTempDir();
  process.env.AGY_IDE_USER_DIR = path.join(perTestIsolationDir, 'ide-user');
  process.env.AGY_IDE_STATE_DB_PATH = path.join(perTestIsolationDir, 'state.vscdb');
  process.env.AGY_IDE_EXTENSIONS_DIR = path.join(perTestIsolationDir, 'extensions');
  process.env.AGY_BIN_PATH = path.join(perTestIsolationDir, 'nonexistent-agy');

  mockLaunchdState.stopCalls = [];
  mockLaunchdState.installCalls = 0;
  mockLaunchdState.restartCalls = 0;
  mockLaunchdState.status = {
    label: 'com.local.agy-hub',
    plistPath: path.join(perTestIsolationDir, 'nonexistent-agy-hub.plist'),
    installed: false,
    loaded: false,
    pid: null,
    detail: 'not installed',
  };
});

afterEach(async () => {
  for (const [k, v] of Object.entries(origEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('controller lifecycle & isolated launchd attribution', () => {
  it('stopHub clears antigravity.serverUrl and writes reload trigger when rollbackIde is true', async () => {
    const home = await makeTempDir();
    const settingsPath = path.join(home, 'settings.json');
    await fs.writeFile(
      settingsPath,
      JSON.stringify({
        'antigravity.serverUrl': 'http://127.0.0.1:4400',
        'editor.tabSize': 2,
      }),
      'utf8'
    );

    const cfg = getDefaultConfig();
    cfg.ideSettingsPath = settingsPath;
    await saveConfig(cfg, home);

    const ctrl = new AgyHubController(home);
    const res = await ctrl.stopHub({ rollbackIde: true });
    expect(res.ok).toBe(true);
    expect(res.message).toContain('重载');
    expect(mockLaunchdState.stopCalls).toEqual([false]);

    const afterIde = await readIdeSettingsStatus(settingsPath, 4400);
    expect(afterIde.takeoverActive).toBe(false);

    const rawSettings = JSON.parse(await fs.readFile(settingsPath, 'utf8')) as Record<string, unknown>;
    expect(rawSettings['editor.tabSize']).toBe(2);

    const trigger = JSON.parse(
      await fs.readFile(getReloadTriggerPath(home), 'utf8')
    ) as { nonce: string; reason: string };
    expect(trigger.reason).toBe('stop-hub');
    expect(trigger.nonce.length).toBeGreaterThan(10);
  });

  it('stopHub preserves settings.json and skips reload trigger when rollbackIde is false', async () => {
    const home = await makeTempDir();
    const settingsPath = path.join(home, 'settings.json');
    await fs.writeFile(
      settingsPath,
      JSON.stringify({ 'antigravity.serverUrl': 'http://127.0.0.1:4400' }),
      'utf8'
    );

    const cfg = getDefaultConfig();
    cfg.ideSettingsPath = settingsPath;
    await saveConfig(cfg, home);

    const ctrl = new AgyHubController(home);
    const res = await ctrl.stopHub({ rollbackIde: false });
    expect(res.ok).toBe(true);

    const afterIde = await readIdeSettingsStatus(settingsPath, 4400);
    expect(afterIde.takeoverActive).toBe(true);
    await expect(fs.access(getReloadTriggerPath(home))).rejects.toThrow();
  });

  it('does not misreport state=starting for isolated AGY_HUB_HOME when global launchd belongs to another home', async () => {
    const prevLabel = process.env.AGY_HUB_LAUNCHD_LABEL;
    delete process.env.AGY_HUB_LAUNCHD_LABEL;
    try {
      const isolatedHome = await makeTempDir();
      const otherHome = await makeTempDir();
      const plistPath = path.join(otherHome, 'com.local.agy-hub.plist');
      await fs.writeFile(
        plistPath,
        renderLaunchAgentPlist({
          label: 'com.local.agy-hub',
          nodePath: '/opt/homebrew/bin/node',
          cliPath: '/tmp/cli.js',
          homeDir: otherHome,
          logPath: path.join(otherHome, 'agy-hub.log'),
        }),
        'utf8'
      );

      mockLaunchdState.status = {
        label: 'com.local.agy-hub',
        plistPath,
        installed: true,
        loaded: true,
        pid: process.pid,
        detail: 'running',
      };

      const ctrl = new AgyHubController(isolatedHome);
      const status = await ctrl.getStatus();
      expect(status.runtime).toBeNull();
      expect(status.launchd.isIsolatedHome).toBe(true);
      expect(status.launchd.isCustomLabel).toBe(false);
      expect(status.launchd.ownedByCurrentHome).toBe(false);
      expect(status.state).toBe('stopped');

      // When plist AGY_HUB_HOME matches this homeDir, state accurately reports starting
      await fs.writeFile(
        plistPath,
        renderLaunchAgentPlist({
          label: 'com.local.agy-hub',
          nodePath: '/opt/homebrew/bin/node',
          cliPath: '/tmp/cli.js',
          homeDir: isolatedHome,
          logPath: path.join(isolatedHome, 'agy-hub.log'),
        }),
        'utf8'
      );
      const ownedStatus = await ctrl.getStatus();
      expect(ownedStatus.launchd.ownedByCurrentHome).toBe(true);
      expect(ownedStatus.state).toBe('starting');
    } finally {
      if (prevLabel === undefined) delete process.env.AGY_HUB_LAUNCHD_LABEL;
      else process.env.AGY_HUB_LAUNCHD_LABEL = prevLabel;
    }
  });

  it('passes configured IDE and binary override env vars into LaunchAgent plist', async () => {
    const dir = await makeTempDir();
    const keys = [
      'AGY_BIN_PATH',
      'AGY_IDE_SETTINGS_PATH',
      'AGY_IDE_USER_DIR',
      'AGY_IDE_STATE_DB_PATH',
      'AGY_IDE_CLI_PATH',
      'AGY_IDE_EXTENSIONS_DIR',
    ] as const;
    const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));

    try {
      process.env.AGY_BIN_PATH = '/tmp/custom/agy';
      process.env.AGY_IDE_SETTINGS_PATH = '/tmp/custom/settings & <user>.json';
      process.env.AGY_IDE_USER_DIR = '/tmp/custom/ide-user';
      process.env.AGY_IDE_STATE_DB_PATH = '/tmp/custom/state.vscdb';
      process.env.AGY_IDE_CLI_PATH = '/tmp/custom/antigravity-ide';
      process.env.AGY_IDE_EXTENSIONS_DIR = '/tmp/custom/extensions';

      const plist = renderLaunchAgentPlist({
        label: 'com.test.agy-hub',
        nodePath: '/opt/homebrew/bin/node',
        cliPath: '/tmp/dist/cli/index.js',
        homeDir: dir,
        logPath: path.join(dir, 'agy-hub.log'),
      });
      const plistPath = path.join(dir, 'test.plist');
      await fs.writeFile(plistPath, plist, 'utf8');

      expect(await readLaunchAgentEnvVar(plistPath, 'AGY_HUB_HOME')).toBe(dir);
      expect(await readLaunchAgentEnvVar(plistPath, 'AGY_BIN_PATH')).toBe('/tmp/custom/agy');
      expect(await readLaunchAgentEnvVar(plistPath, 'AGY_IDE_SETTINGS_PATH')).toBe(
        '/tmp/custom/settings & <user>.json'
      );
      expect(await readLaunchAgentEnvVar(plistPath, 'AGY_IDE_USER_DIR')).toBe(
        '/tmp/custom/ide-user'
      );
      expect(await readLaunchAgentEnvVar(plistPath, 'AGY_IDE_STATE_DB_PATH')).toBe(
        '/tmp/custom/state.vscdb'
      );
      expect(await readLaunchAgentEnvVar(plistPath, 'AGY_IDE_CLI_PATH')).toBe(
        '/tmp/custom/antigravity-ide'
      );
      expect(await readLaunchAgentEnvVar(plistPath, 'AGY_IDE_EXTENSIONS_DIR')).toBe(
        '/tmp/custom/extensions'
      );

      // Omitted when unset
      for (const k of keys) delete process.env[k];
      const minimalPlist = renderLaunchAgentPlist({
        label: 'com.test.agy-hub',
        nodePath: '/opt/homebrew/bin/node',
        cliPath: '/tmp/dist/cli/index.js',
        homeDir: dir,
        logPath: path.join(dir, 'agy-hub.log'),
      });
      for (const k of keys) {
        expect(minimalPlist).not.toContain(k);
      }
      expect(minimalPlist).not.toContain('AGY_IDE_APP_PATH');
    } finally {
      for (const k of keys) {
        if (prev[k] === undefined) delete process.env[k];
        else process.env[k] = prev[k];
      }
    }
  });

  it('blocks startHub, restartHub, stopHub, and rollbackToIdeDefault(true) for isolated AGY_HUB_HOME when launchd belongs to another home', async () => {
    const prevLabel = process.env.AGY_HUB_LAUNCHD_LABEL;
    delete process.env.AGY_HUB_LAUNCHD_LABEL;
    try {
      const isolatedHome = await makeTempDir();
      const otherHome = await makeTempDir();
      const plistPath = path.join(otherHome, 'com.local.agy-hub.plist');
      const settingsPath = path.join(isolatedHome, 'settings.json');
      const originalSettings = JSON.stringify({
        'antigravity.serverUrl': 'http://127.0.0.1:4400',
        'editor.tabSize': 2,
      });
      await fs.writeFile(settingsPath, originalSettings, 'utf8');

      await fs.writeFile(
        plistPath,
        renderLaunchAgentPlist({
          label: 'com.local.agy-hub',
          nodePath: '/opt/homebrew/bin/node',
          cliPath: '/tmp/cli.js',
          homeDir: otherHome,
          logPath: path.join(otherHome, 'agy-hub.log'),
        }),
        'utf8'
      );

      mockLaunchdState.status = {
        label: 'com.local.agy-hub',
        plistPath,
        installed: true,
        loaded: true,
        pid: process.pid,
        detail: 'running',
      };

      const cfg = getDefaultConfig();
      cfg.ideSettingsPath = settingsPath;
      cfg.takeoverIde = true;
      await saveConfig(cfg, isolatedHome);

      const ctrl = new AgyHubController(isolatedHome);

      const startRes = await ctrl.startHub();
      expect(startRes.ok).toBe(false);
      expect(startRes.message).toContain('AGY_HUB_LAUNCHD_LABEL');
      expect(mockLaunchdState.installCalls).toBe(0);

      const restartRes = await ctrl.restartHub();
      expect(restartRes.ok).toBe(false);
      expect(restartRes.message).toContain('AGY_HUB_LAUNCHD_LABEL');
      expect(mockLaunchdState.restartCalls).toBe(0);
      expect(mockLaunchdState.installCalls).toBe(0);

      const stopRes = await ctrl.stopHub({ rollbackIde: true });
      expect(stopRes.ok).toBe(false);
      expect(stopRes.message).toContain('AGY_HUB_LAUNCHD_LABEL');
      expect(mockLaunchdState.stopCalls).toEqual([]);
      expect(await fs.readFile(settingsPath, 'utf8')).toBe(originalSettings);

      const rollbackRes = await ctrl.rollbackToIdeDefault(true);
      expect(rollbackRes.ok).toBe(false);
      expect(rollbackRes.message).toContain('AGY_HUB_LAUNCHD_LABEL');
      expect(mockLaunchdState.stopCalls).toEqual([]);
      expect(await fs.readFile(settingsPath, 'utf8')).toBe(originalSettings);

      const afterBlockedConfig = JSON.parse(
        await fs.readFile(path.join(isolatedHome, 'config.json'), 'utf8')
      ) as { takeoverIde: boolean };
      expect(afterBlockedConfig.takeoverIde).toBe(true);

      // stopDaemon=false only updates local config/settings without touching launchd
      const rollbackNoStop = await ctrl.rollbackToIdeDefault(false);
      expect(rollbackNoStop.ok).toBe(true);
      expect(mockLaunchdState.stopCalls).toEqual([]);
      const afterIde = await readIdeSettingsStatus(settingsPath, 4400);
      expect(afterIde.takeoverActive).toBe(false);
    } finally {
      if (prevLabel === undefined) delete process.env.AGY_HUB_LAUNCHD_LABEL;
      else process.env.AGY_HUB_LAUNCHD_LABEL = prevLabel;
    }
  });

  it('updateSettings(takeoverIde=false) clears drifted serverUrl and triggers reload even when prev.takeoverIde was already false', async () => {
    const home = await makeTempDir();
    const settingsPath = path.join(home, 'settings.json');
    await fs.writeFile(
      settingsPath,
      JSON.stringify({
        'antigravity.serverUrl': 'http://127.0.0.1:4400',
        'editor.tabSize': 4,
      }),
      'utf8'
    );

    const cfg = getDefaultConfig();
    cfg.ideSettingsPath = settingsPath;
    cfg.takeoverIde = false;
    await saveConfig(cfg, home);

    const ctrl = new AgyHubController(home);
    const res = await ctrl.updateSettings({ takeoverIde: false });
    expect(res.ok).toBe(true);

    const afterIde = await readIdeSettingsStatus(settingsPath, 4400);
    expect(afterIde.takeoverActive).toBe(false);
    const rawSettings = JSON.parse(await fs.readFile(settingsPath, 'utf8')) as Record<string, unknown>;
    expect(rawSettings['editor.tabSize']).toBe(4);

    const trigger = JSON.parse(
      await fs.readFile(getReloadTriggerPath(home), 'utf8')
    ) as { reason: string; nonce: string };
    expect(trigger.reason).toBe('disable-takeover');
    expect(trigger.nonce.length).toBeGreaterThan(10);

    const logs = await ctrl.readLogs(20);
    expect(logs.lines.some((l) => l.includes('takeoverIde=false'))).toBe(true);

    // Negative check: when settings.json has no serverUrl (changed=false), do not emit reload trigger
    const cleanHome = await makeTempDir();
    const cleanSettingsPath = path.join(cleanHome, 'settings.json');
    await fs.writeFile(cleanSettingsPath, JSON.stringify({ 'editor.tabSize': 4 }), 'utf8');
    const cleanCfg = getDefaultConfig();
    cleanCfg.ideSettingsPath = cleanSettingsPath;
    cleanCfg.takeoverIde = false;
    await saveConfig(cleanCfg, cleanHome);

    const cleanCtrl = new AgyHubController(cleanHome);
    const cleanRes = await cleanCtrl.updateSettings({ takeoverIde: false });
    expect(cleanRes.ok).toBe(true);
    await expect(fs.access(getReloadTriggerPath(cleanHome))).rejects.toThrow();
  });
});
