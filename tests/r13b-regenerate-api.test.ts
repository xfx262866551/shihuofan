import dns from 'node:dns/promises';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect, test, vi } from 'vitest';
import { createApi } from '../apps/api/src/index.js';
import { createWorker } from '../apps/worker/src/index.js';
import { createVault } from '../packages/core/src/index.js';
import {
  acquireLease, openDatabase, productDetail, releaseLease,
} from '../packages/db/src/index.js';
import { GeneratedAssets } from '../packages/providers/src/index.js';
import { listenLoopback } from './support/listen.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

interface CallOptions { method?: string; body?: unknown; cookie?: string; csrf?: string | null }
interface CallResult { status: number; body: any; text: string; cookie: string | null }
function cookieFrom(header: string | null) {
  if (!header) return null;
  const matched = header.match(/selection_session=([^;]*)/);
  return matched && matched[1] ? 'selection_session=' + matched[1] : null;
}

async function startAuth() {
  const store = await openDatabase('memory://', createVault(randomBytes(32).toString('base64')));
  const api = createApi(store, undefined, { authRequired: true });
  const port = await listenLoopback(api.server);
  const base = 'http://127.0.0.1:' + port;
  const csrfTokens = new Map<string, string>();
  async function request(path: string, opts: CallOptions = {}): Promise<CallResult> {
    const headers: Record<string, string> = {};
    if (opts.cookie) headers.Cookie = opts.cookie;
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    if (opts.cookie && opts.method && opts.method !== 'GET') {
      const csrf = opts.csrf === null ? undefined : opts.csrf ?? csrfTokens.get(opts.cookie);
      if (csrf) headers['X-CSRF-Token'] = csrf;
    }
    const res = await fetch(base + path, {
      method: opts.method ?? 'GET', headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
    const text = await res.text();
    let body: any = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = text; }
    const setCookies = typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean) as string[];
    const cookie = cookieFrom(setCookies[0] ?? null);
    if (cookie && body && typeof body.csrfToken === 'string') csrfTokens.set(cookie, body.csrfToken);
    return { status: res.status, body, text, cookie };
  }
  return { store, api, base, request, close: () => api.close() };
}

async function seedProduct(store: Awaited<ReturnType<typeof openDatabase>>) {
  const worker = createWorker(store);
  await worker.run({ triggerMode: 'sandbox', maxProducts: 1 });
  // Keep only the 6 required set_image slots for deterministic stale-slot assertions.
  await store.pg.exec("DELETE FROM media_assets WHERE product_id=1 AND asset_kind IN ('fission','stitched_review')");
}

