import { randomBytes, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, test } from 'vitest';
import { createApi } from '../apps/api/src/index.js';
import { listenLoopback } from './support/listen.js';
import {
  buildScheduleJobSpec, createOutboxReconciler, createPublishRunner, createSelectionQueueRuntime, createWorker,
  SITE_SCHEDULE_STAGGER_MINUTES, siteScheduleStaggerMinutes, staggerCronExpression,
} from '../apps/worker/src/index.js';
import { createVault, evaluateProfit, executePipeline } from '../packages/core/src/index.js';
import {
  claimSelectionJob, claimSelectionJobByKey, clientConfig, createLeaseManager, listExportReceipts,
  openDatabase, persistSelectionJob, pipelineStore, rescheduleSelectionJob, upsertWorkerHeartbeat,
  zipFileManifest,
} from '../packages/db/src/index.js';
import { ManualExportAdapter, type ListingDraft } from '../packages/adapters/src/index.js';
import {
  assertMediaDiskWatermark, composeWhiteBgAndOverlay, DiskWatermarkError, GeneratedAssets, registry,
} from '../packages/providers/src/index.js';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function readStoredZip(buffer: Buffer) {
  const files = new Map<string, Buffer>();
  let offset = 0;
  while (offset + 30 <= buffer.length && buffer.readUInt32LE(offset) === 0x04034b50) {
    const method = buffer.readUInt16LE(offset + 8);
    expect(method).toBe(0);
    const size = buffer.readUInt32LE(offset + 18);
    const nameLength = buffer.readUInt16LE(offset + 26);
    const extraLength = buffer.readUInt16LE(offset + 28);
    const name = buffer.toString('utf8', offset + 30, offset + 30 + nameLength);
    const start = offset + 30 + nameLength + extraLength;
    files.set(name, buffer.subarray(start, start + size));
    offset = start + size;
  }
  return files;
}

async function start(options: { assets?: GeneratedAssets } = {}) {
  const store = await openDatabase('memory://', createVault(randomBytes(32).toString('hex')));
  const api = createApi(store, options.assets);
  const port = await listenLoopback(api.server);
  const base = 'http://127.0.0.1:' + port;
  return { store, base, close: () => api.close() };
}

