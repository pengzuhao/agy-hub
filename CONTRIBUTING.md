# Contributing to AGY Hub

Thank you for considering contributing to **AGY Hub**! AGY Hub is a local-first macOS daemon manager, workspace auto-discovery tool, and native Antigravity MCP App designed to keep multi-window Antigravity IDE workflows reliable, transparent, and reversible.

## Development Setup

### Prerequisites

- macOS (required for `launchd`, `lsof`, and Antigravity IDE integration; unit tests also run cross-platform)
- Node.js 20+ and npm 10+
- System `zip` (for `.vsix` packaging) and `sqlite3` / `python3` (for `state.vscdb` sidebar preference tests)

### Install, Typecheck, Build & Test

```bash
git clone https://github.com/pengzuhao/agy-hub.git
cd agy-hub
npm install
npm run typecheck
npm test
npm run build
```

`npm run build` executes three steps:
1. `tsc` — compiles TypeScript into `dist/`
2. `node scripts/build-mcp-app.mjs --strict` — bundles `src/mcp-app/` into single-file `dist/mcp/app.html` (`< 750 KB` cap)
3. `node scripts/build-ide-bridge.mjs` — packages `ide-bridge/` into `dist/ide-bridge/agy-hub-bridge.vsix`

### Local CLI & Plugin Testing

```bash
# Run CLI against an isolated temporary home directory (set AGY_HUB_LAUNCHD_LABEL too to isolate launchd)
AGY_HUB_HOME=/tmp/agy-hub-dev AGY_HUB_LAUNCHD_LABEL=com.local.agy-hub-dev node dist/cli/index.js status --json

# Preview plugin installation without touching ~/.gemini/config/plugins/agy-hub
node scripts/install-agy-plugin.mjs --dry-run --json

# Run Vitest in watch mode
npm run test:watch
```

## Repository Structure

```text
agy-hub/
├── src/
│   ├── types.ts                  # Canonical shared contracts & status snapshots
│   ├── core/
│   │   ├── config.ts             # Config/state/log paths, atomic 0600 writes & redaction
│   │   ├── controller.ts         # Unified AgyHubController facade (CLI + MCP)
│   │   ├── launchd.ts            # macOS LaunchAgent plist generation & launchctl wrapper
│   │   ├── ide-settings.ts       # Safe JSONC parser, loopback guard & settings.json rollback
│   │   ├── sidebar-prefs.ts      # Per-window sidebar isolation in state.vscdb
│   │   ├── ide-bridge.ts         # IDE Bridge VSIX installer, heartbeats & reload triggers
│   │   ├── process-scanner.ts    # ps/lsof agy --hub process & stale-binary audit
│   │   └── workspace-scanner.ts  # Running hub, storage.json & workspaceStorage discovery
│   ├── daemon/
│   │   ├── loopback-proxy.ts     # Host/Origin-guarded HTTP/WS proxy, CSRF bridge & notification filter
│   │   └── supervisor.ts         # launchd-hosted agy --hub supervisor & idle auto-adopt
│   ├── mcp/
│   │   └── server.ts             # MCP stdio server (read-only model tools + app-only UI tools)
│   ├── mcp-app/                  # Native Antigravity Sidebar & Side-Pane UI source
│   └── cli/
│       └── index.ts              # Commander CLI (`agy-hub`)
├── ide-bridge/                   # Lightweight Antigravity IDE companion extension source
├── plugins/antigravity/          # Native Antigravity plugin manifest & assets
├── scripts/                      # MCP App bundler, VSIX packager & plugin installer
├── docs/
│   ├── architecture.md           # Technical architecture & invariants
│   └── architecture/             # Interactive Archify HTML + Light/Dark PNG & SVG diagrams
└── tests/                        # Vitest unit test suites
```

## Engineering & Documentation Guidelines

- **TypeScript strict mode**: Ensure `npm run typecheck`, `npm test`, and `npm run build` all pass cleanly before opening a PR.
- **Never leak tokens or private paths**: Keep `redactSensitive()` active on every log, state, CLI, and MCP output path. Never commit real `#t=` tokens, CSRF tokens, or machine-specific home paths (`/Users/<name>/...`).
- **Loopback-only & safe file writes**: Never allow non-loopback `antigravity.serverUrl` values. Use `atomicWriteFile()` and preserve one-time `.agy-hub.bak` backups before modifying IDE-owned files.
- **No shell injection**: Always invoke external tools (`launchctl`, `ps`, `lsof`, `sqlite3`, `python3`, `antigravity-ide`, `zip`) with `execFile` / `spawn` argument arrays—never construct shell command strings.
- **Keep model-visible MCP tools read-only**: Any daemon-mutating or IDE-mutating MCP tool must carry `_meta: { ui: { visibility: ['app'] } }`.
- **No Mermaid blocks in docs**: Update Archify diagrams in `docs/architecture/` rather than adding raw Mermaid code blocks.
- **Isolated tests**: Unit tests must use temporary directories (`AGY_HUB_HOME`, `AGY_IDE_SETTINGS_PATH`, `AGY_IDE_STATE_DB_PATH`) and never modify the developer's live Antigravity IDE or `launchd` state.

## Submitting a Pull Request

1. Fork the repository and create a focused branch (`feat/idle-adopt-filter`, `fix/jsonc-parser`).
2. Add or update unit tests in `tests/` covering both success and failure paths.
3. Run `npm run typecheck`, `npm test`, and `npm run build`.
4. Open a Pull Request clearly describing the motivation, behavior change, and verification results.
