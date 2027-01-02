import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ChildMemoryInfo, HubMemorySnapshot } from '../types.js';
import { redactSensitive } from './config.js';

const execFileAsync = promisify(execFile);

export interface PsTreeEntry {
  pid: number;
  ppid: number;
  rssKb: number;
  command: string;
}

export interface MemoryGuardDecision {
  action: 'none' | 'defer' | 'recycle-mcp' | 'restart-hub';
  reason: string | null;
  targetPid?: number;
  targetName?: string;
  footprintMb?: number;
}

/**
 * Parses `ps -Ao pid=,ppid=,rss=,command=` output and extracts the full process
 * tree rooted at `rootPid` (BFS).
 */
export function parsePsTree(stdout: string, rootPid: number): PsTreeEntry[] {
  const all: PsTreeEntry[] = [];
  const childrenByParent = new Map<number, PsTreeEntry[]>();

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = line.match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/);
    if (!m) continue;
    const entry: PsTreeEntry = {
      pid: Number(m[1]),
      ppid: Number(m[2]),
      rssKb: Number(m[3]),
      command: m[4],
    };
    if (!Number.isInteger(entry.pid) || entry.pid <= 0) continue;
    all.push(entry);
    const list = childrenByParent.get(entry.ppid);
    if (list) list.push(entry);
    else childrenByParent.set(entry.ppid, [entry]);
  }

  const root = all.find((e) => e.pid === rootPid);
  if (!root) return [];

  const result: PsTreeEntry[] = [];
  const visited = new Set<number>();
  const queue: PsTreeEntry[] = [root];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (visited.has(cur.pid)) continue;
    visited.add(cur.pid);
    result.push(cur);
    const kids = childrenByParent.get(cur.pid);
    if (kids) {
      for (const kid of kids) {
        if (!visited.has(kid.pid)) queue.push(kid);
      }
    }
  }
  return result;
}

function isWrapperCommand(command: string): boolean {
  const trimmed = command.trim();
  return /^(?:npm\s+exec|npx|uv\s+tool\s+uvx|uvx)\b/i.test(trimmed);
}

/**
 * Classifies a child command inside the `agy --hub` process tree as either an
 * MCP server process (safe to recycle individually when leaking) or a generic
 * background workload (must never be killed by idle hub recycling).
 */
export function classifyChildProcess(command: string): {
  isMcpChild: boolean;
  isNonMcpWorkload: boolean;
  name: string;
} {
  const trimmed = command.trim();
  const lower = trimmed.toLowerCase();

  // Named MCP patterns (most specific first)
  if (lower.includes('chrome-devtools-mcp')) {
    return { isMcpChild: true, isNonMcpWorkload: false, name: 'chrome-devtools-mcp' };
  }
  if (lower.includes('mcp-for-blender')) {
    return { isMcpChild: true, isNonMcpWorkload: false, name: 'mcp-for-blender' };
  }
  if (lower.includes('blender-mcp') || /blender\/scripts\/launch\.mjs/.test(lower)) {
    return { isMcpChild: true, isNonMcpWorkload: false, name: 'blender-mcp' };
  }
  if (lower.includes('agy-memloom')) {
    return { isMcpChild: true, isNonMcpWorkload: false, name: 'agy-memloom' };
  }
  if (lower.includes('agy-cron')) {
    return { isMcpChild: true, isNonMcpWorkload: false, name: 'agy-cron' };
  }
  if (lower.includes('agy-note')) {
    return { isMcpChild: true, isNonMcpWorkload: false, name: 'agy-note' };
  }
  if (lower.includes('agy-hub') && /\bmcp\b/.test(lower)) {
    return { isMcpChild: true, isNonMcpWorkload: false, name: 'agy-hub-mcp' };
  }

  // Generic MCP server heuristics (excludes wrapper launchers like `npm exec` only if they aren't the server itself)
  const isGenericMcp =
    !isWrapperCommand(trimmed) &&
    (/\bmcp-server\b/.test(lower) ||
      /\bmcp\b/.test(lower) ||
      /@modelcontextprotocol\//.test(lower) ||
      /launch\.mjs\s+--transport\s+stdio/.test(lower));

  if (isGenericMcp) {
    const tokens = trimmed.split(/\s+/);
    const base = path.basename(tokens[0] || 'mcp');
    const scriptMatch = trimmed.match(/\/([A-Za-z0-9._-]+)(?:\.(?:mjs|cjs|js|py))?(?:\s|$)/);
    const name =
      base === 'node' || base.startsWith('python')
        ? scriptMatch?.[1] || base
        : base;
    return { isMcpChild: true, isNonMcpWorkload: false, name };
  }

  // Ignore defunct/zombie entries and official lightweight context-provider helpers
  if (trimmed === '<defunct>' || lower.includes('context-provider')) {
    return { isMcpChild: false, isNonMcpWorkload: false, name: path.basename(trimmed.split(/\s+/)[0] || 'helper') };
  }

  // Ignore package-runner wrappers themselves (their descendants are classified separately)
  if (isWrapperCommand(trimmed)) {
    return { isMcpChild: false, isNonMcpWorkload: false, name: path.basename(trimmed.split(/\s+/)[0] || 'wrapper') };
  }

  // Ignore ephemeral ps/top/lsof inspection commands
  const firstToken = trimmed.split(/\s+/)[0] || '';
  const exe = path.basename(firstToken).toLowerCase();
  if (['ps', 'top', 'lsof', 'footprint', 'grep'].includes(exe)) {
    return { isMcpChild: false, isNonMcpWorkload: false, name: exe };
  }

  // Everything else running under agy --hub (python, ffmpeg, zsh, bash, go, swift, node scripts, etc.)
  const isWorkload =
    /^(?:python[\d.]*|ffmpeg|ffprobe|zsh|bash|sh|node|deno|bun|go|swift|cargo|rustc|make|cmake|git|docker|kubectl|rsync|scp|curl|tar|unzip|7z|blender)$/.test(
      exe
    ) || !exe.startsWith('(');

  return { isMcpChild: false, isNonMcpWorkload: isWorkload, name: exe || 'process' };
}

