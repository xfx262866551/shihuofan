import dns from 'node:dns/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect, test, vi } from 'vitest';
import { executePipeline } from '../packages/core/src/index.js';
import { clientConfig, openDatabase, pipelineStore, productDetail } from '../packages/db/src/index.js';
import {
  GeneratedAssets, ImageGenProvider, ProviderError, VisionReviewProvider, registry, sample, type ProviderConfig,
} from '../packages/providers/src/index.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const real = { ...sample(), sourceProductId: 'R13B-01', coverUrl: 'https://example.org/1.jpg' };
const liveConfig = (id: string): ProviderConfig => ({ id, priority: 1, mode: 'live', enabled: true,
  baseUrl: 'https://api.example.org/v1', model: 'test-model', extraConfig: { auth: 'bearer' },
  secret: () => 'sk-live-test-key' });

function mockNetwork(handler: (url: URL, init?: RequestInit) => Promise<Response> | Response) {
  const lookup = vi.spyOn(dns as { lookup: (host: string, options: { all: true }) => Promise<import('node:dns').LookupAddress[]> }, 'lookup')
    .mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
  const calls: { url: URL; init?: RequestInit }[] = [];
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    return handler(url, init);
  });
  return { calls, restore: () => { fetchSpy.mockRestore(); lookup.mockRestore(); } };
}

async function tempAssets() {
  const dir = await mkdtemp(resolve('tests', '.r13b-assets-'));
  return { dir, assets: new GeneratedAssets(dir), cleanup: () => rm(dir, { recursive: true, force: true }) };
}

async function formalServices(db: Awaited<ReturnType<typeof openDatabase>>, options: { visionLive?: boolean } = {}) {
  if (options.visionLive) {
    await db.pg.exec("UPDATE provider_configs SET mode='live', enabled=true WHERE id='vision_review'");
  }
  await db.pg.exec("UPDATE fee_rules SET fixed_amount=5 WHERE rule_type='shipping_rate_card'");
  const { services } = registry((await db.configs()).map(row => clientConfig(row, db.vault, true)));
  const offer = (await services.quotes(sample()))[0]!;
  services.formal = true;
  services.embeddingModel = 'pixels:128:v1';
  services.dayLimitCny = 1;
  services.live.fx = services.live.sourcing = true;
  services.fx = async () => ({ rate: '0.00028', verified: true, source: 'fixture' });
  services.quotes = async () => [{ ...offer, provider: 'apify_image', sandbox: false }];
  services.signals = async () => [{ ...real }];
  services.fingerprint = async () => Array.from({ length: 768 }, (_, i) => i === 1 ? 1 : 0);
  return services;
}

test('本地 /api/assets 参考图直接读取字节作为 Blob，不发额外 HTTP，路径穿越被拒绝且保留 429 重试语义', async () => {
  const temp = await tempAssets();
  const mainUrl = await temp.assets.save(png, 'main');
  const detailUrl = await temp.assets.save(png, 'detail');
  let edits = 0;
  const net = mockNetwork((url) => {
    if (url.pathname === '/v1/images/edits') {
      edits += 1;
      if (edits === 2) return new Response('{}', { status: 429 });
      return Response.json({ data: [{ b64_json: png.toString('base64') }] });
    }
    throw new Error('unexpected ' + url.pathname);
  });
  try {
    const provider = new ImageGenProvider({ ...liveConfig('image_gen'), model: 'image-model' }, temp.assets, { delayMs: 0 });
    const url = await provider.edit({ prompt: 'Ảnh sản phẩm', cutout: mainUrl, slot: 'scene' });
    expect(url).toMatch(/^\/api\/assets\/[\w-]+-scene\.png$/);
    expect(net.calls.map(call => call.url.pathname)).toEqual(['/v1/images/edits']);
    const body = net.calls[0]!.init!.body as FormData;
    const blob = body.get('image') as Blob;
    expect(blob).toBeInstanceOf(Blob);
    expect(Buffer.from(await blob.arrayBuffer()).equals(png)).toBe(true);
    expect(String(body.get('prompt'))).toContain('Ảnh sản phẩm');

    // 路径穿越/非法文件名直接拒绝，不发任何 HTTP。
    await expect(provider.edit({ prompt: 'x', cutout: '/api/assets/../secret.png', slot: 'scene' }))
      .rejects.toMatchObject({ kind: 'config' });
    expect(net.calls).toHaveLength(1);

    // 429 一次后成功，最多 2 次尝试；仍不抓取本地参考图。
    net.calls.length = 0;
    const url2 = await provider.edit({ prompt: 'Ảnh sản phẩm', cutout: detailUrl, slot: 'scene' });
    expect(url2).toMatch(/^\/api\/assets\/[\w-]+-scene\.png$/);
    expect(net.calls.map(call => call.url.pathname)).toEqual(['/v1/images/edits', '/v1/images/edits']);
    expect(edits).toBe(3);
  } finally {
    net.restore();
    await temp.cleanup();
  }
});

