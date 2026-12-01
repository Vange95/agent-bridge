#!/usr/bin/env node
import {
  drainPendingAntigravitySyncs,
  getEnvAntigravityRuntime,
  notifyBridgeServerRuntime,
  WorkspaceStore,
} from '@shared-agent/core';

async function drainStdin(timeoutMs = 150): Promise<void> {
  if (process.stdin.isTTY) return;
  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    process.stdin.resume();
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
  });
}

async function main(): Promise<void> {
  await drainStdin();

  const creds = getEnvAntigravityRuntime();
  if (creds) {
    const notified = await notifyBridgeServerRuntime(creds, { timeoutMs: 2500 });
    if (!notified.registered) {
      let store: WorkspaceStore | null = null;
      try {
        store = new WorkspaceStore();
        if (store.listPendingAntigravitySyncs().length > 0) {
          await drainPendingAntigravitySyncs(store, creds);
        }
      } catch {
        // Never block Antigravity lifecycle hook
      } finally {
        try {
          store?.close();
        } catch {
          // ignore
        }
      }
    }
  }

  process.stdout.write('{}\n');
}

main()
  .catch(() => {
    process.stdout.write('{}\n');
  })
  .finally(() => {
    process.exit(0);
  });
