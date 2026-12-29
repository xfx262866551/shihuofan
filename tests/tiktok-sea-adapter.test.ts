import { expect, test, vi } from 'vitest';
import {
  check48hShippingFeasibility, TikTokShopSEAAdapter, type AdapterContext, type ListingDraft,
  type ShippingFeasibilityInput, type TikTokListingPayload,
} from '../packages/adapters/src/index.js';
import { createApi } from '../apps/api/src/index.js';
import { listenLoopback } from './support/listen.js';
import { createAndRunSandboxPublishJob, productShippingFeasibilityInput, openDatabase, type Database } from '../packages/db/src/index.js';
import { createVault } from '../packages/core/src/index.js';

const baseProduct = { cargoType: 'general', certRequired: false, declaredWeightKg: 0.5, status: 'approved' };
const baseQuote = {
  moq: 1, supportsDropship: true, dispatchHours: 12, leadTimeHours: 24,
  shipFromProvince: '广东', domesticFreightCny: '2.50', priceCny: '12.80', matchStatus: 'match',
};

function feasibility(overrides: {
  product?: Partial<ShippingFeasibilityInput['product']>;
  quote?: Partial<NonNullable<ShippingFeasibilityInput['primaryQuote']>> | null;
} = {}) {
  const quote = overrides.quote === null ? null : { ...baseQuote, ...(overrides.quote ?? {}) };
  return check48hShippingFeasibility({
    product: { ...baseProduct, ...(overrides.product ?? {}) },
    primaryQuote: quote,
  });
}

test('48 小时直邮预检：通过、风险提示与硬拦截原因均为简体中文', () => {
  const pass = feasibility();
  expect(pass).toMatchObject({ feasible: 'pass', estimatedDispatchHours: 12, reasons: [] });
  expect(pass.summary).toBe('满足东南亚 48 小时直邮时效');
  for (const matchStatus of [undefined, null, 'unknown']) {
    expect(feasibility({ quote: { matchStatus } }).feasible).toBe('block');
  }

  const battery = feasibility({ product: { cargoType: 'battery' } });
  expect(battery.feasible).toBe('warn');
  expect(battery.reasons).toContain('带电或液体类需走特货通道，时效可能超过 48 小时');
  const liquid = feasibility({ product: { cargoType: 'liquid' } });
  expect(liquid.feasible).toBe('warn');
  expect(liquid.reasons).toContain('带电或液体类需走特货通道，时效可能超过 48 小时');

  const highMoq = feasibility({ quote: { moq: 10, supportsDropship: false, dispatchHours: 12 } });
  expect(highMoq.feasible).toBe('warn');
  expect(highMoq.reasons).toContain('不支持一件代发且起批量较高，需提前备货以保 48 小时时效');

  const unknownDispatch = feasibility({ quote: { dispatchHours: null, leadTimeHours: null } });
  expect(unknownDispatch).toMatchObject({ feasible: 'warn', estimatedDispatchHours: null });
  expect(unknownDispatch.reasons).toContain('未核实供应商 24 小时内发货能力，请下单前确认');

  const tight = feasibility({ quote: { dispatchHours: 30, leadTimeHours: 30 } });
  expect(tight).toMatchObject({ feasible: 'warn', estimatedDispatchHours: 30 });
  expect(tight.reasons).toContain('发货时效偏紧，建议先备少量现货');
  expect(feasibility({ quote: { dispatchHours: 36 } }).feasible).toBe('warn');
  expect(feasibility({ quote: { dispatchHours: 24 } }).feasible).toBe('pass');
  expect(feasibility({ quote: { dispatchHours: null, leadTimeHours: 30 } })).toMatchObject({
    feasible: 'warn', estimatedDispatchHours: 30,
  });

  const missing = feasibility({ quote: null });
  expect(missing).toMatchObject({ feasible: 'block', estimatedDispatchHours: null });
  expect(missing.reasons).toEqual(['缺少已确认同款的 1688 主报价，无法核验 48 小时发货']);
  const mismatch = feasibility({ quote: { matchStatus: 'uncertain' } });
  expect(mismatch.feasible).toBe('block');
  expect(mismatch.reasons).toContain('缺少已确认同款的 1688 主报价，无法核验 48 小时发货');

  const restricted = feasibility({ product: { cargoType: 'restricted' } });
  expect(restricted.feasible).toBe('block');
  expect(restricted.reasons).toContain('含受限或需资质类目，无法走常规 48 小时直邮');
  const certMissing = feasibility({ product: { certRequired: true } });
  expect(certMissing.feasible).toBe('block');
  expect(certMissing.reasons).toContain('含受限或需资质类目，无法走常规 48 小时直邮');

  const slow = feasibility({ quote: { dispatchHours: 40 } });
  expect(slow).toMatchObject({ feasible: 'block', estimatedDispatchHours: 40 });
  expect(slow.reasons).toContain('供应商发货时效超过 36 小时，存在 48 小时揽收违约风险');
});

