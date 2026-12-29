import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '@selection/db';
import { createWorker } from './index.js';
import { createSelectionQueueRuntime } from './queue.js';
import { createOutboxReconciler, createPublishRunner } from './reconciler.js';

const store = await openDatabase();
const worker = createWorker(store);
const workerId = process.env.WORKER_ID?.trim() || ('worker-' + process.pid);
const runtime = createSelectionQueueRuntime({ store, runner: worker });
const publishRunner = createPublishRunner(store, { workerId });
const heartbeatIntervalMsRaw = Number(process.env.WORKER_HEARTBEAT_INTERVAL_MS?.trim());
const heartbeatIntervalMs = Number.isFinite(heartbeatIntervalMsRaw) && heartbeatIntervalMsRaw >= 1000
  ? Math.floor(heartbeatIntervalMsRaw) : 15_000;
const healthFile = process.env.WORKER_HEALTH_FILE?.trim() || join(tmpdir(), 'selection-worker-health');

let closing = false;
let shutdownPromise: Promise<void> | undefined;

async function writeHealth() {
  await writeFile(healthFile, new Date().toISOString(), 'utf8').catch(() => undefined);
}

const reconciler = createOutboxReconciler({
  store, runner: worker, workerId, publishRunner,
  heartbeatIntervalMs,
  onHeartbeat: writeHealth,
});

function shutdown() {
  if (shutdownPromise) return shutdownPromise;
  closing = true;
  // Mark both admission paths closed before waiting for already-running jobs to drain.
  shutdownPromise = (async () => {
    try {
      await Promise.allSettled([reconciler.stop(), runtime.close()]);
      await worker.drain();
    } finally {
      await store.close().catch(() => undefined);
    }
  })();
  return shutdownPromise;
}

process.once('SIGINT', () => { void shutdown(); });
process.once('SIGTERM', () => { void shutdown(); });

async function boot() {
  await writeHealth();
  if (closing) return;
  await runtime.initialize();
  if (closing) return;
  reconciler.start();
  if (closing) { await reconciler.stop(); return; }
  console.log('selection-worker 已启动');
}

try {
  await boot();
  if (closing) await shutdown();
} catch (error) {
  console.error('selection-worker 启动失败：' + (error instanceof Error ? error.message : '未知错误'));
  await shutdown().catch(() => undefined);
  process.exitCode = 1;
}
