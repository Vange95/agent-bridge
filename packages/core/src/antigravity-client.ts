import { existsSync } from 'node:fs';
import { ensureAntigravityProjectRegistered } from './client-projects.js';
import { discoverCodexConversations } from './discovery.js';
import type { WorkspaceStore } from './store.js';
import type {
  AntigravityRuntimeCredentials,
  ConversationInfo,
  SyncedProjectRecord,
  SyncMode,
} from './types.js';

export function getEnvAntigravityRuntime(): AntigravityRuntimeCredentials | null {
  const lsAddress = (process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrfToken = (process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!lsAddress || !csrfToken) return null;
  return { lsAddress, csrfToken };
}

export async function checkAntigravityRuntimeHealth(
  creds: AntigravityRuntimeCredentials,
  timeoutMs = 2500,
): Promise<boolean> {
  if (!creds.lsAddress || !creds.csrfToken) return false;
  try {
    const res = await fetch(
      `http://${creds.lsAddress}/product.v1.ConversationService/ListConversations`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': creds.csrfToken,
        },
        body: JSON.stringify({ pageSize: 1, includeArchived: false }),
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
    return res.ok;
  } catch {
    return false;
  }
}

export async function updateAntigravityConversationTitle(
  conversationId: string,
  title: string,
  creds: AntigravityRuntimeCredentials,
): Promise<boolean> {
  if (!conversationId || !title || !creds.lsAddress || !creds.csrfToken) return false;
  try {
    const res = await fetch(
      `http://${creds.lsAddress}/product.v1.ConversationService/UpdateConversation`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': creds.csrfToken,
        },
        body: JSON.stringify({
          conversationId,
          annotations: { title },
        }),
        signal: AbortSignal.timeout(10000),
      },
    );
    return res.ok;
  } catch {
    return false;
  }
}

export async function pushCodexSessionToAntigravity(
  store: WorkspaceStore,
  project: SyncedProjectRecord,
  agyProjectId: string,
  sess: ConversationInfo,
  effectiveMode: SyncMode,
  creds: AntigravityRuntimeCredentials,
): Promise<{ sourceSessionId: string; conversationId: string; title: string }> {
  if (!creds.lsAddress || !creds.csrfToken) {
    throw new Error('未检测到运行中的 Antigravity Conversations API 连接');
  }

  const title = `[Codex] ${sess.title.slice(0, 60)}`;
  const promptText =
    `[Agent Bridge 绑定] 项目「${project.name}」(${project.rootPath}) | Codex 会话：${sess.title} (session_id: ${sess.id}，默认粒度: ${effectiveMode})。\n` +
    `请先不要调用任何工具，也不要读取任何文件，只用一句话礼貌询问我：“已关联 Codex 对话「${sess.title.slice(0, 36)}」，是否开始同步信息？回复「开始同步」后我将拉取上下文并继续工作。”\n` +
    `等我后续回复“开始同步”或类似确认时，你再调用 MCP 工具 read_peer_conversations(project="${project.rootPath}", session_id="${sess.id}", mode="${effectiveMode}") 和 sync_context(project="${project.rootPath}", session_id="${sess.id}") 正式拉取记录并继续。`;

  const apiRes = await fetch(
    `http://${creds.lsAddress}/product.v1.ConversationService/CreateConversation`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': creds.csrfToken,
      },
      body: JSON.stringify({
        projectId: agyProjectId,
        title,
        model: 'flash_lite',
        tags: ['agent-bridge'],
        prompt: [{ text: promptText }],
      }),
      signal: AbortSignal.timeout(15000),
    },
  );

  if (!apiRes.ok) {
    const errText = await apiRes.text().catch(() => '');
    throw new Error(`Antigravity 创建对话失败 (${apiRes.status}): ${errText.slice(0, 200)}`);
  }

  const data = (await apiRes.json()) as { conversation?: { id?: string } };
  const conversationId = data.conversation?.id || '';
  if (conversationId) {
    // Explicitly lock annotations.title so Antigravity sidebar displays the exact Codex thread name
    await updateAntigravityConversationTitle(conversationId, title, creds);
    store.recordSyncedConversation({
      projectId: project.id,
      sourceAgent: 'codex',
      sourceSessionId: sess.id,
      targetAgent: 'antigravity',
      targetConversationId: conversationId,
      title,
    });
    store.removePendingAntigravitySync(project.id, sess.id);
  }
  return { sourceSessionId: sess.id, conversationId, title };
}

