import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import dns from 'node:dns/promises';
import { expect, test, vi } from 'vitest';
import { createApi } from '../apps/api/src/index.js';
import { listenLoopback } from './support/listen.js';
import { createVault, evaluateProfit, validateOutboundUrl } from '../packages/core/src/index.js';
import {
  checkCrossShop, createAndRunSandboxPublishJob, findCrossShopConflicts, getProductShopDistributions,
  listExportReceipts, openDatabase, productDetail, recordExport,
} from '../packages/db/src/index.js';
import { ManualExportAdapter, TikTokShopSEAAdapter, type ListingDraft } from '../packages/adapters/src/index.js';
import {
  fetchPublicImage, FxProvider, GeneratedAssets, inspectRaster, MAX_IMAGE_PIXELS, rasterizeToSafePng,
  SelectionProvider, SelectionProviders, type ProviderConfig,
} from '../packages/providers/src/index.js';

interface RequestOptions { method?: string; body?: unknown; cookie?: string }
interface ApiResult { status: number; body: any; text: string; headers: Headers; cookie: string | null }

async function start(options: { assets?: GeneratedAssets } = {}) {
  const store = await openDatabase('memory://', createVault(randomBytes(32).toString('hex')));
  const api = createApi(store, options.assets);
  const port = await listenLoopback(api.server);
  const base = 'http://127.0.0.1:' + port;
  const csrfTokens = new Map<string, string>();
  async function request(path: string, opts: RequestOptions = {}): Promise<ApiResult> {
    const headers: Record<string, string> = {};
    if (opts.cookie) headers.Cookie = opts.cookie;
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    const method = opts.method ?? 'GET';
    if (opts.cookie && method !== 'GET' && method !== 'HEAD') {
      const csrf = csrfTokens.get(opts.cookie);
      if (csrf) headers['X-CSRF-Token'] = csrf;
    }
    const res = await fetch(base + path, {
      method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
    const text = await res.text();
    let body: any = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = text; }
    const setCookies = typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean) as string[];
    const cookie = setCookies[0] ? setCookies[0].split(';')[0]! : null;
    if (cookie && body && typeof body.csrfToken === 'string') csrfTokens.set(cookie, body.csrfToken);
    return { status: res.status, body, text, headers: res.headers, cookie };
  }
  return { store, base, request, close: () => api.close() };
}

async function configureVnShopFees(store: Awaited<ReturnType<typeof openDatabase>>,
  options: { verified?: boolean; mallCommissionRate?: string } = {}) {
  const verified = options.verified !== false;
  await store.pg.exec(`
    UPDATE fee_rules SET verified_status='${verified ? 'verified' : 'unverified'}',
      fixed_amount=CASE WHEN rule_type='shipping_rate_card' THEN 5 ELSE fixed_amount END,
      currency=CASE WHEN rule_type='shipping_rate_card' THEN 'CNY' ELSE currency END,
      effective_from=LEAST(effective_from,(now() AT TIME ZONE 'Asia/Shanghai')::date), effective_to=NULL
    WHERE platform='tiktok_shop' AND site_code='VN' AND listing_tier='non_mall';
  `);
  if (options.mallCommissionRate) {
    await store.pg.query(`INSERT INTO fee_rules(platform,site_code,listing_tier,rule_type,effective_from,currency,rate,fixed_amount,verified_status,calc_basis)
      SELECT platform,site_code,'mall',rule_type,effective_from,currency,
        CASE WHEN rule_type='commission' THEN $1::numeric ELSE rate END,
        CASE WHEN rule_type='shipping_rate_card' THEN 5 ELSE fixed_amount END,
        'verified', calc_basis
      FROM fee_rules WHERE platform='tiktok_shop' AND site_code='VN' AND listing_tier='non_mall'
      ON CONFLICT DO NOTHING`, [options.mallCommissionRate]);
  }
  await store.pg.exec(`INSERT INTO fx_rates(base_currency,quote_currency,rate,source,as_of)
    VALUES ('VND','CNY','0.0002812345','manual',(now() AT TIME ZONE 'UTC')::date)
    ON CONFLICT (base_currency,quote_currency,as_of) DO UPDATE SET rate=excluded.rate, source=excluded.source`);
}

async function runSandboxProduct(request: (path: string, opts?: RequestOptions) => Promise<ApiResult>) {
  const res = await request('/api/pipeline/runs', {
    method: 'POST', body: { siteCode: 'VN', triggerMode: 'sandbox', maxProducts: 1 },
  });
  expect(res.status).toBe(201);
  expect(res.body.run.status).toBe('completed');
  const list = await request('/api/products');
  const item = list.body.items[0];
  expect(item).toBeTruthy();
  return item;
}