test('T48 (a) fenced lease slots enforce caps, per-site exclusion, renewal and reaper keep budget', async () => {
  const store = await openDatabase('memory://', createVault(randomBytes(32).toString('hex')));
  try {
    const sql = readFileSync('packages/db/drizzle/0006_batch_b_part2.sql', 'utf8');
    await store.pg.exec(sql);
    await store.pg.exec(sql);
    const manager = createLeaseManager(store);
    const compose1 = await manager.acquireLease({ leaseKey: 'compose:a', slotKind: 'compose', ownerId: 'w1', ttlMs: 60_000 });
    expect(compose1.acquired).toBe(true);
    if (!compose1.acquired) throw new Error('compose lease missing');
    expect(compose1.fencingToken).toBeGreaterThan(0);
    expect(await manager.acquireLease({ leaseKey: 'compose:b', slotKind: 'compose', ownerId: 'w2', ttlMs: 60_000 }))
      .toMatchObject({ acquired: false, reason: 'slot_cap_reached' });
    expect(await manager.releaseLease({ leaseKey: 'compose:a', ownerId: 'w1', fencingToken: Number(compose1.fencingToken) + 1 }))
      .toEqual({ released: false });
    expect(await manager.releaseLease({ leaseKey: 'compose:a', ownerId: 'w1', fencingToken: compose1.fencingToken }))
      .toEqual({ released: true });
    const compose2 = await manager.acquireLease({ leaseKey: 'compose:a', slotKind: 'compose', ownerId: 'w1', ttlMs: 60_000 });
    expect(compose2.acquired).toBe(true);
    if (compose2.acquired) expect(Number(compose2.fencingToken)).toBeGreaterThan(Number(compose1.fencingToken));
    if (compose2.acquired) await manager.releaseLease({ leaseKey: 'compose:a', ownerId: 'w1', fencingToken: compose2.fencingToken });
    const publish1 = await manager.acquireLease({ leaseKey: 'publish:a', slotKind: 'publish', ownerId: 'w1', ttlMs: 60_000 });
    expect(publish1.acquired).toBe(true);
    expect(await manager.acquireLease({ leaseKey: 'publish:b', slotKind: 'publish', ownerId: 'w2', ttlMs: 60_000 }))
      .toMatchObject({ acquired: false, reason: 'slot_cap_reached' });

    const now = new Date();
    const vn = await manager.acquireLease({ leaseKey: 'selection:VN', slotKind: 'selection', siteCode: 'VN', ownerId: 'owner-a', ttlMs: 60_000, now });
    expect(vn.acquired).toBe(true);
    if (!vn.acquired) throw new Error('selection lease missing');
    expect(await manager.acquireLease({ leaseKey: 'selection:VN', slotKind: 'selection', siteCode: 'VN', ownerId: 'owner-b', ttlMs: 60_000, now }))
      .toMatchObject({ acquired: false, reason: 'lease_held' });
    // Same-owner re-acquisition must be rejected while the existing lease is still active.
    expect(await manager.acquireLease({ leaseKey: 'selection:VN', slotKind: 'selection', siteCode: 'VN', ownerId: 'owner-a', ttlMs: 60_000, now }))
      .toMatchObject({ acquired: false, reason: 'lease_held' });
    expect(await manager.acquireLease({ leaseKey: 'selection:VN:second', slotKind: 'selection', siteCode: 'VN', ownerId: 'owner-b', ttlMs: 60_000, now }))
      .toMatchObject({ acquired: false, reason: 'site_busy' });
    const th = await manager.acquireLease({ leaseKey: 'selection:TH', slotKind: 'selection', siteCode: 'TH', ownerId: 'owner-b', ttlMs: 60_000, now });
    expect(th.acquired).toBe(true);
    if (!th.acquired) throw new Error('TH selection lease missing');
    expect(await manager.acquireLease({ leaseKey: 'selection:MY', slotKind: 'selection', siteCode: 'MY', ownerId: 'owner-c', ttlMs: 60_000, now }))
      .toMatchObject({ acquired: false, reason: 'slot_cap_reached' });
    expect(await manager.renewLease({ leaseKey: 'selection:VN', ownerId: 'owner-a', fencingToken: Number(vn.fencingToken) + 5, ttlMs: 60_000 }))
      .toMatchObject({ renewed: false });
    const renewed = await manager.renewLease({
      leaseKey: 'selection:VN', ownerId: 'owner-a', fencingToken: vn.fencingToken, ttlMs: 120_000,
      now: new Date(now.getTime() + 1000),
    });
    expect(renewed).toMatchObject({ renewed: true });
    if (renewed.renewed) expect(renewed.expiresAt.getTime()).toBeGreaterThan(vn.expiresAt.getTime());
    expect(await manager.releaseLease({ leaseKey: 'selection:TH', ownerId: 'owner-b', fencingToken: th.fencingToken }))
      .toEqual({ released: true });
    expect(await manager.acquireLease({ leaseKey: 'selection:MY', slotKind: 'selection', siteCode: 'MY', ownerId: 'owner-c', ttlMs: 60_000, now }))
      .toMatchObject({ acquired: true });

    await store.pg.query(`INSERT INTO api_cost_ledger
      (idempotency_key, budget_bucket, provider, operation, status, cost_cny, currency, budget_day)
      VALUES ('lease-keep-budget', 'selection', 'image_gen', 'set_image', 'reserved', 0.10, 'CNY',
        (now() AT TIME ZONE 'Asia/Shanghai')::date)`);
    await store.pg.exec("UPDATE job_leases SET expires_at = now() - interval '1 second' WHERE lease_key='selection:VN'");
    const reaped = await manager.reapExpiredLeases({ now: new Date() });
    expect(reaped.leaseKeys).toContain('selection:VN');
    expect(reaped.reaped).toBeGreaterThanOrEqual(1);
    const ledger = await store.pg.query<{ status: string }>(
      "SELECT status FROM api_cost_ledger WHERE idempotency_key='lease-keep-budget'");
    expect(ledger.rows[0]?.status).toBe('reserved');
    expect(await manager.acquireLease({ leaseKey: 'selection:VN', slotKind: 'selection', siteCode: 'VN', ownerId: 'owner-new', ttlMs: 60_000 }))
      .toMatchObject({ acquired: true });

    await store.pg.query("SELECT setval('job_leases_fencing_seq', 9007199254740992::bigint, true)");
    const huge = await manager.acquireLease({ leaseKey: 'compose:huge-token', slotKind: 'compose', ownerId: 'w-huge', ttlMs: 60_000 });
    expect(huge.acquired).toBe(true);
    if (!huge.acquired) throw new Error('huge token lease missing');
    expect(String(huge.fencingToken)).toBe('9007199254740993');
    expect(await manager.renewLease({ leaseKey: 'compose:huge-token', ownerId: 'w-huge', fencingToken: huge.fencingToken, ttlMs: 60_000 }))
      .toMatchObject({ renewed: true });
    expect(await manager.releaseLease({ leaseKey: 'compose:huge-token', ownerId: 'w-huge', fencingToken: huge.fencingToken }))
      .toEqual({ released: true });
  } finally { await store.close(); }
}, 30000);

test('T48 (a2) manual API and scheduled worker share the same selection:<site> lease', async () => {
  const previous = process.env.DISABLE_BULLMQ;
  process.env.DISABLE_BULLMQ = 'true';
  const { store, base, close } = await start();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const runtime = createSelectionQueueRuntime({
    store, redisUrl: null, logger: () => {},
    runner: { async run() { entered(); await gate; return { id: 'scheduled-vn' }; } },
  });
  try {
    const scheduled = runtime.runScheduled('manual', 'VN');
    await started;
    const blocked = await fetch(base + '/api/pipeline/runs', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ siteCode: 'VN', triggerMode: 'sandbox', maxProducts: 1 }),
    });
    expect(blocked.status).toBe(409);
    release();
    expect(await scheduled).toMatchObject({ skipped: false, runId: 'scheduled-vn' });
    const allowed = await fetch(base + '/api/pipeline/runs', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ siteCode: 'VN', triggerMode: 'sandbox', maxProducts: 1 }),
    });
    expect(allowed.status).toBe(201);
  } finally {
    release();
    await runtime.close();
    await close();
    if (previous === undefined) delete process.env.DISABLE_BULLMQ; else process.env.DISABLE_BULLMQ = previous;
  }
}, 45000);

