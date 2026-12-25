import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import type {
  ActionResult,
  HubStatusSnapshot,
  LogReadResult,
} from '../types.js';

type TabName = 'overview' | 'dirs' | 'logs';

interface ToolStructuredResponse {
  ok?: boolean;
  message?: string;
  initialTab?: TabName;
  status?: HubStatusSnapshot;
  logs?: LogReadResult;
}

const app = new App({ name: 'AGY Hub', version: '0.1.0' }, {});

let currentStatus: HubStatusSnapshot | null = null;
let currentLogs: LogReadResult | null = null;
let activeTab: TabName = 'overview';
let busy = false;
let logsFetching = false;
let toastTimer: number | null = null;
let logPollTimer: number | null = null;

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

function formatSourceLabel(src: string): string {
  if (src === 'running-process') return '运行中进程';
  if (src === 'ide-storage') return '已打开窗口';
  return '近期工作区';
}

function showToast(message: string, kind: 'ok' | 'err' | 'info' = 'info') {
  const bar = el<HTMLDivElement>('toast-bar');
  bar.textContent = message;
  bar.className = `toast ${kind === 'ok' ? 'toast-ok' : kind === 'err' ? 'toast-err' : ''}`;
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    bar.classList.add('hidden');
  }, 5500);
}

function setBusy(nextBusy: boolean) {
  busy = nextBusy;
  document
    .querySelectorAll<HTMLButtonElement>(
      'button[data-lockable], button[data-action], #form-add-dir button, #btn-primary-daemon, #btn-reload-ide, #btn-stop, #btn-rollback, #btn-refresh, #btn-save-port, #btn-cleanup-all, #btn-adopt-all, #btn-clear-logs'
    )
    .forEach((b) => {
      b.disabled = nextBusy;
    });
  document
    .querySelectorAll<HTMLInputElement>(
      '#toggle-takeover, #toggle-isolation, #toggle-autoadopt'
    )
    .forEach((inp) => {
      inp.disabled = nextBusy;
    });
  if (!nextBusy && currentStatus) {
    el<HTMLButtonElement>('btn-stop').disabled =
      currentStatus.state === 'stopped' && !currentStatus.launchd.loaded;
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

  if (tab === 'logs') {
    void refreshLogs();
    startLogPolling();
  } else {
    stopLogPolling();
  }
}

function renderBanners(s: HubStatusSnapshot) {
  const container = el<HTMLDivElement>('banners');
  const html: string[] = [];

  if (s.ide.parseError) {
    html.push(`
      <div class="banner banner-err">
        <div class="banner-text">
          <strong>IDE settings.json 解析失败（已拒绝覆盖以保护配置）</strong>
          <span class="mono">${escapeHtml(s.ide.parseError)}</span>
        </div>
      </div>
    `);
  }

  if (s.runtime?.lastError && s.state !== 'running') {
    html.push(`
      <div class="banner banner-err">
        <div class="banner-text">
          <strong>守护进程异常</strong>
          <span class="mono">${escapeHtml(s.runtime.lastError)}</span>
        </div>
        <div class="banner-actions">
          <button class="btn btn-sm" data-action="view-logs" type="button">查看日志</button>
        </div>
      </div>
    `);
  }

  if (!s.ideBridge.installed) {
    html.push(`
      <div class="banner banner-info">
        <div class="banner-text">
          <strong>未安装 IDE Bridge 伴侣扩展（一键免退出重载窗口）</strong>
          <span>安装后，Hub 启动/重启/切换目录时可直接原地重载全部 IDE 窗口，无需退出 IDE。</span>
        </div>
        <div class="banner-actions">
          <button class="btn btn-sm btn-primary" data-action="install-bridge" type="button">一键安装 IDE Bridge</button>
        </div>
      </div>
    `);
  }

  if (s.config.isolateByWorkspace && !s.sidebarIsolation.isolated) {
    html.push(`
      <div class="banner banner-warn">
        <div class="banner-text">
          <strong>侧边栏未处于「窗口会话隔离」状态</strong>
          <span>当前分组=${escapeHtml(s.sidebarIsolation.groupBy ?? 'none')}，Current workspace=${s.sidebarIsolation.currentWorkspaceFilter ? '已开启' : '未开启'}。点击一键对齐并原地重载所有窗口。</span>
        </div>
        <div class="banner-actions">
          <button class="btn btn-sm btn-primary" data-action="apply-isolation" type="button">一键对齐窗口隔离</button>
        </div>
      </div>
    `);
  }

  if (s.binaryUpgradeAvailable) {
    html.push(`
      <div class="banner banner-warn">
        <div class="banner-text">
          <strong>检测到新版 agy 二进制（${escapeHtml(s.currentBinaryVersion ?? 'new')}）</strong>
          <span>当前运行中的共享 Hub 仍是旧版本，点击即可平滑重启升级。</span>
        </div>
        <div class="banner-actions">
          <button class="btn btn-sm btn-primary" data-action="restart-hub" type="button">立即重启升级</button>
        </div>
      </div>
    `);
  }

  if (s.configNeedsRestart) {
    html.push(`
      <div class="banner banner-warn">
        <div class="banner-text">
          <strong>配置已变更，尚未应用到运行中的共享 Hub</strong>
          <span>端口或托管目录与当前运行进程不一致。</span>
        </div>
        <div class="banner-actions">
          <button class="btn btn-sm btn-primary" data-action="restart-hub" type="button">立即重启生效</button>
        </div>
      </div>
    `);
  }

  const activeNewDirs = s.discoveredDirs.filter(
    (d) => d.source === 'ide-storage' || d.source === 'running-process'
  );
  if (activeNewDirs.length > 0) {
    const preview = activeNewDirs
      .slice(0, 3)
      .map((d) => d.path)
      .join(' , ');
    const more = activeNewDirs.length > 3 ? ` 等 ${activeNewDirs.length} 个目录` : '';
    const runningNote =
      s.config.autoAdoptOnIdle && (s.runtime?.activeRunningConversations ?? 0) > 0
        ? `（当前有 ${s.runtime?.activeRunningConversations} 个运行中对话，已暂停自动重启）`
        : '';
    html.push(`
      <div class="banner banner-info">
        <div class="banner-text">
          <strong>检测到 ${activeNewDirs.length} 个新打开的 IDE 目录未加入共享 Hub ${escapeHtml(runningNote)}</strong>
          <span class="mono">${escapeHtml(preview + more)}</span>
        </div>
        <div class="banner-actions">
          <button class="btn btn-sm btn-primary" data-action="adopt-active-new" type="button">一键纳入并重启</button>
          <button class="btn btn-sm" data-action="goto-dirs" type="button">查看全部</button>
        </div>
      </div>
    `);
  }

  container.innerHTML = html.join('');
}

function renderStatus(s: HubStatusSnapshot) {
  currentStatus = s;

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
    ideBadge.textContent = `已接管 IDE (:${s.config.port})`;
    ideBadge.className = 'badge badge-info';
  } else if (s.ide.takeoverActive) {
    ideBadge.textContent = 'IDE 指向其他 serverUrl';
    ideBadge.className = 'badge badge-warn';
  } else {
    ideBadge.textContent = 'IDE 默认模式';
    ideBadge.className = 'badge badge-muted';
  }

  const isoBadge = el<HTMLSpanElement>('isolation-badge');
  if (s.sidebarIsolation.isolated) {
    isoBadge.textContent = '已按窗口隔离';
    isoBadge.className = 'badge badge-ok';
  } else {
    isoBadge.textContent = '未隔离（全量可见）';
    isoBadge.className = 'badge badge-warn';
  }

  const metaParts: string[] = [];
  metaParts.push(`127.0.0.1:${s.runtime?.port ?? s.config.port}`);
  if (s.runtime?.hubPid && s.state === 'running') {
    metaParts.push(`PID ${s.runtime.hubPid}`);
    metaParts.push(`运行时长 ${formatDuration(s.runtime.hubStartedAt)}`);
  }
  if (s.currentBinaryVersion) {
    metaParts.push(`agy v${s.currentBinaryVersion}`);
  }
  if (s.runtime?.activeRunningConversations !== null && s.runtime?.activeRunningConversations !== undefined) {
    metaParts.push(`运行中对话 ${s.runtime.activeRunningConversations}`);
  }
  metaParts.push(`launchd: ${s.launchd.loaded ? '托管中' : '未加载'}`);
  metaParts.push(
    s.ideBridge.installed
      ? `IDE Bridge: ${s.ideBridge.connectedWindows.length} 窗在线`
      : 'IDE Bridge: 未安装'
  );
  el<HTMLDivElement>('status-meta').textContent = metaParts.join(' · ');

  const primaryBtn = el<HTMLButtonElement>('btn-primary-daemon');
  primaryBtn.textContent = s.state === 'running' ? '重启 Hub' : '启动共享 Hub';
  el<HTMLButtonElement>('btn-stop').disabled =
    busy || (s.state === 'stopped' && !s.launchd.loaded);

  // Tab counters
  const strayPill = el<HTMLSpanElement>('tab-stray-count');
  strayPill.textContent = String(s.strayProcessCount);
  strayPill.className = s.strayProcessCount > 0 ? 'tab-pill pill-warn' : 'tab-pill hidden';
  el<HTMLSpanElement>('tab-dirs-count').textContent = String(s.managedDirs.length);

  renderBanners(s);

  // Processes table
  const cleanupBtn = el<HTMLButtonElement>('btn-cleanup-all');
  cleanupBtn.classList.toggle('hidden', s.strayProcessCount === 0);

  const procBody = el<HTMLTableSectionElement>('process-tbody');
  if (s.processes.length === 0) {
    procBody.innerHTML = `<tr><td colspan="6" class="empty-cell">当前未检测到运行中的 agy --hub 进程</td></tr>`;
  } else {
    procBody.innerHTML = s.processes
      .map((p) => {
        const roleBadge = p.isManagedHub
          ? '<span class="badge badge-ok">共享主 Hub</span>'
          : '<span class="badge badge-warn">游离进程</span>';
        const staleBadge = p.isStaleBinary
          ? ' <span class="badge badge-err">旧版二进制</span>'
          : '';
        const dirsHtml =
          p.dirs.length > 0
            ? `<div class="dir-tags">${p.dirs
                .map((d) => `<span class="dir-tag mono" title="${escapeHtml(d)}">${escapeHtml(d)}</span>`)
                .join('')}</div>`
            : '<span class="muted">（无 --add-dir）</span>';
        const actionHtml = p.isManagedHub
          ? '<span class="muted">launchd 守护</span>'
          : `<button class="btn btn-sm btn-danger-ghost" data-action="kill-pid" data-pid="${p.pid}" type="button">终止</button>`;

        const portDisplay =
          p.isManagedHub && s.runtime?.internalHubPort && s.runtime.port !== p.port
            ? `${s.runtime.port} → ${p.port ?? '-'}`
            : String(p.port ?? '-');

        return `
          <tr>
            <td>${roleBadge}${staleBadge}</td>
            <td class="mono">${p.pid}</td>
            <td class="mono">${portDisplay}</td>
            <td class="mono">${escapeHtml(p.startedAt)}</td>
            <td>${dirsHtml}</td>
            <td class="col-action">${actionHtml}</td>
          </tr>
        `;
      })
      .join('');
  }

  // Settings form
  el<HTMLInputElement>('input-port').value = String(s.config.port);
  el<HTMLInputElement>('toggle-takeover').checked = s.config.takeoverIde;
  el<HTMLInputElement>('toggle-isolation').checked = s.sidebarIsolation.isolated;
  el<HTMLInputElement>('toggle-autoadopt').checked = s.config.autoAdoptOnIdle;

  const isoDesc = el<HTMLDivElement>('isolation-desc');
  const grpText = s.sidebarIsolation.groupBy ?? 'none';
  const cwText = s.sidebarIsolation.currentWorkspaceFilter ? '已开启' : '未开启';
  isoDesc.textContent = `当前侧边栏：分组=${grpText} · Current workspace=${cwText}（开启后每个 IDE 窗口只展示当前工作区项目会话，底层共享 127.0.0.1:${s.config.port} 实时同步）。`;

  el<HTMLDivElement>('system-kv').innerHTML = `
    <span><strong>agy:</strong> ${escapeHtml(s.currentBinaryPath)}</span>
    <span><strong>app_data_dir:</strong> ${escapeHtml(s.config.appDataDir)}</span>
    <span><strong>IDE settings:</strong> ${escapeHtml(s.ide.serverUrlMasked ?? '未设置 serverUrl（默认模式）')}</span>
    <span><strong>LaunchAgent:</strong> ${escapeHtml(s.launchd.label)}</span>
  `;

  // Managed dirs table
  const managedBody = el<HTMLTableSectionElement>('managed-dirs-tbody');
  if (s.managedDirs.length === 0) {
    managedBody.innerHTML = `<tr><td colspan="4" class="empty-cell">暂无托管目录。启动时将自动导入当前 IDE 窗口目录，或在上方手动添加。</td></tr>`;
  } else {
    managedBody.innerHTML = s.managedDirs
      .map((d) => {
        const diskBadge = d.exists
          ? '<span class="badge badge-ok">存在</span>'
          : '<span class="badge badge-err">不存在</span>';
        const activeBadge =
          s.state !== 'running'
            ? '<span class="badge badge-muted">未启动</span>'
            : d.inRunningHub
              ? '<span class="badge badge-ok">已生效</span>'
              : '<span class="badge badge-warn">待重启生效</span>';
        return `
          <tr>
            <td class="mono">${escapeHtml(d.path)}</td>
            <td>${diskBadge}</td>
            <td>${activeBadge}</td>
            <td class="col-action">
              <button class="btn btn-sm btn-danger-ghost" data-action="remove-dir" data-path="${escapeHtml(d.path)}" type="button">移除</button>
            </td>
          </tr>
        `;
      })
      .join('');
  }

  // Discovered dirs table
  const adoptAllBtn = el<HTMLButtonElement>('btn-adopt-all');
  adoptAllBtn.classList.toggle('hidden', s.discoveredDirs.length === 0);

  const discBody = el<HTMLTableSectionElement>('discovered-dirs-tbody');
  if (s.discoveredDirs.length === 0) {
    discBody.innerHTML = `<tr><td colspan="4" class="empty-cell">未发现新的未托管目录</td></tr>`;
  } else {
    discBody.innerHTML = s.discoveredDirs
      .map(
        (d) => `
        <tr>
          <td class="mono">${escapeHtml(d.path)}</td>
          <td><span class="badge badge-muted">${formatSourceLabel(d.source)}</span></td>
          <td class="mono">${escapeHtml(d.lastSeenAt ? d.lastSeenAt.slice(0, 16).replace('T', ' ') : '-')}</td>
          <td class="col-action">
            <button class="btn btn-sm btn-primary" data-action="adopt-dir" data-path="${escapeHtml(d.path)}" type="button">纳入并重启</button>
            <button class="btn btn-sm" data-action="ignore-dir" data-path="${escapeHtml(d.path)}" type="button">忽略</button>
          </td>
        </tr>
      `
      )
      .join('');
  }
}

