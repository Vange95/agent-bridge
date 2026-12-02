import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { getCodexHome } from './discovery.js';
import { getAppDataDir } from './store.js';
import type { AgentKind, McpDiffItem, McpServerDefinition } from './types.js';

export const BRIDGE_MCP_NAME = 'shared-agent-workspace';
export const BRIDGE_HOOK_NAME = 'agent-bridge-runtime';

export function getAntigravityMcpConfigPath(): string {
  return process.env.ANTIGRAVITY_MCP_CONFIG || join(homedir(), '.gemini', 'config', 'mcp_config.json');
}

export function getAntigravityHooksConfigPath(): string {
  return process.env.ANTIGRAVITY_HOOKS_CONFIG || join(homedir(), '.gemini', 'config', 'hooks.json');
}

export function getCodexConfigPath(): string {
  return join(getCodexHome(), 'config.toml');
}

function createBackup(filePath: string, tag: string): string | null {
  if (!existsSync(filePath)) return null;
  const backupDir = join(getAppDataDir(), 'backups');
  mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = join(backupDir, `${tag}.${stamp}.bak`);
  copyFileSync(filePath, backupPath);
  return backupPath;
}

// --- Antigravity mcp_config.json parsing & merging ---

interface RawAgyMcpConfig {
  mcpServers?: Record<string, Record<string, unknown>>;
  [key: string]: unknown;
}

export function readAntigravityMcpServers(): Record<string, McpServerDefinition> {
  const filePath = getAntigravityMcpConfigPath();
  if (!existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as RawAgyMcpConfig;
    const servers = parsed.mcpServers || {};
    const result: Record<string, McpServerDefinition> = {};

    for (const [name, cfg] of Object.entries(servers)) {
      if (!cfg || typeof cfg !== 'object') continue;
      if (typeof cfg.url === 'string' || typeof cfg.serverUrl === 'string') {
        result[name] = {
          name,
          transport: 'http',
          url: String(cfg.url || cfg.serverUrl),
        };
      } else if (typeof cfg.command === 'string') {
        result[name] = {
          name,
          transport: 'stdio',
          command: cfg.command,
          args: Array.isArray(cfg.args) ? cfg.args.map(String) : undefined,
          env:
            cfg.env && typeof cfg.env === 'object'
              ? Object.fromEntries(
                  Object.entries(cfg.env as Record<string, unknown>).map(([k, v]) => [k, String(v)]),
                )
              : undefined,
        };
      }
    }
    return result;
  } catch {
    return {};
  }
}

export function upsertAntigravityMcpServer(def: McpServerDefinition): {
  configPath: string;
  backupPath: string | null;
} {
  const filePath = getAntigravityMcpConfigPath();
  mkdirSync(dirname(filePath), { recursive: true });
  const backupPath = createBackup(filePath, 'antigravity-mcp-config.json');

  let root: RawAgyMcpConfig = {};
  if (existsSync(filePath)) {
    root = JSON.parse(readFileSync(filePath, 'utf8')) as RawAgyMcpConfig;
  }
  if (!root.mcpServers || typeof root.mcpServers !== 'object') {
    root.mcpServers = {};
  }

  if (def.transport === 'http' && def.url) {
    root.mcpServers[def.name] = { url: def.url };
  } else if (def.command) {
    const entry: Record<string, unknown> = { command: def.command };
    if (def.args && def.args.length > 0) entry.args = def.args;
    if (def.env && Object.keys(def.env).length > 0) entry.env = def.env;
    root.mcpServers[def.name] = entry;
  }

  writeFileSync(filePath, `${JSON.stringify(root, null, 2)}\n`, 'utf8');
  return { configPath: filePath, backupPath };
}

export function removeAntigravityMcpServer(name: string): {
  configPath: string;
  backupPath: string | null;
  removed: boolean;
} {
  const filePath = getAntigravityMcpConfigPath();
  if (!existsSync(filePath)) {
    return { configPath: filePath, backupPath: null, removed: false };
  }
  const root = JSON.parse(readFileSync(filePath, 'utf8')) as RawAgyMcpConfig;
  if (!root.mcpServers || !(name in root.mcpServers)) {
    return { configPath: filePath, backupPath: null, removed: false };
  }
  const backupPath = createBackup(filePath, 'antigravity-mcp-config.json');
  delete root.mcpServers[name];
  writeFileSync(filePath, `${JSON.stringify(root, null, 2)}\n`, 'utf8');
  return { configPath: filePath, backupPath, removed: true };
}