test('T48 (b) outbox reconciler picks DB queue without Redis, heartbeats and reaps leases', async () => {
  const prevEmbedded = process.env.RUN_EMBEDDED_WORKER;
  const prevRedis = process.env.REDIS_URL;
  const prevDisable = process.env.DISABLE_BULLMQ;
  process.env.RUN_EMBEDDED_WORKER = 'false';
  delete process.env.REDIS_URL;
  process.env.DISABLE_BULLMQ = 'true';
  const { store, base, close } = await start();
  try {
    const res = await fetch(base + '/api/pipeline/runs?async=1', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ siteCode: 'VN', triggerMode: 'sandbox', maxProducts: 1 }),
    });
    expect(res.status).toBe(202);
    const body = await res.json() as { queued: boolean; jobKey: string; run: { status: string } };
    expect(body).toMatchObject({ queued: true, run: { status: 'running' } });
    expect(body.jobKey).toEqual(expect.any(String));
    const pending = await store.pg.query<{ event_type: string; published_at: Date | null; payload: Record<string, unknown> }>(
      "SELECT event_type, published_at, payload FROM outbox_events WHERE event_type='selection.requested'");
    expect(pending.rows).toHaveLength(1);
    expect(pending.rows[0]?.published_at).toBeNull();
    expect(pending.rows[0]?.payload).toMatchObject({ siteCode: 'VN', maxProducts: 1, triggerMode: 'sandbox' });
    const manager = createLeaseManager(store);
    await manager.acquireLease({
      leaseKey: 'compose:reap-me', slotKind: 'compose', ownerId: 'gone', ttlMs: 1000,
      now: new Date(Date.now() - 5000),
    });
    const jobs: { siteCode?: string; maxProducts?: number; triggerMode?: string; jobKey?: string; requested?: boolean }[] = [];
    const reconciler = createOutboxReconciler({
      store, workerId: 'test-worker', logger: () => {}, intervalMs: 60_000,
      runner: { async run(job) { jobs.push(job); return { id: 'outbox-run-1' }; } },
    });
    const report = await reconciler.runOnce();
    expect(report).toMatchObject({ heartbeated: true, processedJobs: 1, failedJobs: 0, pendingJobs: 1 });
    expect(report.reapedLeases).toBeGreaterThanOrEqual(1);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ siteCode: 'VN', maxProducts: 1, triggerMode: 'sandbox', requested: true });
    expect(jobs[0]?.jobKey).toBe(body.jobKey);
    const done = await store.pg.query<{ published_at: Date | null }>(
      "SELECT published_at FROM outbox_events WHERE event_type='selection.requested'");
    expect(done.rows[0]?.published_at).not.toBeNull();
    const heartbeat = await store.pg.query<{ worker_id: string; role: string }>(
      "SELECT worker_id, role FROM worker_heartbeats WHERE worker_id='test-worker'");
    expect(heartbeat.rows[0]).toEqual({ worker_id: 'test-worker', role: 'worker' });
    const again = await reconciler.runOnce();
    expect(again).toMatchObject({ processedJobs: 0, failedJobs: 0, pendingJobs: 0 });
  } finally {
    await close();
    if (prevEmbedded === undefined) delete process.env.RUN_EMBEDDED_WORKER; else process.env.RUN_EMBEDDED_WORKER = prevEmbedded;
    if (prevRedis === undefined) delete process.env.REDIS_URL; else process.env.REDIS_URL = prevRedis;
    if (prevDisable === undefined) delete process.env.DISABLE_BULLMQ; else process.env.DISABLE_BULLMQ = prevDisable;
  }
}, 30000);

test('T48 (c) deterministic 5-site schedule stagger offsets', () => {
  expect(SITE_SCHEDULE_STAGGER_MINUTES).toEqual({ VN: 0, TH: 6, MY: 12, PH: 18, SG: 24 });
  for (const [siteCode, offset] of Object.entries(SITE_SCHEDULE_STAGGER_MINUTES)) {
    expect(siteScheduleStaggerMinutes(siteCode)).toBe(offset);
    const spec = buildScheduleJobSpec({
      siteCode, cronExpr: '0 8 * * *', timezone: 'Asia/Shanghai', maxProducts: 5, dailyBudgetCny: 20, triggerMode: 'auto',
    });
    expect(spec.repeat.pattern).toBe(offset + ' 8 * * *');
    expect(buildScheduleJobSpec({
      siteCode, cronExpr: '0 8 * * *', timezone: 'Asia/Shanghai', maxProducts: 5, dailyBudgetCny: 20, triggerMode: 'auto',
    }).repeat.pattern).toBe(spec.repeat.pattern);
  }
  expect(staggerCronExpression('*/15 9 * * *', 'TH')).toBe('6,21,36,51 9 * * *');
  expect(staggerCronExpression('0 8 * * *', 'VN')).toBe('0 8 * * *');
});

