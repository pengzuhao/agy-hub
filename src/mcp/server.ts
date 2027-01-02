import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { AgyHubController } from '../core/controller.js';
import { getHomeDir, redactSensitive } from '../core/config.js';
import type { ActionResult, HubStatusSnapshot, LogReadResult } from '../types.js';

export const AGY_HUB_APP_RESOURCE_URI = 'ui://agy-hub/app.html';
export const AGY_HUB_APP_MIME_TYPE = 'text/html;profile=mcp-app';
const SERVER_VERSION = '0.1.0';

const APP_ONLY_META = {
  ui: {
    visibility: ['app'] as const,
  },
};

const OPEN_HUB_META = {
  ui: {
    resourceUri: AGY_HUB_APP_RESOURCE_URI,
  },
  'ui/resourceUri': AGY_HUB_APP_RESOURCE_URI,
  'com.google.antigravity/ui': {
    entrypoints: [
      {
        type: 'aux_pane',
        title: 'AGY Hub',
        hideFloatingComposer: true,
      },
      {
        type: 'global',
        title: 'AGY Hub',
      },
    ],
  },
};

const APP_RESOURCE_META = {
  ui: {
    prefersBorder: false,
  },
};

async function loadAppHtml(): Promise<string> {
  const override = process.env.AGY_HUB_APP_HTML;
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    ...(override ? [path.resolve(override)] : []),
    path.resolve(thisDir, 'app.html'),
    path.resolve(thisDir, '..', '..', 'dist', 'mcp', 'app.html'),
  ];
  for (const candidate of candidates) {
    try {
      const content = await fs.readFile(candidate, 'utf8');
      if (content.trim()) return content;
    } catch {
      continue;
    }
  }
  return `<!doctype html><html><body><p>AGY Hub UI bundle not found. Run "npm run build".</p></body></html>`;
}

function summarizeStatus(s: HubStatusSnapshot): string {
  const lines = [
    `AGY Hub status: ${s.state}`,
    `Managed port: 127.0.0.1:${s.config.port}`,
    `IDE takeover: ${s.ide.takeoverActive ? `active (${s.ide.serverUrlMasked})` : 'off (IDE default mode)'}`,
    `Window isolation: ${s.sidebarIsolation.isolated ? 'on (Projects + Current workspace)' : `off (groupBy=${s.sidebarIsolation.groupBy ?? 'none'}, current_workspace=${s.sidebarIsolation.currentWorkspaceFilter})`}`,
    `Managed dirs: ${s.managedDirs.length}, Discovered new dirs: ${s.discoveredDirs.length}`,
    `Processes: ${s.processes.length} total (${s.strayProcessCount} stray)`,
  ];
  if (s.runtime?.memory) {
    lines.push(
      `Memory tree: ${s.runtime.memory.treeTotalFootprintMb} MB (hub ${s.runtime.memory.hubFootprintMb} MB, mcp ${s.runtime.memory.mcpTotalFootprintMb} MB)`
    );
  }
  if (s.binaryUpgradeAvailable) {
    lines.push('Notice: A newer agy binary is installed; restart Hub to upgrade.');
  }
  if (s.runtime?.lastError) {
    lines.push(`Last error: ${s.runtime.lastError}`);
  }
  return lines.join('\n');
}

function appResult<T extends object>(text: string, structured: T) {
  return {
    content: [{ type: 'text' as const, text }],
    structuredContent: structured as unknown as Record<string, unknown>,
  };
}

function errorResult(err: unknown) {
  const msg = redactSensitive(err instanceof Error ? err.message : String(err));
  return {
    isError: true,
    content: [{ type: 'text' as const, text: msg }],
    structuredContent: { ok: false, message: msg } as Record<string, unknown>,
  };
}

