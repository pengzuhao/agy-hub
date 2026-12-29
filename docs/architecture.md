# AGY Hub Architecture

AGY Hub is a **local macOS control plane and native Antigravity MCP App** that consolidates multiple Antigravity IDE windows onto a **single shared `agy --hub` process** hosted by macOS `launchd`. Its core design principle is **non-invasive supervision with reversible state**: it never patches the official `agy` binary, enforces loopback-only networking, keeps bootstrap/CSRF tokens out of logs and state files, and guarantees one-click rollback to Antigravity IDE's built-in per-window mode.

---

## High-Level System Overview

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="architecture/agy-hub-architecture.dark.png">
  <source media="(prefers-color-scheme: light)" srcset="architecture/agy-hub-architecture.light.png">
  <img alt="AGY Hub System Architecture" src="architecture/agy-hub-architecture.light.png" width="100%">
</picture>

> Interactive diagram: [`architecture/agy-hub-architecture.html`](architecture/agy-hub-architecture.html) ([Light SVG](architecture/agy-hub-architecture.light.svg) · [Dark SVG](architecture/agy-hub-architecture.dark.svg)).

---

## On-Disk State & Filesystem Layout

AGY Hub separates its own operational state (`~/.agy-hub/`, overrideable via `AGY_HUB_HOME`) from Antigravity IDE's user configuration, and creates a one-time backup before modifying any IDE-owned file.

| Path | Mode | Role | Owner |
| :--- | :--- | :--- | :--- |
| `~/.agy-hub/config.json` | `0600` | Declarative hub settings (`port`, `dirs`, `ignoredDirs`, `takeoverIde`, `autoAdoptOnIdle`, `isolateByWorkspace`, `pollIntervalSec`) | AGY Hub (`src/core/config.ts`) |
| `~/.agy-hub/state.json` | `0600` | Live runtime snapshot (`supervisorPid`, `hubPid`, `activeDirs`, `runningBinaryInode`, `healthy`, `activeRunningConversations`, redacted `lastError`) | Supervisor (`src/daemon/supervisor.ts`) |
| `~/.agy-hub/logs/agy-hub.log` | `0600` | Redacted daemon & child output log; auto-rotated above 5 MB (retains newest 1 MB on newline boundary) | Supervisor & Controller |
| `~/.agy-hub/reload-trigger.json` | `0600` | Nonce-stamped reload signal (`nonce`, `reason`, `triggeredAt`, optional `targetDirs`) watched by IDE Bridge | IDE Bridge (`src/core/ide-bridge.ts`) |
| `~/.agy-hub/ide-windows/<id>.json` | `0600` | Per-window heartbeat files written every 10s by IDE Bridge (pruned after 30s or dead PID) | IDE Bridge VSIX (`ide-bridge/extension.js`) |
| `~/Library/LaunchAgents/com.local.agy-hub.plist` | `0644` | macOS `launchd` LaunchAgent running `<stableNode> dist/cli/index.js daemon` with `RunAtLoad`, `KeepAlive`, `ThrottleInterval=3` | Launchd Manager (`src/core/launchd.ts`) |
| `~/Library/Application Support/Antigravity IDE/User/settings.json` | `0644` | Atomically updated with loopback `antigravity.serverUrl` and `antigravity.defaultGroupByNone: false` (one-time `.agy-hub.bak` backup preserved) | IDE Settings (`src/core/ide-settings.ts`) |
| `~/Library/Application Support/Antigravity IDE/User/globalStorage/state.vscdb` | IDE default | Parameterized SQLite update to `google.google-antigravity` -> `antigravity-storage` (`projectsGroupBy`, `projectsFilterBy`) with one-time `.agy-hub.bak` backup | Sidebar Prefs (`src/core/sidebar-prefs.ts`) |
| `~/.gemini/config/plugins/agy-hub/` | `0755` | Installed native Antigravity plugin manifest, SVG logo, and generated `mcp_config.json` | Installer (`scripts/install-agy-plugin.mjs`) |

