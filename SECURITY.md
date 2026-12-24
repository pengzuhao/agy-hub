# Security Policy

## Local-First Privacy & Threat Model

**AGY Hub** manages a local macOS `agy --hub` daemon and synchronizes Antigravity IDE windows strictly on your machine. It sends zero telemetry, opens zero public network ports, and enforces strict token hygiene:

- **Loopback-Only Binding & URL Validation**:
  - The supervisor checks port availability and probes `/healthz` strictly on `127.0.0.1`.
  - `applyIdeServerUrl()` parses every candidate URL and refuses to write any host other than `127.0.0.1` or `localhost` into `settings.json`.
- **In-Memory Token Handling & Output Redaction**:
  - Per-run `ANTIGRAVITY_SERVER_CSRF_TOKEN` values are generated with `crypto.randomUUID()` and kept strictly in process memory.
  - Bootstrap URLs (`#t=...`) emitted by `agy --hub` are captured in memory to update IDE `settings.json` and are scrubbed by `redactSensitive()` (covering `#t=`, `--csrf_token`, `x-antigravity-csrf-token` / `x-codeium-csrf-token`, JSON token fields, and `Bearer` tokens) before reaching logs, `state.json`, CLI stdout, or MCP responses.
- **Restrictive File Permissions & Safe Atomic Writes**:
  - `~/.agy-hub/config.json`, `state.json`, `logs/agy-hub.log`, `reload-trigger.json`, and `ide-windows/*.json` are written with mode `0600` using temp-file + atomic `rename`.
  - Before modifying Antigravity IDE's `settings.json` or `globalStorage/state.vscdb`, AGY Hub creates a one-time `.agy-hub.bak` backup and fails closed on malformed JSONC instead of overwriting user configuration.
- **Least-Privilege MCP Surface**:
  - Tools exposed to AI models (`open_agy_hub`, `hub_status`, `hub_logs`) are strictly read-only.
  - All state-changing actions (`start`, `restart`, `stop`, `rollback`, settings updates, directory changes, stray process termination) are marked `visibility: ['app']` so they can only be triggered by explicit user clicks in the native MCP App UI or direct CLI commands.
- **Command & SQL Injection Prevention**:
  - All system tools (`launchctl`, `ps`, `lsof`, `sqlite3`, `python3`, `antigravity-ide`, `zip`) are invoked via `execFile` / `spawn` argument arrays without a shell.
  - `state.vscdb` updates pass serialized JSON over stdin to a parameterized Python `sqlite3` query (`?` placeholders) with `PRAGMA busy_timeout = 5000` and `BEGIN IMMEDIATE`.
- **Guarded Process Termination**:
  - `terminateStrayHubProcesses()` re-verifies every target PID against live `agy --hub` processes (excluding `mic-serve`) and refuses to signal the managed hub PID or any unrelated process.

## Important Caveats

- Antigravity IDE itself requires `antigravity.serverUrl` (including its local loopback `#t=` bootstrap token) inside `~/Library/Application Support/Antigravity IDE/User/settings.json` while takeover mode is active. Protect your user account with macOS FileVault and standard home-directory permissions.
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
