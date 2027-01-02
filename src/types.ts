export interface SharedMcpServerConfig {
  /** Unique server identifier exposed at /__agy_hub__/mcp/<id> (cannot be "hub"). */
  id: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
  enabled: boolean;
  /** Idle timeout in minutes before stopping the upstream stdio process (0 disables idle stop). */
  idleTimeoutMin?: number;
  /** Original mcp_config.json path when registered via `agy-hub mux sync`. */
  sourceConfigPath?: string;
  /** Original key under mcpServers when registered via `agy-hub mux sync`. */
  sourceServerKey?: string;
}

export interface SharedMcpRuntimeStatus {
  id: string;
  running: boolean;
  pid: number | null;
  footprintMb: number | null;
  requestCount: number;
  lastUsedAt: string | null;
  startedAt: string | null;
  lastError: string | null;
  idleTimeoutMin: number;
}

export interface ChildMemoryInfo {
  pid: number;
  ppid: number;
  name: string;
  footprintMb: number;
  rssMb: number;
  isMcpChild: boolean;
  isNonMcpWorkload: boolean;
  command: string;
}

export interface HubMemorySnapshot {
  sampledAt: string;
  method: 'footprint' | 'rss';
  hubFootprintMb: number;
  treeTotalFootprintMb: number;
  mcpTotalFootprintMb: number;
  heavyMcpChildren: ChildMemoryInfo[];
  activeNonMcpWorkloads: ChildMemoryInfo[];
  pendingRecycleReason: string | null;
}

export interface AgyHubConfig {
  /** Local loopback port for the single shared agy --hub process (default 4400). */
  port: number;
  /** Value passed to --app_data_dir (default "antigravity" to share sessions with IDE/App). */
  appDataDir: string;
  /** Path to the official agy binary (default ~/.gemini/bin/agy). */
  agyBinPath: string;
  /** Managed absolute directory paths passed via repeatable --add-dir flags. */
  dirs: string[];
  /** Directories explicitly ignored by auto-discovery banners. */
  ignoredDirs: string[];
  /** Whether the daemon writes antigravity.serverUrl into Antigravity IDE settings.json on start. */
  takeoverIde: boolean;
  /** Automatically adopt newly discovered IDE workspaces and gracefully restart when no chat turn is running. */
  autoAdoptOnIdle: boolean;
  /** Keep Antigravity IDE sidebar isolated per window (group by Project + Current workspace filter). */
  isolateByWorkspace: boolean;
  /** Path to Antigravity IDE User settings.json. */
  ideSettingsPath: string;
  /** Polling interval (seconds) for health check and workspace discovery inside supervisor. */
  pollIntervalSec: number;
  /** Enable automatic memory tree sampling and idle-only recycling. */
  memoryGuardEnabled: boolean;
  /** Tree total footprint threshold (MB) to trigger an idle hub restart. */
  maxHubMemoryMb: number;
  /** Single MCP child footprint threshold (MB) to trigger targeted child recycling. */
  maxMcpChildMemoryMb: number;
  /** Minimum cooldown (minutes) between automatic memory recycles. */
  memoryRecycleCooldownMin: number;
  /** External stdio MCP servers hosted behind /__agy_hub__/mcp/<id>. */
  sharedMcpServers: SharedMcpServerConfig[];
}

export type DaemonRunState = 'running' | 'starting' | 'stopped' | 'degraded';

export interface DaemonRuntimeState {
  supervisorPid: number | null;
  hubPid: number | null;
  port: number;
  /** Internal loopback port where the child `agy --hub` process listens behind the proxy. */
  internalHubPort?: number | null;
  startedAt: string | null;
  hubStartedAt: string | null;
  agyVersion: string | null;
  serverVersion: string | null;
  runningBinaryInode: number | null;
  activeDirs: string[];
  healthy: boolean;
  lastHealthCheckAt: string | null;
  lastError: string | null;
  activeRunningConversations: number | null;
  pendingAutoAdoptDirs: string[];
  /** Whether the loopback proxy matched and patched main.js for notification isolation (null until first /main.js fetch). */
  notificationGuardPatched?: boolean | null;
  memory?: HubMemorySnapshot | null;
  lastMemoryRecycleAt?: string | null;
  lastMemoryRecycleReason?: string | null;
  sharedMcp?: SharedMcpRuntimeStatus[];
  updatedAt: string;
}