---

## Core Subsystems & Module Boundaries

| Subsystem | Files | Responsibility |
| :--- | :--- | :--- |
| **Shared Contracts & Config** | `src/types.ts`, `src/core/config.ts` | Canonical TypeScript interfaces, `0600` atomic file writes (`tmp` + `rename`), port bounds (`1024..65535`), path normalization/dedup, and regex secret redaction (`#t=`, `--csrf_token`, CSRF headers, JSON token fields, Bearer tokens). |
| **Controller Facade** | `src/core/controller.ts` | Single entry point (`AgyHubController`) shared by CLI and MCP server. Computes `HubStatusSnapshot`, seeds initial directories, coordinates `start`/`restart`/`stop`/`rollback`, directory management, stray process cleanup, and sidebar isolation verification. |
| **macOS launchd Integration** | `src/core/launchd.ts` | Resolves stable Node symlink paths (`/opt/homebrew/bin/node`, `/usr/local/bin/node`), renders XML-escaped LaunchAgent plists, and invokes `launchctl print` / `bootstrap` / `kickstart -k` / `bootout` via `execFile` (no shell interpolation). |
| **Daemon Supervisor & Loopback Proxy** | `src/daemon/supervisor.ts`, `src/daemon/loopback-proxy.ts` | Long-lived process managed by `launchd`. Spawns official `agy --hub` on an ephemeral internal `127.0.0.1` port with in-memory `ANTIGRAVITY_SERVER_CSRF_TOKEN`, fronts it with a strict `Host`/`Origin`-guarded HTTP/1.1 + WebSocket proxy on `127.0.0.1:<port>` that bridges per-window `LanguageServerService` CSRF headers, filters `ShowBrowserNotification` toasts to the owning workspace window (`/__agy_hub__/should-notify`), writes clean fragment-free `http://127.0.0.1:<port>` to `settings.json`, polls `/healthz` + `ListConversations`, rotates logs, and handles idle auto-adopt restarts. |
| **Process & Workspace Scanners** | `src/core/process-scanner.ts`, `src/core/workspace-scanner.ts` | Parses `ps` output for `agy --hub` (ignoring `mic-serve`), compares executable inodes via `lsof` to detect stale binaries, safely `SIGTERM`s verified stray PIDs only, and discovers workspaces across running flags, `storage.json`, `workspaceStorage` (14-day window), and `.code-workspace` files. |
| **IDE Settings & Sidebar Isolation** | `src/core/ide-settings.ts`, `src/core/sidebar-prefs.ts` | Lossless JSONC comment/trailing-comma stripper that refuses to overwrite malformed `settings.json` or write non-loopback URLs; SQLite reader/writer (`sqlite3 -readonly` + parameterized `python3` `BEGIN IMMEDIATE` with `busy_timeout=5000`) preserving unrelated filter keys (`scheduled`, `plugins`). |
| **IDE Bridge VSIX** | `src/core/ide-bridge.ts`, `ide-bridge/extension.js`, `scripts/build-ide-bridge.mjs` | Zero-`vsce` VSIX builder and installer (`agy-hub-local.agy-hub-bridge`). Each open IDE window registers its PID/workspace heartbeat and watches `reload-trigger.json` (`fs.watch` + 10s fallback) with workspaceState nonce deduplication to execute `workbench.action.reloadWindow` without quitting the app. |
| **MCP Server, App UI & CLI** | `src/mcp/server.ts`, `src/mcp-app/*`, `src/cli/index.ts`, `scripts/build-mcp-app.mjs` | `@modelcontextprotocol/sdk` stdio server exposing 3 model-visible read-only/entrypoint tools, 7 `visibility: ['app']` UI-only mutation tools, and the `ui://agy-hub/app.html` single-file esbuild bundle (`< 750 KB`), paired with the `commander` CLI. |

