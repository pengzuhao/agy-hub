#!/usr/bin/env node
/**
 * Installs AGY Hub as a native Antigravity plugin (`~/.gemini/config/plugins/agy-hub/`).
 * Uses a stable Node symlink (`/opt/homebrew/bin/node` or `/usr/local/bin/node`) when available
 * so Homebrew Node upgrades never break the MCP server entrypoint.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function parseArgs(argv) {
  const opts = {
    target: path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-hub'),
    dryRun: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--target' && argv[i + 1]) {
      opts.target = path.resolve(argv[++i]);
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

async function exists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function resolveStableNodePath() {
  const execPath = process.execPath;
  if (execPath.includes('/opt/homebrew/Cellar/node/') && (await exists('/opt/homebrew/bin/node'))) {
    return '/opt/homebrew/bin/node';
  }
  if (execPath.includes('/usr/local/Cellar/node/') && (await exists('/usr/local/bin/node'))) {
    return '/usr/local/bin/node';
  }
  return execPath;
}

async function copyDir(src, dst) {
  await fs.mkdir(dst, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      await copyDir(s, d);
    } else if (entry.isFile()) {
      await fs.copyFile(s, d);
    }
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(scriptDir, '..');
  const pluginSrc = path.join(repoRoot, 'plugins', 'antigravity');
  const distCliPath = path.join(repoRoot, 'dist', 'cli', 'index.js');
  const distAppHtmlPath = path.join(repoRoot, 'dist', 'mcp', 'app.html');

  if (!(await exists(distCliPath))) {
    throw new Error(`Built CLI not found at ${distCliPath}. Run "npm run build" first.`);
  }
  if (!(await exists(distAppHtmlPath))) {
    throw new Error(`Built MCP App HTML not found at ${distAppHtmlPath}. Run "npm run build" first.`);
  }

  const nodePath = await resolveStableNodePath();
  const mcpConfig = {
    mcpServers: {
      hub: {
        command: nodePath,
        args: [distCliPath, 'mcp'],
        env: {},
      },
    },
  };

  if (!opts.dryRun) {
    await fs.mkdir(opts.target, { recursive: true });
    await copyDir(pluginSrc, opts.target);
    await fs.writeFile(
      path.join(opts.target, 'mcp_config.json'),
      `${JSON.stringify(mcpConfig, null, 2)}\n`,
      'utf8'
    );
  }

  const summary = {
    ok: true,
    dryRun: opts.dryRun,
    targetDir: opts.target,
    mcpServer: mcpConfig.mcpServers.hub,
    appHtml: distAppHtmlPath,
  };

  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(
      opts.dryRun
        ? `[dry-run] Would install AGY Hub plugin to ${opts.target}`
        : `Installed AGY Hub plugin to ${opts.target}`
    );
    console.log(`  MCP: ${nodePath} ${distCliPath} mcp`);
    console.log(`  UI:  ${distAppHtmlPath}`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
