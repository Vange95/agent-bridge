#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  buildSyncContextPacket,
  drainPendingAntigravitySyncs,
  formatConversationDigest,
  getConversationsForProject,
  getEnvAntigravityRuntime,
  getPeerAgent,
  notifyBridgeServerRuntime,
  parseConversationFile,
  WorkspaceStore,
  writeHandoffSnapshot,
  type AgentKind,
} from '@shared-agent/core';
import { z } from 'zod';

const store = new WorkspaceStore();

function resolveCurrentAgent(explicit?: AgentKind): AgentKind {
  if (explicit === 'antigravity' || explicit === 'codex') return explicit;
  const envVal = (process.env.SHARED_AGENT_CLIENT || '').toLowerCase();
  if (envVal === 'codex') return 'codex';
  return 'antigravity';
}

function textResult(text: string, isError = false) {
  return {
    content: [{ type: 'text' as const, text }],
    isError,
  };
}

function requireEnabledProject(projectIdOrPath?: string) {
  void syncAntigravityRuntimeIfAvailable();
  const target = projectIdOrPath?.trim() || process.cwd();
  const project = store.resolveProject(target);
  if (!project) {
    return {
      error: `未找到匹配的项目登记（查询：${target}）。请先在 Shared Agent Workspace 浏览器控制面板中勾选开启该项目的同步。`,
    };
  }
  if (!project.enabled) {
    return {
      error: `项目「${project.name}」的跨 Agent 同步当前已关闭。如需访问，请在控制面板中重新开启。`,
    };
  }
  return { project };
}

const server = new McpServer({
  name: 'shared-agent-workspace',
  version: '0.1.0',
});

// 1. list_synced_projects
server.tool(
  'list_synced_projects',
  '列出用户已开启跨 Agent 同步的项目列表及同步配置（摘要/原文、自动同步状态）。',
  {},
  async () => {
    void syncAntigravityRuntimeIfAvailable();
    const projects = store.listProjects(true);
    if (projects.length === 0) {
      return textResult(
        '当前还没有开启同步的项目。请打开 Shared Agent Workspace 控制面板，从自动发现的项目列表中勾选需要同步的项目。',
      );
    }
    const lines = projects.map(
      (p) =>
        `- **${p.name}** (\`${p.id}\`)\n  - 路径：\`${p.rootPath}\`\n  - 模式：\`${p.syncMode}\` | 自动同步：${p.autoSync ? '开启' : '关闭'} | 最近同步：${p.lastSyncedAt || '尚未同步'}`,
    );
    return textResult(`已开启同步的项目（共 ${projects.length} 个）：\n\n${lines.join('\n')}`);
  },
);

// 2. sync_context
server.tool(
  'sync_context',
  '接手或继续项目工作时调用：一键拉取共享记忆（project/decisions/tasks）、未读交接消息、Git 未提交改动、业务 MCP 差异提醒，以及另一个 Agent 的增量对话记录。注意：同一窗口内与用户连续多轮对话时无需重复调用，仅在首次接手、用户切换自另一端 Agent 或主动要求同步时调用。',
  {
    project: z
      .string()
      .optional()
      .describe('项目 ID 或本地项目路径（留空则尝试使用当前工作目录）。'),
    mode: z
      .enum(['summary', 'full'])
      .optional()
      .describe('对话同步粒度：summary（精简摘要，省上下文）或 full（完整原文）。留空则遵循用户在控制面板的默认设置。'),
    incremental: z
      .boolean()
      .optional()
      .default(true)
      .describe('是否按游标只拉取上次切换后的新增对话（默认 true；设 false 可重读该会话历史）。'),
    agent: z
      .enum(['antigravity', 'codex'])
      .optional()
      .describe('当前调用方 Agent（通常自动识别，无需手动指定）。'),
    session_id: z
      .string()
      .optional()
      .describe('指定要同步的对端单个窗口 session_id（强烈建议传入，避免串读同项目其他窗口）。'),
  },
  async ({ project: projectRef, mode, incremental, agent, session_id }) => {
    const resolved = requireEnabledProject(projectRef);
    if ('error' in resolved) return textResult(resolved.error!, true);

    const readerAgent = resolveCurrentAgent(agent);
    let effectiveSessionId = session_id?.trim() || undefined;
    if (!effectiveSessionId) {
      const selfId =
        readerAgent === 'antigravity'
          ? process.env.ANTIGRAVITY_CONVERSATION_ID
          : process.env.CODEX_THREAD_ID;
      if (selfId) {
        effectiveSessionId =
          store.findPairedPeerSession(resolved.project.id, readerAgent, selfId) || undefined;
      }
    }

    const packet = buildSyncContextPacket(store, resolved.project, readerAgent, {
      mode,
      incremental,
      sessionId: effectiveSessionId,
      markRead: true,
      advanceCursor: true,
    });

    return textResult(packet.markdownBrief);
  },
);

// 3. update_memory
server.tool(
  'update_memory',
  '更新项目共享记忆文件（project.md 项目背景、decisions.md 技术决策与踩坑、tasks.md 当前进度），供另一个 Agent 切入时立即继承。',
  {
    project: z.string().optional().describe('项目 ID 或本地项目路径（留空使用当前工作目录）。'),
    section: z
      .enum(['project', 'decisions', 'tasks'])
      .describe('要更新的记忆分区：project | decisions | tasks'),
    content: z.string().min(1).describe('写入的 Markdown 内容（会自动进行敏感凭证脱敏）。'),
    mode: z
      .enum(['append', 'replace'])
      .optional()
      .default('append')
      .describe('append（追加一条带时间戳记录，默认）或 replace（完整替换该文件）。'),
    agent: z.enum(['antigravity', 'codex']).optional(),
  },
  async ({ project: projectRef, section, content, mode, agent }) => {
    const resolved = requireEnabledProject(projectRef);
    if ('error' in resolved) return textResult(resolved.error!, true);

    const currentAgent = resolveCurrentAgent(agent);
    store.updateMemoryFile(resolved.project, section, content, mode, currentAgent);
    return textResult(
      `已更新项目「${resolved.project.name}」的 .shared-agent/${section}.md（模式：${mode}，写入方：${currentAgent}）。`,
    );
  },
);