test('T48 (d) streaming ZIP export has valid contents and commits receipt before bytes stream', async () => {
  const dir = await mkdtemp(resolve('tests', '.batch-b2-assets-'));
  const realAssets = new GeneratedAssets(join(dir, 'generated-assets'));
  const assetUrl = await realAssets.save(Buffer.from(PNG, 'base64'), 'main');
  let readCalls = 0;
  let receiptsDuringImageRead: number | undefined;
  const store = await openDatabase('memory://', createVault(randomBytes(32).toString('hex')));
  const trackingAssets = {
    async read(filename: string) {
      readCalls++;
      if (readCalls === 1) {
        const counts = await store.pg.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM export_receipts WHERE product_id=1');
        receiptsDuringImageRead = counts.rows[0]?.n;
      }
      return realAssets.read(filename);
    },
    saveNamed: (filename: string, bytes: Buffer) => realAssets.saveNamed(filename, bytes),
  };
  const server = createApi(store, trackingAssets);
  try {
    await createWorker(store).run({ triggerMode: 'sandbox', maxProducts: 1 });
    const port = await listenLoopback(server.server);
    const base = 'http://127.0.0.1:' + port;
    const review = await fetch(base + '/api/products/1/review', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'approve', note: 'T48 stream', confirmFallbackImage: true }),
    });
    expect(review.status).toBe(200);
    await store.pg.query("UPDATE media_assets SET storage_url=$1, status='reviewed', reviewed_by='tester', reviewed_at=now() WHERE product_id=1", [assetUrl]);
    await store.pg.exec("UPDATE products SET risk_flags = array_remove(risk_flags, 'image_fallback') WHERE id=1");
    const res = await fetch(base + '/api/products/1/export?format=zip', { method: 'POST' });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/zip');
    const bytes = Buffer.from(await res.arrayBuffer());
    expect(bytes.readUInt32LE(0)).toBe(0x04034b50);
    const manifest = zipFileManifest(bytes);
    expect(manifest.map(entry => entry.path)).toEqual(expect.arrayContaining([
      'manifest.json', 'listing.csv', 'profit-sheet.csv', 'profit-sheet.json', 'images/01.png',
    ]));
    expect(readCalls).toBe(1);
    expect(receiptsDuringImageRead).toBe(0);
    const receipts = await listExportReceipts(store, { productId: 1 });
    expect(receipts.items).toHaveLength(1);
    expect(receipts.items[0]).toMatchObject({
      exportHash: createHash('sha256').update(bytes).digest('hex'),
      zipSizeBytes: bytes.length,
      fileManifest: manifest,
    });
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 60000);

test('T48 (e) health live/ready 200 and 503 degraded with structured checks', async () => {
  const prevEmbedded = process.env.RUN_EMBEDDED_WORKER;
  const prevRedis = process.env.REDIS_URL;
  const prevTimeout = process.env.REDIS_HEALTH_TIMEOUT_MS;
  delete process.env.RUN_EMBEDDED_WORKER;
  delete process.env.REDIS_URL;
  const { store, base, close } = await start();
  try {
    let res = await fetch(base + '/api/health/live');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, status: 'live', service: 'selection-api' });
    res = await fetch(base + '/api/health/ready');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      ok: true, status: 'ready', checks: { postgres: { ok: true }, redis: { ok: true, skipped: true }, worker: { ok: true, skipped: true } },
    });
    res = await fetch(base + '/api/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, service: 'selection-api', site: 'VN', currency: 'VND', locale: 'vi' });

    process.env.RUN_EMBEDDED_WORKER = '0';
    res = await fetch(base + '/api/health/ready');
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({
      ok: false, status: 'degraded', checks: { postgres: { ok: true }, worker: { ok: false, error: 'no_worker_heartbeat' } },
    });
    process.env.RUN_EMBEDDED_WORKER = 'false';
    res = await fetch(base + '/api/health/ready');
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({
      ok: false, status: 'degraded', checks: { postgres: { ok: true }, worker: { ok: false, error: 'no_worker_heartbeat' } },
    });
    await upsertWorkerHeartbeat(store, { workerId: 'ready-worker', role: 'worker', at: new Date() });
    res = await fetch(base + '/api/health/ready');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, status: 'ready', checks: { worker: { ok: true, workerId: 'ready-worker' } } });
    await store.pg.exec("UPDATE worker_heartbeats SET last_seen_at = now() - interval '10 minutes' WHERE worker_id='ready-worker'");
    res = await fetch(base + '/api/health/ready');
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ checks: { worker: { ok: false, error: 'worker_heartbeat_stale' } } });
    await upsertWorkerHeartbeat(store, { workerId: 'ready-worker', role: 'worker', at: new Date() });
    process.env.REDIS_URL = 'redis://127.0.0.1:1';
    process.env.REDIS_HEALTH_TIMEOUT_MS = '200';
    res = await fetch(base + '/api/health/ready');
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, checks: { redis: { ok: false } } });
  } finally {
    await close();
    if (prevEmbedded === undefined) delete process.env.RUN_EMBEDDED_WORKER; else process.env.RUN_EMBEDDED_WORKER = prevEmbedded;
    if (prevRedis === undefined) delete process.env.REDIS_URL; else process.env.REDIS_URL = prevRedis;
    if (prevTimeout === undefined) delete process.env.REDIS_HEALTH_TIMEOUT_MS; else process.env.REDIS_HEALTH_TIMEOUT_MS = prevTimeout;
  }
}, 30000);

