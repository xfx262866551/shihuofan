import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, stat, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect, test } from 'vitest';
import { createWorker } from '../apps/worker/src/index.js';
import { createApi } from '../apps/api/src/index.js';
import { listenLoopback } from './support/listen.js';
import { openDatabase, productDetail, productEvidence, reviewProduct } from '../packages/db/src/index.js';
import { createVault } from '../packages/core/src/index.js';

test('Phase 1A 手工链路：选品 CSV 导入、1688 报价录入、VND 利润闸门与证据检查 API', async () => {
  const store = await openDatabase('memory://', createVault(randomBytes(32).toString('hex')));
  const api = createApi(store);
  const port = await listenLoopback(api.server);
  const request = async (path: string, method = 'GET', body?: unknown, status = 200) => {
    const res = await fetch('http://127.0.0.1:' + port + '/api' + path, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { 'Content-Type': 'application/json' } });
    const text = await res.text();
    expect(res.status, method + ' ' + path + ' ' + text.slice(0, 160)).toBe(status);
    return text.startsWith('{') ? JSON.parse(text) : text;
  };
  try {
    const csv = [
      'source_product_id,title,price_vnd,units_sold,category_path,cover_url,brand,cargo_type',
      'CSV-1,Áo thun nam,251968,5265,Thời trang,https://p16-oec-va.ibyteimg.com/a.jpeg,,general',
      'CSV-2,"Bình nước, 500ml",99000,120,,,Nike,general',
      'CSV-3,Bad price,-5,10,,,,general',
    ].join('\r\n');
    const imported = await request('/products/import', 'POST', { csv });
    expect(imported.imported).toBe(2);
    expect(imported.skipped).toBe(1);
    expect(imported.errors[0]).toMatchObject({ row: 4 });
    expect(imported.items.map((i: { sourceProductId: string }) => i.sourceProductId)).toEqual(['CSV-1', 'CSV-2']);
    const again = await request('/products/import', 'POST', { csv });
    expect(again).toMatchObject({ imported: 0, duplicates: 2, skipped: 1 });
    const productId = imported.items[0].id;

    const minimalPath = '/products/' + imported.items[1].id + '/quotes';
    const minimal = { offerId: '123', supplierName: '供应商', unitPriceCny: 6, declaredWeightKg: 0.3 };
    for (const patch of [{ lengthCm: 0 }, { widthCm: null }, { heightCm: -1 }, { spec: ' ' },
      { domesticShippingCny: -1 }, { declaredWeightKg: undefined }, { supplierName: '' }, { unitPriceCny: '' }, { offerId: '' }]) {
      await request(minimalPath, 'POST', { ...minimal, ...patch }, 400);
    }
    await request(minimalPath, 'POST', minimal, 201);
    const saved = await store.pg.query<{ raw_payload: Record<string, unknown> }>("SELECT raw_payload FROM supplier_quotes WHERE offer_id='123'");
    expect(saved.rows[0]!.raw_payload).toMatchObject({ spec: '标准款', domesticShippingCny: '0', lengthCm: '0', widthCm: '0', heightCm: '0' });

    const fees = await request('/fees');
    const shipping = fees.items.find((row: { ruleType: string }) => row.ruleType === 'shipping_rate_card');
    expect(shipping).toBeTruthy();
    await request('/fees/' + shipping.id, 'PUT', { currency: 'CNY', fixedAmount: '0', perKgCny: '16', listingTier: 'non_mall' });
    await store.pg.query(`INSERT INTO fx_rates(base_currency, quote_currency, rate, source, as_of)
      VALUES ('VND','CNY','0.0002800000','manual',current_date)
      ON CONFLICT (base_currency, quote_currency, as_of) DO UPDATE SET rate=excluded.rate, source=excluded.source`);

    const recalculated = await request('/products/' + imported.items[1].id + '/evaluate', 'POST');
    expect(recalculated.item.evaluation.gateReasons).toContain('estimated_parcel');
    const quote = {
      detailUrl: 'https://detail.1688.com/offer/887102901234.html?spm=test',
      supplierName: '义乌佳禾日用品厂', title: 'Áo thun nam', spec: 'M',
      unitPriceCny: '28.50', domesticShippingCny: '3.00', declaredWeightKg: '0.35',
      lengthCm: '22', widthCm: '14', heightCm: '8', moq: 2,
    };
    const quoted = await request('/products/' + productId + '/quotes', 'POST', quote, 201);
    expect(quoted.item.status).toBe('sourced');
    expect(quoted.item.quotes).toHaveLength(1);
    expect(quoted.item.quotes[0]).toMatchObject({ provider: 'manual', offerId: '887102901234', isPrimary: true,
      rankInProduct: 1, unitPriceCny: '28.50', declaredWeightKg: '0.35', moq: 2 });
    const second = await request('/products/' + productId + '/quotes', 'POST', {
      ...quote, offerId: '887102909999', detailUrl: undefined, supplierName: '广州悦家供应链',
      unitPriceCny: '31.00', isPrimary: false }, 201);
    expect(second.item.quotes).toHaveLength(2);
    expect(second.item.quotes.find((q: { isPrimary: boolean }) => q.isPrimary).offerId).toBe('887102901234');
    await request('/products/' + productId + '/quotes', 'POST', { ...quote, offerId: 'bad', detailUrl: undefined }, 400);

    const evaluated = await request('/products/' + productId + '/evaluate', 'POST');
    expect(evaluated.item.status).toBe('evaluated');
    expect(evaluated.item.evaluation).toMatchObject({ currency: 'VND', gateResult: 'warn',
      purchaseCny: '28.50', domesticShippingCny: '3.00', fxToCny: '0.0002800000' });
    expect(evaluated.item.evaluation.netProfitCny).toBeTypeOf('string');
    expect(evaluated.item.evaluation.gateReasons).not.toContain('fx_unverified');
    expect(evaluated.item.evaluation.gateReasons.some((reason: string) => reason.startsWith('fee_rule_unverified:'))).toBe(true);

    const evidence = await request('/products/' + productId + '/evidence');
    expect(evidence).toMatchObject({ productId, passed: false, supportedClaims: [], mediaSlots: 0,
      requiredMediaSlots: 6, issues: ['missing_claim_evidence', 'missing_media_slots:0/6'] });
    const path = '/products/' + productId;
    await store.pg.query(`UPDATE products SET status='ready', metrics=metrics || '{"claimEvidence":[{"claim":"旧款","status":"supported","evidence_type":"photo","evidence_url":"old"}]}' WHERE id=$1`, [productId]);
    await store.pg.query(`INSERT INTO media_assets(product_id,asset_kind,slot,locale,storage_url,status)
      VALUES($1,'set_image','main','vi','old','needs_review')`, [productId]);
    const switched = await request(path + '/quotes', 'POST', { ...quote, isPrimary: true,
      detailUrl: undefined, offerId: '887102909999', unitPriceCny: '31.00' }, 201);
    expect(switched.item).toMatchObject({ claimEvidence: [], mediaAssets: [] });
    expect(switched.item.quotes.filter((q: { isPrimary: boolean }) => q.isPrimary)).toHaveLength(1);
    expect(switched.item).toMatchObject({ quoteCount: 2, primaryPriceCny: '31.00', gateResult: null, evaluation: null });
    expect((await request(path + '/evaluate', 'POST')).item.evaluation).toMatchObject({ version: 2, purchaseCny: '31.00' });
    await request(path + '/quotes', 'POST', { ...quote, detailUrl: undefined, offerId: '887102909999', unitPriceCny: 99 }, 201);
    expect((await request(path + '/evaluate', 'POST')).item).toMatchObject({ profitConfidence: 'confirmed_loss',
      evaluation: { version: 3, purchaseCny: '99', gateResult: 'block' } });
    await request(path + '/quotes', 'POST', { ...quote, detailUrl: undefined, offerId: '3' }, 201);
    await request(path + '/quotes', 'POST', { ...quote, detailUrl: undefined, offerId: '4' }, 409);
    for (const patch of [{ detailUrl: 'https://detail.1688.com/offer/123.html.bad' }, { offerId: '1' },
      { unitPriceCny: '10000000000' }, { domesticShippingCny: -1 }, { moq: 1.1 }, { declaredWeightKg: 10000000 },
      { lengthCm: 1000000 }, { widthCm: 0 }, { spec: '' }]) {
      expect((await request(path + '/quotes', 'POST', { ...quote, ...patch }, 400)).error).toMatch(/[\u4e00-\u9fff]/);
    }
    await store.pg.exec("UPDATE fee_rules SET fixed_amount=null, params='{}' WHERE rule_type='shipping_rate_card'");
    expect((await request(path + '/evaluate', 'POST')).item.profitConfidence).toBe('needs_data');
    await request('/pipeline/runs', 'POST', { triggerMode: 'sandbox', maxProducts: 1 }, 201);
    const demo = (await request('/products')).items.find((i: { sourceProductId: string }) => i.sourceProductId === 'VN-DEMO-1');
    await request('/products/' + demo.id + '/quotes', 'POST', quote, 409);
    await request('/products/' + demo.id + '/evaluate', 'POST', {}, 409);
    expect((await store.pg.query('SELECT source FROM fx_rates WHERE as_of=current_date')).rows).toEqual([{ source: 'manual' }]);
    await store.pg.exec("UPDATE fx_rates SET source='mock', as_of=as_of-30");
    const noFreshFx = await request(path + '/evaluate', 'POST');
    expect(noFreshFx.item.profitConfidence).toBe('needs_data');
    expect(noFreshFx.item.missingDataReasons).toContain('missing_fx');
    expect(noFreshFx.item.riskFlags).toContain('missing_fx');
    await store.pg.exec("INSERT INTO fx_rates(base_currency,quote_currency,rate,source,as_of) VALUES ('VND','CNY',0.00028,'fx_auto',current_date-8)");
    const staleFx = await request(path + '/evaluate', 'POST');
    expect(staleFx.item.profitConfidence).toBe('needs_data');
    expect(staleFx.item.missingDataReasons).toContain('missing_fx');
    await store.pg.exec("UPDATE fx_rates SET as_of=current_date-7 WHERE source='fx_auto'");
    expect((await request(path + '/evaluate', 'POST')).item.evaluation.version).toBe(5);
    for (const flag of ['vision_rejected','source_unmatched','image_unchecked','compliance_failed','brand_blacklist']) {
      await store.pg.query('UPDATE products SET risk_flags=ARRAY[$1] WHERE id=$2', [flag, productId]);
      await request(path + '/evaluate', 'POST', {}, 409);
    }
    await store.pg.exec("UPDATE products SET risk_flags='{}',status='sourced',currency='USD'");
    await request(path + '/evaluate', 'POST', {}, 409);
    await store.pg.exec("UPDATE products SET currency='VND',status='compliance_blocked'");
    await request(path + '/evaluate', 'POST', {}, 409);
    await store.pg.exec(`UPDATE products SET status='sourced';
      UPDATE supplier_quotes SET raw_payload=raw_payload || '{"matchStatus":"uncertain"}' WHERE is_primary`);
    await request(path + '/evaluate', 'POST', {}, 409);
    await request(path + '/quotes', 'POST', { ...quote, detailUrl: undefined, offerId: '887102909999' }, 409);
    await store.pg.exec('UPDATE supplier_quotes SET is_primary=false');
    await request(path + '/evaluate', 'POST', {}, 409);
  } finally { await api.close(); }
}, 30000);

