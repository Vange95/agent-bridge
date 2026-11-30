import { execFile, execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BRIDGE_MCP_NAME,
  buildBridgeServerDef,
  buildSyncContextPacket,
  ensureAntigravityProjectRegistered,
  formatConversationDigest,
  getConversationsForProject,
  getFullDiscoveryView,
  getGitStatus,
  getMcpIntegrationStatus,
  parseConversationFile,
  removeAntigravityMcpServer,
  removeCodexMcpServer,
  syncBusinessMcpServer,
  upsertAntigravityMcpServer,
  upsertCodexMcpServer,
  WorkspaceStore,
  writeHandoffSnapshot,
  type AgentKind,
  type SyncMode,
} from '@shared-agent/core';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PUBLIC_DIR = resolve(__dirname, '..', 'public');
const MCP_SERVER_ENTRY = resolve(__dirname, '..', '..', 'mcp-server', 'dist', 'index.js');

const PORT = Number(process.env.PORT || 3847);
const HOST = process.env.HOST || '127.0.0.1';

const store = new WorkspaceStore();

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

function serveStatic(res: ServerResponse, pathname: string): void {
  const targetRel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const fullPath = resolve(PUBLIC_DIR, targetRel);
  if (!fullPath.startsWith(PUBLIC_DIR) || !existsSync(fullPath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }
  const ext = extname(fullPath);
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': 'no-store',
  });
  res.end(readFileSync(fullPath));
}