async function approveDemo(request: (path: string, opts?: RequestOptions) => Promise<ApiResult>, productId: number) {
  const res = await request('/api/products/' + productId + '/review', {
    method: 'POST', body: { action: 'approve', note: 'T47 回归审核', confirmFallbackImage: true },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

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

function makePng(width: number, height: number) {
  const signature = Buffer.from('89504e470d0a1a0a', 'hex');
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8;
  ihdrData[9] = 0;
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'ascii'), data])) >>> 0, 0);
    return Buffer.concat([head, data, crc]);
  };
  const raw = Buffer.alloc((width + 1) * height);
  return Buffer.concat([signature, chunk('IHDR', ihdrData), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

test('T47 (a) provisional non_mall metadata and shop-evaluation endpoint', async () => {
  const { request, close } = await start();
  try {
    const item = await runSandboxProduct(request);
    expect(item).toMatchObject({
      siteCode: 'VN', currency: 'VND', locale: 'vi', feeTier: 'non_mall', feeVerified: false,
      feeUnverified: true, fee_unverified: true, feeWarning: '费率待核实',
      sourceImageProxyUrl: '/api/products/' + item.id + '/source-image',
    });
    expect(item.evaluation).toMatchObject({ provisional: true, feeTier: 'non_mall', feeUnverified: true });
    await approveDemo(request, item.id);
    const shops = await request('/api/shops?siteCode=VN');
    const vnShop = shops.body.items.find((s: { platform: string }) => s.platform === 'manual_export');
    expect(vnShop).toBeTruthy();
    const evaluation = await request('/api/products/' + item.id + '/shop-evaluation?shopId=' + vnShop.id);
    expect(evaluation.status).toBe(200);
    expect(evaluation.body).toMatchObject({
      productId: item.id,
      shop: { id: vnShop.id, listingTier: 'non_mall', shopFeeTier: 'non_mall', siteCode: 'VN', platform: 'manual_export' },
      shopId: vnShop.id, shopFeeTier: 'non_mall', feeTier: 'non_mall',
      provisional: { provisional: true, feeTier: 'non_mall', feeUnverified: true },
      provisionalEvaluation: { provisional: true, feeTier: 'non_mall', feeUnverified: true },
      shopBound: { shopId: vnShop.id, feeTier: 'non_mall', provisional: false },
    });
    expect(evaluation.body.feeUnverified).toBe(evaluation.body.fee_unverified);
    expect(Array.isArray(evaluation.body.blockers)).toBe(true);
    expect((await request('/api/products/' + item.id + '/shop-evaluation?shopId=999999')).status).toBe(400);
    const thShop = (await request('/api/shops?siteCode=TH')).body.items[0];
    const mismatch = await request('/api/products/' + item.id + '/shop-evaluation?shopId=' + thShop.id);
    expect(mismatch.status).toBe(400);
    expect(mismatch.body.message).toContain('站点');
  } finally { await close(); }
}, 30000);

test('T47 (b) shop-bound mall/non_mall recalc blocks or passes export and publish', async () => {
  const { store, base, request, close } = await start();
  try {
    await configureVnShopFees(store, { verified: true, mallCommissionRate: '0.80' });
    const item = await runSandboxProduct(request);
    await approveDemo(request, item.id);
    let res = await request('/api/shops', { method: 'POST', body: {
      siteCode: 'VN', shopName: 'T47普通店', platform: 'manual_export', listingTier: 'non_mall',
    } });
    expect(res.status).toBe(201);
    const nonMall = res.body.shop;
    res = await request('/api/shops', { method: 'POST', body: {
      siteCode: 'VN', shopName: 'T47商城店', platform: 'manual_export', listingTier: 'mall',
    } });
    expect(res.status).toBe(201);
    const mall = res.body.shop;
    res = await request('/api/products/' + item.id + '/shop-evaluation?shopId=' + nonMall.id);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ shopId: nonMall.id, feeTier: 'non_mall', passed: true, fxVerified: true,
      shopBound: { feeTier: 'non_mall', passed: true, provisional: false } });
    expect(res.body.netProfitCny).toBeTypeOf('string');
    res = await request('/api/products/' + item.id + '/shop-evaluation?shopId=' + mall.id);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ shopId: mall.id, feeTier: 'mall', shopFeeTier: 'mall', passed: false });
    expect(res.body.blockers.map((b: { code: string }) => b.code))
      .toEqual(expect.arrayContaining([expect.stringMatching(/negative_profit|profit_gate_blocked/)]));
    let zipRes = await fetch(base + '/api/products/' + item.id + '/export?format=zip&shopAccountId=' + mall.id, { method: 'POST' });
    expect(zipRes.status).toBe(422);
    const blockedExport = await zipRes.json();
    expect(blockedExport).toMatchObject({ error: 'shop_bound_blocked', feeTier: 'mall' });
    expect(blockedExport.blockers.length).toBeGreaterThan(0);
    expect((await store.pg.query('SELECT id FROM export_receipts')).rows).toHaveLength(0);
    zipRes = await fetch(base + '/api/products/' + item.id + '/export?format=zip&shopAccountId=' + nonMall.id, { method: 'POST' });
    expect(zipRes.status).toBe(200);
    expect(zipRes.headers.get('x-fee-tier')).toBe('non_mall');
    expect(zipRes.headers.get('x-fee-unverified')).toBe('false');
    const zipFiles = readStoredZip(Buffer.from(await zipRes.arrayBuffer()));
    expect(zipFiles.has('manifest.json')).toBe(true);
    expect(zipFiles.has('README.txt')).toBe(false);
    await store.pg.query(`UPDATE supplier_quotes SET dropship_ok=true,
      raw_payload = raw_payload || '{"matchStatus":"match","dispatchHours":12,"dropshipOk":true}'::jsonb
      WHERE product_id=$1`, [item.id]);
    res = await request('/api/publish-jobs', { method: 'POST', body: { productId: item.id, shopAccountId: mall.id } });
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ error: 'shop_bound_blocked', feeTier: 'mall' });
    expect(res.body.blockers.length).toBeGreaterThan(0);
    res = await request('/api/publish-jobs', { method: 'POST', body: { productId: item.id, shopAccountId: nonMall.id } });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      job: { productId: item.id, siteCode: 'VN', status: 'succeeded' },
      feeTier: 'non_mall', passed: true, feeUnverified: false, fee_unverified: false, fxVerified: true,
    });
  } finally { await close(); }
}, 45000);

