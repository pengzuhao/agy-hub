import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  getIdeWindowsDir,
  getReloadTriggerPath,
  readLiveIdeBridgeWindows,
  triggerIdeWindowsReload,
} from '../src/core/ide-bridge.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-hub-bridge-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('ide-bridge trigger & live window tracking', () => {
  it('filters dead/stale window registrations and writes atomic reload trigger with unique nonce', async () => {
    const home = await makeTempDir();
    const winDir = getIdeWindowsDir(home);
    await fs.mkdir(winDir, { recursive: true });

    // Live registration (current process.pid is alive)
    await fs.writeFile(
      path.join(winDir, 'live.json'),
      JSON.stringify({
        windowId: 'live',
        pid: process.pid,
        dirs: ['/tmp/demo'],
        hasServerUrl: true,
        serverPort: 4400,
        updatedAt: new Date().toISOString(),
      }),
      'utf8'
    );

    // Stale registration (expired timestamp & fake dead pid)
    await fs.writeFile(
      path.join(winDir, 'stale.json'),
      JSON.stringify({
        windowId: 'stale',
        pid: 999999,
        dirs: ['/tmp/old'],
        hasServerUrl: false,
        serverPort: null,
        updatedAt: '2020-01-01T00:00:00.000Z',
      }),
      'utf8'
    );

    const live = await readLiveIdeBridgeWindows(home);
    expect(live).toHaveLength(1);
    expect(live[0].windowId).toBe('live');

    const trig = await triggerIdeWindowsReload({ reason: 'test-reload', homeDir: home });
    expect(trig.connectedWindowCount).toBe(1);
    expect(trig.nonce.length).toBeGreaterThan(10);

    const written = JSON.parse(await fs.readFile(getReloadTriggerPath(home), 'utf8'));
    expect(written.nonce).toBe(trig.nonce);
    expect(written.reason).toBe('test-reload');
  });

  it('does not delete freshly written partial JSON files while pruning old corrupt files', async () => {
    const home = await makeTempDir();
    const winDir = getIdeWindowsDir(home);
    await fs.mkdir(winDir, { recursive: true });

    const freshPartial = path.join(winDir, 'fresh-partial.json');
    const oldCorrupt = path.join(winDir, 'old-corrupt.json');
    const tmpFile = path.join(winDir, 'live.json.tmp.123');
    await fs.writeFile(freshPartial, '{"windowId":', 'utf8');
    await fs.writeFile(oldCorrupt, '{corrupt', 'utf8');
    await fs.writeFile(tmpFile, '{"windowId":"tmp"}', 'utf8');

    const pastDate = new Date(Date.now() - 15_000);
    await fs.utimes(oldCorrupt, pastDate, pastDate);

    const live = await readLiveIdeBridgeWindows(home);
    expect(live).toHaveLength(0);

    // Fresh partial file & .tmp file are preserved; old corrupt file is pruned
    await expect(fs.access(freshPartial)).resolves.toBeUndefined();
    await expect(fs.access(tmpFile)).resolves.toBeUndefined();
    await expect(fs.access(oldCorrupt)).rejects.toThrow();
  });
});
