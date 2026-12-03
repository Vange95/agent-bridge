import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  discoverAllProjects,
  discoverAntigravityConversations,
  discoverCodexConversations,
} from './discovery.js';
import { getGitStatus } from './git-status.js';
import { getMcpIntegrationStatus } from './mcp-sync.js';
import type { WorkspaceStore } from './store.js';
import { formatConversationDigest, parseConversationFile } from './transcripts.js';
import type {
  AgentKind,
  ConversationInfo,
  GitStatusSummary,
  HandoffMessage,
  ProjectMemoryFiles,
  SyncedProjectRecord,
  SyncMode,
} from './types.js';

export interface SyncContextPacket {
  project: SyncedProjectRecord;
  readerAgent: AgentKind;
  peerAgent: AgentKind;
  mode: SyncMode;
  incremental: boolean;
  memory: ProjectMemoryFiles;
  unreadMessages: HandoffMessage[];
  recentMessages: HandoffMessage[];
  gitStatus: GitStatusSummary;
  peerLatestSession: ConversationInfo | null;
  peerConversationDigest: string;
  peerNewTurnsCount: number;
  peerTotalTurnsCount: number;
  missingBusinessMcps: string[];
  markdownBrief: string;
}

export function getPeerAgent(agent: AgentKind): AgentKind {
  return agent === 'antigravity' ? 'codex' : 'antigravity';
}