test('T47 (b) stale or unverified FX blocks shop-bound export/publish, incomplete snapshots fail closed', async () => {
  const { store, request, close } = await start();
  try {
    await configureVnShopFees(store, { verified: true });
    const imported = await request('/api/products/import', { method: 'POST', body: {
      csv: ['source_product_id,title,price_vnd,units_sold,category_path,cover_url,brand,cargo_type',
        'VN-T47-FX,Sản phẩm T47,200000,120,家居,,,general'].join('\r\n'),
      siteCode: 'VN',
    } });
    expect(imported.status).toBe(200);
    const productId = imported.body.items[0].id;
    let res = await request('/api/products/' + productId + '/quotes', { method: 'POST', body: {
      detailUrl: 'https://detail.1688.com/offer/887102907777.html',
      supplierName: 'T47供应商', title: 'Sản phẩm T47', spec: 'M',
      unitPriceCny: '28.50', domesticShippingCny: '3.00', declaredWeightKg: '0.35',
      lengthCm: '22', widthCm: '14', heightCm: '8', moq: 2,
    } });
    expect(res.status).toBe(201);
    res = await request('/api/products/' + productId + '/evaluate', { method: 'POST', body: {} });
    expect(res.status).toBe(200);
    expect(res.body.item.evaluation.gateResult).not.toBe('block');
    for (const slot of ['main', 'scene', 'detail', 'dimensions', 'usage', 'package']) {
      await store.pg.query(`INSERT INTO media_assets(product_id, site_code, asset_kind, slot, locale, storage_url, status)
        VALUES ($1, 'VN', 'set_image', $2, 'vi', $3, 'needs_review')`,
      [productId, slot, 'https://example.org/t47-' + slot + '.png']);
    }
    await store.pg.query(`UPDATE products SET status='ready', metrics = metrics || $2::jsonb WHERE id=$1`,
      [productId, JSON.stringify({ claimEvidence: [{ claim: 'Sản phẩm T47', evidence_type: 'source_image',
        evidence_url: 'https://example.org/t47-source.png', status: 'supported' }] })]);
    res = await request('/api/products/' + productId + '/review', { method: 'POST', body: {
      action: 'approve', note: 'T47 非演示审核', confirmQuote: true,
    } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const shop = (await request('/api/shops?siteCode=VN')).body.items
      .find((s: { platform: string }) => s.platform === 'manual_export');
    await store.pg.query(`UPDATE fx_rates SET as_of=(now() AT TIME ZONE 'UTC')::date - 10
      WHERE base_currency='VND' AND quote_currency='CNY' AND source IN ('manual','fx_auto')`);
    res = await request('/api/products/' + productId + '/shop-evaluation?shopId=' + shop.id);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ passed: false, fxVerified: false });
    expect(res.body.blockers.map((b: { code: string }) => b.code)).toContain('fx_stale');
    res = await request('/api/products/' + productId + '/export?format=zip&shopAccountId=' + shop.id, { method: 'POST' });
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ error: 'shop_bound_blocked' });
    expect(res.body.blockers.map((b: { code: string }) => b.code)).toContain('fx_stale');
    res = await request('/api/publish-jobs', { method: 'POST', body: { productId, shopAccountId: shop.id } });
    expect(res.status).toBe(422);
    expect(res.body.blockers.map((b: { code: string }) => b.code)).toContain('fx_stale');
    await store.pg.query(`UPDATE fx_rates SET source='manual_unverified', as_of=(now() AT TIME ZONE 'UTC')::date
      WHERE base_currency='VND' AND quote_currency='CNY' AND source='manual'`);
    res = await request('/api/products/' + productId + '/shop-evaluation?shopId=' + shop.id);
    expect(res.status).toBe(200);
    expect(res.body.blockers.map((b: { code: string }) => b.code)).toContain('fx_unverified');
    res = await request('/api/products/' + productId + '/export?format=zip&shopAccountId=' + shop.id, { method: 'POST' });
    expect(res.status).toBe(422);
    expect(res.body.blockers.map((b: { code: string }) => b.code)).toContain('fx_unverified');
    res = await request('/api/publish-jobs', { method: 'POST', body: { productId, shopAccountId: shop.id } });
    expect(res.status).toBe(422);
    expect(res.body.blockers.map((b: { code: string }) => b.code)).toContain('fx_unverified');
    const thShop = (await request('/api/shops?siteCode=TH')).body.items
      .find((s: { platform: string }) => s.platform === 'manual_export');
    res = await request('/api/publish-jobs', { method: 'POST', body: { productId, shopAccountId: thShop.id } });
    expect(res.status).toBe(400);
    expect(res.body.message).toContain('站点');
    res = await request('/api/products/' + productId + '/export?format=zip&shopAccountId=' + thShop.id, { method: 'POST' });
    expect(res.status).toBe(400);
    const incomplete = await store.pg.query<{ id: string }>(`INSERT INTO products(source_provider, source_platform,
      source_site_code, source_product_id, title, currency, price, status, metrics)
      VALUES ('manual','tiktok_shop','VN','VN-T47-INCOMPLETE','Incomplete','VND',200000,'approved','{}')
      RETURNING id::text AS id`);
    const incompleteId = Number(incomplete.rows[0]!.id);
    const parcel = { weightSource: 'declared_x_buffer', declaredWeightKg: '0.5', lengthCm: '10', widthCm: '10', heightCm: '10' };
    const brokenFeeBreakdown = {
      inputSnapshot: { parcel, currency: 'VND', fxToCny: '0.00028' },
      weightBreakdown: parcel, fees: [], stressResults: [], blockingReasons: ['fixture_incomplete'],
    };
    await store.pg.query(`INSERT INTO profit_evaluations(product_id, platform, site_code, sale_price, currency,
      fx_to_cny, gate_result, version, input_snapshot, fee_breakdown)
      VALUES ($1,'manual_export','VN',200000,'VND',0.00028,'warn',1,'{"currency":"VND"}'::jsonb,$2::jsonb)`,
    [incompleteId, JSON.stringify(brokenFeeBreakdown)]);
    res = await request('/api/publish-jobs', { method: 'POST', body: { productId: incompleteId, shopAccountId: shop.id } });
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ error: 'shop_bound_blocked', message: expect.stringContaining('快照') });
    expect(res.body.blockers.map((b: { code: string }) => b.code)).toContain('missing_evaluation_snapshot');
    const jobs = await store.pg.query<{ count: number }>('SELECT count(*)::int AS count FROM publish_jobs');
    expect(jobs.rows[0]?.count).toBe(0);
  } finally { await close(); }
}, 60000);

