# AGY Hub

**面向 macOS 的单实例 Antigravity Hub 守护进程管理器、工作区自动发现与原生侧边栏 MCP App 控制台。**

在多个 Antigravity IDE 窗口之间共享**唯一一个本地 `agy --hub`** 后端进程，彻底消除跨窗口会话不同步与归档/置顶状态互相覆盖的问题；同时保持各窗口侧边栏仅展示当前仓库会话，并支持随时一键无损回滚至 IDE 原生模式。

[English](./README.md) | 简体中文

[![Node.js 20+](https://img.shields.io/badge/Node.js-20%2B-339933.svg?style=flat-square&logo=node.js&logoColor=white)](package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6.svg?style=flat-square&logo=typescript&logoColor=white)](tsconfig.json)
[![macOS launchd](https://img.shields.io/badge/macOS-launchd-111827.svg?style=flat-square&logo=apple&logoColor=white)](docs/architecture.md)
[![MCP App](https://img.shields.io/badge/MCP-Stdio%20%2B%20Sidebar%20App-0EA5E9.svg?style=flat-square)](plugins/antigravity/README.md)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg?style=flat-square)](LICENSE)

[系统架构](./docs/architecture.md) · [Antigravity 插件说明](./plugins/antigravity/README.md) · [参与贡献](./CONTRIBUTING.md) · [安全策略](./SECURITY.md)

---

## 为什么需要 AGY Hub？

当你在 macOS 上同时打开多个 Antigravity IDE 窗口时，每个窗口默认会拉起各自独立的 `agy --hub` 进程。多个本地 Hub 并发写入 `~/.gemini/antigravity/annotations/`，极易导致跨窗口会话不同步、置顶/归档互相覆盖，且在 `agy` 二进制升级后留下陈旧的游离进程。

AGY Hub 在不修改官方 `agy` 二进制的前提下提供完整解法：

1. **全局唯一 `agy --hub`，全功能无缝兼容**：通过 macOS `launchd`（`com.local.agy-hub`，配置 `RunAtLoad` 与 `KeepAlive`）在内置本机回环代理（默认 `127.0.0.1:4400`）后托管单个官方 `agy --hub`，向 `antigravity.serverUrl` 写入不含 `#t=` 的干净地址并桥接窗口级 CSRF 请求头，让多窗口**侧边栏聊天、Generate Commit Message 与行内补全**全部正常工作。
2. **窗口级侧边栏与弹窗通知隔离**：自动维护 `state.vscdb` 中的 `Projects` 分组与 `Current workspace` 筛选条件，并在本机代理层按会话归属工作区过滤 `ShowBrowserNotification` 弹窗，让任务完成/授权审批/等待输入提示只在对应仓库窗口弹出，不再波及其他无关窗口。
3. **免退出一键原地重载（`IDE Bridge`）**：内置轻量伴侣扩展 VSIX（`agy-hub-local.agy-hub-bridge`），监听 `~/.agy-hub/reload-trigger.json`，在 Hub 启动、重启、纳入新目录或回滚时直接触发各窗口原地重载，无需退出整个 IDE。
4. **工作区自动发现与空闲自动纳管**：自动扫描在跑的 `agy --hub` 参数、`globalStorage/storage.json` 及近 14 天的 `workspaceStorage`（支持展开 `.code-workspace`）。可在侧边栏面板一键纳入新目录，或开启 **空闲自动纳入（Auto-Adopt on Idle）**——严格等待 `ListConversations` 返回 0 个运行中对话时才平滑重启，绝不打断正在执行的 Agent 任务。
5. **游离进程与旧版本二进制巡检**：结合 `ps` 与 macOS `lsof` inode 校验，精准识别残留的游离 `agy --hub` 进程及升级后仍在运行的旧二进制版本，并支持先重载窗口再安全清理（绝不误杀主托管 Hub）。
6. **默认安全与一键回滚**：强制仅允许 `127.0.0.1`/`localhost` 回环地址，全链路对 `#t=`、CSRF 与 Bearer Token 脱敏，首次修改 IDE 配置前自动生成 `*.agy-hub.bak` 备份，随时通过 `agy-hub rollback` 或面板按钮一键恢复 IDE 默认模式。
7. **空闲内存自愈与重型 MCP 泄漏巡检**：基于 macOS `footprint` 真实内存采样（含压缩/Swap，非 macOS 降级 RSS）与 4 重安全守卫（0 运行中对话、连续 2 次超限、冷却期、保护活跃非 MCP 后台任务）；优先精准回收单个超标 MCP 子进程，必要时空闲平滑重启主 Hub。
8. **内置单实例 Streamable HTTP MCP 共享网关**：在回环代理 `/__agy_hub__/mcp/<id>` 上托管共享 MCP（内置 `hub` 零子进程；外部 stdio MCP 懒启动、多客户端复用单进程、JSON-RPC ID 重映射与 `_meta` 完整透传、崩溃自动恢复与空闲超时回收），支持 `agy-hub mux sync` / `agy-hub mux restore` 一键切换与无损回滚。

---

## 系统架构

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/architecture/agy-hub-architecture.dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/architecture/agy-hub-architecture.light.png">
  <img alt="AGY Hub 系统架构图" src="docs/architecture/agy-hub-architecture.light.png" width="100%">
</picture>

> 可在浏览器中打开交互式架构图 [`docs/architecture/agy-hub-architecture.html`](docs/architecture/agy-hub-architecture.html)（矢量版本：[浅色 SVG](docs/architecture/agy-hub-architecture.light.svg) · [深色 SVG](docs/architecture/agy-hub-architecture.dark.svg)）。完整设计说明见 [`docs/architecture.md`](docs/architecture.md)。

**一眼看懂：**
- **统一控制面**：`agy-hub` CLI（`src/cli/index.ts`）与原生 Antigravity MCP Stdio + 侧边栏 UI（`src/mcp/server.ts`）统一调用 `AgyHubController`（`src/core/controller.ts`）。
- **受控守护生命周期**：`src/core/launchd.ts` 通过 `com.local.agy-hub` 拉起 `src/daemon/supervisor.ts`，由 Supervisor 启动唯一官方 `agy --hub`、在内存中持有 CSRF Token、轮转脱敏日志并定期探测 `/healthz`。
- **安全 IDE 联动**：`src/core/ide-settings.ts`、`src/core/sidebar-prefs.ts` 与 `src/core/ide-bridge.ts` 分别负责原子化 JSONC 配置读写、SQLite 侧边栏隔离设置以及基于 Nonce 去重的窗口原地重载。

---

## 核心工作流

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/architecture/agy-hub-workflow.dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/architecture/agy-hub-workflow.light.png">
  <img alt="AGY Hub 核心工作流" src="docs/architecture/agy-hub-workflow.light.png" width="100%">
</picture>

> 可在浏览器中打开交互式流程图 [`docs/architecture/agy-hub-workflow.html`](docs/architecture/agy-hub-workflow.html)（[浅色 SVG](docs/architecture/agy-hub-workflow.light.svg) · [深色 SVG](docs/architecture/agy-hub-workflow.dark.svg)）。

1. **自动发现并初始化目录**：首次启动且 `dirs` 为空时，自动从在跑 Hub 与当前打开的 IDE 窗口提取工作区路径作为初始托管列表。
2. **启动前自检与拉起**：`launchd` 启动 `supervisor.ts`，先校验 `~/.gemini/bin/agy` 存在且 `127.0.0.1:<port>` 未被占用，再携带内存级 `ANTIGRAVITY_SERVER_CSRF_TOKEN` 拉起唯一 `agy --hub`。
3. **接管、隔离与原地重载**：捕获本地回环 bootstrap URL 后，原子写入 `antigravity.serverUrl`（所有日志与状态文件严格脱敏），按需写入 `state.vscdb` 侧边栏隔离配置，并通知已连接 IDE Bridge 的窗口自动原地重载接入。
4. **健康巡检与空闲自动纳管**：按 `pollIntervalSec`（默认 `15s`）探测 `/healthz`、查询活跃对话数、超 5 MB 自动日志轮转；开启 `autoAdoptOnIdle` 时仅在活跃对话数为 `0` 时合并新工作区并由 `launchd` 平滑重启。
5. **一键回滚恢复**：执行 `agy-hub rollback` 或停止守护进程时，自动清除 `settings.json` 中的 `antigravity.serverUrl` 并通知窗口原地重载，秒级切回 IDE 原生单窗口模式。

---

## 快速开始

### 环境要求

- **macOS**（用于 `launchd` 守护进程管理、`lsof` 二进制 inode 检测及 Antigravity IDE 联动）
- **Node.js 20+** 与 **npm 10+**
- **Antigravity CLI（`~/.gemini/bin/agy`）** 与 **Antigravity IDE**
- macOS 自带 `sqlite3`、`python3` 与 `zip`（用于 `state.vscdb` 参数化写入与 `.vsix` 打包）

### 一键构建、全局安装与验证

推荐直接运行内置脚本，一步完成依赖检查、构建、全局 `npm link`（避免 `command not found: agy-hub`）及 Antigravity 原生插件安装（默认不重启正在运行的 Hub）：

```bash
git clone https://github.com/pengzuhao/agy-hub.git
cd agy-hub
./scripts/setup.sh            # 或 npm run setup
./scripts/setup.sh --verify   # 运行 typecheck + build + 全部单测（或 npm run verify）
```

> 可选参数：`--dry-run` 仅预览步骤与 MCP 迁移；`--enable-mux` 在确认无活跃非 MCP 后台任务后自动重启 Hub 并执行 `agy-hub mux sync`（可加 `--force-restart` 跳过检查）。

安装完成后重载 Antigravity MCP 服务（或重启 Antigravity），即可在左侧导航栏（`global`）及右侧边栏 `+` 菜单（`aux_pane`）中打开 **AGY Hub** 控制台。

### 启动共享 Hub、内存巡检与 MCP 共享网关

```bash
# 安装轻量 IDE Bridge 伴侣扩展，开启免退出一键重载窗口
agy-hub install-bridge

# 启动由 launchd 托管的共享 Hub（默认 127.0.0.1:4400）
agy-hub start

# 查看守护进程健康状态、游离进程、内存占用与新发现的工作区
agy-hub status
agy-hub memory

# 单独回收泄漏的 MCP 子进程（不影响主 Hub 或其他后台任务）
agy-hub recycle-mcp <pid>

# 预览并启用内置 Streamable HTTP MCP 共享网关（自动备份为 *.agy-hub-mux.bak）
agy-hub mux sync --dry-run
agy-hub mux sync

# 重载窗口并清理残留的游离 agy --hub 进程
agy-hub cleanup-stray

# 随时一键无损回滚 MCP 配置或 IDE 默认模式
agy-hub mux restore
agy-hub rollback --stop
```

---

## CLI 命令一览

| 命令 | 说明 |
| :--- | :--- |
| `agy-hub status [--json]` | 查看守护状态、监听端口、IDE 接管状态、窗口隔离状态、游离进程及新发现的工作区 |
| `agy-hub start` | 初始化托管目录（若为空）、应用窗口隔离、安装并启动 `com.local.agy-hub` LaunchAgent 并重载窗口 |
| `agy-hub restart` | 重启 `launchd` 托管进程（`launchctl kickstart -k`）并通知已连窗口重连 |
| `agy-hub stop [--keep-ide-url] [--remove-plist]` | 停止守护进程并默认清除 `antigravity.serverUrl`（加 `--keep-ide-url` 保留配置，`--remove-plist` 同时移除 plist） |
| `agy-hub rollback [--stop]` | 关闭 `takeoverIde`、移除 `antigravity.serverUrl` 并重载窗口，加 `--stop` 同时停止后台守护 |
| `agy-hub cleanup-stray` | 优先通过 IDE Bridge 重载窗口释放旧 Hub，再向残留游离 `agy --hub` 进程发送 `SIGTERM` |
| `agy-hub install-bridge` | 向 Antigravity IDE 安装构建好的 `dist/ide-bridge/agy-hub-bridge.vsix` 伴侣扩展 |
| `agy-hub reload-windows` | 向 `~/.agy-hub/reload-trigger.json` 写入新 Nonce，触发所有活跃 IDE 窗口原地重载 |
| `agy-hub isolate <on\|off>` | 开启或关闭窗口侧边栏会话隔离（`Projects` 分组 + `Current workspace` 筛选）并原地重载窗口 |
| `agy-hub memory [--json]` | 查看托管 `agy --hub` 整棵进程树的真实 `footprint` 内存、MCP 子进程与受保护后台任务 |
| `agy-hub recycle-mcp <pid>` | 二次核实确为托管 Hub 下的 MCP 子进程后发送 `SIGTERM` 单独回收内存 |
| `agy-hub mux status [--json]` | 查看已配置和运行中的共享 Streamable HTTP MCP 网关端点 |
| `agy-hub mux sync [--dry-run] [--all]` | 将本机适用的 stdio MCP 配置切换为 `http://127.0.0.1:<port>/__agy_hub__/mcp/<id>`（自动备份 `*.agy-hub-mux.bak`） |
| `agy-hub mux restore [--dry-run]` | 从 `*.agy-hub-mux.bak` 备份无损还原原始 `mcp_config.json` |
| `agy-hub logs [-n, --lines <n>]` | 输出最近 `n` 行已脱敏守护日志（默认 `120`，范围 `10..1000`） |
| `agy-hub mcp` | 启动供 Antigravity 插件使用的 MCP Stdio 服务 |
| `agy-hub daemon` | 运行前台 Supervisor 守护循环（通常由 `launchd` 调用） |

---

## 原生 Antigravity 插件与 MCP App

运行 `npm run install:agy-plugin` 会将 `plugins/antigravity/` 安装至 `~/.gemini/config/plugins/agy-hub/`，并在生成 `mcp_config.json` 时优先解析稳定的 Node 软链（如 `/opt/homebrew/bin/node`），避免 Homebrew 升级 Node 版本导致 MCP 入口失效。

### 侧边栏控制台（`ui://agy-hub/app.html`）

通过 `esbuild` 打包为单文件 HTML（严格限制 `< 750 KB`），内含三个极简标签页：

- **概览与进程**：实时展示运行状态徽章、本机 `agy --hub` 进程巡检表（标注主 Hub / 游离进程 / 旧二进制版本）、一键启动/重启/停止/重载窗口/回滚按钮，以及端口、IDE 接管、窗口隔离与空闲自动纳入开关。
- **托管目录**：管理 `--add-dir` 目录列表（检查路径是否存在及是否已加载到当前 Hub），并展示自动发现的 IDE 工作区，支持一键「纳入」或「忽略」。
- **实时日志**：直接查看和清空已脱敏的守护进程日志。

### 暴露的 MCP 工具

为避免 AI 模型误触发后台进程重启，**模型侧可见工具全部保持只读**，所有变更类工具均标记 `visibility: ['app']`（仅允许用户在 MCP App 界面内手动点击触发）：

| 工具名 | 可见范围 | 功能 |
| :--- | :--- | :--- |
| `open_agy_hub` | 模型 + 面板入口（`global` & `aux_pane`） | 打开 AGY Hub 控制台（可选 `tab`: `overview` \| `dirs` \| `logs`）并返回状态摘要 |
| `hub_status` | 模型（只读） | 查询守护健康状态、IDE 接管、窗口隔离、游离进程与新发现工作区 |
| `hub_logs` | 模型（只读） | 读取最近 `10..1000` 行脱敏日志 |
| `app_get_status` / `app_get_logs` / `app_clear_logs` | 仅 UI 面板 | 面板状态轮询与日志查看/清空 |
| `app_control_daemon` | 仅 UI 面板 | `start`、`restart`、`stop`、`rollback`、`reload_windows`、`install_bridge`、`apply_isolation`、`recycle_mcp` |
| `app_update_settings` | 仅 UI 面板 | 更新 `port`、`takeoverIde`、`autoAdoptOnIdle`、`isolateByWorkspace`、`pollIntervalSec`、`memoryGuardEnabled`、`maxHubMemoryMb`、`maxMcpChildMemoryMb`、`memoryRecycleCooldownMin` |
| `app_manage_dirs` | 仅 UI 面板 | 对工作区目录执行 `add`、`remove`、`adopt`、`ignore` |
| `app_cleanup_stray` | 仅 UI 面板 | 安全清理游离非托管 `agy --hub` 进程 |

---

## 配置与环境变量

默认配置文件位于 `~/.agy-hub/config.json`（权限 `0600`）：

```json
{
  "port": 4400,
  "appDataDir": "antigravity",
  "agyBinPath": "~/.gemini/bin/agy",
  "dirs": [],
  "ignoredDirs": [],
  "takeoverIde": true,
  "autoAdoptOnIdle": false,
  "isolateByWorkspace": true,
  "ideSettingsPath": "~/Library/Application Support/Antigravity IDE/User/settings.json",
  "pollIntervalSec": 15,
  "memoryGuardEnabled": true,
  "maxHubMemoryMb": 3072,
  "maxMcpChildMemoryMb": 1024,
  "memoryRecycleCooldownMin": 30,
  "sharedMcpServers": []
}
```

| 环境变量 | 用途 | 默认值 |
| :--- | :--- | :--- |
| `AGY_HUB_HOME` | 自定义配置、状态、触发文件与日志根目录 | `~/.agy-hub` |
| `AGY_HUB_LAUNCHD_LABEL` | 自定义 macOS `launchd` LaunchAgent 标签 | `com.local.agy-hub` |
| `AGY_BIN_PATH` | 自定义官方 `agy` 二进制路径 | `~/.gemini/bin/agy` |
| `AGY_IDE_SETTINGS_PATH` | 自定义 Antigravity IDE `settings.json` 路径 | `~/Library/Application Support/Antigravity IDE/User/settings.json` |
| `AGY_IDE_USER_DIR` | 自定义 Antigravity IDE `User` 数据目录 | `~/Library/Application Support/Antigravity IDE/User` |
| `AGY_IDE_STATE_DB_PATH` | 自定义 Antigravity IDE `globalStorage/state.vscdb` 路径 | `<ideUserDir>/globalStorage/state.vscdb` |
| `AGY_IDE_CLI_PATH` | 自定义安装 VSIX 时调用的 `antigravity-ide` CLI 路径 | `/Applications/Antigravity IDE.app/Contents/Resources/app/bin/antigravity-ide` |
| `AGY_IDE_EXTENSIONS_DIR` | 自定义 Antigravity IDE 扩展目录 | `~/.antigravity-ide/extensions` |
| `AGY_HUB_APP_HTML` | 自定义 MCP App 单文件 HTML 路径 | `dist/mcp/app.html` |

---

## 文档、贡献与安全

- 系统架构与磁盘不变量：[`docs/architecture.md`](./docs/architecture.md)
- Antigravity 插件说明：[`plugins/antigravity/README.md`](./plugins/antigravity/README.md)
- 开发指南与贡献规范：[`CONTRIBUTING.md`](./CONTRIBUTING.md)
- 威胁模型、脱敏规则与漏洞上报：[`SECURITY.md`](./SECURITY.md)
- 本项目基于 [MIT License](./LICENSE) 开源。
