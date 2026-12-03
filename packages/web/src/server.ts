import { execFile } from 'node:child_process';
import { existsSync, readFileSync, watch } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BRIDGE_MCP_NAME,
  buildBridgeServerDef,
  buildSyncContextPacket,
  checkAntigravityRuntimeHealth,
  cleanupBrokenGlobalSkill,
  createCodexStandbyThread,
  discoverCodexProjectNames,
  drainPendingAntigravitySyncs,
  ensureAntigravityProjectRegistered,
  formatConversationDigest,
  getAntigravityHome,
  getCodexHome,
  getConversationsForProject,
  getEnvAntigravityRuntime,
  getFullDiscoveryView,
  getGitStatus,
  getGlobalSkillsStatus,
  getMcpIntegrationStatus,
  isAntigravityRuntimeHookConfigured,
  isAntigravitySidecarConfigured,
  linkProjectSkillToShared,
  parseConversationFile,
  pushCodexSessionToAntigravity,
  queueMessageToCodexThread,
  removeAntigravityMcpServer,
  removeAntigravityRuntimeHook,
  removeCodexMcpServer,
  renameCodexThread,
  scanProjectSkills,
  syncBusinessMcpServer,
  syncGlobalSkill,
  unlinkGlobalSkill,
  updateAntigravityConversationTitle,
  upsertAntigravityMcpServer,
  upsertAntigravityRuntimeHook,
  upsertAntigravitySidecar,
  upsertCodexMcpServer,
  WorkspaceStore,
  writeHandoffSnapshot,
  type AgentKind,
  type AntigravityRuntimeCredentials,
  type ConversationInfo,
  type SkillSyncMode,
  type SyncedProjectRecord,
  type SyncMode,
} from '@shared-agent/core';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PUBLIC_DIR = resolve(__dirname, '..', 'public');
const MCP_SERVER_ENTRY = resolve(__dirname, '..', '..', 'mcp-server', 'dist', 'index.js');
const AGY_HOOK_ENTRY = resolve(__dirname, '..', '..', 'mcp-server', 'dist', 'agy-hook.js');
const AGY_SIDECAR_ENTRY = resolve(__dirname, '..', '..', 'mcp-server', 'dist', 'agy-sidecar.js');

const PORT = Number(process.env.PORT || 3847);
const HOST = process.env.HOST || '127.0.0.1';

const store = new WorkspaceStore();

const POLL_INTERVAL_MS = 8_000;
const NEW_WINDOW_DEBOUNCE_MS = 3_000;

interface ProjectPollerBaseline {
  initialCodexIds: Set<string>;
  initialAgyIds: Set<string>;
}

const pollerBaselines = new Map<string, ProjectPollerBaseline>();
let pollerRunning = false;

// In-memory Antigravity Conversations API runtime registered by Antigravity hook / MCP server
let dynamicAgyRuntime: (AntigravityRuntimeCredentials & { connectedAt: string }) | null = null;

function getActiveAntigravityRuntime(): {
  creds: AntigravityRuntimeCredentials;
  source: 'env' | 'hook';
} | null {
  const envCreds = getEnvAntigravityRuntime();
  if (envCreds) return { creds: envCreds, source: 'env' };
  if (dynamicAgyRuntime) {
    return {
      creds: {
        lsAddress: dynamicAgyRuntime.lsAddress,
        csrfToken: dynamicAgyRuntime.csrfToken,
      },
      source: 'hook',
    };
  }
  return null;
}

function clearDynamicAntigravityRuntime(): void {
  dynamicAgyRuntime = null;
}

function isLikelyRuntimeDisconnectError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.includes('fetch failed') ||
    msg.includes('ECONNREFUSED') ||
    msg.includes('ECONNRESET') ||
    msg.includes('401') ||
    msg.includes('403') ||
    msg.includes('timeout') ||
    msg.includes('aborted')
  );
}

