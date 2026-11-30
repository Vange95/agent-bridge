export type AgentKind = 'antigravity' | 'codex';
export type SyncMode = 'summary' | 'full';

export interface ConversationInfo {
  id: string;
  agent: AgentKind;
  title: string;
  projectPath: string;
  updatedAt: string; // ISO string
  sourcePath: string; // transcript.jsonl or rollout-*.jsonl
  stepCount?: number;
}

export interface ConversationTurn {
  index: number;
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
}

export interface SyncedProjectRecord {
  id: string;
  name: string;
  rootPath: string;
  enabled: boolean;
  autoSync: boolean;
  syncMode: SyncMode;
  createdAt: string;
  updatedAt: string;
  lastSyncedAt: string | null;
}

export interface DiscoveredProject {
  rootPath: string;
  name: string;
  existsOnDisk: boolean;
  agents: {
    antigravity: {
      detected: boolean;
      conversationCount: number;
      latestUpdatedAt: string | null;
      conversations: ConversationInfo[];
    };
    codex: {
      detected: boolean;
      conversationCount: number;
      latestUpdatedAt: string | null;
      conversations: ConversationInfo[];
    };
  };
  latestActivityAt: string | null;
  syncConfig: SyncedProjectRecord | null;
}

export interface HandoffMessage {
  id: string;
  projectId: string;
  fromAgent: AgentKind | 'user';
  toAgent: AgentKind | 'all';
  content: string;
  relatedFiles: string[];
  nextSteps: string[];
  status: 'unread' | 'read';
  createdAt: string;
}

export interface ActivityLog {
  id: string;
  projectId: string;
  agent: AgentKind | 'user' | 'system';
  action: string;
  summary: string;
  createdAt: string;
}

export interface SyncCursor {
  projectId: string;
  readerAgent: AgentKind;
  peerAgent: AgentKind;
  lastSessionId: string | null;
  lastTurnIndex: number;
  updatedAt: string;
}

export interface McpServerDefinition {
  name: string;
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  bearerTokenEnvVar?: string;
}

export interface McpDiffItem {
  name: string;
  inAntigravity: boolean;
  inCodex: boolean;
  antigravityConfig?: McpServerDefinition;
  codexConfig?: McpServerDefinition;
}

export interface GitStatusSummary {
  isGitRepo: boolean;
  branch: string | null;
  dirtyFiles: string[];
}

export interface ProjectMemoryFiles {
  project: string;
  decisions: string;
  tasks: string;
  handoff: string;
}

export type SkillSyncMode = 'symlink' | 'copy';

export interface SkillSideInfo {
  name: string;
  entryPath: string;
  realPath: string | null;
  isSymlink: boolean;
  symlinkTarget?: string;
  brokenSymlink: boolean;
  sourceKind: 'global' | 'plugin';
  pluginName?: string;
  description?: string;
  version?: string;
  contentHash: string | null;
  updatedAt: string | null;
  hasSkillMd: boolean;
}

export type GlobalSkillStatus =
  | 'only_codex'
  | 'only_antigravity'
  | 'synced_symlink'
  | 'synced_independent'
  | 'diverged'
  | 'broken';

export interface GlobalSkillDiffItem {
  name: string;
  description?: string;
  status: GlobalSkillStatus;
  antigravity: SkillSideInfo | null;
  codex: SkillSideInfo | null;
  symlinkRole?: {
    sourceSide: AgentKind | 'external';
    linkSides: AgentKind[];
  };
  newerSide?: AgentKind | null;
}

export interface GlobalSkillsSummary {
  antigravitySkillsDir: string;
  codexSkillsDir: string;
  items: GlobalSkillDiffItem[];
  counts: {
    total: number;
    syncedSymlink: number;
    syncedIndependent: number;
    onlyCodex: number;
    onlyAntigravity: number;
    diverged: number;
    broken: number;
  };
}

export type ProjectSkillStatus = 'shared' | 'agy_only_dir' | 'broken';

export interface ProjectSkillItem {
  name: string;
  description?: string;
  version?: string;
  status: ProjectSkillStatus;
  relativeDir: string;
  entryPath: string;
  realPath: string | null;
  isSymlink: boolean;
  brokenSymlink: boolean;
  updatedAt: string | null;
}

export interface ProjectSkillsSummary {
  rootPath: string;
  sharedDir: string;
  items: ProjectSkillItem[];
}

export interface AntigravityRuntimeCredentials {
  lsAddress: string;
  csrfToken: string;
}

export interface PendingAntigravitySyncItem {
  projectId: string;
  sourceSessionId: string;
  syncMode: SyncMode;
  status: 'pending' | 'failed';
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}