test('T48 (f) disk watermark fails fast with typed disk_watermark_exceeded', async () => {
  const dir = await mkdtemp(resolve('tests', '.batch-b2-disk-'));
  const prevMin = process.env.MEDIA_MIN_FREE_MB;
  const store = await openDatabase('memory://', createVault(randomBytes(32).toString('hex')));
  try {
    const png = Buffer.from(PNG, 'base64');
    expect(() => assertMediaDiskWatermark(dir, { minFreeMb: 99_999_999 })).toThrow(DiskWatermarkError);
    expect(() => assertMediaDiskWatermark(dir, {
      minFreeMb: 1,
      statfsSync: (() => { throw new Error('statfs unavailable'); }) as never,
    })).toThrow(DiskWatermarkError);
    expect(() => assertMediaDiskWatermark(dir, {
      minFreeMb: 1,
      statfsSync: (() => ({ bavail: Number.NaN, bsize: 4096 })) as never,
    })).toThrow(DiskWatermarkError);
    process.env.MEDIA_MIN_FREE_MB = '99999999';
    const assets = new GeneratedAssets(join(dir, 'generated-assets'));
    await expect(assets.save(png, 'main')).rejects.toMatchObject({ code: 'disk_watermark_exceeded' });
    await expect(composeWhiteBgAndOverlay(png)).rejects.toMatchObject({ code: 'disk_watermark_exceeded' });
    await expect(createWorker(store).run({ triggerMode: 'sandbox', maxProducts: 1 }))
      .rejects.toMatchObject({ code: 'disk_watermark_exceeded' });
    process.env.MEDIA_MIN_FREE_MB = '0';
    await expect(assets.save(png, 'main')).resolves.toMatch(/^\/api\/assets\//);
  } finally {
    await store.close();
    if (prevMin === undefined) delete process.env.MEDIA_MIN_FREE_MB; else process.env.MEDIA_MIN_FREE_MB = prevMin;
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);

test('T48 (g) live image_gen failure never falls back to mock placeholder', async () => {
  const store = await openDatabase('memory://', createVault(randomBytes(32).toString('hex')));
  try {
    await store.pg.exec("UPDATE provider_configs SET mode='live' WHERE id='image_gen'");
    const configs = (await store.configs()).map(row => clientConfig(row, store.vault));
    const live = registry(configs);
    expect(live.services.imageFallback).toBeUndefined();
    const sandbox = registry((await store.configs()).map(row => clientConfig(row, store.vault, true)));
    expect(typeof sandbox.services.imageFallback).toBe('function');
    expect(sandbox.services.imageFallback?.('/api/mock-assets/vn-1.svg', 'main')).toMatch(/^\/api\/mock-assets\//);
    live.services.fx = async () => ({ rate: '0.0002812345', source: 'fx_auto', verified: true });
    live.services.image = async () => { throw Object.assign(new Error('live image failed'), { kind: 'validation' }); };
    live.services.composeMedia = undefined;
    const run = await executePipeline({ siteCode: 'VN', maxProducts: 1, dailyBudgetCny: 50, triggerMode: 'auto' },
      live.services, pipelineStore(store));
    expect(run.summary).toMatchObject({ ready: 0, mediaAssets: 0 });
    expect(run.logs.some(log => log.message.includes('生图或保存失败'))).toBe(false);
    const rows = await store.pg.query<{ risk_flags: string[]; media_count: number }>(`
      SELECT p.risk_flags, (SELECT count(*)::int FROM media_assets m WHERE m.product_id=p.id) AS media_count
      FROM products p ORDER BY p.id LIMIT 1`);
    expect(rows.rows[0]?.risk_flags).toContain('evidence_media_failed');
    expect(rows.rows[0]?.risk_flags).not.toContain('image_fallback');
    expect(rows.rows[0]?.media_count).toBe(0);
    const fallbackAssets = await store.pg.query<{ storage_url: string | null }>(
      "SELECT storage_url FROM media_assets WHERE storage_url LIKE '/api/mock-assets/%'");
    expect(fallbackAssets.rows).toEqual([]);
  } finally { await store.close(); }
}, 30000);

test('T48 (h) docker-compose structural verification for 2C2G runtime hardening', () => {
  const compose = readFileSync('docker-compose.yml', 'utf8');
  const servicesBlock = compose.split(/^services:\s*$/m)[1]?.split(/^volumes:\s*$/m)[0] ?? '';
  const names = [...servicesBlock.matchAll(/^  ([a-z][a-z0-9_-]*):\s*$/gm)].map(match => match[1]);
  expect(names).toEqual(['postgres', 'redis', 'migrate', 'api', 'worker', 'web']);
  const block = (name: string) => {
    const index = servicesBlock.indexOf('  ' + name + ':');
    if (index < 0) throw new Error('missing service ' + name);
    const next = servicesBlock.slice(index + name.length + 4).search(/^  [a-z][a-z0-9_-]*:\s*$/m);
    return next < 0 ? servicesBlock.slice(index) : servicesBlock.slice(index, index + name.length + 4 + next);
  };
  expect(block('postgres')).toMatch(/mem_limit:\s*384m/);
  expect(block('postgres')).toMatch(/oom_score_adj:\s*-300/);
  expect(block('redis')).toMatch(/mem_limit:\s*96m/);
  expect(block('redis')).toMatch(/oom_score_adj:\s*-200/);
  expect(block('redis')).toContain('--maxmemory 64mb');
  expect(block('redis')).toContain('--maxmemory-policy noeviction');
  expect(block('redis')).toContain('--appendonly yes');
  expect(block('redis')).toContain('--appendfsync everysec');
  expect(block('api')).toMatch(/mem_limit:\s*256m/);
  expect(block('api')).toContain('NODE_OPTIONS: "--max-old-space-size=192"');
  expect(block('api')).toContain('RUN_EMBEDDED_WORKER: "false"');
  expect(block('api')).toContain('AUTH_REQUIRED: "${AUTH_REQUIRED:-true}"');
  expect(block('api')).toContain('TRUST_PROXY: "${TRUST_PROXY:-true}"');
  expect(block('api')).toContain('/api/health/ready');
  expect(block('worker')).toContain('image: selection-vn-app:local');
  expect(block('worker')).toContain('"apps/worker/dist/main.js"');
  expect(block('worker')).toMatch(/mem_limit:\s*384m/);
  expect(block('worker')).toContain('NODE_OPTIONS: "--max-old-space-size=256"');
  expect(block('worker')).toContain('VIPS_CONCURRENCY: "1"');
  expect(block('worker')).toContain('MALLOC_ARENA_MAX: "2"');
  expect(block('worker')).toContain('appdata:/app/data:rw');
  expect(block('worker')).toMatch(/healthcheck:/);
  expect(block('web')).toMatch(/mem_limit:\s*64m/);
  expect(block('web')).toContain('NODE_OPTIONS: "--max-old-space-size=48"');
  expect(compose).toContain('driver: json-file');
  expect(compose).toContain('max-size: "10m"');
  expect(compose).toContain('max-file: "3"');
  expect(compose.match(/logging:\s*\*default-logging/g)?.length).toBe(6);
});

test('T48 (i) outbox claim recovery, poison quarantine, duplicate prevention and contention retry', async () => {
  const store = await openDatabase('memory://', createVault(randomBytes(32).toString('hex')));
  try {
    await store.pg.query(`INSERT INTO outbox_events (aggregate_type, aggregate_id, event_type, payload, dedupe_key, available_at)
      VALUES ('selection', 0, 'selection.requested', '{"bad":true}'::jsonb, 'poison-before-valid', now() - interval '1 minute')`);
    const crashed = await persistSelectionJob(store, { siteCode: 'TH', maxProducts: 1, triggerMode: 'sandbox' });
    const crashedClaim = await claimSelectionJob(store, crashed.id, new Date(), {
      ownerId: 'crashed-worker', claimTtlMs: 60_000,
    });
    expect(crashedClaim).not.toBeNull();
    const claimedRow = await store.pg.query<{ published_at: Date | null; claimed_by: string | null }>(
      'SELECT published_at, claimed_by FROM outbox_events WHERE id=$1', [crashed.id]);
    expect(claimedRow.rows[0]).toEqual({ published_at: null, claimed_by: 'crashed-worker' });
    // Simulate process death after claim: claim expires but published_at stays NULL.
    await store.pg.query("UPDATE outbox_events SET claim_expires_at = now() - interval '1 second' WHERE id=$1", [crashed.id]);

    const contended = await persistSelectionJob(store, { siteCode: 'VN', maxProducts: 1, triggerMode: 'sandbox' });
    const firstClaim = await claimSelectionJobByKey(store, contended.jobKey, {
      ownerId: 'bullmq-worker-1', claimTtlMs: 60_000,
    });
    expect(firstClaim?.id).toBe(contended.id);
    expect(await claimSelectionJobByKey(store, contended.jobKey, {
      ownerId: 'bullmq-worker-2', claimTtlMs: 60_000,
    })).toBeNull();
    await rescheduleSelectionJob(store, contended.id, 'prep-test', 1000, new Date(), firstClaim!.claimedBy);
    await store.pg.query('UPDATE outbox_events SET available_at=now() WHERE id=$1', [contended.id]);

    const manager = createLeaseManager(store);
    const held = await manager.acquireLease({
      leaseKey: 'selection:VN', slotKind: 'selection', siteCode: 'VN', ownerId: 'holder', ttlMs: 60_000,
    });
    expect(held.acquired).toBe(true);
    if (!held.acquired) throw new Error('holder lease missing');
    const jobs: { siteCode: string }[] = [];
    const reconciler = createOutboxReconciler({
      store, workerId: 'claim-regression', logger: () => {}, intervalMs: 60_000,
      runner: { async run(job) { jobs.push(job); return { id: 'claim-' + job.siteCode }; } },
    });
    const first = await reconciler.runOnce();
    expect(first.processedJobs).toBe(1);
    expect(jobs.map(job => job.siteCode)).toEqual(['TH']);
    const poison = await store.pg.query<{ quarantined_at: Date | null }>(
      "SELECT quarantined_at FROM outbox_events WHERE dedupe_key='poison-before-valid'");
    expect(poison.rows[0]?.quarantined_at).not.toBeNull();
    const crashedDone = await store.pg.query<{ published_at: Date | null; claimed_by: string | null }>(
      'SELECT published_at, claimed_by FROM outbox_events WHERE id=$1', [crashed.id]);
    expect(crashedDone.rows[0]?.published_at).not.toBeNull();
    expect(crashedDone.rows[0]?.claimed_by).toBeNull();

    const waiting = await store.pg.query<{ published_at: Date | null; claimed_by: string | null;
      available_in_future: boolean }>(
      `SELECT published_at, claimed_by, available_at > now() AS available_in_future
       FROM outbox_events WHERE id=$1`, [contended.id]);
    expect(waiting.rows[0]).toEqual({ published_at: null, claimed_by: null, available_in_future: true });

    await manager.releaseLease({ leaseKey: 'selection:VN', ownerId: 'holder', fencingToken: held.fencingToken });
    await store.pg.query('UPDATE outbox_events SET available_at=now() WHERE id=$1', [contended.id]);
    const second = await reconciler.runOnce();
    expect(second.processedJobs).toBe(1);
    expect(jobs.map(job => job.siteCode)).toEqual(['TH', 'VN']);
    const done = await store.pg.query<{ published_at: Date | null }>(
      'SELECT published_at FROM outbox_events WHERE id=$1', [contended.id]);
    expect(done.rows[0]?.published_at).not.toBeNull();
  } finally { await store.close(); }
}, 45000);

test('T48 (j) TRUST_PROXY=true uses rightmost proxy-appended XFF for login lockout', async () => {
  const previous = process.env.TRUST_PROXY;
  process.env.TRUST_PROXY = 'true';
  const { base, close } = await start();
  try {
    let res = await fetch(base + '/api/auth/setup', { method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'boss', displayName: 'Boss', password: 'Boss-Pass-2026' }) });
    expect(res.status).toBe(201);
    const setup = await res.json() as { csrfToken: string };
    const setCookies = typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean) as string[];
    const cookie = setCookies[0]!.split(';')[0]!;
    res = await fetch(base + '/api/users', { method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': setup.csrfToken },
      body: JSON.stringify({ username: 'xff_user', displayName: 'XFF User', password: 'Xff-Pass-2026', role: 'operator' }) });
    expect(res.status).toBe(201);
    for (let i = 0; i < 10; i++) {
      res = await fetch(base + '/api/auth/login', { method: 'POST',
        headers: { 'Content-Type': 'application/json',
          'X-Forwarded-For': '203.0.113.' + (i + 1) + ', 198.51.100.77' },
        body: JSON.stringify({ username: 'xff_user', password: 'Wrong-Pass-2026' }) });
      expect(res.status).toBe(401);
    }
    res = await fetch(base + '/api/auth/login', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '192.0.2.99, 198.51.100.77' },
      body: JSON.stringify({ username: 'xff_user', password: 'Xff-Pass-2026' }) });
    expect(res.status).toBe(429);
  } finally {
    await close();
    if (previous === undefined) delete process.env.TRUST_PROXY; else process.env.TRUST_PROXY = previous;
  }
}, 45000);

