# Security Policy

## Local-First Privacy & Threat Model

**AGY Hub** manages a local macOS `agy --hub` daemon and synchronizes Antigravity IDE windows strictly on your machine. It sends zero telemetry, opens zero public network ports, and enforces strict token hygiene:

- **Loopback-Only Reverse Proxy, Host/Origin Guard & URL Validation**:
  - `supervisor.ts` binds the internal `agy --hub` process on a private ephemeral `127.0.0.1` port and exposes the configured port (`127.0.0.1:4400`) through `src/daemon/loopback-proxy.ts`.
  - Every HTTP and WebSocket request to the proxy validates `Host` (`127.0.0.1:<port>` / `localhost:<port>` / `[::1]:<port>`) to block DNS rebinding, and validates `Origin` (allowing only same-origin loopback and `vscode-webview://` / `vscode-file://`, rejecting third-party sites and `Origin: null` with `403`).
  - `supervisor.ts` passes a clean fragment-free loopback URL (`http://127.0.0.1:<port>`, no `#t=` bootstrap token stored in `settings.json`) to `applyIdeServerUrl()`, which rejects any non-loopback host, unsupported protocol, or embedded credentials.
- **In-Memory Token Handling, Scoped CSRF Bridging & Output Redaction**:
  - Per-run `ANTIGRAVITY_SERVER_CSRF_TOKEN` values are generated with `crypto.randomUUID()` and kept strictly in process memory.
  - Because each Antigravity IDE window generates its own per-window CSRF UUID for `LanguageServerService` RPCs (Generate Commit Message, Inline Completion), the loopback proxy bridges non-empty `x-codeium-csrf-token` headers to the shared hub's in-memory token **strictly on `/exa.language_server_pb.LanguageServerService/<Method>` paths** (blocking path traversal and never bridging WebSocket upgrades or high-privilege `ConversationService` / `/auth/mint` endpoints for unknown tokens) only after `Host` and `Origin` checks pass. Requests without a CSRF header are never auto-authenticated.
  - `redactSensitive()` scrubs `#t=`, `--csrf_token`, CSRF headers, JSON token keys, and `Bearer` tokens before any string reaches logs, `state.json`, CLI stdout, or MCP responses.
- **Restrictive File Permissions & Safe Atomic Writes**:
  - `~/.agy-hub/config.json`, `state.json`, `logs/agy-hub.log`, `reload-trigger.json`, and `ide-windows/*.json` are written with mode `0600` using temp-file + atomic `rename`.
  - Before modifying Antigravity IDE's `settings.json` or `globalStorage/state.vscdb`, AGY Hub creates a one-time `.agy-hub.bak` backup and fails closed on malformed JSONC instead of overwriting user configuration.
- **Least-Privilege MCP Surface**:
  - Tools exposed to AI models (`open_agy_hub`, `hub_status`, `hub_logs`) are strictly read-only.
  - All state-changing actions (`start`, `restart`, `stop`, `rollback`, settings updates, directory changes, stray process termination) are marked `visibility: ['app']` so they can only be triggered by explicit user clicks in the native MCP App UI or direct CLI commands.
- **Command & SQL Injection Prevention**:
  - All system tools (`launchctl`, `ps`, `lsof`, `sqlite3`, `python3`, `antigravity-ide`, `zip`) are invoked via `execFile` / `spawn` argument arrays without a shell.
  - `state.vscdb` updates pass the database path and serialized JSON via `argv` (`execFile` argument array, no shell) to a parameterized Python `sqlite3` query (`?` placeholders, see `src/core/sidebar-prefs.ts:154`) with `PRAGMA busy_timeout = 5000` and `BEGIN IMMEDIATE`.
- **Guarded Process Termination**:
  - `terminateStrayHubProcesses()` re-verifies every target PID against live `agy --hub` processes (excluding `mic-serve`) and refuses to signal the managed hub PID or any unrelated process.

## Important Caveats

- Antigravity IDE requires `antigravity.serverUrl` inside `~/Library/Application Support/Antigravity IDE/User/settings.json` while takeover mode is active. AGY Hub writes only a clean, fragment-free loopback proxy URL (`http://127.0.0.1:<port>`, without any `#t=` bootstrap token) and keeps the shared hub's CSRF token strictly in process memory. Protect your user account with macOS FileVault and standard home-directory permissions.
- Running `agy-hub rollback` or `agy-hub stop` immediately removes `antigravity.serverUrl` from `settings.json`.

## Reporting a Vulnerability

If you discover a security issue—such as:
- A token redaction bypass leaking `#t=` or CSRF tokens into logs, `state.json`, or MCP responses,
- A non-loopback `serverUrl` injection or JSONC corruption bug in `src/core/ide-settings.ts`,
- A process-matching bug allowing `cleanup-stray` to signal unintended PIDs,
- An MCP tool privilege escalation allowing a model to invoke `app_*` mutation tools,

please report it privately via GitHub Security Advisories (or directly to the maintainers) rather than opening a public issue. Include:

1. Affected version/commit and macOS / Node.js versions.
2. Minimal reproduction steps using synthetic/redacted paths and dummy tokens.
3. Expected vs. observed behavior.

We aim to acknowledge reports within 72 hours and ship a verified fix promptly.
