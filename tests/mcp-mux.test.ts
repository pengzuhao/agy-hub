import { promises as fs } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getDefaultConfig, saveConfig } from '../src/core/config.js';
import {
  MUX_BACKUP_SUFFIX,
  restoreMcpMuxConfigs,
  syncMcpMuxConfigs,
} from '../src/core/mcp-mux-sync.js';
import { allocateFreeLoopbackPort, startLoopbackProxy } from '../src/daemon/loopback-proxy.js';
import { McpMuxManager } from '../src/daemon/mcp-mux.js';

const MOCK_MCP_SCRIPT = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let calls = 0;
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'mock-mcp', version: '1.0.0' },
        _meta: { pid: process.pid }
      }
    }) + '\\n');
    return;
  }
  if (msg.method === 'notifications/initialized') return;
  if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [{ name: 'echo_pid', description: 'echo', inputSchema: { type: 'object' }, _meta: { ui: { resourceUri: 'ui://mock/app.html' } } }]
      }
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/call') {
    calls++;
    if (msg.params && msg.params.name === 'slow_crash') {
      setTimeout(() => process.exit(2), 40);
      return;
    }
    const val = msg.params && msg.params.arguments ? msg.params.arguments.tag : '';
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        content: [{ type: 'text', text: process.pid + ':' + calls + ':' + val }],
        structuredContent: { pid: process.pid, calls, tag: val, token: process.env.SECRET_FLAG || '' }
      }
    }) + '\\n');
  }
});
`;

async function rpcPost(
  port: number,
  serverId: string,
  body: unknown,
  headers: Record<string, string> = {}
) {
  const res = await fetch(`http://127.0.0.1:${port}/__agy_hub__/mcp/${serverId}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return {
    status: res.status,
    json: text ? (JSON.parse(text) as Record<string, unknown>) : null,
  };
}

