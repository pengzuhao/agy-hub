import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgyHubConfig, DaemonRuntimeState, SharedMcpServerConfig } from '../types.js';

export const SERVER_ID_RE = /^[a-zA-Z0-9._-]+$/;

export function sanitizeSharedMcpServers(raw: unknown): SharedMcpServerConfig[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: SharedMcpServerConfig[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    const command = typeof rec.command === 'string' ? rec.command.trim() : '';
    if (!id || id === 'hub' || !SERVER_ID_RE.test(id) || seen.has(id) || !command) continue;
    const args = Array.isArray(rec.args)
      ? rec.args.filter((a): a is string => typeof a === 'string')
      : [];
    let env: Record<string, string> | undefined;
    if (rec.env && typeof rec.env === 'object' && !Array.isArray(rec.env)) {
      const cleanEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(rec.env as Record<string, unknown>)) {
        if (typeof v === 'string') cleanEnv[k] = v;
      }
      if (Object.keys(cleanEnv).length > 0) env = cleanEnv;
    }
    const cwd = typeof rec.cwd === 'string' && rec.cwd.trim() ? rec.cwd.trim() : undefined;
    const enabled = typeof rec.enabled === 'boolean' ? rec.enabled : true;
    const idleTimeoutMin =
      typeof rec.idleTimeoutMin === 'number' && Number.isFinite(rec.idleTimeoutMin)
        ? Math.max(0, Math.min(1440, Math.round(rec.idleTimeoutMin)))
        : undefined;
    const sourceConfigPath =
      typeof rec.sourceConfigPath === 'string' && rec.sourceConfigPath.trim()
        ? rec.sourceConfigPath.trim()
        : undefined;
    const sourceServerKey =
      typeof rec.sourceServerKey === 'string' && rec.sourceServerKey.trim()
        ? rec.sourceServerKey.trim()
        : undefined;
    seen.add(id);
    out.push({
      id,
      command,
      args,
      ...(env ? { env } : {}),
      ...(cwd ? { cwd } : {}),
      enabled,
      ...(idleTimeoutMin !== undefined ? { idleTimeoutMin } : {}),
      ...(sourceConfigPath ? { sourceConfigPath } : {}),
      ...(sourceServerKey ? { sourceServerKey } : {}),
    });
  }
  return out;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}

export const LAUNCHD_LABEL = 'com.local.agy-hub';

export function getLaunchdLabel(): string {
  const override = process.env.AGY_HUB_LAUNCHD_LABEL?.trim();
  if (override && /^[A-Za-z0-9._-]+$/.test(override)) {
    return override;
  }
  return LAUNCHD_LABEL;
}

export function isCustomLaunchdLabel(): boolean {
  return getLaunchdLabel() !== LAUNCHD_LABEL;
}

export function getDefaultHomeDir(): string {
  return path.join(os.homedir(), '.agy-hub');
}

export function getHomeDir(): string {
  return process.env.AGY_HUB_HOME
    ? path.resolve(process.env.AGY_HUB_HOME)
    : getDefaultHomeDir();
}

export function isIsolatedDataHome(homeDir = getHomeDir()): boolean {
  return path.resolve(homeDir) !== path.resolve(getDefaultHomeDir());
}

export function getConfigPath(homeDir = getHomeDir()): string {
  return path.join(homeDir, 'config.json');
}

export function getStatePath(homeDir = getHomeDir()): string {
  return path.join(homeDir, 'state.json');
}

export function getLogPath(homeDir = getHomeDir()): string {
  return path.join(homeDir, 'logs', 'agy-hub.log');
}

export function getDefaultIdeSettingsPath(): string {
  if (process.env.AGY_IDE_SETTINGS_PATH) {
    return path.resolve(process.env.AGY_IDE_SETTINGS_PATH);
  }
  if (process.platform === 'darwin') {
    return path.join(
      os.homedir(),
      'Library',
      'Application Support',
      'Antigravity IDE',
      'User',
      'settings.json'
    );
  }
  return path.join(os.homedir(), '.config', 'Antigravity IDE', 'User', 'settings.json');
}

export function getDefaultAgyBinPath(): string {
  if (process.env.AGY_BIN_PATH) {
    return path.resolve(process.env.AGY_BIN_PATH);
  }
  return path.join(os.homedir(), '.gemini', 'bin', 'agy');
}

