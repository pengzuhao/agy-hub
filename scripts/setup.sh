#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

DO_VERIFY=0
DO_DRY_RUN=0
DO_ENABLE_MUX=0
FORCE_RESTART=0

print_usage() {
  cat <<'EOF'
AGY Hub setup & verification helper

Usage:
  ./scripts/setup.sh [options]

Options:
  --help, -h         Show this help message and exit
  --verify           Run npm run typecheck && npm run build && npm test
  --dry-run          Preview setup steps and run `mux sync --dry-run` (if built)
  --enable-mux       After build/link/install, check active background workloads,
                     then restart the hub and switch eligible stdio MCPs to the
                     shared Streamable HTTP mux gateway
  --force-restart    With --enable-mux, skip the activeNonMcpWorkloads guard

Examples:
  ./scripts/setup.sh                 # Install deps (if missing), build, link CLI, install plugin
  ./scripts/setup.sh --verify        # Run typecheck, build, and full test suite
  ./scripts/setup.sh --dry-run       # Preview actions and MCP mux migration safely
  ./scripts/setup.sh --enable-mux    # Safely restart hub and enable shared MCP mux when idle
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --help|-h)
      print_usage
      exit 0
      ;;
    --verify)
      DO_VERIFY=1
      shift
      ;;
    --dry-run)
      DO_DRY_RUN=1
      shift
      ;;
    --enable-mux)
      DO_ENABLE_MUX=1
      shift
      ;;
    --force-restart)
      FORCE_RESTART=1
      shift
      ;;
    *)
      echo "Unknown option: $1" >&2
      print_usage >&2
      exit 1
      ;;
  esac
done

cd "$REPO_ROOT"

if [[ "$DO_VERIFY" -eq 1 ]]; then
  echo "[setup] Running full verification (typecheck + build + test)..."
  npm run typecheck
  npm run build
  npm test
  echo "[setup] Verification passed."
  exit 0
fi

if [[ "$DO_DRY_RUN" -eq 1 ]]; then
  echo "[dry-run] Repository root: $REPO_ROOT"
  echo "[dry-run] Would ensure dependencies (npm install if node_modules missing)"
  echo "[dry-run] Would build project (npm run build)"
  echo "[dry-run] Would mark dist/cli/index.js executable and run npm link"
  echo "[dry-run] Would install Antigravity plugin (npm run install:agy-plugin)"
  if [[ -f "$REPO_ROOT/dist/cli/index.js" ]]; then
    echo "[dry-run] Running MCP mux sync preview:"
    node "$REPO_ROOT/dist/cli/index.js" mux sync --dry-run
  else
    echo "[dry-run] dist/cli/index.js not built yet; skipping mux sync --dry-run"
  fi
  exit 0
fi

if [[ ! -d "$REPO_ROOT/node_modules" ]]; then
  echo "[setup] Installing npm dependencies..."
  npm install
fi

echo "[setup] Building AGY Hub..."
npm run build

echo "[setup] Linking global agy-hub CLI..."
chmod +x "$REPO_ROOT/dist/cli/index.js"
npm link

echo "[setup] Installing native Antigravity plugin..."
npm run install:agy-plugin

CLI_BIN="$(command -v agy-hub || true)"
if [[ -n "$CLI_BIN" ]]; then
  echo "[setup] Installed CLI: $CLI_BIN ($("$CLI_BIN" --version))"
else
  echo "[setup] Warning: agy-hub not found in PATH. Use: node \"$REPO_ROOT/dist/cli/index.js\""
fi

if [[ "$DO_ENABLE_MUX" -eq 1 ]]; then
  if [[ "$FORCE_RESTART" -eq 0 ]]; then
    WORKLOAD_COUNT="$(
      node "$REPO_ROOT/dist/cli/index.js" memory --json | node -e '
        let raw = "";
        process.stdin.on("data", (c) => (raw += c));
        process.stdin.on("end", () => {
          try {
            const data = JSON.parse(raw);
            const list = data?.snapshot?.activeNonMcpWorkloads ?? [];
            // Ignore our own inspection node/bash parent briefly? conservatively report all
            console.log(Array.isArray(list) ? list.length : 0);
          } catch {
            console.log(0);
          }
        });
      '
    )"
    if [[ "$WORKLOAD_COUNT" -gt 0 ]]; then
      echo ""
      echo "[setup] Detected $WORKLOAD_COUNT active non-MCP workload(s) under the running hub."
      echo "[setup] Skipping automatic restart to protect running background jobs."
      node "$REPO_ROOT/dist/cli/index.js" memory || true
      echo ""
      echo "Wait for them to finish, or re-run with:"
      echo "  agy-hub restart && agy-hub mux sync"
      echo "  (or ./scripts/setup.sh --enable-mux --force-restart)"
      exit 0
    fi
  fi

  echo "[setup] Restarting shared hub daemon..."
  node "$REPO_ROOT/dist/cli/index.js" restart
  echo "[setup] Switching eligible local stdio MCP configs to shared Streamable HTTP gateway..."
  node "$REPO_ROOT/dist/cli/index.js" mux sync
  echo "[setup] Done. Roll back MCP configs anytime with: agy-hub mux restore"
  exit 0
fi

cat <<'EOF'

[setup] Setup complete (running hub daemon was NOT restarted).

Next steps when no background tasks are running under agy --hub:
  agy-hub memory              # Inspect real memory footprint of hub & MCP children
  agy-hub restart             # Load new code and idle memory guard
  agy-hub mux sync --dry-run  # Preview local stdio MCP migration
  agy-hub mux sync            # Enable shared Streamable HTTP MCP gateway
  agy-hub mux restore         # Roll back MCP configs anytime
EOF
