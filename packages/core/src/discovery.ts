import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { listAntigravityRegisteredProjects } from './client-projects.js';
import type { ConversationInfo, DiscoveredProject, SyncedProjectRecord } from './types.js';

export function getAntigravityHome(): string {
  return process.env.ANTIGRAVITY_HOME || join(homedir(), '.gemini', 'antigravity');
}

export function getCodexHome(): string {
  return process.env.CODEX_HOME || join(homedir(), '.codex');
}

function normalizeProjectPath(raw: string): string | null {
  if (!raw || !raw.trim()) return null;
  let value = raw.trim();
  if (value.startsWith('file://')) {
    try {
      value = fileURLToPath(value);
    } catch {
      return null;
    }
  }
  return resolve(value);
}

function cleanTitle(raw: string, fallback: string): string {
  if (!raw) return fallback;
  // Extract after "## My request:" if Codex wrapped attached files header
  const reqIdx = raw.indexOf('## My request:');
  const trimmed = (reqIdx !== -1 ? raw.slice(reqIdx + '## My request:'.length) : raw)
    .replace(/\s+/g, ' ')
    .trim();
  if (!trimmed) return fallback;
  return trimmed.length > 100 ? `${trimmed.slice(0, 100)}…` : trimmed;
}

function toIsoTime(raw: unknown): string {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw.replace(' ', 'T'));
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  return new Date(0).toISOString();
}

function readAntigravityAnnotationTitle(agyHome: string, conversationId: string): string | null {
  const annPath = join(agyHome, 'annotations', `${conversationId}.pbtxt`);
  if (!existsSync(annPath)) return null;
  try {
    const raw = readFileSync(annPath, 'utf8');
    const match = raw.match(/title:"((?:[^"\\]|\\.)*)"/);
    if (!match) return null;
    const unescaped = match[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim();
    return unescaped || null;
  } catch {
    return null;
  }
}