export function createAgyHubMcpServer(homeDir = getHomeDir()): McpServer {
  const controller = new AgyHubController(homeDir);
  const server = new McpServer({
    name: 'agy-hub',
    version: SERVER_VERSION,
  });

  // Register MCP App single-file HTML resource
  server.registerResource(
    'AGY Hub Console',
    AGY_HUB_APP_RESOURCE_URI,
    {
      description: 'Interactive console for managing the single shared local agy --hub daemon.',
      mimeType: AGY_HUB_APP_MIME_TYPE,
      _meta: APP_RESOURCE_META,
    },
    async () => ({
      contents: [
        {
          uri: AGY_HUB_APP_RESOURCE_URI,
          mimeType: AGY_HUB_APP_MIME_TYPE,
          text: await loadAppHtml(),
          _meta: APP_RESOURCE_META,
        },
      ],
    })
  );

  // Entrypoint tool: Sidebar ("global") + Side Pane ("aux_pane") + Model callable
  server.registerTool(
    'open_agy_hub',
    {
      title: 'AGY Hub',
      description:
        'Open the AGY Hub management UI panel and return the current shared hub status, stray processes, managed directories, and discovered IDE workspaces.',
      inputSchema: {
        tab: z.enum(['overview', 'dirs', 'logs']).optional(),
      },
      _meta: OPEN_HUB_META,
    },
    async (args) => {
      try {
        const status = await controller.getStatus();
        return appResult(summarizeStatus(status), {
          ok: true,
          initialTab: args?.tab ?? 'overview',
          status,
        });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // Model-readable diagnostic tools (read-only)
  server.registerTool(
    'hub_status',
    {
      title: 'Get AGY Hub Status',
      description:
        'Inspect the shared agy --hub daemon health, IDE takeover state, stray hub processes, and newly discovered IDE workspace directories.',
      inputSchema: {},
    },
    async () => {
      try {
        const status = await controller.getStatus();
        return appResult(summarizeStatus(status), { ok: true, status });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'hub_logs',
    {
      title: 'Read AGY Hub Logs',
      description: 'Read the latest redacted daemon logs from AGY Hub.',
      inputSchema: {
        lines: z.number().int().min(10).max(1000).optional(),
      },
    },
    async (args) => {
      try {
        const result: LogReadResult = await controller.readLogs(args?.lines ?? 150);
        return appResult(
          result.lines.length > 0 ? result.lines.join('\n') : '(log is empty)',
          { ok: true, ...result }
        );
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // App-only mutation & live refresh tools (hidden from model, callable only from UI)
  server.registerTool(
    'app_get_status',
    {
      title: 'Refresh Hub Status',
      description: 'Fetch live AGY Hub status snapshot for the UI.',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      try {
        const status = await controller.getStatus();
        return appResult('ok', { ok: true, status });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'app_get_logs',
    {
      title: 'Fetch Redacted Logs',
      description: 'Fetch latest redacted daemon logs for the UI.',
      inputSchema: {
        lines: z.number().int().min(10).max(1000).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const logs = await controller.readLogs(args?.lines ?? 250);
        return appResult('ok', { ok: true, logs });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'app_clear_logs',
    {
      title: 'Clear Logs',
      description: 'Truncate AGY Hub daemon log file.',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      try {
        const res = await controller.clearLogs();
        return appResult(res.message, res);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'app_control_daemon',
    {
      title: 'Control Hub Daemon',
      description: 'Start, restart, stop, rollback, reload IDE windows, or install IDE Bridge.',
      inputSchema: {
        action: z.enum([
          'start',
          'restart',
          'stop',
          'rollback',
          'reload_windows',
          'install_bridge',
          'apply_isolation',
          'recycle_mcp',
        ]),
        rollbackIde: z.boolean().optional(),
        stopDaemon: z.boolean().optional(),
        enabled: z.boolean().optional(),
        pid: z.number().int().positive().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        let res: ActionResult;
        switch (args.action) {
          case 'start':
            res = await controller.startHub();
            break;
          case 'restart':
            res = await controller.restartHub();
            break;
          case 'stop':
            res = await controller.stopHub({ rollbackIde: args.rollbackIde ?? true });
            break;
          case 'rollback':
            res = await controller.rollbackToIdeDefault(args.stopDaemon ?? false);
            break;
          case 'reload_windows':
            res = await controller.reloadIdeWindows('ui-button');
            break;
          case 'install_bridge':
            res = await controller.installIdeBridge();
            break;
          case 'apply_isolation':
            res = await controller.setWorkspaceIsolation(args.enabled ?? true);
            break;
          case 'recycle_mcp':
            res = await controller.recycleMcpChild(args.pid ?? 0);
            break;
        }
        return appResult(res.message, res);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'app_update_settings',
    {
      title: 'Update Hub Settings',
      description:
        'Update port, takeoverIde, autoAdoptOnIdle, isolateByWorkspace, pollIntervalSec, or memory guard thresholds.',
      inputSchema: {
        port: z.number().int().min(1024).max(65535).optional(),
        takeoverIde: z.boolean().optional(),
        autoAdoptOnIdle: z.boolean().optional(),
        isolateByWorkspace: z.boolean().optional(),
        pollIntervalSec: z.number().int().min(5).max(300).optional(),
        memoryGuardEnabled: z.boolean().optional(),
        maxHubMemoryMb: z.number().int().min(512).max(32768).optional(),
        maxMcpChildMemoryMb: z.number().int().min(128).max(16384).optional(),
        memoryRecycleCooldownMin: z.number().int().min(5).max(1440).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await controller.updateSettings(args);
        return appResult(res.message, res);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'app_manage_dirs',
    {
      title: 'Manage Workspace Directories',
      description: 'Add, remove, adopt, or ignore workspace directories for the shared hub.',
      inputSchema: {
        action: z.enum(['add', 'remove', 'adopt', 'ignore']),
        path: z.string().optional(),
        paths: z.array(z.string()).optional(),
        restartNow: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        let res: ActionResult;
        switch (args.action) {
          case 'add':
            res = await controller.addDir(args.path ?? '', args.restartNow ?? false);
            break;
          case 'remove':
            res = await controller.removeDir(args.path ?? '', args.restartNow ?? false);
            break;
          case 'adopt':
            res = await controller.adoptDiscoveredDirs(
              args.paths ?? (args.path ? [args.path] : []),
              args.restartNow ?? true
            );
            break;
          case 'ignore':
            res = await controller.ignoreDiscoveredDir(args.path ?? '');
            break;
        }
        return appResult(res.message, res);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'app_cleanup_stray',
    {
      title: 'Clean Stray Processes',
      description: 'Safely terminate stray non-managed agy --hub processes.',
      inputSchema: {
        pids: z.array(z.number().int().positive()).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await controller.cleanupStrayProcesses(args?.pids);
        return appResult(res.message, res);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  return server;
}

export async function startMcpStdioServer(homeDir = getHomeDir()): Promise<void> {
  const server = createAgyHubMcpServer(homeDir);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