test('T47 (c) fee_unverified stamp in manifest, README (empty instructions) and verified contrast', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const readImage = async () => ({ bytes: png, extension: 'png' });
  const draft: ListingDraft = {
    productId: 8, evaluationId: 10, siteCode: 'VN', locale: 'vi', title: 'Đèn LED', description: 'Mô tả',
    categoryId: 'lamp', attributes: { a: 1 }, weightKg: 0.5, lengthCm: 10, widthCm: 10, heightCm: 10,
    skus: [{ skuCode: 'VN-8', specSignature: 'default', price: 200000, currency: 'VND', stock: 1, imagePaths: ['images/a.png'] }],
  };
  const parcel = { weightSource: 'packed_measured', packedWeightKg: '0.5', lengthCm: '10', widthCm: '10', heightCm: '10' } as const;
  const baseRules = [
    { type: 'commission', id: '1', rate: '0.14' },
    { type: 'transaction_fee', id: '2', rate: '0.02' },
    { type: 'shipping_rate_card', id: '3', amountCny: '16.40' },
  ] as const;
  const unverified = evaluateProfit({
    currency: 'VND', salePrice: '200000', fxToCny: '0.00028', fxStatus: 'unverified',
    purchaseCny: '12.50', domesticShippingCny: '1.20', parcel,
    rules: baseRules.map(rule => ({ ...rule, verifiedStatus: 'unverified' as const })),
  });
  const pack = new ManualExportAdapter({ productId: 8, evaluationId: 10, siteCode: 'VN', profit: unverified }).exportPack(draft);
  expect(pack).toMatchObject({ feeUnverified: true, fee_unverified: true, feeVerified: false, feeWarning: '费率待核实', warnings: ['费率待核实'] });
  const entries = readStoredZip(await pack.zip(readImage, ''));
  const manifest = JSON.parse(entries.get('manifest.json')!.toString('utf8'));
  expect(manifest).toMatchObject({ feeTier: 'non_mall', feeVerified: false, feeUnverified: true, fee_unverified: true,
    feeWarning: '费率待核实', warnings: ['费率待核实'] });
  expect(manifest.files).toContain('README.txt');
  const readme = entries.get('README.txt')!.toString('utf8');
  expect(readme).toContain('费率待核实');
  expect(readme).toContain('fee_unverified');
  const withoutArg = readStoredZip(await pack.zip(readImage));
  expect(withoutArg.get('README.txt')!.toString('utf8')).toContain('费率待核实');
  const withInstructions = readStoredZip(await pack.zip(readImage, '导出说明\r\n'));
  expect(withInstructions.get('README.txt')!.toString('utf8')).toContain('导出说明');
  expect(withInstructions.get('README.txt')!.toString('utf8')).toContain('费率待核实');
  const verified = evaluateProfit({
    currency: 'VND', salePrice: '200000', fxToCny: '0.00028', fxStatus: 'verified',
    purchaseCny: '12.50', domesticShippingCny: '1.20', parcel,
    rules: baseRules.map(rule => ({ ...rule, verifiedStatus: 'verified' as const })),
  });
  const verifiedPack = new ManualExportAdapter({ productId: 8, evaluationId: 10, siteCode: 'VN', profit: verified }).exportPack(draft);
  const verifiedEntries = readStoredZip(await verifiedPack.zip(readImage, ''));
  expect(verifiedEntries.has('README.txt')).toBe(false);
  expect(JSON.parse(verifiedEntries.get('manifest.json')!.toString('utf8'))).toMatchObject({
    feeTier: 'non_mall', feeVerified: true, feeUnverified: false, fee_unverified: false, feeWarning: null, warnings: [],
  });
});

test('T47 (c) fee_unverified API headers, receipts and product payloads', async () => {
  const { store, base, request, close } = await start();
  try {
    await configureVnShopFees(store, { verified: false });
    const item = await runSandboxProduct(request);
    await approveDemo(request, item.id);
    let res = await request('/api/products/' + item.id);
    expect(res.body.item).toMatchObject({
      feeTier: 'non_mall', feeVerified: false, feeUnverified: true, fee_unverified: true, feeWarning: '费率待核实',
    });
    const zipRes = await fetch(base + '/api/products/' + item.id + '/export?format=zip', { method: 'POST' });
    expect(zipRes.status).toBe(200);
    expect(zipRes.headers.get('x-fee-unverified')).toBe('true');
    expect(zipRes.headers.get('x-fee-tier')).toBe('non_mall');
    expect(zipRes.headers.get('x-fee-verified')).toBe('false');
    const entries = readStoredZip(Buffer.from(await zipRes.arrayBuffer()));
    expect(JSON.parse(entries.get('manifest.json')!.toString('utf8'))).toMatchObject({
      feeTier: 'non_mall', feeVerified: false, feeUnverified: true, fee_unverified: true,
      feeWarning: '费率待核实', warnings: ['费率待核实'],
    });
    expect(entries.get('README.txt')!.toString('utf8')).toContain('费率待核实');
    const receipt = await store.pg.query<{ fee_unverified: boolean; fee_tier: string; fee_warning: string | null }>(
      'SELECT fee_unverified, fee_tier, fee_warning FROM export_receipts ORDER BY id DESC LIMIT 1');
    expect(receipt.rows[0]).toEqual({ fee_unverified: true, fee_tier: 'non_mall', fee_warning: '费率待核实' });
    res = await request('/api/exports?productId=' + item.id);
    expect(res.body.items[0]).toMatchObject({
      feeUnverified: true, fee_unverified: true, feeTier: 'non_mall', feeWarning: '费率待核实', feeWarnings: ['费率待核实'],
    });
    res = await request('/api/products');
    expect(res.body.items[0]).toMatchObject({
      feeTier: 'non_mall', feeVerified: false, feeUnverified: true, fee_unverified: true, feeWarning: '费率待核实',
    });
  } finally { await close(); }
}, 45000);

