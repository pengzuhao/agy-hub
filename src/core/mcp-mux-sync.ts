import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SharedMcpServerConfig } from '../types.js';
import {
  atomicWriteFile,
  getHomeDir,
  loadConfig,
  saveConfig,
  SERVER_ID_RE,
} from './config.js';

export const DEFAULT_MUX_TARGETS = new Set([
  'hub',
  'memloom',
  'cron',
  'note',
  'blender',
  'mcp-for-blender',
]);

export const MUX_BACKUP_SUFFIX = '.agy-hub-mux.bak';

export interface MuxSyncChange {
  serverId: string;
  serverKey: string;
  configPath: string;
  backupPath: string;
  serverUrl: string;
  builtin: boolean;
  commandPreview: string;
}

export interface MuxSyncResult {
  ok: boolean;
  dryRun: boolean;
  geminiConfigDir: string;
  changes: MuxSyncChange[];
  skipped: Array<{ configPath: string; serverKey: string; reason: string }>;
  registeredServers: Array<{
    id: string;
    command: string;
    args: string[];
    envKeys: string[];
    sourceConfigPath?: string;
  }>;
  message: string;
}

export interface MuxRestoreResult {
  ok: boolean;
  dryRun: boolean;
  geminiConfigDir: string;
  restored: Array<{ configPath: string; backupPath: string }>;
  message: string;
}

export function getDefaultGeminiConfigDir(): string {
  return path.join(os.homedir(), '.gemini', 'config');
}

function expandPluginRoot(value: string, pluginRoot: string | null): string {
  if (!pluginRoot) return value;
  return value.replaceAll('${PLUGIN_ROOT}', pluginRoot);
}

async function discoverMcpConfigFiles(geminiConfigDir: string): Promise<
  Array<{ configPath: string; pluginRoot: string | null }>
> {
  const results: Array<{ configPath: string; pluginRoot: string | null }> = [];
  const rootCfg = path.join(geminiConfigDir, 'mcp_config.json');
  try {
    const st = await fs.stat(rootCfg);
    if (st.isFile()) {
      results.push({ configPath: rootCfg, pluginRoot: null });
    }
  } catch {
    // ignore missing
  }

  const pluginsDir = path.join(geminiConfigDir, 'plugins');
  try {
    const entries = await fs.readdir(pluginsDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const pluginRoot = path.join(pluginsDir, entry.name);
      const cfgPath = path.join(pluginRoot, 'mcp_config.json');
      try {
        const st = await fs.stat(cfgPath);
        if (st.isFile()) {
          results.push({ configPath: cfgPath, pluginRoot });
        }
      } catch {
        // ignore plugin without mcp_config.json
      }
    }
  } catch {
    // ignore missing plugins dir
  }

  return results;
}

async function backupOnce(configPath: string): Promise<string> {
  const backupPath = `${configPath}${MUX_BACKUP_SUFFIX}`;
  try {
    await fs.access(backupPath);
    return backupPath;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err;
    }
  }
  await fs.copyFile(configPath, backupPath);
  return backupPath;
}

/**
 * Converts eligible local stdio MCP server entries in `~/.gemini/config` to
 * Streamable HTTP `serverUrl` endpoints served by the single `agy-hub` mux
 * gateway (`http://127.0.0.1:<port>/__agy_hub__/mcp/<id>`).
 */