test('导入校验整批限制、公式、地址、演示编号、引号与重复行', async () => {
  const store = await openDatabase('memory://');
  const api = createApi(store);
  const port = await listenLoopback(api.server);
  const post = (csv: string, sourceProvider?: string) => fetch('http://127.0.0.1:' + port + '/api/products/import',
    { method: 'POST', body: JSON.stringify({ csv, sourceProvider }) });
  const header = '\uFEFFsource_product_id,title,price_vnd,units_sold,category_path,cover_url,brand,cargo_type\r\n';
  const good = 'x,"杯子, ""大""",120000,1,,,,general';
  try {
    expect((await post('bad')).status).toBe(400);
    const signed = 'cdn,商品,22,,,https://cdn.example.org/a.jpg?token=signature&key=x,,';
    expect(await (await post(header + signed)).json()).toMatchObject({ imported: 1 });
    expect((await post(header + signed.replace('商品', 'token=fixture'))).status).toBe(400);
    expect((await post(header)).status).toBe(400);
    expect((await post(header + good, 'selection_echotik')).status).toBe(400);
    expect((await post(header + 'a'.repeat(1048576))).status).toBe(413);
    expect((await post(header + Array(1001).fill(good).join('\n'))).status).toBe(413);
    const response = await post(header + [good, good, 'y,=1+2,11,,,,,', 'z,a,22,,,https://127.1/a,,',
      't,a,22,,,https://user@example.org/a,,', 'VN-DEMO-1,a,33,,,,,', 'v,a,12.50,,,,,'].join('\r\n'));
    expect(await response.json()).toMatchObject({ imported: 1, duplicates: 1, skipped: 5, items: [{ title: '杯子, "大"' }] });
  } finally { await api.close(); }
}, 30000);