test('VisionReviewProvider 单次批量请求携带多张本地图 base64 data URL，按 slot 返回 QA 结论；沙箱/异常诚实 skipped', async () => {
  const temp = await tempAssets();
  const mainUrl = await temp.assets.save(png, 'main');
  const gridUrl = await temp.assets.save(png, 'review_grid');
  let failNext = false;
  const net = mockNetwork((url, init) => {
    if (url.pathname !== '/v1/chat/completions' || init?.method !== 'POST') throw new Error('unexpected ' + url.pathname);
    if (failNext) return new Response('{}', { status: 500 });
    return Response.json({ choices: [{ message: { content: JSON.stringify({ results: [
      { slot: 'main', status: 'pass', message: '主图合规' },
      { slot: 'stitched_review', status: 'warn', message: '拼图文字接近边缘' },
    ] }) } }] });
  });
  try {
    const provider = new VisionReviewProvider(liveConfig('vision_review'), temp.assets);
    const result = await provider.generatedImageQa([
      { slot: 'main', storageUrl: mainUrl },
      { slot: 'stitched_review', storageUrl: gridUrl },
    ], { source: 'vision_review_batch' });
    expect(net.calls).toHaveLength(1);
    expect(net.calls[0]!.url.pathname).toBe('/v1/chat/completions');
    const body = JSON.parse(String(net.calls[0]!.init!.body)) as { messages: { content: unknown[] }[] };
    const content = body.messages[0]!.content as { type: string; image_url?: { url: string } }[];
    const imageUrls = content.filter(part => part.type === 'image_url').map(part => part.image_url!.url);
    expect(imageUrls).toHaveLength(2);
    expect(imageUrls.every(value => value.startsWith('data:image/png;base64,'))).toBe(true);
    expect(Buffer.from(imageUrls[0]!.split(',')[1]!, 'base64').equals(png)).toBe(true);
    expect(result.skipped).toBe(false);
    expect(result.slots.main?.[0]).toMatchObject({ code: 'generated_image_qa', status: 'pass',
      message: '主图合规', source: 'vision_review_batch' });
    expect(result.slots.stitched_review?.[0]).toMatchObject({ status: 'warn', message: '拼图文字接近边缘',
      source: 'vision_review_batch' });
    expect(Number.isFinite(Date.parse(result.slots.main![0]!.checkedAt))).toBe(true);

    // 单图重生成走同一方法但 source 标为 vision_review_single。
    const single = await provider.generatedImageQa([{ slot: 'main', storageUrl: mainUrl }],
      { source: 'vision_review_single' });
    expect(single.slots.main?.[0]).toMatchObject({ status: 'pass', source: 'vision_review_single' });

    // 路径穿越不是本地可读资产：直接 skipped，不发请求。
    const before = net.calls.length;
    const traversal = await provider.generatedImageQa([{ slot: 'main', storageUrl: '/api/assets/../x.png' }]);
    expect(traversal.skipped).toBe(true);
    expect(traversal.slots.main?.[0]).toMatchObject({ status: 'skipped', code: 'generated_image_qa' });
    expect(net.calls).toHaveLength(before);

    // 上游异常诚实回 skipped 原因，不抛出。
    failNext = true;
    const failed = await provider.generatedImageQa([{ slot: 'main', storageUrl: mainUrl }],
      { source: 'vision_review_single' });
    expect(failed.skipped).toBe(true);
    expect(failed.slots.main?.[0]).toMatchObject({ status: 'skipped', source: 'vision_review_single' });
    expect(failed.slots.main?.[0]!.message).toContain('upstream');

    // 沙箱/无配置诚实返回 skipped 且不触网。
    const beforeSandbox = net.calls.length;
    const mock = new VisionReviewProvider({ ...liveConfig('vision_review'), mode: 'mock' }, temp.assets);
    const skipped = await mock.generatedImageQa([{ slot: 'main', storageUrl: mainUrl }]);
    expect(skipped.skipped).toBe(true);
    expect(skipped.slots.main?.[0]).toMatchObject({ status: 'skipped', source: 'vision_review_single' });
    expect(net.calls).toHaveLength(beforeSandbox);
  } finally {
    net.restore();
    await temp.cleanup();
  }
});