describe('mcp-mux gateway & config sync', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('multiplexes concurrent clients over one stdio upstream, preserves _meta, and auto-recovers after crash', async () => {
    const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-hub-mux-test-'));
    tempDirs.push(tmpHome);

    const listenPort = await allocateFreeLoopbackPort();
    const upstreamPort = await allocateFreeLoopbackPort(listenPort);

    const mux = new McpMuxManager(tmpHome, [
      {
        id: 'mock',
        command: process.execPath,
        args: ['-e', MOCK_MCP_SCRIPT],
        env: { SECRET_FLAG: 'test-env-ok' },
        enabled: true,
        idleTimeoutMin: 5,
      },
    ]);

    const proxy = await startLoopbackProxy({
      listenPort,
      upstreamPort,
      hubCsrfToken: 'test-csrf',
      handleMcpMuxRequest: (req, res, serverId) => mux.handleHttpRequest(req, res, serverId),
    });

    try {
      // 1) Two concurrent clients initialize & call tools -> must share a single PID
      const [initA, initB] = await Promise.all([
        rpcPost(listenPort, 'mock', {
          jsonrpc: '2.0',
          id: 'a-1',
          method: 'initialize',
          params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'cA', version: '1' } },
        }),
        rpcPost(listenPort, 'mock', {
          jsonrpc: '2.0',
          id: 'b-1',
          method: 'initialize',
          params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'cB', version: '1' } },
        }),
      ]);
      expect(initA.status).toBe(200);
      expect(initB.status).toBe(200);
      const pidA = ((initA.json?.result as Record<string, unknown>)?._meta as Record<string, unknown>)?.pid;
      const pidB = ((initB.json?.result as Record<string, unknown>)?._meta as Record<string, unknown>)?.pid;
      expect(typeof pidA).toBe('number');
      expect(pidA).toBe(pidB);

      // 2) _meta preserved on tools/list
      const toolsList = await rpcPost(listenPort, 'mock', {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
      });
      const tools = ((toolsList.json?.result as Record<string, unknown>)?.tools ?? []) as Array<Record<string, unknown>>;
      expect(tools[0]?._meta).toEqual({ ui: { resourceUri: 'ui://mock/app.html' } });

      // 3) Concurrent calls remap IDs cleanly and share one PID
      const [callA, callB] = await Promise.all([
        rpcPost(listenPort, 'mock', {
          jsonrpc: '2.0',
          id: 99,
          method: 'tools/call',
          params: { name: 'echo_pid', arguments: { tag: 'A' } },
        }),
        rpcPost(listenPort, 'mock', {
          jsonrpc: '2.0',
          id: 99,
          method: 'tools/call',
          params: { name: 'echo_pid', arguments: { tag: 'B' } },
        }),
      ]);
      const scA = (callA.json?.result as Record<string, unknown>)?.structuredContent as Record<string, unknown>;
      const scB = (callB.json?.result as Record<string, unknown>)?.structuredContent as Record<string, unknown>;
      expect(scA.pid).toBe(pidA);
      expect(scB.pid).toBe(pidA);
      expect(scA.token).toBe('test-env-ok');
      expect(new Set([scA.tag, scB.tag])).toEqual(new Set(['A', 'B']));

      // 4) Built-in `hub` endpoint serves tools/list + UI resource with zero child spawn
      const hubInit = await rpcPost(listenPort, 'hub', {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0' },
        },
      });
      expect(hubInit.status).toBe(200);
      expect(hubInit.json?.result).toBeTruthy();

      const hubTools = await rpcPost(listenPort, 'hub', {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
      });
      const hubToolList = ((hubTools.json?.result as Record<string, unknown>)?.tools ?? []) as Array<{ name: string }>;
      expect(hubToolList.some((t) => t.name === 'open_agy_hub')).toBe(true);

      const hubRes = await rpcPost(listenPort, 'hub', {
        jsonrpc: '2.0',
        id: 3,
        method: 'resources/read',
        params: { uri: 'ui://agy-hub/app.html' },
      });
      const contents = ((hubRes.json?.result as Record<string, unknown>)?.contents ?? []) as Array<{ uri: string; text: string }>;
      expect(contents[0]?.uri).toBe('ui://agy-hub/app.html');
      expect(contents[0]?.text).toContain('AGY Hub');

      // 5) Negative: crashing upstream rejects in-flight request explicitly, then respawns new PID
      const crashRes = await rpcPost(listenPort, 'mock', {
        jsonrpc: '2.0',
        id: 50,
        method: 'tools/call',
        params: { name: 'slow_crash', arguments: {} },
      });
      expect(crashRes.status).toBe(200);
      expect((crashRes.json?.error as Record<string, unknown>)?.code).toBe(-32603);

      const recovered = await rpcPost(listenPort, 'mock', {
        jsonrpc: '2.0',
        id: 51,
        method: 'tools/call',
        params: { name: 'echo_pid', arguments: { tag: 'after' } },
      });
      const scRecovered = (recovered.json?.result as Record<string, unknown>)?.structuredContent as Record<string, unknown>;
      expect(typeof scRecovered.pid).toBe('number');
      expect(scRecovered.pid).not.toBe(pidA);

      // 6) Negative: unknown serverId returns 404, invalid Host returns 403
      const notFound = await rpcPost(listenPort, 'does-not-exist', {
        jsonrpc: '2.0',
        id: 1,
        method: 'ping',
      });
      expect(notFound.status).toBe(404);

      const badHostStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port: listenPort,
            path: '/__agy_hub__/mcp/hub',
            method: 'POST',
            headers: {
              Host: 'evil.example',
              'Content-Type': 'application/json',
            },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          }
        );
        req.on('error', reject);
        req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }));
      });
      expect(badHostStatus).toBe(403);
    } finally {
      await mux.closeAll();
      await proxy.close();
    }
  });

  it('syncs plugin configs with ${PLUGIN_ROOT} expansion and restores losslessly', async () => {
    const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-hub-sync-home-'));
    const tmpGemini = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-hub-sync-gemini-'));
    tempDirs.push(tmpHome, tmpGemini);

    const cfg = getDefaultConfig();
    cfg.port = 4455;
    await saveConfig(cfg, tmpHome);

    const blenderDir = path.join(tmpGemini, 'plugins', 'blender');
    const hubDir = path.join(tmpGemini, 'plugins', 'agy-hub');
    await fs.mkdir(blenderDir, { recursive: true });
    await fs.mkdir(hubDir, { recursive: true });

    const rootCfgPath = path.join(tmpGemini, 'mcp_config.json');
    const blenderCfgPath = path.join(blenderDir, 'mcp_config.json');
    const hubCfgPath = path.join(hubDir, 'mcp_config.json');

    const rootOrig = JSON.stringify(
      {
        mcpServers: {
          'mcp-for-blender': { command: '/usr/bin/uvx', args: ['mcp-for-blender'] },
          remote: { serverUrl: 'https://example.com/mcp' },
        },
      },
      null,
      2
    ) + '\n';
    const blenderOrig = JSON.stringify(
      {
        mcpServers: {
          blender: {
            command: 'node',
            args: ['${PLUGIN_ROOT}/scripts/launch.mjs', '--transport', 'stdio'],
            env: { PLUGIN_DIR: '${PLUGIN_ROOT}' },
          },
        },
      },
      null,
      2
    ) + '\n';
    const hubOrig = JSON.stringify(
      {
        mcpServers: {
          hub: { command: '/opt/homebrew/bin/node', args: ['/repo/agy-hub/dist/cli/index.js', 'mcp'] },
        },
      },
      null,
      2
    ) + '\n';

    await fs.writeFile(rootCfgPath, rootOrig);
    await fs.writeFile(blenderCfgPath, blenderOrig);
    await fs.writeFile(hubCfgPath, hubOrig);

    // Dry run must not mutate any files
    const dry = await syncMcpMuxConfigs({
      homeDir: tmpHome,
      geminiConfigDir: tmpGemini,
      dryRun: true,
    });
    expect(dry.changes.map((c) => c.serverId).sort()).toEqual([
      'blender',
      'hub',
      'mcp-for-blender',
    ]);
    expect(await fs.readFile(blenderCfgPath, 'utf8')).toBe(blenderOrig);

    // Real sync writes serverUrl + backups + expanded ${PLUGIN_ROOT}
    const synced = await syncMcpMuxConfigs({
      homeDir: tmpHome,
      geminiConfigDir: tmpGemini,
      dryRun: false,
    });
    expect(synced.changes).toHaveLength(3);
    const updatedBlender = JSON.parse(await fs.readFile(blenderCfgPath, 'utf8'));
    expect(updatedBlender.mcpServers.blender).toEqual({
      serverUrl: 'http://127.0.0.1:4455/__agy_hub__/mcp/blender',
    });
    const updatedHub = JSON.parse(await fs.readFile(hubCfgPath, 'utf8'));
    expect(updatedHub.mcpServers.hub).toEqual({
      serverUrl: 'http://127.0.0.1:4455/__agy_hub__/mcp/hub',
    });
    const savedCfg = JSON.parse(await fs.readFile(path.join(tmpHome, 'config.json'), 'utf8'));
    const blenderEntry = savedCfg.sharedMcpServers.find((s: { id: string }) => s.id === 'blender');
    expect(blenderEntry.args[0]).toBe(`${blenderDir}/scripts/launch.mjs`);
    expect(blenderEntry.env.PLUGIN_DIR).toBe(blenderDir);
    expect(savedCfg.sharedMcpServers.some((s: { id: string }) => s.id === 'hub')).toBe(false);

    // Restore restores exact originals and removes backups
    const restored = await restoreMcpMuxConfigs({ geminiConfigDir: tmpGemini });
    expect(restored.restored).toHaveLength(3);
    expect(await fs.readFile(rootCfgPath, 'utf8')).toBe(rootOrig);
    expect(await fs.readFile(blenderCfgPath, 'utf8')).toBe(blenderOrig);
    expect(await fs.readFile(hubCfgPath, 'utf8')).toBe(hubOrig);
    await expect(fs.access(`${blenderCfgPath}${MUX_BACKUP_SUFFIX}`)).rejects.toThrow();
  });
});
