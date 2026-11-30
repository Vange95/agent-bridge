# Agent Bridge (Shared Agent Workspace)

让 **Antigravity (Gemini)** 与 **Codex (GPT)** 在你指定的本地项目上共享项目记忆、交接记录、Skills、业务 MCP 配置以及原生历史对话，实现“底层两个 Agent，用起来像同一个 Agent”的丝滑单人接力体验。

---

## 核心特性

- **项目自动发现与统一管理**
  自动扫描本机 Antigravity 与 Codex 的历史项目与工作区，在控制台统一管理哪些项目开启跨 Agent 同步，并支持同步模式（**完整原文 `full`** / **精简摘要 `summary`**）与自动同步开关。
- **双向实时接力与原生窗口同步**
  - **一键同步到 Codex / Antigravity**：可将当前上下文、未读交接和增量对话直接注入或打开目标 Agent 窗口（支持 Antigravity Runtime Bridge、生命周期 Hook 与持久化同步队列）。
  - **游标增量同步与握手过滤**：按会话游标增量拉取对方新增对话，自动过滤内部握手消息与系统提示噪音，并对敏感凭证进行脱敏处理。
- **共享项目记忆与交接快照**
  通过 SQLite（Node 内置 `node:sqlite`）持久化每个项目的 `project.md`（项目背景）、`decisions.md`（技术决策与踩坑）、`tasks.md`（当前进度）以及跨 Agent 交接记录（Handoff）。
- **极简 5 工具 MCP Server（`@shared-agent/mcp-server`）**
  通过 Stdio MCP 协议同时接入 Antigravity 与 Codex：
  - `list_synced_projects`：列出已开启同步的项目及状态
  - `sync_context`：拉取共享记忆、未读交接、Git 未提交改动、业务 MCP 差异提醒及对方增量对话
  - `update_memory`：更新 `project` / `decisions` / `tasks` 共享记忆
  - `send_handoff`：写入交接摘要与下一步行动建议
  - `read_peer_conversations`：按需回溯另一个 Agent 的历史会话原文或摘要
- **业务 MCP 与 Skills 双向同步**
  - **MCP 配置无损管理**：自动检测两边配置差异并支持一键同步业务 MCP；每次修改 `~/.gemini/config/mcp_config.json` 或 `~/.codex/config.toml` 前，均会在 `~/.shared-agent-workspace/backups/` 生成带时间戳的 `.bak` 备份。
  - **Skills 共享与链接**：支持全局与项目级 Skills 的状态检测、软链同步、解除链接及失效链接清理。
- **Web 控制台 + macOS 原生菜单栏应用**
  - 本地 Web 控制台（`http://127.0.0.1:3847`）：支持可拖拽调整侧边栏、自适应布局、对话预览、记忆编辑、MCP 与 Skills 管理。
  - 原生 macOS 应用（`NSWindow` + `WKWebView` + 顶部菜单栏常驻），支持一键打包 `.app` 与 `.dmg`。

---

## 目录结构

```text
.
├── packages/
│   ├── core/          # @shared-agent/core：项目发现、JSONL 解析与脱敏、SQLite 存储、同步引擎、MCP/Skill 同步
│   ├── mcp-server/    # @shared-agent/mcp-server：5 工具 Stdio MCP Server 与 Antigravity 生命周期 Hook
│   └── web/           # @shared-agent/web：本地 HTTP API 服务与浏览器端控制台 UI
├── macos/             # macOS 原生菜单栏 + WKWebView 宿主源码（Swift）与 Info.plist
├── scripts/           # macOS .app / .dmg 打包脚本（build-macos-app.sh）
├── package.json       # npm workspaces 根配置
└── tsconfig.base.json # TypeScript 公共编译配置
```

---

## 环境要求

- **Node.js**：`>= 22.5.0`（使用内置 `node:sqlite`）
- **操作系统**：macOS（Web 控制台与 MCP Server 基于 Node.js；原生菜单栏应用编译依赖 macOS `swiftc`）

---

## 快速开始

### 1. 安装依赖与构建

```bash
npm install
npm run build
```

### 2. 启动本地控制台

```bash
npm start
```

启动后在浏览器访问：**http://127.0.0.1:3847**

### 3. 打包 macOS 原生应用（可选）

```bash
# 仅打包到 release/Agent Bridge.app
npm run build:app

# 打包并直接安装到 /Applications/Agent Bridge.app
bash scripts/build-macos-app.sh --install

# 打包为 DMG 安装镜像（release/Agent Bridge.dmg）
npm run build:dmg
```

双击 `Agent Bridge.app` 即可在顶部菜单栏运行后台服务并打开原生控制台窗口。

---

## 日常使用流程

1. **开启项目同步**：打开控制台，在左侧项目列表中选中需要互通的项目，开启 **“跨 Agent 同步”**，按需选择默认对话粒度（**完整原文** / **精简摘要**）和 **“自动同步”**。
2. **接入桥梁 MCP**：在控制台右上角 **“MCP 接入与同步”** 中一键写入 Antigravity 与 Codex 的桥梁 MCP 配置，并可按需同步两边缺失的业务 MCP 与 Skills。
3. **跨 Agent 无缝接力**：
   - 在已开启同步的项目里工作时，切换到另一个 Agent 后可自动或手动调用 `sync_context` 拉取共享记忆、未读交接、Git 状态与对方增量对话；
   - 阶段性任务结束时，调用 `update_memory` / `send_handoff` 沉淀上下文，或直接在控制台点击同步到目标 Agent 窗口。

---

## 配置备份与恢复

所有对 `~/.gemini/config/mcp_config.json` 和 `~/.codex/config.toml` 的写入操作都会先在 `~/.shared-agent-workspace/backups/` 生成带时间戳的 `.bak` 备份文件。如需卸载，可在控制面板点击 **“移除桥梁配置”**，或直接用备份文件恢复。