test('formal 流水线主图优先链式参考 + 1 次批量 vision_review QA 写入 compliance_checks', async () => {
  const db = await openDatabase('memory://');
  try {
    const services = await formalServices(db, { visionLive: true });
    const imageCalls: { slot: string; prompt: string; referenceUrl?: string }[] = [];
    const gridInputs: string[][] = [];
    const qaCalls: { slots: string[]; source?: string }[] = [];
    services.image = async (prompt, _cutout, slot, _siteCode, referenceUrl) => {
      imageCalls.push({ slot, prompt, ...(referenceUrl ? { referenceUrl } : {}) });
      return slot === 'main' ? '/api/assets/main-raw.png' : '/api/assets/' + slot + '-v1.png';
    };
    services.composeMedia = async () => '/api/assets/main-composed.png';
    services.composeGrid = async urls => { gridInputs.push([...urls]); return '/api/assets/grid-1.png'; };
    services.generatedImageQa = async (images, options) => {
      qaCalls.push({ slots: images.map(image => image.slot), ...(options?.source ? { source: options.source } : {}) });
      const checkedAt = new Date().toISOString();
      return { slots: Object.fromEntries(images.map(image => [image.slot, [{
        code: 'generated_image_qa', status: image.slot === 'main' ? 'pass' as const : 'warn' as const,
        message: image.slot === 'main' ? '主图合规' : '拼图文字需人工复核',
        source: options?.source ?? 'vision_review_batch', checkedAt,
      }]])) };
    };
    const run = await executePipeline({ siteCode: 'VN', triggerMode: 'auto', maxProducts: 1, dailyBudgetCny: 1 },
      services, pipelineStore(db));
    expect(run.summary).toMatchObject({ ready: 1, mediaAssets: 6 });
    expect(imageCalls.map(call => call.slot)).toEqual(['main', 'scene', 'detail', 'dimensions', 'usage', 'package']);
    expect(imageCalls[0]!.referenceUrl).toBeUndefined();
    for (const call of imageCalls.slice(1)) expect(call.referenceUrl).toBe('/api/assets/main-composed.png');
    expect(gridInputs).toHaveLength(1);
    expect(gridInputs[0]).toEqual(['/api/assets/main-composed.png', '/api/assets/scene-v1.png',
      '/api/assets/detail-v1.png', '/api/assets/dimensions-v1.png']);
    // 一次批量 QA 且打包 main + stitched_review 拼图。
    expect(qaCalls).toEqual([{ slots: ['main', 'stitched_review'], source: 'vision_review_batch' }]);
    const qaRows = (await db.ledger()).filter(entry => entry.provider === 'vision_review' && entry.operation === 'media_qa');
    expect(qaRows).toHaveLength(1);
    expect(qaRows[0]).toMatchObject({ status: 'settled', costCny: 0.03 });

    const detail = await productDetail(db, 1n);
    const main = detail!.mediaAssets.find(asset => asset.slot === 'main');
    expect(main?.complianceChecks?.[0]).toMatchObject({ code: 'generated_image_qa', status: 'pass',
      message: '主图合规', source: 'vision_review_batch' });
    const grid = detail!.mediaAssets.find(asset => asset.assetKind === 'stitched_review');
    expect(grid?.slot).toBe('review_grid');
    expect(grid?.complianceChecks?.[0]).toMatchObject({ status: 'warn', message: '拼图文字需人工复核',
      source: 'vision_review_batch' });
    expect(detail!.mediaAssets.every(asset => Array.isArray(asset.complianceChecks) && asset.complianceChecks.length > 0)).toBe(true);
    expect((await db.pg.query<{ n: number }>("select count(*)::int n from media_assets where status='auto_passed'")).rows)
      .toEqual([{ n: 0 }]);
    expect(detail!.mediaAssets.filter(asset => asset.assetKind === 'set_image').every(asset => asset.reviewStatus === 'needs_review')).toBe(true);
  } finally { await db.close(); }
}, 30000);