/**
 * Parses macOS `footprint -f bytes <pid1> <pid2> ...` output into a Map of pid -> bytes.
 */
export function parseFootprintBytes(stdout: string): Map<number, number> {
  const result = new Map<number, number>();
  const re = /\[(\d+)\]:[^\n]*?\bFootprint:\s*(\d+)\s*B\b/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stdout)) !== null) {
    const pid = Number(m[1]);
    const bytes = Number(m[2]);
    if (Number.isInteger(pid) && pid > 0 && Number.isFinite(bytes) && bytes >= 0) {
      result.set(pid, bytes);
    }
  }
  return result;
}

function bytesToMb(bytes: number): number {
  return Math.round((bytes / (1024 * 1024)) * 10) / 10;
}

async function queryFootprintBytesDarwin(pids: number[]): Promise<Map<number, number> | null> {
  if (process.platform !== 'darwin' || pids.length === 0) return null;
  try {
    const args = ['-f', 'bytes', ...pids.map(String)];
    const { stdout } = await execFileAsync('footprint', args, {
      timeout: 6000,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, LC_ALL: 'C' },
    });
    const parsed = parseFootprintBytes(stdout);
    return parsed.size > 0 ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Samples the real memory footprint (preferring macOS `footprint -f bytes` to
 * include compressed/swapped pages) of the managed `agy --hub` process tree.
 */
export async function sampleHubMemoryTree(hubPid: number): Promise<HubMemorySnapshot | null> {
  if (!Number.isInteger(hubPid) || hubPid <= 1) return null;

  let psStdout = '';
  try {
    const res = await execFileAsync('ps', ['-Ao', 'pid=,ppid=,rss=,command='], {
      timeout: 5000,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, LC_ALL: 'C' },
    });
    psStdout = res.stdout;
  } catch {
    return null;
  }

  const tree = parsePsTree(psStdout, hubPid);
  if (tree.length === 0) return null;

  const footprintMap = await queryFootprintBytesDarwin(tree.map((e) => e.pid));
  const method: 'footprint' | 'rss' = footprintMap ? 'footprint' : 'rss';

  // Identify wrapper processes whose children are MCP servers so we don't misclassify
  // wrappers (e.g. `npm exec chrome-devtools-mcp`) as non-MCP workloads.
  const childrenByParent = new Map<number, PsTreeEntry[]>();
  for (const entry of tree) {
    const list = childrenByParent.get(entry.ppid);
    if (list) list.push(entry);
    else childrenByParent.set(entry.ppid, [entry]);
  }

  let hubFootprintMb = 0;
  let treeTotalFootprintMb = 0;
  let mcpTotalFootprintMb = 0;
  const heavyMcpChildren: ChildMemoryInfo[] = [];
  const activeNonMcpWorkloads: ChildMemoryInfo[] = [];

  for (const entry of tree) {
    const rssBytes = entry.rssKb * 1024;
    const fpBytes = footprintMap?.get(entry.pid) ?? rssBytes;
    const fpMb = bytesToMb(fpBytes);
    const rssMb = bytesToMb(rssBytes);
    treeTotalFootprintMb += fpMb;

    if (entry.pid === hubPid) {
      hubFootprintMb = fpMb;
      continue;
    }

    const cls = classifyChildProcess(entry.command);
    const info: ChildMemoryInfo = {
      pid: entry.pid,
      ppid: entry.ppid,
      name: cls.name,
      footprintMb: fpMb,
      rssMb,
      isMcpChild: cls.isMcpChild,
      isNonMcpWorkload: cls.isNonMcpWorkload,
      command: redactSensitive(entry.command).slice(0, 260),
    };

    if (cls.isMcpChild) {
      mcpTotalFootprintMb += fpMb;
      heavyMcpChildren.push(info);
    } else if (cls.isNonMcpWorkload) {
      const kids = childrenByParent.get(entry.pid) ?? [];
      const onlyWrapsMcp =
        kids.length > 0 && kids.every((k) => classifyChildProcess(k.command).isMcpChild);
      if (!onlyWrapsMcp) {
        activeNonMcpWorkloads.push(info);
      }
    }
  }

  heavyMcpChildren.sort((a, b) => b.footprintMb - a.footprintMb);
  activeNonMcpWorkloads.sort((a, b) => b.footprintMb - a.footprintMb);

  return {
    sampledAt: new Date().toISOString(),
    method,
    hubFootprintMb: Math.round(hubFootprintMb * 10) / 10,
    treeTotalFootprintMb: Math.round(treeTotalFootprintMb * 10) / 10,
    mcpTotalFootprintMb: Math.round(mcpTotalFootprintMb * 10) / 10,
    heavyMcpChildren,
    activeNonMcpWorkloads,
    pendingRecycleReason: null,
  };
}