const ctx: AdapterContext = {
  shopAccountId: 1, idempotencyKey: 'tiktok_shop:VN:product:8:v1', siteCodes: ['VN'],
  now: new Date('2026-12-27T08:00:00Z'),
};
const draft: ListingDraft = {
  productId: 8, evaluationId: 10, siteCode: 'VN', locale: 'vi', title: 'Bộ lưu trữ nhà bếp',
  description: 'Mô tả', categoryId: '601001', attributes: { material: 'thép' },
  weightKg: 0.5, lengthCm: 10, widthCm: 10, heightCm: 10,
  skus: [{
    skuCode: 'VN-8', specSignature: 'default', price: 200000, currency: 'VND', stock: 5,
    imagePaths: ['https://sandbox.invalid/vn/1.webp', 'https://sandbox.invalid/vn/2.webp'],
  }],
};
const passCheck = check48hShippingFeasibility({ product: baseProduct, primaryQuote: baseQuote });
const shipping = { product: baseProduct, primaryQuote: baseQuote };
const publishDraft = { ...draft, shipping, shippingCheck: passCheck } as ListingDraft;

test('适配器拒绝伪造时效，过滤空图后按原图映射，正式模式先检查绑定', async () => {
  const adapter = new TikTokShopSEAAdapter();
  const input = { title: '商品', weightKg: 1, price: 100, images: ['', ' A ', 'B'], shipping };
  const result = await adapter.checkBeforePublish(ctx, input);
  const [A, B] = await adapter.uploadMedia(['A', 'B']);
  expect(result.mediaUris).toEqual({ A, B });
  const fake = { ...passCheck, feasible: ['pass'] } as unknown as typeof passCheck;
  expect((await adapter.listingCheck({ ...input, shippingCheck: fake })).ok).toBe(false);
  expect((await adapter.listingCheck({ ...input, shipping: undefined, shippingCheck: passCheck })).ok).toBe(false);
  const blocked = { ...input, shipping: { ...shipping, primaryQuote: null }, shippingCheck: passCheck };
  expect(await adapter.listingCheck(blocked)).toMatchObject({ ok: false, shippingCheck: { feasible: 'block' } });
  await expect(new TikTokShopSEAAdapter().checkBeforePublish(ctx, blocked)).rejects.toMatchObject({ code: 'LISTING_CHECK_FAILED' });
  const live = new TikTokShopSEAAdapter('live');
  expect(await live.publishProduct({ ...ctx, siteCodes: ['TH'] }, draft))
    .toMatchObject([{ ok: false, error: { code: 'shop_not_bound' } }]);
});

