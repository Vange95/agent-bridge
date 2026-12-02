# Agent Bridge

让 **Antigravity (Gemini)** 与 **Codex (GPT)** 在你指定的本地项目上共享项目记忆、交接记录、Skills、业务 MCP 配置以及原生历史对话，实现“底层两个 Agent，用起来像同一个 Agent”的丝滑单人接力体验。

---

## 为什么需要 Agent Bridge？

在日常开发中，我们经常同时使用 **Antigravity** 和 **Codex**，但两个客户端各自维护独立的工作区、对话历史、MCP 配置和 Skills：

- 切换工具时，对方不知道刚刚讨论了什么、改了哪些代码、踩过什么坑；
- 项目的自定义名称、业务 MCP 和 Skills 需要在两边重复配置；
- 想把 Codex 里的某个历史会话接力到 Antigravity（或反向接力），往往需要手动复制粘贴上下文。

**Agent Bridge** 通过本地扫描、SQLite 持久化、双向同步引擎与 Stdio MCP Server，把两边的上下文与配置打通在同一个本地控制台与 macOS 菜单栏应用中。

---

## 整体架构

```text
┌───────────────────────────┐        ┌───────────────────────────┐
│   Antigravity (Gemini)    │        │       Codex (GPT)         │
│  ~/.gemini/antigravity/   │        │  ~/.codex/                │
│  ~/.gemini/config/        │        │  state_5.sqlite           │
│  conversation_summaries   │        │  .codex-global-state.sqlite
└─────────────┬─────────────┘        └─────────────┬─────────────┘
              │  Stdio MCP / Hook                  │  Stdio MCP / app-server
              ▼                                    ▼
┌──────────────────────────────────────────────────────────────────┐
│                 @shared-agent/mcp-server (5 工具)                 │
└─────────────────────────────────┬────────────────────────────────┘
                                  │
                                  ▼
┌──────────────────────────────────────────────────────────────────┐
│                     @shared-agent/core                           │
│  • 项目发现 (discovery)    • 对话解析与脱敏 (transcripts / redact)  │
│  • 同步引擎 (sync-engine)  • SQLite 存储 (store, node:sqlite)     │
│  • MCP 同步 (mcp-sync)     • Skills 软链同步 (skill-sync)         │
└─────────────────────────────────┬────────────────────────────────┘
                                  │
                                  ▼
┌──────────────────────────────────────────────────────────────────┐
│            @shared-agent/web + macOS 菜单栏宿主                   │
│  • 本地 Web 控制台 (http://127.0.0.1:3847)                       │
│  • 原生 macOS 应用 (NSWindow + WKWebView + 菜单栏常驻)            │
└──────────────────────────────────────────────────────────────────┘
```

---

## 核心特性

### 1. 自动项目发现与多维搜索
- **跨端项目自动聚合**：
  - 自动读取 Antigravity 的 `~/.gemini/antigravity/conversation_summaries.db` 与 `~/.gemini/config/projects/`；
  - 自动读取 Codex 的 `~/.codex/state_5.sqlite`、`session_index.jsonl` 以及 `~/.codex/.codex-global-state.sqlite`（同时兼容旧版 `.codex-global-state.json`），完整保留用户在 Codex 中自定义的项目显示名称与已登记但尚无对话的项目。
- **多关键词智能搜索**（快捷键 `⌘K` / `Ctrl+K` 聚焦，`Esc` 一键清空）：
  - 支持空格分隔的多关键词 `AND` 检索；
  - 同时匹配项目名称、同步别名、本地路径以及 Antigravity / Codex 对话标题，并在命中对话时展示 `命中对话：...` 提示。
- **状态筛选芯片**：支持按 `全部`、`已同步`、`Antigravity`、`Codex` 快速过滤。

### 2. 双向实时接力与原生窗口同步
- **开关即刻双向一对一同步**：
  - 打开项目同步开关后，自动开启 `autoSync` 并将两边尚未同步的窗口（**Codex → Antigravity** 与 **Antigravity → Codex**）逐一对应创建好，无需额外确认弹窗；
  - 后续任意一侧新建窗口时，后台轮询（`8s` 周期 + `3s` 防抖）会自动在另一侧生成对应的待机窗口。