export interface AgyHubProcessInfo {
  pid: number;
  port: number | null;
  appDataDir: string | null;
  dirs: string[];
  startedAt: string;
  command: string;
  isManagedHub: boolean;
  isStaleBinary: boolean;
}

export interface ManagedDirItem {
  path: string;
  exists: boolean;
  inRunningHub: boolean;
}

export interface DiscoveredWorkspace {
  path: string;
  source: 'running-process' | 'ide-storage' | 'workspace-storage';
  lastSeenAt: string | null;
}

export interface IdeSettingsStatus {
  settingsPath: string;
  exists: boolean;
  parseError: string | null;
  takeoverActive: boolean;
  serverUrlMasked: string | null;
  pointsToManagedPort: boolean;
  defaultGroupByNone: boolean | null;
}

export interface LaunchdStatus {
  label: string;
  plistPath: string;
  installed: boolean;
  loaded: boolean;
  pid: number | null;
  detail: string | null;
  /** Active AGY Hub data directory (differs from ~/.agy-hub when AGY_HUB_HOME is set). */
  dataHomeDir?: string;
  /** True when AGY_HUB_HOME points to a non-default directory. */
  isIsolatedHome?: boolean;
  /** True when AGY_HUB_LAUNCHD_LABEL overrides the default global launchd label. */
  isCustomLabel?: boolean;
  /** True when the reported launchd service belongs to the active AGY_HUB_HOME. */
  ownedByCurrentHome?: boolean;
}

export interface IdeBridgeWindow {
  windowId: string;
  pid: number;
  dirs: string[];
  hasServerUrl: boolean;
  serverPort: number | null;
  /** Whether the loopback proxy matched and patched main.js for notification isolation (null until first /main.js fetch). */
  notificationGuardPatched?: boolean | null;
  memory?: HubMemorySnapshot | null;
  lastMemoryRecycleAt?: string | null;
  lastMemoryRecycleReason?: string | null;
  sharedMcp?: SharedMcpRuntimeStatus[];
  updatedAt: string;
}

export interface IdeBridgeStatus {
  extensionId: string;
  installed: boolean;
  connectedWindows: IdeBridgeWindow[];
}

export interface SidebarIsolationStatus {
  stateDbPath: string;
  exists: boolean;
  groupBy: string | null;
  filters: string[];
  currentWorkspaceFilter: boolean;
  defaultGroupByNone: boolean | null;
  isolated: boolean;
  error: string | null;
}

export interface HubStatusSnapshot {
  timestamp: string;
  platform: string;
  state: DaemonRunState;
  config: AgyHubConfig;
  runtime: DaemonRuntimeState | null;
  launchd: LaunchdStatus;
  ide: IdeSettingsStatus;
  ideBridge: IdeBridgeStatus;
  sidebarIsolation: SidebarIsolationStatus;
  currentBinaryPath: string;
  currentBinaryExists: boolean;
  currentBinaryVersion: string | null;
  currentBinaryInode: number | null;
  binaryUpgradeAvailable: boolean;
  processes: AgyHubProcessInfo[];
  strayProcessCount: number;
  managedDirs: ManagedDirItem[];
  discoveredDirs: DiscoveredWorkspace[];
  /** Whether the proxy's main.js notification guard patch succeeded (null until observed). */
  notificationGuardPatched: boolean | null;
  configNeedsRestart: boolean;
}

export interface LogReadResult {
  logPath: string;
  totalLines: number;
  lines: string[];
}

export interface ActionResult {
  ok: boolean;
  message: string;
  status?: HubStatusSnapshot;
}
