import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { IdeSettingsStatus } from '../types.js';
import { atomicWriteFile, maskServerUrl } from './config.js';

const SERVER_URL_KEY = 'antigravity.serverUrl';
const GROUP_BY_NONE_KEY = 'antigravity.defaultGroupByNone';

/**
 * Strips single-line/block comments and trailing commas for safe JSONC parsing
 * without corrupting string literals (such as http:// URLs).
 */
export function parseJsoncObject(raw: string): Record<string, unknown> {
  let out = '';
  let inString = false;
  let escape = false;
  let i = 0;

  while (i < raw.length) {
    const ch = raw[i];
    const next = raw[i + 1];

    if (inString) {
      out += ch;
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      i++;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < raw.length && raw[i] !== '\n') i++;
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i++;
      i += 2;
      continue;
    }

    out += ch;
    i++;
  }

  // Remove trailing commas before } or ]
  const withoutTrailingCommas = out.replace(/,(\s*[}\]])/g, '$1').trim();
  if (!withoutTrailingCommas) return {};

  const parsed = JSON.parse(withoutTrailingCommas) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('settings.json root must be a JSON object.');
  }
  return parsed as Record<string, unknown>;
}

function isPointingToPort(urlStr: string, managedPort: number): boolean {
  try {
    const parsed = new URL(urlStr);
    const hostOk = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
    const portNum = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
    return hostOk && portNum === managedPort;
  } catch {
    return false;
  }
}

export async function readIdeSettingsStatus(
  settingsPath: string,
  managedPort: number
): Promise<IdeSettingsStatus> {
  let raw: string;
  try {
    raw = await fs.readFile(settingsPath, 'utf8');
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      return {
        settingsPath,
        exists: false,
        parseError: null,
        takeoverActive: false,
        serverUrlMasked: null,
        pointsToManagedPort: false,
        defaultGroupByNone: null,
      };
    }
    throw err;
  }

  try {
    const obj = parseJsoncObject(raw);
    const rawUrl = typeof obj[SERVER_URL_KEY] === 'string' ? obj[SERVER_URL_KEY].trim() : '';
    const groupByNone =
      typeof obj[GROUP_BY_NONE_KEY] === 'boolean' ? obj[GROUP_BY_NONE_KEY] : null;
    return {
      settingsPath,
      exists: true,
      parseError: null,
      takeoverActive: rawUrl.length > 0,
      serverUrlMasked: rawUrl ? maskServerUrl(rawUrl) : null,
      pointsToManagedPort: rawUrl ? isPointingToPort(rawUrl, managedPort) : false,
      defaultGroupByNone: groupByNone,
    };
  } catch (err: unknown) {
    return {
      settingsPath,
      exists: true,
      parseError: err instanceof Error ? err.message : String(err),
      takeoverActive: false,
      serverUrlMasked: null,
      pointsToManagedPort: false,
      defaultGroupByNone: null,
    };
  }
}

async function backupSettingsOnce(settingsPath: string): Promise<void> {
  const backupPath = `${settingsPath}.agy-hub.bak`;
  try {
    await fs.access(backupPath);
  } catch {
    try {
      await fs.copyFile(settingsPath, backupPath);
    } catch {
      // ignore if source does not exist yet
    }
  }
}

/**
 * Atomically writes antigravity.serverUrl (and optionally sets defaultGroupByNone=false)
 * into Antigravity IDE settings.json. Never silently overwrites malformed JSON.
 */
export async function applyIdeServerUrl(
  settingsPath: string,
  serverUrl: string
): Promise<void> {
  const trimmed = serverUrl.trim();
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(trimmed);
  } catch {
    throw new Error('Refusing to write invalid serverUrl into settings.json.');
  }
  if (parsedUrl.hostname !== '127.0.0.1' && parsedUrl.hostname !== 'localhost') {
    throw new Error(
      `Refusing to write non-loopback serverUrl host "${parsedUrl.hostname}" into settings.json.`
    );
  }

  let obj: Record<string, unknown> = {};
  try {
    const raw = await fs.readFile(settingsPath, 'utf8');
    obj = parseJsoncObject(raw);
    await backupSettingsOnce(settingsPath);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') {
      throw new Error(
        `Cannot safely update ${settingsPath}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    await fs.mkdir(path.dirname(settingsPath), { recursive: true });
  }

  obj[SERVER_URL_KEY] = trimmed;
  await atomicWriteFile(settingsPath, `${JSON.stringify(obj, null, 2)}\n`, 0o644);
}

/**
 * Atomically sets antigravity.defaultGroupByNone in settings.json without touching other keys.
 */
export async function applyIdeDefaultGroupByNone(
  settingsPath: string,
  value: boolean
): Promise<void> {
  let obj: Record<string, unknown> = {};
  try {
    const raw = await fs.readFile(settingsPath, 'utf8');
    obj = parseJsoncObject(raw);
    await backupSettingsOnce(settingsPath);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') {
      throw new Error(
        `Cannot safely update ${settingsPath}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    await fs.mkdir(path.dirname(settingsPath), { recursive: true });
  }

  if (obj[GROUP_BY_NONE_KEY] === value) return;
  obj[GROUP_BY_NONE_KEY] = value;
  await atomicWriteFile(settingsPath, `${JSON.stringify(obj, null, 2)}\n`, 0o644);
}

/**
 * Cleanly removes antigravity.serverUrl from settings.json so Antigravity IDE
 * immediately falls back to its built-in per-window management mode.
 */
export async function clearIdeServerUrl(settingsPath: string): Promise<{ changed: boolean }> {
  let raw: string;
  try {
    raw = await fs.readFile(settingsPath, 'utf8');
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      return { changed: false };
    }
    throw err;
  }

  const obj = parseJsoncObject(raw);
  if (!(SERVER_URL_KEY in obj)) {
    return { changed: false };
  }

  await backupSettingsOnce(settingsPath);
  delete obj[SERVER_URL_KEY];
  await atomicWriteFile(settingsPath, `${JSON.stringify(obj, null, 2)}\n`, 0o644);
  return { changed: true };
}
