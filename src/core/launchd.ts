import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { LaunchdStatus } from '../types.js';
import { getHomeDir, getLaunchdLabel, getLogPath, pathExists } from './config.js';

const execFileAsync = promisify(execFile);

export function getLaunchAgentPlistPath(label = getLaunchdLabel()): string {
  return path.join(os.homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
}

function getUid(): number {
  return typeof process.getuid === 'function' ? process.getuid() : 501;
}

export async function resolveStableNodePath(): Promise<string> {
  const execPath = process.execPath;
  if (execPath.includes('/opt/homebrew/Cellar/node/') && (await pathExists('/opt/homebrew/bin/node'))) {
    return '/opt/homebrew/bin/node';
  }
  if (execPath.includes('/usr/local/Cellar/node/') && (await pathExists('/usr/local/bin/node'))) {
    return '/usr/local/bin/node';
  }
  return execPath;
}

export function resolveDistCliPath(): string {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  // Compiled layout: dist/core/launchd.js -> dist/cli/index.js
  return path.resolve(thisDir, '..', 'cli', 'index.js');
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function unescapeXml(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

export async function readLaunchAgentEnvVar(
  plistPath: string,
  key: string
): Promise<string | null> {
  try {
    const xml = await fs.readFile(plistPath, 'utf8');
    const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = xml.match(new RegExp(`<key>${escapedKey}</key>\\s*<string>([^<]*)</string>`));
    return match ? unescapeXml(match[1]) : null;
  } catch {
    return null;
  }
}

const PASSTHROUGH_PLIST_ENV_KEYS = [
  'AGY_BIN_PATH',
  'AGY_IDE_SETTINGS_PATH',
  'AGY_IDE_USER_DIR',
  'AGY_IDE_STATE_DB_PATH',
  'AGY_IDE_CLI_PATH',
  'AGY_IDE_EXTENSIONS_DIR',
] as const;

export function renderLaunchAgentPlist(params: {
  label: string;
  nodePath: string;
  cliPath: string;
  homeDir: string;
  logPath: string;
}): string {
  const pathEnv = [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
    path.join(os.homedir(), '.gemini', 'bin'),
  ].join(':');

  const envEntries: Array<[string, string]> = [
    ['PATH', pathEnv],
    ['AGY_HUB_HOME', params.homeDir],
  ];
  for (const key of PASSTHROUGH_PLIST_ENV_KEYS) {
    const val = process.env[key]?.trim();
    if (val) {
      envEntries.push([key, val]);
    }
  }
  const envXml = envEntries
    .map(([k, v]) => `    <key>${escapeXml(k)}</key>\n    <string>${escapeXml(v)}</string>`)
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(params.label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(params.nodePath)}</string>
    <string>${escapeXml(params.cliPath)}</string>
    <string>daemon</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${envXml}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>3</integer>
  <key>StandardOutPath</key>
  <string>${escapeXml(params.logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(params.logPath)}</string>
</dict>
</plist>
`;
}

export async function getLaunchdStatus(label = getLaunchdLabel()): Promise<LaunchdStatus> {
  const plistPath = getLaunchAgentPlistPath(label);
  const installed = await pathExists(plistPath);

  if (process.platform !== 'darwin') {
    return {
      label,
      plistPath,
      installed,
      loaded: false,
      pid: null,
      detail: 'launchd is only available on macOS',
    };
  }

  const target = `gui/${getUid()}/${label}`;
  try {
    const { stdout } = await execFileAsync('launchctl', ['print', target], { timeout: 4000 });
    const pidMatch = stdout.match(/\bpid\s*=\s*(\d+)/);
    const stateMatch = stdout.match(/\bstate\s*=\s*([^\n]+)/);
    return {
      label,
      plistPath,
      installed,
      loaded: true,
      pid: pidMatch ? Number(pidMatch[1]) : null,
      detail: stateMatch ? stateMatch[1].trim() : 'loaded',
    };
  } catch {
    return {
      label,
      plistPath,
      installed,
      loaded: false,
      pid: null,
      detail: installed ? 'installed (stopped)' : 'not installed',
    };
  }
}

export async function installAndStartLaunchAgent(
  homeDir = getHomeDir(),
  label = getLaunchdLabel()
): Promise<void> {
  if (process.platform !== 'darwin') {
    throw new Error('launchd LaunchAgent management requires macOS.');
  }

  const plistPath = getLaunchAgentPlistPath(label);
  const nodePath = await resolveStableNodePath();
  const cliPath = resolveDistCliPath();
  if (!(await pathExists(cliPath))) {
    throw new Error(`Built CLI not found at ${cliPath}. Run "npm run build" first.`);
  }

  const logPath = getLogPath(homeDir);
  await fs.mkdir(path.dirname(plistPath), { recursive: true });
  await fs.mkdir(path.dirname(logPath), { recursive: true });

  const plist = renderLaunchAgentPlist({
    label,
    nodePath,
    cliPath,
    homeDir,
    logPath,
  });
  await fs.writeFile(plistPath, plist, { encoding: 'utf8', mode: 0o644 });

  const domain = `gui/${getUid()}`;
  const serviceTarget = `${domain}/${label}`;
  const current = await getLaunchdStatus(label);

  if (current.loaded) {
    await execFileAsync('launchctl', ['bootout', serviceTarget], { timeout: 5000 }).catch(() => {});
  }
  await execFileAsync('launchctl', ['bootstrap', domain, plistPath], { timeout: 6000 });
  await execFileAsync('launchctl', ['kickstart', '-k', serviceTarget], { timeout: 6000 }).catch(() => {});
}

export async function restartLaunchAgent(
  homeDir = getHomeDir(),
  label = getLaunchdLabel()
): Promise<void> {
  if (process.platform !== 'darwin') {
    throw new Error('launchd LaunchAgent management requires macOS.');
  }
  const current = await getLaunchdStatus(label);
  if (!current.installed || !current.loaded) {
    await installAndStartLaunchAgent(homeDir, label);
    return;
  }
  const serviceTarget = `gui/${getUid()}/${label}`;
  await execFileAsync('launchctl', ['kickstart', '-k', serviceTarget], { timeout: 6000 });
}

export async function stopLaunchAgent(
  removePlist = false,
  label = getLaunchdLabel()
): Promise<void> {
  if (process.platform !== 'darwin') return;
  const serviceTarget = `gui/${getUid()}/${label}`;
  await execFileAsync('launchctl', ['bootout', serviceTarget], { timeout: 5000 }).catch(() => {});
  if (removePlist) {
    const plistPath = getLaunchAgentPlistPath(label);
    await fs.unlink(plistPath).catch(() => {});
  }
}
