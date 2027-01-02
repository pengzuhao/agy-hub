# AGY Hub

**Single-instance Antigravity Hub daemon manager, workspace auto-discovery, and native Sidebar MCP App UI for macOS.**

Run **one shared local `agy --hub`** process across all Antigravity IDE windows—eliminating cross-window session desync and competing annotation overwrites—while keeping each window's sidebar isolated to its own workspace and offering instant one-click rollback to IDE default mode.

English | [简体中文](./README.zh-CN.md)

[![Node.js 20+](https://img.shields.io/badge/Node.js-20%2B-339933.svg?style=flat-square&logo=node.js&logoColor=white)](package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6.svg?style=flat-square&logo=typescript&logoColor=white)](tsconfig.json)
[![macOS launchd](https://img.shields.io/badge/macOS-launchd-111827.svg?style=flat-square&logo=apple&logoColor=white)](docs/architecture.md)
[![MCP App](https://img.shields.io/badge/MCP-Stdio%20%2B%20Sidebar%20App-0EA5E9.svg?style=flat-square)](plugins/antigravity/README.md)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg?style=flat-square)](LICENSE)

[Architecture](./docs/architecture.md) · [Antigravity Plugin](./plugins/antigravity/README.md) · [Contributing](./CONTRIBUTING.md) · [Security](./SECURITY.md)

---

## Why AGY Hub?

When you open multiple Antigravity IDE windows simultaneously, each window spawns its own `agy --hub` process by default. Competing local hubs race over `~/.gemini/antigravity/annotations/`, causing archived or pinned conversations to desync across windows and leaving stale `agy --hub` processes behind after binary upgrades.

AGY Hub solves this cleanly without altering the official `agy` binary:

1. **One Shared `agy --hub`, Full IDE Compatibility**: Hosts a single official `agy --hub` behind a built-in loopback reverse proxy (`127.0.0.1:4400`, managed by macOS `launchd` `com.local.agy-hub`), writing a clean fragment-free `http://127.0.0.1:4400` into `antigravity.serverUrl` and bridging per-window CSRF headers so **Chat, Generate Commit Message, and Inline Completion** all work seamlessly across every window.
2. **Per-Window Sidebar & Notification Isolation**: Keeps each IDE window's conversation list scoped to its active repository (`Projects` grouping + `Current workspace` filter in `state.vscdb`) and filters `ShowBrowserNotification` popups in the loopback proxy by conversation workspace so completion/approval toasts only pop up in the owning window instead of fanning out to every open IDE window.
3. **Zero-Quit In-Place Window Reload (`IDE Bridge`)**: Ships a lightweight companion VSIX (`agy-hub-local.agy-hub-bridge`) that watches `~/.agy-hub/reload-trigger.json` and reloads open IDE windows in place when the hub starts, restarts, adopts directories, or rolls back.
4. **Automatic Workspace Discovery & Idle Auto-Adopt**: Scans running `agy --hub` flags, `globalStorage/storage.json`, and recent `workspaceStorage` (including `.code-workspace` files). Adopt new directories with one click in the Sidebar UI, or turn on **Auto-Adopt on Idle** (waits until `ListConversations` reports zero active turns before restarting).
5. **Stray Process & Stale Binary Detection**: Audits all running `agy --hub` processes (`ps` + `lsof` executable inode comparison) to flag stray hubs and outdated binaries after `agy` upgrades, and cleans them safely without ever touching the managed hub PID.
6. **Loopback-Only & Instant Rollback**: Strictly refuses non-loopback URLs, redacts `#t=`, CSRF, and Bearer tokens from logs/state/UI, backs up IDE config once (`*.agy-hub.bak`), and restores IDE default mode in one click (`agy-hub rollback`).
7. **Idle Memory Guard & Heavy MCP Leak Recycling**: Samples real macOS `footprint` memory across the `agy --hub` process tree (including compressed/swapped pages; falls back to RSS on non-macOS) with 4 safety guards (0 running conversations, 2 consecutive breaches, cooldown window, and protection for active non-MCP background workloads). Recycles leaking MCP children individually first, or gracefully restarts the hub when fully idle.
8. **Built-in Single-Instance Streamable HTTP MCP Mux Gateway**: Serves shared MCP endpoints at `/__agy_hub__/mcp/<id>` behind the loopback proxy (zero-subprocess built-in `hub`; lazy single-process stdio upstreams with JSON-RPC ID remapping, full `_meta` passthrough, crash auto-recovery, and idle timeout stop). Switch and roll back anytime via `agy-hub mux sync` and `agy-hub mux restore`.

---

## System Architecture

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/architecture/agy-hub-architecture.dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/architecture/agy-hub-architecture.light.png">
  <img alt="AGY Hub System Architecture" src="docs/architecture/agy-hub-architecture.light.png" width="100%">
</picture>

> Explore the interactive diagram in [`docs/architecture/agy-hub-architecture.html`](docs/architecture/agy-hub-architecture.html) (vector exports: [Light SVG](docs/architecture/agy-hub-architecture.light.svg) · [Dark SVG](docs/architecture/agy-hub-architecture.dark.svg)). Full technical design in [`docs/architecture.md`](docs/architecture.md).

**At a Glance:**
- **Unified Control Plane**: Both the `agy-hub` CLI (`src/cli/index.ts`) and the Antigravity MCP Stdio + Sidebar App server (`src/mcp/server.ts`) call a single `AgyHubController` (`src/core/controller.ts`).
- **Managed Daemon Lifecycle**: `src/core/launchd.ts` configures macOS `launchd` (`com.local.agy-hub`) to run `src/daemon/supervisor.ts`, which spawns one official `agy --hub` child on `127.0.0.1`, holds its CSRF token in memory, rotates redacted logs, and polls `/healthz`.
- **Safe IDE Synchronization**: `src/core/ide-settings.ts`, `src/core/sidebar-prefs.ts`, and `src/core/ide-bridge.ts` handle atomic JSONC `settings.json` updates, SQLite `state.vscdb` sidebar isolation, and nonce-deduplicated in-place window reloads.

---

## Core Workflow

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/architecture/agy-hub-workflow.dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/architecture/agy-hub-workflow.light.png">
  <img alt="AGY Hub Lifecycle & Sync Workflow" src="docs/architecture/agy-hub-workflow.light.png" width="100%">
</picture>

> Interactive workflow diagram: [`docs/architecture/agy-hub-workflow.html`](docs/architecture/agy-hub-workflow.html) ([Light SVG](docs/architecture/agy-hub-workflow.light.svg) · [Dark SVG](docs/architecture/agy-hub-workflow.dark.svg)).

1. **Discover & Seed**: On first start (if `dirs` is empty), AGY Hub scans running hubs and open Antigravity IDE windows to seed managed workspace directories automatically.
2. **Preflight & Spawn**: `launchd` boots `supervisor.ts`, which verifies `~/.gemini/bin/agy` exists and `127.0.0.1:<port>` is free before spawning `agy --hub` with an in-memory `ANTIGRAVITY_SERVER_CSRF_TOKEN`.
3. **Takeover & Isolate**: Once `agy --hub` emits its loopback bootstrap URL, the supervisor writes `antigravity.serverUrl` atomically into IDE `settings.json` (token redacted from all logs), ensures per-window sidebar isolation in `state.vscdb`, and signals connected IDE Bridge windows to reload in place.
4. **Monitor & Idle Auto-Adopt**: Every `pollIntervalSec` (default `15s`), the supervisor probes `/healthz`, queries running agent turns, rotates logs above 5 MB, and—if `autoAdoptOnIdle` is enabled—merges newly opened IDE directories and restarts cleanly only when `0` conversations are actively running.
5. **Instant Rollback**: Running `agy-hub rollback` (or stopping the hub) removes `antigravity.serverUrl` from `settings.json` and reloads open windows back to Antigravity IDE's built-in per-window mode.

---

## Quickstart

### Requirements

- **macOS** (for `launchd` daemon management, `lsof` binary inode inspection, and Antigravity IDE integration)
- **Node.js 20+** and **npm 10+**
- **Antigravity CLI (`~/.gemini/bin/agy`)** and **Antigravity IDE**
- System `sqlite3`, `python3`, and `zip` (pre-installed on macOS; used for `state.vscdb` isolation updates and `.vsix` packaging)

### One-Command Setup & Verification

Run the bundled setup script to install dependencies (if missing), build, link `agy-hub` globally (`npm link`, avoiding `command not found: agy-hub`), and install the native Antigravity plugin without restarting any currently running hub:

```bash
git clone https://github.com/pengzuhao/agy-hub.git
cd agy-hub
./scripts/setup.sh            # or npm run setup
./scripts/setup.sh --verify   # runs typecheck + build + tests (or npm run verify)
```

> Useful flags: `--dry-run` previews setup steps and runs `mux sync --dry-run`; `--enable-mux` checks for active non-MCP background workloads before restarting the hub and running `agy-hub mux sync` (pass `--force-restart` to skip the workload check).

Reload Antigravity MCP servers (or reopen Antigravity) to see **AGY Hub** in the left sidebar (`global`) and side pane `+` menu (`aux_pane`).

### Start the Shared Hub, Memory Guard & MCP Mux

```bash
# Install the lightweight IDE Bridge VSIX for zero-quit window reloads
agy-hub install-bridge

# Start the launchd-managed shared hub on 127.0.0.1:4400
agy-hub start

# Inspect daemon health, stray processes, memory footprint, and discovered workspaces
agy-hub status
agy-hub memory

# Recycle a single leaking MCP child without touching the hub or background jobs
agy-hub recycle-mcp <pid>

# Preview and enable the built-in Streamable HTTP MCP mux (backs up to *.agy-hub-mux.bak)
agy-hub mux sync --dry-run
agy-hub mux sync

# Clean up any leftover per-window agy --hub processes
agy-hub cleanup-stray

# Anytime: restore MCP configs or Antigravity IDE default per-window mode
agy-hub mux restore
agy-hub rollback --stop
```

---

## CLI Reference

| Command | Description |
| :--- | :--- |
| `agy-hub status [--json]` | Show daemon state, managed port, IDE takeover mode, sidebar isolation status, stray processes, and discovered workspaces |
| `agy-hub start` | Seed workspaces (if empty), apply sidebar isolation, install/bootstrap `com.local.agy-hub` LaunchAgent, and reload connected IDE windows |
| `agy-hub restart` | Restart the `launchd` daemon (`launchctl kickstart -k`) and trigger connected IDE windows to reconnect |
| `agy-hub stop [--keep-ide-url] [--remove-plist]` | Stop the `launchd` service and clear `antigravity.serverUrl` by default (pass `--keep-ide-url` to preserve settings or `--remove-plist` to delete the plist) |
| `agy-hub rollback [--stop]` | Set `takeoverIde: false`, remove `antigravity.serverUrl` from IDE `settings.json`, reload windows, and optionally stop the daemon |
| `agy-hub cleanup-stray` | Reload Bridge-connected IDE windows first (so they drop legacy hubs), then `SIGTERM` any remaining stray non-managed `agy --hub` processes |
| `agy-hub install-bridge` | Install the bundled `dist/ide-bridge/agy-hub-bridge.vsix` companion extension into Antigravity IDE |
| `agy-hub reload-windows` | Write a fresh nonce to `~/.agy-hub/reload-trigger.json` to reload all active IDE Bridge windows in place |
| `agy-hub isolate <on\|off>` | Toggle per-window sidebar conversation isolation (`Projects` grouping + `Current workspace` filter) and reload windows |
| `agy-hub memory [--json]` | Inspect real `footprint` memory usage for the managed `agy --hub` process tree, MCP children, and protected background workloads |
| `agy-hub recycle-mcp <pid>` | Re-verify that `<pid>` is an MCP child under the managed hub and send `SIGTERM` to reclaim its memory |
| `agy-hub mux status [--json]` | Show configured and active endpoints on the built-in Streamable HTTP MCP mux gateway |
| `agy-hub mux sync [--dry-run] [--all]` | Convert eligible local stdio MCP configs to `http://127.0.0.1:<port>/__agy_hub__/mcp/<id>` (creates `*.agy-hub-mux.bak` backups) |
| `agy-hub mux restore [--dry-run]` | Losslessly restore original `mcp_config.json` files from `*.agy-hub-mux.bak` backups |
| `agy-hub logs [-n, --lines <n>]` | Print the latest `n` redacted daemon log lines (default `120`, clamped `10..1000`) |
| `agy-hub mcp` | Start the MCP stdio server for the Antigravity plugin |
| `agy-hub daemon` | Run the foreground supervisor loop (invoked by `launchd`) |

---

## Native Antigravity Plugin & MCP App

`npm run install:agy-plugin` installs `plugins/antigravity/` into `~/.gemini/config/plugins/agy-hub/` and generates `mcp_config.json` pinned to a stable Node symlink (`/opt/homebrew/bin/node` or `/usr/local/bin/node` when present) so Homebrew Node upgrades never break the MCP server.

### Sidebar & Side-Pane Console (`ui://agy-hub/app.html`)

Built as a single self-contained HTML bundle via `esbuild` (enforced `< 750 KB`), the native UI provides three focused tabs:

- **Overview & Processes**: Live daemon status badges, process audit table (highlighting managed hub, stray processes, and stale binaries), one-click Start / Restart / Stop / Reload Windows / Rollback buttons, and toggles for port, IDE takeover, window isolation, and idle auto-adopt.
- **Managed Directories**: Lists configured `--add-dir` paths with existence & active-hub indicators, manual directory add/remove, and auto-discovered IDE workspaces with one-click **Adopt** or **Ignore**.
- **Live Logs**: Tail and clear redacted daemon logs without leaving Antigravity.

### Exposed MCP Tools

To prevent accidental autonomous restarts by LLMs, **model-visible tools are strictly read-only** while state-mutating actions are marked `visibility: ['app']` (invocable only by the user clicking inside the MCP App UI):

| Tool | Visibility | Purpose |
| :--- | :--- | :--- |
| `open_agy_hub` | Model + UI Entrypoint (`global` & `aux_pane`) | Opens the AGY Hub console (optional `tab`: `overview` \| `dirs` \| `logs`) and returns a status summary |
| `hub_status` | Model (read-only) | Returns daemon health, IDE takeover state, sidebar isolation, stray processes, and discovered workspaces |
| `hub_logs` | Model (read-only) | Returns the latest redacted daemon log lines (`10..1000`) |
| `app_get_status` / `app_get_logs` / `app_clear_logs` | App UI only | Live status polling and log management inside the panel |
| `app_control_daemon` | App UI only | `start`, `restart`, `stop`, `rollback`, `reload_windows`, `install_bridge`, `apply_isolation`, `recycle_mcp` |
| `app_update_settings` | App UI only | Update `port`, `takeoverIde`, `autoAdoptOnIdle`, `isolateByWorkspace`, `pollIntervalSec`, `memoryGuardEnabled`, `maxHubMemoryMb`, `maxMcpChildMemoryMb`, `memoryRecycleCooldownMin` |
| `app_manage_dirs` | App UI only | `add`, `remove`, `adopt`, `ignore` workspace directories |
| `app_cleanup_stray` | App UI only | Safely terminate stray non-managed `agy --hub` processes |

---

## Configuration & Environment Overrides

Configuration lives at `~/.agy-hub/config.json` (mode `0600`):

```json
{
  "port": 4400,
  "appDataDir": "antigravity",
  "agyBinPath": "~/.gemini/bin/agy",
  "dirs": [],
  "ignoredDirs": [],
  "takeoverIde": true,
  "autoAdoptOnIdle": false,
  "isolateByWorkspace": true,
  "ideSettingsPath": "~/Library/Application Support/Antigravity IDE/User/settings.json",
  "pollIntervalSec": 15,
  "memoryGuardEnabled": true,
  "maxHubMemoryMb": 3072,
  "maxMcpChildMemoryMb": 1024,
  "memoryRecycleCooldownMin": 30,
  "sharedMcpServers": []
}
```

| Environment Variable | Purpose | Default |
| :--- | :--- | :--- |
| `AGY_HUB_HOME` | Override AGY Hub config, state, trigger, and log directory | `~/.agy-hub` |
| `AGY_HUB_LAUNCHD_LABEL` | Override macOS `launchd` LaunchAgent label | `com.local.agy-hub` |
| `AGY_BIN_PATH` | Override path to the official `agy` binary | `~/.gemini/bin/agy` |
| `AGY_IDE_SETTINGS_PATH` | Override Antigravity IDE `settings.json` path | `~/Library/Application Support/Antigravity IDE/User/settings.json` |
| `AGY_IDE_USER_DIR` | Override Antigravity IDE `User` data directory | `~/Library/Application Support/Antigravity IDE/User` |
| `AGY_IDE_STATE_DB_PATH` | Override Antigravity IDE `globalStorage/state.vscdb` path | `<ideUserDir>/globalStorage/state.vscdb` |
| `AGY_IDE_CLI_PATH` | Override `antigravity-ide` CLI path used for VSIX install | `/Applications/Antigravity IDE.app/Contents/Resources/app/bin/antigravity-ide` |
| `AGY_IDE_EXTENSIONS_DIR` | Override Antigravity IDE extensions directory | `~/.antigravity-ide/extensions` |
| `AGY_HUB_APP_HTML` | Override path to the built MCP App HTML bundle | `dist/mcp/app.html` |

---

## Documentation, Contributing & Security

- Architecture & on-disk invariants: [`docs/architecture.md`](./docs/architecture.md)
- Plugin installation & details: [`plugins/antigravity/README.md`](./plugins/antigravity/README.md)
- Development setup & contribution rules: [`CONTRIBUTING.md`](./CONTRIBUTING.md)
- Threat model, token redaction & vulnerability reporting: [`SECURITY.md`](./SECURITY.md)
- Licensed under the [MIT License](./LICENSE).