test('T47 (d) shop distributions and cross-shop conflicts include in-flight publish jobs', async () => {
  const { store, base, request, close } = await start();
  try {
    await configureVnShopFees(store, { verified: true });
    const item = await runSandboxProduct(request);
    await approveDemo(request, item.id);
    const createShopAt = async (shopName: string) => {
      const created = await request('/api/shops', { method: 'POST', body: {
        siteCode: 'VN', shopName, platform: 'manual_export', listingTier: 'non_mall',
      } });
      expect(created.status).toBe(201);
      return created.body.shop as { id: number; shopName: string };
    };
    const shopA = await createShopAt('T47在途A店');
    const shopB = await createShopAt('T47在途B店');
    const inserted = await store.pg.query<{ id: string }>(`INSERT INTO publish_jobs
      (adapter, job_type, idempotency_key, shop_account_id, request_payload, status)
      VALUES ('tiktok_shop','publish','t47-inflight-job',$1,$2::jsonb,'queued') RETURNING id::text AS id`,
    [shopA.id, JSON.stringify({ productId: item.id, siteCode: 'VN' })]);
    const jobId = Number(inserted.rows[0]!.id);
    for (const status of ['queued', 'running', 'uncertain']) {
      await store.pg.query('UPDATE publish_jobs SET status=$1 WHERE id=$2', [status, jobId]);
      const distributions = await getProductShopDistributions(store, BigInt(item.id));
      expect(distributions).toEqual([expect.objectContaining({
        shopAccountId: shopA.id, shopName: 'T47在途A店', status, inFlight: true,
        jobStatus: status, publishJobId: jobId, jobAdapter: 'tiktok_shop',
      })]);
      const conflicts = await findCrossShopConflicts(store, item.id, 'VN', shopB.id);
      expect(conflicts).toContainEqual({ shopAccountId: shopA.id, shopName: 'T47在途A店', status: 'exported' });
      await expect(checkCrossShop(store, item.id, 'VN', shopB.id)).rejects.toMatchObject({
        status: 409, code: 'same_site_shop_conflict',
        conflicts: [expect.objectContaining({ shopAccountId: shopA.id })],
      });
    }
    const conflictExport = await fetch(base + '/api/products/' + item.id + '/export?format=zip&shopAccountId=' + shopB.id, { method: 'POST' });
    expect(conflictExport.status).toBe(409);
    expect(await conflictExport.json()).toMatchObject({ error: 'same_site_shop_conflict',
      conflicts: [expect.objectContaining({ shopAccountId: shopA.id })] });
    const conflictPublish = await request('/api/publish-jobs', { method: 'POST', body: { productId: item.id, shopAccountId: shopB.id } });
    expect(conflictPublish.status).toBe(409);
    expect(conflictPublish.body).toMatchObject({ error: 'same_site_shop_conflict',
      conflicts: [expect.objectContaining({ shopAccountId: shopA.id })] });
    const detail = await request('/api/products/' + item.id);
    expect(detail.body.item.shopDistributions).toEqual([expect.objectContaining({
      shopAccountId: shopA.id, inFlight: true, jobStatus: 'uncertain', publishJobId: jobId,
    })]);
  } finally { await close(); }
}, 45000);

