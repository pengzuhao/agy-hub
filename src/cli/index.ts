#!/usr/bin/env node
import { Command } from 'commander';
import { parseLogLinesOption } from '../core/config.js';
import { AgyHubController } from '../core/controller.js';
import { runSupervisor } from '../daemon/supervisor.js';
import { startMcpStdioServer } from '../mcp/server.js';

const program = new Command();

program
  .name('agy-hub')
  .description('Single-instance Antigravity Hub daemon manager and native MCP App plugin')
  .version('0.1.0');

program
  .command('mcp')
  .description('Start the MCP stdio server for the Antigravity AGY Hub plugin')
  .action(async () => {
    await startMcpStdioServer();
  });

program
  .command('daemon')
  .description('Run the long-lived supervisor process (managed by macOS launchd)')
  .action(async () => {
    await runSupervisor();
  });

program
  .command('status')
  .description('Show shared hub status, stray processes, and discovered workspaces')
  .option('--json', 'Output raw JSON snapshot')
  .action(async (opts: { json?: boolean }) => {
    const ctrl = new AgyHubController();
    const s = await ctrl.getStatus();
    if (opts.json) {
      console.log(JSON.stringify(s, null, 2));
      return;
    }
    const internalSuffix =
      s.runtime?.internalHubPort && s.runtime.internalHubPort !== (s.runtime?.port ?? s.config.port)
        ? ` -> internal :${s.runtime.internalHubPort}`
        : '';
    console.log(`State:       ${s.state}`);
    console.log(`Endpoint:    http://127.0.0.1:${s.runtime?.port ?? s.config.port}${internalSuffix}`);
    console.log(`Hub PID:     ${s.runtime?.hubPid ?? '-'}`);
    console.log(`IDE Mode:    ${s.ide.takeoverActive ? `takeover (${s.ide.serverUrlMasked})` : 'default'}`);
    console.log(
      `Isolation:   ${s.sidebarIsolation.isolated ? 'on (Projects + Current workspace)' : `off (groupBy=${s.sidebarIsolation.groupBy ?? 'none'}, current_workspace=${s.sidebarIsolation.currentWorkspaceFilter})`}`
    );
    const isolatedNote =
      s.launchd.isIsolatedHome && !s.launchd.isCustomLabel
        ? ' [isolated AGY_HUB_HOME; global launchd label]'
        : s.launchd.isCustomLabel
          ? ' [custom label]'
          : '';
    console.log(`Data Home:   ${s.launchd.dataHomeDir ?? '-'}`);
    console.log(`launchd:     ${s.launchd.label} (${s.launchd.loaded ? 'loaded' : 'not loaded'})${isolatedNote}`);
    const patchText =
      s.notificationGuardPatched === true
        ? 'patched'
        : s.notificationGuardPatched === false
          ? 'NOT MATCHED (warning)'
          : 'pending';
    console.log(`Guard Patch: ${patchText}`);
    if (s.runtime?.memory) {
      const m = s.runtime.memory;
      console.log(
        `Memory:      tree ${m.treeTotalFootprintMb} MB (hub ${m.hubFootprintMb} MB, mcp ${m.mcpTotalFootprintMb} MB, method=${m.method})`
      );
    } else {
      console.log(
        `Memory:      pending (guard=${s.config.memoryGuardEnabled ? 'on' : 'off'}, hubLimit=${s.config.maxHubMemoryMb}MB, mcpLimit=${s.config.maxMcpChildMemoryMb}MB)`
      );
    }
    const muxList = s.runtime?.sharedMcp ?? [];
    console.log(
      `Shared MCP:  ${s.config.sharedMcpServers.length} configured, ${muxList.filter((x) => x.running).length} active endpoint(s)`
    );
    console.log(`Processes:   ${s.processes.length} total, ${s.strayProcessCount} stray`);
    console.log(`Managed:     ${s.managedDirs.length} dir(s)`);
    console.log(`Discovered:  ${s.discoveredDirs.length} new dir(s)`);
    if (s.runtime?.lastError) {
      console.log(`Last Error:  ${s.runtime.lastError}`);
    }
  });

program
  .command('start')
  .description('Install/start the launchd-managed shared agy --hub daemon')
  .action(async () => {
    const ctrl = new AgyHubController();
    const res = await ctrl.startHub();
    console.log(res.message);
    if (!res.ok) process.exit(1);
  });

program
  .command('restart')
  .description('Restart the launchd-managed shared agy --hub daemon')
  .action(async () => {
    const ctrl = new AgyHubController();
    const res = await ctrl.restartHub();
    console.log(res.message);
    if (!res.ok) process.exit(1);
  });

