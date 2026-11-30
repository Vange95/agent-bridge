import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { getCodexHome } from './discovery.js';
import { getAppDataDir } from './store.js';
import type {
  AgentKind,
  GlobalSkillDiffItem,
  GlobalSkillStatus,
  GlobalSkillsSummary,
  ProjectSkillItem,
  ProjectSkillsSummary,
  SkillSideInfo,
  SkillSyncMode,
} from './types.js';

export function getAntigravitySkillsDir(): string {
  return process.env.ANTIGRAVITY_SKILLS_DIR || join(homedir(), '.gemini', 'config', 'skills');
}

export function getAntigravityPluginsDir(): string {
  return process.env.ANTIGRAVITY_PLUGINS_DIR || join(homedir(), '.gemini', 'config', 'plugins');
}

export function getCodexSkillsDir(): string {
  return join(getCodexHome(), 'skills');
}

export function getGlobalSkillsDir(agent: AgentKind): string {
  return agent === 'antigravity' ? getAntigravitySkillsDir() : getCodexSkillsDir();
}

function assertValidSkillName(name: string): void {
  const trimmed = name.trim();
  if (
    !trimmed ||
    trimmed.startsWith('.') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..')
  ) {
    throw new Error(`非法的 Skill 名称: ${name}`);
  }
}

interface SkillFrontmatter {
  name?: string;
  description?: string;
  version?: string;
}

function parseSkillFrontmatter(content: string): SkillFrontmatter {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return {};
  const yaml = match[1];
  const lines = yaml.split(/\r?\n/);
  const result: SkillFrontmatter = {};

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const keyMatch = line.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
    if (!keyMatch) {
      i += 1;
      continue;
    }
    const key = keyMatch[1];
    let val = keyMatch[2].trim();

    if (val === '>' || val === '>-' || val === '|' || val === '|-') {
      const folded: string[] = [];
      i += 1;
      while (i < lines.length && (/^\s+/.test(lines[i]) || lines[i].trim() === '')) {
        if (lines[i].trim()) folded.push(lines[i].trim());
        i += 1;
      }
      val = folded.join(' ').trim();
    } else {
      val = val.replace(/^["']|["']$/g, '').trim();
      i += 1;
    }

    if (key === 'name' && val) result.name = val;
    if (key === 'description' && val) result.description = val;
    if (key === 'version' && val) result.version = val;
  }

  return result;
}

function computeDirHashAndMtime(rootRealPath: string): { hash: string; latestMtimeMs: number } {
  const hasher = createHash('sha256');
  let latestMtimeMs = 0;

  const walk = (dir: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry === '.DS_Store' || entry === '.git' || entry === 'node_modules' || entry === '__pycache__') {
        continue;
      }
      const fullPath = join(dir, entry);
      let st;
      try {
        st = statSync(fullPath);
      } catch {
        continue;
      }
      if (st.mtimeMs > latestMtimeMs) {
        latestMtimeMs = st.mtimeMs;
      }
      const rel = relative(rootRealPath, fullPath).replace(/\\/g, '/');
      if (st.isDirectory()) {
        hasher.update(`D:${rel}\n`);
        walk(fullPath);
      } else if (st.isFile()) {
        hasher.update(`F:${rel}:${st.size}\n`);
        try {
          hasher.update(readFileSync(fullPath));
        } catch {
          // ignore unreadable file
        }
        hasher.update('\n');
      }
    }
  };

  try {
    const rootStat = statSync(rootRealPath);
    latestMtimeMs = rootStat.mtimeMs;
  } catch {
    // ignore
  }
  walk(rootRealPath);
  return { hash: hasher.digest('hex'), latestMtimeMs };
}

