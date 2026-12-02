import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export interface CreateCodexStandbyThreadOptions {
  cwd: string;
  title: string;
  prompt: string;
  timeoutMs?: number;
}

export interface CreateCodexStandbyThreadResult {
  threadId: string;
  title: string;
  turnStatus: string;
  totalTokens?: number;
}

/**
 * Creates a real, visible Codex Desktop chat thread (source: "vscode")
 * via `codex app-server --stdio`, sets its title, and runs a minimal low-effort
 * standby turn so it immediately appears in Codex Desktop's project sidebar.
 */
export async function createCodexStandbyThread(
  options: CreateCodexStandbyThreadOptions,
): Promise<CreateCodexStandbyThreadResult> {
  const { cwd, title, prompt, timeoutMs = 45000 } = options;

  return new Promise((resolve, reject) => {
    const proc = spawn('codex', ['app-server', '--stdio'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const pending = new Map<
      number,
      { res: (v: unknown) => void; rej: (e: Error) => void }
    >();
    let nextId = 1;
    let stderrBuf = '';
    let settled = false;
    let totalTokens: number | undefined;
    let resolveTurnDone: ((val: Record<string, unknown>) => void) | null = null;
    const turnDonePromise = new Promise<Record<string, unknown>>((res) => {
      resolveTurnDone = res;
    });

    const cleanup = () => {
      try {
        proc.kill();
      } catch {
        // ignore
      }
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    proc.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString();
    });

    const rl = createInterface({ input: proc.stdout });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }

      if (typeof msg.id === 'number' && pending.has(msg.id)) {
        const entry = pending.get(msg.id)!;
        pending.delete(msg.id);
        if (msg.error) {
          entry.rej(new Error(`Codex RPC error: ${JSON.stringify(msg.error)}`));
        } else {
          entry.res(msg.result);
        }
        return;
      }

      if (msg.method === 'thread/tokenUsage/updated') {
        const params = msg.params as
          | { tokenUsage?: { total?: { totalTokens?: number } } }
          | undefined;
        if (typeof params?.tokenUsage?.total?.totalTokens === 'number') {
          totalTokens = params.tokenUsage.total.totalTokens;
        }
      }

      if (msg.method === 'turn/completed' && resolveTurnDone) {
        resolveTurnDone((msg.params || {}) as Record<string, unknown>);
      }
    });

    const call = (method: string, params: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((res, rej) => {
        const id = nextId++;
        pending.set(id, {
          res: (v) => res((v || {}) as Record<string, unknown>),
          rej,
        });
        proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });

    const notify = (method: string, params: Record<string, unknown>) => {
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    };

    proc.on('error', (err) => fail(err));
    proc.on('exit', (code) => {
      if (!settled) {
        fail(
          new Error(
            `codex app-server exited prematurely (code=${code}): ${stderrBuf.slice(0, 300)}`,
          ),
        );
      }
    });

    const timer = setTimeout(() => {
      fail(new Error(`创建 Codex 待机窗口超时 (${timeoutMs}ms)`));
    }, timeoutMs);

    (async () => {
      try {
        await call('initialize', {
          clientInfo: { name: 'vscode', title: 'Visual Studio Code', version: '1.0.0' },
          capabilities: null,
        });
        notify('initialized', {});

        const startRes = await call('thread/start', {
          cwd,
          ephemeral: false,
          threadSource: 'vscode',
        });
        const threadObj = startRes.thread as { id?: string } | undefined;
        const threadId = threadObj?.id;
        if (!threadId) {
          throw new Error(`codex thread/start 未返回有效 threadId`);
        }

        await call('thread/name/set', { threadId, name: title });

        await call('turn/start', {
          threadId,
          effort: 'low',
          input: [{ type: 'text', text: prompt, text_elements: [] }],
        });

        const done = await turnDonePromise;
        const turnObj = done.turn as { status?: string } | undefined;

        clearTimeout(timer);
        if (!settled) {
          settled = true;
          cleanup();
          resolve({
            threadId,
            title,
            turnStatus: turnObj?.status || 'completed',
            totalTokens,
          });
        }
      } catch (err) {
        clearTimeout(timer);
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    })();
  });
}

/**
 * Queues a zero-token follow-up message into an existing Codex thread.
 */
export function queueMessageToCodexThread(options: {
  threadId: string;
  cwd: string;
  message: string;
  timeoutMs?: number;
}): void {
  const { threadId, cwd, message, timeoutMs = 15000 } = options;
  execFileSync(
    'codex',
    ['queue', '--thread', threadId, '-C', cwd, '--message', message],
    { encoding: 'utf8', timeout: timeoutMs },
  );
}

/**
 * Updates the display title of an existing Codex thread via `codex app-server --stdio`
 * without starting a turn (0 tokens).
 */
export async function renameCodexThread(options: {
  threadId: string;
  title: string;
  timeoutMs?: number;
}): Promise<void> {
  const { threadId, title, timeoutMs = 15000 } = options;

  return new Promise((resolve, reject) => {
    const proc = spawn('codex', ['app-server', '--stdio'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const pending = new Map<
      number,
      { res: (v: unknown) => void; rej: (e: Error) => void }
    >();
    let nextId = 1;
    let stderrBuf = '';
    let settled = false;

    const cleanup = () => {
      try {
        proc.kill();
      } catch {
        // ignore
      }
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    proc.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString();
    });

    const rl = createInterface({ input: proc.stdout });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }

      if (typeof msg.id === 'number' && pending.has(msg.id)) {
        const entry = pending.get(msg.id)!;
        pending.delete(msg.id);
        if (msg.error) {
          entry.rej(new Error(`Codex RPC error: ${JSON.stringify(msg.error)}`));
        } else {
          entry.res(msg.result);
        }
      }
    });

    const call = (method: string, params: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((res, rej) => {
        const id = nextId++;
        pending.set(id, {
          res: (v) => res((v || {}) as Record<string, unknown>),
          rej,
        });
        proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });

    const notify = (method: string, params: Record<string, unknown>) => {
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    };

    proc.on('error', (err) => fail(err));
    proc.on('exit', (code) => {
      if (!settled) {
        fail(
          new Error(
            `codex app-server exited prematurely (code=${code}): ${stderrBuf.slice(0, 300)}`,
          ),
        );
      }
    });

    const timer = setTimeout(() => {
      fail(new Error(`重命名 Codex 窗口超时 (${timeoutMs}ms)`));
    }, timeoutMs);

    (async () => {
      try {
        await call('initialize', {
          clientInfo: { name: 'vscode', title: 'Visual Studio Code', version: '1.0.0' },
          capabilities: null,
        });
        notify('initialized', {});
        await call('thread/name/set', { threadId, name: title });

        clearTimeout(timer);
        if (!settled) {
          settled = true;
          cleanup();
          resolve();
        }
      } catch (err) {
        clearTimeout(timer);
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    })();
  });
}