export function getConversationsForProject(
  projectPath: string,
  agent?: AgentKind,
): ConversationInfo[] {
  const all: ConversationInfo[] = [];
  if (!agent || agent === 'antigravity') {
    all.push(...discoverAntigravityConversations().filter((c) => c.projectPath === projectPath));
  }
  if (!agent || agent === 'codex') {
    all.push(...discoverCodexConversations().filter((c) => c.projectPath === projectPath));
  }
  return all.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function buildSyncContextPacket(
  store: WorkspaceStore,
  project: SyncedProjectRecord,
  readerAgent: AgentKind,
  options?: {
    mode?: SyncMode;
    incremental?: boolean;
    markRead?: boolean;
    advanceCursor?: boolean;
    sessionId?: string;
  },
): SyncContextPacket {
  const peerAgent = getPeerAgent(readerAgent);
  const mode = options?.mode ?? project.syncMode;
  const incremental = options?.incremental ?? true;
  const markRead = options?.markRead ?? true;
  const advanceCursor = options?.advanceCursor ?? true;

  store.ensureProjectSharedFiles(project.rootPath, project.name);
  const memory = store.readMemoryFiles(project.rootPath);
  const gitStatus = getGitStatus(project.rootPath);

  const unreadMessages = store.listHandoffMessages(project.id, {
    toAgent: readerAgent,
    unreadOnly: true,
    limit: 20,
  });
  const recentMessages = store.listHandoffMessages(project.id, { limit: 10 });

  if (markRead && unreadMessages.length > 0) {
    store.markMessagesRead(unreadMessages.map((m) => m.id));
  }

  // Locate peer's conversations for this project (multi-window incremental awareness)
  const peerConversations = getConversationsForProject(project.rootPath, peerAgent);
  const targetSession = options?.sessionId
    ? peerConversations.find((c) => c.id === options.sessionId) || null
    : peerConversations[0] || null;

  let peerConversationDigest = `（${peerAgent} 在该项目下尚无本地对话记录）`;
  let peerNewTurnsCount = 0;
  let peerTotalTurnsCount = 0;
  let updatedWindowsSummary = '';

  if (options?.sessionId) {
    // Explicit single-session read
    if (targetSession) {
      const turns = parseConversationFile(peerAgent, targetSession.sourcePath);
      const afterIndex = incremental
        ? store.getSessionCursor(project.id, readerAgent, peerAgent, targetSession.id)
        : -1;
      const digest = formatConversationDigest(turns, mode, { afterIndex });
      peerConversationDigest = digest.formatted;
      peerNewTurnsCount = digest.returnedTurns.length;
      peerTotalTurnsCount = digest.totalTurns;
      if (advanceCursor && digest.lastTurnIndex >= 0) {
        store.saveSessionCursor(project.id, readerAgent, peerAgent, targetSession.id, digest.lastTurnIndex);
      }
    }
  } else if (peerConversations.length > 0) {
    // Scan up to 10 most recent peer windows so new windows opened in parallel are never missed
    const candidates = peerConversations.slice(0, 10);
    const activeWindows: Array<{
      session: ConversationInfo;
      turns: ReturnType<typeof parseConversationFile>;
      afterIndex: number;
      newCount: number;
    }> = [];

    for (const conv of candidates) {
      const turns = parseConversationFile(peerAgent, conv.sourcePath);
      const afterIndex = incremental
        ? store.getSessionCursor(project.id, readerAgent, peerAgent, conv.id)
        : -1;
      const newCount = turns.filter((t) => t.index > afterIndex).length;
      if (newCount > 0) {
        activeWindows.push({ session: conv, turns, afterIndex, newCount });
      }
    }

    if (activeWindows.length === 0 && targetSession) {
      const turns = parseConversationFile(peerAgent, targetSession.sourcePath);
      peerTotalTurnsCount = turns.length;
      peerNewTurnsCount = 0;
      peerConversationDigest = `（自上次同步以来，${peerAgent} 在该项目下暂无新增对话轮次）`;
    } else if (peerConversations.length === 1 && activeWindows.length === 1) {
      // Safe single-window project: only 1 peer window exists
      const item = activeWindows[0];
      const digest = formatConversationDigest(item.turns, mode, {
        afterIndex: item.afterIndex,
        maxChars: 14000,
      });
      peerNewTurnsCount = digest.returnedTurns.length;
      peerTotalTurnsCount = digest.totalTurns;
      updatedWindowsSummary = `窗口「${item.session.title}」新增 ${digest.returnedTurns.length} 轮`;
      peerConversationDigest =
        `### 窗口：${item.session.title}（session_id: \`${item.session.id}\` · 新增 ${digest.returnedTurns.length} / 共 ${digest.totalTurns} 轮）\n${digest.formatted}`;
      if (advanceCursor && digest.lastTurnIndex >= 0) {
        store.saveSessionCursor(
          project.id,
          readerAgent,
          peerAgent,
          item.session.id,
          digest.lastTurnIndex,
        );
      }
    } else if (activeWindows.length > 0) {
      // Multiple windows exist and no explicit session_id was provided:
      // NEVER dump transcripts across unrelated windows or advance their cursors.
      const windowLines = activeWindows.map(
        (w) =>
          `- **${w.session.title}**（\`session_id: "${w.session.id}"\` · 新增 ${w.newCount} / 共 ${w.turns.length} 轮 · 更新于 ${w.session.updatedAt.slice(0, 16).replace('T', ' ')}）`,
      );
      updatedWindowsSummary = `检测到 ${activeWindows.length} 个窗口有新进展（未指定 session_id，仅列出目录防串窗）`;
      peerConversationDigest =
        `⚠️ 本项目下有多个 ${peerAgent} 窗口，为避免串读其他窗口内容，本次未自动展开对话正文（也未推进游标）。\n` +
        `请根据当前主题选择对应窗口，并传入 \`session_id\` 调用 \`sync_context\` 或 \`read_peer_conversations\`：\n\n` +
        windowLines.join('\n');
    }
  }

  // Check business MCP differences so reader knows what tools peer has configured
  const mcpStatus = getMcpIntegrationStatus();
  const missingBusinessMcps = mcpStatus.businessDiffs
    .filter((item) =>
      readerAgent === 'antigravity'
        ? item.inCodex && !item.inAntigravity
        : item.inAntigravity && !item.inCodex,
    )
    .map((item) => item.name);

  const hasMultiWindowDirectory =
    !options?.sessionId && peerConversations.length > 1 && updatedWindowsSummary.length > 0;
  const hadPriorSync = Boolean(project.lastSyncedAt);
  if (
    incremental &&
    !options?.sessionId &&
    !hasMultiWindowDirectory &&
    hadPriorSync &&
    peerNewTurnsCount === 0 &&
    unreadMessages.length === 0
  ) {
    return {
      project,
      readerAgent,
      peerAgent,
      mode,
      incremental,
      memory,
      unreadMessages,
      recentMessages,
      gitStatus,
      peerLatestSession: targetSession,
      peerConversationDigest,
      peerNewTurnsCount: 0,
      peerTotalTurnsCount,
      missingBusinessMcps,
      markdownBrief: `[Agent Bridge] 自上次同步以来，${peerAgent} 在本项目下无新增对话或未读交接消息，无需重复拉取，直接继续当前对话即可。`,
    };
  }

  store.touchLastSynced(project.id);
  store.logActivity(
    project.id,
    readerAgent,
    'context_synced',
    `${readerAgent} 同步了 ${peerAgent} 上下文（mode=${mode}, 新增对话=${peerNewTurnsCount}轮, 未读交接=${unreadMessages.length}条）`,
  );

  const briefParts: string[] = [
    `# Shared Agent Context — ${project.name}`,
    `- **项目路径**：\`${project.rootPath}\``,
    `- **当前读取方**：\`${readerAgent}\` ← 同步自 \`${peerAgent}\``,
    `- **同步模式**：\`${mode}\`（${incremental ? '游标增量' : '全量重读'}） | 自动同步：${project.autoSync ? '开启' : '关闭'}`,
  ];

  if (gitStatus.isGitRepo) {
    briefParts.push(
      `## Git 工作区状态（防覆盖提示）\n- 当前分支：\`${gitStatus.branch || 'unknown'}\`\n- 未提交改动（${gitStatus.dirtyFiles.length}）：\n${
        gitStatus.dirtyFiles.length > 0
          ? gitStatus.dirtyFiles.map((f) => `  - \`${f}\``).join('\n')
          : '  - 工作区干净'
      }`,
    );
  }

  if (missingBusinessMcps.length > 0) {
    briefParts.push(
      `## 业务 MCP 差异提醒\n\`${peerAgent}\` 配置了以下 MCP，但当前 \`${readerAgent}\` 尚未配置：${missingBusinessMcps
        .map((n) => `\`${n}\``)
        .join('、')}。如当前任务需要，可在控制面板一键同步。`,
    );
  }

  if (unreadMessages.length > 0) {
    briefParts.push(
      `## 未读交接消息（${unreadMessages.length} 条）\n` +
        unreadMessages
          .map(
            (m) =>
              `- **[${m.createdAt.slice(0, 16).replace('T', ' ')} · ${m.fromAgent} → ${m.toAgent}]**\n  ${m.content}` +
              (m.relatedFiles.length ? `\n  - 相关文件：${m.relatedFiles.join(', ')}` : '') +
              (m.nextSteps.length ? `\n  - 下一步：${m.nextSteps.join('；')}` : ''),
          )
          .join('\n'),
    );
  }

  briefParts.push(`## 项目共享记忆\n### project.md\n${memory.project.trim() || '（空）'}`);
  briefParts.push(`### decisions.md\n${memory.decisions.trim() || '（空）'}`);
  briefParts.push(`### tasks.md\n${memory.tasks.trim() || '（空）'}`);

  briefParts.push(
    `## ${peerAgent} 最近对话记录` +
      (updatedWindowsSummary
        ? `（${updatedWindowsSummary} · 本次返回 ${peerNewTurnsCount} 轮）`
        : targetSession
          ? `（会话：${targetSession.title} · 共 ${peerTotalTurnsCount} 轮，本次返回 ${peerNewTurnsCount} 轮）`
          : '') +
      `\n${peerConversationDigest}`,
  );

  const markdownBrief = briefParts.join('\n\n');

  return {
    project,
    readerAgent,
    peerAgent,
    mode,
    incremental,
    memory,
    unreadMessages,
    recentMessages,
    gitStatus,
    peerLatestSession: targetSession,
    peerConversationDigest,
    peerNewTurnsCount,
    peerTotalTurnsCount,
    missingBusinessMcps,
    markdownBrief,
  };
}