function renderLogs(logs: LogReadResult) {
  currentLogs = logs;
  el<HTMLDivElement>('log-path-label').textContent = `${logs.logPath}（共 ${logs.totalLines} 行，展示末尾 ${logs.lines.length} 行）`;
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
    showToast(`刷新失败：${err instanceof Error ? err.message : String(err)}`, 'err');
  }
}

async function refreshLogs() {
  if (logsFetching) return;
  logsFetching = true;
  try {
    const res = await callTool('app_get_logs', { lines: 250 });
    if (res.logs) renderLogs(res.logs);
  } catch (err) {
    el<HTMLPreElement>('log-viewer').textContent = `日志读取失败：${err instanceof Error ? err.message : String(err)}`;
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

  el('btn-refresh').addEventListener('click', () => void refreshStatus(false));

  el('btn-primary-daemon').addEventListener('click', () => {
    const action = currentStatus?.state === 'running' ? 'restart' : 'start';
    void runAction(() => callTool('app_control_daemon', { action }));
  });

  el('btn-reload-ide').addEventListener('click', () => {
    void runAction(() => callTool('app_control_daemon', { action: 'reload_windows' }));
  });

  el('btn-stop').addEventListener('click', () => {
    void runAction(() => callTool('app_control_daemon', { action: 'stop', rollbackIde: true }));
  });

  el('btn-rollback').addEventListener('click', () => {
    void runAction(() =>
      callTool('app_control_daemon', { action: 'rollback', stopDaemon: false })
    );
  });

  el('btn-save-port').addEventListener('click', () => {
    const portVal = Number(el<HTMLInputElement>('input-port').value);
    void runAction(() => callTool('app_update_settings', { port: portVal }));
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

  el('btn-cleanup-all').addEventListener('click', () => {
    void runAction(() => callTool('app_cleanup_stray', {}));
  });

  el('btn-adopt-all').addEventListener('click', () => {
    if (!currentStatus) return;
    const paths = currentStatus.discoveredDirs.map((d) => d.path);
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

  el('log-filter').addEventListener('change', () => {
    if (currentLogs) renderLogs(currentLogs);
  });

  el<HTMLInputElement>('toggle-log-poll').addEventListener('change', () => {
    if (activeTab === 'logs') startLogPolling();
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && activeTab === 'logs' && el<HTMLInputElement>('toggle-log-poll').checked) {
      void refreshLogs();
    }
  });

  window.addEventListener('pagehide', () => {
    stopLogPolling();
    if (toastTimer !== null) {
      window.clearTimeout(toastTimer);
      toastTimer = null;
    }
  });

  el('btn-refresh-logs').addEventListener('click', () => void refreshLogs());
  el('btn-clear-logs').addEventListener('click', () => {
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

    if (action === 'view-logs') {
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
  showToast(`初始化失败：${err instanceof Error ? err.message : String(err)}`, 'err');
});
