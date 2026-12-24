'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const vscode = require('vscode');

const NONCE_STATE_KEY = 'agyHubBridge.lastProcessedNonce';
const MAX_TRIGGER_AGE_MS = 60 * 1000;

function getHubHome() {
  return process.env.AGY_HUB_HOME
    ? path.resolve(process.env.AGY_HUB_HOME)
    : path.join(os.homedir(), '.agy-hub');
}

function getTriggerPath() {
  return path.join(getHubHome(), 'reload-trigger.json');
}

function getWindowsDir() {
  return path.join(getHubHome(), 'ide-windows');
}

function collectWorkspaceDirs() {
  const folders = vscode.workspace.workspaceFolders || [];
  return folders
    .map((f) => (f && f.uri && f.uri.scheme === 'file' ? f.uri.fsPath : null))
    .filter(Boolean);
}

function getCurrentServerUrlState() {
  const raw = vscode.workspace.getConfiguration('antigravity').get('serverUrl') || '';
  const hasServerUrl = typeof raw === 'string' && raw.trim().length > 0;
  let port = null;
  if (hasServerUrl) {
    try {
      const u = new URL(raw.trim());
      port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
    } catch {
      port = null;
    }
  }
  return { hasServerUrl, port };
}

function activate(context) {
  const windowId = crypto.randomUUID();
  const windowsDir = getWindowsDir();
  const regPath = path.join(windowsDir, `${windowId}.json`);
  const triggerPath = getTriggerPath();
  let reloading = false;
  let watcher = null;
  let pollTimer = null;

  const writeRegistration = () => {
    try {
      fs.mkdirSync(windowsDir, { recursive: true, mode: 0o700 });
      const { hasServerUrl, port } = getCurrentServerUrlState();
      const payload = {
        windowId,
        pid: process.pid,
        dirs: collectWorkspaceDirs(),
        hasServerUrl,
        serverPort: port,
        updatedAt: new Date().toISOString(),
      };
      fs.writeFileSync(regPath, JSON.stringify(payload), { mode: 0o600 });
    } catch {
      // ignore transient fs errors
    }
  };

  const removeRegistration = () => {
    try {
      fs.unlinkSync(regPath);
    } catch {
      // ignore
    }
  };

  const checkTrigger = async () => {
    if (reloading) return;
    let raw;
    try {
      raw = fs.readFileSync(triggerPath, 'utf8');
    } catch {
      return;
    }

    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      return;
    }

    if (!data || typeof data.nonce !== 'string' || !data.nonce) return;

    const triggeredAt = typeof data.triggeredAt === 'string' ? Date.parse(data.triggeredAt) : 0;
    if (!triggeredAt || Date.now() - triggeredAt > MAX_TRIGGER_AGE_MS) {
      return;
    }

    const lastNonce = context.workspaceState.get(NONCE_STATE_KEY);
    if (lastNonce === data.nonce) return;

    // Optional targeted reload by workspace directory
    if (Array.isArray(data.targetDirs) && data.targetDirs.length > 0) {
      const myDirs = new Set(collectWorkspaceDirs());
      const matched = data.targetDirs.some((d) => myDirs.has(d));
      if (!matched) return;
    }

    reloading = true;
    try {
      await context.workspaceState.update(NONCE_STATE_KEY, data.nonce);
      removeRegistration();
      await vscode.commands.executeCommand('workbench.action.reloadWindow');
    } catch {
      reloading = false;
    }
  };

  // Seed lastProcessedNonce if an old trigger file already exists on startup to avoid reload loop
  try {
    const existingRaw = fs.readFileSync(triggerPath, 'utf8');
    const existing = JSON.parse(existingRaw);
    if (existing && typeof existing.nonce === 'string') {
      const age = existing.triggeredAt ? Date.now() - Date.parse(existing.triggeredAt) : Infinity;
      if (age > 4000) {
        void context.workspaceState.update(NONCE_STATE_KEY, existing.nonce);
      }
    }
  } catch {
    // no existing trigger
  }

  writeRegistration();

  // Watch hub home directory for reload-trigger.json writes/renames
  try {
    fs.mkdirSync(getHubHome(), { recursive: true, mode: 0o700 });
    watcher = fs.watch(getHubHome(), (_eventType, filename) => {
      if (!filename || filename === 'reload-trigger.json') {
        void checkTrigger();
      }
    });
  } catch {
    // fall back to lightweight polling
  }

  // Heartbeat registration + fallback trigger check every 3s
  pollTimer = setInterval(() => {
    writeRegistration();
    void checkTrigger();
  }, 3000);
  if (typeof pollTimer.unref === 'function') pollTimer.unref();

  context.subscriptions.push(
    vscode.commands.registerCommand('agyHubBridge.reloadWindow', () =>
      vscode.commands.executeCommand('workbench.action.reloadWindow')
    ),
    vscode.workspace.onDidChangeWorkspaceFolders(() => writeRegistration()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('antigravity.serverUrl')) {
        writeRegistration();
      }
    }),
    {
      dispose() {
        if (watcher) {
          try {
            watcher.close();
          } catch {
            // ignore
          }
        }
        if (pollTimer) clearInterval(pollTimer);
        removeRegistration();
      },
    }
  );
}

function deactivate() {}

module.exports = { activate, deactivate };