- **Antigravity Sidecar 守护进程（跨重启自动保活）**：
  - 通过 `~/.gemini/config/sidecars/agent-bridge-runtime/sidecar.json` 注册后台 Sidecar（`agy-sidecar.js`），由 Antigravity 生命周期托管；
  - 无论 Antigravity 还是 Agent Bridge 重启，Sidecar 每 5 秒自动检测并上报最新连接凭证、自动排空待推送队列。
- **窗口重命名双向实时同步（零 Token）**：
  - 通过 `fs.watch` 实时监听 `~/.codex/session_index.jsonl` 与 `~/.gemini/antigravity/annotations/*.pbtxt`（辅以 `8s` 轮询兜底），任意一侧重命名已同步窗口后，约 1 秒内自动同步到另一侧；
  - 同步改名时自动保留 `[Codex]` / `[Antigravity]` 来源前缀，且仅调用元数据接口（`UpdateConversation` / `thread/name/set`），不消耗任何 Token，并通过记录对比防止循环触发。
- **Codex → Antigravity / Antigravity → Codex 原生创建**：
  - **Codex → Antigravity**：推送到 Antigravity 左侧生成 `[Codex] ...` 窗口，询问“是否开始同步信息？”，回复“开始同步”后再按需拉取上下文；
  - **Antigravity → Codex**：通过 `codex app-server --stdio` 创建真实可见的 Codex Desktop 待机窗口（或向已有线程追加消息），保留真实标题与上下文。
- **游标增量同步与噪音过滤**：
  - 按会话游标增量拉取上次同步后的新增对话，避免重复注入上下文；
  - 自动过滤内部握手消息与系统提示噪音，支持 **完整原文 (`full`)** 与 **精简摘要 (`summary`)** 两种粒度；
  - 内置凭证脱敏（API Key、Token、Bearer 等敏感信息自动打码）。

### 3. 共享项目记忆与交接快照
- 基于 Node.js 内置 `node:sqlite` 将数据持久化在 `~/.shared-agent-workspace/`：
  - **`project.md`**：项目背景、架构约束与核心目标；
  - **`decisions.md`**：技术决策、选型理由与踩坑记录；
  - **`tasks.md`**：当前进度、待办事项与下一步计划；
  - **交接消息（Handoff）**：记录跨 Agent 交接摘要、未读状态与时间线；
  - **活动记录（Activities）**：追踪每次同步、记忆更新与 MCP 接入操作。
- 开启同步的项目还会在项目根目录生成 `.shared-agent/` 快照目录，并自动维护 `AGENTS.md` / `GEMINI.md` 中的共享工作区指引区块（不覆盖已有内容）。

### 4. 极简 5 工具 MCP Server（`@shared-agent/mcp-server`）
通过 Stdio MCP 协议同时接入 Antigravity 与 Codex，Agent 在工作过程中可直接调用：

| 工具名 | 作用 |
| --- | --- |
| `list_synced_projects` | 列出所有已开启跨 Agent 同步的项目、同步模式与最近同步时间 |
| `sync_context` | 一键拉取共享记忆、未读交接、Git 未提交改动、业务 MCP 差异提醒及对方增量对话 |
| `update_memory` | 更新指定项目的 `project` / `decisions` / `tasks` 共享记忆 |
| `send_handoff` | 写入跨 Agent 交接摘要与下一步行动建议 |
| `read_peer_conversations` | 按需回溯另一个 Agent 的历史会话原文或摘要 |

### 5. 业务 MCP 与 Skills 无损同步
- **MCP 配置双向检测与同步**：自动对比 Antigravity (`~/.gemini/config/mcp_config.json`) 与 Codex (`~/.codex/config.toml`) 的业务 MCP 服务器配置，支持一键补齐缺失项。
- **自动配置备份**：每次修改 `~/.gemini/config/mcp_config.json` 或 `~/.codex/config.toml` 前，都会先在 `~/.shared-agent-workspace/backups/` 生成带时间戳的 `.bak` 备份文件。
- **Skills 管理**：支持全局与项目级 Skills 的状态检测、软链同步、一键更新、解除链接及失效软链清理。