test('TikTok Shop SEA 模拟适配器端到端：确定性 mock 上传与幂等跳过重复创建', async () => {
  const adapter = new TikTokShopSEAAdapter({ mode: 'sandbox' });
  expect(adapter.capabilities()).toMatchObject({
    platform: 'tiktok_shop', contractVersion: 2, supportsApiPublish: true,
    supportsListingCheck: true, authMode: 'oauth', requiredSiteScopes: ['VN'],
  });

  const mediaA = await adapter.uploadMedia(['https://sandbox.invalid/vn/1.webp', 'https://sandbox.invalid/vn/2.webp']);
  const mediaB = await adapter.uploadMedia(['https://sandbox.invalid/vn/1.webp', 'https://sandbox.invalid/vn/2.webp']);
  expect(mediaA).toEqual(mediaB);
  expect(mediaA[0]).toMatch(/^tos-vn-sim-[0-9a-f]{16}$/);
  await expect(adapter.uploadMedia([])).rejects.toMatchObject({ code: 'MEDIA_EMPTY', class: 'validation' });
  expect(await new TikTokShopSEAAdapter({ mode: 'sandbox', allowEmptyImages: true }).uploadMedia([])).toEqual([]);

  const payload: TikTokListingPayload = {
    idempotencyKey: ctx.idempotencyKey, productId: 8, evaluationId: 10, siteCode: 'VN',
    title: draft.title, description: draft.description, categoryId: draft.categoryId,
    price: 200000, currency: 'VND', weightKg: 0.5,
    images: draft.skus[0]!.imagePaths, shipping, shippingCheck: passCheck,
  };
  const bad = await adapter.listingCheck({ ...payload, title: '', price: 0, weightKg: 0 });
  expect(bad.ok).toBe(false);
  expect(bad.errors).toEqual(expect.arrayContaining(['商品标题不能为空', '商品售价必须大于 0 越南盾', '商品重量必须大于 0']));
  const blocked = await adapter.listingCheck({ ...payload,
    shipping: { ...shipping, primaryQuote: { ...baseQuote, dispatchHours: 40 } } });
  expect(blocked.ok).toBe(false);
  expect(blocked.errors.join('')).toContain('48 小时直邮预检不通过');

  const first = await adapter.publishProduct(ctx, publishDraft);
  expect(first[0]).toMatchObject({ siteCode: 'VN', ok: true });
  const firstData = first[0]!.data!;
  expect(firstData.remoteItemId).toMatch(/^tt-vn-sim-[0-9a-f]{16}$/);
  expect(firstData.reusedExisting).toBe(false);
  expect(firstData.remoteGlobalId).toMatch(/^tt-vn-global-sim-/);
  expect(firstData.uploadedMedia).toHaveLength(2);
  expect(firstData.shippingCheck?.feasible).toBe('pass');

  const existing = await adapter.findExistingListing(ctx.idempotencyKey);
  expect(existing).toMatchObject({ found: true, remoteItemId: firstData.remoteItemId });

  const spy = vi.spyOn(adapter, 'createListing');
  const second = await adapter.publishProduct(ctx, publishDraft);
  expect(spy).not.toHaveBeenCalled();
  expect(second[0]).toMatchObject({ siteCode: 'VN', ok: true });
  expect(second[0]!.data!.reusedExisting).toBe(true);
  expect(second[0]!.data!.remoteItemId).toBe(firstData.remoteItemId);

  const live = new TikTokShopSEAAdapter({ mode: 'live' });
  await expect(live.uploadMedia(['x'])).rejects.toMatchObject({
    code: 'shop_not_bound', class: 'auth',
    message: '尚未绑定越南店铺正式凭证，请先使用模拟校验或导出上架包',
  });
  await expect(live.findExistingListing(ctx.idempotencyKey)).rejects.toMatchObject({ code: 'shop_not_bound' });
  await expect(live.createListing(payload)).rejects.toMatchObject({ code: 'shop_not_bound' });
  const liveResult = await live.publishProduct(ctx, publishDraft);
  expect(liveResult[0]).toMatchObject({ ok: false, error: { code: 'shop_not_bound', class: 'auth' } });
  const liveBound = new TikTokShopSEAAdapter({ mode: 'live', accessToken: 'token', shopCipher: 'cipher' });
  await expect(liveBound.createListing(payload)).rejects.toMatchObject({ code: 'live_mode_unavailable' });
});

interface CallOptions { method?: string; body?: unknown; cookie?: string }
interface CallResult { status: number; body: any; text: string; cookie: string | null }

function cookieFrom(header: string | null) {
  if (!header) return null;
  const matched = header.match(/selection_session=([^;]*)/);
  return matched && matched[1] ? 'selection_session=' + matched[1] : null;
}