test('T48 (k) ZIP export rasterizes trusted mock SVG and records fee flags in profit-sheet.csv', async () => {
  const png = Buffer.from(PNG, 'base64');
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2 2"><rect width="2" height="2" fill="#fff"/></svg>');
  const draft: ListingDraft = {
    productId: 8, evaluationId: 10, siteCode: 'VN', locale: 'vi', title: 'Đèn LED', description: 'Mô tả',
    categoryId: 'lamp', attributes: { a: 1 }, weightKg: 0.5, lengthCm: 10, widthCm: 10, heightCm: 10,
    skus: [{ skuCode: 'VN-8', specSignature: 'default', price: 200000, currency: 'VND', stock: 1,
      imagePaths: ['/api/mock-assets/vn-1.svg', '/api/assets/real.png'] }],
  };
  const parcel = { weightSource: 'packed_measured', packedWeightKg: '0.5', lengthCm: '10', widthCm: '10', heightCm: '10' } as const;
  const profit = evaluateProfit({
    currency: 'VND', salePrice: '200000', fxToCny: '0.00028', fxStatus: 'unverified',
    purchaseCny: '12.50', domesticShippingCny: '1.20', parcel,
    rules: [
      { type: 'commission', id: '1', rate: '0.14', verifiedStatus: 'unverified' },
      { type: 'transaction_fee', id: '2', rate: '0.02', verifiedStatus: 'unverified' },
      { type: 'shipping_rate_card', id: '3', amountCny: '16.40', verifiedStatus: 'unverified' },
    ],
  });
  const pack = new ManualExportAdapter({ productId: 8, evaluationId: 10, siteCode: 'VN', profit }).exportPack(draft);
  const archive = await pack.zip(async url => url.endsWith('.svg')
    ? { bytes: svg, extension: 'svg', trustedSvg: true }
    : { bytes: png, extension: 'png' });
  const files = readStoredZip(archive);
  expect([...files.keys()].some(name => name.endsWith('.svg'))).toBe(false);
  const imageNames = [...files.keys()].filter(name => name.startsWith('images/'));
  expect(imageNames).toEqual(['images/01.png', 'images/02.png']);
  for (const name of imageNames) {
    const bytes = files.get(name)!;
    expect(bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))).toBe(true);
    expect(bytes.includes(Buffer.from('<svg'))).toBe(false);
  }
  expect([...files.values()].some(bytes => bytes.includes(Buffer.from('<svg')))).toBe(false);
  const sheet = files.get('profit-sheet.csv')!.toString('utf8');
  expect(sheet.split('\r\n')[0]).toContain('feeUnverified,fee_unverified,feeWarning');
  expect(sheet).toContain('费率待核实');
  expect(sheet).toContain('true,true');
});