test('证据命令拒绝无效编号和不存在的目录，不创建数据库或输出堆栈', () => {
  const path = resolve('.tmp', 'absent-' + randomBytes(8).toString('hex'));
  for (const args of [['bad'], ['1'], ['1', 'package.json'], ['1', path]]) {
    const result = spawnSync(process.execPath, ['ops/check-evidence.mjs', ...args], { encoding: 'utf8' });
    expect(result.status).toBe(2);
    expect(result.stderr).not.toContain('Error:');
    expect(existsSync(path)).toBe(false);
  }
}, 30000);

test('证据命令只读离线副本，缺证据返回 1，输出不含原始卖点', async () => {
  const dir = await mkdtemp(resolve('tests', '.offline-'));
  try {
    const store = await openDatabase(dir);
    try {
      await store.pg.exec(`INSERT INTO products(source_provider,source_platform,source_site_code,source_product_id,
        currency,price,title,metrics) VALUES('csv_import','tiktok_shop','VN','x','VND',99000,'杯子',
        '{"claimEvidence":[{"claim":"private-note","status":"supported","evidence_type":"measurement","evidence_url":"x"}]}')`);
      await createWorker(store).run({ triggerMode: 'sandbox', maxProducts: 1 });
      const ready = (await productDetail(store, 2n))!;
      await store.pg.exec(`UPDATE products SET metrics=metrics || '{"profitConfidence":"needs_data"}' WHERE id=2`);
      const incomplete = (await productDetail(store, 2n))!;
      expect((await productEvidence(store, incomplete, true)).passed).toBe(false);
      expect(await reviewProduct(store, 2n, 'approve', 'operator', '', { confirmFallbackImage: true })).toBe(false);
      await store.pg.exec(`UPDATE products SET metrics=metrics || '{"profitConfidence":"decidable"}' WHERE id=2`);
      expect(await reviewProduct(store, 2n, 'approve', 'operator', '', {
        confirmFallbackImage: true, expectedEvaluationId: ready.evaluation!.id + 1 })).toBe(false);
      expect(await reviewProduct(store, 2n, 'approve', 'operator', '', { confirmFallbackImage: true })).toBe(true);
    } finally { await store.close(); }
    const ok = spawnSync(process.execPath, ['ops/check-evidence.mjs', '2', dir], { encoding: 'utf8' });
    expect(ok.status).toBe(0);
    expect(JSON.parse(ok.stdout)).toMatchObject({ passed: true, mediaSlots: 6, gatePassed: true });
    const before = await stat(resolve(dir, 'global/pg_control'));
    const result = spawnSync(process.execPath, ['ops/check-evidence.mjs', '1', dir], { encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toMatchObject({ passed: false, supportedClaimCount: 1 });
    expect(result.stdout).not.toContain('private-note');
    expect((await stat(resolve(dir, 'global/pg_control'))).mtimeMs).toBe(before.mtimeMs);
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 60000);