program
  .command('stop')
  .description('Stop the shared hub daemon (and rollback IDE settings by default)')
  .option('--keep-ide-url', 'Do not clear antigravity.serverUrl from IDE settings.json')
  .option('--remove-plist', 'Also remove the LaunchAgent plist file')
  .action(async (opts: { keepIdeUrl?: boolean; removePlist?: boolean }) => {
    const ctrl = new AgyHubController();
    const res = await ctrl.stopHub({
      rollbackIde: !opts.keepIdeUrl,
      removePlist: Boolean(opts.removePlist),
    });
    console.log(res.message);
  });

program
  .command('rollback')
  .description('Immediately clear antigravity.serverUrl and restore IDE default mode')
  .option('--stop', 'Also stop the background daemon')
  .action(async (opts: { stop?: boolean }) => {
    const ctrl = new AgyHubController();
    const res = await ctrl.rollbackToIdeDefault(Boolean(opts.stop));
    console.log(res.message);
  });

program
  .command('logs')
  .description('Print latest redacted AGY Hub daemon logs')
  .option('-n, --lines <n>', 'Number of lines to display (10..1000)', '120')
  .action(async (opts: { lines: string }) => {
    let lines: number;
    try {
      lines = parseLogLinesOption(opts.lines);
    } catch (err: unknown) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
    const ctrl = new AgyHubController();
    const res = await ctrl.readLogs(lines);
    if (res.lines.length === 0) {
      console.log(`(no logs yet at ${res.logPath})`);
      return;
    }
    console.log(res.lines.join('\n'));
  });

program
  .command('cleanup-stray')
  .description('Reload IDE windows (if Bridge active) and terminate stray non-managed agy --hub processes')
  .action(async () => {
    const ctrl = new AgyHubController();
    const res = await ctrl.cleanupStrayProcesses();
    console.log(res.message);
    if (!res.ok) process.exit(1);
  });

program
  .command('install-bridge')
  .description('Install the lightweight AGY Hub IDE Bridge extension into Antigravity IDE')
  .action(async () => {
    const ctrl = new AgyHubController();
    const res = await ctrl.installIdeBridge();
    console.log(res.message);
    if (!res.ok) process.exit(1);
  });

program
  .command('reload-windows')
  .description('Trigger all connected Antigravity IDE windows to reload in place')
  .action(async () => {
    const ctrl = new AgyHubController();
    const res = await ctrl.reloadIdeWindows('cli-reload');
    console.log(res.message);
    if (!res.ok) process.exit(1);
  });

program
  .command('isolate <mode>')
  .description('Enable or disable per-window workspace conversation isolation (on|off)')
  .action(async (mode: string) => {
    if (mode !== 'on' && mode !== 'off') {
      console.error('Mode must be "on" or "off".');
      process.exit(1);
    }
    const ctrl = new AgyHubController();
    const res = await ctrl.setWorkspaceIsolation(mode === 'on');
    console.log(res.message);
    if (!res.ok) process.exit(1);
  });

program
  .command('memory')
  .description('Inspect real memory footprint of the managed agy --hub process tree')
  .option('--json', 'Output raw JSON snapshot')
  .action(async (opts: { json?: boolean }) => {
    const ctrl = new AgyHubController();
    const { hubPid, snapshot } = await ctrl.inspectMemory();
    if (opts.json) {
      console.log(JSON.stringify({ hubPid, snapshot }, null, 2));
      return;
    }
    if (!hubPid || !snapshot) {
      console.log('No running managed agy --hub process found.');
      return;
    }
    console.log(
      `Hub PID ${hubPid} (method=${snapshot.method}, sampled=${snapshot.sampledAt})`
    );
    console.log(
      `  Tree Total: ${snapshot.treeTotalFootprintMb} MB | Hub Root: ${snapshot.hubFootprintMb} MB | MCP Children: ${snapshot.mcpTotalFootprintMb} MB`
    );
    if (snapshot.heavyMcpChildren.length > 0) {
      console.log('  MCP Children:');
      for (const c of snapshot.heavyMcpChildren) {
        console.log(
          `    PID ${c.pid}\t${c.footprintMb} MB (rss ${c.rssMb} MB)\t${c.name}`
        );
      }
    } else {
      console.log('  MCP Children: (none)');
    }
    if (snapshot.activeNonMcpWorkloads.length > 0) {
      console.log('  Active Non-MCP Workloads (protected from auto-restart):');
      for (const w of snapshot.activeNonMcpWorkloads) {
        console.log(
          `    PID ${w.pid}\t${w.footprintMb} MB\t${w.name}\t${w.command.slice(0, 100)}`
        );
      }
    } else {
      console.log('  Active Non-MCP Workloads: (none)');
    }
  });

