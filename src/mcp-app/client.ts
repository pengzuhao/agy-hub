import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import type {
  DiscoveredWorkspace,
  HubStatusSnapshot,
  LogReadResult,
  ManagedDirItem,
} from '../types.js';

type TabName = 'overview' | 'dirs' | 'logs';
type AlertSeverity = 'err' | 'warn' | 'info';
type AlertScope = 'all' | 'overview' | 'dirs';
type DirFilter = 'all' | 'missing' | 'pending';

interface ToolStructuredResponse {
  ok?: boolean;
  message?: string;
  initialTab?: TabName;
  status?: HubStatusSnapshot;
  logs?: LogReadResult;
}

interface AlertItem {
  id: string;
  severity: AlertSeverity;
  scope: AlertScope;
  title: string;
  detail: string;
  command?: string;
  action?: {
    label: string;
    dataAction: string;
    primary?: boolean;
  };
}

const app = new App({ name: 'AGY Hub', version: '0.1.0' }, {});

let currentStatus: HubStatusSnapshot | null = null;
let currentLogs: LogReadResult | null = null;
let activeTab: TabName = 'overview';
let busy = false;
let logsFetching = false;
let bannersExpanded = false;
let toastTimer: number | null = null;
let logPollTimer: number | null = null;
let clearLogsConfirmTimer: number | null = null;
let clearLogsConfirmArmed = false;
const expandedProcessPids = new Set<number>();
let dirSearchQuery = '';
let dirFilter: DirFilter = 'all';
let dirGroupByParent = true;

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatDuration(isoTime: string | null | undefined): string {
  if (!isoTime) return '-';
  const diffSec = Math.max(0, Math.floor((Date.now() - Date.parse(isoTime)) / 1000));
  if (!Number.isFinite(diffSec)) return '-';
  const d = Math.floor(diffSec / 86400);
  const h = Math.floor((diffSec % 86400) / 3600);
  const m = Math.floor((diffSec % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m`;
  return `${diffSec}s`;
}

function isHubRestartable(s: HubStatusSnapshot): boolean {
  return s.state === 'running' || (s.state === 'degraded' && Boolean(s.runtime?.hubPid));
}

function getDiscoveredSourcePriority(source: DiscoveredWorkspace['source']): number {
  if (source === 'running-process') return 0;
  if (source === 'ide-storage') return 1;
  return 2;
}

function isActiveDiscoveredSource(source: DiscoveredWorkspace['source']): boolean {
  return source === 'running-process' || source === 'ide-storage';
}

function formatSourceLabel(src: string): string {
  if (src === 'running-process') return '运行中进程';
  if (src === 'ide-storage') return '已打开窗口';
  return '近期工作区';
}

function splitPath(fullPath: string): { name: string; parent: string } {
  const trimmed = fullPath.length > 1 ? fullPath.replace(/\/+$/, '') : fullPath;
  const idx = trimmed.lastIndexOf('/');
  if (idx < 0) return { name: trimmed, parent: '' };
  if (idx === 0) return { name: trimmed.slice(1) || '/', parent: '/' };
  return {
    name: trimmed.slice(idx + 1),
    parent: trimmed.slice(0, idx),
  };
}

function shortenParent(parent: string, maxLen = 38): string {
  if (!parent || parent.length <= maxLen) return parent;
  const parts = parent.split('/').filter(Boolean);
  if (parts.length <= 2) return `…${parent.slice(-maxLen + 1)}`;
  const tail = parts.slice(-2).join('/');
  return `…/${tail}`;
}

function showToast(message: string, kind: 'ok' | 'err' | 'info' = 'info') {
  const bar = el<HTMLDivElement>('toast-bar');
  el<HTMLSpanElement>('toast-text').textContent = message;
  bar.className = `toast ${kind === 'ok' ? 'toast-ok' : kind === 'err' ? 'toast-err' : ''}`;
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    bar.classList.add('hidden');
  }, 5500);
}

function hideToast() {
  if (toastTimer !== null) {
    window.clearTimeout(toastTimer);
    toastTimer = null;
  }
  el<HTMLDivElement>('toast-bar').classList.add('hidden');
}

function resetClearLogsConfirm() {
  clearLogsConfirmArmed = false;
  if (clearLogsConfirmTimer !== null) {
    window.clearTimeout(clearLogsConfirmTimer);
    clearLogsConfirmTimer = null;
  }
  const btn = el<HTMLButtonElement>('btn-clear-logs');
  btn.textContent = '清空';
  btn.classList.remove('btn-warning');
  btn.classList.add('btn-danger-ghost');
  btn.removeAttribute('data-confirming');
}

function showInitError(message: string) {
  currentStatus = null;
  resetClearLogsConfirm();
  el<HTMLDivElement>('root').classList.add('is-disconnected');
  el<HTMLDivElement>('init-error-detail').textContent = message;
  el<HTMLDivElement>('init-error-state').classList.remove('hidden');
  el<HTMLSpanElement>('status-badge').textContent = '连接失败';
  el<HTMLSpanElement>('status-badge').className = 'badge badge-err';
  el<HTMLSpanElement>('ide-badge').textContent = '状态未知';
  el<HTMLSpanElement>('ide-badge').className = 'badge badge-muted';
  el<HTMLSpanElement>('isolation-badge').textContent = '未连接';
  el<HTMLSpanElement>('isolation-badge').className = 'badge badge-muted';
  el<HTMLSpanElement>('tab-dirs-count').classList.add('hidden');
  el<HTMLDivElement>('status-meta').textContent = '无法读取本地守护状态';
  el<HTMLTableSectionElement>('process-tbody').innerHTML =
    '<tr class="empty-row"><td colspan="6" class="empty-cell">初始化失败，请点击上方「重试连接」。</td></tr>';
  syncControlDisabledStates(null);
}

function hideInitError() {
  el<HTMLDivElement>('root').classList.remove('is-disconnected');
  el<HTMLDivElement>('init-error-state').classList.add('hidden');
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to textarea fallback
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

function syncControlDisabledStates(s: HubStatusSnapshot | null) {
  const primaryBtn = el<HTMLButtonElement>('btn-primary-daemon');
  const stopBtn = el<HTMLButtonElement>('btn-stop');
  const reloadBtn = el<HTMLButtonElement>('btn-reload-ide');
  const rollbackBtn = el<HTMLButtonElement>('btn-rollback');
  const savePortBtn = el<HTMLButtonElement>('btn-save-port');
  const savePollBtn = el<HTMLButtonElement>('btn-save-poll');
  const saveMemBtn = el<HTMLButtonElement>('btn-save-memlimits');
  const adoptAllBtn = el<HTMLButtonElement>('btn-adopt-all');
  const cleanupAllBtn = el<HTMLButtonElement>('btn-cleanup-all');
  const clearLogsBtn = el<HTMLButtonElement>('btn-clear-logs');
  const portInput = el<HTMLInputElement>('input-port');
  const pollInput = el<HTMLInputElement>('input-poll-interval');
  const maxHubInput = el<HTMLInputElement>('input-max-hub-mb');
  const maxMcpInput = el<HTMLInputElement>('input-max-mcp-mb');
  const retryBtn = el<HTMLButtonElement>('btn-retry-init');
  const refreshBtn = el<HTMLButtonElement>('btn-refresh');
  const addDirControls = document.querySelectorAll<HTMLButtonElement | HTMLInputElement>(
    '#form-add-dir button, #form-add-dir input'
  );
  const toggles = document.querySelectorAll<HTMLInputElement>(
    '#toggle-takeover, #toggle-isolation, #toggle-autoadopt, #toggle-memguard'
  );

  if (!s) {
    primaryBtn.disabled = true;
    primaryBtn.title = '等待连接状态';
    stopBtn.disabled = true;
    stopBtn.title = '等待连接状态';
    reloadBtn.disabled = true;
    reloadBtn.title = '等待连接状态';
    rollbackBtn.disabled = true;
    rollbackBtn.title = '等待连接状态';
    savePortBtn.disabled = true;
    savePollBtn.disabled = true;
    saveMemBtn.disabled = true;
    adoptAllBtn.disabled = true;
    cleanupAllBtn.disabled = true;
    clearLogsBtn.disabled = true;
    portInput.disabled = true;
    pollInput.disabled = true;
    maxHubInput.disabled = true;
    maxMcpInput.disabled = true;
    addDirControls.forEach((ctrl) => {
      ctrl.disabled = true;
    });
    toggles.forEach((inp) => {
      inp.disabled = true;
    });
    retryBtn.disabled = busy;
    refreshBtn.disabled = busy;
    return;
  }

  primaryBtn.disabled = busy;
  primaryBtn.title = isHubRestartable(s) ? '重启共享 Hub 守护进程' : '启动共享 Hub 守护进程';
  savePortBtn.disabled = busy;
  savePollBtn.disabled = busy;
  saveMemBtn.disabled = busy;
  adoptAllBtn.disabled = busy;
  cleanupAllBtn.disabled = busy;
  clearLogsBtn.disabled = busy;
  portInput.disabled = busy;
  pollInput.disabled = busy;
  maxHubInput.disabled = busy;
  maxMcpInput.disabled = busy;
  addDirControls.forEach((ctrl) => {
    ctrl.disabled = busy;
  });
  toggles.forEach((inp) => {
    inp.disabled = busy;
  });
  retryBtn.disabled = busy;
  refreshBtn.disabled = busy;

  const launchdOwned = s.launchd.ownedByCurrentHome !== false;
  const canStop = s.state !== 'stopped' || (s.launchd.loaded && launchdOwned);
  stopBtn.disabled = busy || !canStop;
  stopBtn.title = canStop
    ? '停止共享 Hub 守护进程并恢复 IDE 默认模式'
    : '共享 Hub 当前未运行';

  const canReload = s.ideBridge.installed;
  reloadBtn.disabled = busy || !canReload;
  reloadBtn.title = canReload
    ? '通过 IDE Bridge 原地重载所有已打开的 Antigravity IDE 窗口（无需退出 IDE）'
    : '尚未安装 IDE Bridge 伴侣扩展，请先安装以启用免退出重载';

  const canRollback = s.ide.takeoverActive || s.config.takeoverIde;
  rollbackBtn.disabled = busy || !canRollback;
  rollbackBtn.title = canRollback
    ? '清除 IDE settings.json 中的 serverUrl，恢复原生模式'
    : '当前已是 IDE 默认模式（未接管 settings.json），无需回滚';
}

function setBusy(nextBusy: boolean) {
  busy = nextBusy;
  document
    .querySelectorAll<HTMLButtonElement>(
      'button[data-lockable], button[data-action], #form-add-dir button, #btn-primary-daemon, #btn-reload-ide, #btn-stop, #btn-rollback, #btn-refresh, #btn-save-port, #btn-save-poll, #btn-save-memlimits, #btn-cleanup-all, #btn-adopt-all, #btn-clear-logs, #btn-retry-init'
    )
    .forEach((b) => {
      b.disabled = nextBusy;
    });
  document
    .querySelectorAll<HTMLInputElement>(
      '#form-add-dir input, #input-port, #input-poll-interval, #input-max-hub-mb, #input-max-mcp-mb, #toggle-takeover, #toggle-isolation, #toggle-autoadopt, #toggle-memguard'
    )
    .forEach((inp) => {
      inp.disabled = nextBusy;
    });
  if (!nextBusy) {
    syncControlDisabledStates(currentStatus);
  }
}

async function callTool(
  name: string,
  args: Record<string, unknown> = {}
): Promise<ToolStructuredResponse> {
  const raw = await app.callServerTool({ name, arguments: args });
  const structured = (raw.structuredContent ?? {}) as ToolStructuredResponse;
  if (raw.isError) {
    const firstText = raw.content?.find((c) => c.type === 'text');
    const errMsg =
      structured.message ||
      (firstText && 'text' in firstText ? String(firstText.text) : '操作失败');
    throw new Error(errMsg);
  }
  return structured;
}

function switchTab(tab: TabName) {
  activeTab = tab;
  document.querySelectorAll<HTMLButtonElement>('.tab').forEach((btn) => {
    const isTarget = btn.dataset.tab === tab;
    btn.classList.toggle('active', isTarget);
    btn.setAttribute('aria-selected', String(isTarget));
  });
  el('panel-overview').classList.toggle('hidden', tab !== 'overview');
  el('panel-dirs').classList.toggle('hidden', tab !== 'dirs');
  el('panel-logs').classList.toggle('hidden', tab !== 'logs');

  if (currentStatus) {
    renderBanners(currentStatus);
  }

  if (tab === 'logs') {
    void refreshLogs();
    startLogPolling();
  } else {
    stopLogPolling();
    resetClearLogsConfirm();
  }
}

function collectAlerts(s: HubStatusSnapshot): AlertItem[] {
  const alerts: AlertItem[] = [];

  if (s.ide.parseError) {
    const sp = s.ide.settingsPath;
    alerts.push({
      id: 'ide-parse-error',
      severity: 'err',
      scope: 'all',
      title: 'IDE settings.json 解析失败（已拒绝覆盖）',
      detail: s.ide.parseError,
      command: `cp "${sp}.agy-hub.bak" "${sp}"`,
    });
  }

  if (s.runtime?.lastError && s.state !== 'running') {
    const portInUse = /already in use|EADDRINUSE/i.test(s.runtime.lastError);
    alerts.push({
      id: 'daemon-error',
      severity: 'err',
      scope: 'all',
      title: portInUse ? `端口 ${s.config.port} 已被占用` : '守护进程异常',
      detail: s.runtime.lastError,
      command: portInUse ? `lsof -nP -iTCP:${s.config.port} -sTCP:LISTEN` : undefined,
      action: { label: '查看日志', dataAction: 'view-logs' },
    });
  }

  if (s.runtime?.memory) {
    const heavy = s.runtime.memory.heavyMcpChildren.find(
      (c) => c.footprintMb >= s.config.maxMcpChildMemoryMb
    );
    if (heavy) {
      alerts.push({
        id: `heavy-mcp-${heavy.pid}`,
        severity: 'warn',
        scope: 'overview',
        title: `MCP 子进程 ${heavy.name} 内存偏高（${heavy.footprintMb} MB）`,
        detail: `PID ${heavy.pid} 已超过阈值 ${s.config.maxMcpChildMemoryMb} MB${s.runtime.memory.pendingRecycleReason ? `；${s.runtime.memory.pendingRecycleReason}` : ''}。`,
        action: { label: '回收 MCP', dataAction: `recycle-mcp:${heavy.pid}`, primary: true },
      });
    }
  }

  if (s.notificationGuardPatched === false) {
    alerts.push({
      id: 'guard-unmatched',
      severity: 'warn',
      scope: 'overview',
      title: '通知隔离补丁未命中当前 agy main.js',
      detail: '跨窗口桌面通知隔离可能暂时失效，建议检查日志或升级 AGY Hub。',
      action: { label: '查看日志', dataAction: 'view-logs' },
    });
  }

  if (s.config.isolateByWorkspace && !s.sidebarIsolation.isolated) {
    alerts.push({
      id: 'isolation-drift',
      severity: 'warn',
      scope: 'overview',
      title: '侧边栏未处于窗口会话隔离状态',
      detail: `当前分组=${s.sidebarIsolation.groupBy ?? 'none'}，Current workspace=${s.sidebarIsolation.currentWorkspaceFilter ? '已开启' : '未开启'}。`,
      action: { label: '一键对齐', dataAction: 'apply-isolation', primary: true },
    });
  }

  if (s.binaryUpgradeAvailable) {
    alerts.push({
      id: 'bin-upgrade',
      severity: 'warn',
      scope: 'overview',
      title: `检测到新版 agy (${s.currentBinaryVersion ?? 'new'})`,
      detail: '当前运行中的共享 Hub 仍是旧版本，点击即可平滑重启升级。',
      action: { label: '重启升级', dataAction: 'restart-hub', primary: true },
    });
  }

  if (s.configNeedsRestart) {
    alerts.push({
      id: 'config-restart',
      severity: 'warn',
      scope: 'all',
      title: '配置已变更，需重启共享 Hub 生效',
      detail: '端口或托管目录与当前运行进程不一致。',
      action: { label: '立即重启', dataAction: 'restart-hub', primary: true },
    });
  }

  if (!s.ideBridge.installed) {
    alerts.push({
      id: 'no-bridge',
      severity: 'info',
      scope: 'overview',
      title: '未安装 IDE Bridge 伴侣扩展',
      detail: '安装后可在 Hub 启动/重启/切换目录时原地重载全部 IDE 窗口，无需退出 IDE。',
      action: { label: '安装 Bridge', dataAction: 'install-bridge', primary: true },
    });
  }

  const activeNewDirs = s.discoveredDirs.filter(
    (d) => d.source === 'ide-storage' || d.source === 'running-process'
  );
  const historyDirsCount = s.discoveredDirs.length - activeNewDirs.length;
  if (activeNewDirs.length > 0) {
    const preview = activeNewDirs
      .slice(0, 3)
      .map((d) => splitPath(d.path).name)
      .join('、');
    const more = activeNewDirs.length > 3 ? ` 等 ${activeNewDirs.length} 个` : '';
    const historyNote =
      historyDirsCount > 0 ? `（另含 ${historyDirsCount} 个近期工作区，共 ${s.discoveredDirs.length} 个发现）` : '';
    const runningNote =
      s.config.autoAdoptOnIdle && (s.runtime?.activeRunningConversations ?? 0) > 0
        ? `（当前有 ${s.runtime?.activeRunningConversations} 个运行中对话，已暂停自动重启）`
        : '';
    alerts.push({
      id: 'active-new-dirs',
      severity: 'info',
      scope: 'dirs',
      title: `发现 ${activeNewDirs.length} 个活跃 IDE 目录未纳入`,
      detail: `${preview}${more}${historyNote}${runningNote}`,
      action:
        activeTab === 'dirs'
          ? { label: '纳入活跃目录', dataAction: 'adopt-active-new', primary: true }
          : { label: `查看目录 (${s.discoveredDirs.length})`, dataAction: 'goto-dirs', primary: true },
    });
  }

  return alerts;
}

function renderBanners(s: HubStatusSnapshot) {
  const container = el<HTMLDivElement>('banners');
  const allAlerts = collectAlerts(s);
  const visible = allAlerts.filter((a) => {
    if (activeTab === 'overview') return true;
    if (activeTab === 'dirs') return a.scope === 'all' || a.scope === 'dirs';
    return a.severity === 'err';
  });

  if (visible.length === 0) {
    bannersExpanded = false;
    container.innerHTML = '';
    return;
  }

  const top = visible[0];
  const restCount = visible.length - 1;
  const hasExpandableDetails = restCount > 0 || Boolean(top.command);
  const effectiveAction = (a: AlertItem) =>
    activeTab === 'logs' && a.action?.dataAction === 'view-logs' ? undefined : a.action;

  const topAction = effectiveAction(top);
  const actionBtnHtml = topAction
    ? `<button class="btn btn-xs${topAction.primary ? ' btn-primary' : ''}" data-action="${topAction.dataAction}" type="button">${escapeHtml(topAction.label)}</button>`
    : '';

  const toggleLabel =
    restCount > 0
      ? bannersExpanded
        ? '收起 ▴'
        : `另有 ${restCount} 项 ▾`
      : bannersExpanded
        ? '收起 ▴'
        : '诊断 ▾';

  const toggleHtml = hasExpandableDetails
    ? `<button class="btn btn-xs" data-action="toggle-banners" type="button" aria-expanded="${bannersExpanded}">${toggleLabel}</button>`
    : '';

  if (bannersExpanded) {
    let primaryUsed = false;
    const drawerHtml = `<div class="banner-drawer">${visible
      .map((a) => {
        const act = effectiveAction(a);
        const usePrimary = Boolean(act?.primary && !primaryUsed);
        if (usePrimary) primaryUsed = true;
        const cmdHtml = a.command
          ? `<div class="copy-cmd-row"><code class="copy-cmd" title="${escapeHtml(a.command)}">${escapeHtml(a.command)}</code><button class="btn btn-xs" data-action="copy-cmd" data-cmd="${escapeHtml(a.command)}" type="button">复制</button></div>`
          : '';
        const actHtml = act
          ? `<button class="btn btn-xs${usePrimary ? ' btn-primary' : ''}" data-action="${act.dataAction}" type="button">${escapeHtml(act.label)}</button>`
          : '';
        return `
          <div class="banner-item sev-${a.severity}">
            <div class="banner-item-body">
              <strong>${escapeHtml(a.title)}</strong>
              <span class="banner-item-desc">${escapeHtml(a.detail)}</span>
              ${cmdHtml}
            </div>
            ${actHtml ? `<div class="banner-item-actions">${actHtml}</div>` : ''}
          </div>
        `;
      })
      .join('')}</div>`;
    const headerTitle = restCount > 0 ? `共 ${visible.length} 项提醒` : '诊断详情';
    container.innerHTML = `
      <div class="banner-summary sev-${top.severity}">
        <div class="banner-summary-main">
          <span class="banner-summary-title">${escapeHtml(headerTitle)}</span>
        </div>
        <div class="banner-summary-actions">
          <button class="btn btn-xs" data-action="toggle-banners" type="button" aria-expanded="true">收起 ▴</button>
        </div>
      </div>
      ${drawerHtml}
    `;
    return;
  }

  container.innerHTML = `
    <div class="banner-summary sev-${top.severity}">
      <div class="banner-summary-main">
        <span class="banner-summary-title" title="${escapeHtml(top.title)} — ${escapeHtml(top.detail)}">${escapeHtml(top.title)}</span>
      </div>
      <div class="banner-summary-actions">
        ${actionBtnHtml}
        ${toggleHtml}
      </div>
    </div>
  `;
}

function renderProcesses(s: HubStatusSnapshot) {
  const cleanupBtn = el<HTMLButtonElement>('btn-cleanup-all');
  cleanupBtn.classList.toggle('hidden', s.strayProcessCount === 0);

  const procBody = el<HTMLTableSectionElement>('process-tbody');
  if (s.processes.length === 0) {
    procBody.innerHTML = `<tr class="empty-row"><td colspan="6" class="empty-cell">当前未检测到运行中的 agy --hub 进程</td></tr>`;
    return;
  }

  const rows: string[] = [];
  for (const p of s.processes) {
    const roleBadge = p.isManagedHub
      ? '<span class="badge badge-ok">共享主 Hub</span>'
      : '<span class="badge badge-warn">游离进程</span>';
    const staleBadge = p.isStaleBinary
      ? ' <span class="badge badge-err">旧版</span>'
      : '';

    const portDisplay =
      p.isManagedHub && s.runtime?.internalHubPort && s.runtime.port !== p.port
        ? `${s.runtime.port}→${p.port ?? '-'}`
        : String(p.port ?? '-');

    const isExpanded = expandedProcessPids.has(p.pid);
    const dirsCellHtml =
      p.dirs.length > 0
        ? `<button class="dir-capsule" data-action="toggle-proc-dirs" data-pid="${p.pid}" type="button" aria-expanded="${isExpanded}">${p.dirs.length} 个目录 ${isExpanded ? '▾' : '▸'}</button>`
        : '<span class="muted">无目录</span>';

    const actionHtml = p.isManagedHub
      ? '<span class="muted">launchd 守护</span>'
      : `<button class="btn btn-sm btn-danger-ghost" data-action="kill-pid" data-pid="${p.pid}" type="button">终止</button>`;

    const mobileMetaHtml = `<span class="mono">PID ${p.pid} · :${escapeHtml(portDisplay)} · ${escapeHtml(p.startedAt)}</span>${dirsCellHtml}`;

    rows.push(`
      <tr class="proc-row">
        <td class="cell-role">${roleBadge}${staleBadge}</td>
        <td class="cell-pid mono">${p.pid}</td>
        <td class="cell-port mono">${escapeHtml(portDisplay)}</td>
        <td class="cell-started mono">${escapeHtml(p.startedAt)}</td>
        <td class="cell-dirs">${dirsCellHtml}</td>
        <td class="cell-action col-action">${actionHtml}</td>
        <td class="cell-mobile-meta">${mobileMetaHtml}</td>
      </tr>
    `);

    if (isExpanded && p.dirs.length > 0) {
      const pills = p.dirs
        .map((d) => {
          const { name } = splitPath(d);
          return `<span class="dir-tag mono" title="${escapeHtml(d)}">${escapeHtml(name)}</span>`;
        })
        .join('');
      rows.push(`
        <tr class="proc-expand-row">
          <td colspan="6">
            <div class="proc-dirs-expanded">
              <div class="proc-dirs-pills">${pills}</div>
              <div>
                <button class="btn btn-xs" data-action="goto-dirs" type="button">前往托管目录搜索/管理 →</button>
              </div>
            </div>
          </td>
        </tr>
      `);
    }
  }

  procBody.innerHTML = rows.join('');
}

function renderGroupedDirList<T extends { path: string }>(
  items: T[],
  emptyText: string,
  renderCard: (item: T) => string,
  forceExpand: boolean,
  options?: {
    rankGroup?: (list: T[]) => number;
    defaultOpen?: (list: T[], idx: number) => boolean;
  }
): string {
  if (items.length === 0) {
    return `<div class="empty-cell">${escapeHtml(emptyText)}</div>`;
  }

  if (!dirGroupByParent || items.length <= 6) {
    return items.map(renderCard).join('');
  }

  const groups = new Map<string, T[]>();
  for (const item of items) {
    const { parent } = splitPath(item.path);
    const key = parent || '/';
    const bucket = groups.get(key);
    if (bucket) bucket.push(item);
    else groups.set(key, [item]);
  }

  const sortedEntries = Array.from(groups.entries()).sort((a, b) => {
    if (options?.rankGroup) {
      const diff = options.rankGroup(a[1]) - options.rankGroup(b[1]);
      if (diff !== 0) return diff;
    }
    return a[0].localeCompare(b[0]);
  });
  return sortedEntries
    .map(([parent, list], idx) => {
      const isOpen = forceExpand || (options?.defaultOpen ? options.defaultOpen(list, idx) : idx === 0);
      const openAttr = isOpen ? ' open' : '';
      return `
        <details class="dir-group"${openAttr}>
          <summary class="dir-group-header" title="${escapeHtml(parent)}">
            <span class="dir-group-title mono">
              <span class="dir-group-chevron">▸</span>
              <span>${escapeHtml(shortenParent(parent, 44))}</span>
            </span>
            <span class="badge badge-muted">${list.length}</span>
          </summary>
          ${list.map(renderCard).join('')}
        </details>
      `;
    })
    .join('');
}

function renderManagedDirCard(d: ManagedDirItem, isRunning: boolean): string {
  const { name, parent } = splitPath(d.path);
  const statusBadge = !d.exists
    ? '<span class="badge badge-err">不存在</span>'
    : !isRunning
      ? '<span class="badge badge-muted">未启动</span>'
      : d.inRunningHub
        ? '<span class="badge badge-ok">已生效</span>'
        : '<span class="badge badge-warn">待重启</span>';

  return `
    <div class="dir-card" title="${escapeHtml(d.path)}">
      <div class="dir-card-main">
        <div class="dir-card-line1">
          <span class="path-name mono">${escapeHtml(name)}</span>
          ${statusBadge}
        </div>
        <div class="dir-card-line2">
          <span class="path-parent" title="${escapeHtml(parent)}">${escapeHtml(shortenParent(parent, 46))}</span>
        </div>
      </div>
      <div class="dir-card-actions">
        <button class="btn btn-sm btn-danger-ghost" data-action="remove-dir" data-path="${escapeHtml(d.path)}" type="button">移除</button>
      </div>
    </div>
  `;
}

function renderDiscoveredDirCard(d: DiscoveredWorkspace): string {
  const { name, parent } = splitPath(d.path);
  const lastSeen = d.lastSeenAt ? d.lastSeenAt.slice(0, 16).replace('T', ' ') : '-';

  return `
    <div class="dir-card" title="${escapeHtml(d.path)}">
      <div class="dir-card-main">
        <div class="dir-card-line1">
          <span class="path-name mono">${escapeHtml(name)}</span>
          <span class="badge badge-muted">${formatSourceLabel(d.source)}</span>
        </div>
        <div class="dir-card-line2">
          <span class="path-parent" title="${escapeHtml(parent)}">${escapeHtml(shortenParent(parent, 40))}</span>
          <span class="mono">${escapeHtml(lastSeen)}</span>
        </div>
      </div>
      <div class="dir-card-actions">
        <button class="btn btn-sm btn-primary" data-action="adopt-dir" data-path="${escapeHtml(d.path)}" type="button">纳入</button>
        <button class="btn btn-sm" data-action="ignore-dir" data-path="${escapeHtml(d.path)}" type="button">忽略</button>
      </div>
    </div>
  `;
}

function getVisibleDiscoveredDirs(s: HubStatusSnapshot): DiscoveredWorkspace[] {
  const q = dirSearchQuery.trim().toLowerCase();
  return s.discoveredDirs
    .filter((d) => {
      if (!q) return true;
      return d.path.toLowerCase().includes(q) || splitPath(d.path).name.toLowerCase().includes(q);
    })
    .sort((a, b) => getDiscoveredSourcePriority(a.source) - getDiscoveredSourcePriority(b.source));
}

function renderDirs(s: HubStatusSnapshot) {
  const q = dirSearchQuery.trim().toLowerCase();
  const isRunning = s.state === 'running' || (s.state !== 'stopped' && Boolean(s.runtime?.hubPid));

  const filteredManaged = s.managedDirs.filter((d) => {
    if (dirFilter === 'missing' && d.exists) return false;
    if (dirFilter === 'pending' && !(isRunning && d.exists && !d.inRunningHub)) return false;
    if (!q) return true;
    return d.path.toLowerCase().includes(q) || splitPath(d.path).name.toLowerCase().includes(q);
  });

  const filteredDiscovered = getVisibleDiscoveredDirs(s);
  const activeCount = s.discoveredDirs.filter(
    (d) => d.source === 'ide-storage' || d.source === 'running-process'
  ).length;
  const recentCount = s.discoveredDirs.length - activeCount;

  const discDescEl = el<HTMLParagraphElement>('discovered-dirs-desc');
  if (s.discoveredDirs.length > 0) {
    discDescEl.textContent = `共 ${s.discoveredDirs.length} 个未托管目录（${activeCount} 活跃 · ${recentCount} 近 14 天）。`;
  } else {
    discDescEl.textContent = '来自当前在跑进程、已打开窗口与近 14 天活跃工作区。';
  }

  const summaryEl = el<HTMLSpanElement>('dir-match-summary');
  if (q || dirFilter !== 'all') {
    summaryEl.textContent = `命中 ${filteredManaged.length}/${s.managedDirs.length} 托管 · ${filteredDiscovered.length}/${s.discoveredDirs.length} 发现`;
  } else {
    summaryEl.textContent = `${s.managedDirs.length} 托管 · ${s.discoveredDirs.length} 发现`;
  }

  const managedContainer = el<HTMLDivElement>('managed-dirs-container');
  managedContainer.innerHTML = renderGroupedDirList(
    filteredManaged,
    q || dirFilter !== 'all'
      ? '无匹配条件的托管目录'
      : '暂无托管目录。启动时将自动导入当前 IDE 窗口目录，或在上方手动添加。',
    (item) => renderManagedDirCard(item, isRunning),
    Boolean(q || dirFilter !== 'all')
  );

  const adoptAllBtn = el<HTMLButtonElement>('btn-adopt-all');
  adoptAllBtn.classList.toggle('hidden', filteredDiscovered.length === 0);
  adoptAllBtn.textContent = q
    ? `纳入筛选结果 (${filteredDiscovered.length}) 并重启`
    : '全部纳入并重启';

  const discContainer = el<HTMLDivElement>('discovered-dirs-container');
  discContainer.innerHTML = renderGroupedDirList(
    filteredDiscovered,
    q ? '无匹配条件的发现目录' : '未发现新的未托管目录',
    renderDiscoveredDirCard,
    Boolean(q),
    {
      rankGroup: (list) => Math.min(...list.map((d) => getDiscoveredSourcePriority(d.source))),
      defaultOpen: (list) => list.some((d) => isActiveDiscoveredSource(d.source)),
    }
  );
}

function renderStatus(s: HubStatusSnapshot) {
  currentStatus = s;
  hideInitError();

  // Top bar
  const dot = el<HTMLSpanElement>('status-dot');
  dot.className = `status-dot dot-${s.state}`;

  const statusBadge = el<HTMLSpanElement>('status-badge');
  const stateMap: Record<HubStatusSnapshot['state'], { text: string; cls: string }> = {
    running: { text: '运行中', cls: 'badge badge-ok' },
    starting: { text: '启动中', cls: 'badge badge-warn' },
    degraded: { text: '异常', cls: 'badge badge-err' },
    stopped: { text: '未运行', cls: 'badge badge-muted' },
  };
  statusBadge.textContent = stateMap[s.state].text;
  statusBadge.className = stateMap[s.state].cls;

  const ideBadge = el<HTMLSpanElement>('ide-badge');
  if (s.ide.takeoverActive && s.ide.pointsToManagedPort) {
    ideBadge.textContent = `已接管 (:${s.config.port})`;
    ideBadge.className = 'badge badge-info';
  } else if (s.ide.takeoverActive) {
    ideBadge.textContent = '其他 serverUrl';
    ideBadge.className = 'badge badge-warn';
  } else {
    ideBadge.textContent = 'IDE 默认';
    ideBadge.className = 'badge badge-muted';
  }

  const isoBadge = el<HTMLSpanElement>('isolation-badge');
  if (s.sidebarIsolation.isolated) {
    isoBadge.textContent = '窗口已隔离';
    isoBadge.className = 'badge badge-ok';
  } else {
    isoBadge.textContent = '未隔离';
    isoBadge.className = 'badge badge-warn';
  }

  const metaItems: Array<{ text: string; warn?: boolean }> = [
    { text: `127.0.0.1:${s.runtime?.port ?? s.config.port}` },
  ];
  if (s.runtime?.hubPid && (s.state === 'running' || s.state === 'degraded')) {
    metaItems.push({ text: `PID ${s.runtime.hubPid}` });
    metaItems.push({ text: formatDuration(s.runtime.hubStartedAt) });
  }
  const runningVer = s.runtime?.agyVersion ?? null;
  const diskVer = s.currentBinaryVersion ?? null;
  const displayVer = runningVer ?? diskVer;
  if (displayVer) {
    const fmtVer = (v: string) => (v.startsWith('v') ? v : `v${v}`);
    const hasUpgrade = Boolean(
      s.binaryUpgradeAvailable && runningVer && diskVer && runningVer !== diskVer
    );
    metaItems.push({
      text: hasUpgrade ? `${fmtVer(runningVer!)} → ${fmtVer(diskVer!)}` : fmtVer(displayVer),
      warn: hasUpgrade,
    });
  }
  if (
    s.runtime?.activeRunningConversations !== null &&
    s.runtime?.activeRunningConversations !== undefined
  ) {
    metaItems.push({ text: `对话 ${s.runtime.activeRunningConversations}` });
  }
  if (s.runtime?.memory) {
    const gb = (s.runtime.memory.treeTotalFootprintMb / 1024).toFixed(1);
    metaItems.push({
      text: `内存 ${gb}G`,
      warn: s.runtime.memory.treeTotalFootprintMb >= s.config.maxHubMemoryMb,
    });
  }
  metaItems.push(
    s.ideBridge.installed
      ? { text: `Bridge ${s.ideBridge.connectedWindows.length} 窗` }
      : { text: 'Bridge 未装', warn: true }
  );
  el<HTMLDivElement>('status-meta').innerHTML = metaItems
    .map(
      (item) =>
        `<span class="meta-chip${item.warn ? ' meta-chip-warn' : ''}">${escapeHtml(item.text)}</span>`
    )
    .join('');

  const primaryBtn = el<HTMLButtonElement>('btn-primary-daemon');
  primaryBtn.textContent = isHubRestartable(s) ? '重启 Hub' : '启动 Hub';

  syncControlDisabledStates(s);

  // Tab counters
  const strayPill = el<HTMLSpanElement>('tab-stray-count');
  strayPill.textContent = String(s.strayProcessCount);
  strayPill.className = s.strayProcessCount > 0 ? 'tab-pill pill-warn' : 'tab-pill hidden';
  const dirsCountPill = el<HTMLSpanElement>('tab-dirs-count');
  dirsCountPill.textContent = String(s.managedDirs.length);
  dirsCountPill.classList.remove('hidden');

  renderBanners(s);
  renderProcesses(s);

  // Settings form — ALL 3 switches bind to desired config
  el<HTMLInputElement>('input-port').value = String(s.config.port);
  el<HTMLInputElement>('input-poll-interval').value = String(s.config.pollIntervalSec);
  el<HTMLInputElement>('toggle-takeover').checked = s.config.takeoverIde;
  el<HTMLInputElement>('toggle-isolation').checked = s.config.isolateByWorkspace;
  el<HTMLInputElement>('toggle-autoadopt').checked = s.config.autoAdoptOnIdle;
  el<HTMLInputElement>('toggle-memguard').checked = s.config.memoryGuardEnabled;
  el<HTMLInputElement>('input-max-hub-mb').value = String(s.config.maxHubMemoryMb);
  el<HTMLInputElement>('input-max-mcp-mb').value = String(s.config.maxMcpChildMemoryMb);

  const takeoverDrifted =
    (s.config.takeoverIde && !(s.ide.takeoverActive && s.ide.pointsToManagedPort)) ||
    (!s.config.takeoverIde && s.ide.takeoverActive);
  el<HTMLSpanElement>('badge-drift-takeover').classList.toggle('hidden', !takeoverDrifted);

  const isolationDrifted =
    (s.config.isolateByWorkspace && !s.sidebarIsolation.isolated) ||
    (!s.config.isolateByWorkspace && s.sidebarIsolation.currentWorkspaceFilter);
  el<HTMLSpanElement>('badge-drift-isolation').classList.toggle('hidden', !isolationDrifted);

  const waitingIdle =
    s.config.autoAdoptOnIdle &&
    (s.runtime?.pendingAutoAdoptDirs?.length ?? 0) > 0 &&
    (s.runtime?.activeRunningConversations ?? 0) > 0;
  el<HTMLSpanElement>('badge-drift-autoadopt').classList.toggle('hidden', !waitingIdle);

  const isoDesc = el<HTMLDivElement>('isolation-desc');
  const grpText = s.sidebarIsolation.groupBy ?? 'none';
  const cwText = s.sidebarIsolation.currentWorkspaceFilter ? '已开启' : '未开启';
  isoDesc.textContent = `实际侧边栏：分组=${grpText} · Current workspace=${cwText}（开启后每个 IDE 窗口各自只看当前仓库会话，底层共享 127.0.0.1:${s.config.port}）。`;

  const patchLabel =
    s.notificationGuardPatched === true
      ? '已生效'
      : s.notificationGuardPatched === false
        ? '未命中（需检查）'
        : '待首次加载';
  const homeNote =
    s.launchd.isIsolatedHome && !s.launchd.isCustomLabel
      ? `${s.launchd.dataHomeDir ?? '-'} (隔离数据目录 / 全局 launchd 标签)`
      : (s.launchd.dataHomeDir ?? '-');

  el<HTMLDivElement>('system-kv').innerHTML = `
    <span><strong>agy:</strong> ${escapeHtml(s.currentBinaryPath)}</span>
    <span><strong>数据目录:</strong> ${escapeHtml(homeNote)}</span>
    <span><strong>IDE settings:</strong> ${escapeHtml(s.ide.serverUrlMasked ?? '未设置（默认模式）')}</span>
    <span><strong>通知隔离补丁:</strong> ${escapeHtml(patchLabel)}</span>
    <span><strong>LaunchAgent:</strong> ${escapeHtml(s.launchd.label)}</span>
  `;

  renderDirs(s);
}

function renderLogs(logs: LogReadResult) {
  currentLogs = logs;
  el<HTMLDivElement>('log-path-label').textContent =
    `${logs.logPath}（共 ${logs.totalLines} 行，展示末尾 ${logs.lines.length} 行）`;
  const filter = el<HTMLSelectElement>('log-filter').value;
  const filtered =
    filter === 'warn'
      ? logs.lines.filter((l) => l.includes('[WARN]') || l.includes('[ERROR]'))
      : logs.lines;
  const viewer = el<HTMLPreElement>('log-viewer');
  viewer.textContent = filtered.length > 0 ? filtered.join('\n') : '（暂无匹配日志）';
  viewer.scrollTop = viewer.scrollHeight;
}

async function refreshStatus(silent = false) {
  try {
    const res = await callTool('app_get_status');
    if (res.status) renderStatus(res.status);
    if (!silent) showToast('状态已刷新', 'ok');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!currentStatus) {
      showInitError(msg);
    } else {
      showToast(`刷新失败：${msg}`, 'err');
    }
  }
}

async function refreshLogs() {
  if (logsFetching) return;
  logsFetching = true;
  try {
    const res = await callTool('app_get_logs', { lines: 250 });
    if (res.logs) renderLogs(res.logs);
  } catch (err) {
    el<HTMLPreElement>('log-viewer').textContent =
      `日志读取失败：${err instanceof Error ? err.message : String(err)}`;
  } finally {
    logsFetching = false;
  }
}

function startLogPolling() {
  stopLogPolling();
  if (!el<HTMLInputElement>('toggle-log-poll').checked) return;
  logPollTimer = window.setInterval(() => {
    if (activeTab === 'logs' && !document.hidden) void refreshLogs();
  }, 5000);
}

function stopLogPolling() {
  if (logPollTimer !== null) {
    window.clearInterval(logPollTimer);
    logPollTimer = null;
  }
}

async function runAction(fn: () => Promise<ToolStructuredResponse>) {
  if (busy) {
    if (currentStatus) renderStatus(currentStatus);
    return;
  }
  setBusy(true);
  let statusUpdated = false;
  try {
    const res = await fn();
    if (res.status) {
      renderStatus(res.status);
      statusUpdated = true;
    }
    const ok = res.ok !== false;
    if (res.message) {
      showToast(res.message, ok ? 'ok' : 'err');
    }
    if (activeTab === 'logs') {
      void refreshLogs();
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), 'err');
  } finally {
    if (!statusUpdated && currentStatus) {
      renderStatus(currentStatus);
    }
    setBusy(false);
  }
}

function bindEvents() {
  document.querySelectorAll<HTMLButtonElement>('.tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.tab as TabName | undefined;
      if (tab) switchTab(tab);
    });
  });

  el('btn-close-toast').addEventListener('click', hideToast);
  el('btn-retry-init').addEventListener('click', () => void refreshStatus(false));
  el('btn-refresh').addEventListener('click', () => void refreshStatus(false));

  el('btn-primary-daemon').addEventListener('click', () => {
    const action = currentStatus && isHubRestartable(currentStatus) ? 'restart' : 'start';
    void runAction(() => callTool('app_control_daemon', { action }));
  });

  el('btn-reload-ide').addEventListener('click', () => {
    if (!currentStatus?.ideBridge.installed) return;
    void runAction(() => callTool('app_control_daemon', { action: 'reload_windows' }));
  });

  el('btn-stop').addEventListener('click', () => {
    void runAction(() => callTool('app_control_daemon', { action: 'stop', rollbackIde: true }));
  });

  el('btn-rollback').addEventListener('click', () => {
    if (currentStatus && !currentStatus.ide.takeoverActive && !currentStatus.config.takeoverIde) {
      return;
    }
    void runAction(() =>
      callTool('app_control_daemon', { action: 'rollback', stopDaemon: false })
    );
  });

  el('btn-save-port').addEventListener('click', () => {
    const portVal = Number(el<HTMLInputElement>('input-port').value);
    void runAction(() => callTool('app_update_settings', { port: portVal }));
  });

  el('btn-save-poll').addEventListener('click', () => {
    const val = Number(el<HTMLInputElement>('input-poll-interval').value);
    if (!Number.isFinite(val) || val < 5 || val > 300) {
      showToast('轮询间隔须为 5–300 之间的整数秒', 'err');
      return;
    }
    void runAction(() => callTool('app_update_settings', { pollIntervalSec: Math.round(val) }));
  });

  el<HTMLInputElement>('toggle-takeover').addEventListener('change', (ev) => {
    const checked = (ev.target as HTMLInputElement).checked;
    void runAction(() => callTool('app_update_settings', { takeoverIde: checked }));
  });

  el<HTMLInputElement>('toggle-isolation').addEventListener('change', (ev) => {
    const checked = (ev.target as HTMLInputElement).checked;
    void runAction(() =>
      callTool('app_control_daemon', { action: 'apply_isolation', enabled: checked })
    );
  });

  el<HTMLInputElement>('toggle-autoadopt').addEventListener('change', (ev) => {
    const checked = (ev.target as HTMLInputElement).checked;
    void runAction(() => callTool('app_update_settings', { autoAdoptOnIdle: checked }));
  });

  el<HTMLInputElement>('toggle-memguard').addEventListener('change', (ev) => {
    const checked = (ev.target as HTMLInputElement).checked;
    void runAction(() => callTool('app_update_settings', { memoryGuardEnabled: checked }));
  });

  el('btn-save-memlimits').addEventListener('click', () => {
    const maxHub = Number(el<HTMLInputElement>('input-max-hub-mb').value);
    const maxMcp = Number(el<HTMLInputElement>('input-max-mcp-mb').value);
    if (!Number.isFinite(maxHub) || maxHub < 512 || maxHub > 32768) {
      showToast('Hub 内存阈值须为 512–32768 MB', 'err');
      return;
    }
    if (!Number.isFinite(maxMcp) || maxMcp < 128 || maxMcp > 16384) {
      showToast('单 MCP 内存阈值须为 128–16384 MB', 'err');
      return;
    }
    void runAction(() =>
      callTool('app_update_settings', {
        maxHubMemoryMb: Math.round(maxHub),
        maxMcpChildMemoryMb: Math.round(maxMcp),
      })
    );
  });

  el('btn-cleanup-all').addEventListener('click', () => {
    void runAction(() => callTool('app_cleanup_stray', {}));
  });

  el('btn-adopt-all').addEventListener('click', () => {
    if (!currentStatus) return;
    const paths = getVisibleDiscoveredDirs(currentStatus).map((d) => d.path);
    if (paths.length === 0) {
      showToast('当前筛选结果没有可纳入的发现目录', 'info');
      return;
    }
    void runAction(() => callTool('app_manage_dirs', { action: 'adopt', paths, restartNow: true }));
  });

  el<HTMLFormElement>('form-add-dir').addEventListener('submit', (ev) => {
    ev.preventDefault();
    const submitter = ev.submitter as HTMLButtonElement | null;
    const restartNow = submitter?.dataset.restart === 'true';
    const input = el<HTMLInputElement>('input-new-dir');
    const dirPath = input.value.trim();
    if (!dirPath) {
      showToast('请输入要添加的目录路径', 'err');
      return;
    }
    void runAction(async () => {
      const res = await callTool('app_manage_dirs', {
        action: 'add',
        path: dirPath,
        restartNow,
      });
      if (res.ok !== false) input.value = '';
      return res;
    });
  });

  el<HTMLInputElement>('input-dir-search').addEventListener('input', (ev) => {
    dirSearchQuery = (ev.target as HTMLInputElement).value;
    if (currentStatus) renderDirs(currentStatus);
  });

  el<HTMLSelectElement>('select-dir-filter').addEventListener('change', (ev) => {
    dirFilter = (ev.target as HTMLSelectElement).value as DirFilter;
    if (currentStatus) renderDirs(currentStatus);
  });

  el<HTMLInputElement>('toggle-dir-group').addEventListener('change', (ev) => {
    dirGroupByParent = (ev.target as HTMLInputElement).checked;
    if (currentStatus) renderDirs(currentStatus);
  });

  el('log-filter').addEventListener('change', () => {
    if (currentLogs) renderLogs(currentLogs);
  });

  el<HTMLInputElement>('toggle-log-poll').addEventListener('change', () => {
    if (activeTab === 'logs') startLogPolling();
  });

  document.addEventListener('visibilitychange', () => {
    if (
      !document.hidden &&
      activeTab === 'logs' &&
      el<HTMLInputElement>('toggle-log-poll').checked
    ) {
      void refreshLogs();
    }
  });

  window.addEventListener('pagehide', () => {
    stopLogPolling();
    resetClearLogsConfirm();
    if (toastTimer !== null) {
      window.clearTimeout(toastTimer);
      toastTimer = null;
    }
  });

  el('btn-refresh-logs').addEventListener('click', () => void refreshLogs());
  el('btn-clear-logs').addEventListener('click', () => {
    if (!currentStatus) return;
    if (!clearLogsConfirmArmed) {
      clearLogsConfirmArmed = true;
      const btn = el<HTMLButtonElement>('btn-clear-logs');
      btn.textContent = '确认清空？';
      btn.classList.remove('btn-danger-ghost');
      btn.classList.add('btn-warning');
      btn.setAttribute('data-confirming', 'true');
      clearLogsConfirmTimer = window.setTimeout(resetClearLogsConfirm, 4000);
      return;
    }
    resetClearLogsConfirm();
    void runAction(async () => {
      const res = await callTool('app_clear_logs');
      await refreshLogs();
      return res;
    });
  });

  // Delegated clicks for dynamic rows & banners
  document.addEventListener('click', (ev) => {
    const btn = (ev.target as HTMLElement | null)?.closest<HTMLButtonElement>('button[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;

    if (action === 'toggle-banners') {
      bannersExpanded = !bannersExpanded;
      if (currentStatus) renderBanners(currentStatus);
    } else if (action === 'copy-cmd' && btn.dataset.cmd) {
      void copyText(btn.dataset.cmd).then((ok) => {
        showToast(ok ? '已复制诊断命令' : '复制失败，请手动选中复制', ok ? 'ok' : 'err');
      });
    } else if (action === 'toggle-proc-dirs') {
      const pid = Number(btn.dataset.pid);
      if (Number.isInteger(pid) && pid > 0) {
        if (expandedProcessPids.has(pid)) expandedProcessPids.delete(pid);
        else expandedProcessPids.add(pid);
        if (currentStatus) renderProcesses(currentStatus);
      }
    } else if (action === 'view-logs') {
      switchTab('logs');
    } else if (action === 'goto-dirs') {
      switchTab('dirs');
    } else if (action === 'restart-hub') {
      void runAction(() => callTool('app_control_daemon', { action: 'restart' }));
    } else if (action === 'install-bridge') {
      void runAction(() => callTool('app_control_daemon', { action: 'install_bridge' }));
    } else if (action === 'apply-isolation') {
      void runAction(() =>
        callTool('app_control_daemon', { action: 'apply_isolation', enabled: true })
      );
    } else if (action === 'adopt-active-new' && currentStatus) {
      const paths = currentStatus.discoveredDirs
        .filter((d) => d.source === 'ide-storage' || d.source === 'running-process')
        .map((d) => d.path);
      void runAction(() => callTool('app_manage_dirs', { action: 'adopt', paths, restartNow: true }));
    } else if (action?.startsWith('recycle-mcp:')) {
      const pid = Number(action.slice('recycle-mcp:'.length));
      if (Number.isInteger(pid) && pid > 0) {
        void runAction(() => callTool('app_control_daemon', { action: 'recycle_mcp', pid }));
      }
    } else if (action === 'kill-pid') {
      const pid = Number(btn.dataset.pid);
      if (Number.isInteger(pid) && pid > 0) {
        void runAction(() => callTool('app_cleanup_stray', { pids: [pid] }));
      }
    } else if (action === 'remove-dir' && btn.dataset.path) {
      const dirPath = btn.dataset.path;
      void runAction(() =>
        callTool('app_manage_dirs', { action: 'remove', path: dirPath, restartNow: false })
      );
    } else if (action === 'adopt-dir' && btn.dataset.path) {
      const dirPath = btn.dataset.path;
      void runAction(() =>
        callTool('app_manage_dirs', { action: 'adopt', paths: [dirPath], restartNow: true })
      );
    } else if (action === 'ignore-dir' && btn.dataset.path) {
      const dirPath = btn.dataset.path;
      void runAction(() => callTool('app_manage_dirs', { action: 'ignore', path: dirPath }));
    }
  });
}

async function bootstrap() {
  bindEvents();
  syncControlDisabledStates(null);

  app.ontoolresult = (result) => {
    const structured = (result.structuredContent ?? {}) as ToolStructuredResponse;
    if (structured.initialTab) switchTab(structured.initialTab);
    if (structured.status) renderStatus(structured.status);
  };

  app.onhostcontextchanged = (ctx) => {
    if (ctx.theme) applyDocumentTheme(ctx.theme);
    if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  };

  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

  // Always fetch fresh status if ontoolresult hasn't already populated it
  if (!currentStatus) {
    await refreshStatus(true);
  }
}

bootstrap().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  showInitError(msg);
  showToast(`初始化失败：${msg}`, 'err');
});