test('T47 (e) ensureTikTokEvaluation copies rule links and selects non-VN localized copy', async () => {
  const store = await openDatabase('memory://', createVault(randomBytes(32).toString('hex')));
  try {
    const inserted = await store.pg.query<{ id: string }>(`INSERT INTO products(source_provider, source_platform,
      source_site_code, source_product_id, title, cover_url, category_path, currency, price, cargo_type,
      cert_required, status, metrics)
      VALUES ('manual','tiktok_shop','TH','TH-T47-1','ชื่อสินค้าไทย','https://sandbox.invalid/th/1.webp',
      '家居厨房','THB',259,'general',false,'approved',$1::jsonb) RETURNING id::text AS id`,
    [JSON.stringify({ titleVi: 'Tiêu đề Việt', titleTh: 'ชื่อสินค้าไทยจาก meta',
      descriptionVi: 'Mô tả Việt', descriptionTh: 'รายละเอียดภาษาไทย',
      claimEvidence: [{ claim: 'สินค้าไทย', evidence_type: 'source_image', evidence_url: 'https://example.org/th.png', status: 'supported' }] })]);
    const productId = Number(inserted.rows[0]!.id);
    await store.pg.query(`INSERT INTO supplier_quotes(product_id, provider, offer_id, unit_price_cny, is_primary,
      rank_in_product, dropship_ok, moq, ship_from, declared_weight_kg, raw_payload)
      VALUES ($1,'1688_official_ak','th-offer-1','12.80',true,1,true,1,'广东','0.5',$2::jsonb)`,
    [productId, JSON.stringify({ matchStatus: 'match', dispatchHours: 12, domesticShippingCny: '2.50', priceCny: '12.80' })]);
    const source = await store.pg.query<{ id: string }>(`INSERT INTO profit_evaluations(product_id, platform, site_code,
      sale_price, currency, fx_to_cny, gross_weight_kg, length_cm, width_cm, height_cm, gate_result, version)
      VALUES ($1,'manual_export','TH',259,'THB',0.205,0.5,10,10,10,'pass',1) RETURNING id::text AS id`, [productId]);
    const fee = await store.pg.query<{ id: string }>('SELECT id::text AS id FROM fee_rules ORDER BY id LIMIT 1');
    await store.pg.query('INSERT INTO profit_evaluation_rules(evaluation_id, fee_rule_id, applied_amount) VALUES ($1,$2,$3)',
      [source.rows[0]!.id, fee.rows[0]!.id, '1.2345']);
    const result = await createAndRunSandboxPublishJob(store, {
      productId, siteCode: 'TH', adapter: new TikTokShopSEAAdapter({ mode: 'sandbox', siteCode: 'TH' }),
    });
    expect(result.job).toMatchObject({ productId, siteCode: 'TH', status: 'succeeded' });
    const listing = await store.pg.query<{ title: string; description: string | null; locale: string | null; evaluation_id: string }>(
      "SELECT l.title, l.description, l.locale, l.evaluation_id::text AS evaluation_id FROM platform_listings l WHERE l.product_id=$1 AND l.platform='tiktok_shop'",
      [productId]);
    expect(listing.rows[0]).toMatchObject({ title: 'ชื่อสินค้าไทยจาก meta', description: 'รายละเอียดภาษาไทย', locale: 'th' });
    expect(listing.rows[0]!.evaluation_id).not.toBe(source.rows[0]!.id);
    const copied = await store.pg.query<{ fee_rule_id: string; applied_amount: string }>(
      'SELECT fee_rule_id::text AS fee_rule_id, applied_amount::text AS applied_amount FROM profit_evaluation_rules WHERE evaluation_id=$1',
      [listing.rows[0]!.evaluation_id]);
    expect(copied.rows).toEqual([{ fee_rule_id: fee.rows[0]!.id, applied_amount: '1.2345' }]);
  } finally { await store.close(); }
}, 30000);

test('T47 (f) image fetch strips D27, rejects SVG and enforces the 25MP pixel cap', async () => {
  const fetchSpy = vi.spyOn(globalThis, 'fetch');
  const lookup = vi.spyOn(dns as { lookup: (host: string, options: { all: true }) => Promise<import('node:dns').LookupAddress[]> }, 'lookup');
  try {
    expect(MAX_IMAGE_PIXELS).toBe(25_000_000);
    vi.stubEnv('TRUSTED_PROVIDER_ORIGINS', 'http://127.0.0.1:43210');
    await expect(validateOutboundUrl('http://127.0.0.1:43210/img.png', true))
      .resolves.toMatchObject({ address: '127.0.0.1' });
    await expect(fetchPublicImage('http://127.0.0.1:43210/img.png')).rejects.toMatchObject({ kind: 'config' });
    expect(fetchSpy).not.toHaveBeenCalled();
    lookup.mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
    await expect(fetchPublicImage('https://images.example.org/product.svg')).rejects.toMatchObject({ kind: 'config' });
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockResolvedValueOnce(new Response('<svg xmlns="http://www.w3.org/2000/svg"></svg>',
      { headers: { 'content-type': 'image/svg+xml' } }));
    await expect(fetchPublicImage('https://images.example.org/product.png')).rejects.toMatchObject({ kind: 'validation' });
    const huge = makePng(5001, 5001);
    await expect(inspectRaster(huge)).rejects.toThrow(/像素|超过/);
    await expect(rasterizeToSafePng(huge)).rejects.toThrow(/像素|超过/);
  } finally { vi.unstubAllEnvs(); fetchSpy.mockRestore(); lookup.mockRestore(); }
}, 30000);

test('T47 (f) authenticated source-image proxy returns PNG with nosniff', async () => {
  const dir = await mkdtemp(resolve('tests', '.batch-b-assets-'));
  const assets = new GeneratedAssets(join(dir, 'generated-assets'));
  const { request, base, close } = await start({ assets });
  try {
    const item = await runSandboxProduct(request);
    expect(item.sourceImageProxyUrl).toBe('/api/products/' + item.id + '/source-image');
    const setup = await request('/api/auth/setup', { method: 'POST', body: {
      username: 'boss', displayName: '工作室管理员', password: 'Boss-Pass-2026',
    } });
    expect(setup.status).toBe(201);
    expect(setup.cookie).toBeTruthy();
    const anonymous = await fetch(base + '/api/products/' + item.id + '/source-image');
    expect(anonymous.status).toBe(401);
    const res = await fetch(base + '/api/products/' + item.id + '/source-image', { headers: { Cookie: setup.cookie! } });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    const bytes = Buffer.from(await res.arrayBuffer());
    expect(bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))).toBe(true);
  } finally { await close(); await rm(dir, { recursive: true, force: true }); }
}, 30000);

