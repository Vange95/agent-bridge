import { existsSync, readFileSync } from 'node:fs';
import { redactSecrets } from './redact.js';
import type { AgentKind, ConversationTurn, SyncMode } from './types.js';

function cleanAntigravityUserText(raw: string): string {
  const match = raw.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
  let text = match ? match[1] : raw;
  // Also preserve trailing pasted document if user attached text outside <USER_REQUEST>
  if (match) {
    const afterSettings = raw
      .replace(/<USER_REQUEST>[\s\S]*?<\/USER_REQUEST>/g, '')
      .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
      .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
      .trim();
    if (afterSettings) {
      text = `${text.trim()}\n\n[附带内容]\n${afterSettings}`;
    }
  }
  return redactSecrets(text.trim());
}

export function parseAntigravityTranscript(filePath: string): ConversationTurn[] {
  if (!filePath || !existsSync(filePath)) return [];
  const raw = readFileSync(filePath, 'utf8');
  const lines = raw.split('\n');
  const turns: ConversationTurn[] = [];

  for (const line of lines) {
    if (!line.trim()) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = entry.type;
    const content = typeof entry.content === 'string' ? entry.content : '';
    const createdAt =
      typeof entry.created_at === 'string' ? entry.created_at : new Date(0).toISOString();

    if (type === 'USER_INPUT' && content.trim()) {
      const cleaned = cleanAntigravityUserText(content);
      if (cleaned) {
        turns.push({
          index: turns.length,
          role: 'user',
          content: cleaned,
          timestamp: createdAt,
        });
      }
    } else if (type === 'PLANNER_RESPONSE' && content.trim()) {
      turns.push({
        index: turns.length,
        role: 'assistant',
        content: redactSecrets(content.trim()),
        timestamp: createdAt,
      });
    }
  }

  return stripBridgeHandshakeTurns(turns);
}

const BRIDGE_HANDSHAKE_PREFIXES = ['[Agent Bridge 绑定]', '[Agent Bridge 回流]'];

/**
 * Removes synthetic Agent Bridge standby/re-sync handshake turns (the injected
 * prompt plus the single immediate assistant acknowledgement) while preserving
 * original turn indices so existing session cursors remain valid.
 */
export function stripBridgeHandshakeTurns(turns: ConversationTurn[]): ConversationTurn[] {
  const result: ConversationTurn[] = [];
  for (let i = 0; i < turns.length; i += 1) {
    const turn = turns[i];
    if (
      turn.role === 'user' &&
      BRIDGE_HANDSHAKE_PREFIXES.some((prefix) => turn.content.trimStart().startsWith(prefix))
    ) {
      if (i + 1 < turns.length && turns[i + 1].role === 'assistant') {
        i += 1;
      }
      continue;
    }
    result.push(turn);
  }
  return result;
}

const CODEX_SYSTEM_PREFIXES = [
  '# AGENTS.md instructions',
  '<environment_context>',
  '<app-context>',
  '<permissions instructions>',
  '<collaboration_mode>',
  '<INSTRUCTIONS>',
];

function extractCodexContentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.text === 'string' && rec.text.trim()) {
      parts.push(rec.text.trim());
    }
  }
  return parts.join('\n').trim();
}

export function parseCodexRollout(filePath: string): ConversationTurn[] {
  if (!filePath || !existsSync(filePath)) return [];
  const raw = readFileSync(filePath, 'utf8');
  const lines = raw.split('\n');
  const turns: ConversationTurn[] = [];

  for (const line of lines) {
    if (!line.trim()) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (entry.type !== 'response_item') continue;
    const payload = entry.payload as Record<string, unknown> | undefined;
    if (!payload || payload.type !== 'message') continue;

    const role = payload.role;
    if (role !== 'user' && role !== 'assistant') continue;

    const text = extractCodexContentText(payload.content);
    if (!text) continue;

    if (
      role === 'user' &&
      CODEX_SYSTEM_PREFIXES.some((prefix) => text.trimStart().startsWith(prefix))
    ) {
      continue;
    }

    const timestamp =
      typeof entry.timestamp === 'string' ? entry.timestamp : new Date(0).toISOString();

    turns.push({
      index: turns.length,
      role,
      content: redactSecrets(text),
      timestamp,
    });
  }

  return stripBridgeHandshakeTurns(turns);
}

export function parseConversationFile(agent: AgentKind, filePath: string): ConversationTurn[] {
  return agent === 'antigravity'
    ? parseAntigravityTranscript(filePath)
    : parseCodexRollout(filePath);
}

function truncateText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen)}\n…(已截断，原长 ${text.length} 字符)`;
}

/**
 * Formats conversation turns according to mode:
 * - 'summary': token-budgeted digest (inspired by projectmem) keeping recent turns clear
 * - 'full': full transcript turns (capped safely for MCP transport)
 */
export function formatConversationDigest(
  turns: ConversationTurn[],
  mode: SyncMode,
  options?: {
    afterIndex?: number;
    maxTurns?: number;
    maxChars?: number;
  },
): {
  formatted: string;
  returnedTurns: ConversationTurn[];
  totalTurns: number;
  lastTurnIndex: number;
} {
  const afterIndex = options?.afterIndex ?? -1;
  const filtered = turns.filter((t) => t.index > afterIndex);
  const totalTurns = turns.length;
  const lastTurnIndex = turns.length > 0 ? turns[turns.length - 1].index : afterIndex;

  if (filtered.length === 0) {
    return {
      formatted: '（自上次同步以来无新增对话轮次）',
      returnedTurns: [],
      totalTurns,
      lastTurnIndex,
    };
  }

  const maxTurns = options?.maxTurns ?? (mode === 'full' ? 200 : 20);
  const sliced = filtered.slice(-maxTurns);
  const maxChars = options?.maxChars ?? (mode === 'full' ? 120000 : 6000);

  const lines: string[] = [];
  let charBudget = maxChars;

  if (mode === 'summary') {
    const perTurnLimit = sliced.length <= 6 ? 700 : 350;
    for (const turn of sliced) {
      const label = turn.role === 'user' ? '用户' : 'Agent';
      const body = truncateText(turn.content.replace(/\n{3,}/g, '\n\n'), perTurnLimit);
      const block = `[#${turn.index + 1} ${label}] ${body}`;
      if (charBudget - block.length < 0 && lines.length > 0) {
        lines.push(`…（为控制上下文预算，其余较早轮次已省略，如需原文请使用 full 模式）`);
        break;
      }
      lines.push(block);
      charBudget -= block.length;
    }
  } else {
    const perTurnLimit = 4000;
    for (const turn of sliced) {
      const label = turn.role === 'user' ? '用户' : 'Agent';
      const body = truncateText(turn.content, perTurnLimit);
      const block = `### [#${turn.index + 1}] ${label} (${turn.timestamp})\n${body}`;
      if (charBudget - block.length < 0 && lines.length > 0) {
        lines.push(`…（已达单次传输上限 ${maxChars} 字符，可分批读取）`);
        break;
      }
      lines.push(block);
      charBudget -= block.length;
    }
  }

  return {
    formatted: lines.join('\n\n'),
    returnedTurns: sliced,
    totalTurns,
    lastTurnIndex,
  };
}