export function discoverAntigravityConversations(): ConversationInfo[] {
  const agyHome = getAntigravityHome();
  const dbPath = join(agyHome, 'conversation_summaries.db');
  if (!existsSync(dbPath)) return [];

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare(
        `SELECT conversation_id, title, workspace_uris, last_modified_time, step_count
         FROM conversation_summaries
         WHERE workspace_uris IS NOT NULL AND workspace_uris <> '' AND workspace_uris <> '[]'
         ORDER BY last_modified_time DESC
         LIMIT 500`,
      )
      .all() as Array<{
      conversation_id: string;
      title: string;
      workspace_uris: string;
      last_modified_time: string;
      step_count: number;
    }>;

    const results: ConversationInfo[] = [];
    for (const row of rows) {
      let uris: string[] = [];
      try {
        const parsed = JSON.parse(row.workspace_uris);
        if (Array.isArray(parsed)) {
          uris = parsed.filter((u): u is string => typeof u === 'string');
        }
      } catch {
        continue;
      }

      const transcriptPath = join(
        agyHome,
        'brain',
        row.conversation_id,
        '.system_generated',
        'logs',
        'transcript.jsonl',
      );

      const annotationTitle = readAntigravityAnnotationTitle(agyHome, row.conversation_id);
      for (const uri of uris) {
        const projectPath = normalizeProjectPath(uri);
        if (!projectPath) continue;
        results.push({
          id: row.conversation_id,
          agent: 'antigravity',
          title: cleanTitle(
            annotationTitle || row.title,
            `Antigravity 会话 ${row.conversation_id.slice(0, 8)}`,
          ),
          projectPath,
          updatedAt: toIsoTime(row.last_modified_time),
          sourcePath: transcriptPath,
          stepCount: typeof row.step_count === 'number' ? row.step_count : undefined,
        });
      }
    }
    return results;
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

/**
 * Reads Codex global state entries from ~/.codex/.codex-global-state.json (legacy)
 * and ~/.codex/.codex-global-state.sqlite (current Codex Desktop store),
 * with sqlite taking precedence over the legacy JSON file.
 */
function readCodexGlobalStateEntries(): Array<[string, unknown]> {
  const codexHome = getCodexHome();
  const entries = new Map<string, unknown>();

  const jsonPath = join(codexHome, '.codex-global-state.json');
  if (existsSync(jsonPath)) {
    try {
      const parsed = JSON.parse(readFileSync(jsonPath, 'utf8')) as Record<string, unknown>;
      for (const [k, v] of Object.entries(parsed)) {
        entries.set(k, v);
      }
    } catch {
      // ignore malformed legacy global state
    }
  }

  const sqlitePath = join(codexHome, '.codex-global-state.sqlite');
  if (existsSync(sqlitePath)) {
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(sqlitePath, { readOnly: true });
      const rows = db
        .prepare(`SELECT key, value FROM settings WHERE scope = 'global'`)
        .all() as Array<{ key: string; value: string }>;
      for (const row of rows) {
        try {
          entries.set(row.key, JSON.parse(row.value));
        } catch {
          // ignore non-JSON setting values
        }
      }
    } catch {
      // ignore sqlite read errors
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }

  return Array.from(entries.entries());
}

/**
 * Reads user-defined Codex project display names from ~/.codex/.codex-global-state.sqlite
 * and legacy ~/.codex/.codex-global-state.json
 * (both `local-projects` and legacy `electron-workspace-root-labels` entries).
 */
export function discoverCodexProjectNames(): Map<string, string> {
  const result = new Map<string, string>();
  const entries = readCodexGlobalStateEntries();
  if (entries.length === 0) return result;

  // 1. Legacy/fallback workspace root labels
  for (const [key, val] of entries) {
    if (!key.includes('electron-workspace-root-labels') || !val || typeof val !== 'object') {
      continue;
    }
    for (const [rawPath, rawLabel] of Object.entries(val as Record<string, unknown>)) {
      if (typeof rawLabel !== 'string' || !rawLabel.trim()) continue;
      const normalized = normalizeProjectPath(rawPath);
      if (normalized) {
        result.set(normalized, rawLabel.trim());
      }
    }
  }

  // 2. Authoritative `local-projects` map (takes precedence)
  const localProjectsEntry = entries.find(([key]) => key === 'local-projects');
  const localProjects = localProjectsEntry?.[1];
  if (localProjects && typeof localProjects === 'object') {
    for (const proj of Object.values(localProjects as Record<string, unknown>)) {
      if (!proj || typeof proj !== 'object') continue;
      const rec = proj as { name?: unknown; rootPaths?: unknown };
      if (typeof rec.name !== 'string' || !rec.name.trim()) continue;
      if (!Array.isArray(rec.rootPaths)) continue;
      const displayName = rec.name.trim();
      for (const rawPath of rec.rootPaths) {
        if (typeof rawPath !== 'string') continue;
        const normalized = normalizeProjectPath(rawPath);
        if (normalized) {
          result.set(normalized, displayName);
        }
      }
    }
  }

  return result;
}

/**
 * Lists all project root paths registered in Codex's `local-projects` global state,
 * so projects with 0 active threads still appear in Agent Bridge.
 */
export function listCodexRegisteredProjectPaths(): string[] {
  const entries = readCodexGlobalStateEntries();
  const paths = new Set<string>();
  const localProjectsEntry = entries.find(([key]) => key === 'local-projects');
  const localProjects = localProjectsEntry?.[1];
  if (localProjects && typeof localProjects === 'object') {
    for (const proj of Object.values(localProjects as Record<string, unknown>)) {
      if (!proj || typeof proj !== 'object') continue;
      const rec = proj as { rootPaths?: unknown };
      if (!Array.isArray(rec.rootPaths)) continue;
      for (const rawPath of rec.rootPaths) {
        if (typeof rawPath !== 'string') continue;
        const normalized = normalizeProjectPath(rawPath);
        if (normalized) paths.add(normalized);
      }
    }
  }
  return Array.from(paths);
}

function readCodexSessionIndexNames(): Map<string, string> {
  const map = new Map<string, string>();
  const idxPath = join(getCodexHome(), 'session_index.jsonl');
  if (!existsSync(idxPath)) return map;

  try {
    const lines = readFileSync(idxPath, 'utf8').split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as { id?: unknown; thread_name?: unknown };
        if (typeof entry.id === 'string' && typeof entry.thread_name === 'string' && entry.thread_name.trim()) {
          map.set(entry.id, entry.thread_name.trim());
        }
      } catch {
        // skip invalid line
      }
    }
  } catch {
    // ignore read failure
  }
  return map;
}