test('T47 (g) live provider failure never falls back silently to mock', async () => {
  const lookup = vi.spyOn(dns as { lookup: (host: string, options: { all: true }) => Promise<import('node:dns').LookupAddress[]> }, 'lookup')
    .mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
  const fetchSpy = vi.spyOn(globalThis, 'fetch')
    .mockImplementation(async () => new Response('{"error":"down"}', { status: 503 }));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const config = (id: string, mode: 'live' | 'mock', priority: number): ProviderConfig => ({
      id, mode, enabled: true, priority, model: 'sandbox', baseUrl: 'https://api.example.org',
      extraConfig: {}, secret: () => (mode === 'live' ? 'live-secret' : 'mock-secret'),
    });
    const live = new SelectionProvider(config('selection_fastmoss', 'live', 1));
    const mock = new SelectionProvider(config('selection_echotik', 'mock', 2));
    const mockCall = vi.spyOn(mock, 'call');
    const chain = new SelectionProviders([live, mock]);
    await expect(chain.call(1)).rejects.toMatchObject({ kind: 'upstream' });
    expect(mockCall).not.toHaveBeenCalled();
    const liveFx = new FxProvider(config('fx_auto', 'live', 1));
    await expect(liveFx.withFallback()).rejects.toMatchObject({ kind: 'upstream' });
    const mockFx = new FxProvider(config('fx_auto', 'mock', 1));
    expect(await mockFx.withFallback()).toMatchObject({ source: 'mock', verified: false });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  } finally { warn.mockRestore(); fetchSpy.mockRestore(); lookup.mockRestore(); }
}, 30000);

test('T47 (h) provider test defaults to non-billable and paid probe settles budget', async () => {
  const upstream = createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain request */ }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ code: 0 }));
  });
  const port = await listenLoopback(upstream);
  const previousOrigins = process.env.TRUSTED_PROVIDER_ORIGINS;
  process.env.TRUSTED_PROVIDER_ORIGINS = 'http://127.0.0.1:' + port;
  const lookup = vi.spyOn(dns as { lookup: (host: string, options: { all: true }) => Promise<import('node:dns').LookupAddress[]> }, 'lookup')
    .mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
  const { store, request, close } = await start();
  try {
    const nonBillableSecret = randomBytes(12).toString('hex');
    let res = await request('/api/providers/selection_fastmoss', { method: 'PUT', body: {
      mode: 'live', enabled: true, baseUrl: 'https://api.example.org', apiKey: nonBillableSecret,
    } });
    expect(res.status).toBe(200);
    expect(res.text).not.toContain(nonBillableSecret);
    res = await request('/api/providers/selection_fastmoss/test', { method: 'POST', body: {} });
    expect(res.status).toBe(200);
    expect(res.body.test).toMatchObject({ ok: true, mode: 'live', probeMode: 'non_billable', billable: false });
    expect(res.body.item.lastTestStatus).toBe('ok');
    expect(await store.ledger()).toEqual([]);
    expect(await store.policy()).toMatchObject({ reservedCny: 0, settledCny: 0 });
    const paidSecret = randomBytes(12).toString('hex');
    res = await request('/api/providers/feishu_webhook', { method: 'PUT', body: {
      mode: 'live', enabled: true, baseUrl: 'http://127.0.0.1:' + port, apiKey: paidSecret,
    } });
    expect(res.status).toBe(200);
    expect(res.text).not.toContain(paidSecret);
    res = await request('/api/providers/feishu_webhook/test', { method: 'POST', body: { confirmPaidProbe: true } });
    expect(res.status).toBe(200);
    expect(res.body.test).toMatchObject({ ok: true, mode: 'live', probeMode: 'paid', billable: true, costCny: '0.001' });
    expect(res.body.test.ledgerKey).toEqual(expect.any(String));
    const ledger = await store.ledger();
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ provider: 'feishu_webhook', operation: 'provider_probe',
      status: 'settled', costCny: 0.001, idempotencyKey: res.body.test.ledgerKey });
    expect(await store.policy()).toMatchObject({ reservedCny: 0, settledCny: 0.001 });
    res = await request('/api/budget/policy', { method: 'PUT', body: { dailyLimitCny: 0 } });
    expect(res.status).toBe(200);
    const blockedSecret = randomBytes(12).toString('hex');
    res = await request('/api/providers/sourcing_tmapi', { method: 'PUT', body: {
      mode: 'live', enabled: true, baseUrl: 'https://api.example.org', apiKey: blockedSecret,
    } });
    expect(res.status).toBe(200);
    res = await request('/api/providers/sourcing_tmapi/test', { method: 'POST', body: { confirmPaidProbe: true } });
    expect(res.status).toBe(409);
    expect(res.body.error).toContain('预算不足');
    expect(await store.ledger()).toHaveLength(1);
  } finally {
    await close();
    lookup.mockRestore();
    if (previousOrigins === undefined) delete process.env.TRUSTED_PROVIDER_ORIGINS;
    else process.env.TRUSTED_PROVIDER_ORIGINS = previousOrigins;
    await new Promise<void>(resolve => upstream.close(() => resolve()));
  }
}, 45000);