export function getDefaultConfig(): AgyHubConfig {
  return {
    port: 4400,
    appDataDir: 'antigravity',
    agyBinPath: getDefaultAgyBinPath(),
    dirs: [],
    ignoredDirs: [],
    takeoverIde: true,
    autoAdoptOnIdle: false,
    isolateByWorkspace: true,
    ideSettingsPath: getDefaultIdeSettingsPath(),
    pollIntervalSec: 15,
    memoryGuardEnabled: true,
    maxHubMemoryMb: 3072,
    maxMcpChildMemoryMb: 1024,
    memoryRecycleCooldownMin: 30,
    sharedMcpServers: [],
  };
}

/**
 * Redacts bootstrap tokens (#t=...), query tokens, CSRF tokens, env secrets,
 * JSON token fields, and bearer tokens before writing any string to logs,
 * runtime state, or MCP responses.
 */
export function redactSensitive(text: string): string {
  return text
    .replace(/(#t=)[^\s"'&<>]+/gi, '$1<REDACTED>')
    .replace(/([?&](?:t|token|csrf_token|access_token)=)[^\s"'&<>#]+/gi, '$1<REDACTED>')
    .replace(/(--csrf[-_]token[=\s]+)[^\s"'&]+/gi, '$1<REDACTED>')
    .replace(/(ANTIGRAVITY_SERVER_CSRF_TOKEN[=\s]+)[^\s"'&]+/g, '$1<REDACTED>')
    .replace(
      /("?x-(?:codeium|antigravity)-csrf-token"?\s*[:=]\s*"?)[^\s"',}]+/gi,
      '$1<REDACTED>'
    )
    .replace(
      /("(?:csrfToken|csrf_token|bootstrapToken|bootstrap_token|token|accessToken|access_token|refreshToken|refresh_token|idToken|id_token|apiKey|api_key|authorization)"\s*:\s*")[^"]*(")/gi,
      '$1<REDACTED>$2'
    )
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1<REDACTED>');
}

export function maskServerUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  return redactSensitive(trimmed);
}

export function normalizeDirPath(raw: string): string {
  const expanded = raw.startsWith('~/')
    ? path.join(os.homedir(), raw.slice(2))
    : raw === '~'
      ? os.homedir()
      : raw;
  const resolved = path.resolve(expanded.trim());
  return resolved.length > 1 ? resolved.replace(/\/+$/, '') : resolved;
}

export function dedupeDirs(dirs: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const d of dirs) {
    if (typeof d !== 'string' || !d.trim()) continue;
    const norm = normalizeDirPath(d);
    if (!seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

export function validatePort(port: number): number {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error(`Invalid port ${port}: must be an integer between 1024 and 65535.`);
  }
  return port;
}

/**
 * Strictly parses CLI `-n / --lines` input as a positive integer within 10..1000.
 * Rejects non-numeric strings, decimals, negative numbers, and out-of-range values.
 */
export function parseLogLinesOption(raw: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid --lines value "${raw}": must be an integer between 10 and 1000.`);
  }
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < 10 || n > 1000) {
    throw new Error(`Invalid --lines value "${raw}": must be an integer between 10 and 1000.`);
  }
  return n;
}

export async function probeHealthz(port: number, timeoutMs = 2000): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/healthz`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function loadConfig(homeDir = getHomeDir()): Promise<AgyHubConfig> {
  const defaults = getDefaultConfig();
  const cfgPath = getConfigPath(homeDir);
  let raw: string;
  try {
    raw = await fs.readFile(cfgPath, 'utf8');
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      return defaults;
    }
    throw err;
  }

  let parsed: Partial<AgyHubConfig>;
  try {
    parsed = JSON.parse(raw) as Partial<AgyHubConfig>;
  } catch (err: unknown) {
    throw new Error(
      `Failed to parse ${cfgPath}: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  return {
    port: typeof parsed.port === 'number' ? validatePort(parsed.port) : defaults.port,
    appDataDir:
      typeof parsed.appDataDir === 'string' && parsed.appDataDir.trim()
        ? parsed.appDataDir.trim()
        : defaults.appDataDir,
    agyBinPath:
      typeof parsed.agyBinPath === 'string' && parsed.agyBinPath.trim()
        ? normalizeDirPath(parsed.agyBinPath)
        : defaults.agyBinPath,
    dirs: Array.isArray(parsed.dirs) ? dedupeDirs(parsed.dirs) : defaults.dirs,
    ignoredDirs: Array.isArray(parsed.ignoredDirs)
      ? dedupeDirs(parsed.ignoredDirs)
      : defaults.ignoredDirs,
    takeoverIde:
      typeof parsed.takeoverIde === 'boolean' ? parsed.takeoverIde : defaults.takeoverIde,
    autoAdoptOnIdle:
      typeof parsed.autoAdoptOnIdle === 'boolean'
        ? parsed.autoAdoptOnIdle
        : defaults.autoAdoptOnIdle,
    isolateByWorkspace:
      typeof parsed.isolateByWorkspace === 'boolean'
        ? parsed.isolateByWorkspace
        : defaults.isolateByWorkspace,
    ideSettingsPath:
      typeof parsed.ideSettingsPath === 'string' && parsed.ideSettingsPath.trim()
        ? normalizeDirPath(parsed.ideSettingsPath)
        : defaults.ideSettingsPath,
    pollIntervalSec:
      typeof parsed.pollIntervalSec === 'number' &&
      Number.isFinite(parsed.pollIntervalSec) &&
      parsed.pollIntervalSec >= 5 &&
      parsed.pollIntervalSec <= 300
        ? Math.round(parsed.pollIntervalSec)
        : defaults.pollIntervalSec,
    memoryGuardEnabled:
      typeof parsed.memoryGuardEnabled === 'boolean'
        ? parsed.memoryGuardEnabled
        : defaults.memoryGuardEnabled,
    maxHubMemoryMb: clampInt(parsed.maxHubMemoryMb, defaults.maxHubMemoryMb, 512, 32768),
    maxMcpChildMemoryMb: clampInt(
      parsed.maxMcpChildMemoryMb,
      defaults.maxMcpChildMemoryMb,
      128,
      16384
    ),
    memoryRecycleCooldownMin: clampInt(
      parsed.memoryRecycleCooldownMin,
      defaults.memoryRecycleCooldownMin,
      5,
      1440
    ),
    sharedMcpServers: sanitizeSharedMcpServers(parsed.sharedMcpServers),
  };
}

export async function atomicWriteFile(filePath: string, content: string, mode = 0o600): Promise<void> {
  const dirMode = mode === 0o600 ? 0o700 : undefined;
  await fs.mkdir(path.dirname(filePath), dirMode ? { recursive: true, mode: dirMode } : { recursive: true });
  const suffix = crypto.randomBytes(6).toString('hex');
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${suffix}`;
  try {
    await fs.writeFile(tmpPath, content, { encoding: 'utf8', mode });
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

export async function saveConfig(
  config: AgyHubConfig,
  homeDir = getHomeDir()
): Promise<AgyHubConfig> {
  const clean: AgyHubConfig = {
    ...config,
    port: validatePort(config.port),
    dirs: dedupeDirs(config.dirs),
    ignoredDirs: dedupeDirs(config.ignoredDirs),
    maxHubMemoryMb: clampInt(config.maxHubMemoryMb, 3072, 512, 32768),
    maxMcpChildMemoryMb: clampInt(config.maxMcpChildMemoryMb, 1024, 128, 16384),
    memoryRecycleCooldownMin: clampInt(config.memoryRecycleCooldownMin, 30, 5, 1440),
    sharedMcpServers: sanitizeSharedMcpServers(config.sharedMcpServers),
  };
  await atomicWriteFile(getConfigPath(homeDir), `${JSON.stringify(clean, null, 2)}\n`, 0o600);
  return clean;
}

export async function loadRuntimeState(
  homeDir = getHomeDir()
): Promise<DaemonRuntimeState | null> {
  try {
    const raw = await fs.readFile(getStatePath(homeDir), 'utf8');
    return JSON.parse(raw) as DaemonRuntimeState;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return null;
    return null;
  }
}

export async function saveRuntimeState(
  state: DaemonRuntimeState,
  homeDir = getHomeDir()
): Promise<void> {
  const safeState: DaemonRuntimeState = {
    ...state,
    lastError: state.lastError ? redactSensitive(state.lastError) : null,
  };
  await atomicWriteFile(getStatePath(homeDir), `${JSON.stringify(safeState, null, 2)}\n`, 0o600);
}

export async function appendRedactedLog(
  level: 'INFO' | 'WARN' | 'ERROR',
  message: string,
  homeDir = getHomeDir()
): Promise<void> {
  const logPath = getLogPath(homeDir);
  await fs.mkdir(path.dirname(logPath), { recursive: true, mode: 0o700 });
  const line = `${new Date().toISOString()} [${level}] ${redactSensitive(message).replace(/\r?\n/g, ' ')}\n`;
  await fs.appendFile(logPath, line, { encoding: 'utf8', mode: 0o600 });
}

export async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export async function isDirectory(targetPath: string): Promise<boolean> {
  try {
    const st = await fs.stat(targetPath);
    return st.isDirectory();
  } catch {
    return false;
  }
}
