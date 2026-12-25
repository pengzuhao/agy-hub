import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { parseAgyHubCommandArgs, parsePsOutput } from '../src/core/process-scanner.js';
import { discoverIdeWorkspaces } from '../src/core/workspace-scanner.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-hub-scan-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('process-scanner', () => {
  it('parses agy --hub processes, flags managed vs stray and stale binaries, and ignores mic-serve', () => {
    const psSample = [
      ' 5849 Wed Dec 23 12:04:47 2026 /Users/demo/.gemini/bin/agy --hub --hub-port=49281 --app_data_dir=antigravity --add-dir=/tmp/repo-a --add-dir=/tmp/repo-b',
      '47697 Thu Dec 24 12:42:59 2026 /Users/demo/.gemini/bin/agy --hub --hub-port=4400 --app_data_dir=antigravity --add-dir=/tmp/repo-a',
      '99483 Wed Dec 23 22:28:52 2026 /Users/demo/.gemini/bin/agy mic-serve --addr 127.0.0.1:0',
      '12345 Thu Dec 24 12:45:00 2026 /opt/homebrew/bin/node /Users/demo/agy-hub/dist/cli/index.js daemon',
    ].join('\n');

    const parsed = parsePsOutput(psSample, 47697, new Set([5849]));
    expect(parsed).toHaveLength(2);
    expect(parsed[0].pid).toBe(47697);
    expect(parsed[0].isManagedHub).toBe(true);
    expect(parsed[0].isStaleBinary).toBe(false);
    expect(parsed[0].port).toBe(4400);

    expect(parsed[1].pid).toBe(5849);
    expect(parsed[1].isManagedHub).toBe(false);
    expect(parsed[1].isStaleBinary).toBe(true);
    expect(parsed[1].dirs).toEqual(['/tmp/repo-a', '/tmp/repo-b']);
  });

  it('ignores non-agy executables mentioning /agy --hub and flags like --hub-port without --hub', () => {
    const psSample = [
      ' 1001 Wed Dec 23 12:04:47 2026 /usr/bin/grep /Users/demo/.gemini/bin/agy --hub',
      ' 1002 Wed Dec 23 12:04:47 2026 /bin/zsh -c /Users/demo/.gemini/bin/agy --hub --hub-port=4400',
      ' 1003 Wed Dec 23 12:04:47 2026 /Users/demo/.gemini/bin/agy status --hub-port=4400',
      ' 1004 Wed Dec 23 12:04:47 2026 /Users/demo/.gemini/bin/agy mic-serve --hub',
      ' 1005 Wed Dec 23 12:04:47 2026 agy --hub --hub-port=4402',
    ].join('\n');

    const parsed = parsePsOutput(psSample, null);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].pid).toBe(1005);
    expect(parsed[0].port).toBe(4402);
  });

  it('redacts sensitive flags when parsing command args', () => {
    const args = parseAgyHubCommandArgs(
      '/Users/demo/.gemini/bin/agy --hub --hub-port=4401 --app_data_dir=antigravity --add-dir=/tmp/my folder --csrf_token=secret'
    );
    expect(args.port).toBe(4401);
    expect(args.appDataDir).toBe('antigravity');
    expect(args.dirs).toEqual(['/tmp/my folder']);
  });
});

describe('workspace-scanner', () => {
  it('discovers folders from running processes, storage.json, and .code-workspace while excluding managed & ignored', async () => {
    const root = await makeTempDir();
    const repoManaged = path.join(root, 'managed-repo');
    const repoIgnored = path.join(root, 'ignored-repo');
    const repoOpen = path.join(root, 'open-repo');
    const repoWsA = path.join(root, 'ws-folder-a');
    const repoWsB = path.join(root, 'ws-folder-b');
    const ideUserDir = path.join(root, 'ide-user');

    await Promise.all([
      fs.mkdir(repoManaged, { recursive: true }),
      fs.mkdir(repoIgnored, { recursive: true }),
      fs.mkdir(repoOpen, { recursive: true }),
      fs.mkdir(repoWsA, { recursive: true }),
      fs.mkdir(repoWsB, { recursive: true }),
      fs.mkdir(path.join(ideUserDir, 'globalStorage'), { recursive: true }),
      fs.mkdir(path.join(ideUserDir, 'workspaceStorage', 'hash1'), { recursive: true }),
    ]);

    const codeWsFile = path.join(root, 'multi.code-workspace');
    await fs.writeFile(
      codeWsFile,
      JSON.stringify({ folders: [{ path: './ws-folder-a' }, { path: './ws-folder-b' }] }),
      'utf8'
    );

    await fs.writeFile(
      path.join(ideUserDir, 'globalStorage', 'storage.json'),
      JSON.stringify({
        windowsState: {
          openedWindows: [
            { folder: pathToFileURL(repoOpen).toString() },
            { folder: pathToFileURL(repoManaged).toString() },
            { folder: pathToFileURL(path.join(root, 'nonexistent')).toString() },
          ],
        },
      }),
      'utf8'
    );

    await fs.writeFile(
      path.join(ideUserDir, 'workspaceStorage', 'hash1', 'workspace.json'),
      JSON.stringify({ workspace: pathToFileURL(codeWsFile).toString() }),
      'utf8'
    );

    const discovered = await discoverIdeWorkspaces({
      processes: [],
      managedDirs: [repoManaged],
      ignoredDirs: [repoIgnored],
      ideUserDir,
    });

    const paths = discovered.map((d) => d.path);
    expect(paths).toContain(repoOpen);
    expect(paths).toContain(repoWsA);
    expect(paths).toContain(repoWsB);
    expect(paths).not.toContain(repoManaged);
    expect(paths).not.toContain(repoIgnored);
    expect(paths).not.toContain(path.join(root, 'nonexistent'));
  });
});