async function handleApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<void> {
  const method = req.method || 'GET';
  const pathname = url.pathname;

  try {
    // 1. Discover all projects across Antigravity + Codex + registered DB
    if (method === 'GET' && pathname === '/api/projects') {
      const projects = getFullDiscoveryView(store).map((p) => {
        const syncedCodexIds = p.syncConfig
          ? store
              .listSyncedConversations(p.syncConfig.id)
              .filter((s) => s.sourceAgent === 'codex' && s.targetAgent === 'antigravity')
              .map((s) => s.sourceSessionId)
          : [];
        return { ...p, syncedCodexIds };
      });
      return sendJson(res, 200, { projects });
    }

    // 2. Enable / update project sync settings
    if (method === 'POST' && pathname === '/api/projects/sync') {
      const body = await readJsonBody(req);
      const rootPath = String(body.rootPath || '').trim();
      if (!rootPath) {
        return sendJson(res, 400, { error: '缺少项目路径 rootPath' });
      }
      const record = store.upsertProject({
        rootPath,
        name: typeof body.name === 'string' ? body.name : undefined,
        enabled: typeof body.enabled === 'boolean' ? body.enabled : true,
        autoSync: typeof body.autoSync === 'boolean' ? body.autoSync : undefined,
        syncMode: body.syncMode === 'full' ? 'full' : body.syncMode === 'summary' ? 'summary' : undefined,
      });
      let antigravityRegistered = false;
      if (record.enabled && existsSync(record.rootPath)) {
        writeHandoffSnapshot(store, record);
        const reg = ensureAntigravityProjectRegistered(record.rootPath, record.name);
        antigravityRegistered = true;
        if (reg.created) {
          store.logActivity(
            record.id,
            'system',
            'antigravity_project_registered',
            `已自动注册到 Antigravity 项目列表 (${reg.id})`,
          );
        }
      }
      return sendJson(res, 200, { project: record, antigravityRegistered });
    }

    // 2b. Open project folder in Antigravity app
    if (method === 'POST' && pathname === '/api/open-in-agent') {
      const body = await readJsonBody(req);
      const rootPath = resolve(String(body.rootPath || ''));
      const name = String(body.name || '').trim() || rootPath.split('/').pop() || 'Project';
      if (!existsSync(rootPath)) {
        return sendJson(res, 404, { error: '项目目录不存在' });
      }
      ensureAntigravityProjectRegistered(rootPath, name);
      execFile('open', ['-a', 'Antigravity', rootPath], () => {});
      return sendJson(res, 200, { opened: true, rootPath });
    }

    // 2c. Push Codex conversation(s) into Antigravity as lightweight lazy-sync handoff threads
    if (method === 'POST' && pathname === '/api/sync-to-antigravity') {
      const body = await readJsonBody(req);
      const rootPath = resolve(String(body.rootPath || ''));
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId : undefined;
      const sessionIds = Array.isArray(body.sessionIds)
        ? body.sessionIds.map(String).filter(Boolean)
        : undefined;
      const syncAll = body.syncAll === true;
      const mode = body.mode === 'full' ? 'full' : body.mode === 'summary' ? 'summary' : undefined;

      const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
      const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
      if (!lsAddr || !csrf) {
        return sendJson(res, 503, {
          error: '未检测到运行中的 Antigravity Conversations API 环境变量，请从 Antigravity 内启动 Agent Bridge 服务或手动在 Antigravity 内调用 sync_context。',
        });
      }

      const project = store.upsertProject({
        rootPath,
        enabled: true,
        autoSync: true,
        syncMode: mode,
      });
      const reg = ensureAntigravityProjectRegistered(project.rootPath, project.name);
      const codexSessions = getConversationsForProject(project.rootPath, 'codex');
      const alreadySyncedIds = new Set(
        store
          .listSyncedConversations(project.id)
          .filter((s) => s.sourceAgent === 'codex' && s.targetAgent === 'antigravity')
          .map((s) => s.sourceSessionId),
      );

      let targets = codexSessions;
      if (sessionIds && sessionIds.length > 0) {
        const wanted = new Set(sessionIds);
        targets = codexSessions.filter((s) => wanted.has(s.id)).reverse();
      } else if (syncAll) {
        targets = codexSessions.filter((s) => !alreadySyncedIds.has(s.id)).reverse();
      } else if (sessionId) {
        targets = codexSessions.filter((s) => s.id === sessionId);
      } else {
        targets = codexSessions.slice(0, 1);
      }

      if (targets.length === 0) {
        return sendJson(res, 200, {
          ok: true,
          projectId: reg.id,
          createdCount: 0,
          skippedCount: codexSessions.length,
          created: [],
          message: '没有需要同步的 Codex 对话（可能均已同步过）。',
        });
      }

      const created: Array<{ sourceSessionId: string; conversationId: string; title: string }> = [];
      const effectiveMode = mode ?? project.syncMode;

      for (const sess of targets) {
        const title = `[Codex] ${sess.title.slice(0, 52)}`;
        // Ultra-lightweight lazy handshake prompt (~80 chars, avoids dumping history until user confirms)
        const promptText =
          `[Agent Bridge 绑定] 项目「${project.name}」(${project.rootPath}) | Codex 会话：${sess.title} (session_id: ${sess.id}，默认粒度: ${effectiveMode})。\n` +
          `请先不要调用任何工具，也不要读取任何文件，只用一句话礼貌询问我：“已关联 Codex 对话「${sess.title.slice(0, 36)}」，是否开始同步信息？回复「开始同步」后我将拉取上下文并继续工作。”\n` +
          `等我后续回复“开始同步”或类似确认时，你再调用 MCP 工具 read_peer_conversations(project="${project.rootPath}", session_id="${sess.id}", mode="${effectiveMode}") 和 sync_context(project="${project.rootPath}") 正式拉取记录并继续。`;

        const apiRes = await fetch(
          `http://${lsAddr}/product.v1.ConversationService/CreateConversation`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Connect-Protocol-Version': '1',
              'x-antigravity-csrf-token': csrf,
            },
            body: JSON.stringify({
              projectId: reg.id,
              title,
              model: 'flash_lite',
              tags: ['agent-bridge'],
              prompt: [{ text: promptText }],
            }),
          },
        );

        if (!apiRes.ok) {
          const errText = await apiRes.text();
          return sendJson(res, 502, {
            error: `Antigravity 创建对话失败 (${apiRes.status}): ${errText.slice(0, 200)}`,
            created,
          });
        }

        const data = (await apiRes.json()) as { conversation?: { id?: string } };
        const conversationId = data.conversation?.id || '';
        if (conversationId) {
          store.recordSyncedConversation({
            projectId: project.id,
            sourceAgent: 'codex',
            sourceSessionId: sess.id,
            targetAgent: 'antigravity',
            targetConversationId: conversationId,
            title,
          });
          created.push({ sourceSessionId: sess.id, conversationId, title });
        }
      }

      store.logActivity(
        project.id,
        'system',
        'pushed_to_antigravity',
        `已在 Antigravity 创建 ${created.length} 个待同步接力对话（懒加载模式）`,
      );
      return sendJson(res, 200, {
        ok: true,
        projectId: reg.id,
        createdCount: created.length,
        created,
        title: created[created.length - 1]?.title || project.name,
      });
    }

    // 2d. Push/Sync an Antigravity conversation back to Codex (queue into original thread or create new lightweight thread)
    if (method === 'POST' && pathname === '/api/sync-to-codex') {
      const body = await readJsonBody(req);
      const rootPath = resolve(String(body.rootPath || ''));
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId : undefined;
      const targetCodexThreadId =
        typeof body.targetCodexThreadId === 'string' ? body.targetCodexThreadId : undefined;
      const mode = body.mode === 'full' ? 'full' : body.mode === 'summary' ? 'summary' : undefined;

      const project = store.upsertProject({ rootPath, enabled: true });
      const agySessions = getConversationsForProject(project.rootPath, 'antigravity');
      const targetAgy = sessionId
        ? agySessions.find((s) => s.id === sessionId)
        : agySessions[0];

      if (!targetAgy) {
        return sendJson(res, 404, { error: '该项目下暂无 Antigravity 对话可回流到 Codex' });
      }

      const effectiveMode = mode ?? project.syncMode;
      const originCodexId =
        targetCodexThreadId || store.findOriginCodexSessionForAgy(project.id, targetAgy.id);

      const handshakeMsg =
        `[Agent Bridge 回流] Antigravity 对话「${targetAgy.title}」(session_id: ${targetAgy.id}，项目: ${project.rootPath}) 已有最新进展。\n` +
        `请先不要调用工具，只用一句话问我：“检测到 Antigravity 有新进展，是否开始同步？” 等我回复“开始同步”后，再调用 MCP 工具 read_peer_conversations(project="${project.rootPath}", session_id="${targetAgy.id}", mode="${effectiveMode}") 和 sync_context(project="${project.rootPath}") 拉取最新记录继续工作。`;

      if (originCodexId) {
        // Queue lightweight handshake message directly into the original Codex thread
        execFileSync(
          'codex',
          ['queue', '--thread', originCodexId, '-C', project.rootPath, '--message', handshakeMsg],
          { encoding: 'utf8', timeout: 15000 },
        );
        store.logActivity(
          project.id,
          'system',
          'queued_to_codex',
          `已将 Antigravity 对话「${targetAgy.title.slice(0, 30)}」回流排队到原 Codex 聊天框 (${originCodexId.slice(0, 8)})`,
        );
        return sendJson(res, 200, {
          ok: true,
          method: 'queue',
          codexThreadId: originCodexId,
          message: `已将同步提示排队放回原 Codex 聊天框（零额外 Token 消耗），切回 Codex 即可看到并继续！`,
        });
      }

      // Otherwise create a new lightweight Codex thread in this project folder
      const out = execFileSync(
        'codex',
        ['exec', '-C', project.rootPath, '--skip-git-repo-check', handshakeMsg],
        { encoding: 'utf8', timeout: 45000 },
      );
      store.logActivity(
        project.id,
        'system',
        'pushed_to_codex',
        `已在 Codex 项目目录下创建接力对话（来源 Antigravity: ${targetAgy.title.slice(0, 30)}）`,
      );
      return sendJson(res, 200, {
        ok: true,
        method: 'exec',
        preview: out.slice(0, 200),
        message: '已在 Codex 对应项目下创建待同步接力聊天框！',
      });
    }

    // 3. Remove project registration (never touches original project files)
    if (method === 'DELETE' && pathname.startsWith('/api/projects/')) {
      const id = decodeURIComponent(pathname.slice('/api/projects/'.length));
      const ok = store.removeProjectRegistration(id);
      return sendJson(res, ok ? 200 : 404, { removed: ok });
    }

    // 4. Project detail (memory, git, conversations, handoff messages, activities)
    if (method === 'GET' && pathname === '/api/project-detail') {
      const rootPath = url.searchParams.get('path') || '';
      if (!rootPath) return sendJson(res, 400, { error: '缺少 path 参数' });
      const normalized = resolve(rootPath);
      const syncConfig = store.getProjectByPath(normalized);
      const conversations = getConversationsForProject(normalized);
      const gitStatus = getGitStatus(normalized);
      const memory = existsSync(normalized)
        ? store.readMemoryFiles(normalized)
        : { project: '', decisions: '', tasks: '', handoff: '' };
      const messages = syncConfig ? store.listHandoffMessages(syncConfig.id, { limit: 30 }) : [];
      const activities = syncConfig ? store.listActivities(syncConfig.id, 30) : [];
      const syncedConversations = syncConfig ? store.listSyncedConversations(syncConfig.id) : [];

      return sendJson(res, 200, {
        rootPath: normalized,
        existsOnDisk: existsSync(normalized),
        syncConfig,
        gitStatus,
        memory,
        conversations,
        messages,
        activities,
        syncedConversations,
      });
    }

    // 5. Decode a specific conversation transcript (summary or full)
    if (method === 'GET' && pathname === '/api/conversation') {
      const agent = url.searchParams.get('agent') as AgentKind | null;
      const projectPath = url.searchParams.get('path') || '';
      const sessionId = url.searchParams.get('sessionId') || '';
      const mode = (url.searchParams.get('mode') === 'summary' ? 'summary' : 'full') as SyncMode;

      if (!agent || !projectPath || !sessionId) {
        return sendJson(res, 400, { error: '缺少 agent / path / sessionId 参数' });
      }
      const sessions = getConversationsForProject(resolve(projectPath), agent);
      const target = sessions.find((s) => s.id === sessionId);
      if (!target) {
        return sendJson(res, 404, { error: '未找到指定会话' });
      }
      const turns = parseConversationFile(agent, target.sourcePath);
      const digest = formatConversationDigest(turns, mode, { afterIndex: -1, maxTurns: 60 });
      return sendJson(res, 200, {
        session: target,
        mode,
        totalTurns: digest.totalTurns,
        turns: digest.returnedTurns,
        formatted: digest.formatted,
      });
    }

    // 6. Update project memory file directly from Web UI
    if (method === 'POST' && pathname === '/api/project-memory') {
      const body = await readJsonBody(req);
      const projectId = String(body.projectId || '');
      const section = body.section as 'project' | 'decisions' | 'tasks';
      const content = String(body.content || '');
      const project = store.getProjectById(projectId);
      if (!project) return sendJson(res, 404, { error: '项目未开启同步' });
      if (!['project', 'decisions', 'tasks'].includes(section)) {
        return sendJson(res, 400, { error: '无效的记忆分区' });
      }
      const updated = store.updateMemoryFile(project, section, content, 'replace', 'user');
      return sendJson(res, 200, { content: updated });
    }

    // 7. Send handoff message from Web UI
    if (method === 'POST' && pathname === '/api/handoff') {
      const body = await readJsonBody(req);
      const projectId = String(body.projectId || '');
      const content = String(body.content || '').trim();
      const toAgent = (body.toAgent || 'all') as AgentKind | 'all';
      const project = store.getProjectById(projectId);
      if (!project) return sendJson(res, 404, { error: '项目未开启同步' });
      if (!content) return sendJson(res, 400, { error: '消息内容不能为空' });

      const message = store.addHandoffMessage({
        projectId: project.id,
        fromAgent: 'user',
        toAgent,
        content,
      });
      writeHandoffSnapshot(store, project);
      return sendJson(res, 200, { message });
    }

    // 8. Refresh HANDOFF.md snapshot manually
    if (method === 'POST' && pathname === '/api/project-snapshot') {
      const body = await readJsonBody(req);
      const project = store.getProjectById(String(body.projectId || ''));
      if (!project) return sendJson(res, 404, { error: '项目未开启同步' });
      const result = writeHandoffSnapshot(store, project);
      return sendJson(res, 200, result);
    }

    // 9. MCP integration status & business MCP diffs
    if (method === 'GET' && pathname === '/api/mcp/status') {
      return sendJson(res, 200, {
        ...getMcpIntegrationStatus(),
        bridgeEntry: MCP_SERVER_ENTRY,
        bridgeEntryExists: existsSync(MCP_SERVER_ENTRY),
      });
    }

    // 10. Install / remove bridge MCP for Antigravity or Codex (with auto backup)
    if (method === 'POST' && pathname === '/api/mcp/bridge') {
      const body = await readJsonBody(req);
      const agent = body.agent as AgentKind;
      const action = body.action === 'remove' ? 'remove' : 'install';
      if (agent !== 'antigravity' && agent !== 'codex') {
        return sendJson(res, 400, { error: 'agent 必须为 antigravity 或 codex' });
      }
      if (action === 'install') {
        const def = buildBridgeServerDef(MCP_SERVER_ENTRY, agent);
        const result =
          agent === 'antigravity'
            ? upsertAntigravityMcpServer(def)
            : upsertCodexMcpServer(def);
        return sendJson(res, 200, { action, agent, ...result });
      } else {
        const result =
          agent === 'antigravity'
            ? removeAntigravityMcpServer(BRIDGE_MCP_NAME)
            : removeCodexMcpServer(BRIDGE_MCP_NAME);
        return sendJson(res, 200, { action, agent, ...result });
      }
    }

    // 11. Sync a business MCP from one agent to the other
    if (method === 'POST' && pathname === '/api/mcp/sync-business') {
      const body = await readJsonBody(req);
      const name = String(body.name || '');
      const from = body.from as AgentKind;
      const to = body.to as AgentKind;
      if (!name || (from !== 'antigravity' && from !== 'codex') || (to !== 'antigravity' && to !== 'codex')) {
        return sendJson(res, 400, { error: '参数不完整' });
      }
      const result = syncBusinessMcpServer(name, from, to);
      return sendJson(res, 200, { synced: true, name, from, to, ...result });
    }

    return sendJson(res, 404, { error: 'API 路由不存在' });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return sendJson(res, 500, { error: message });
  }
}

const server = createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
  if (url.pathname.startsWith('/api/')) {
    void handleApi(req, res, url);
  } else {
    serveStatic(res, url.pathname);
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Agent Bridge Web UI running at http://${HOST}:${PORT}`);
});