/**
 * Writes an up-to-date human & agent readable .shared-agent/HANDOFF.md snapshot
 * combining both agents' latest activity and handoff notes.
 */
export function writeHandoffSnapshot(
  store: WorkspaceStore,
  project: SyncedProjectRecord,
): { handoffPath: string; content: string } {
  store.ensureProjectSharedFiles(project.rootPath, project.name);
  const agyLatest = getConversationsForProject(project.rootPath, 'antigravity')[0] || null;
  const codexLatest = getConversationsForProject(project.rootPath, 'codex')[0] || null;
  const recentMessages = store.listHandoffMessages(project.id, { limit: 8 });
  const gitStatus = getGitStatus(project.rootPath);

  const sections: string[] = [
    `# ${project.name} — 跨 Agent 同步快照`,
    `- **更新时间**：${new Date().toISOString()}`,
    `- **同步模式**：\`${project.syncMode}\` | **自动同步**：${project.autoSync ? '开启' : '关闭'}`,
  ];

  if (gitStatus.isGitRepo) {
    sections.push(
      `## Git 状态\n分支：\`${gitStatus.branch || 'unknown'}\`\n` +
        (gitStatus.dirtyFiles.length
          ? gitStatus.dirtyFiles.map((f) => `- \`${f}\``).join('\n')
          : '- 工作区干净'),
    );
  }

  if (recentMessages.length > 0) {
    sections.push(
      `## 最近交接消息\n` +
        recentMessages
          .map(
            (m) =>
              `- **[${m.createdAt.slice(0, 16).replace('T', ' ')}] ${m.fromAgent} → ${m.toAgent}**: ${m.content}`,
          )
          .join('\n'),
    );
  }

  if (agyLatest) {
    const turns = parseConversationFile('antigravity', agyLatest.sourcePath);
    const digest = formatConversationDigest(turns, project.syncMode, { maxTurns: 8, maxChars: 4000 });
    sections.push(`## Antigravity 最新会话（${agyLatest.title}）\n${digest.formatted}`);
  }

  if (codexLatest) {
    const turns = parseConversationFile('codex', codexLatest.sourcePath);
    const digest = formatConversationDigest(turns, project.syncMode, { maxTurns: 8, maxChars: 4000 });
    sections.push(`## Codex 最新会话（${codexLatest.title}）\n${digest.formatted}`);
  }

  const content = `${sections.join('\n\n')}\n`;
  const handoffPath = join(store.getSharedDir(project.rootPath), 'HANDOFF.md');
  writeFileSync(handoffPath, content, 'utf8');
  store.touchLastSynced(project.id);
  store.logActivity(project.id, 'system', 'snapshot_written', '刷新 .shared-agent/HANDOFF.md 快照');
  return { handoffPath, content };
}

export function getFullDiscoveryView(store: WorkspaceStore) {
  const synced = store.listProjects(false);
  return discoverAllProjects(synced);
}