export function discoverCodexConversations(): ConversationInfo[] {
  const codexHome = getCodexHome();
  const dbPath = join(codexHome, 'state_5.sqlite');
  if (!existsSync(dbPath)) return [];

  const sessionIndexNames = readCodexSessionIndexNames();

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const cols = new Set(
      (db.prepare('PRAGMA table_info(threads)').all() as Array<{ name: string }>).map((c) => c.name),
    );
    const hasNameCol = cols.has('name');
    const selectCols = hasNameCol
      ? 'id, cwd, name, title, rollout_path, updated_at, updated_at_ms'
      : 'id, cwd, title, rollout_path, updated_at, updated_at_ms';

    const rows = db
      .prepare(
        `SELECT ${selectCols}
         FROM threads
         WHERE archived = 0
           AND cwd IS NOT NULL AND cwd <> ''
           AND (source IS NULL OR (source <> 'exec' AND source NOT LIKE '{%'))
         ORDER BY COALESCE(updated_at_ms, updated_at * 1000) DESC
         LIMIT 1000`,
      )
      .all() as Array<{
      id: string;
      cwd: string;
      name?: string | null;
      title: string;
      rollout_path: string;
      updated_at: number;
      updated_at_ms: number | null;
    }>;

    const results: ConversationInfo[] = [];
    for (const row of rows) {
      const projectPath = normalizeProjectPath(row.cwd);
      if (!projectPath) continue;
      const ts = row.updated_at_ms ?? (row.updated_at ? row.updated_at * 1000 : 0);
      const preferredName =
        (typeof row.name === 'string' && row.name.trim()) ||
        sessionIndexNames.get(row.id) ||
        '';
      results.push({
        id: row.id,
        agent: 'codex',
        title: preferredName
          ? cleanTitle(preferredName, `Codex 会话 ${row.id.slice(0, 8)}`)
          : cleanTitle(row.title, `Codex 会话 ${row.id.slice(0, 8)}`),
        projectPath,
        updatedAt: toIsoTime(ts),
        sourcePath: row.rollout_path || '',
      });
    }
    return results;
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

export function discoverAllProjects(
  syncedRecords: SyncedProjectRecord[] = [],
): DiscoveredProject[] {
  const agyConversations = discoverAntigravityConversations();
  const codexConversations = discoverCodexConversations();
  const codexProjectNames = discoverCodexProjectNames();

  const syncedByPath = new Map<string, SyncedProjectRecord>();
  for (const rec of syncedRecords) {
    syncedByPath.set(resolve(rec.rootPath), rec);
  }

  const projectMap = new Map<string, DiscoveredProject>();

  const ensureProject = (rootPath: string): DiscoveredProject => {
    const normalized = resolve(rootPath);
    let item = projectMap.get(normalized);
    if (!item) {
      const syncConfig = syncedByPath.get(normalized) ?? null;
      const base = basename(normalized) || normalized;
      const codexName = codexProjectNames.get(normalized);
      const displayName =
        codexName && (!syncConfig?.name || syncConfig.name === base)
          ? codexName
          : syncConfig?.name || codexName || base;
      item = {
        rootPath: normalized,
        name: displayName,
        existsOnDisk: existsSync(normalized),
        agents: {
          antigravity: {
            detected: false,
            conversationCount: 0,
            latestUpdatedAt: null,
            conversations: [],
          },
          codex: {
            detected: false,
            conversationCount: 0,
            latestUpdatedAt: null,
            conversations: [],
          },
        },
        latestActivityAt: syncConfig?.lastSyncedAt || null,
        syncConfig,
      };
      projectMap.set(normalized, item);
    }
    return item;
  };

  for (const rec of syncedRecords) {
    ensureProject(rec.rootPath);
  }

  for (const agyProj of listAntigravityRegisteredProjects()) {
    const proj = ensureProject(agyProj.rootPath);
    proj.agents.antigravity.detected = true;
  }

  for (const codexRoot of listCodexRegisteredProjectPaths()) {
    const proj = ensureProject(codexRoot);
    proj.agents.codex.detected = true;
  }

  for (const conv of agyConversations) {
    const proj = ensureProject(conv.projectPath);
    proj.agents.antigravity.detected = true;
    proj.agents.antigravity.conversationCount += 1;
    if (proj.agents.antigravity.conversations.length < 20) {
      proj.agents.antigravity.conversations.push(conv);
    }
    if (
      !proj.agents.antigravity.latestUpdatedAt ||
      conv.updatedAt > proj.agents.antigravity.latestUpdatedAt
    ) {
      proj.agents.antigravity.latestUpdatedAt = conv.updatedAt;
    }
    if (!proj.latestActivityAt || conv.updatedAt > proj.latestActivityAt) {
      proj.latestActivityAt = conv.updatedAt;
    }
  }

  for (const conv of codexConversations) {
    const proj = ensureProject(conv.projectPath);
    proj.agents.codex.detected = true;
    proj.agents.codex.conversationCount += 1;
    if (proj.agents.codex.conversations.length < 20) {
      proj.agents.codex.conversations.push(conv);
    }
    if (
      !proj.agents.codex.latestUpdatedAt ||
      conv.updatedAt > proj.agents.codex.latestUpdatedAt
    ) {
      proj.agents.codex.latestUpdatedAt = conv.updatedAt;
    }
    if (!proj.latestActivityAt || conv.updatedAt > proj.latestActivityAt) {
      proj.latestActivityAt = conv.updatedAt;
    }
  }

  return Array.from(projectMap.values()).sort((a, b) => {
    // Enabled synced projects first, then by latest activity desc
    const aEnabled = a.syncConfig?.enabled ? 1 : 0;
    const bEnabled = b.syncConfig?.enabled ? 1 : 0;
    if (aEnabled !== bEnabled) return bEnabled - aEnabled;
    const aTime = a.latestActivityAt || '';
    const bTime = b.latestActivityAt || '';
    return bTime.localeCompare(aTime);
  });
}
