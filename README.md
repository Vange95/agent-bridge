# Agent Bridge

让 **Antigravity (Gemini)** 与 **Codex (GPT)** 在你指定的本地项目上共享文件、记忆、交接记录和原生历史对话，实现“底层两个 Agent，用起来像同一个 Agent”的丝滑单人接力体验。

## 目录结构

- `packages/core`：核心引擎（自动扫描 Antigravity / Codex 所有本地项目、解码双方原生 JSONL 对话、游标增量同步、敏感凭证脱敏、SQLite 状态库、MCP 配置无损备份合并与业务 MCP 差异检测）
- `packages/mcp-server`：极简 5 工具 Stdio MCP Server（`list_synced_projects`、`sync_context`、`update_memory`、`send_handoff`、`read_peer_conversations`）
- `packages/web`：浏览器端管理控制台（本地 HTTP API + Web UI）
- `参考项目/`：调研参考的三个开源项目（`concord-mcp`、`agent-bus-mcp`、`projectmem`）

## 快速启动

```bash
npm install
npm run build
npm start
```

启动后在浏览器打开：**http://127.0.0.1:3847**

### macOS 一键封装（菜单栏应用）

```bash
npm run build:app
```

生成的应用位于 `release/Agent Bridge.app`（可拖入「应用程序」，或执行 `bash scripts/build-macos-app.sh --install` 直接安装到 `/Applications/Agent Bridge.app`）。双击即可在顶部菜单栏运行后台服务并自动打开控制台。

## 日常使用流程

1. 打开浏览器控制台 `http://127.0.0.1:3847`，左侧会自动列出你本机 Antigravity 与 Codex 的所有项目。
2. 选中想互通的项目，勾选 **“开启跨 Agent 同步”**，按需勾选 **“自动同步”** 和默认对话粒度（**精简摘要** / **完整原文**）。
3. 在右上角 **“MCP 接入与同步”** 中确认 Antigravity 与 Codex 的桥梁 MCP 已配置（修改配置前会自动备份到 `~/.shared-agent-workspace/backups/`），并可按需一键同步两边缺失的业务 MCP。
4. 重启或新开 Antigravity / Codex 会话后，在已开启同步的项目里直接工作：
   - 切换 Agent 时，对方会自动调用 `sync_context` 拉取共享记忆、未读交接、Git 防覆盖提示以及前一个 Agent 的增量对话；
   - 阶段性结束时，调用 `send_handoff` / `update_memory` 沉淀记录，切回原 Agent 一样双向回流不丢上下文。

## 配置备份与恢复

所有对 `~/.gemini/config/mcp_config.json` 和 `~/.codex/config.toml` 的写入操作都会先在 `~/.shared-agent-workspace/backups/` 生成带时间戳的 `.bak` 备份文件。如需卸载，可在控制面板点击 **“移除桥梁配置”**，或直接用备份文件覆盖恢复。