function inspectSkillEntry(
  name: string,
  entryPath: string,
  sourceKind: 'global' | 'plugin',
  pluginName?: string,
): SkillSideInfo | null {
  let lstat;
  try {
    lstat = lstatSync(entryPath);
  } catch {
    return null;
  }

  const isSymlink = lstat.isSymbolicLink();
  let symlinkTarget: string | undefined;
  if (isSymlink) {
    try {
      symlinkTarget = readlinkSync(entryPath);
    } catch {
      symlinkTarget = undefined;
    }
  }

  if (isSymlink) {
    if (!existsSync(entryPath)) {
      return {
        name,
        entryPath,
        realPath: null,
        isSymlink: true,
        symlinkTarget,
        brokenSymlink: true,
        sourceKind,
        pluginName,
        contentHash: null,
        updatedAt: null,
        hasSkillMd: false,
      };
    }
    try {
      const targetStat = statSync(entryPath);
      if (!targetStat.isDirectory()) return null;
    } catch {
      return {
        name,
        entryPath,
        realPath: null,
        isSymlink: true,
        symlinkTarget,
        brokenSymlink: true,
        sourceKind,
        pluginName,
        contentHash: null,
        updatedAt: null,
        hasSkillMd: false,
      };
    }
  } else if (!lstat.isDirectory()) {
    return null;
  }

  let realPath: string;
  try {
    realPath = realpathSync(entryPath);
  } catch {
    return {
      name,
      entryPath,
      realPath: null,
      isSymlink,
      symlinkTarget,
      brokenSymlink: isSymlink,
      sourceKind,
      pluginName,
      contentHash: null,
      updatedAt: null,
      hasSkillMd: false,
    };
  }

  const skillMdPath = join(realPath, 'SKILL.md');
  const hasSkillMd = existsSync(skillMdPath);
  let fm: SkillFrontmatter = {};
  if (hasSkillMd) {
    try {
      fm = parseSkillFrontmatter(readFileSync(skillMdPath, 'utf8'));
    } catch {
      fm = {};
    }
  }

  const { hash, latestMtimeMs } = computeDirHashAndMtime(realPath);

  return {
    name,
    entryPath,
    realPath,
    isSymlink,
    symlinkTarget,
    brokenSymlink: false,
    sourceKind,
    pluginName,
    description: fm.description,
    version: fm.version,
    contentHash: hash,
    updatedAt: latestMtimeMs > 0 ? new Date(latestMtimeMs).toISOString() : null,
    hasSkillMd,
  };
}

function scanDirectorySkills(
  dir: string,
  sourceKind: 'global' | 'plugin',
  pluginName?: string,
): Map<string, SkillSideInfo> {
  const map = new Map<string, SkillSideInfo>();
  if (!existsSync(dir)) return map;

  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return map;
  }

  for (const entry of entries) {
    // Skip hidden/system entries like .system, .DS_Store
    if (entry.startsWith('.')) continue;
    const entryPath = join(dir, entry);
    const info = inspectSkillEntry(entry, entryPath, sourceKind, pluginName);
    if (!info) continue;
    // Include broken symlinks so UI can warn & clean up, or directories that contain SKILL.md
    if (info.brokenSymlink || info.hasSkillMd) {
      map.set(entry, info);
    }
  }
  return map;
}

function scanAntigravitySkills(): Map<string, SkillSideInfo> {
  const map = scanDirectorySkills(getAntigravitySkillsDir(), 'global');

  // Also scan user plugins so plugin-installed skills participate in deduplication
  const pluginsDir = getAntigravityPluginsDir();
  if (existsSync(pluginsDir)) {
    try {
      const plugins = readdirSync(pluginsDir);
      for (const pluginName of plugins) {
        if (pluginName.startsWith('.')) continue;
        const pluginSkillsDir = join(pluginsDir, pluginName, 'skills');
        if (!existsSync(pluginSkillsDir)) continue;
        const found = scanDirectorySkills(pluginSkillsDir, 'plugin', pluginName);
        for (const [skillName, info] of found.entries()) {
          if (!map.has(skillName)) {
            map.set(skillName, info);
          }
        }
      }
    } catch {
      // ignore plugin scan errors
    }
  }

  return map;
}

function scanCodexSkills(): Map<string, SkillSideInfo> {
  return scanDirectorySkills(getCodexSkillsDir(), 'global');
}