export async function syncMcpMuxConfigs(options: {
  homeDir?: string;
  geminiConfigDir?: string;
  dryRun?: boolean;
  includeAll?: boolean;
} = {}): Promise<MuxSyncResult> {
  const homeDir = options.homeDir ?? getHomeDir();
  const geminiConfigDir = path.resolve(options.geminiConfigDir ?? getDefaultGeminiConfigDir());
  const dryRun = Boolean(options.dryRun);
  const includeAll = Boolean(options.includeAll);

  const config = await loadConfig(homeDir);
  const files = await discoverMcpConfigFiles(geminiConfigDir);

  const changes: MuxSyncChange[] = [];
  const skipped: Array<{ configPath: string; serverKey: string; reason: string }> = [];
  const newSharedServers: SharedMcpServerConfig[] = [];
  const usedIds = new Set<string>();
  const pendingWrites: Array<{
    configPath: string;
    content: string;
  }> = [];

  for (const { configPath, pluginRoot } of files) {
    if (!includeAll && pluginRoot && path.basename(pluginRoot) === 'data-agent-kit-plugin') {
      skipped.push({
        configPath,
        serverKey: '*',
        reason: 'skipped by default (pass --all to include data-agent-kit-plugin)',
      });
      continue;
    }

    let doc: Record<string, unknown>;
    try {
      const raw = await fs.readFile(configPath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        skipped.push({ configPath, serverKey: '*', reason: 'root is not a JSON object' });
        continue;
      }
      doc = parsed as Record<string, unknown>;
    } catch (err) {
      skipped.push({
        configPath,
        serverKey: '*',
        reason: `parse error: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }

    const serversRaw = doc.mcpServers;
    if (!serversRaw || typeof serversRaw !== 'object' || Array.isArray(serversRaw)) {
      continue;
    }
    const servers = serversRaw as Record<string, unknown>;
    let fileModified = false;

    for (const [serverKey, entryRaw] of Object.entries(servers)) {
      if (!entryRaw || typeof entryRaw !== 'object' || Array.isArray(entryRaw)) continue;
      const entry = entryRaw as Record<string, unknown>;

      if (typeof entry.serverUrl === 'string' || typeof entry.url === 'string') {
        skipped.push({ configPath, serverKey, reason: 'already uses remote serverUrl/url' });
        continue;
      }
      if (typeof entry.command !== 'string' || !entry.command.trim()) {
        skipped.push({ configPath, serverKey, reason: 'not a stdio command server' });
        continue;
      }

      if (!includeAll && !DEFAULT_MUX_TARGETS.has(serverKey)) {
        skipped.push({ configPath, serverKey, reason: 'not in default target list' });
        continue;
      }

      let serverId = serverKey.trim();
      if (!SERVER_ID_RE.test(serverId)) {
        serverId = serverId.replace(/[^a-zA-Z0-9._-]+/g, '-');
      }
      if (usedIds.has(serverId)) {
        skipped.push({ configPath, serverKey, reason: `duplicate server id "${serverId}"` });
        continue;
      }
      usedIds.add(serverId);

      const isBuiltinHub = serverId === 'hub';
      const serverUrl = `http://127.0.0.1:${config.port}/__agy_hub__/mcp/${serverId}`;
      const expandedCmd = expandPluginRoot(entry.command.trim(), pluginRoot);
      const expandedArgs = Array.isArray(entry.args)
        ? entry.args
            .filter((a): a is string => typeof a === 'string')
            .map((a) => expandPluginRoot(a, pluginRoot))
        : [];
      let expandedEnv: Record<string, string> | undefined;
      if (entry.env && typeof entry.env === 'object' && !Array.isArray(entry.env)) {
        const cleanEnv: Record<string, string> = {};
        for (const [k, v] of Object.entries(entry.env as Record<string, unknown>)) {
          if (typeof v === 'string') {
            cleanEnv[k] = expandPluginRoot(v, pluginRoot);
          }
        }
        if (Object.keys(cleanEnv).length > 0) expandedEnv = cleanEnv;
      }
      const expandedCwd =
        typeof entry.cwd === 'string' && entry.cwd.trim()
          ? expandPluginRoot(entry.cwd.trim(), pluginRoot)
          : undefined;

      if (!isBuiltinHub) {
        newSharedServers.push({
          id: serverId,
          command: expandedCmd,
          args: expandedArgs,
          ...(expandedEnv ? { env: expandedEnv } : {}),
          ...(expandedCwd ? { cwd: expandedCwd } : {}),
          enabled: true,
          idleTimeoutMin: 30,
          sourceConfigPath: configPath,
          sourceServerKey: serverKey,
        });
      }

      // Preserve non-transport fields (e.g. `tools`, `timeoutSeconds`, `disabled`)
      const replacement: Record<string, unknown> = { ...entry };
      delete replacement.command;
      delete replacement.args;
      delete replacement.env;
      delete replacement.cwd;
      delete replacement.type;
      replacement.serverUrl = serverUrl;
      servers[serverKey] = replacement;
      fileModified = true;

      changes.push({
        serverId,
        serverKey,
        configPath,
        backupPath: `${configPath}${MUX_BACKUP_SUFFIX}`,
        serverUrl,
        builtin: isBuiltinHub,
        commandPreview: isBuiltinHub
          ? '(built-in agy-hub Streamable HTTP)'
          : `${expandedCmd} ${expandedArgs.join(' ')}`.trim(),
      });
    }

    if (fileModified) {
      pendingWrites.push({
        configPath,
        content: `${JSON.stringify(doc, null, 2)}\n`,
      });
    }
  }

  if (!dryRun && (pendingWrites.length > 0 || newSharedServers.length > 0)) {
    // Merge into sharedMcpServers preserving any manually configured non-colliding entries
    const mergedById = new Map<string, SharedMcpServerConfig>();
    for (const existing of config.sharedMcpServers) {
      mergedById.set(existing.id, existing);
    }
    for (const added of newSharedServers) {
      mergedById.set(added.id, added);
    }
    await saveConfig(
      { ...config, sharedMcpServers: Array.from(mergedById.values()) },
      homeDir
    );

    for (const item of pendingWrites) {
      await backupOnce(item.configPath);
      await atomicWriteFile(item.configPath, item.content, 0o644);
    }
  }

  const registeredServers = newSharedServers.map((s) => ({
    id: s.id,
    command: s.command,
    args: s.args,
    envKeys: s.env ? Object.keys(s.env) : [],
    sourceConfigPath: s.sourceConfigPath,
  }));

  const message = dryRun
    ? `[dry-run] 计划将 ${changes.length} 个本地 stdio MCP 切换至共享网关（未修改任何文件）。`
    : changes.length > 0
      ? `已将 ${changes.length} 个本地 stdio MCP 切换至共享网关（原配置已备份为 *${MUX_BACKUP_SUFFIX}）。`
      : '未发现需要切换的本地 stdio MCP 配置。';

  return {
    ok: true,
    dryRun,
    geminiConfigDir,
    changes,
    skipped,
    registeredServers,
    message,
  };
}

/**
 * Restores all `*.agy-hub-mux.bak` backup files back to their original
 * `mcp_config.json` paths and removes the backups.
 */
export async function restoreMcpMuxConfigs(options: {
  geminiConfigDir?: string;
  dryRun?: boolean;
} = {}): Promise<MuxRestoreResult> {
  const geminiConfigDir = path.resolve(options.geminiConfigDir ?? getDefaultGeminiConfigDir());
  const dryRun = Boolean(options.dryRun);
  const files = await discoverMcpConfigFiles(geminiConfigDir);
  const restored: Array<{ configPath: string; backupPath: string }> = [];

  for (const { configPath } of files) {
    const backupPath = `${configPath}${MUX_BACKUP_SUFFIX}`;
    try {
      await fs.access(backupPath);
    } catch {
      continue;
    }
    if (!dryRun) {
      const backupContent = await fs.readFile(backupPath, 'utf8');
      await atomicWriteFile(configPath, backupContent, 0o644);
      await fs.unlink(backupPath);
    }
    restored.push({ configPath, backupPath });
  }

  const message = dryRun
    ? `[dry-run] 发现 ${restored.length} 个备份文件可还原（未修改任何文件）。`
    : restored.length > 0
      ? `已无损还原 ${restored.length} 个 mcp_config.json 文件并移除备份。`
      : `未发现任何 *${MUX_BACKUP_SUFFIX} 备份文件。`;

  return {
    ok: true,
    dryRun,
    geminiConfigDir,
    restored,
    message,
  };
}
