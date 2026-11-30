import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export function getAntigravityProjectsDir(): string {
  return join(homedir(), '.gemini', 'config', 'projects');
}

interface AgyProjectFile {
  id: string;
  name: string;
  projectResources?: {
    resources?: Array<{ folderUri?: string }>;
  };
  permissionGrants?: {
    v2Migrated?: boolean;
  };
  settings?: Record<string, unknown>;
  isWorkspaceOnly?: boolean;
}

export function listAntigravityRegisteredProjects(): Array<{
  id: string;
  name: string;
  rootPath: string;
  filePath: string;
}> {
  const dir = getAntigravityProjectsDir();
  if (!existsSync(dir)) return [];

  const results: Array<{ id: string; name: string; rootPath: string; filePath: string }> = [];
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.json')) continue;
    const filePath = join(dir, file);
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as AgyProjectFile;
      const resources = parsed.projectResources?.resources || [];
      for (const r of resources) {
        if (!r.folderUri || !r.folderUri.startsWith('file://')) continue;
        try {
          const rootPath = resolve(fileURLToPath(r.folderUri));
          results.push({
            id: parsed.id || file.replace(/\.json$/, ''),
            name: parsed.name || rootPath,
            rootPath,
            filePath,
          });
        } catch {
          // ignore invalid uri
        }
      }
    } catch {
      // ignore invalid json
    }
  }
  return results;
}

/**
 * Ensures a local folder is registered in Antigravity's ~/.gemini/config/projects/
 * so it appears in Antigravity's project list without overwriting existing configs.
 */
export function ensureAntigravityProjectRegistered(
  rootPath: string,
  name: string,
): { id: string; created: boolean; renamed?: boolean; filePath: string } {
  const normalized = resolve(rootPath);
  const existing = listAntigravityRegisteredProjects().find((p) => p.rootPath === normalized);
  if (existing) {
    const trimmedName = (name || '').trim();
    if (trimmedName && existing.name !== trimmedName) {
      try {
        const parsed = JSON.parse(readFileSync(existing.filePath, 'utf8')) as AgyProjectFile;
        parsed.name = trimmedName;
        writeFileSync(existing.filePath, JSON.stringify(parsed, null, 2), 'utf8');
        return { id: existing.id, created: false, renamed: true, filePath: existing.filePath };
      } catch {
        // keep existing if update fails
      }
    }
    return { id: existing.id, created: false, renamed: false, filePath: existing.filePath };
  }

  const dir = getAntigravityProjectsDir();
  mkdirSync(dir, { recursive: true });

  const id = randomUUID();
  const filePath = join(dir, `${id}.json`);
  const folderUri = pathToFileURL(normalized).href;

  const payload: AgyProjectFile = {
    id,
    name,
    projectResources: {
      resources: [{ folderUri }],
    },
    permissionGrants: {
      v2Migrated: true,
    },
    settings: {},
    isWorkspaceOnly: false,
  };

  writeFileSync(filePath, JSON.stringify(payload, null, 2), 'utf8');
  return { id, created: true, filePath };
}