export function getGlobalSkillsStatus(): GlobalSkillsSummary {
  const agyMap = scanAntigravitySkills();
  const codexMap = scanCodexSkills();

  const allNames = Array.from(new Set([...agyMap.keys(), ...codexMap.keys()])).sort((a, b) =>
    a.localeCompare(b),
  );

  const items: GlobalSkillDiffItem[] = [];
  const counts = {
    total: 0,
    syncedSymlink: 0,
    syncedIndependent: 0,
    onlyCodex: 0,
    onlyAntigravity: 0,
    diverged: 0,
    broken: 0,
  };

  for (const name of allNames) {
    const agy = agyMap.get(name) ?? null;
    const codex = codexMap.get(name) ?? null;
    const description = codex?.description || agy?.description;

    let status: GlobalSkillStatus;
    let symlinkRole: GlobalSkillDiffItem['symlinkRole'];
    let newerSide: AgentKind | null | undefined;

    if (agy?.brokenSymlink || codex?.brokenSymlink) {
      status = 'broken';
      counts.broken += 1;
    } else if (codex && !agy) {
      status = 'only_codex';
      counts.onlyCodex += 1;
    } else if (agy && !codex) {
      status = 'only_antigravity';
      counts.onlyAntigravity += 1;
    } else if (agy && codex) {
      if (agy.realPath && codex.realPath && agy.realPath === codex.realPath) {
        status = 'synced_symlink';
        counts.syncedSymlink += 1;

        const linkSides: AgentKind[] = [];
        if (agy.isSymlink) linkSides.push('antigravity');
        if (codex.isSymlink) linkSides.push('codex');

        let sourceSide: AgentKind | 'external' = 'external';
        if (!codex.isSymlink && agy.isSymlink) {
          sourceSide = 'codex';
        } else if (!agy.isSymlink && codex.isSymlink) {
          sourceSide = 'antigravity';
        }
        symlinkRole = { sourceSide, linkSides };
      } else if (agy.contentHash && codex.contentHash && agy.contentHash === codex.contentHash) {
        status = 'synced_independent';
        counts.syncedIndependent += 1;
      } else {
        status = 'diverged';
        counts.diverged += 1;

        const agyTime = agy.updatedAt ? Date.parse(agy.updatedAt) : 0;
        const codexTime = codex.updatedAt ? Date.parse(codex.updatedAt) : 0;
        if (agyTime > codexTime) {
          newerSide = 'antigravity';
        } else if (codexTime > agyTime) {
          newerSide = 'codex';
        } else {
          newerSide = null;
        }
      }
    } else {
      continue;
    }

    counts.total += 1;
    items.push({
      name,
      description,
      status,
      antigravity: agy,
      codex,
      symlinkRole,
      newerSide,
    });
  }

  // Sort: broken -> diverged -> only_codex -> only_antigravity -> synced_symlink -> synced_independent
  const order: Record<GlobalSkillStatus, number> = {
    broken: 0,
    diverged: 1,
    only_codex: 2,
    only_antigravity: 3,
    synced_symlink: 4,
    synced_independent: 5,
  };
  items.sort((a, b) => order[a.status] - order[b.status] || a.name.localeCompare(b.name));

  return {
    antigravitySkillsDir: getAntigravitySkillsDir(),
    codexSkillsDir: getCodexSkillsDir(),
    items,
    counts,
  };
}