### 6. Web 控制台 + macOS 原生菜单栏应用
- **本地 Web 控制台**（`http://127.0.0.1:3847`）：
  - 支持可拖拽调整侧边栏宽度（双击恢复默认）、自适应布局，切回窗口或标签页时自动静默刷新同步状态；
  - 项目详情页包含 5 个标签页：`对话时间线`、`项目 Skills`、`共享记忆`、`交接消息`、`活动记录`。
- **macOS 原生应用（`Agent Bridge.app`）**：
  - 基于 Swift（`NSWindow` + `WKWebView` + `NSStatusItem`）打包，后台自动托管 Web 服务，顶部菜单栏常驻，支持一键打开控制台或重启服务。

---

## 目录结构

```text
.
├── packages/
│   ├── core/          # @shared-agent/core：项目发现、JSONL 解析与脱敏、SQLite 存储、同步引擎、MCP/Skill 同步
│   ├── mcp-server/    # @shared-agent/mcp-server：5 工具 Stdio MCP Server、生命周期 Hook 与 Antigravity Sidecar 守护进程
│   └── web/           # @shared-agent/web：本地 HTTP API 服务与浏览器端控制台 UI
├── macos/             # macOS 原生菜单栏 + WKWebView 宿主源码（Swift）、图标与 Info.plist
├── scripts/           # macOS .app / .dmg 打包脚本（build-macos-app.sh）
├── package.json       # npm workspaces 根配置
└── tsconfig.base.json # TypeScript 公共编译配置
```

---

## 环境要求

- **Node.js**：`>= 22.5.0`（依赖内置 `node:sqlite`）
- **操作系统**：macOS（Web 控制台与 MCP Server 基于 Node.js；原生菜单栏应用编译依赖 macOS `swiftc`）
- **已安装客户端**：Antigravity 和/或 Codex CLI / Desktop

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

### 3. 打包 macOS 原生应用与 DMG

```bash
# 仅打包到 release/Agent Bridge.app
npm run build:app

# 打包并直接安装到 /Applications/Agent Bridge.app
bash scripts/build-macos-app.sh --install

# 打包为 DMG 安装镜像（输出 release/Agent Bridge.dmg）
npm run build:dmg
```

安装并双击 `Agent Bridge.app` 即可在顶部菜单栏运行后台服务并打开原生控制台窗口。

---

## 日常使用流程

1. **接入桥梁 MCP 与 Sidecar**：在控制台右上角 **“MCP 接入与同步”** 中一键写入 Antigravity 与 Codex 的桥梁 MCP 配置（会自动同步生成 Hook 与 Sidecar 配置），并在 Antigravity 自动化面板（Automations Dashboard）中开启一次 **`Agent Bridge Runtime Sync`** Sidecar 以保持跨重启自动推送。
2. **开启项目同步**：打开控制台，在左侧项目列表中找到需要互通的项目（支持用名称、路径、对话标题多关键词搜索），拨开同步开关即自动开启 **`autoSync`** 并将两边未同步窗口一对一建好；也可在详情页调整默认对话粒度（**完整原文** / **精简摘要**）。
3. **跨 Agent 无缝接力**：
   - 在已开启同步的项目里工作时，切换到另一个 Agent 后可自动或手动调用 `sync_context` 拉取共享记忆、未读交接、Git 状态与对方增量对话；
   - 任意一侧新开窗口或重命名窗口均会自动同步到另一侧；阶段性任务结束时，调用 `update_memory` / `send_handoff` 沉淀上下文。

---

## 数据存储与安全备份

- **本地数据目录**：`~/.shared-agent-workspace/`（包含 SQLite 状态库与配置备份，不会上传任何数据到外部服务器）。
- **配置备份与恢复**：所有对 `~/.gemini/config/mcp_config.json` 和 `~/.codex/config.toml` 的写入操作都会先在 `~/.shared-agent-workspace/backups/` 生成带时间戳的 `.bak` 备份文件。如需卸载，可在控制面板点击 **“移除桥梁配置”**，或直接用备份文件恢复。
