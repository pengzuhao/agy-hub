import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { promisify } from 'node:util';
import type { AgyHubProcessInfo } from '../types.js';
import { dedupeDirs, redactSensitive } from './config.js';

const execFileAsync = promisify(execFile);

export interface ParsedAgyHubArgs {
  port: number | null;
  appDataDir: string | null;
  dirs: string[];
}

export function parseAgyHubCommandArgs(command: string): ParsedAgyHubArgs {
  let port: number | null = null;
  let appDataDir: string | null = null;
  const dirs: string[] = [];

  const portMatch = command.match(/--hub-port(?:=|\s+)(\d+)/);
  if (portMatch) {
    port = Number(portMatch[1]);
  }

  const dataDirMatch = command.match(/--app_data_dir(?:=|\s+)([^\s]+)/);
  if (dataDirMatch) {
    appDataDir = dataDirMatch[1];
  }

  // Handle --add-dir=/path/with or without spaces until next --flag or end
  const addDirRe = /--add-dir(?:=|\s+)(.+?)(?=\s+--[a-zA-Z0-9_-]+|$)/g;
  let m: RegExpExecArray | null;
  while ((m = addDirRe.exec(command)) !== null) {
    const candidate = m[1].trim().replace(/^["']|["']$/g, '');
    if (candidate) dirs.push(candidate);
  }

  return { port, appDataDir, dirs: dedupeDirs(dirs) };
}

export function parsePsOutput(
  stdout: string,
  managedHubPid: number | null,
  stalePidSet: Set<number> = new Set()
): AgyHubProcessInfo[] {
  const results: AgyHubProcessInfo[] = [];
  const lines = stdout.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    // Format from `ps -Ao pid=,lstart=,command=`
    // e.g. "5849 Wed Dec 23 12:04:47 2026 /Users/.../agy --hub --hub-port=49281 ..."
    const match = line.match(
      /^(\d+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/
    );
    if (!match) continue;
    const pid = Number(match[1]);
    const startedAt = match[2];
    const command = match[3];

    // Match ONLY when `agy` is the actual executable (argv[0]) with a standalone `--hub` flag
    // (never `mic-serve`, never `grep /path/to/agy --hub`, never `--hub-port` alone, never agy-hub daemon).
    if (!/^(?:(?:\/|\.\.?\/|~\/)\S*\/)?agy\s+/.test(command)) continue;
    if (!/(?:^|\s)--hub(?=\s|$)/.test(command)) continue;
    if (/(?:^|\s)mic-serve(?=\s|$)/.test(command)) continue;

    const parsed = parseAgyHubCommandArgs(command);
    results.push({
      pid,
      port: parsed.port,
      appDataDir: parsed.appDataDir,
      dirs: parsed.dirs,
      startedAt,
      command: redactSensitive(command),
      isManagedHub: managedHubPid !== null && pid === managedHubPid,
      isStaleBinary: stalePidSet.has(pid),
    });
  }

  return results.sort((a, b) => {
    if (a.isManagedHub !== b.isManagedHub) return a.isManagedHub ? -1 : 1;
    return a.pid - b.pid;
  });
}

export async function getBinaryInfo(
  agyBinPath: string
): Promise<{ exists: boolean; inode: number | null; version: string | null }> {
  let inode: number | null = null;
  try {
    const st = await fs.stat(agyBinPath);
    inode = st.ino;
  } catch {
    return { exists: false, inode: null, version: null };
  }

  let version: string | null = null;
  try {
    const { stdout } = await execFileAsync(agyBinPath, ['--version'], { timeout: 3000 });
    version = stdout.trim().split(/\r?\n/)[0] || null;
  } catch {
    version = null;
  }

  return { exists: true, inode, version };
}

async function getProcessBinaryInode(pid: number): Promise<number | null> {
  if (process.platform !== 'darwin') return null;
  try {
    const { stdout } = await execFileAsync(
      'lsof',
      ['-a', '-n', '-P', '-d', 'txt', '-p', String(pid), '-F', 'in'],
      { timeout: 3000 }
    );
    let currentInode: number | null = null;
    let firstExecutableInode: number | null = null;
    for (const line of stdout.split(/\r?\n/)) {
      if (line.startsWith('i')) {
        const val = Number(line.slice(1));
        currentInode = Number.isFinite(val) && val > 0 ? val : null;
      } else if (line.startsWith('n') && currentInode !== null) {
        const mappedPath = line.slice(1);
        if (mappedPath.endsWith('/agy') || mappedPath.endsWith('/antigravity')) {
          return currentInode;
        }
        if (firstExecutableInode === null && !mappedPath.startsWith('/usr/lib/')) {
          firstExecutableInode = currentInode;
        }
      }
    }
    return firstExecutableInode;
  } catch {
    return null;
  }
}

export async function scanAgyHubProcesses(
  managedHubPid: number | null,
  currentBinaryInode: number | null
): Promise<AgyHubProcessInfo[]> {
  let stdout = '';
  try {
    const res = await execFileAsync('ps', ['-Ao', 'pid=,lstart=,command='], {
      timeout: 5000,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, LC_ALL: 'C' },
    });
    stdout = res.stdout;
  } catch {
    return [];
  }

  const baseList = parsePsOutput(stdout, managedHubPid);
  if (currentBinaryInode === null || baseList.length === 0) {
    return baseList;
  }

  const stalePids = new Set<number>();
  await Promise.all(
    baseList.map(async (proc) => {
      const ino = await getProcessBinaryInode(proc.pid);
      if (ino !== null && ino !== currentBinaryInode) {
        stalePids.add(proc.pid);
      }
    })
  );

  return baseList.map((proc) => ({
    ...proc,
    isStaleBinary: stalePids.has(proc.pid),
  }));
}

export function isProcessAlive(pid: number | null | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Safely terminates ONLY verified stray `agy --hub` processes (never the managed hub PID).
 */
export async function terminateStrayHubProcesses(
  targetPids: number[],
  managedHubPid: number | null
): Promise<{ terminated: number[]; skipped: { pid: number; reason: string }[] }> {
  const live = await scanAgyHubProcesses(managedHubPid, null);
  const liveByPid = new Map(live.map((p) => [p.pid, p]));

  const terminated: number[] = [];
  const skipped: { pid: number; reason: string }[] = [];

  for (const pid of targetPids) {
    const proc = liveByPid.get(pid);
    if (!proc) {
      skipped.push({ pid, reason: 'Not a running agy --hub process' });
      continue;
    }
    if (proc.isManagedHub) {
      skipped.push({ pid, reason: 'Refused to terminate the managed shared hub process' });
      continue;
    }
    try {
      process.kill(pid, 'SIGTERM');
      terminated.push(pid);
    } catch (err: unknown) {
      skipped.push({
        pid,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { terminated, skipped };
}