async function pushAgySessionToCodex(
  project: SyncedProjectRecord,
  sess: ConversationInfo,
  effectiveMode: SyncMode,
  targetCodexThreadId?: string,
): Promise<{ method: 'queue' | 'app-server'; codexThreadId: string; title: string }> {
  const originCodexId =
    targetCodexThreadId || store.findOriginCodexSessionForAgy(project.id, sess.id);
  const title = `[Antigravity] ${sess.title.slice(0, 52)}`;

  if (originCodexId) {
    const handshakeMsg =
      `[Agent Bridge 回流] Antigravity 对话「${sess.title}」(session_id: ${sess.id}，项目: ${project.rootPath}) 已有最新进展。\n` +
      `请先不要调用工具，只用一句话问我：“检测到 Antigravity 有新进展，是否开始同步？” 等我回复“开始同步”后，再调用 MCP 工具 read_peer_conversations(project="${project.rootPath}", session_id="${sess.id}", mode="${effectiveMode}") 和 sync_context(project="${project.rootPath}", session_id="${sess.id}") 拉取最新记录继续工作。`;

    queueMessageToCodexThread({
      threadId: originCodexId,
      cwd: project.rootPath,
      message: handshakeMsg,
    });
    store.logActivity(
      project.id,
      'system',
      'queued_to_codex',
      `已将 Antigravity 对话「${sess.title.slice(0, 30)}」回流排队到原 Codex 聊天框 (${originCodexId.slice(0, 8)})`,
    );
    return { method: 'queue', codexThreadId: originCodexId, title };
  }

  const standbyPrompt =
    `[Agent Bridge 绑定] 项目「${project.name}」(${project.rootPath}) | Antigravity 会话：${sess.title} (session_id: ${sess.id}，默认粒度: ${effectiveMode})。\n` +
    `不要调用任何工具，也不要读取任何文件。只回复这一句话：“当前窗口已关联 Antigravity 对话「${sess.title.slice(0, 36)}」，是否开始同步信息？回复「开始同步」后我将拉取上下文并继续工作。”\n` +
    `等我后续回复“开始同步”或类似确认时，你再调用 MCP 工具 read_peer_conversations(project="${project.rootPath}", session_id="${sess.id}", mode="${effectiveMode}") 和 sync_context(project="${project.rootPath}", session_id="${sess.id}") 正式拉取记录并继续。`;

  const created = await createCodexStandbyThread({
    cwd: project.rootPath,
    title,
    prompt: standbyPrompt,
  });

  store.recordSyncedConversation({
    projectId: project.id,
    sourceAgent: 'antigravity',
    sourceSessionId: sess.id,
    targetAgent: 'codex',
    targetConversationId: created.threadId,
    title,
  });
  store.logActivity(
    project.id,
    'system',
    'pushed_to_codex',
    `已在 Codex 左侧创建待同步接力窗口「${title.slice(0, 36)}」(${created.threadId.slice(0, 8)})`,
  );
  return { method: 'app-server', codexThreadId: created.threadId, title };
}

function snapshotPollerBaseline(project: SyncedProjectRecord): ProjectPollerBaseline {
  const codexIds = new Set(getConversationsForProject(project.rootPath, 'codex').map((c) => c.id));
  const agyIds = new Set(
    getConversationsForProject(project.rootPath, 'antigravity').map((c) => c.id),
  );
  const baseline = { initialCodexIds: codexIds, initialAgyIds: agyIds };
  pollerBaselines.set(project.id, baseline);
  return baseline;
}