async function startApi() {
  const store = await openDatabase('memory://', createVault());
  const api = createApi(store, undefined, { authRequired: true });
  const port = await listenLoopback(api.server);
  const base = 'http://127.0.0.1:' + port;
  const csrfTokens = new Map<string, string>();
  async function request(path: string, opts: CallOptions = {}): Promise<CallResult> {
    const headers: Record<string, string> = {};
    if (opts.cookie) headers.Cookie = opts.cookie;
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    const method = opts.method ?? 'GET';
    if (opts.cookie && method !== 'GET' && method !== 'HEAD') {
      const csrf = csrfTokens.get(opts.cookie);
      if (csrf) headers['X-CSRF-Token'] = csrf;
    }
    const res = await fetch(base + path, {
      method, headers,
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
  return { store, request, close: () => api.close() };
}

async function login(request: (path: string, opts?: CallOptions) => Promise<CallResult>,
  username: string, password: string) {
  const res = await request('/api/auth/login', { method: 'POST', body: { username, password } });
  expect(res.status).toBe(200);
  if (!res.cookie) throw new Error('missing cookie');
  return res.cookie;
}

async function seedProduct(store: Database, suffix: string, overrides: {
  status?: string; cargoType?: string; certRequired?: boolean; quote?: Record<string, unknown> | null;
} = {}) {
  const status = overrides.status ?? 'approved';
  const metrics = { titleVi: 'Bộ lưu trữ nhà bếp ' + suffix, descriptionVi: 'Mô tả sản phẩm',
    claimEvidence: [{ claim: 'Bộ lưu trữ nhà bếp', evidence_type: 'source_image',
      evidence_url: 'https://example.org/source.png', status: 'supported' }],
    review: { action: 'approve', reviewer: 'seed', note: 'fixture', at: new Date().toISOString(),
      confirmQuote: true, confirmFallbackImage: true, fallbackImageConfirmed: true } };
  const inserted = await store.pg.query<{ id: string }>(`
    INSERT INTO products(source_provider, source_platform, source_site_code, source_product_id,
      title, cover_url, category_path, currency, price, cargo_type, cert_required, status, metrics)
    VALUES ('manual', 'tiktok_shop', 'VN', $1, $2, 'https://sandbox.invalid/vn/1.webp',
      '家居厨房', 'VND', 200000, $3, $4, $5, $6::jsonb)
    RETURNING id::text AS id`,
    ['T37-' + suffix, 'Bộ lưu trữ nhà bếp ' + suffix, overrides.cargoType ?? 'general',
      overrides.certRequired ?? false, status,
      JSON.stringify(metrics)],
  );
  const productId = inserted.rows[0]!.id;
  for (const slot of ['main', 'scene', 'detail', 'dimensions', 'usage', 'package']) {
    await store.pg.query(`INSERT INTO media_assets(product_id, site_code, asset_kind, slot, locale, storage_url, status,
        evidence_version, reviewed_by, reviewed_at)
      VALUES ($1, 'VN', 'set_image', $2, 'vi', $3, 'reviewed', 1, 'seed', now())`,
    [productId, slot, 'https://example.org/' + suffix + '-' + slot + '.png']);
  }
  await store.pg.exec(`
    UPDATE fee_rules SET verified_status='verified',
      fixed_amount=CASE WHEN rule_type='shipping_rate_card' THEN 5 ELSE fixed_amount END,
      currency=CASE WHEN rule_type='shipping_rate_card' THEN 'CNY' ELSE currency END,
      effective_from=LEAST(effective_from, (now() AT TIME ZONE 'Asia/Shanghai')::date), effective_to=NULL
    WHERE platform='tiktok_shop' AND site_code='VN' AND listing_tier='non_mall';
    INSERT INTO fx_rates(base_currency, quote_currency, rate, source, as_of)
      VALUES ('VND','CNY','0.0002800000','manual',(now() AT TIME ZONE 'UTC')::date)
      ON CONFLICT (base_currency, quote_currency, as_of) DO UPDATE SET rate=excluded.rate, source=excluded.source;
  `);
  if (overrides.quote !== null) {
    const raw = {
      matchStatus: 'match', dispatchHours: 12, domesticShippingCny: '2.50', priceCny: '12.80',
      ...(overrides.quote ?? {}),
    };
    await store.pg.query(`
      INSERT INTO supplier_quotes(product_id, provider, offer_id, unit_price_cny, is_primary,
        rank_in_product, dropship_ok, moq, ship_from, declared_weight_kg, raw_payload)
      VALUES ($1, '1688_official_ak', $2, '12.80', true, 1, true, 1, '广东', '0.5', $3::jsonb)`,
      [productId, 'offer-' + suffix, JSON.stringify(raw)],
    );
  }
  const snapshot = {
    salePrice: '200000', merchantDiscount: '0', currency: 'VND', fxToCny: '0.0002800000', fxStatus: 'verified',
    purchaseCny: '12.80', domesticShippingCny: '2.50', feeTier: 'non_mall', provisional: false,
    parcel: { weightSource: 'declared_x_buffer', declaredWeightKg: '0.5', bufferFactor: '1.15',
      lengthCm: '10', widthCm: '10', heightCm: '10', volumetricDivisor: 5000, weightRounding: 'ceil_100g' },
    rules: [
      { id: 'fixture-commission', type: 'commission', rate: '0.14', verifiedStatus: 'verified' },
      { id: 'fixture-transaction', type: 'transaction_fee', rate: '0.02', verifiedStatus: 'verified' },
      { id: 'fixture-shipping', type: 'shipping_rate_card', amountCny: '5', verifiedStatus: 'verified' },
    ],
  };
  const feeBreakdown = {
    inputSnapshot: snapshot, weightBreakdown: snapshot.parcel, fees: [], stressResults: [],
    gateResult: 'pass', gateReasons: [], blockingReasons: [], feesVerified: true,
    feeTier: 'non_mall', feeVerified: true, feeUnverified: false, provisional: false, grossWeightKg: '0.5',
  };
  await store.pg.query(`
    INSERT INTO profit_evaluations(product_id, platform, site_code, sale_price, currency,
      fx_to_cny, gross_weight_kg, length_cm, width_cm, height_cm, gate_result, version, input_snapshot, fee_breakdown)
    VALUES ($1, 'manual_export', 'VN', '200000', 'VND', '0.00028', '0.5', '10', '10', '10', 'pass', 1, $2::jsonb, $3::jsonb)`,
    [productId, JSON.stringify(snapshot), JSON.stringify(feeBreakdown)],
  );
  return Number(productId);
}

test('模拟店铺与正式店铺隔离，按站点最新版本拦截，未知同款不放行', async () => {
  const store = await openDatabase('memory://');
  try {
    const productId = await seedProduct(store, 'scope');
    const adapter = new TikTokShopSEAAdapter();
    const publish = (mode: 'sandbox' | 'live') => createAndRunSandboxPublishJob(store, { productId, mode, adapter });
    await store.pg.query("INSERT INTO shop_accounts(platform, site_code, shop_ref, status) VALUES ('tiktok_shop','VN','real','active')");
    await store.pg.query("INSERT INTO profit_evaluations(product_id,platform,site_code,sale_price,currency,fx_to_cny,gate_result,version) VALUES ($1,'manual_export','TH',10,'THB',1,'block',9)", [productId]);
    expect((await publish('sandbox')).job.status).toBe('succeeded');
    expect((await store.pg.query('SELECT shop_ref FROM platform_listings l JOIN shop_accounts s ON l.shop_account_id=s.id')).rows)
      .toEqual([{ shop_ref: 'tiktok-vn-sandbox' }]);
    await expect(publish('live')).rejects.toMatchObject({ code: 'shop_not_bound', status: 400 });
    await store.pg.query("UPDATE shop_accounts SET credentials_enc=decode('01','hex') WHERE shop_ref='real'");
    await expect(publish('live')).rejects.toMatchObject({ code: 'live_mode_unavailable', status: 400 });
    await store.pg.query("INSERT INTO profit_evaluations(product_id,platform,site_code,sale_price,currency,fx_to_cny,gate_result,version) VALUES ($1,'tiktok_shop','VN',10,'VND',1,'block',2)", [productId]);
    await expect(publish('sandbox')).rejects.toThrow(/利润/);
    for (const matchStatus of [null, undefined, ['match']]) {
      const id = await seedProduct(store, 'missing-' + String(matchStatus), { quote: { matchStatus } });
      const input = await productShippingFeasibilityInput(store, id);
      expect(check48hShippingFeasibility(input!).feasible).toBe('block');
    }
  } finally { await store.close(); }
}, 30000);

test('ensureTikTokEvaluation 为 tiktok_shop 评估复制 profit_evaluation_rules 关联', async () => {
  const store = await openDatabase('memory://');
  try {
    const productId = await seedProduct(store, 'rulecopy');
    const fee = await store.pg.query<{ id: string }>('SELECT id::text AS id FROM fee_rules ORDER BY id LIMIT 1');
    const source = await store.pg.query<{ id: string }>(
      "SELECT id::text AS id FROM profit_evaluations WHERE product_id=$1 AND platform='manual_export' ORDER BY id DESC LIMIT 1",
      [productId]);
    await store.pg.query('INSERT INTO profit_evaluation_rules(evaluation_id, fee_rule_id, applied_amount) VALUES ($1,$2,$3)',
      [source.rows[0]!.id, fee.rows[0]!.id, '1.2345']);
    await createAndRunSandboxPublishJob(store, { productId, adapter: new TikTokShopSEAAdapter() });
    const target = await store.pg.query<{ id: string }>(
      "SELECT id::text AS id FROM profit_evaluations WHERE product_id=$1 AND platform='tiktok_shop' ORDER BY id DESC LIMIT 1",
      [productId]);
    expect(target.rows[0]?.id).toBeTruthy();
    const links = await store.pg.query<{ fee_rule_id: string; applied_amount: string }>(
      'SELECT fee_rule_id::text AS fee_rule_id, applied_amount::text AS applied_amount FROM profit_evaluation_rules WHERE evaluation_id=$1',
      [target.rows[0]!.id]);
    expect(links.rows).toEqual([{ fee_rule_id: fee.rows[0]!.id, applied_amount: '1.2345' }]);
  } finally { await store.close(); }
}, 30000);

test('租约过期只接管一次，失去所有权的成功与失败回写都无效，终态及超限任务不重启', async () => {
  const store = await openDatabase('memory://');
  try {
    const productId = await seedProduct(store, 'lease');
    const run = (adapter = new TikTokShopSEAAdapter()) => createAndRunSandboxPublishJob(store, { productId, adapter });
    const first = await run();
    const expire = () => store.pg.query("UPDATE publish_jobs SET status='running',locked_at=now()-interval '2 minutes',lease_expires_at=now()-interval '1 minute',locked_by='old',attempt=1");
    await expire();
    await store.pg.query("UPDATE publish_jobs SET lease_expires_at=now()+interval '1 minute'");
    expect(await run()).toMatchObject({ idempotentReused: true, job: { status: 'running', attempt: 1 } });
    await expire();
    const [a, b] = await Promise.all([run(), run()]);
    expect([a,b].filter(x => !x.idempotentReused)).toHaveLength(1);
    expect((await run()).job).toMatchObject({ id: first.job.id, attempt: 2, status: 'succeeded' });
    for (const status of ['cancelled','dead','needs_reconcile','blocked_budget','failed','running']) {
      await expire();
      await store.pg.query('UPDATE publish_jobs SET status=$1,attempt=$2', [status, ['failed','running'].includes(status) ? 3 : 1]);
      await expect(run()).rejects.toMatchObject({ status: 409 });
    }
    const tokens = new Set<string>();
    for (const fail of [false, true]) {
      await expire();
      const adapter = new TikTokShopSEAAdapter();
      vi.spyOn(adapter, 'findExistingListing').mockImplementationOnce(async () => {
        const active = await store.pg.query<{ locked_by: string }>('SELECT locked_by FROM publish_jobs');
        tokens.add(active.rows[0]!.locked_by);
        await store.pg.query("UPDATE publish_jobs SET locked_by='new-owner'");
        if (fail) throw new Error('interrupted');
        return { found: true, remoteItemId: 'stale' };
      });
      await expect(run(adapter)).rejects.toMatchObject({ status: 409 });
      expect((await store.pg.query<{ status: string; locked_by: string }>('SELECT status,locked_by FROM publish_jobs')).rows)
        .toEqual([{ status: 'running', locked_by: 'new-owner' }]);
      expect((await store.pg.query<{ remote_site_item_id: string }>('SELECT remote_site_item_id FROM platform_listings')).rows[0]!.remote_site_item_id).toBe(first.job.remoteItemId);
    }
    expect(tokens.size).toBe(2);
  } finally { await store.close(); }
}, 30000);

test('旧评估晚于新评估完成也不能覆盖刊登记录', async () => {
  const store = await openDatabase('memory://');
  try {
    const productId = await seedProduct(store, 'race');
    const slow = new TikTokShopSEAAdapter({ lookupExisting: async () => {
      await store.pg.query("INSERT INTO profit_evaluations(product_id,platform,site_code,sale_price,currency,fx_to_cny,gate_result,version) VALUES ($1,'manual_export','VN',200000,'VND',1,'pass',2)", [productId]);
      await createAndRunSandboxPublishJob(store, { productId, adapter: new TikTokShopSEAAdapter() });
      return null;
    } });
    await createAndRunSandboxPublishJob(store, { productId, adapter: slow });
    expect((await store.pg.query('SELECT e.version FROM platform_listings l JOIN profit_evaluations e ON e.id=l.evaluation_id')).rows).toEqual([{ version: 2 }]);
  } finally { await store.close(); }
}, 30000);

test('发布任务 API：48 小时预检、幂等沙盒发布、live 未绑定凭证与 RBAC', async () => {
  const { store, request, close } = await startApi();
  try {
    const setup = await request('/api/auth/setup', { method: 'POST', body: {
      username: 'boss', displayName: '工作室管理员', password: 'Boss-Pass-2026',
    } });
    expect(setup.status).toBe(201);
    const admin = setup.cookie!;
    for (const [username, role] of [['operator1', 'operator'], ['viewer1', 'viewer']] as const) {
      const created = await request('/api/users', { method: 'POST', cookie: admin, body: {
        username, displayName: username, password: 'Role-Pass-2026', role,
      } });
      expect(created.status).toBe(201);
    }
    const operator = await login(request, 'operator1', 'Role-Pass-2026');
    const viewer = await login(request, 'viewer1', 'Role-Pass-2026');

    const productId = await seedProduct(store, 'ok');
    const unapprovedId = await seedProduct(store, 'draft', { status: 'discovered' });
    const archivedId = await seedProduct(store, 'archived', { status: 'archived' });
    const riskyId = await seedProduct(store, 'risk', { cargoType: 'battery', quote: { dispatchHours: 40 } });

    let res = await request('/api/products/' + productId + '/shipping-check');
    expect(res.status).toBe(401);
    res = await request('/api/products/' + productId + '/shipping-check', { cookie: viewer });
    expect(res.status).toBe(200);
    expect(res.body.check).toMatchObject({ feasible: 'pass', estimatedDispatchHours: 12, reasons: [] });
    res = await request('/api/products/' + riskyId + '/shipping-check', { cookie: operator });
    expect(res.status).toBe(200);
    expect(res.body.check.feasible).toBe('block');
    expect(res.body.check.reasons.join('；')).toContain('48 小时');
    res = await request('/api/products/999999/shipping-check', { cookie: admin });
    expect(res.status).toBe(404);

    res = await request('/api/publish-jobs', { cookie: viewer });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ items: [], total: 0 });

    res = await request('/api/publish-jobs', { method: 'POST', body: { productId } });
    expect(res.status).toBe(401);
    res = await request('/api/publish-jobs', { method: 'POST', cookie: viewer, body: { productId } });
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'forbidden', message: '当前只读账号无权执行此操作' });

    res = await request('/api/publish-jobs', { method: 'POST', cookie: operator, body: { productId } });
    expect(res.status).toBe(201);
    expect(res.body.idempotentReused).toBe(false);
    expect(res.body.shippingCheck.feasible).toBe('pass');
    expect(res.body.job).toMatchObject({
      productId, status: 'succeeded', mode: 'sandbox', siteCode: 'VN', platform: 'tiktok_shop',
      triggeredBy: 'operator1',
    });
    const remoteItemId = res.body.job.remoteItemId;
    expect(remoteItemId).toMatch(/^tt-vn-sim-[0-9a-f]{16}$/);
    const shop = await store.pg.query<{ id: number }>("SELECT id FROM shop_accounts WHERE shop_ref='tiktok-vn-sandbox'");
    expect(res.body.job.idempotencyKey).toBe('tiktok_shop:VN:sandbox:shop:' + shop.rows[0]!.id + ':product:' + productId + ':v1');
    const firstJobId = res.body.job.id;

    res = await request('/api/publish-jobs', { method: 'POST', cookie: operator, body: { productId } });
    expect(res.status).toBe(200);
    expect(res.body.idempotentReused).toBe(true);
    expect(res.body.job.id).toBe(firstJobId);
    expect(res.body.job.remoteItemId).toBe(remoteItemId);
    const jobCount = await store.pg.query<{ count: number }>('SELECT count(*)::int AS count FROM publish_jobs');
    expect(jobCount.rows[0]!.count).toBe(1);
    const listings = await store.pg.query<{ remote_site_item_id: string; platform: string; platform_status: string }>(
      "SELECT remote_site_item_id, platform, platform_status FROM platform_listings WHERE product_id=$1",
      [productId]);
    expect(listings.rows).toEqual([{ remote_site_item_id: remoteItemId, platform: 'tiktok_shop', platform_status: 'listed' }]);

    res = await request('/api/publish-jobs?productId=' + productId + '&status=succeeded', { cookie: viewer });
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(1);
    expect(res.body.items[0]).toMatchObject({
      id: firstJobId, productId, remoteItemId, status: 'succeeded', triggeredBy: 'operator1',
    });
    expect(res.body.items[0].productTitle).toContain('Bộ lưu trữ');
    res = await request('/api/publish-jobs?status=unknown', { cookie: viewer });
    expect(res.status).toBe(400);

    res = await request('/api/publish-jobs', { method: 'POST', cookie: admin,
      body: { productId, mode: 'live', siteCode: 'VN' } });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'shop_not_bound',
      message: '尚未绑定越南店铺正式凭证，请先使用模拟校验或导出上架包' });

    await store.pg.query("UPDATE provider_configs SET enabled=true, mode='live', encrypted_secret='fixture', secret_mask='masked' WHERE id='tiktok_vn_shop'");
    const bound = await request('/api/publish-jobs', { method: 'POST', cookie: admin, body: { productId, mode: 'live' } });
    expect(bound.status).toBe(400);
    expect(bound.body).toEqual({ error: 'live_mode_unavailable', message: '正式上架通道尚未开放，请先使用模拟校验或导出上架包' });
    expect((await store.pg.query('SELECT id FROM publish_jobs')).rows).toHaveLength(1);

    res = await request('/api/publish-jobs', { method: 'POST', cookie: operator, body: { productId: unapprovedId } });
    expect(res.status).toBe(409);
    expect(res.body.error).toContain('审核');
    res = await request('/api/publish-jobs', { method: 'POST', cookie: operator, body: { productId: archivedId } });
    expect(res.status).toBe(409);
    expect(res.body.error).toContain('归档');
    res = await request('/api/publish-jobs', { method: 'POST', cookie: operator, body: { productId: 999999 } });
    expect(res.status).toBe(409);
    res = await request('/api/publish-jobs', { method: 'POST', cookie: operator, body: { productId } });
    expect(res.status).toBe(200);
    res = await request('/api/publish-jobs', { method: 'POST', cookie: admin, body: { productId: 0 } });
    expect(res.status).toBe(400);
    res = await request('/api/publish-jobs', { method: 'POST', cookie: admin, body: { productId, siteCode: 'TH' } });
    expect(res.status).toBe(400);
  } finally { await close(); }
}, 60000);