// --- Codex config.toml line-preserving parser & splicer (inspired by concord-mcp) ---

const TABLE_HEADER_RE = /^\s*\[([^\]]+)\]\s*$/;

function parseTomlStringValue(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseTomlStringArray(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return [];
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return [];
  const matches = inner.match(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g);
  if (!matches) return [];
  return matches.map((m) => parseTomlStringValue(m));
}

export function readCodexMcpServers(): Record<string, McpServerDefinition> {
  const filePath = getCodexConfigPath();
  if (!existsSync(filePath)) return {};

  const content = readFileSync(filePath, 'utf8');
  const lines = content.split('\n');
  const result: Record<string, McpServerDefinition> = {};

  let currentServer: string | null = null;
  let inEnvSubtable = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const headerMatch = line.match(TABLE_HEADER_RE);
    if (headerMatch) {
      const tableName = headerMatch[1].trim();
      const envMatch = tableName.match(/^mcp_servers\.([^.]+)\.env$/);
      const serverMatch = tableName.match(/^mcp_servers\.([^.]+)$/);
      if (envMatch) {
        currentServer = envMatch[1].replace(/^["']|["']$/g, '');
        inEnvSubtable = true;
        if (!result[currentServer]) {
          result[currentServer] = { name: currentServer, transport: 'stdio' };
        }
        result[currentServer].env = result[currentServer].env || {};
      } else if (serverMatch) {
        currentServer = serverMatch[1].replace(/^["']|["']$/g, '');
        inEnvSubtable = false;
        if (!result[currentServer]) {
          result[currentServer] = { name: currentServer, transport: 'stdio' };
        }
      } else {
        currentServer = null;
        inEnvSubtable = false;
      }
      continue;
    }

    if (!currentServer) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    const val = line.slice(eqIdx + 1).trim();
    const def = result[currentServer];

    if (inEnvSubtable) {
      def.env = def.env || {};
      def.env[key.replace(/^["']|["']$/g, '')] = parseTomlStringValue(val);
    } else if (key === 'command') {
      def.transport = 'stdio';
      def.command = parseTomlStringValue(val);
    } else if (key === 'args') {
      def.args = parseTomlStringArray(val);
    } else if (key === 'url') {
      def.transport = 'http';
      def.url = parseTomlStringValue(val);
    } else if (key === 'bearer_token_env_var') {
      def.bearerTokenEnvVar = parseTomlStringValue(val);
    }
  }

  return result;
}

function escapeTomlString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function formatTomlServerSection(def: McpServerDefinition): string {
  const safeName = /^[A-Za-z0-9_-]+$/.test(def.name) ? def.name : escapeTomlString(def.name);
  const out: string[] = [`[mcp_servers.${safeName}]`];
  if (def.transport === 'http' && def.url) {
    out.push(`url = ${escapeTomlString(def.url)}`);
    if (def.bearerTokenEnvVar) {
      out.push(`bearer_token_env_var = ${escapeTomlString(def.bearerTokenEnvVar)}`);
    }
  } else if (def.command) {
    out.push(`command = ${escapeTomlString(def.command)}`);
    if (def.args && def.args.length > 0) {
      out.push(`args = [${def.args.map(escapeTomlString).join(', ')}]`);
    }
    if (def.env && Object.keys(def.env).length > 0) {
      out.push('');
      out.push(`[mcp_servers.${safeName}.env]`);
      for (const [k, v] of Object.entries(def.env)) {
        out.push(`${k} = ${escapeTomlString(v)}`);
      }
    }
  }
  return `${out.join('\n')}\n`;
}

function removeTomlServerLines(source: string, serverName: string): string {
  const lines = source.split('\n');
  const kept: string[] = [];
  let skipping = false;

  for (const line of lines) {
    const headerMatch = line.trim().match(TABLE_HEADER_RE);
    if (headerMatch) {
      const tableName = headerMatch[1].trim();
      const normalizedTable = tableName.replace(/["']/g, '');
      if (
        normalizedTable === `mcp_servers.${serverName}` ||
        normalizedTable.startsWith(`mcp_servers.${serverName}.`)
      ) {
        skipping = true;
        continue;
      }
      skipping = false;
    }
    if (!skipping) {
      kept.push(line);
    }
  }

  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}

export function upsertCodexMcpServer(def: McpServerDefinition): {
  configPath: string;
  backupPath: string | null;
} {
  const filePath = getCodexConfigPath();
  mkdirSync(dirname(filePath), { recursive: true });
  const backupPath = createBackup(filePath, 'codex-config.toml');

  const existing = existsSync(filePath) ? readFileSync(filePath, 'utf8') : '';
  const cleaned = existing.trim() ? removeTomlServerLines(existing, def.name).trimEnd() : '';
  const section = formatTomlServerSection(def);
  const next = cleaned ? `${cleaned}\n\n${section}` : section;

  writeFileSync(filePath, next, 'utf8');
  return { configPath: filePath, backupPath };
}

export function removeCodexMcpServer(name: string): {
  configPath: string;
  backupPath: string | null;
  removed: boolean;
} {
  const filePath = getCodexConfigPath();
  if (!existsSync(filePath)) {
    return { configPath: filePath, backupPath: null, removed: false };
  }
  const existing = readFileSync(filePath, 'utf8');
  const servers = readCodexMcpServers();
  if (!(name in servers)) {
    return { configPath: filePath, backupPath: null, removed: false };
  }
  const backupPath = createBackup(filePath, 'codex-config.toml');
  const next = removeTomlServerLines(existing, name);
  writeFileSync(filePath, next, 'utf8');
  return { configPath: filePath, backupPath, removed: true };
}

// --- Bridge setup & Business MCP Diff ---

export function buildBridgeServerDef(
  mcpServerEntryJs: string,
  agent: AgentKind,
): McpServerDefinition {
  return {
    name: BRIDGE_MCP_NAME,
    transport: 'stdio',
    command: process.execPath,
    args: ['--no-warnings', mcpServerEntryJs],
    env: {
      SHARED_AGENT_CLIENT: agent,
    },
  };
}

export function getMcpIntegrationStatus() {
  const agyServers = readAntigravityMcpServers();
  const codexServers = readCodexMcpServers();

  const allNames = new Set([...Object.keys(agyServers), ...Object.keys(codexServers)]);
  allNames.delete(BRIDGE_MCP_NAME);

  const businessDiffs: McpDiffItem[] = Array.from(allNames)
    .sort()
    .map((name) => ({
      name,
      inAntigravity: Boolean(agyServers[name]),
      inCodex: Boolean(codexServers[name]),
      antigravityConfig: agyServers[name],
      codexConfig: codexServers[name],
    }));

  return {
    antigravity: {
      configPath: getAntigravityMcpConfigPath(),
      configExists: existsSync(getAntigravityMcpConfigPath()),
      bridgeConfigured: Boolean(agyServers[BRIDGE_MCP_NAME]),
      bridgeConfig: agyServers[BRIDGE_MCP_NAME] || null,
      serverCount: Object.keys(agyServers).length,
    },
    codex: {
      configPath: getCodexConfigPath(),
      configExists: existsSync(getCodexConfigPath()),
      bridgeConfigured: Boolean(codexServers[BRIDGE_MCP_NAME]),
      bridgeConfig: codexServers[BRIDGE_MCP_NAME] || null,
      serverCount: Object.keys(codexServers).length,
    },
    businessDiffs,
  };
}

export function syncBusinessMcpServer(name: string, from: AgentKind, to: AgentKind): {
  configPath: string;
  backupPath: string | null;
} {
  const sourceServers = from === 'antigravity' ? readAntigravityMcpServers() : readCodexMcpServers();
  const def = sourceServers[name];
  if (!def) {
    throw new Error(`在 ${from} 配置中未找到 MCP 服务: ${name}`);
  }
  return to === 'antigravity' ? upsertAntigravityMcpServer(def) : upsertCodexMcpServer(def);
}

// --- Antigravity Lifecycle Hook (~/.gemini/config/hooks.json) ---

function buildRuntimeHookCommand(hookScriptPath: string): string {
  const nodeBin = process.execPath.replace(/"/g, '\\"');
  const script = hookScriptPath.replace(/"/g, '\\"');
  return `"${nodeBin}" --no-warnings "${script}"`;
}

export function isAntigravityRuntimeHookConfigured(): boolean {
  const filePath = getAntigravityHooksConfigPath();
  if (!existsSync(filePath)) return false;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    const entry = parsed[BRIDGE_HOOK_NAME] as { enabled?: boolean } | undefined;
    return Boolean(entry && entry.enabled !== false);
  } catch {
    return false;
  }
}

export function upsertAntigravityRuntimeHook(hookScriptPath: string): {
  configPath: string;
  backupPath: string | null;
  updated: boolean;
} {
  const filePath = getAntigravityHooksConfigPath();
  mkdirSync(dirname(filePath), { recursive: true });

  let root: Record<string, unknown> = {};
  if (existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        root = parsed as Record<string, unknown>;
      }
    } catch {
      root = {};
    }
  }

  const command = buildRuntimeHookCommand(hookScriptPath);
  const desired = {
    enabled: true,
    SessionStart: [
      {
        type: 'command',
        command,
        timeout: 5,
      },
    ],
    PreInvocation: [
      {
        type: 'command',
        command,
        timeout: 5,
      },
    ],
  };

  if (JSON.stringify(root[BRIDGE_HOOK_NAME]) === JSON.stringify(desired)) {
    return { configPath: filePath, backupPath: null, updated: false };
  }

  const backupPath = createBackup(filePath, 'antigravity-hooks.json');
  root[BRIDGE_HOOK_NAME] = desired;
  writeFileSync(filePath, `${JSON.stringify(root, null, 2)}\n`, 'utf8');
  return { configPath: filePath, backupPath, updated: true };
}

export function removeAntigravityRuntimeHook(): {
  configPath: string;
  backupPath: string | null;
  removed: boolean;
} {
  const filePath = getAntigravityHooksConfigPath();
  if (!existsSync(filePath)) {
    return { configPath: filePath, backupPath: null, removed: false };
  }
  try {
    const root = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    if (!(BRIDGE_HOOK_NAME in root)) {
      return { configPath: filePath, backupPath: null, removed: false };
    }
    const backupPath = createBackup(filePath, 'antigravity-hooks.json');
    delete root[BRIDGE_HOOK_NAME];
    writeFileSync(filePath, `${JSON.stringify(root, null, 2)}\n`, 'utf8');
    return { configPath: filePath, backupPath, removed: true };
  } catch {
    return { configPath: filePath, backupPath: null, removed: false };
  }
}

const BRIDGE_SIDECAR_ID = 'agent-bridge-runtime';

export function getAntigravitySidecarConfigPath(): string {
  return join(homedir(), '.gemini', 'config', 'sidecars', BRIDGE_SIDECAR_ID, 'sidecar.json');
}

export function isAntigravitySidecarConfigured(): boolean {
  return existsSync(getAntigravitySidecarConfigPath());
}

export function upsertAntigravitySidecar(sidecarScriptPath: string): {
  configPath: string;
  updated: boolean;
} {
  const filePath = getAntigravitySidecarConfigPath();
  mkdirSync(dirname(filePath), { recursive: true });
  const desired = {
    command: process.execPath,
    args: ['--no-warnings', sidecarScriptPath],
    restart_policy: 'always',
    display_name: 'Agent Bridge Runtime Sync',
    description:
      'Keeps Agent Bridge connected to Antigravity so Codex chats automatically sync into Antigravity windows across restarts.',
  };

  if (existsSync(filePath)) {
    try {
      const current = JSON.parse(readFileSync(filePath, 'utf8'));
      if (JSON.stringify(current) === JSON.stringify(desired)) {
        return { configPath: filePath, updated: false };
      }
    } catch {
      // overwrite malformed json
    }
  }

  writeFileSync(filePath, `${JSON.stringify(desired, null, 2)}\n`, 'utf8');
  return { configPath: filePath, updated: true };
}