test('T48 (l) standalone publish runner processes queued publish_jobs under the publish slot cap', async () => {
  const { store, base, close } = await start();
  try {
    await createWorker(store).run({ triggerMode: 'sandbox', maxProducts: 1 });
    let res = await fetch(base + '/api/products/1/review', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'approve', note: 'publish runner', confirmFallbackImage: true }),
    });
    expect(res.status, await res.text()).toBe(200);
    await store.pg.query(`UPDATE supplier_quotes SET dropship_ok=true,
      raw_payload = raw_payload || '{"matchStatus":"match","dispatchHours":12,"dropshipOk":true}'::jsonb
      WHERE product_id=1`);
    const evaluation = await store.pg.query<{ id: string; version: number }>(
      'SELECT id::text AS id, version::int AS version FROM profit_evaluations WHERE product_id=1 ORDER BY version DESC LIMIT 1');
    const shop = await store.pg.query<{ id: string }>(`INSERT INTO shop_accounts
      (platform, site_code, shop_ref, shop_name, listing_tier, status, currency, tenant_key)
      VALUES ('tiktok_shop','VN','tiktok-vn-runner-test','越南站模拟店','non_mall','active','VND','default')
      RETURNING id::text AS id`);
    const shopId = Number(shop.rows[0]!.id);
    const evaluationId = Number(evaluation.rows[0]!.id);
    const version = evaluation.rows[0]!.version;
    const key = `tiktok_shop:VN:sandbox:shop:${shopId}:product:1:v${version}`;
    const inserted = await store.pg.query<{ id: string }>(`INSERT INTO publish_jobs
      (shop_account_id, adapter, job_type, idempotency_key, request_payload, status)
      VALUES ($1,'tiktok_shop','publish',$2,$3::jsonb,'queued') RETURNING id::text AS id`,
    [shopId, key, JSON.stringify({ productId: 1, siteCode: 'VN', shopAccountId: shopId,
      mode: 'sandbox', evaluationId, evaluationVersion: version, triggeredBy: 'tester' })]);
    const jobId = Number(inserted.rows[0]!.id);
    const manager = createLeaseManager(store);
    const blocker = await manager.acquireLease({
      leaseKey: 'publish:blocker', slotKind: 'publish', ownerId: 'blocker', ttlMs: 60_000,
    });
    expect(blocker.acquired).toBe(true);
    if (!blocker.acquired) throw new Error('publish blocker missing');
    const reconciler = createOutboxReconciler({
      store, workerId: 'publish-test', logger: () => {}, intervalMs: 60_000,
      runner: { async run() { return { id: 'unused' }; } },
      publishRunner: createPublishRunner(store, { workerId: 'publish-test' }),
    });
    await reconciler.runOnce();
    let row = await store.pg.query<{ status: string }>('SELECT status FROM publish_jobs WHERE id=$1', [jobId]);
    expect(row.rows[0]?.status).toBe('queued');
    await manager.releaseLease({ leaseKey: 'publish:blocker', ownerId: 'blocker', fencingToken: blocker.fencingToken });
    await reconciler.runOnce();
    row = await store.pg.query<{ status: string; error_class: string | null; last_error: unknown }>(
      'SELECT status, error_class, last_error FROM publish_jobs WHERE id=$1', [jobId]);
    expect(row.rows[0]?.status, JSON.stringify(row.rows[0])).toBe('succeeded');
  } finally { await close(); }
}, 60000);