function isAncestorOfAny(
  candidatePid: number,
  targets: ChildMemoryInfo[],
  allKnown: Map<number, number>
): boolean {
  for (const t of targets) {
    let cur: number | undefined = t.ppid;
    const seen = new Set<number>();
    while (cur !== undefined && cur > 1 && !seen.has(cur)) {
      if (cur === candidatePid) return true;
      seen.add(cur);
      cur = allKnown.get(cur);
    }
  }
  return false;
}

/**
 * Pure decision function enforcing 4 safety guards before any automatic memory recycle:
 *  1) `memoryGuardEnabled` must be true.
 *  2) `activeRunningConversations` must be strictly `0` (`null` / unknown blocks recycle).
 *  3) Cooldown window (`memoryRecycleCooldownMin`) must have elapsed.
 *  4) Must breach threshold for `consecutiveBreaches >= 2` samples; hub restart is also
 *     blocked whenever `activeNonMcpWorkloads.length > 0` (e.g. background python/ffmpeg jobs).
 */
export function evaluateMemoryGuardDecision(params: {
  snapshot: HubMemorySnapshot;
  memoryGuardEnabled: boolean;
  maxHubMemoryMb: number;
  maxMcpChildMemoryMb: number;
  memoryRecycleCooldownMin: number;
  activeRunningConversations: number | null;
  lastRecycleAt: string | null;
  consecutiveMcpBreaches: number;
  consecutiveHubBreaches: number;
  nowMs?: number;
}): MemoryGuardDecision {
  if (!params.memoryGuardEnabled) {
    return { action: 'none', reason: null };
  }

  const nowMs = params.nowMs ?? Date.now();
  const { snapshot } = params;

  const ppidMap = new Map<number, number>();
  for (const c of snapshot.heavyMcpChildren) ppidMap.set(c.pid, c.ppid);
  for (const c of snapshot.activeNonMcpWorkloads) ppidMap.set(c.pid, c.ppid);

  const leakingMcp = snapshot.heavyMcpChildren.find(
    (c) =>
      c.footprintMb >= params.maxMcpChildMemoryMb &&
      !isAncestorOfAny(c.pid, snapshot.activeNonMcpWorkloads, ppidMap)
  );
  const hubOverLimit = snapshot.treeTotalFootprintMb >= params.maxHubMemoryMb;

  if (!leakingMcp && !hubOverLimit) {
    return { action: 'none', reason: null };
  }

  if (params.activeRunningConversations !== 0) {
    const label =
      params.activeRunningConversations === null
        ? '活跃对话数未知（保守暂停）'
        : `当前有 ${params.activeRunningConversations} 个运行中对话`;
    const detail = leakingMcp
      ? `${leakingMcp.name} (${leakingMcp.footprintMb} MB) 超出阈值 ${params.maxMcpChildMemoryMb} MB`
      : `Hub 进程树 (${snapshot.treeTotalFootprintMb} MB) 超出阈值 ${params.maxHubMemoryMb} MB`;
    return { action: 'defer', reason: `${detail}，${label}，已推迟自动回收` };
  }

  if (params.lastRecycleAt) {
    const lastMs = Date.parse(params.lastRecycleAt);
    const cooldownMs = params.memoryRecycleCooldownMin * 60 * 1000;
    if (Number.isFinite(lastMs) && nowMs - lastMs < cooldownMs) {
      const remainMin = Math.max(1, Math.ceil((cooldownMs - (nowMs - lastMs)) / 60000));
      return {
        action: 'defer',
        reason: `cooldown active (${remainMin}m remaining before next auto recycle)`,
      };
    }
  }

  if (leakingMcp) {
    if (params.consecutiveMcpBreaches < 2) {
      return {
        action: 'defer',
        reason: `${leakingMcp.name} (${leakingMcp.footprintMb} MB) breach 1/2, waiting for confirmation sample`,
      };
    }
    return {
      action: 'recycle-mcp',
      targetPid: leakingMcp.pid,
      targetName: leakingMcp.name,
      footprintMb: leakingMcp.footprintMb,
      reason: `MCP child ${leakingMcp.name} (PID ${leakingMcp.pid}) reached ${leakingMcp.footprintMb} MB >= ${params.maxMcpChildMemoryMb} MB while idle`,
    };
  }

  if (hubOverLimit) {
    if (params.consecutiveHubBreaches < 2) {
      return {
        action: 'defer',
        reason: `Hub tree (${snapshot.treeTotalFootprintMb} MB) breach 1/2, waiting for confirmation sample`,
      };
    }
    if (snapshot.activeNonMcpWorkloads.length > 0) {
      const names = snapshot.activeNonMcpWorkloads
        .slice(0, 3)
        .map((w) => `${w.name}(${w.pid})`)
        .join(', ');
      return {
        action: 'defer',
        reason: `Hub tree (${snapshot.treeTotalFootprintMb} MB) over limit, waiting for active background workloads to finish: ${names}`,
      };
    }
    return {
      action: 'restart-hub',
      footprintMb: snapshot.treeTotalFootprintMb,
      reason: `Hub process tree reached ${snapshot.treeTotalFootprintMb} MB >= ${params.maxHubMemoryMb} MB while idle`,
    };
  }

  return { action: 'none', reason: null };
}

