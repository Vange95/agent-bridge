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