async function runNewWindowPollerTick(): Promise<void> {
  if (pollerRunning) return;
  pollerRunning = true;
  try {
    const enabledProjects = store.listProjects(true).filter((p) => p.autoSync && existsSync(p.rootPath));
    const activeIds = new Set(enabledProjects.map((p) => p.id));

    // Drop baselines for disabled / autoSync-off projects
    for (const id of pollerBaselines.keys()) {
      if (!activeIds.has(id)) {
        pollerBaselines.delete(id);
      }
    }

    const nowMs = Date.now();
    let activeRuntime = getActiveAntigravityRuntime();

    // Drain any queued Codex -> Antigravity syncs whenever the runtime channel is live
    if (activeRuntime && store.listPendingAntigravitySyncs().length > 0) {
      const healthy = await checkAntigravityRuntimeHealth(activeRuntime.creds);
      if (healthy) {
        await drainPendingAntigravitySyncs(store, activeRuntime.creds);
      } else if (activeRuntime.source === 'hook') {
        clearDynamicAntigravityRuntime();
        activeRuntime = null;
      }
    }

    for (const project of enabledProjects) {
      let baseline = pollerBaselines.get(project.id);
      if (!baseline) {
        // First time observing this auto-sync project: snapshot existing windows so old history is NEVER bulk-pushed
        snapshotPollerBaseline(project);
        continue;
      }

      // 1. Codex new windows -> Antigravity standby windows (or queue if offline)
      const codexSessions = getConversationsForProject(project.rootPath, 'codex');
      for (const sess of codexSessions) {
        if (baseline.initialCodexIds.has(sess.id)) continue;
        if (store.isConversationKnownSynced(project.id, 'codex', sess.id)) continue;
        if (sess.title.trim().startsWith('[Antigravity]')) continue;
        const updatedMs = Date.parse(sess.updatedAt);
        if (Number.isFinite(updatedMs) && nowMs - updatedMs < NEW_WINDOW_DEBOUNCE_MS) continue;

        if (!activeRuntime) {
          store.enqueuePendingAntigravitySync({
            projectId: project.id,
            sourceSessionId: sess.id,
            syncMode: project.syncMode,
          });
          continue;
        }

        try {
          const reg = ensureAntigravityProjectRegistered(project.rootPath, project.name);
          const pushed = await pushCodexSessionToAntigravity(
            store,
            project,
            reg.id,
            sess,
            project.syncMode,
            activeRuntime.creds,
          );
          if (pushed.conversationId) {
            store.logActivity(
              project.id,
              'system',
              'auto_synced_to_antigravity',
              `后台轮询检测到 Codex 新窗口，已在 Antigravity 创建待机窗口「${pushed.title.slice(0, 36)}」`,
            );
          }
        } catch (err) {
          console.error('[poller] Codex -> Antigravity failed:', err instanceof Error ? err.message : err);
          if (isLikelyRuntimeDisconnectError(err)) {
            if (activeRuntime.source === 'hook') {
              clearDynamicAntigravityRuntime();
              activeRuntime = null;
            }
            store.enqueuePendingAntigravitySync({
              projectId: project.id,
              sourceSessionId: sess.id,
              syncMode: project.syncMode,
            });
          }
        }
      }

      // 2. Antigravity new windows -> Codex standby windows
      const agySessions = getConversationsForProject(project.rootPath, 'antigravity');
      for (const sess of agySessions) {
        if (baseline.initialAgyIds.has(sess.id)) continue;
        if (store.isConversationKnownSynced(project.id, 'antigravity', sess.id)) continue;
        if (sess.title.trim().startsWith('[Codex]')) continue;
        const updatedMs = Date.parse(sess.updatedAt);
        if (Number.isFinite(updatedMs) && nowMs - updatedMs < NEW_WINDOW_DEBOUNCE_MS) continue;

        try {
          const pushed = await pushAgySessionToCodex(project, sess, project.syncMode);
          store.logActivity(
            project.id,
            'system',
            'auto_synced_to_codex',
            `后台轮询检测到 Antigravity 新窗口，已在 Codex 创建待机窗口「${pushed.title.slice(0, 36)}」`,
          );
        } catch (err) {
          console.error('[poller] Antigravity -> Codex failed:', err instanceof Error ? err.message : err);
        }
      }
    }

    await syncRenamedConversations(enabledProjects, activeRuntime);
  } finally {
    pollerRunning = false;
  }
}

let renameSyncRunning = false;
let renameDebounceTimer: NodeJS.Timeout | null = null;

function stripAgentPrefix(title: string): string {
  return title.replace(/^\[(Codex|Antigravity)\]\s*/i, '').trim();
}

