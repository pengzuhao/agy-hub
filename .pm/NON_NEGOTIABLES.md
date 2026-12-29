# AGY Hub — NON_NEGOTIABLES

> 固化自 Round-1 独立盲测审计（`pm-agy-hub.md` §5）。任何修改与重构均不得违反以下契约。

| ID | 领域 | 不可妥协契约 | 校验依据 |
| :--- | :--- | :--- | :--- |
| `NN-01` | 安全 | 仅允许 `127.0.0.1` / `localhost` / `[::1]` 回环地址；`applyIdeServerUrl` 拒非回环、非 http(s)、内嵌凭据 | `src/core/ide-settings.ts` + Vitest |
| `NN-02` | 安全 | 所有日志、`state.json`、MCP 返回必须经 `redactSensitive` 脱敏 `#t=`、`--csrf_token`、CSRF 头、JSON token 字段与 Bearer | `src/core/config.ts` + Vitest |
| `NN-03` | 安全 | 代理仅在 `x-codeium-csrf-token` 非空且路径严格匹配 `/exa.language_server_pb.LanguageServerService/<Method>` 时桥接窗口 CSRF；严禁放行 `ConversationService` 等高权 API 或空/`null` Origin | `src/daemon/loopback-proxy.ts` + Vitest |
| `NN-04` | 权限分离 | 模型可见 MCP 工具（`open_agy_hub` / `hub_status` / `hub_logs`）严格只读；所有变更操作必须限定 `visibility: ['app']` | `src/mcp/server.ts` |
| `NN-05` | 数据安全 | 写入 `~/.agy-hub/*`、IDE `settings.json`、`state.vscdb` 必须原子化并在首次修改 IDE 文件前创建 `*.agy-hub.bak`；JSONC 解析失败时严禁覆盖 | `config.ts` / `ide-settings.ts` / `sidebar-prefs.ts` + Vitest |
| `NN-06` | 进程安全 | `terminateStrayHubProcesses` 必须二次扫描真实 `agy --hub`（过滤 `mic-serve` / `grep` / `zsh -c`），严禁信号 `managedHubPid` | `src/core/process-scanner.ts` + Vitest |
| `NN-07` | 无损体验 | `autoAdoptOnIdle` 仅合并活跃工作区（排除 14 天历史）且严格在 `activeRunningConversations === 0` 时重启 | `src/daemon/supervisor.ts` |
| `NN-08` | 回滚承诺 | `rollback` / 默认 `stop` 必须清除 `antigravity.serverUrl` 并触发 IDE Bridge 原地重载恢复原生模式，不丢用户其余设置与 `scheduled` / `plugins` 筛选器 | `controller.ts` / `sidebar-prefs.ts` + Vitest |
| `NN-09` | 防循环 | IDE Bridge 必须带 `nonce` 与 60s 有效期并在重启前持久化 `lastProcessedNonce`，防止窗口重载死循环 | `ide-bridge/extension.js` |
| `NN-10` | 升级稳定 | LaunchAgent 与 `mcp_config.json` 优先绑定 `/opt/homebrew/bin/node` 或 `/usr/local/bin/node` 稳定软链，避免 Homebrew Node 升级断链 | `launchd.ts` / `install-agy-plugin.mjs` |