export interface DrainPendingResult {
  processed: number;
  created: Array<{ projectId: string; sourceSessionId: string; conversationId: string; title: string }>;
  failed: Array<{ projectId: string; sourceSessionId: string; error: string }>;
  skipped: number;
}

export async function drainPendingAntigravitySyncs(
  store: WorkspaceStore,
  creds: AntigravityRuntimeCredentials,
  options?: { projectId?: string },
): Promise<DrainPendingResult> {
  const pendingItems = store.listPendingAntigravitySyncs(options?.projectId);
  const result: DrainPendingResult = {
    processed: 0,
    created: [],
    failed: [],
    skipped: 0,
  };
  if (pendingItems.length === 0) return result;

  const allCodexConvs = discoverCodexConversations();
  const convByKey = new Map<string, ConversationInfo>();
  for (const conv of allCodexConvs) {
    convByKey.set(`${conv.projectPath}::${conv.id}`, conv);
  }

  for (const item of pendingItems) {
    result.processed += 1;
    const project = store.getProjectById(item.projectId);
    if (!project || !project.enabled || !existsSync(project.rootPath)) {
      store.removePendingAntigravitySync(item.projectId, item.sourceSessionId);
      result.skipped += 1;
      continue;
    }

    if (store.isConversationKnownSynced(project.id, 'codex', item.sourceSessionId)) {
      store.removePendingAntigravitySync(item.projectId, item.sourceSessionId);
      result.skipped += 1;
      continue;
    }

    const sess = convByKey.get(`${project.rootPath}::${item.sourceSessionId}`);
    if (!sess) {
      store.removePendingAntigravitySync(item.projectId, item.sourceSessionId);
      result.skipped += 1;
      continue;
    }

    try {
      const reg = ensureAntigravityProjectRegistered(project.rootPath, project.name);
      const pushed = await pushCodexSessionToAntigravity(
        store,
        project,
        reg.id,
        sess,
        item.syncMode,
        creds,
      );
      if (pushed.conversationId) {
        result.created.push({
          projectId: project.id,
          sourceSessionId: pushed.sourceSessionId,
          conversationId: pushed.conversationId,
          title: pushed.title,
        });
        store.logActivity(
          project.id,
          'system',
          'drained_to_antigravity',
          `Antigravity 通道就绪，已自动补推 Codex 对话「${pushed.title.slice(0, 36)}」`,
        );
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      store.markPendingAntigravitySyncError(item.projectId, item.sourceSessionId, message);
      result.failed.push({
        projectId: item.projectId,
        sourceSessionId: item.sourceSessionId,
        error: message,
      });
    }
  }

  return result;
}

export async function notifyBridgeServerRuntime(
  creds: AntigravityRuntimeCredentials,
  options?: { host?: string; port?: number; timeoutMs?: number },
): Promise<{ registered: boolean; drainedCount?: number }> {
  const host = options?.host || process.env.HOST || '127.0.0.1';
  const port = options?.port || Number(process.env.PORT || 3847);
  const timeoutMs = options?.timeoutMs ?? 1500;
  try {
    const res = await fetch(`http://${host}:${port}/api/antigravity/register-runtime`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        lsAddress: creds.lsAddress,
        csrfToken: creds.csrfToken,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { registered: false };
    const data = (await res.json().catch(() => ({}))) as { drainedCount?: number };
    return { registered: true, drainedCount: data.drainedCount };
  } catch {
    return { registered: false };
  }
}