---

## Lifecycle, Synchronization & Recovery Workflow

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="architecture/agy-hub-workflow.dark.png">
  <source media="(prefers-color-scheme: light)" srcset="architecture/agy-hub-workflow.light.png">
  <img alt="AGY Hub Lifecycle & Sync Workflow" src="architecture/agy-hub-workflow.light.png" width="100%">
</picture>

> Interactive workflow diagram: [`architecture/agy-hub-workflow.html`](architecture/agy-hub-workflow.html) ([Light SVG](architecture/agy-hub-workflow.light.svg) · [Dark SVG](architecture/agy-hub-workflow.dark.svg)).

### Key Runtime Invariants

1. **Single-Hub Process Authority**: `state.json` records the exact managed `hubPid` and `runningBinaryInode`. `terminateStrayHubProcesses()` re-scans live `agy --hub` processes before sending `SIGTERM` and unconditionally refuses to signal `managedHubPid` or any non-`agy --hub` process.
2. **Non-Disruptive Idle Auto-Adopt**: When `autoAdoptOnIdle` is enabled, the supervisor polls `POST http://127.0.0.1:<port>/product.v1.ConversationService/ListConversations` using the in-memory CSRF token. It merges newly opened active workspaces (`ide-storage` / `running-process` only—never stale 14-day history) and exits `0` for `launchd` `KeepAlive` restart **only when `activeRunningConversations === 0`**.
3. **Reload-Loop Prevention in IDE Bridge**: Every reload trigger carries a UUID `nonce` and `triggeredAt` timestamp. The VSIX ignores triggers older than 60 seconds, records `lastProcessedNonce` in `context.workspaceState` before calling `workbench.action.reloadWindow`, and seeds stale pre-existing nonces on window activation so windows never enter an infinite reload loop.
4. **Atomic Writes & Fail-Closed JSONC**: All AGY Hub files and IDE `settings.json` writes go to a sibling `.tmp.<pid>.<ts>` file and atomically `rename` into place. If `settings.json` fails JSONC parsing, AGY Hub aborts and surfaces `parseError` instead of overwriting user settings.
5. **Deterministic Rollback**: Calling `rollbackToIdeDefault()` sets `takeoverIde: false`, deletes `antigravity.serverUrl` from `settings.json`, triggers an IDE Bridge reload, and optionally stops `com.local.agy-hub`—restoring native per-window IDE behavior immediately.

---

## Security & Trust Boundaries

- **Strict Loopback Enforcement**: `applyIdeServerUrl()` parses the candidate URL and rejects any host other than `127.0.0.1`, `localhost`, or `[::1]`. Port binding checks and `/healthz` probes target `127.0.0.1` exclusively.
- **In-Memory Token Handling & Redaction**: The supervisor generates a per-run UUID `ANTIGRAVITY_SERVER_CSRF_TOKEN` in memory and intercepts the `#t=...` bootstrap URL directly from the child process stream. `redactSensitive()` scrubs `#t=`, `--csrf_token`, CSRF headers, JSON token keys, and Bearer tokens before any string reaches `agy-hub.log`, `state.json`, CLI output, or MCP tool responses.
- **Model vs. UI Tool Separation**: LLM-accessible MCP tools (`open_agy_hub`, `hub_status`, `hub_logs`) are strictly read-only. All daemon lifecycle, settings, directory, and process-cleanup mutations require explicit user interaction inside the MCP App UI (`visibility: ['app']`) or direct CLI invocation.
- **No Shell Interpolation**: External commands (`launchctl`, `ps`, `lsof`, `sqlite3`, `python3`, `antigravity-ide`, `zip`) are invoked via `execFile` / `spawn` argument arrays, and SQLite writes pass arguments via `argv` (no shell) to parameterized SQL queries (`?` placeholders, see `src/core/sidebar-prefs.ts:154`).