program
  .command('recycle-mcp <pid>')
  .description('Safely send SIGTERM to a verified MCP child process under the managed hub')
  .action(async (pidRaw: string) => {
    if (!/^\d+$/.test(pidRaw.trim())) {
      console.error(`Invalid PID "${pidRaw}".`);
      process.exit(1);
    }
    const ctrl = new AgyHubController();
    const res = await ctrl.recycleMcpChild(Number(pidRaw.trim()));
    console.log(res.message);
    if (!res.ok) process.exit(1);
  });

const muxCmd = program
  .command('mux')
  .description('Manage the built-in Streamable HTTP shared MCP gateway');

muxCmd
  .command('status')
  .description('Show configured and active shared MCP gateway endpoints')
  .option('--json', 'Output raw JSON status')
  .action(async (opts: { json?: boolean }) => {
    const ctrl = new AgyHubController();
    const s = await ctrl.getStatus();
    const payload = {
      port: s.config.port,
      baseUrl: `http://127.0.0.1:${s.config.port}/__agy_hub__/mcp/`,
      configured: s.config.sharedMcpServers.map((c) => ({
        id: c.id,
        enabled: c.enabled,
        command: c.command,
        args: c.args,
        envKeys: c.env ? Object.keys(c.env) : [],
        idleTimeoutMin: c.idleTimeoutMin ?? 30,
        sourceConfigPath: c.sourceConfigPath ?? null,
      })),
      runtime: s.runtime?.sharedMcp ?? [],
    };
    if (opts.json) {
      console.log(JSON.stringify(payload, null, 2));
      return;
    }
    console.log(`Mux Base URL: ${payload.baseUrl}`);
    console.log(`Configured:   ${payload.configured.length} external server(s) + built-in "hub"`);
    for (const c of payload.configured) {
      console.log(`  - ${c.id} (${c.enabled ? 'enabled' : 'disabled'}): ${c.command} ${c.args.join(' ')}`);
    }
    if (payload.runtime.length > 0) {
      console.log('Runtime:');
      for (const r of payload.runtime) {
        console.log(
          `  - ${r.id}: running=${r.running} pid=${r.pid ?? '-'} reqs=${r.requestCount}${r.lastError ? ` err=${r.lastError}` : ''}`
        );
      }
    }
  });

muxCmd
  .command('sync')
  .description('Convert eligible local stdio MCP configs to shared Streamable HTTP endpoints')
  .option('--dry-run', 'Preview changes without modifying any files')
  .option('--all', 'Include all stdio MCP servers (including data-agent-kit-plugin)')
  .option('--config-dir <dir>', 'Override ~/.gemini/config directory')
  .option('--json', 'Output raw JSON result')
  .action(
    async (opts: { dryRun?: boolean; all?: boolean; configDir?: string; json?: boolean }) => {
      const ctrl = new AgyHubController();
      const res = await ctrl.syncMcpMux({
        dryRun: Boolean(opts.dryRun),
        includeAll: Boolean(opts.all),
        geminiConfigDir: opts.configDir,
      });
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      console.log(res.message);
      for (const ch of res.changes) {
        console.log(`  [${ch.serverId}] ${ch.configPath}`);
        console.log(`    -> ${ch.serverUrl}`);
        console.log(`    cmd: ${ch.commandPreview}`);
      }
      if (res.skipped.length > 0) {
        console.log(`Skipped ${res.skipped.length} entr(y/ies).`);
      }
    }
  );

muxCmd
  .command('restore')
  .description('Restore original mcp_config.json files from *.agy-hub-mux.bak backups')
  .option('--dry-run', 'Preview backups without modifying any files')
  .option('--config-dir <dir>', 'Override ~/.gemini/config directory')
  .option('--json', 'Output raw JSON result')
  .action(async (opts: { dryRun?: boolean; configDir?: string; json?: boolean }) => {
    const ctrl = new AgyHubController();
    const res = await ctrl.restoreMcpMux({
      dryRun: Boolean(opts.dryRun),
      geminiConfigDir: opts.configDir,
    });
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(res.message);
    for (const r of res.restored) {
      console.log(`  - ${r.configPath}`);
    }
  });

program.parseAsync(process.argv).catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