test('T47 migration 0005 is idempotent, keeps existing rows and widens publish statuses', async () => {
  const store = await openDatabase('memory://', createVault(randomBytes(32).toString('hex')));
  try {
    const sql = readFileSync('packages/db/drizzle/0005_batch_b_part1.sql', 'utf8');
    const product = await store.pg.query<{ id: number }>(`INSERT INTO products(source_provider, source_platform,
      source_site_code, source_product_id, title, currency)
      VALUES ('manual','tiktok_shop','VN','VN-T47-MIG','Migration','VND') RETURNING id::int AS id`);
    const productId = product.rows[0]!.id;
    const insertedReceipt = await store.pg.query<{ id: number }>(`INSERT INTO export_receipts(product_id, export_hash)
      VALUES ($1,'t47-legacy-hash') RETURNING id::int AS id`, [productId]);
    const receiptId = insertedReceipt.rows[0]!.id;
    await store.pg.exec(`ALTER TABLE export_receipts DROP COLUMN fee_unverified, DROP COLUMN fee_tier, DROP COLUMN fee_warning;
      ALTER TABLE publish_jobs DROP CONSTRAINT ck_publish_jobs_status;
      ALTER TABLE publish_jobs ADD CONSTRAINT ck_publish_jobs_status CHECK (status IN ('queued','leased','running','succeeded','failed','dead','blocked_budget','needs_reconcile','cancelled'));`);
    await store.pg.exec(sql);
    await store.pg.exec(sql);
    const columns = (await store.pg.query<{ column_name: string; is_nullable: string; column_default: string | null }>(`
      SELECT column_name, is_nullable, column_default FROM information_schema.columns
      WHERE table_name='export_receipts' AND column_name IN ('fee_unverified','fee_tier','fee_warning') ORDER BY column_name`)).rows;
    expect(columns).toEqual([
      { column_name: 'fee_tier', is_nullable: 'NO', column_default: "'non_mall'::text" },
      { column_name: 'fee_unverified', is_nullable: 'NO', column_default: 'false' },
      { column_name: 'fee_warning', is_nullable: 'YES', column_default: null },
    ]);
    const retained = await store.pg.query<{ export_hash: string; fee_unverified: boolean; fee_tier: string; fee_warning: string | null }>(
      'SELECT export_hash, fee_unverified, fee_tier, fee_warning FROM export_receipts WHERE id=$1', [receiptId]);
    expect(retained.rows[0]).toEqual({ export_hash: 't47-legacy-hash', fee_unverified: false, fee_tier: 'non_mall', fee_warning: null });
    const shop = await store.pg.query<{ id: string }>("SELECT id::text AS id FROM shop_accounts WHERE shop_ref='manual-vn-company'");
    const job = await store.pg.query<{ id: string }>(`INSERT INTO publish_jobs(shop_account_id, adapter, job_type,
      idempotency_key, status) VALUES ($1,'tiktok_shop','publish','t47-migration-uncertain','uncertain') RETURNING id::text AS id`,
    [shop.rows[0]!.id]);
    await expect(store.pg.exec("UPDATE publish_jobs SET status='bogus' WHERE id=" + Number(job.rows[0]!.id)))
      .rejects.toThrow(/ck_publish_jobs_status/);
    await store.pg.query("UPDATE export_receipts SET fee_unverified=true, fee_tier='mall', fee_warning='费率待核实' WHERE id=$1", [receiptId]);
    await store.pg.exec(sql);
    const kept = await store.pg.query<{ fee_unverified: boolean; fee_tier: string; fee_warning: string | null }>(
      'SELECT fee_unverified, fee_tier, fee_warning FROM export_receipts WHERE id=$1', [receiptId]);
    expect(kept.rows[0]).toEqual({ fee_unverified: true, fee_tier: 'mall', fee_warning: '费率待核实' });
    const listed = await listExportReceipts(store, { productId });
    expect(listed.items[0]).toMatchObject({ feeUnverified: true, fee_unverified: true, feeTier: 'mall', feeWarning: '费率待核实' });
    expect(await productDetail(store, BigInt(productId))).toBeTruthy();
  } finally { await store.close(); }
}, 30000);

test('T47 (i) export-store recalculated feeTier beats stored evaluation and derives canonical warnings', async () => {
  const { store, request, close } = await start();
  try {
    await configureVnShopFees(store, { verified: true });
    const item = await runSandboxProduct(request);
    await approveDemo(request, item.id);
    const shop = (await request('/api/shops?siteCode=VN')).body.items
      .find((entry: { platform: string }) => entry.platform === 'manual_export');
    await store.pg.query(`UPDATE profit_evaluations
      SET fee_breakdown = jsonb_set(fee_breakdown, '{feeTier}', '"mall"'::jsonb)
      WHERE product_id=$1`, [item.id]);
    const storedMall = (await productDetail(store, BigInt(item.id)))!;
    expect(storedMall.evaluation?.feeTier).toBe('mall');
    const meta = { exportHash: '1'.repeat(64), fileManifest: [], zipSizeBytes: 0 };
    expect(await recordExport(store, storedMall, meta, {
      shopAccountId: shop.id, feeTier: 'non_mall', feeUnverified: false, receipt: { exportedBy: 'tester' },
    })).toBe(true);
    let receipts = await listExportReceipts(store, { productId: item.id });
    expect(receipts.items[0]).toMatchObject({
      feeTier: 'non_mall', feeUnverified: false, fee_unverified: false, feeWarning: null, feeWarnings: [],
    });

    const withUnverifiedRule = {
      ...storedMall,
      evaluation: {
        ...storedMall.evaluation!, feeUnverified: false, fee_unverified: false,
        hasUnverifiedRules: true, unverifiedReasons: ['fee_rule_unverified:1'],
      },
    };
    expect(await recordExport(store, withUnverifiedRule, meta, {
      shopAccountId: shop.id, feeTier: 'non_mall', receipt: { exportedBy: 'tester' },
    })).toBe(true);
    receipts = await listExportReceipts(store, { productId: item.id });
    expect(receipts.items[0]).toMatchObject({
      feeTier: 'non_mall', feeUnverified: true, fee_unverified: true,
      feeWarning: '费率待核实', feeWarnings: ['费率待核实'],
    });
    await expect(recordExport(store, storedMall, meta, {
      shopAccountId: shop.id, feeTier: 'mall', feeUnverified: false,
    })).rejects.toMatchObject({ code: 'fee_tier_mismatch' });
  } finally { await close(); }
}, 45000);
