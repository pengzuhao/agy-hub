import { describe, expect, it } from 'vitest';
import {
  classifyChildProcess,
  evaluateMemoryGuardDecision,
  parseFootprintBytes,
  parsePsTree,
} from '../src/core/memory-guard.js';
import type { HubMemorySnapshot } from '../src/types.js';

function makeSnapshot(overrides: Partial<HubMemorySnapshot> = {}): HubMemorySnapshot {
  return {
    sampledAt: '2027-01-03T00:00:00.000Z',
    method: 'footprint',
    hubFootprintMb: 800,
    treeTotalFootprintMb: 1200,
    mcpTotalFootprintMb: 300,
    heavyMcpChildren: [],
    activeNonMcpWorkloads: [],
    pendingRecycleReason: null,
    ...overrides,
  };
}

describe('memory-guard', () => {
  it('extracts full process tree rooted at managed hub PID', () => {
    const sample = [
      '    1     0   8000 /sbin/launchd',
      '46887     1  12000 node agy-hub daemon',
      '46953 46887 500000 /Users/u/.gemini/bin/agy --hub --hub-port=60057',
      '62941 46953   4000 npm exec chrome-devtools-mcp@latest --autoConnect',
      '62960 62941 900000 chrome-devtools-mcp',
      '47135 46953   5000 /opt/homebrew/bin/node /repo/agy-memloom/dist/cli/index.js mcp',
      '99255 46953   1000 zsh -c python3 upscale_stacked_alpha.py',
      ' 4331 99255 200000 /Users/u/miniconda3/bin/python3 upscale_stacked_alpha.py',
      '69552 69382  20000 /Applications/Antigravity.app/Contents/Resources/bin/language_server',
    ].join('\n');

    const tree = parsePsTree(sample, 46953);
    const pids = tree.map((e) => e.pid);
    expect(pids).toContain(46953);
    expect(pids).toContain(62941);
    expect(pids).toContain(62960);
    expect(pids).toContain(47135);
    expect(pids).toContain(99255);
    expect(pids).toContain(4331);
    expect(pids).not.toContain(46887);
    expect(pids).not.toContain(69552);
  });

  it('classifies MCP children, wrappers, and real background workloads accurately', () => {
    expect(classifyChildProcess('chrome-devtools-mcp')).toEqual({
      isMcpChild: true,
      isNonMcpWorkload: false,
      name: 'chrome-devtools-mcp',
    });

    expect(
      classifyChildProcess('npm exec chrome-devtools-mcp@latest --no-usage-statistics')
    ).toEqual({
      isMcpChild: true,
      isNonMcpWorkload: false,
      name: 'chrome-devtools-mcp',
    });

    expect(
      classifyChildProcess('/opt/homebrew/bin/node /repo/agy-memloom/dist/cli/index.js mcp')
    ).toEqual({
      isMcpChild: true,
      isNonMcpWorkload: false,
      name: 'agy-memloom',
    });

    expect(
      classifyChildProcess('/Users/u/.local/bin/uv tool uvx mcp-for-blender')
    ).toEqual({
      isMcpChild: true,
      isNonMcpWorkload: false,
      name: 'mcp-for-blender',
    });

    expect(
      classifyChildProcess(
        '/Users/u/miniconda3/bin/python3 -u /repo/scripts/upscale_stacked_alpha.py --mode pack'
      )
    ).toEqual({
      isMcpChild: false,
      isNonMcpWorkload: true,
      name: 'python3',
    });

    expect(
      classifyChildProcess(
        '/Users/u/.gemini/antigravity/plugin_data/gdrive/bin/gdrive-123 context-provider'
      )
    ).toMatchObject({
      isMcpChild: false,
      isNonMcpWorkload: false,
    });
  });

  it('parses macOS footprint -f bytes output for multiple PIDs', () => {
    const out = [
      '======================================================================',
      'agy [46953]: 64-bit    Footprint: 5711386120 B (16384 bytes per page)',
      '======================================================================',
      '      Dirty         Clean',
      'chrome-devtools-mcp [62960]: 64-bit    Footprint: 5661261824 B (16384 bytes per page)',
    ].join('\n');

    const map = parseFootprintBytes(out);
    expect(map.get(46953)).toBe(5711386120);
    expect(map.get(62960)).toBe(5661261824);
  });

  it('triggers targeted single MCP recycle when leaking MCP breaches twice while idle', () => {
    const snapshot = makeSnapshot({
      treeTotalFootprintMb: 6200,
      mcpTotalFootprintMb: 5400,
      heavyMcpChildren: [
        {
          pid: 62960,
          ppid: 46953,
          name: 'chrome-devtools-mcp',
          footprintMb: 5400,
          rssMb: 90,
          isMcpChild: true,
          isNonMcpWorkload: false,
          command: 'chrome-devtools-mcp',
        },
      ],
      // Even when a non-MCP workload is active, recycling an unrelated leaking MCP child is allowed
      activeNonMcpWorkloads: [
        {
          pid: 4331,
          ppid: 99255,
          name: 'python3',
          footprintMb: 500,
          rssMb: 200,
          isMcpChild: false,
          isNonMcpWorkload: true,
          command: 'python3 upscale_stacked_alpha.py',
        },
      ],
    });

    const first = evaluateMemoryGuardDecision({
      snapshot,
      memoryGuardEnabled: true,
      maxHubMemoryMb: 3072,
      maxMcpChildMemoryMb: 1024,
      memoryRecycleCooldownMin: 30,
      activeRunningConversations: 0,
      lastRecycleAt: null,
      consecutiveMcpBreaches: 1,
      consecutiveHubBreaches: 1,
    });
    expect(first.action).toBe('defer');
    expect(first.reason).toContain('1/2');

    const second = evaluateMemoryGuardDecision({
      snapshot,
      memoryGuardEnabled: true,
      maxHubMemoryMb: 3072,
      maxMcpChildMemoryMb: 1024,
      memoryRecycleCooldownMin: 30,
      activeRunningConversations: 0,
      lastRecycleAt: null,
      consecutiveMcpBreaches: 2,
      consecutiveHubBreaches: 2,
    });
    expect(second.action).toBe('recycle-mcp');
    expect(second.targetPid).toBe(62960);
    expect(second.targetName).toBe('chrome-devtools-mcp');
  });

  it('triggers idle hub restart only when no conversations and no non-MCP workloads are active', () => {
    const busySnapshot = makeSnapshot({
      hubFootprintMb: 4500,
      treeTotalFootprintMb: 4800,
      activeNonMcpWorkloads: [
        {
          pid: 4331,
          ppid: 46953,
          name: 'python3',
          footprintMb: 300,
          rssMb: 150,
          isMcpChild: false,
          isNonMcpWorkload: true,
          command: 'python3 upscale_stacked_alpha.py',
        },
      ],
    });

    const blockedByWorkload = evaluateMemoryGuardDecision({
      snapshot: busySnapshot,
      memoryGuardEnabled: true,
      maxHubMemoryMb: 3072,
      maxMcpChildMemoryMb: 1024,
      memoryRecycleCooldownMin: 30,
      activeRunningConversations: 0,
      lastRecycleAt: null,
      consecutiveMcpBreaches: 0,
      consecutiveHubBreaches: 2,
    });
    expect(blockedByWorkload.action).toBe('defer');
    expect(blockedByWorkload.reason).toContain('python3(4331)');

    const idleSnapshot = makeSnapshot({
      hubFootprintMb: 4500,
      treeTotalFootprintMb: 4800,
    });
    const restart = evaluateMemoryGuardDecision({
      snapshot: idleSnapshot,
      memoryGuardEnabled: true,
      maxHubMemoryMb: 3072,
      maxMcpChildMemoryMb: 1024,
      memoryRecycleCooldownMin: 30,
      activeRunningConversations: 0,
      lastRecycleAt: null,
      consecutiveMcpBreaches: 0,
      consecutiveHubBreaches: 2,
    });
    expect(restart.action).toBe('restart-hub');
  });

  it('blocks all automatic recycles when conversations are running, count is unknown, or cooldown is active', () => {
    const snapshot = makeSnapshot({ hubFootprintMb: 5000, treeTotalFootprintMb: 5200 });

    const running = evaluateMemoryGuardDecision({
      snapshot,
      memoryGuardEnabled: true,
      maxHubMemoryMb: 3072,
      maxMcpChildMemoryMb: 1024,
      memoryRecycleCooldownMin: 30,
      activeRunningConversations: 2,
      lastRecycleAt: null,
      consecutiveMcpBreaches: 0,
      consecutiveHubBreaches: 3,
    });
    expect(running.action).toBe('defer');

    const unknown = evaluateMemoryGuardDecision({
      snapshot,
      memoryGuardEnabled: true,
      maxHubMemoryMb: 3072,
      maxMcpChildMemoryMb: 1024,
      memoryRecycleCooldownMin: 30,
      activeRunningConversations: null,
      lastRecycleAt: null,
      consecutiveMcpBreaches: 0,
      consecutiveHubBreaches: 3,
    });
    expect(unknown.action).toBe('defer');

    const nowMs = Date.parse('2027-01-03T01:00:00.000Z');
    const cooldown = evaluateMemoryGuardDecision({
      snapshot,
      memoryGuardEnabled: true,
      maxHubMemoryMb: 3072,
      maxMcpChildMemoryMb: 1024,
      memoryRecycleCooldownMin: 30,
      activeRunningConversations: 0,
      lastRecycleAt: '2027-01-03T00:45:00.000Z',
      consecutiveMcpBreaches: 0,
      consecutiveHubBreaches: 3,
      nowMs,
    });
    expect(cooldown.action).toBe('defer');
    expect(cooldown.reason).toContain('cooldown');

    const disabled = evaluateMemoryGuardDecision({
      snapshot,
      memoryGuardEnabled: false,
      maxHubMemoryMb: 3072,
      maxMcpChildMemoryMb: 1024,
      memoryRecycleCooldownMin: 30,
      activeRunningConversations: 0,
      lastRecycleAt: null,
      consecutiveMcpBreaches: 5,
      consecutiveHubBreaches: 5,
    });
    expect(disabled.action).toBe('none');
  });
});