/**
 * Re-scans the live process tree and sends SIGTERM ONLY if `targetPid` is strictly
 * a verified MCP child descendant of `hubPid` (never the hub root or non-MCP workloads).
 */
export async function terminateMcpChildProcess(
  hubPid: number,
  targetPid: number
): Promise<{ ok: boolean; message: string; name?: string }> {
  if (!Number.isInteger(hubPid) || hubPid <= 1) {
    return { ok: false, message: '托管 Hub 当前未运行。' };
  }
  if (!Number.isInteger(targetPid) || targetPid <= 1) {
    return { ok: false, message: `无效的目标 PID：${targetPid}` };
  }
  if (targetPid === hubPid) {
    return { ok: false, message: '拒绝终止共享主 Hub 进程本身。' };
  }

  let psStdout = '';
  try {
    const res = await execFileAsync('ps', ['-Ao', 'pid=,ppid=,rss=,command='], {
      timeout: 5000,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, LC_ALL: 'C' },
    });
    psStdout = res.stdout;
  } catch (err: unknown) {
    return {
      ok: false,
      message: `无法扫描进程树：${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const tree = parsePsTree(psStdout, hubPid);
  const target = tree.find((e) => e.pid === targetPid);
  if (!target) {
    return { ok: false, message: `PID ${targetPid} 不是当前托管 Hub (PID ${hubPid}) 的子进程。` };
  }

  const cls = classifyChildProcess(target.command);
  if (!cls.isMcpChild) {
    return {
      ok: false,
      message: `拒绝终止非 MCP 进程 PID ${targetPid}（${cls.name}），防止误杀用户任务。`,
    };
  }

  try {
    process.kill(targetPid, 'SIGTERM');
    return {
      ok: true,
      name: cls.name,
      message: `已向 MCP 子进程 ${cls.name} (PID ${targetPid}) 发送 SIGTERM 回收内存。`,
    };
  } catch (err: unknown) {
    return {
      ok: false,
      name: cls.name,
      message: `终止 ${cls.name} (PID ${targetPid}) 失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