// 4. send_handoff
server.tool(
  'send_handoff',
  '完成阶段性工作或需要交接给另一个 Agent 时调用：发送结构化交接消息，并自动刷新项目下的 .shared-agent/HANDOFF.md 快照。',
  {
    project: z.string().optional().describe('项目 ID 或本地项目路径（留空使用当前工作目录）。'),
    content: z.string().min(1).describe('交接说明：完成了什么、关键结论、需要注意的问题。'),
    related_files: z.array(z.string()).optional().describe('本次涉及或修改的相对文件路径列表。'),
    next_steps: z.array(z.string()).optional().describe('建议下一个 Agent 接着执行的下一步动作。'),
    to: z
      .enum(['antigravity', 'codex', 'all'])
      .optional()
      .describe('接收方 Agent（留空则自动发给另一个 Agent）。'),
    agent: z.enum(['antigravity', 'codex']).optional(),
  },
  async ({ project: projectRef, content, related_files, next_steps, to, agent }) => {
    const resolved = requireEnabledProject(projectRef);
    if ('error' in resolved) return textResult(resolved.error!, true);

    const fromAgent = resolveCurrentAgent(agent);
    const toAgent = to || getPeerAgent(fromAgent);

    const msg = store.addHandoffMessage({
      projectId: resolved.project.id,
      fromAgent,
      toAgent,
      content,
      relatedFiles: related_files,
      nextSteps: next_steps,
    });

    writeHandoffSnapshot(store, resolved.project);

    return textResult(
      `交接消息已发送（ID: ${msg.id}，${fromAgent} → ${toAgent}），并已刷新 .shared-agent/HANDOFF.md。`,
    );
  },
);

// 5. read_peer_conversations
server.tool(
  'read_peer_conversations',
  '深入查看另一个 Agent 在该项目下的所有历史会话列表，或读取指定会话的完整原文/摘要。',
  {
    project: z.string().optional().describe('项目 ID 或本地项目路径（留空使用当前工作目录）。'),
    session_id: z
      .string()
      .optional()
      .describe('指定要读取的会话 ID；留空则返回对方 Agent 在该项目下的会话列表。'),
    mode: z
      .enum(['summary', 'full'])
      .optional()
      .default('full')
      .describe('读取指定会话时的输出模式：summary 或 full（默认 full）。'),
    agent: z.enum(['antigravity', 'codex']).optional(),
  },
  async ({ project: projectRef, session_id, mode, agent }) => {
    const resolved = requireEnabledProject(projectRef);
    if ('error' in resolved) return textResult(resolved.error!, true);

    const readerAgent = resolveCurrentAgent(agent);
    const peerAgent = getPeerAgent(readerAgent);
    const sessions = getConversationsForProject(resolved.project.rootPath, peerAgent);

    if (sessions.length === 0) {
      return textResult(`项目「${resolved.project.name}」下暂无 ${peerAgent} 的历史会话记录。`);
    }

    if (!session_id) {
      const listText = sessions
        .slice(0, 15)
        .map(
          (s, idx) =>
            `${idx + 1}. **${s.title}**\n   - session_id: \`${s.id}\`\n   - 更新时间: ${s.updatedAt}`,
        )
        .join('\n');
      return textResult(
        `${peerAgent} 在项目「${resolved.project.name}」下的会话列表（共 ${sessions.length} 个）：\n\n${listText}\n\n如需读取某一会话详情，请传入对应的 \`session_id\`。`,
      );
    }

    const target = sessions.find((s) => s.id === session_id);
    if (!target) {
      return textResult(`未找到 ${peerAgent} 的会话：${session_id}`, true);
    }

    const turns = parseConversationFile(peerAgent, target.sourcePath);
    const digest = formatConversationDigest(turns, mode, { afterIndex: -1 });
    return textResult(
      `# ${peerAgent} 会话：${target.title}\n- session_id: \`${target.id}\`\n- 更新时间: ${target.updatedAt}\n- 总轮次: ${digest.totalTurns}（模式：${mode}）\n\n${digest.formatted}`,
    );
  },
);

let lastRuntimeSyncAttemptMs = 0;

async function syncAntigravityRuntimeIfAvailable(): Promise<void> {
  const creds = getEnvAntigravityRuntime();
  if (!creds) return;
  const now = Date.now();
  if (now - lastRuntimeSyncAttemptMs < 30_000) return;
  lastRuntimeSyncAttemptMs = now;
  try {
    const notified = await notifyBridgeServerRuntime(creds, { timeoutMs: 2500 });
    if (!notified.registered && store.listPendingAntigravitySyncs().length > 0) {
      await drainPendingAntigravitySyncs(store, creds);
    }
  } catch {
    // Best-effort runtime bridge; never disrupt MCP stdio protocol
  }
}

async function main() {
  void syncAntigravityRuntimeIfAvailable();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('[shared-agent-mcp] fatal error:', err);
  process.exit(1);
});
