import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { redactSecrets } from './redact.js';
import type {
  ActivityLog,
  AgentKind,
  HandoffMessage,
  PendingAntigravitySyncItem,
  ProjectMemoryFiles,
  SyncCursor,
  SyncedProjectRecord,
  SyncMode,
} from './types.js';

export function getAppDataDir(): string {
  const dir = process.env.SHARED_AGENT_HOME || join(homedir(), '.shared-agent-workspace');
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function makeProjectId(rootPath: string): string {
  const normalized = resolve(rootPath);
  const hash = createHash('sha256').update(normalized).digest('hex').slice(0, 10);
  const slug = basename(normalized)
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  return `prj_${slug || 'workspace'}_${hash}`;
}

const AGENTS_MD_BEGIN = '<!-- >>> shared-agent-workspace >>> -->';
const AGENTS_MD_END = '<!-- <<< shared-agent-workspace <<< -->';

const AGENTS_MD_BLOCK = `${AGENTS_MD_BEGIN}
## Agent Bridge（跨 Agent 接力规范）

本项目已通过 **Agent Bridge** 开启 **Antigravity ↔ Codex** 共享同步。为了让两个 Agent 用起来像同一个 Agent 一样无缝接续，同时避免在连续对话中重复查另一端记录，请严格遵守以下规范：

1. **同一窗口内连续对话禁止重复同步**：当用户正在当前窗口内与你连续多轮推进任务（且未提及刚在另一端 Agent 操作或要求同步）时，**不要**每轮都调用 \`sync_context\` 或 \`read_peer_conversations\`。
2. **仅在以下情况才调用 \`sync_context\`**（传入当前项目路径）：
   - 本窗口首次接手该项目且尚未同步过；
   - 用户明确表示刚在另一端 Agent 做过操作，或主动要求“同步一下 / 看另一边进展”；
   - 较长时间中断后重新回到本窗口开启新阶段任务；
   - 若当前窗口已绑定了特定对端 \`session_id\`，调用 \`sync_context\` / \`read_peer_conversations\` 时**必须传入该 \`session_id\`**，只同步一对一窗口，切勿混入同项目其他窗口内容。
3. **同步到新信息时必须先告知用户**：如果 \`sync_context\` 拉取到了另一端 Agent 的新增对话或交接进展，**正式回答的第一句话必须先明确告诉用户**（例如：“我已先同步了来自另一端 Agent 的最新信息，下面基于最新进度为你继续：”），然后再继续回答用户的问题。
4. **关键决策与进度变更时**：调用 \`update_memory\` 更新 \`project\`、\`decisions\` 或 \`tasks\`。
5. **完成阶段性工作 / 需要交接时**：调用 \`send_handoff\` 留下一条简明交接记录（做了什么、改了哪些文件、下一步建议），方便用户切到另一个 Agent 时直接接上。
${AGENTS_MD_END}`;

export class WorkspaceStore {
  private db: DatabaseSync;

  constructor(dbPath?: string) {
    const targetPath = dbPath || join(getAppDataDir(), 'state.db');
    mkdirSync(resolve(targetPath, '..'), { recursive: true });
    this.db = new DatabaseSync(targetPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        root_path TEXT NOT NULL UNIQUE,
        enabled INTEGER NOT NULL DEFAULT 1,
        auto_sync INTEGER NOT NULL DEFAULT 1,
        sync_mode TEXT NOT NULL DEFAULT 'full',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_synced_at TEXT
      );

      CREATE TABLE IF NOT EXISTS sync_cursors (
        project_id TEXT NOT NULL,
        reader_agent TEXT NOT NULL,
        peer_agent TEXT NOT NULL,
        last_session_id TEXT,
        last_turn_index INTEGER NOT NULL DEFAULT -1,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (project_id, reader_agent, peer_agent)
      );

      CREATE TABLE IF NOT EXISTS handoff_messages (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        from_agent TEXT NOT NULL,
        to_agent TEXT NOT NULL,
        content TEXT NOT NULL,
        related_files TEXT NOT NULL DEFAULT '[]',
        next_steps TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'unread',
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_handoff_project_created
        ON handoff_messages (project_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS activity_logs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        agent TEXT NOT NULL,
        action TEXT NOT NULL,
        summary TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_activity_project_created
        ON activity_logs (project_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS synced_conversations (
        project_id TEXT NOT NULL,
        source_agent TEXT NOT NULL,
        source_session_id TEXT NOT NULL,
        target_agent TEXT NOT NULL,
        target_conversation_id TEXT NOT NULL,
        title TEXT NOT NULL,
        synced_at TEXT NOT NULL,
        PRIMARY KEY (project_id, source_agent, source_session_id, target_agent)
      );

      CREATE TABLE IF NOT EXISTS session_cursors (
        project_id TEXT NOT NULL,
        reader_agent TEXT NOT NULL,
        peer_agent TEXT NOT NULL,
        session_id TEXT NOT NULL,
        last_turn_index INTEGER NOT NULL DEFAULT -1,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (project_id, reader_agent, peer_agent, session_id)
      );

      CREATE TABLE IF NOT EXISTS pending_antigravity_syncs (
        project_id TEXT NOT NULL,
        source_session_id TEXT NOT NULL,
        sync_mode TEXT NOT NULL DEFAULT 'full',
        status TEXT NOT NULL DEFAULT 'pending',
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (project_id, source_session_id)
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  private rowToProject(row: Record<string, unknown>): SyncedProjectRecord {
    return {
      id: String(row.id),
      name: String(row.name),
      rootPath: String(row.root_path),
      enabled: Number(row.enabled) === 1,
      autoSync: Number(row.auto_sync) === 1,
      syncMode: row.sync_mode === 'full' ? 'full' : 'summary',
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      lastSyncedAt: row.last_synced_at ? String(row.last_synced_at) : null,
    };
  }

  listProjects(enabledOnly = false): SyncedProjectRecord[] {
    const sql = enabledOnly
      ? 'SELECT * FROM projects WHERE enabled = 1 ORDER BY updated_at DESC'
      : 'SELECT * FROM projects ORDER BY enabled DESC, updated_at DESC';
    const rows = this.db.prepare(sql).all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.rowToProject(r));
  }

  getProjectById(id: string): SyncedProjectRecord | null {
    const row = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.rowToProject(row) : null;
  }

  getProjectByPath(rootPath: string): SyncedProjectRecord | null {
    const normalized = resolve(rootPath);
    const row = this.db.prepare('SELECT * FROM projects WHERE root_path = ?').get(normalized) as
      | Record<string, unknown>
      | undefined;
    return row ? this.rowToProject(row) : null;
  }

  resolveProject(projectIdOrPath: string): SyncedProjectRecord | null {
    if (!projectIdOrPath) return null;
    const byId = this.getProjectById(projectIdOrPath);
    if (byId) return byId;
    const byPath = this.getProjectByPath(projectIdOrPath);
    if (byPath) return byPath;

    // Also match if the passed path is a subdirectory of a synced project
    const normalized = resolve(projectIdOrPath);
    const all = this.listProjects(false);
    for (const proj of all) {
      const root = resolve(proj.rootPath);
      if (normalized === root || normalized.startsWith(`${root}/`)) {
        return proj;
      }
    }
    return null;
  }

  upsertProject(input: {
    rootPath: string;
    name?: string;
    enabled?: boolean;
    autoSync?: boolean;
    syncMode?: SyncMode;
    initializeFiles?: boolean;
  }): SyncedProjectRecord {
    const normalized = resolve(input.rootPath);
    const existing = this.getProjectByPath(normalized);
    const now = new Date().toISOString();

    if (existing) {
      const name = input.name?.trim() || existing.name;
      const enabled = input.enabled ?? existing.enabled;
      const autoSync = input.autoSync ?? existing.autoSync;
      const syncMode = input.syncMode ?? existing.syncMode;

      this.db
        .prepare(
          `UPDATE projects
           SET name = ?, enabled = ?, auto_sync = ?, sync_mode = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(name, enabled ? 1 : 0, autoSync ? 1 : 0, syncMode, now, existing.id);

      if (enabled && input.initializeFiles !== false && existsSync(normalized)) {
        this.ensureProjectSharedFiles(normalized, name);
      }

      this.logActivity(
        existing.id,
        'user',
        enabled ? 'project_sync_updated' : 'project_sync_disabled',
        `${enabled ? '更新同步设置' : '关闭同步'}（auto_sync=${autoSync}, mode=${syncMode}）`,
      );

      return this.getProjectById(existing.id)!;
    }

    const id = makeProjectId(normalized);
    const name = input.name?.trim() || basename(normalized) || normalized;
    const enabled = input.enabled ?? true;
    const autoSync = input.autoSync ?? true;
    const syncMode = input.syncMode ?? 'full';

    this.db
      .prepare(
        `INSERT INTO projects (id, name, root_path, enabled, auto_sync, sync_mode, created_at, updated_at, last_synced_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(id, name, normalized, enabled ? 1 : 0, autoSync ? 1 : 0, syncMode, now, now);

    if (enabled && input.initializeFiles !== false && existsSync(normalized)) {
      this.ensureProjectSharedFiles(normalized, name);
    }

    this.logActivity(id, 'user', 'project_sync_enabled', `开启项目共享：${name}`);
    return this.getProjectById(id)!;
  }

  removeProjectRegistration(id: string): boolean {
    const existing = this.getProjectById(id);
    if (!existing) return false;
    this.db.prepare('DELETE FROM projects WHERE id = ?').run(id);
    this.db.prepare('DELETE FROM sync_cursors WHERE project_id = ?').run(id);
    this.db.prepare('DELETE FROM session_cursors WHERE project_id = ?').run(id);
    this.db.prepare('DELETE FROM synced_conversations WHERE project_id = ?').run(id);
    this.db.prepare('DELETE FROM pending_antigravity_syncs WHERE project_id = ?').run(id);
    this.db.prepare('DELETE FROM handoff_messages WHERE project_id = ?').run(id);
    this.db.prepare('DELETE FROM activity_logs WHERE project_id = ?').run(id);
    return true;
  }

  touchLastSynced(projectId: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE projects SET last_synced_at = ?, updated_at = ? WHERE id = ?')
      .run(now, now, projectId);
  }

  // --- Shared Memory Files inside <project>/.shared-agent/ ---

  getSharedDir(rootPath: string): string {
    return join(resolve(rootPath), '.shared-agent');
  }

  ensureProjectSharedFiles(rootPath: string, projectName: string): void {
    if (!existsSync(rootPath)) return;
    const sharedDir = this.getSharedDir(rootPath);
    mkdirSync(sharedDir, { recursive: true });

    const defaults: Record<string, string> = {
      '.gitignore': 'HANDOFF.md\n',
      'project.md': `# ${projectName} — 项目背景与约束\n\n- **项目路径**：\`${resolve(rootPath)}\`\n- **核心目标**：（待补充）\n- **架构与技术栈**：（待补充）\n`,
      'decisions.md': `# ${projectName} — 关键技术决策\n\n> 记录重要设计取舍与踩坑教训，避免切换 Agent 后重蹈覆辙。\n`,
      'tasks.md': `# ${projectName} — 当前任务与进度\n\n## 进行中\n- [ ] 待补充\n\n## 已完成\n`,
      'HANDOFF.md': `# ${projectName} — 最新交接快照\n\n尚无交接记录。\n`,
    };

    for (const [filename, content] of Object.entries(defaults)) {
      const target = join(sharedDir, filename);
      if (!existsSync(target)) {
        writeFileSync(target, content, 'utf8');
      }
    }

    this.upsertAgentsMdGuide(rootPath);
  }

  upsertAgentsMdGuide(rootPath: string): void {
    if (!existsSync(rootPath)) return;
    const agentsMdPath = join(resolve(rootPath), 'AGENTS.md');
    let existing = '';
    if (existsSync(agentsMdPath)) {
      existing = readFileSync(agentsMdPath, 'utf8');
    }

    const beginIdx = existing.indexOf(AGENTS_MD_BEGIN);
    const endIdx = existing.indexOf(AGENTS_MD_END);

    let next: string;
    if (beginIdx !== -1 && endIdx !== -1 && endIdx > beginIdx) {
      const before = existing.slice(0, beginIdx).trimEnd();
      const after = existing.slice(endIdx + AGENTS_MD_END.length).trimStart();
      next = [before, AGENTS_MD_BLOCK, after].filter(Boolean).join('\n\n') + '\n';
    } else if (existing.trim().length > 0) {
      next = `${existing.trimEnd()}\n\n${AGENTS_MD_BLOCK}\n`;
    } else {
      next = `${AGENTS_MD_BLOCK}\n`;
    }

    writeFileSync(agentsMdPath, next, 'utf8');
  }

  readMemoryFiles(rootPath: string): ProjectMemoryFiles {
    const sharedDir = this.getSharedDir(rootPath);
    const readSafe = (file: string): string => {
      const full = join(sharedDir, file);
      return existsSync(full) ? readFileSync(full, 'utf8') : '';
    };
    return {
      project: readSafe('project.md'),
      decisions: readSafe('decisions.md'),
      tasks: readSafe('tasks.md'),
      handoff: readSafe('HANDOFF.md'),
    };
  }

  updateMemoryFile(
    project: SyncedProjectRecord,
    section: 'project' | 'decisions' | 'tasks',
    content: string,
    mode: 'append' | 'replace',
    agent: AgentKind | 'user',
  ): string {
    this.ensureProjectSharedFiles(project.rootPath, project.name);
    const filePath = join(this.getSharedDir(project.rootPath), `${section}.md`);
    const safeContent = redactSecrets(content.trim());

    let updated: string;
    if (mode === 'replace') {
      updated = `${safeContent}\n`;
    } else {
      const existing = existsSync(filePath) ? readFileSync(filePath, 'utf8').trimEnd() : '';
      const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
      updated = `${existing}\n\n### [${stamp} · ${agent}]\n${safeContent}\n`;
    }

    writeFileSync(filePath, updated, 'utf8');
    this.touchLastSynced(project.id);
    this.logActivity(project.id, agent, 'memory_updated', `更新 ${section}.md (${mode})`);
    return updated;
  }

  // --- Cursors (Incremental Sync) ---

  getCursor(projectId: string, readerAgent: AgentKind, peerAgent: AgentKind): SyncCursor | null {
    const row = this.db
      .prepare(
        `SELECT * FROM sync_cursors
         WHERE project_id = ? AND reader_agent = ? AND peer_agent = ?`,
      )
      .get(projectId, readerAgent, peerAgent) as Record<string, unknown> | undefined;

    if (!row) return null;
    return {
      projectId: String(row.project_id),
      readerAgent: row.reader_agent as AgentKind,
      peerAgent: row.peer_agent as AgentKind,
      lastSessionId: row.last_session_id ? String(row.last_session_id) : null,
      lastTurnIndex: Number(row.last_turn_index),
      updatedAt: String(row.updated_at),
    };
  }

  saveCursor(
    projectId: string,
    readerAgent: AgentKind,
    peerAgent: AgentKind,
    lastSessionId: string | null,
    lastTurnIndex: number,
  ): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO sync_cursors (project_id, reader_agent, peer_agent, last_session_id, last_turn_index, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id, reader_agent, peer_agent)
         DO UPDATE SET last_session_id = excluded.last_session_id,
                       last_turn_index = excluded.last_turn_index,
                       updated_at = excluded.updated_at`,
      )
      .run(projectId, readerAgent, peerAgent, lastSessionId, lastTurnIndex, now);
  }

  getSessionCursor(
    projectId: string,
    readerAgent: AgentKind,
    peerAgent: AgentKind,
    sessionId: string,
  ): number {
    const row = this.db
      .prepare(
        `SELECT last_turn_index FROM session_cursors
         WHERE project_id = ? AND reader_agent = ? AND peer_agent = ? AND session_id = ?`,
      )
      .get(projectId, readerAgent, peerAgent, sessionId) as { last_turn_index?: number } | undefined;
    if (row && typeof row.last_turn_index === 'number') {
      return row.last_turn_index;
    }
    const legacy = this.getCursor(projectId, readerAgent, peerAgent);
    if (legacy && legacy.lastSessionId === sessionId) {
      return legacy.lastTurnIndex;
    }
    return -1;
  }

  saveSessionCursor(
    projectId: string,
    readerAgent: AgentKind,
    peerAgent: AgentKind,
    sessionId: string,
    lastTurnIndex: number,
  ): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO session_cursors (project_id, reader_agent, peer_agent, session_id, last_turn_index, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id, reader_agent, peer_agent, session_id)
         DO UPDATE SET last_turn_index = excluded.last_turn_index,
                       updated_at = excluded.updated_at`,
      )
      .run(projectId, readerAgent, peerAgent, sessionId, lastTurnIndex, now);
    this.saveCursor(projectId, readerAgent, peerAgent, sessionId, lastTurnIndex);
  }

  // --- Handoff Messages ---

  addHandoffMessage(input: {
    projectId: string;
    fromAgent: AgentKind | 'user';
    toAgent: AgentKind | 'all';
    content: string;
    relatedFiles?: string[];
    nextSteps?: string[];
  }): HandoffMessage {
    const id = `msg_${randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const safeContent = redactSecrets(input.content.trim());
    const relatedFiles = input.relatedFiles ?? [];
    const nextSteps = input.nextSteps ?? [];

    this.db
      .prepare(
        `INSERT INTO handoff_messages (id, project_id, from_agent, to_agent, content, related_files, next_steps, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'unread', ?)`,
      )
      .run(
        id,
        input.projectId,
        input.fromAgent,
        input.toAgent,
        safeContent,
        JSON.stringify(relatedFiles),
        JSON.stringify(nextSteps),
        now,
      );

    this.touchLastSynced(input.projectId);
    this.logActivity(
      input.projectId,
      input.fromAgent,
      'handoff_sent',
      `${input.fromAgent} → ${input.toAgent}: ${safeContent.slice(0, 80)}`,
    );

    return {
      id,
      projectId: input.projectId,
      fromAgent: input.fromAgent,
      toAgent: input.toAgent,
      content: safeContent,
      relatedFiles,
      nextSteps,
      status: 'unread',
      createdAt: now,
    };
  }

  listHandoffMessages(
    projectId: string,
    options?: { toAgent?: AgentKind; unreadOnly?: boolean; limit?: number },
  ): HandoffMessage[] {
    const limit = options?.limit ?? 30;
    const clauses = ['project_id = ?'];
    const params: Array<string | number> = [projectId];

    if (options?.unreadOnly) {
      clauses.push("status = 'unread'");
    }
    if (options?.toAgent) {
      clauses.push("(to_agent = ? OR to_agent = 'all')");
      params.push(options.toAgent);
    }

    params.push(limit);
    const rows = this.db
      .prepare(
        `SELECT * FROM handoff_messages
         WHERE ${clauses.join(' AND ')}
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(...params) as Array<Record<string, unknown>>;

    return rows.map((row) => ({
      id: String(row.id),
      projectId: String(row.project_id),
      fromAgent: row.from_agent as AgentKind | 'user',
      toAgent: row.to_agent as AgentKind | 'all',
      content: String(row.content),
      relatedFiles: safeJsonArray(row.related_files),
      nextSteps: safeJsonArray(row.next_steps),
      status: row.status === 'read' ? 'read' : 'unread',
      createdAt: String(row.created_at),
    }));
  }

  markMessagesRead(messageIds: string[]): void {
    if (messageIds.length === 0) return;
    const stmt = this.db.prepare("UPDATE handoff_messages SET status = 'read' WHERE id = ?");
    for (const id of messageIds) {
      stmt.run(id);
    }
  }

  // --- Activity Logs ---

  logActivity(
    projectId: string,
    agent: AgentKind | 'user' | 'system',
    action: string,
    summary: string,
  ): void {
    const id = `act_${randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO activity_logs (id, project_id, agent, action, summary, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, projectId, agent, action, redactSecrets(summary), now);
  }

  listActivities(projectId?: string, limit = 50): ActivityLog[] {
    const rows = projectId
      ? (this.db
          .prepare(
            'SELECT * FROM activity_logs WHERE project_id = ? ORDER BY created_at DESC LIMIT ?',
          )
          .all(projectId, limit) as Array<Record<string, unknown>>)
      : (this.db
          .prepare('SELECT * FROM activity_logs ORDER BY created_at DESC LIMIT ?')
          .all(limit) as Array<Record<string, unknown>>);

    return rows.map((row) => ({
      id: String(row.id),
      projectId: String(row.project_id),
      agent: row.agent as AgentKind | 'user' | 'system',
      action: String(row.action),
      summary: String(row.summary),
      createdAt: String(row.created_at),
    }));
  }

  // --- Synced Conversations Map (for multi-thread deduplication) ---

  listSyncedConversations(projectId: string): Array<{
    projectId: string;
    sourceAgent: AgentKind;
    sourceSessionId: string;
    targetAgent: AgentKind;
    targetConversationId: string;
    title: string;
    syncedAt: string;
  }> {
    const rows = this.db
      .prepare('SELECT * FROM synced_conversations WHERE project_id = ? ORDER BY synced_at DESC')
      .all(projectId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      projectId: String(r.project_id),
      sourceAgent: r.source_agent as AgentKind,
      sourceSessionId: String(r.source_session_id),
      targetAgent: r.target_agent as AgentKind,
      targetConversationId: String(r.target_conversation_id),
      title: String(r.title),
      syncedAt: String(r.synced_at),
    }));
  }

  findOriginCodexSessionForAgy(
    projectId: string,
    antigravityConversationId: string,
  ): string | null {
    const row = this.db
      .prepare(
        `SELECT source_session_id FROM synced_conversations
         WHERE project_id = ? AND source_agent = 'codex' AND target_agent = 'antigravity' AND target_conversation_id = ?
         LIMIT 1`,
      )
      .get(projectId, antigravityConversationId) as { source_session_id?: string } | undefined;
    if (row?.source_session_id) return row.source_session_id;

    // Also check if this Antigravity session was previously pushed to Codex
    const rev = this.db
      .prepare(
        `SELECT target_conversation_id FROM synced_conversations
         WHERE project_id = ? AND source_agent = 'antigravity' AND target_agent = 'codex' AND source_session_id = ?
         LIMIT 1`,
      )
      .get(projectId, antigravityConversationId) as { target_conversation_id?: string } | undefined;
    return rev?.target_conversation_id || null;
  }

  /**
   * Resolves the 1-to-1 paired peer session ID for a given reader session ID
   * from `synced_conversations`, regardless of which side initiated the sync.
   */
  findPairedPeerSession(
    projectId: string,
    readerAgent: AgentKind,
    readerSessionId: string,
  ): string | null {
    const asSource = this.db
      .prepare(
        `SELECT target_conversation_id FROM synced_conversations
         WHERE project_id = ? AND source_agent = ? AND source_session_id = ?
         LIMIT 1`,
      )
      .get(projectId, readerAgent, readerSessionId) as { target_conversation_id?: string } | undefined;
    if (asSource?.target_conversation_id) return asSource.target_conversation_id;

    const asTarget = this.db
      .prepare(
        `SELECT source_session_id FROM synced_conversations
         WHERE project_id = ? AND target_agent = ? AND target_conversation_id = ?
         LIMIT 1`,
      )
      .get(projectId, readerAgent, readerSessionId) as { source_session_id?: string } | undefined;
    return asTarget?.source_session_id || null;
  }

  /**
   * Returns true if this session has already been synced (either as the source
   * or as a mirror target created by Agent Bridge). Used to prevent echo loops
   * and avoid recreating windows the user intentionally deleted.
   */
  isConversationKnownSynced(
    projectId: string,
    agent: AgentKind,
    sessionId: string,
  ): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM synced_conversations
         WHERE project_id = ?
           AND (
             (source_agent = ? AND source_session_id = ?)
             OR (target_agent = ? AND target_conversation_id = ?)
           )
         LIMIT 1`,
      )
      .get(projectId, agent, sessionId, agent, sessionId);
    return Boolean(row);
  }

  recordSyncedConversation(input: {
    projectId: string;
    sourceAgent: AgentKind;
    sourceSessionId: string;
    targetAgent: AgentKind;
    targetConversationId: string;
    title: string;
  }): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO synced_conversations
         (project_id, source_agent, source_session_id, target_agent, target_conversation_id, title, synced_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id, source_agent, source_session_id, target_agent)
         DO UPDATE SET target_conversation_id = excluded.target_conversation_id,
                       title = excluded.title,
                       synced_at = excluded.synced_at`,
      )
      .run(
        input.projectId,
        input.sourceAgent,
        input.sourceSessionId,
        input.targetAgent,
        input.targetConversationId,
        input.title,
        now,
      );
  }

  // --- Pending Antigravity Sync Queue (for offline / standalone app sync) ---

  enqueuePendingAntigravitySync(input: {
    projectId: string;
    sourceSessionId: string;
    syncMode: SyncMode;
  }): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO pending_antigravity_syncs
         (project_id, source_session_id, sync_mode, status, last_error, created_at, updated_at)
         VALUES (?, ?, ?, 'pending', NULL, ?, ?)
         ON CONFLICT(project_id, source_session_id)
         DO UPDATE SET sync_mode = excluded.sync_mode,
                       status = 'pending',
                       last_error = NULL,
                       updated_at = excluded.updated_at`,
      )
      .run(input.projectId, input.sourceSessionId, input.syncMode, now, now);
  }

  listPendingAntigravitySyncs(projectId?: string): PendingAntigravitySyncItem[] {
    const rows = projectId
      ? (this.db
          .prepare(
            'SELECT * FROM pending_antigravity_syncs WHERE project_id = ? ORDER BY created_at ASC',
          )
          .all(projectId) as Array<Record<string, unknown>>)
      : (this.db
          .prepare('SELECT * FROM pending_antigravity_syncs ORDER BY created_at ASC')
          .all() as Array<Record<string, unknown>>);

    return rows.map((r) => ({
      projectId: String(r.project_id),
      sourceSessionId: String(r.source_session_id),
      syncMode: r.sync_mode === 'summary' ? 'summary' : 'full',
      status: r.status === 'failed' ? 'failed' : 'pending',
      lastError: r.last_error ? String(r.last_error) : null,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  markPendingAntigravitySyncError(
    projectId: string,
    sourceSessionId: string,
    error: string,
  ): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE pending_antigravity_syncs
         SET status = 'failed', last_error = ?, updated_at = ?
         WHERE project_id = ? AND source_session_id = ?`,
      )
      .run(redactSecrets(error).slice(0, 500), now, projectId, sourceSessionId);
  }

  removePendingAntigravitySync(projectId: string, sourceSessionId: string): void {
    this.db
      .prepare(
        'DELETE FROM pending_antigravity_syncs WHERE project_id = ? AND source_session_id = ?',
      )
      .run(projectId, sourceSessionId);
  }
}

function safeJsonArray(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}