test('单图重生成 API：RBAC 401/403、槽位 400、归档 409、并发锁 409；主图使子图 stale 阻断导出，子图清自身 stale 不影响主图，QA 写入 compliance_checks', async () => {
  const started = await startAuth();
  const { store, request } = started;
  try {
    const setup = await request('/api/auth/setup', { method: 'POST', body: {
      username: 'boss', displayName: '管理员', password: 'Boss-Pass-2026' } });
    expect(setup.status).toBe(201);
    const admin = setup.cookie!;
    const created = await request('/api/users', { method: 'POST', cookie: admin, body: {
      username: 'op1', displayName: '运营', password: 'Op-Pass-2026', role: 'operator' } });
    expect(created.status).toBe(201);
    const createdViewer = await request('/api/users', { method: 'POST', cookie: admin, body: {
      username: 'view1', displayName: '只读', password: 'View-Pass-2026', role: 'viewer' } });
    expect(createdViewer.status).toBe(201);
    const operatorLogin = await request('/api/auth/login', { method: 'POST', body: {
      username: 'op1', password: 'Op-Pass-2026' } });
    const operator = operatorLogin.cookie!;
    const viewerLogin = await request('/api/auth/login', { method: 'POST', body: {
      username: 'view1', password: 'View-Pass-2026' } });
    const viewer = viewerLogin.cookie!;
    await seedProduct(store);

    // 未登录 401，viewer 403，非法槽位 400。
    let res = await request('/api/products/1/media/main/regenerate', { method: 'POST', body: {} });
    expect(res.status).toBe(401);
    res = await request('/api/products/1/media/main/regenerate', { method: 'POST', cookie: viewer, body: {} });
    expect(res.status).toBe(403);
    res = await request('/api/products/1/media/banner/regenerate', { method: 'POST', cookie: operator, body: {} });
    expect(res.status).toBe(400);
    expect(res.body.message).toContain('图片槽位无效');
    res = await request('/api/products/1/media/main_1/regenerate', { method: 'POST', cookie: operator, body: {} });
    expect(res.status).toBe(400);

    // 归档商品 409（复用 archivedConflict 文案）。
    await store.pg.exec("UPDATE products SET status='archived' WHERE id=1");
    res = await request('/api/products/1/media/main/regenerate', { method: 'POST', cookie: operator, body: {} });
    expect(res.status).toBe(409);
    expect(res.body.message).toBe('已归档商品请先恢复后再审批');
    await store.pg.exec("UPDATE products SET status='ready' WHERE id=1");

    // 并发锁 409，释放后可继续。
    const held = await acquireLease(store, { leaseKey: 'media:1:scene', slotKind: 'media_regenerate',
      ownerId: 'test-holder', ttlMs: 60_000 });
    expect(held.acquired).toBe(true);
    if (held.acquired) {
      res = await request('/api/products/1/media/scene/regenerate', { method: 'POST', cookie: operator, body: {} });
      expect(res.status).toBe(409);
      expect(res.body.message).toContain('正在重新生成');
      await releaseLease(store, { leaseKey: 'media:1:scene', ownerId: 'test-holder', fencingToken: held.fencingToken });
    }

    // 重生成 main：evidence_version N+1，仅新主图 fresh，其余 5 个子图 stale，导出被 media_stale 阻断。
    res = await request('/api/products/1/media/main/regenerate', { method: 'POST', cookie: operator, body: {} });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      productId: 1, slot: 'main', evidenceVersion: 2,
      mediaAsset: { slot: 'main', reviewStatus: 'needs_review', evidenceVersion: 2, stale: false, assetKind: 'set_image' },
      reference: { slot: 'source_image', chained: false, fallbackReason: null },
      qa: { executed: true, source: 'vision_review_single', skipped: true },
      costCny: { imageGen: '0', visionReview: '0' },
      ledgerKeys: { imageGen: null, visionReview: null },
    });
    expect([...res.body.staleSlots].sort()).toEqual(['detail', 'dimensions', 'package', 'scene', 'usage']);
    expect(res.body.mediaAsset.complianceChecks[0]).toMatchObject({ code: 'generated_image_qa',
      status: 'skipped', source: 'vision_review_single' });
    const afterMain = await productDetail(store, 1n);
    expect(afterMain?.evidenceVersion).toBe(2);
    const freshMain = afterMain!.mediaAssets.filter(asset => !asset.stale);
    expect(freshMain).toHaveLength(1);
    expect(freshMain[0]).toMatchObject({ id: res.body.mediaAsset.id, slot: 'main', evidenceVersion: 2,
      reviewStatus: 'needs_review' });
    expect(afterMain!.mediaAssets.filter(asset => asset.stale).every(asset => asset.evidenceVersion === 1)).toBe(true);
    expect(afterMain!.exportBlockers.map(blocker => blocker.code)).toContain('media_stale');

    // 重生成 scene：参考当前 main（mock 占位图非本地资产，诚实回退原 cutout），只清自身 stale，不影响主图。
    const mainBefore = freshMain[0]!;
    res = await request('/api/products/1/media/scene/regenerate', { method: 'POST', cookie: operator, body: {} });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      productId: 1, slot: 'scene', evidenceVersion: 2,
      mediaAsset: { slot: 'scene', reviewStatus: 'needs_review', evidenceVersion: 2, stale: false, assetKind: 'set_image' },
      reference: { slot: 'source_image', chained: false, fallbackReason: 'main_not_local' },
      qa: { executed: true, source: 'vision_review_single', skipped: true },
    });
    expect(res.body.mediaAsset.id).not.toBe(mainBefore.id);
    expect(res.body.mediaAsset.complianceChecks[0]).toMatchObject({ source: 'vision_review_single', status: 'skipped' });
    expect([...res.body.staleSlots].sort()).toEqual(['detail', 'dimensions', 'package', 'usage']);
    const afterScene = await productDetail(store, 1n);
    expect(afterScene?.evidenceVersion).toBe(2);
    const mainAfter = afterScene!.mediaAssets.find(asset => asset.id === mainBefore.id);
    expect(mainAfter).toMatchObject({ slot: 'main', stale: false, reviewStatus: 'needs_review', storageUrl: mainBefore.storageUrl });
    const activeScenes = afterScene!.mediaAssets.filter(asset => asset.slot === 'scene');
    expect(activeScenes).toHaveLength(1);
    expect(activeScenes[0]).toMatchObject({ id: res.body.mediaAsset.id, stale: false, reviewStatus: 'needs_review' });
    expect((await store.pg.query<{ n: number }>(
      "select count(*)::int n from media_assets where product_id=1 and slot like 'scene-old-%' and status='archived'")).rows)
      .toEqual([{ n: 1 }]);
    for (const name of ['detail', 'dimensions', 'usage', 'package']) {
      expect(afterScene!.mediaAssets.find(asset => asset.slot === name)?.stale).toBe(true);
    }
    expect(afterScene!.exportBlockers.map(blocker => blocker.code)).toContain('media_stale');
    expect((await store.pg.query<{ n: number }>("select count(*)::int n from media_assets where status='auto_passed'")).rows)
      .toEqual([{ n: 0 }]);
  } finally { await started.close(); }
}, 30000);