function backupSkillDirectory(dirPath: string, agent: AgentKind, name: string): string {
  const backupRoot = join(getAppDataDir(), 'backups', 'skills');
  mkdirSync(backupRoot, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = join(backupRoot, `${agent}-${name}.${stamp}`);
  cpSync(dirPath, dest, { recursive: true });
  return dest;
}

export function syncGlobalSkill(options: {
  name: string;
  from: AgentKind;
  to: AgentKind;
  mode?: SkillSyncMode;
  overwrite?: boolean;
}): {
  name: string;
  from: AgentKind;
  to: AgentKind;
  mode: SkillSyncMode;
  sourceRealPath: string;
  targetPath: string;
  backupPath: string | null;
} {
  const { name, from, to, mode = 'symlink', overwrite = false } = options;
  assertValidSkillName(name);
  if (from === to) {
    throw new Error('源 Agent 与目标 Agent 不能相同');
  }

  const sourceMap = from === 'antigravity' ? scanAntigravitySkills() : scanCodexSkills();
  const sourceInfo = sourceMap.get(name);
  if (!sourceInfo || sourceInfo.brokenSymlink || !sourceInfo.realPath) {
    throw new Error(`在 ${from} 中未找到可用的 Skill「${name}」`);
  }

  const targetRoot = getGlobalSkillsDir(to);
  mkdirSync(targetRoot, { recursive: true });
  const targetPath = join(targetRoot, name);

  let backupPath: string | null = null;
  let targetLstat = null;
  try {
    targetLstat = lstatSync(targetPath);
  } catch {
    targetLstat = null;
  }

  if (targetLstat) {
    const isBroken = targetLstat.isSymbolicLink() && !existsSync(targetPath);
    if (isBroken) {
      unlinkSync(targetPath);
    } else if (!overwrite) {
      throw new Error(`目标目录已存在同名 Skill「${name}」，请确认覆盖更新`);
    } else {
      if (targetLstat.isSymbolicLink()) {
        // Only remove the symlink itself, NEVER touch its target directory
        unlinkSync(targetPath);
      } else {
        backupPath = backupSkillDirectory(targetPath, to, name);
        rmSync(targetPath, { recursive: true, force: true });
      }
    }
  }

  if (mode === 'symlink') {
    symlinkSync(sourceInfo.realPath, targetPath, 'dir');
  } else {
    cpSync(sourceInfo.realPath, targetPath, { recursive: true });
  }

  return {
    name,
    from,
    to,
    mode,
    sourceRealPath: sourceInfo.realPath,
    targetPath,
    backupPath,
  };
}

export function unlinkGlobalSkill(options: {
  name: string;
  side: AgentKind;
}): { name: string; side: AgentKind; removedPath: string } {
  const { name, side } = options;
  assertValidSkillName(name);

  const targetPath = join(getGlobalSkillsDir(side), name);
  let st;
  try {
    st = lstatSync(targetPath);
  } catch {
    throw new Error(`未在 ${side} 中找到 Skill「${name}」`);
  }

  if (!st.isSymbolicLink()) {
    throw new Error(`安全保护：${side} 中的「${name}」是源目录而非软链接，已拒绝删除`);
  }

  // Only unlink the symlink itself; never touch the real source directory
  unlinkSync(targetPath);
  return { name, side, removedPath: targetPath };
}

export function cleanupBrokenGlobalSkill(options: {
  name: string;
  side: AgentKind;
}): { name: string; side: AgentKind; removedPath: string } {
  const { name, side } = options;
  assertValidSkillName(name);

  const targetPath = join(getGlobalSkillsDir(side), name);
  let st;
  try {
    st = lstatSync(targetPath);
  } catch {
    throw new Error(`未找到路径: ${targetPath}`);
  }

  if (!st.isSymbolicLink() || existsSync(targetPath)) {
    throw new Error(`「${name}」当前不是失效死链，无需清理`);
  }

  unlinkSync(targetPath);
  return { name, side, removedPath: targetPath };
}

// --- Project-level Skills ---

const SINGLE_AGENT_PROJECT_SKILL_DIRS = ['.agent/skills', '_agents/skills', '_agent/skills'];

export function scanProjectSkills(rootPath: string): ProjectSkillsSummary {
  const normalizedRoot = resolve(rootPath);
  const sharedRel = '.agents/skills';
  const sharedDir = join(normalizedRoot, sharedRel);
  const items: ProjectSkillItem[] = [];
  const seenNames = new Set<string>();

  if (!existsSync(normalizedRoot)) {
    return { rootPath: normalizedRoot, sharedDir, items };
  }

  // 1. Scan shared .agents/skills/
  const sharedMap = scanDirectorySkills(sharedDir, 'global');
  for (const [name, info] of sharedMap.entries()) {
    seenNames.add(name);
    items.push({
      name,
      description: info.description,
      version: info.version,
      status: info.brokenSymlink ? 'broken' : 'shared',
      relativeDir: `${sharedRel}/${name}`,
      entryPath: info.entryPath,
      realPath: info.realPath,
      isSymlink: info.isSymlink,
      brokenSymlink: info.brokenSymlink,
      updatedAt: info.updatedAt,
    });
  }

  // 2. Scan Antigravity-only project skill directories
  for (const relBase of SINGLE_AGENT_PROJECT_SKILL_DIRS) {
    const absBase = join(normalizedRoot, relBase);
    const map = scanDirectorySkills(absBase, 'global');
    for (const [name, info] of map.entries()) {
      if (seenNames.has(name)) continue;
      seenNames.add(name);
      items.push({
        name,
        description: info.description,
        version: info.version,
        status: info.brokenSymlink ? 'broken' : 'agy_only_dir',
        relativeDir: `${relBase}/${name}`,
        entryPath: info.entryPath,
        realPath: info.realPath,
        isSymlink: info.isSymlink,
        brokenSymlink: info.brokenSymlink,
        updatedAt: info.updatedAt,
      });
    }
  }

  items.sort((a, b) => a.name.localeCompare(b.name));
  return { rootPath: normalizedRoot, sharedDir, items };
}

export function linkProjectSkillToShared(options: {
  rootPath: string;
  name: string;
  fromRelativeDir: string;
}): { name: string; targetPath: string; symlinkTarget: string } {
  const { rootPath, name, fromRelativeDir } = options;
  assertValidSkillName(name);

  const normalizedRoot = resolve(rootPath);
  const sourcePath = resolve(normalizedRoot, fromRelativeDir);
  if (!sourcePath.startsWith(normalizedRoot) || !existsSync(sourcePath)) {
    throw new Error(`未找到源项目 Skill 目录: ${fromRelativeDir}`);
  }

  const sharedDir = join(normalizedRoot, '.agents', 'skills');
  mkdirSync(sharedDir, { recursive: true });
  const targetPath = join(sharedDir, name);

  let existing = null;
  try {
    existing = lstatSync(targetPath);
  } catch {
    existing = null;
  }

  if (existing) {
    if (existing.isSymbolicLink() && !existsSync(targetPath)) {
      unlinkSync(targetPath);
    } else {
      throw new Error(`.agents/skills/${name} 已存在`);
    }
  }

  // Use a relative symlink so the repository stays portable across machines
  const relTarget = relative(sharedDir, sourcePath);
  symlinkSync(relTarget, targetPath, 'dir');

  return { name, targetPath, symlinkTarget: relTarget };
}
