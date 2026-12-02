#!/usr/bin/env node
import {
  drainPendingAntigravitySyncs,
  getEnvAntigravityRuntime,
  notifyBridgeServerRuntime,
  WorkspaceStore,
} from '@shared-agent/core';

const BRIDGE_HOST = process.env.HOST || '127.0.0.1';
const BRIDGE_PORT = Number(process.env.PORT || 3847);
const POLL_INTERVAL_MS = 5000;

let ticking = false;

async function checkBridgeConnected(): Promise<{
  reachable: boolean;
  connected: boolean;
  pendingCount: number;
}> {
  try {
    const res = await fetch(`http://${BRIDGE_HOST}:${BRIDGE_PORT}/api/antigravity/status`, {
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return { reachable: true, connected: false, pendingCount: 0 };
    const data = (await res.json()) as { connected?: boolean; pendingCount?: number };
    return {
      reachable: true,
      connected: Boolean(data.connected),
      pendingCount: typeof data.pendingCount === 'number' ? data.pendingCount : 0,
    };
  } catch {
    return { reachable: false, connected: false, pendingCount: 0 };
  }
}

async function tick(): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    const creds = getEnvAntigravityRuntime();
    if (!creds) return;

    const status = await checkBridgeConnected();
    if (status.reachable) {
      if (!status.connected || status.pendingCount > 0) {
        await notifyBridgeServerRuntime(creds, {
          host: BRIDGE_HOST,
          port: BRIDGE_PORT,
          timeoutMs: 2500,
        });
      }
      return;
    }

    // Fallback when Agent Bridge web server is not running: drain any pending queue directly
    let store: WorkspaceStore | null = null;
    try {
      store = new WorkspaceStore();
      if (store.listPendingAntigravitySyncs().length > 0) {
        await drainPendingAntigravitySyncs(store, creds);
      }
    } finally {
      try {
        store?.close();
      } catch {
        // ignore
      }
    }
  } catch {
    // Keep sidecar alive on transient errors
  } finally {
    ticking = false;
  }
}

void tick();
const timer = setInterval(() => {
  void tick();
}, POLL_INTERVAL_MS);

const shutdown = () => {
  clearInterval(timer);
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
