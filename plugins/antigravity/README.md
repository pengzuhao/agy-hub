# AGY Hub Antigravity Plugin

Native Antigravity **Left Sidebar (`global`)** and **Right Side Pane (`aux_pane`)** control console for running a single shared local `agy --hub` daemon across multiple Antigravity IDE windows.

## Installation

From the repository root:

```bash
npm install
npm run build
npm run install:agy-plugin
```

The installer copies this plugin bundle to `~/.gemini/config/plugins/agy-hub/` and writes `mcp_config.json` pinned to a stable Node symlink (`/opt/homebrew/bin/node` or `/usr/local/bin/node` when available) so Node upgrades do not break the MCP server.

Preview without writing files:

```bash
node scripts/install-agy-plugin.mjs --dry-run --json
```

After installation, reload MCP servers in Antigravity (or reopen the app) to access **AGY Hub** from the sidebar or side-pane `+` menu.

## Included Files

- `plugin.json` — Plugin metadata, display name, SVG icon path, and suggested prompts
- `assets/logo.svg` — Sidebar icon asset
- `mcp_config.json` — Generated during `npm run install:agy-plugin` (points Antigravity to `dist/cli/index.js mcp`)

## Capabilities

- Single macOS `launchd`-managed `agy --hub` daemon (`RunAtLoad`, `KeepAlive`, 5 MB log rotation)
- Stray `agy --hub` process and stale binary inode audit with one-click cleanup
- Automatic IDE workspace discovery with one-click adoption and optional idle auto-adopt
- Per-window sidebar conversation isolation (`Projects` grouping + `Current workspace` filter)
- Companion IDE Bridge VSIX for zero-quit in-place window reloads
- Safe atomic IDE takeover (`antigravity.serverUrl`) and one-click rollback to IDE default mode
- Strictly read-only model tools (`open_agy_hub`, `hub_status`, `hub_logs`); all mutations are restricted to interactive UI controls (`visibility: ['app']`)