async function syncRenamedConversations(
  projects?: SyncedProjectRecord[],
  runtimeOverride?: { creds: AntigravityRuntimeCredentials; source: 'env' | 'hook' } | null,
): Promise<void> {
  if (renameSyncRunning) return;
  renameSyncRunning = true;
  try {
    const enabledProjects =
      projects ?? store.listProjects(true).filter((p) => p.autoSync && existsSync(p.rootPath));
    const activeRuntime =
      runtimeOverride !== undefined ? runtimeOverride : getActiveAntigravityRuntime();

    for (const project of enabledProjects) {
      const synced = store.listSyncedConversations(project.id);
      if (synced.length === 0) continue;

      const codexMap = new Map<string, ConversationInfo>();
      for (const c of getConversationsForProject(project.rootPath, 'codex')) {
        codexMap.set(c.id, c);
      }
      const agyMap = new Map<string, ConversationInfo>();
      for (const c of getConversationsForProject(project.rootPath, 'antigravity')) {
        agyMap.set(c.id, c);
      }

      for (const rec of synced) {
        let codexId = '';
        let agyId = '';
        if (rec.sourceAgent === 'codex' && rec.targetAgent === 'antigravity') {
          codexId = rec.sourceSessionId;
          agyId = rec.targetConversationId;
        } else if (rec.sourceAgent === 'antigravity' && rec.targetAgent === 'codex') {
          agyId = rec.sourceSessionId;
          codexId = rec.targetConversationId;
        } else {
          continue;
        }

        const codexConv = codexMap.get(codexId);
        const agyConv = agyMap.get(agyId);
        if (!codexConv || !agyConv) continue;

        const lastBase = stripAgentPrefix(rec.title).slice(0, 60);
        const codexBase = stripAgentPrefix(codexConv.title).slice(0, 60);
        const agyBase = stripAgentPrefix(agyConv.title).slice(0, 60);
        if (!codexBase || !agyBase) continue;
        if (codexBase === lastBase && agyBase === lastBase) continue;

        const codexChanged = codexBase !== lastBase;
        const agyChanged = agyBase !== lastBase;

        if (codexChanged && (!agyChanged || codexConv.updatedAt >= agyConv.updatedAt)) {
          if (!activeRuntime) continue;
          const nextAgyTitle = rec.sourceAgent === 'codex' ? `[Codex] ${codexBase}` : codexBase;
          const nextRecordTitle =
            rec.sourceAgent === 'codex' ? `[Codex] ${codexBase}` : `[Antigravity] ${codexBase}`;
          const ok = await updateAntigravityConversationTitle(
            agyId,
            nextAgyTitle,
            activeRuntime.creds,
          );
          if (ok) {
            store.recordSyncedConversation({
              projectId: rec.projectId,
              sourceAgent: rec.sourceAgent,
              sourceSessionId: rec.sourceSessionId,
              targetAgent: rec.targetAgent,
              targetConversationId: rec.targetConversationId,
              title: nextRecordTitle,
            });
            store.logActivity(
              project.id,
              'system',
              'renamed_to_antigravity',
              `已将 Codex 窗口重命名同步到 Antigravity：「${nextAgyTitle.slice(0, 40)}」`,
            );
          }
        } else if (agyChanged) {
          const nextCodexTitle =
            rec.sourceAgent === 'antigravity' ? `[Antigravity] ${agyBase}` : agyBase;
          const nextRecordTitle =
            rec.sourceAgent === 'codex' ? `[Codex] ${agyBase}` : `[Antigravity] ${agyBase}`;
          try {
            await renameCodexThread({ threadId: codexId, title: nextCodexTitle });
            store.recordSyncedConversation({
              projectId: rec.projectId,
              sourceAgent: rec.sourceAgent,
              sourceSessionId: rec.sourceSessionId,
              targetAgent: rec.targetAgent,
              targetConversationId: rec.targetConversationId,
              title: nextRecordTitle,
            });
            store.logActivity(
              project.id,
              'system',
              'renamed_to_codex',
              `已将 Antigravity 窗口重命名同步到 Codex：「${nextCodexTitle.slice(0, 40)}」`,
            );
          } catch (err) {
            console.error(
              '[rename-sync] Antigravity -> Codex failed:',
              err instanceof Error ? err.message : err,
            );
          }
        }
      }
    }
  } finally {
    renameSyncRunning = false;
  }
}

function scheduleRenameSync(): void {
  if (renameDebounceTimer) clearTimeout(renameDebounceTimer);
  renameDebounceTimer = setTimeout(() => {
    renameDebounceTimer = null;
    void syncRenamedConversations();
  }, 500);
}

function isKnownSyncedAgyConversation(conversationId: string): boolean {
  const enabledProjects = store.listProjects(true).filter((p) => p.autoSync);
  for (const project of enabledProjects) {
    for (const rec of store.listSyncedConversations(project.id)) {
      if (
        (rec.targetAgent === 'antigravity' && rec.targetConversationId === conversationId) ||
        (rec.sourceAgent === 'antigravity' && rec.sourceSessionId === conversationId)
      ) {
        return true;
      }
    }
  }
  return false;
}