test('formal 流水线 QA 失败或预算不足不崩溃整单，写入 skipped 原因且仍保持 needs_review、绝不 auto_passed', async () => {
  const failureDb = await openDatabase('memory://');
  try {
    const services = await formalServices(failureDb);
    services.image = async (_prompt, _cutout, slot) => slot === 'main'
      ? '/api/assets/main-raw.png' : '/api/assets/' + slot + '-v1.png';
    services.generatedImageQa = async () => { throw new ProviderError('upstream'); };
    const run = await executePipeline({ siteCode: 'VN', triggerMode: 'auto', maxProducts: 1, dailyBudgetCny: 1 },
      services, pipelineStore(failureDb));
    expect(run.summary).toMatchObject({ ready: 1 });
    const detail = await productDetail(failureDb, 1n);
    expect(detail!.mediaAssets.every(asset => asset.complianceChecks[0]?.status === 'skipped')).toBe(true);
    expect(detail!.mediaAssets[0]!.complianceChecks[0]!.message).toContain('视觉质检失败');
    expect(detail!.mediaAssets.every(asset => asset.reviewStatus === 'needs_review')).toBe(true);
    expect((await failureDb.pg.query<{ n: number }>("select count(*)::int n from media_assets where status='auto_passed'")).rows)
      .toEqual([{ n: 0 }]);
  } finally { await failureDb.close(); }

  const budgetDb = await openDatabase('memory://');
  try {
    const services = await formalServices(budgetDb, { visionLive: true });
    services.dayLimitCny = 0.05;
    let qaCalled = false;
    services.image = async (_prompt, _cutout, slot) => slot === 'main'
      ? '/api/assets/main-raw.png' : '/api/assets/' + slot + '-v1.png';
    services.generatedImageQa = async () => { qaCalled = true; return { slots: {} }; };
    const run = await executePipeline({ siteCode: 'VN', triggerMode: 'auto', maxProducts: 1, dailyBudgetCny: 0.05 },
      services, pipelineStore(budgetDb));
    expect(run.summary).toMatchObject({ ready: 1 });
    expect(qaCalled).toBe(false);
    const detail = await productDetail(budgetDb, 1n);
    expect(detail!.mediaAssets.every(asset => asset.complianceChecks[0]?.status === 'skipped')).toBe(true);
    expect(detail!.mediaAssets[0]!.complianceChecks[0]!.message).toContain('预算不足');
    expect((await budgetDb.pg.query<{ n: number }>("select count(*)::int n from media_assets where status='auto_passed'")).rows)
      .toEqual([{ n: 0 }]);
    expect((await budgetDb.ledger()).filter(entry => entry.operation === 'media_qa')).toHaveLength(0);
  } finally { await budgetDb.close(); }
}, 30000);

test('主图失败或非 formal 模式子图位诚实回退原 cutout（不链式）并记录日志', async () => {
  const db = await openDatabase('memory://');
  try {
    const services = await formalServices(db);
    const calls: { slot: string; referenceUrl?: string }[] = [];
    services.image = async (_prompt, _cutout, slot, _siteCode, referenceUrl) => {
      calls.push({ slot, ...(referenceUrl ? { referenceUrl } : {}) });
      if (slot === 'main') throw new ProviderError('upstream');
      return '/api/assets/' + slot + '-v1.png';
    };
    const run = await executePipeline({ siteCode: 'VN', triggerMode: 'auto', maxProducts: 1, dailyBudgetCny: 1 },
      services, pipelineStore(db));
    expect(run.summary.ready).toBe(0);
    expect(calls.map(call => call.slot)).toEqual(['main', 'scene', 'detail', 'dimensions', 'usage', 'package']);
    expect(calls.slice(1).every(call => call.referenceUrl === undefined)).toBe(true);
    expect(run.logs.some(entry => entry.message.includes('主图生成失败') && entry.message.includes('回退原图抠图'))).toBe(true);
  } finally { await db.close(); }

  const sandboxDb = await openDatabase('memory://');
  try {
    await sandboxDb.pg.exec("UPDATE fee_rules SET fixed_amount=5 WHERE rule_type='shipping_rate_card'");
    const { services } = registry((await sandboxDb.configs()).map(row => clientConfig(row, sandboxDb.vault, true)));
    const offer = (await services.quotes(sample()))[0]!;
    services.fx = async () => ({ rate: '0.00028', verified: true, source: 'fixture' });
    services.quotes = async () => [{ ...offer, provider: 'apify_image', sandbox: false }];
    services.signals = async () => [{ ...real }];
    services.fingerprint = async () => Array.from({ length: 768 }, (_, i) => i === 1 ? 1 : 0);
    const calls: { slot: string; referenceUrl?: string }[] = [];
    services.image = async (_prompt, _cutout, slot, _siteCode, referenceUrl) => {
      calls.push({ slot, ...(referenceUrl ? { referenceUrl } : {}) });
      return '/api/mock-assets/vn-0-' + slot + '.svg';
    };
    const run = await executePipeline({ siteCode: 'VN', triggerMode: 'auto', maxProducts: 1, dailyBudgetCny: 1 },
      services, pipelineStore(sandboxDb));
    expect(run.summary).toMatchObject({ ready: 1 });
    expect(calls.every(call => call.referenceUrl === undefined)).toBe(true);
    expect(run.logs.some(entry => entry.message.includes('非正式模式') && entry.message.includes('不做主图链式参考')
      || entry.message.includes('不做主图链式参考'))).toBe(true);
    expect((await sandboxDb.pg.query<{ n: number }>("select count(*)::int n from api_cost_ledger where operation='media_qa'")).rows)
      .toEqual([{ n: 0 }]);
  } finally { await sandboxDb.close(); }
}, 30000);