test('单图重生成 live 链路：子图位读取当前主图本地字节作为参考（无额外外网 GET），单图 QA 记账 0.10+0.03，429 释放、超时未决保留、预算不足 409', async () => {
  const dir = await mkdtemp(resolve('tests', '.r13b-live-'));
  const assets = new GeneratedAssets(dir);
  const store = await openDatabase('memory://', createVault(randomBytes(32).toString('base64')));
  let mode: 'ok' | 'rate' | 'timeout' = 'ok';
  const calls: { path: string; method: string; init?: RequestInit }[] = [];
  const lookup = vi.spyOn(dns as { lookup: (host: string, options: { all: true }) => Promise<import('node:dns').LookupAddress[]> }, 'lookup')
    .mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
  const nativeFetch = globalThis.fetch;
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return nativeFetch(input, init);
    const method = init?.method ?? 'GET';
    calls.push({ path: url.pathname, method, ...(init ? { init } : {}) });
    if (method === 'GET' && url.pathname === '/cover.png') return new Response(new Uint8Array(png));
    if (url.pathname === '/v1/images/edits') {
      if (mode === 'rate') return new Response('{}', { status: 429 });
      if (mode === 'timeout') {
        return await new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal as AbortSignal | undefined;
          if (signal?.aborted) { reject(new DOMException('The operation was aborted', 'AbortError')); return; }
          signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted', 'AbortError')), { once: true });
        });
      }
      return Response.json({ data: [{ b64_json: png.toString('base64') }] });
    }
    if (url.pathname === '/v1/chat/completions') {
      return Response.json({ choices: [{ message: { content: JSON.stringify({ results: [
        { slot: 'main', status: 'pass', message: '主图合规' },
        { slot: 'scene', status: 'pass', message: '场景图合规' },
        { slot: 'detail', status: 'pass', message: '细节图合规' },
      ] }) } }] });
    }
    throw new Error('unexpected ' + method + ' ' + url.pathname);
  });
  let api: ReturnType<typeof createApi> | undefined;
  try {
    api = createApi(store, assets);
    const port = await listenLoopback(api.server);
    const base = 'http://127.0.0.1:' + port;
    await seedProduct(store);
    await store.pg.exec("UPDATE products SET cover_url='https://example.org/cover.png' WHERE id=1");
    await store.configure('image_gen', { mode: 'live', enabled: true, baseUrl: 'https://api.example.org/v1',
      model: 'image-model', apiKey: 'sk-image-key-123' });
    await store.configure('vision_review', { mode: 'live', enabled: true, baseUrl: 'https://api.example.org/v1',
      model: 'vision-model', apiKey: 'sk-vision-key-123' });

    let res = await fetch(base + '/api/products/1/media/main/regenerate', { method: 'POST', body: '{}' });
    expect(res.status).toBe(200);
    let body = await res.json();
    expect(body).toMatchObject({ productId: 1, slot: 'main', evidenceVersion: 2,
      mediaAsset: { slot: 'main', reviewStatus: 'needs_review', evidenceVersion: 2, stale: false },
      reference: { slot: 'source_image', chained: false, fallbackReason: null },
      qa: { executed: true, source: 'vision_review_single', skipped: false },
      costCny: { imageGen: '0.10', visionReview: '0.03' } });
    expect(body.mediaAsset.storageUrl).toMatch(/^\/api\/assets\//);
    expect(body.mediaAsset.complianceChecks[0]).toMatchObject({ code: 'generated_image_qa', status: 'pass',
      message: '主图合规', source: 'vision_review_single' });
    expect(typeof body.ledgerKeys.imageGen).toBe('string');
    expect(typeof body.ledgerKeys.visionReview).toBe('string');
    const mainDetail = await productDetail(store, 1n);
    const mainAsset = mainDetail!.mediaAssets.find(asset => asset.slot === 'main' && !asset.stale)!;
    const mainFile = await assets.read(mainAsset.storageUrl!.slice('/api/assets/'.length));
    expect(mainFile).toBeTruthy();
    const ledgerAfterMain = await store.ledger();
    expect(ledgerAfterMain.find(entry => entry.operation === 'media_regenerate_main'))
      .toMatchObject({ provider: 'image_gen', status: 'settled', costCny: 0.10 });
    expect(ledgerAfterMain.find(entry => entry.operation === 'media_qa_single_main'))
      .toMatchObject({ provider: 'vision_review', status: 'settled', costCny: 0.03 });

    // 子图位重生成：参考当前 main 本地路径，只发生 edits + chat/completions 两次 POST，没有额外 GET。
    calls.length = 0;
    res = await fetch(base + '/api/products/1/media/scene/regenerate', { method: 'POST', body: '{}' });
    expect(res.status).toBe(200);
    body = await res.json();
    expect(body).toMatchObject({ productId: 1, slot: 'scene', evidenceVersion: 2,
      mediaAsset: { slot: 'scene', reviewStatus: 'needs_review', evidenceVersion: 2, stale: false },
      reference: { slot: 'main', storageUrl: mainAsset.storageUrl, chained: true, fallbackReason: null },
      qa: { executed: true, source: 'vision_review_single', skipped: false },
      costCny: { imageGen: '0.10', visionReview: '0.03' } });
    expect(body.mediaAsset.complianceChecks[0]).toMatchObject({ status: 'pass', message: '场景图合规',
      source: 'vision_review_single' });
    expect([...body.staleSlots].sort()).toEqual(['detail', 'dimensions', 'package', 'usage']);
    expect(calls.map(call => call.method + ' ' + call.path)).toEqual(['POST /v1/images/edits', 'POST /v1/chat/completions']);
    const editsForm = calls[0]!.init!.body as FormData;
    const uploaded = editsForm.get('image') as Blob;
    expect(Buffer.from(await uploaded.arrayBuffer()).equals(mainFile!.bytes)).toBe(true);
    const qaBody = JSON.parse(String(calls[1]!.init!.body)) as { messages: { content: { type: string; image_url?: { url: string } }[] }[] };
    const qaImage = qaBody.messages[0]!.content.find(part => part.type === 'image_url')!.image_url!.url;
    expect(qaImage.startsWith('data:image/png;base64,')).toBe(true);
    const ledgerAfterScene = await store.ledger();
    expect(ledgerAfterScene.find(entry => entry.operation === 'media_regenerate_scene'))
      .toMatchObject({ provider: 'image_gen', status: 'settled', costCny: 0.10 });
    expect(ledgerAfterScene.find(entry => entry.operation === 'media_qa_single_scene'))
      .toMatchObject({ provider: 'vision_review', status: 'settled', costCny: 0.03 });
    expect(ledgerAfterScene.filter(entry => entry.status === 'settled')
      .reduce((sum, entry) => sum + entry.costCny, 0)).toBeCloseTo(0.26);

    // 预算不足：清晰中文 409，且不发起任何外网请求。
    await store.setLimit(0);
    calls.length = 0;
    res = await fetch(base + '/api/products/1/media/detail/regenerate', { method: 'POST', body: '{}' });
    expect(res.status).toBe(409);
    expect((await res.json()).message).toContain('预算不足');
    expect(calls).toHaveLength(0);
    await store.setLimit(50);

    // 429：最多 2 次尝试后失败，预占释放（released）。
    mode = 'rate';
    calls.length = 0;
    res = await fetch(base + '/api/products/1/media/detail/regenerate', { method: 'POST', body: '{}' });
    expect(res.status).toBe(429);
    expect((await res.json()).message).toContain('429');
    expect(calls.map(call => call.path)).toEqual(['/v1/images/edits', '/v1/images/edits']);
    const rateLedger = await store.ledger();
    expect(rateLedger.find(entry => entry.operation === 'media_regenerate_detail'))
      .toMatchObject({ status: 'released' });

    // 超时：保守未决结算（uncertainSettled），不释放预占。
    mode = 'timeout';
    await store.configure('image_gen', { extraConfig: { timeoutMs: 50 } });
    calls.length = 0;
    res = await fetch(base + '/api/products/1/media/usage/regenerate', { method: 'POST', body: '{}' });
    expect(res.status).toBe(502);
    expect((await res.json()).message).toContain('不确定');
    expect(calls).toHaveLength(1);
    const timeoutRow = (await store.pg.query<{ status: string; meta: Record<string, unknown> }>(
      "SELECT status, meta FROM api_cost_ledger WHERE operation='media_regenerate_usage' ORDER BY id DESC LIMIT 1")).rows[0];
    expect(timeoutRow).toMatchObject({ status: 'settled', meta: { uncertainSettled: true, reason: 'timeout' } });
    expect((await store.policy()).reservedCny).toBe(0);
  } finally {
    fetchSpy.mockRestore();
    lookup.mockRestore();
    if (api) await api.close();
    await store.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
}, 60000);