function startRenameWatchers(): void {
  const codexHome = getCodexHome();
  if (existsSync(codexHome)) {
    try {
      watch(codexHome, (_eventType, filename) => {
        if (filename === 'session_index.jsonl') {
          scheduleRenameSync();
        }
      });
    } catch {
      // ignore watcher setup error
    }
  }

  const agyAnnotationsDir = join(getAntigravityHome(), 'annotations');
  if (existsSync(agyAnnotationsDir)) {
    try {
      watch(agyAnnotationsDir, (_eventType, filename) => {
        if (!filename || !filename.endsWith('.pbtxt')) return;
        const convId = filename.slice(0, -6);
        if (isKnownSyncedAgyConversation(convId)) {
          scheduleRenameSync();
        }
      });
    } catch {
      // ignore watcher setup error
    }
  }
}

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
    // 0. Antigravity runtime channel status & registration
    if (method === 'GET' && pathname === '/api/antigravity/status') {
      let active = getActiveAntigravityRuntime();
      let connected = false;
      if (active) {
        connected = await checkAntigravityRuntimeHealth(active.creds);
        if (!connected && active.source === 'hook') {
          clearDynamicAntigravityRuntime();
          active = null;
        }
      }
      const pendingItems = store.listPendingAntigravitySyncs();
      return sendJson(res, 200, {
        connected,
        source: connected && active ? active.source : 'none',
        hookConfigured: isAntigravityRuntimeHookConfigured(),
        sidecarConfigured: isAntigravitySidecarConfigured(),
        pendingCount: pendingItems.length,
      });
    }

    if (method === 'POST' && pathname === '/api/antigravity/register-runtime') {
      const body = await readJsonBody(req);
      const lsAddress = String(body.lsAddress || '').trim();
      const csrfToken = String(body.csrfToken || '').trim();
      if (!lsAddress || !csrfToken) {
        return sendJson(res, 400, { error: '缺少 lsAddress 或 csrfToken' });
      }
      const creds: AntigravityRuntimeCredentials = { lsAddress, csrfToken };
      const healthy = await checkAntigravityRuntimeHealth(creds);
      if (!healthy) {
        return sendJson(res, 400, { error: 'Antigravity Conversations API 校验失败' });
      }
      dynamicAgyRuntime = {
        ...creds,
        connectedAt: new Date().toISOString(),
      };
      if (body.wait === true) {
        const drained = await drainPendingAntigravitySyncs(store, creds);
        return sendJson(res, 200, {
          ok: true,
          connected: true,
          drainedCount: drained.created.length,
          failedCount: drained.failed.length,
        });
      }
      const pendingCount = store.listPendingAntigravitySyncs().length;
      if (pendingCount > 0) {
        void drainPendingAntigravitySyncs(store, creds).catch(() => {
          // errors are recorded per-item in pending_antigravity_syncs
        });
      }
      return sendJson(res, 200, {
        ok: true,
        connected: true,
        pendingCount,
        draining: pendingCount > 0,
      });
    }

    // 1. Discover all projects across Antigravity + Codex + registered DB
    if (method === 'GET' && pathname === '/api/projects') {
      const projects = getFullDiscoveryView(store).map((p) => {
        const syncedList = p.syncConfig ? store.listSyncedConversations(p.syncConfig.id) : [];
        const pendingList = p.syncConfig ? store.listPendingAntigravitySyncs(p.syncConfig.id) : [];
        const syncedCodexSet = new Set<string>();
        const syncedAgySet = new Set<string>();
        for (const s of syncedList) {
          if (s.sourceAgent === 'codex') syncedCodexSet.add(s.sourceSessionId);
          if (s.targetAgent === 'codex') syncedCodexSet.add(s.targetConversationId);
          if (s.sourceAgent === 'antigravity') syncedAgySet.add(s.sourceSessionId);
          if (s.targetAgent === 'antigravity') syncedAgySet.add(s.targetConversationId);
        }
        return {
          ...p,
          syncedCodexIds: Array.from(syncedCodexSet),
          syncedAgyIds: Array.from(syncedAgySet),
          pendingCodexIds: pendingList.map((item) => item.sourceSessionId),
        };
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
      const normalizedRoot = resolve(rootPath);
      const codexCustomName = discoverCodexProjectNames().get(normalizedRoot);
      const requestedName = typeof body.name === 'string' ? body.name.trim() : '';
      const resolvedName =
        codexCustomName && (!requestedName || requestedName === normalizedRoot.split('/').pop())
          ? codexCustomName
          : requestedName || codexCustomName || undefined;
      const record = store.upsertProject({
        rootPath: normalizedRoot,
        name: resolvedName,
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

      const codexCustomName = discoverCodexProjectNames().get(rootPath);
      const project = store.upsertProject({
        rootPath,
        name: codexCustomName,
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
          queuedCount: 0,
          skippedCount: codexSessions.length,
          created: [],
          message: '没有需要同步的 Codex 对话（可能均已同步过）。',
        });
      }

      const effectiveMode = mode ?? project.syncMode;
      let activeRuntime = getActiveAntigravityRuntime();

      // If no live runtime channel yet, ensure hook is installed and queue persistently
      if (!activeRuntime) {
        if (existsSync(AGY_HOOK_ENTRY)) {
          try {
            upsertAntigravityRuntimeHook(AGY_HOOK_ENTRY);
          } catch {
            // ignore hook setup failure
          }
        }
        if (existsSync(AGY_SIDECAR_ENTRY)) {
          try {
            upsertAntigravitySidecar(AGY_SIDECAR_ENTRY);
          } catch {
            // ignore sidecar setup failure
          }
        }
        for (const sess of targets) {
          store.enqueuePendingAntigravitySync({
            projectId: project.id,
            sourceSessionId: sess.id,
            syncMode: effectiveMode,
          });
        }
        store.logActivity(
          project.id,
          'system',
          'queued_to_antigravity',
          `Antigravity 实时通道待连接，已将 ${targets.length} 个 Codex 对话加入待推送队列（在 Antigravity 内发任意消息或新开对话即自动推送）`,
        );
        return sendJson(res, 200, {
          ok: true,
          queued: true,
          projectId: reg.id,
          createdCount: 0,
          queuedCount: targets.length,
          created: [],
          title: targets[targets.length - 1]?.title || project.name,
          message: `已将 ${targets.length} 个聊天框加入待推送队列。在 Antigravity 任意对话中发送一条消息或新开对话后，将自动建立连接并推送到左侧。`,
        });
      }

      const created: Array<{ sourceSessionId: string; conversationId: string; title: string }> = [];
      const queuedFallback: string[] = [];

      for (let i = 0; i < targets.length; i++) {
        const sess = targets[i];
        if (!activeRuntime) {
          store.enqueuePendingAntigravitySync({
            projectId: project.id,
            sourceSessionId: sess.id,
            syncMode: effectiveMode,
          });
          queuedFallback.push(sess.id);
          continue;
        }
        try {
          const pushed = await pushCodexSessionToAntigravity(
            store,
            project,
            reg.id,
            sess,
            effectiveMode,
            activeRuntime.creds,
          );
          if (pushed.conversationId) {
            created.push(pushed);
          }
        } catch (err) {
          if (isLikelyRuntimeDisconnectError(err)) {
            if (activeRuntime.source === 'hook') {
              clearDynamicAntigravityRuntime();
            }
            activeRuntime = null;
            store.enqueuePendingAntigravitySync({
              projectId: project.id,
              sourceSessionId: sess.id,
              syncMode: effectiveMode,
            });
            queuedFallback.push(sess.id);
          } else {
            throw err;
          }
        }
      }

      if (created.length > 0) {
        store.logActivity(
          project.id,
          'system',
          'pushed_to_antigravity',
          `已在 Antigravity 创建 ${created.length} 个待同步接力对话（懒加载模式）`,
        );
      }
      if (queuedFallback.length > 0) {
        store.logActivity(
          project.id,
          'system',
          'queued_to_antigravity',
          `Antigravity 通道已断开，剩余 ${queuedFallback.length} 个 Codex 对话已转入待推送队列`,
        );
      }
      return sendJson(res, 200, {
        ok: true,
        queued: queuedFallback.length > 0 && created.length === 0,
        projectId: reg.id,
        createdCount: created.length,
        queuedCount: queuedFallback.length,
        created,
        title: created[created.length - 1]?.title || project.name,
        message:
          queuedFallback.length > 0
            ? `已同步 ${created.length} 个，其余 ${queuedFallback.length} 个已加入待推送队列（Antigravity 活跃后自动推送）`
            : undefined,
      });
    }

    // 2d. Push/Sync Antigravity conversation(s) to Codex (queue into original thread or create real vscode standby thread)
    if (method === 'POST' && pathname === '/api/sync-to-codex') {
      const body = await readJsonBody(req);
      const rootPath = resolve(String(body.rootPath || ''));
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId : undefined;
      const sessionIds = Array.isArray(body.sessionIds)
        ? body.sessionIds.map(String).filter(Boolean)
        : undefined;
      const syncAll = body.syncAll === true;
      const targetCodexThreadId =
        typeof body.targetCodexThreadId === 'string' ? body.targetCodexThreadId : undefined;
      const mode = body.mode === 'full' ? 'full' : body.mode === 'summary' ? 'summary' : undefined;

      const project = store.upsertProject({ rootPath, enabled: true });
      const agySessions = getConversationsForProject(project.rootPath, 'antigravity');

      let targets = agySessions;
      if (sessionIds && sessionIds.length > 0) {
        const wanted = new Set(sessionIds);
        targets = agySessions.filter((s) => wanted.has(s.id)).reverse();
      } else if (syncAll) {
        targets = agySessions
          .filter((s) => !store.isConversationKnownSynced(project.id, 'antigravity', s.id))
          .reverse();
      } else if (sessionId) {
        targets = agySessions.filter((s) => s.id === sessionId);
      } else {
        targets = agySessions.slice(0, 1);
      }

      if (targets.length === 0) {
        return sendJson(res, 200, {
          ok: true,
          createdCount: 0,
          queuedCount: 0,
          created: [],
          queued: [],
          message: '没有需要同步到 Codex 的 Antigravity 对话（可能均已同步过）。',
        });
      }

      const effectiveMode = mode ?? project.syncMode;
      const created: Array<{ sourceSessionId: string; codexThreadId: string; title: string }> = [];
      const queued: Array<{ sourceSessionId: string; codexThreadId: string; title: string }> = [];

      for (const sess of targets) {
        const resItem = await pushAgySessionToCodex(
          project,
          sess,
          effectiveMode,
          targets.length === 1 ? targetCodexThreadId : undefined,
        );
        if (resItem.method === 'queue') {
          queued.push({
            sourceSessionId: sess.id,
            codexThreadId: resItem.codexThreadId,
            title: resItem.title,
          });
        } else {
          created.push({
            sourceSessionId: sess.id,
            codexThreadId: resItem.codexThreadId,
            title: resItem.title,
          });
        }
      }

      const msgParts: string[] = [];
      if (created.length > 0) msgParts.push(`已在 Codex 左侧新建 ${created.length} 个待机窗口`);
      if (queued.length > 0) msgParts.push(`已向原 Codex 窗口回流 ${queued.length} 条同步提醒`);
      return sendJson(res, 200, {
        ok: true,
        createdCount: created.length,
        queuedCount: queued.length,
        created,
        queued,
        message: msgParts.join('，') || '已完成同步',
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
      const pendingAntigravitySyncs = syncConfig
        ? store.listPendingAntigravitySyncs(syncConfig.id)
        : [];
      const projectSkills = existsSync(normalized)
        ? scanProjectSkills(normalized)
        : { rootPath: normalized, sharedDir: join(normalized, '.agents', 'skills'), items: [] };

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
        pendingAntigravitySyncs,
        projectSkills,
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
        if (agent === 'antigravity' && existsSync(AGY_HOOK_ENTRY)) {
          try {
            upsertAntigravityRuntimeHook(AGY_HOOK_ENTRY);
          } catch {
            // non-fatal
          }
        }
        if (agent === 'antigravity' && existsSync(AGY_SIDECAR_ENTRY)) {
          try {
            upsertAntigravitySidecar(AGY_SIDECAR_ENTRY);
          } catch {
            // non-fatal
          }
        }
        return sendJson(res, 200, { action, agent, ...result });
      } else {
        const result =
          agent === 'antigravity'
            ? removeAntigravityMcpServer(BRIDGE_MCP_NAME)
            : removeCodexMcpServer(BRIDGE_MCP_NAME);
        if (agent === 'antigravity') {
          try {
            removeAntigravityRuntimeHook();
          } catch {
            // non-fatal
          }
        }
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

    // 12. Global Skills status & diff
    if (method === 'GET' && pathname === '/api/skills/status') {
      return sendJson(res, 200, getGlobalSkillsStatus());
    }

    // 13. Sync or update a global Skill between Antigravity and Codex
    if (method === 'POST' && pathname === '/api/skills/sync') {
      const body = await readJsonBody(req);
      const name = String(body.name || '');
      const from = body.from as AgentKind;
      const to = body.to as AgentKind;
      const mode: SkillSyncMode = body.mode === 'copy' ? 'copy' : 'symlink';
      const overwrite = body.overwrite === true;
      if (!name || (from !== 'antigravity' && from !== 'codex') || (to !== 'antigravity' && to !== 'codex')) {
        return sendJson(res, 400, { error: '参数不完整' });
      }
      const result = syncGlobalSkill({ name, from, to, mode, overwrite });
      return sendJson(res, 200, { synced: true, ...result });
    }

    // 14. Safely unlink a symlinked global Skill (never deletes real source dir)
    if (method === 'POST' && pathname === '/api/skills/unlink') {
      const body = await readJsonBody(req);
      const name = String(body.name || '');
      const side = body.side as AgentKind;
      if (!name || (side !== 'antigravity' && side !== 'codex')) {
        return sendJson(res, 400, { error: '参数不完整' });
      }
      const result = unlinkGlobalSkill({ name, side });
      return sendJson(res, 200, { unlinked: true, ...result });
    }

    // 15. Clean up a broken symlink in global skills dir
    if (method === 'POST' && pathname === '/api/skills/cleanup-broken') {
      const body = await readJsonBody(req);
      const name = String(body.name || '');
      const side = body.side as AgentKind;
      if (!name || (side !== 'antigravity' && side !== 'codex')) {
        return sendJson(res, 400, { error: '参数不完整' });
      }
      const result = cleanupBrokenGlobalSkill({ name, side });
      return sendJson(res, 200, { cleaned: true, ...result });
    }

    // 16. Link a project-level single-agent skill into .agents/skills/
    if (method === 'POST' && pathname === '/api/project-skills/link') {
      const body = await readJsonBody(req);
      const rootPath = String(body.rootPath || '');
      const name = String(body.name || '');
      const fromRelativeDir = String(body.fromRelativeDir || '');
      if (!rootPath || !name || !fromRelativeDir) {
        return sendJson(res, 400, { error: '参数不完整' });
      }
      const result = linkProjectSkillToShared({ rootPath, name, fromRelativeDir });
      return sendJson(res, 200, { linked: true, ...result });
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
  // Auto-install Antigravity lifecycle hook when Antigravity bridge is configured
  try {
    const mcpStatus = getMcpIntegrationStatus();
    if (mcpStatus.antigravity.bridgeConfigured && existsSync(AGY_HOOK_ENTRY)) {
      upsertAntigravityRuntimeHook(AGY_HOOK_ENTRY);
    }
    if (mcpStatus.antigravity.bridgeConfigured && existsSync(AGY_SIDECAR_ENTRY)) {
      upsertAntigravitySidecar(AGY_SIDECAR_ENTRY);
    }
  } catch {
    // non-fatal
  }
  // Refresh AGENTS.md / GEMINI.md block for existing enabled projects so rule updates take effect
  try {
    for (const p of store.listProjects(true)) {
      if (existsSync(p.rootPath)) {
        try {
          store.ensureProjectSharedFiles(p.rootPath, p.name);
        } catch {
          // ignore individual project write failure
        }
      }
    }
  } catch {
    // non-fatal
  }
  // Initialize baseline immediately so pre-existing windows are never retroactively pushed
  void runNewWindowPollerTick();
  startRenameWatchers();
  setInterval(() => {
    void runNewWindowPollerTick();
  }, POLL_INTERVAL_MS);
});
