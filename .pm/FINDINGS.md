# AGY Hub — Round-1 PM Audit Findings & Fix Tracker

Source: `pm-agy-hub.md` (Round-1 blind audit).

## P0 / P1 / P2 Findings

| ID | Level | Area | Status | Summary |
| :--- | :--- | :--- | :--- | :--- |
| `P0-01` | P0 / V8 | `loopback-proxy.ts` / `types.ts` / `supervisor.ts` / `controller.ts` / `cli/index.ts` | RESOLVED | Exposed `notificationGuardPatched: boolean \| null` in proxy handle, `runtime`, `status`, CLI `status` output (`Guard Patch`), UI `kv-strip`, and warning banner. Added unit test covering both matched and unmatched `/main.js` bundles. (Live IDE reload / real `agy` binary testing remains intentionally skipped per safety boundary.) |
| `P1-01` | P1 / V4 | `src/mcp-app/` | RESOLVED | Narrow viewport (`<=640px`) responsive 2-line compact card list for processes, managed dirs, and discovered dirs. Verified at `380x760`: `overflowContainers=[]`, `clippedButtons=[]` across normal, stopped-error (including expanded alert drawer), stress overview, stress dirs, and logs. |
| `P1-02` | P1 / V4 | `src/mcp-app/` | RESOLVED | Single-line collapsible `#banners` alert summary bar (highest-priority 1 alert + `另有 N 项 ▾` drawer; tab-scoped filtering on `dirs` and `logs`). Verified `topbar+banners+tabs`: `19.7%` (`380x760`, limit `<=35%`) and `16.4%` (`1280x800`, limit `<=25%`). |
| `P1-03` | P1 / V4 | `src/mcp-app/` | RESOLVED | Process row renders count capsule (`27 个目录 ▸`, expandable inline) instead of 27 inline tags; main Hub row height `39px` (`4.9%`, limit `<=90px`), all 13 process rows visible above fold at `1280x800`. Basename-first path display + tooltip. `dirs` tab adds live search (`命中 1/35`), status filter (`全部/异常/待重启`), and collapsible parent-dir grouping (`docScrollH` `5557px` -> `1683px`). |
| `P1-04` | P1 / V6 | `src/cli/index.ts` / `src/core/config.ts` / `src/mcp-app/` | RESOLVED | Strict CLI `logs -n` validation via `parseLogLinesOption` (`10..1000` positive integer; `abc`/`-5`/`9`/`1001`/`12.5` exit non-zero). Copyable fix commands (`lsof -nP -iTCP:<port> -sTCP:LISTEN`, `cp "<settings>.agy-hub.bak" "<settings>"`) inside alert drawer with zero clipping. Persistent `#init-error-state` + `重试连接` button stays visible after 6s when `app_get_status` fails. |
| `P1-05` | P1 / V2+V8 | `src/mcp-app/` / `src/daemon/supervisor.ts` / `src/core/launchd.ts` / `src/core/controller.ts` | RESOLVED | All 3 toggles bind to desired config with `待对齐` / `等待空闲` drift badges. `pollIntervalSec` hot-reschedules timer in `supervisor.ts` and is configurable in UI. `btn-reload-ide`/`btn-rollback`/`btn-stop` disabled with explicit `title` reasons when unavailable. Added `AGY_HUB_LAUNCHD_LABEL` override and `dataHomeDir`/`isIsolatedHome`/`isCustomLabel` metadata in `status`. |
| `P2-01` | P2 / V7 | `src/mcp-app/template.html` | RESOLVED | Removed author-specific copy (`3 个窗口`, `不限 devops 目录`). |

## Subtractions & Drift Fixes (`D-*`)

| ID | Status | Action |
| :--- | :--- | :--- |
| `D-01` | RESOLVED | Excluded `src/mcp-app` from `tsconfig.json`, added `tsconfig.app.json` (`noEmit: true`) into `npm run typecheck`, deleted stale `dist/mcp-app/`. |
| `D-02` | RESOLVED | Eliminated TS/Python schema constant drift in `sidebar-prefs.ts` by passing schema spec from TS into atomic `BEGIN IMMEDIATE` Python script; added real `sqlite3` parity test against `applyIsolationToStorageBucket()` across 5 edge cases. |
| `D-03` | RESOLVED | Updated `docs/architecture.md` heartbeat wording `3s` -> `10s`. |
| `D-04` | RESOLVED | Deduplicated `resolveStableNodePath()` by importing from `dist/core/launchd.js` in `scripts/install-agy-plugin.mjs`. |
| `D-05` | RESOLVED | Deduplicated `probeHealthz()` into `src/core/config.ts`. |
| `D-06` | RESOLVED | Removed dead CSS class `btn-icon` from `src/mcp-app/template.html`. |
| `D-07` | RESOLVED | Removed unused `ActionResult` type import from `src/mcp-app/client.ts`. |
| `D-08` | RESOLVED | Exposed `pollIntervalSec` UI input (`5..300`) and hot-reschedules timer inside `supervisor.ts`. |

## Self-Verification Summary

- `npm run build && npm run typecheck && npm test`: PASS (5 test files, 25/25 tests passed; `dist/mcp/app.html` `352.8 KB`, `dist/ide-bridge/agy-hub-bridge.vsix` `3.9 KB`).
- Isolated CLI (`HOME=/tmp/pm-hub-fix`): `logs -n abc/-5/9/1001/12.5` all exit non-zero; `status` reports `Data Home`, `launchd` label metadata, and `Guard Patch`; `AGY_HUB_LAUNCHD_LABEL` override verified; `install:agy-plugin --dry-run` verified.
- Playwright (`380x760` + `1280x800`, normal / stopped-error / init-error / 5-alert + 12-stray + 35-managed + 18-discovered + 250-log stress): 0 overflow containers, 0 clipped buttons (including expanded alert drawer), 0 `consoleErrors`, 0 `pageErrors`.
