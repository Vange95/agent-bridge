import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import type { GitStatusSummary } from './types.js';

export function getGitStatus(projectPath: string): GitStatusSummary {
  if (!existsSync(projectPath)) {
    return { isGitRepo: false, branch: null, dirtyFiles: [] };
  }

  try {
    const inside = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: projectPath,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    }).trim();

    if (inside !== 'true') {
      return { isGitRepo: false, branch: null, dirtyFiles: [] };
    }

    let branch: string | null = null;
    try {
      branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
        cwd: projectPath,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 3000,
      }).trim();
    } catch {
      branch = null;
    }

    const statusOutput = execFileSync('git', ['status', '--short'], {
      cwd: projectPath,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    });

    const dirtyFiles = statusOutput
      .split('\n')
      .map((line) => line.trimEnd())
      .filter((line) => line.length > 0)
      .slice(0, 50);

    return {
      isGitRepo: true,
      branch,
      dirtyFiles,
    };
  } catch {
    return { isGitRepo: false, branch: null, dirtyFiles: [] };
  }
}
