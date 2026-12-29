import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { createApi } from '../apps/api/src/index.js';
import { listenLoopback } from './support/listen.js';
import { createVault } from '../packages/core/src/index.js';
import {
  assertSchemaCompatible, checkCrossShop, CrossShopError, ensureMediaBlobForAsset, getBudgetCounter,
  getMediaBlobBySha256, InvalidIdError, listActiveDistributions, listExportReceipts,
  markDistributionExported, markDistributionPublished, openDatabase,
  parseSafePositiveId, productDetail, recordExport, releaseDistribution, reserveBudgetCounter,
  reserveDistribution, runMigrations, SchemaIncompatibleError, settleBudgetCounter,
  upsertMediaBlob, type Database,
} from '../packages/db/src/index.js';

interface CallOptions { method?: string; body?: unknown; cookie?: string; csrf?: string | null }
interface CallResult { status: number; body: any; text: string; cookie: string | null; setCookie: string | null }

function cookieFrom(header: string | null) {
  if (!header) return null;
  const matched = header.match(/selection_session=([^;]*)/);
  return matched && matched[1] ? 'selection_session=' + matched[1] : null;
}

async function startApi(options: { authRequired?: boolean; store?: Database } = {}) {
  const store = options.store ?? await openDatabase('memory://', createVault());
  const api = createApi(store, undefined, { authRequired: options.authRequired === true });
  const port = await listenLoopback(api.server);
  const base = 'http://127.0.0.1:' + port;
  const csrfTokens = new Map<string, string>();
  async function request(path: string, opts: CallOptions = {}): Promise<CallResult> {
    const headers: Record<string, string> = {};
    if (opts.cookie) headers.Cookie = opts.cookie;
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    const method = opts.method ?? 'GET';
    if (opts.cookie && method !== 'GET' && method !== 'HEAD') {
      const csrf = opts.csrf === null ? undefined : opts.csrf ?? csrfTokens.get(opts.cookie);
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
    const setCookie = setCookies[0] ?? null;
    const cookie = cookieFrom(setCookie);
    if (cookie && body && typeof body.csrfToken === 'string') csrfTokens.set(cookie, body.csrfToken);
    return { status: res.status, body, text, cookie, setCookie };
  }
  return { store, request, close: () => api.close() };
}

async function setupAdmin(request: (path: string, opts?: CallOptions) => Promise<CallResult>,
  username = 'boss', password = 'Boss-Pass-2026') {
  const res = await request('/api/auth/setup', { method: 'POST', body: { username, displayName: '工作室管理员', password } });
  expect(res.status).toBe(201);
  expect(res.body.capabilities).toMatchObject({ canManageProviders: true, canManageUsers: true,
    canOverrideCrossShop: true, canViewAuditLogs: true, canExport: true, canPublish: true });
  if (!res.cookie) throw new Error('missing admin cookie');
  return res.cookie;
}

async function login(request: (path: string, opts?: CallOptions) => Promise<CallResult>,
  username: string, password: string) {
  const res = await request('/api/auth/login', { method: 'POST', body: { username, password } });
  expect(res.status).toBe(200);
  if (!res.cookie) throw new Error('missing login cookie');
  return res;
}

const REQUIRED_SLOTS = ['main', 'scene', 'detail', 'dimensions', 'usage', 'package'] as const;

function fixtureSnapshot(currency: string, price: number, gateResult: string,
  rules?: Array<Record<string, unknown>>) {
  const fxToCny = currency === 'VND' ? '0.0002800000' : currency === 'THB' ? '0.2050000000' : '1';
  return {
    salePrice: String(price), merchantDiscount: '0', currency, fxToCny, fxStatus: 'verified', minMarginRate: '0.25',
    purchaseCny: '12.80', domesticShippingCny: '2.50', feeTier: 'non_mall', provisional: false,
    parcel: { weightSource: 'declared_x_buffer', declaredWeightKg: '0.5', bufferFactor: '1.15',
      lengthCm: '10', widthCm: '10', heightCm: '10', volumetricDivisor: 5000, weightRounding: 'ceil_100g' },
    rules: rules && rules.length ? rules : [
      { id: 'fixture-commission', type: 'commission', rate: '0.14', verifiedStatus: 'verified' },
      { id: 'fixture-transaction', type: 'transaction_fee', rate: '0.02', verifiedStatus: 'verified' },
      { id: 'fixture-shipping', type: 'shipping_rate_card', amountCny: '5', verifiedStatus: 'verified' },
    ],
    gateResult,
  };
}

async function seedAuthorityProduct(store: Database, suffix: string, options: {
  siteCode?: string; currency?: string; price?: number; status?: string; env?: 'live' | 'sandbox';
  gateResult?: string; mediaStatus?: string; mediaEvidenceVersion?: number; reviewConfirmQuote?: boolean;
  fxKind?: 'fresh' | 'stale' | 'unverified' | 'none';
} = {}) {
  const siteCode = options.siteCode ?? 'VN';
  const currency = options.currency ?? (siteCode === 'TH' ? 'THB' : 'VND');
  const price = options.price ?? (currency === 'THB' ? 1000 : 200000);
  const status = options.status ?? 'approved';
  const gateResult = options.gateResult ?? 'pass';
  const fxKind = options.fxKind ?? 'fresh';
  if (fxKind !== 'none') {
    const source = fxKind === 'unverified' ? 'manual_unverified' : 'manual';
    const asOf = fxKind === 'stale' ? "(now() AT TIME ZONE 'UTC')::date - 10" : "(now() AT TIME ZONE 'UTC')::date";
    const rate = currency === 'THB' ? '0.2050000000' : currency === 'VND' ? '0.0002800000' : '1';
    await store.pg.query(`INSERT INTO fx_rates(base_currency, quote_currency, rate, source, as_of)
      VALUES ($1, 'CNY', $2, $3, ${asOf})
      ON CONFLICT (base_currency, quote_currency, as_of) DO UPDATE SET rate=excluded.rate, source=excluded.source`,
      [currency, rate, source]);
  }
  const metrics = {
    titleVi: 'Bộ lưu trữ ' + suffix, titleZh: '收纳盒 ' + suffix, descriptionVi: 'Mô tả ' + suffix,
    claimEvidence: [{ claim: 'Bộ lưu trữ ' + suffix, evidence_type: 'source_image',
      evidence_url: 'https://example.org/' + suffix + '.png', status: 'supported' }],
    review: { action: 'approve', reviewer: 'seed', note: 'fixture', at: new Date().toISOString(),
      confirmQuote: options.reviewConfirmQuote !== false, confirmFallbackImage: true, fallbackImageConfirmed: true },
    gateResult,
    ...(options.env === 'sandbox' ? { triggerMode: 'sandbox' } : {}),
  };
  const inserted = await store.pg.query<{ id: string }>(`
    INSERT INTO products(source_provider, source_platform, source_site_code, source_product_id,
      title, cover_url, category_path, currency, price, cargo_type, cert_required, status, metrics)
    VALUES ('manual', 'tiktok_shop', $1, $2, $3, $4, '家居厨房', $5, $6, 'general', false, $7, $8::jsonb)
    RETURNING id::text AS id`,[siteCode, 'BC-' + suffix, 'Bộ lưu trữ ' + suffix,
      'https://example.org/' + suffix + '.png', currency, price, status, JSON.stringify(metrics)]);
  const productId = inserted.rows[0]!.id;
  await store.pg.query(`UPDATE fee_rules SET verified_status='verified',
      fixed_amount=CASE WHEN rule_type='shipping_rate_card' THEN 5 ELSE fixed_amount END,
      currency=CASE WHEN rule_type='shipping_rate_card' THEN 'CNY' ELSE currency END,
      effective_from=LEAST(effective_from, (now() AT TIME ZONE 'Asia/Shanghai')::date), effective_to=NULL
    WHERE platform='tiktok_shop' AND site_code=$1 AND listing_tier='non_mall'`, [siteCode]);
  await store.pg.query(`INSERT INTO supplier_quotes(product_id, provider, offer_id, is_primary,
      rank_in_product, dropship_ok, moq, unit_price_cny, raw_payload)
    VALUES ($1, 'manual', $2, true, 1, true, 1, '12.80', $3::jsonb)`,
    [productId, 'offer-' + suffix, JSON.stringify({ provider: 'manual', offerId: 'offer-' + suffix,
      detailUrl: 'https://detail.1688.com/offer/123.html', supplierName: '供应商', title: 'Bộ lưu trữ',
      spec: 'M', unitPriceCny: '12.80', domesticShippingCny: '2.50', declaredWeightKg: '0.5',
      moq: 1, lengthCm: '10', widthCm: '10', heightCm: '10', isPrimary: true, rankInProduct: 1,
      matchStatus: 'match', sandbox: false, dispatchHours: 12, leadTimeHours: 12,
      supportsDropship: true, shipFromProvince: '广东', domesticFreightCny: '2.50', priceCny: '12.80' })]);
  const ruleRows = await store.pg.query<{ id: string; rule_type: string; rate: string | null; fixed_amount: string | null }>(
    `SELECT DISTINCT ON (rule_type) id::text AS id, rule_type, rate::text AS rate, fixed_amount::text AS fixed_amount
     FROM fee_rules WHERE platform='tiktok_shop' AND site_code=$1 AND listing_tier='non_mall'
       AND verified_status='verified'
       AND effective_from <= (now() AT TIME ZONE 'Asia/Shanghai')::date
       AND (effective_to IS NULL OR effective_to >= (now() AT TIME ZONE 'Asia/Shanghai')::date)
     ORDER BY rule_type, effective_from DESC, id DESC`, [siteCode]);
  const snapshotRules = ruleRows.rows.map(rule => rule.rule_type === 'shipping_rate_card'
    ? { id: rule.id, type: 'shipping_rate_card', amountCny: rule.fixed_amount ?? '5', verifiedStatus: 'verified' }
    : { id: rule.id, type: rule.rule_type, rate: rule.rate ?? '0', verifiedStatus: 'verified' });
  const snapshot = fixtureSnapshot(currency, price, gateResult, snapshotRules);
  const feeBreakdown = { inputSnapshot: snapshot, weightBreakdown: snapshot.parcel, fees: [], stressResults: [],
    gateResult, gateReasons: [], blockingReasons: gateResult === 'block' ? ['negative_profit'] : [],
    feeTier: 'non_mall', feeVerified: true, feeUnverified: false, provisional: false,
    purchaseCny: snapshot.purchaseCny, domesticShippingCny: snapshot.domesticShippingCny,
    grossWeightKg: '0.5', volumetricWeightKg: '0.2', chargeableWeightKg: '0.5',
    netProfitCny: gateResult === 'block' ? '-1.00' : '20.00', netMarginRate: gateResult === 'block' ? '-0.010000' : '0.250000' };
  await store.pg.query(`INSERT INTO profit_evaluations(product_id, platform, site_code, sale_price,
      currency, fx_to_cny, fx_rate_id, gross_weight_kg, length_cm, width_cm, height_cm, gate_result, version,
      input_snapshot, fee_breakdown)
    VALUES ($1, 'manual_export', $2, $3, $4, $5,
      (SELECT id FROM fx_rates WHERE base_currency=$4 AND quote_currency='CNY'
        ORDER BY as_of DESC, id DESC LIMIT 1),
      '0.5', '10', '10', '10', $6, 1, $7::jsonb, $8::jsonb)`,
    [productId, siteCode, price, currency, snapshot.fxToCny, gateResult, JSON.stringify(snapshot), JSON.stringify(feeBreakdown)]);
  for (const slot of REQUIRED_SLOTS) {
    const storageUrl = 'https://example.org/' + suffix + '-' + slot + '.png';
    const blob = await ensureMediaBlobForAsset(store, { storageUrl, generationToken: suffix + ':' + slot });
    const mediaStatus = options.mediaStatus ?? 'reviewed';
    await store.pg.query(`INSERT INTO media_assets(product_id, site_code, asset_kind, slot, locale,
        storage_url, blob_id, evidence_version, status, reviewed_by, reviewed_at)
      VALUES ($1, $2, 'set_image', $3, 'vi', $4, $5, $6, $7, $8, $9)`,
      [productId, siteCode, slot, storageUrl, blob ? String(blob.id) : null,
        options.mediaEvidenceVersion ?? 1, mediaStatus,
        mediaStatus === 'reviewed' ? 'seed' : null, mediaStatus === 'reviewed' ? new Date() : null]);
  }
  return Number(productId);
}

test('(a) 迁移幂等、schema_migrations 台账、零 DDL 启动与兼容版本区间', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'batch-c-zero-ddl-'));
  const vault = createVault();
  try {
    const first = await openDatabase(dir, vault);
    const ledger = await first.pg.query<{ version: string; checksum: string }>(
      'SELECT version, checksum FROM schema_migrations ORDER BY version');
    expect(ledger.rows.map(row => row.version)).toEqual(['0000','0001','0002','0003','0004','0005','0006','0007','0008']);
    expect(ledger.rows.every(row => /^[0-9a-f]{64}$/.test(row.checksum))).toBe(true);
    const again = await runMigrations(first.pg);
    expect(again.applied).toEqual([]);
    expect(again.alreadyApplied).toHaveLength(9);
    expect(again.currentVersion).toBe(8);
    expect(await assertSchemaCompatible(first.pg)).toEqual({ version: 8, min: 7, max: 8 });
    await first.pg.exec('DROP TABLE audit_logs');
    await first.close();

    const reopened = await openDatabase(dir, vault, { autoMigrate: false });
    const dropped = await reopened.pg.query<{ table: string | null }>(
      "SELECT to_regclass('public.audit_logs')::text AS table");
    expect(dropped.rows[0]?.table).toBeNull();
    const ledgerAfter = await reopened.pg.query<{ count: number }>('SELECT count(*)::int AS count FROM schema_migrations');
    expect(ledgerAfter.rows[0]?.count).toBe(9);
    await reopened.close();

    const broken = await openDatabase('memory://', vault);
    await broken.pg.query("DELETE FROM schema_migrations WHERE version IN ('0007','0008')");
    await expect(assertSchemaCompatible(broken.pg)).rejects.toBeInstanceOf(SchemaIncompatibleError);
    await expect(assertSchemaCompatible(broken.pg)).rejects.toThrow(/Incompatible schema version 6/);
    await broken.pg.query("INSERT INTO schema_migrations(version, checksum) VALUES ('0099', repeat('a',64))");
    await expect(assertSchemaCompatible(broken.pg)).rejects.toThrow(/Incompatible schema version 99/);
    await broken.close();

    const missing = await openDatabase('memory://', vault, { autoMigrate: false }).catch(error => error);
    expect(missing).toBeInstanceOf(SchemaIncompatibleError);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}, 60000);

test('(b) 高风险动作写入审计日志，审计查询仅管理员可用', async () => {
  const { store, request, close } = await startApi({ authRequired: true });
  try {
    const admin = await setupAdmin(request);
    let res = await request('/api/users', { method: 'POST', cookie: admin, body: {
      username: 'audit_op', displayName: '审计运营', password: 'Op-Pass-2026', role: 'operator' } });
    expect(res.status).toBe(201);
    const operatorId = res.body.user.id;
    res = await request('/api/users', { method: 'POST', cookie: admin, body: {
      username: 'audit_view', displayName: '审计只读', password: 'View-Pass-2026', role: 'viewer' } });
    expect(res.status).toBe(201);
    res = await request('/api/users/' + operatorId, { method: 'PATCH', cookie: admin,
      body: { displayName: '审计运营改' } });
    expect(res.status).toBe(200);

    res = await request('/api/auth/login', { method: 'POST',
      body: { username: 'audit_op', password: 'Wrong-Pass-2026' } });
    expect(res.status).toBe(401);
    let loggedIn = await login(request, 'audit_op', 'Op-Pass-2026');
    const operator = loggedIn.cookie!;
    res = await request('/api/auth/password', { method: 'POST', cookie: operator,
      body: { currentPassword: 'Op-Pass-2026', newPassword: 'Op-Pass-2027' } });
    expect(res.status).toBe(200);
    const rotatedOperator = res.cookie!;
    const viewerLogin = await login(request, 'audit_view', 'View-Pass-2026');
    const viewer = viewerLogin.cookie!;
    loggedIn = await login(request, 'boss', 'Boss-Pass-2026');
    const adminLogin = loggedIn.cookie!;
    expect(adminLogin).toBeTruthy();

    res = await request('/api/providers/llm_primary', { method: 'PUT', cookie: admin,
      body: { mode: 'live', model: 'audit-model' } });
    expect(res.status).toBe(200);
    res = await request('/api/providers/llm_primary/test', { method: 'POST', cookie: admin,
      body: { confirmPaidProbe: true } });
    expect(res.status).toBe(200);
    expect(res.body.test.ok).toBe(false);
    res = await request('/api/budget/policy', { method: 'PUT', cookie: admin,
      body: { dailyLimitCny: 88 } });
    expect(res.status).toBe(200);

    res = await request('/api/pipeline/runs', { method: 'POST', cookie: admin,
      body: { siteCode: 'VN', triggerMode: 'sandbox', maxProducts: 1 } });
    expect(res.status).toBe(201);
    expect(res.body.run.status).toBe('completed');
    const blobs = await store.pg.query<{ assets: number; blobs: number }>(`SELECT
      (SELECT count(*)::int FROM media_assets WHERE blob_id IS NOT NULL) AS assets,
      (SELECT count(*)::int FROM media_blobs) AS blobs`);
    expect(blobs.rows[0]!.assets).toBeGreaterThan(0);
    expect(blobs.rows[0]!.blobs).toBeGreaterThan(0);
    res = await request('/api/products?status=ready', { cookie: admin });
    expect(res.status).toBe(200);
    const product = res.body.items[0];
    expect(product).toBeTruthy();
    res = await request('/api/products/' + product.id + '/review', { method: 'POST', cookie: admin,
      body: { action: 'approve', note: '审计导出审核', confirmFallbackImage: true } });
    expect(res.status).toBe(200);
    res = await request('/api/products/' + product.id + '/export', { method: 'POST', cookie: admin,
      body: { format: 'csv', confirmCrossShop: true } });
    expect(res.status).toBe(200);
    const publishProductId = await seedAuthorityProduct(store, 'audit-publish');
    res = await request('/api/publish-jobs', { method: 'POST', cookie: admin, body: { productId: publishProductId } });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    res = await request('/api/publish-jobs', { method: 'POST', cookie: admin, body: { productId: publishProductId } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.idempotentReused).toBe(true);

    res = await request('/api/audit-logs?limit=200', { cookie: admin });
    expect(res.status).toBe(200);
    expect(res.body.items.length).toBeGreaterThan(0);
    expect(res.body.total).toBeGreaterThanOrEqual(res.body.items.length);
    const actions = new Set(res.body.items.map((item: { action: string }) => item.action));
    for (const action of ['auth.login', 'auth.password_change', 'user.create', 'user.update',
      'provider.update', 'provider.test_paid', 'export.cross_shop_override', 'publish.create',
      'publish.reconcile', 'budget.cap_update']) {
      expect(actions.has(action), action).toBe(true);
    }
    expect(res.body.items.some((item: { action: string; outcome: string }) =>
      item.action === 'auth.login' && item.outcome === 'failure')).toBe(true);
    const serialized = JSON.stringify(res.body.items);
    for (const secret of ['Boss-Pass-2026', 'Op-Pass-2026', 'Op-Pass-2027', 'View-Pass-2026', 'Wrong-Pass-2026']) {
      expect(serialized).not.toContain(secret);
    }
    expect(serialized).not.toMatch(/"(?:password|apiKey|token|secret)"/i);

    res = await request('/api/audit-logs?action=auth.login&limit=1', { cookie: admin });
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0].action).toBe('auth.login');
    expect(res.body.total).toBeGreaterThanOrEqual(2);
    const firstId = res.body.items[0].id;
    res = await request('/api/audit-logs?action=auth.login&limit=1&offset=1', { cookie: admin });
    expect(res.status).toBe(200);
    expect(res.body.items[0].id).not.toBe(firstId);

    expect((await request('/api/audit-logs')).status).toBe(401);
    expect((await request('/api/audit-logs', { cookie: rotatedOperator })).status).toBe(403);
    expect((await request('/api/audit-logs', { cookie: viewer })).status).toBe(403);
  } finally { await close(); }
}, 90000);

test('(c) 分发记录按店铺唯一、D34 跨店覆盖仅管理员、纯利润导出不预占', async () => {
  const store = await openDatabase('memory://', createVault());
  try {
    const productId = await seedAuthorityProduct(store, 'dist');
    const shopA = await store.pg.query<{ id: string }>("SELECT id::text AS id FROM shop_accounts WHERE site_code='VN' ORDER BY id LIMIT 1");
    const shopARow = shopA.rows[0]!.id;
    const insertedB = await store.pg.query<{ id: string }>(`INSERT INTO shop_accounts(platform, site_code, shop_ref, shop_name, status)
      VALUES ('manual_export', 'VN', 'dist-shop-b', '分发二店', 'active') RETURNING id::text AS id`);
    const shopB = Number(insertedB.rows[0]!.id);
    const shopANumber = Number(shopARow);
    const reserved = await reserveDistribution(store, { productId, shopAccountId: shopANumber });
    expect(reserved.status).toBe('reserved');
    expect(reserved.dataEnvironment).toBe('live');
    const repeated = await reserveDistribution(store, { productId, shopAccountId: shopANumber });
    expect(repeated.id).toBe(reserved.id);
    await expect(store.pg.query(`INSERT INTO distribution_records(product_id, site_code, shop_account_id, status)
      VALUES ($1, 'VN', $2, 'reserved')`, [String(productId), String(shopANumber)])).rejects.toThrow(/uq_distribution_active_shop_product|duplicate key/i);
    const shopBRecord = await reserveDistribution(store, { productId, shopAccountId: shopB, dataEnvironment: 'sandbox' });
    expect(shopBRecord.id).not.toBe(reserved.id);
    expect(shopBRecord.dataEnvironment).toBe('sandbox');

    await expect(checkCrossShop(store, productId, 'VN', shopB, false)).rejects.toBeInstanceOf(CrossShopError);
    await expect(checkCrossShop(store, productId, 'VN', shopB, true, 'operator'))
      .rejects.toMatchObject({ status: 403, code: 'forbidden' });
    await expect(checkCrossShop(store, productId, 'VN', shopB, true, 'admin')).resolves.toBeUndefined();

    await releaseDistribution(store, { productId, shopAccountId: shopANumber });
    const active = await listActiveDistributions(store, { productId });
    expect(active.some(row => row.id === reserved.id)).toBe(false);
    expect(active.some(row => row.id === shopBRecord.id)).toBe(true);
    const reservedAgain = await reserveDistribution(store, { productId, shopAccountId: shopANumber });
    expect(reservedAgain.id).not.toBe(reserved.id);
    await releaseDistribution(store, { productId, shopAccountId: shopB });

    const item = await productDetail(store, BigInt(productId));
    expect(item).toBeTruthy();
    const before = await store.pg.query<{ count: number }>('SELECT count(*)::int AS count FROM distribution_records');
    const exported = await recordExport(store, item!, {
      exportHash: 'b'.repeat(64), fileManifest: [], zipSizeBytes: 0,
    }, { profitOnly: true, shopAccountId: shopANumber, siteCode: 'VN', dataEnvironment: item!.dataEnvironment,
      receipt: { exportedBy: 'seed' } });
    expect(exported).toBe(true);
    const after = await store.pg.query<{ count: number }>('SELECT count(*)::int AS count FROM distribution_records');
    expect(after.rows[0]!.count).toBe(before.rows[0]!.count);
    const receipts = await listExportReceipts(store, { productId });
    expect(receipts.items.length).toBeGreaterThan(0);
    expect(receipts.items[0]!.dataEnvironment).toBe(item!.dataEnvironment);
  } finally { await store.close(); }
}, 60000);

test('(d) 媒体 blob 去重、重新生成资产不折叠与证据过期标记', async () => {
  const store = await openDatabase('memory://', createVault());
  try {
    const sha = 'a'.repeat(64);
    const blobOne = await upsertMediaBlob(store, { sha256: sha, mimeType: 'image/png', byteSize: 128,
      width: 32, height: 32, storagePath: '/api/assets/one.png' });
    const blobTwo = await upsertMediaBlob(store, { sha256: sha, mimeType: 'image/png', byteSize: 128,
      width: 32, height: 32, storagePath: '/api/assets/two.png' });
    expect(blobTwo.id).toBe(blobOne.id);
    expect(await getMediaBlobBySha256(store, sha)).toMatchObject({ id: blobOne.id, storagePath: '/api/assets/two.png' });
    const blobCount = await store.pg.query<{ count: number }>('SELECT count(*)::int AS count FROM media_blobs WHERE sha256=$1', [sha]);
    expect(blobCount.rows[0]!.count).toBe(1);
    const locatorOne = await ensureMediaBlobForAsset(store, { storageUrl: '/api/assets/shared.png' });
    const locatorTwo = await ensureMediaBlobForAsset(store, { storageUrl: '/api/assets/shared.png' });
    expect(locatorOne).toBeNull();
    expect(locatorTwo).toBeNull();
    const tokenOne = await ensureMediaBlobForAsset(store, {
      storageUrl: 'https://example.org/same-path.png', generationToken: 'generation-1' });
    const tokenTwo = await ensureMediaBlobForAsset(store, {
      storageUrl: 'https://example.org/same-path.png', generationToken: 'generation-2' });
    expect(tokenOne?.id).toBeTypeOf('number');
    expect(tokenTwo?.id).toBeTypeOf('number');
    expect(tokenOne?.id).not.toBe(tokenTwo?.id);

    const productId = await seedAuthorityProduct(store, 'media');
    const baseAssets = await store.pg.query<{ count: number }>('SELECT count(*)::int AS count FROM media_assets WHERE product_id=$1', [String(productId)]);
    expect(baseAssets.rows[0]!.count).toBe(6);
    const regeneratedBlob = await ensureMediaBlobForAsset(store, {
      storageUrl: 'https://example.org/media-regen.png', generationToken: 'regen-v1' });
    await store.pg.query(`INSERT INTO media_assets(product_id, site_code, asset_kind, slot, locale,
        storage_url, prompt, blob_id, evidence_version, status, reviewed_by, reviewed_at)
      VALUES ($1, 'VN', 'set_image', 'main', 'vi', 'https://example.org/media-regen.png', 'regen', $2, 1,
        'reviewed', 'seed', now())`, [String(productId), regeneratedBlob ? String(regeneratedBlob.id) : null]);
    await store.pg.query(`INSERT INTO media_assets(product_id, site_code, asset_kind, slot, locale,
        storage_url, prompt, blob_id, evidence_version, status, reviewed_by, reviewed_at)
      VALUES ($1, 'VN', 'set_image', 'main', 'vi', 'https://example.org/media-regen-v2.png', 'regen', $2, 2,
        'reviewed', 'seed', now())`, [String(productId), regeneratedBlob ? String(regeneratedBlob.id) : null]);
    const allAssets = await store.pg.query<{ count: number }>('SELECT count(*)::int AS count FROM media_assets WHERE product_id=$1', [String(productId)]);
    expect(allAssets.rows[0]!.count).toBe(8);
    const detail = await productDetail(store, BigInt(productId));
    expect(detail?.evidenceVersion).toBe(2);
    expect(detail?.mediaAssets.some(asset => asset.evidenceVersion === 2 && asset.stale === false)).toBe(true);
    expect(detail?.mediaAssets.some(asset => asset.evidenceVersion === 1 && asset.stale === true)).toBe(true);
    expect(detail?.mediaAssets.every(asset => typeof asset.blobId === 'number')).toBe(true);
    expect(detail?.exportBlockers.some(blocker => blocker.code === 'media_stale')).toBe(true);
  } finally { await store.close(); }
}, 60000);

test('(e) budget_counters CHECK 约束与原子预占护栏', async () => {
  const store = await openDatabase('memory://', createVault());
  try {
    await store.pg.query(`INSERT INTO budget_counters(counter_key, period_type, period_key, currency,
        cap_cny, settled_cny, reserved_cny, uncertain_settled_cny)
      VALUES ('check:day:2026-01-01','day','2026-01-01','CNY',10,4,3,2)`);
    await expect(store.pg.query(`INSERT INTO budget_counters(counter_key, period_type, period_key, currency,
        cap_cny, settled_cny, reserved_cny, uncertain_settled_cny)
      VALUES ('check:day:over','day','2026-01-02','CNY',10,5,4,2)`)).rejects.toThrow(/ck_budget_counters_cap/);
    await expect(store.pg.query(`UPDATE budget_counters SET reserved_cny=5 WHERE counter_key='check:day:2026-01-01'`))
      .rejects.toThrow(/ck_budget_counters_cap/);
    await expect(store.pg.query(`UPDATE budget_counters SET settled_cny=-1 WHERE counter_key='check:day:2026-01-01'`))
      .rejects.toThrow(/ck_budget_counters_nonneg/);
    await store.pg.query(`INSERT INTO budget_counters(counter_key, period_type, period_key, currency, cap_cny)
      VALUES ('guard:day:2026-01-01','day','2026-01-01','CNY',10)`);
    expect(await reserveBudgetCounter(store, { counterKey: 'guard:day:2026-01-01', amountCny: '6' })).toBe('reserved');
    expect(await reserveBudgetCounter(store, { counterKey: 'guard:day:2026-01-01', amountCny: '5' })).toBe('blocked_budget');
    await expect(reserveBudgetCounter(store, { counterKey: 'guard:day:2026-01-01', amountCny: '0.00001' }))
      .rejects.toThrow(/4 位小数/);
    expect(await reserveBudgetCounter(store, {
      counterKey: 'guard:day:2026-01-01', capCny: '5', amountCny: '0.5',
    })).toBe('blocked_budget');
    expect(await getBudgetCounter(store, { counterKey: 'guard:day:2026-01-01' })).toMatchObject({
      capCny: '10.0000', reservedCny: '6.0000', settledCny: '0.0000' });
    expect(await reserveBudgetCounter(store, {
      counterKey: 'settle:day:2026-01-01', capCny: '10', amountCny: '6', key: 'reservation-1',
    })).toBe('reserved');
    expect(await reserveBudgetCounter(store, {
      counterKey: 'settle:day:2026-01-01', amountCny: '4', key: 'reservation-2',
    })).toBe('reserved');
    expect(await settleBudgetCounter(store, {
      counterKey: 'settle:day:2026-01-01', key: 'reservation-1', reservedCny: '6', settledCny: '6',
    })).toBe('settled');
    expect(await settleBudgetCounter(store, {
      counterKey: 'settle:day:2026-01-01', key: 'reservation-1', reservedCny: '6', settledCny: '6',
    })).toBe('blocked_budget');
    expect(await getBudgetCounter(store, { counterKey: 'settle:day:2026-01-01' })).toMatchObject({
      capCny: '10.0000', reservedCny: '4.0000', settledCny: '6.0000' });
  } finally { await store.close(); }
}, 60000);

test('(f) 导出回执 bigint 编号与 API 拒绝超出安全整数的编号', async () => {
  const { store, request, close } = await startApi({ store: await openDatabase('memory://', createVault()) });
  try {
    expect(() => parseSafePositiveId('9007199254740993')).toThrow(InvalidIdError);
    expect(() => parseSafePositiveId('999999999999999999')).toThrow(InvalidIdError);
    expect(parseSafePositiveId('9007199254740991')).toBe(Number.MAX_SAFE_INTEGER);
    const columns = await store.pg.query<{ column_name: string; data_type: string }>(`SELECT column_name, data_type
      FROM information_schema.columns WHERE table_schema='public' AND table_name='export_receipts'
      AND column_name IN ('product_id','evaluation_id') ORDER BY column_name`);
    expect(columns.rows).toEqual([
      { column_name: 'evaluation_id', data_type: 'bigint' },
      { column_name: 'product_id', data_type: 'bigint' },
    ]);
    const bigId = '9007199254740993';
    await store.pg.query(`INSERT INTO products(id, source_provider, source_platform, source_site_code,
        source_product_id, title) VALUES ($1, 'manual', 'tiktok_shop', 'VN', 'BIG-ID-1', 'Big ID')`, [bigId]);
    const inserted = await store.pg.query<{ id: string }>(`INSERT INTO export_receipts(product_id, site_code, export_hash)
      VALUES ($1, 'VN', 'big-hash') RETURNING id::text AS id`, [bigId]);
    const stored = await store.pg.query<{ product_id: string }>('SELECT product_id::text AS product_id FROM export_receipts WHERE id=$1',
      [inserted.rows[0]!.id]);
    expect(stored.rows[0]!.product_id).toBe(bigId);
    let res = await request('/api/products/9007199254740993');
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_id');
    res = await request('/api/products/999999999999999999');
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_id');
    res = await request('/api/products/9007199254740991');
    expect(res.status).toBe(404);
  } finally { await close(); }
}, 60000);

test('(g) 后端权限能力、数据环境筛选与导出阻断原因', async () => {
  const { store, request, close } = await startApi({ authRequired: true });
  try {
    const admin = await setupAdmin(request);
    let res = await request('/api/users', { method: 'POST', cookie: admin, body: {
      username: 'cap_op', displayName: '能力运营', password: 'Op-Pass-2026', role: 'operator' } });
    expect(res.status).toBe(201);
    res = await request('/api/users', { method: 'POST', cookie: admin, body: {
      username: 'cap_view', displayName: '能力只读', password: 'View-Pass-2026', role: 'viewer' } });
    expect(res.status).toBe(201);
    const operatorLogin = await login(request, 'cap_op', 'Op-Pass-2026');
    const viewerLogin = await login(request, 'cap_view', 'View-Pass-2026');
    const operator = operatorLogin.cookie!;
    const viewer = viewerLogin.cookie!;
    expect(operatorLogin.body.capabilities).toMatchObject({ canManageProviders: false, canManageUsers: false,
      canOverrideCrossShop: false, canViewAuditLogs: false, canExport: true, canPublish: true,
      canEditQuote: true, canApproveMedia: true, canArchive: true });
    expect(viewerLogin.body.capabilities).toMatchObject({ canExport: false, canPublish: false,
      canEditQuote: false, canApproveMedia: false, canArchive: false, canOverrideCrossShop: false });

    const cleanId = await seedAuthorityProduct(store, 'cap-clean');
    const sandboxId = await seedAuthorityProduct(store, 'cap-sandbox', { env: 'sandbox' });
    const archivedId = await seedAuthorityProduct(store, 'cap-archived', { status: 'archived' });
    const mediaId = await seedAuthorityProduct(store, 'cap-media', { mediaStatus: 'needs_review' });
    const fxUnverifiedId = await seedAuthorityProduct(store, 'cap-fx-u', { currency: 'USD', price: 100, fxKind: 'unverified' });
    const fxStaleId = await seedAuthorityProduct(store, 'cap-fx-s', { siteCode: 'TH', currency: 'THB', price: 1000, fxKind: 'stale' });
    const profitId = await seedAuthorityProduct(store, 'cap-profit', { gateResult: 'block' });
    const staleId = await seedAuthorityProduct(store, 'cap-stale', { mediaEvidenceVersion: 1 });
    const staleBlob = await ensureMediaBlobForAsset(store, {
      storageUrl: 'https://example.org/cap-stale-v2.png', generationToken: 'cap-stale-v2' });
    await store.pg.query(`INSERT INTO media_assets(product_id, site_code, asset_kind, slot, locale,
        storage_url, prompt, blob_id, evidence_version, status, reviewed_by, reviewed_at)
      VALUES ($1, 'VN', 'set_image', 'main', 'vi', 'https://example.org/cap-stale-v2.png', 'v2', $2, 2,
        'reviewed', 'seed', now())`, [String(staleId), staleBlob ? String(staleBlob.id) : null]);

    res = await request('/api/auth/me', { cookie: admin });
    expect(res.status).toBe(200);
    expect(res.body.capabilities).toMatchObject({ canManageProviders: true, canManageUsers: true,
      canOverrideCrossShop: true, canViewAuditLogs: true, canExport: true, canPublish: true,
      canEditQuote: true, canApproveMedia: true, canArchive: true });
    res = await request('/api/auth/me', { cookie: operator });
    expect(res.body.capabilities).toMatchObject({ canManageProviders: false, canManageUsers: false,
      canOverrideCrossShop: false, canViewAuditLogs: false, canExport: true });
    res = await request('/api/auth/me', { cookie: viewer });
    expect(res.body.capabilities).toMatchObject({ canExport: false, canArchive: false, canViewAuditLogs: false });

    res = await request('/api/products?env=live', { cookie: admin });
    expect(res.status).toBe(200);
    expect(res.body.items.every((item: { dataEnvironment: string }) => item.dataEnvironment === 'live')).toBe(true);
    expect(res.body.items.some((item: { id: number }) => item.id === sandboxId)).toBe(false);
    const clean = res.body.items.find((item: { id: number }) => item.id === cleanId);
    expect(clean).toBeTruthy();
    expect(clean.exportBlockers).toEqual([]);
    expect(clean.capabilities).toEqual({ canExport: true, canPublish: true, canApproveMedia: true,
      canOverrideCrossShop: true, canEditQuote: false, canArchive: true });
    const mediaItem = res.body.items.find((item: { id: number }) => item.id === mediaId);
    expect(mediaItem.exportBlockers).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'media_unreviewed', message: expect.any(String) })]));
    expect(mediaItem.capabilities.canExport).toBe(false);
    const profitItem = res.body.items.find((item: { id: number }) => item.id === profitId);
    expect(profitItem.exportBlockers.some((blocker: { code: string }) => blocker.code === 'profit_blocked')).toBe(true);
    expect(profitItem.capabilities.canExport).toBe(false);

    res = await request('/api/products?env=sandbox', { cookie: admin });
    expect(res.status).toBe(200);
    expect(res.body.items.length).toBeGreaterThan(0);
    expect(res.body.items.every((item: { dataEnvironment: string }) => item.dataEnvironment === 'sandbox')).toBe(true);
    const sandbox = res.body.items.find((item: { id: number }) => item.id === sandboxId);
    expect(sandbox).toBeTruthy();
    expect(sandbox.exportBlockers.some((blocker: { code: string }) => blocker.code === 'sandbox_environment')).toBe(true);
    expect(sandbox.capabilities).toMatchObject({ canExport: false, canPublish: false });

    res = await request('/api/products', { cookie: admin });
    expect(res.status).toBe(200);
    expect(res.body.items.some((item: { id: number }) => item.id === cleanId)).toBe(true);
    expect(res.body.items.some((item: { id: number }) => item.id === sandboxId)).toBe(true);
    res = await request('/api/products?env=unknown', { cookie: admin });
    expect(res.status).toBe(400);

    res = await request('/api/products/' + cleanId, { cookie: admin });
    expect(res.status).toBe(200);
    expect(res.body.item.dataEnvironment).toBe('live');
    expect(res.body.item.evidenceVersion).toBe(1);
    expect(res.body.item.exportBlockers).toEqual([]);
    expect(res.body.item.capabilities).toMatchObject({ canExport: true, canPublish: true,
      canOverrideCrossShop: true, canArchive: true, canEditQuote: false });
    expect(res.body.capabilities).toEqual(res.body.item.capabilities);
    expect(res.body.exportBlockers).toEqual([]);
    expect(res.body.evidenceVersion).toBe(1);

    res = await request('/api/products/' + cleanId, { cookie: operator });
    expect(res.body.item.capabilities).toMatchObject({ canExport: true, canPublish: true,
      canOverrideCrossShop: false, canArchive: true, canEditQuote: false });
    res = await request('/api/products/' + cleanId, { cookie: viewer });
    expect(res.body.item.capabilities).toEqual({ canExport: false, canPublish: false,
      canApproveMedia: false, canOverrideCrossShop: false, canEditQuote: false, canArchive: false });

    res = await request('/api/products/' + sandboxId, { cookie: admin });
    expect(res.body.item.dataEnvironment).toBe('sandbox');
    expect(res.body.item.capabilities).toMatchObject({ canExport: false, canPublish: false });
    res = await request('/api/products/' + archivedId, { cookie: admin });
    expect(res.body.item.exportBlockers.some((blocker: { code: string }) => blocker.code === 'archived')).toBe(true);
    expect(res.body.item.capabilities).toMatchObject({ canArchive: false, canOverrideCrossShop: false, canExport: false });
    res = await request('/api/products/' + mediaId, { cookie: admin });
    expect(res.body.item.exportBlockers.some((blocker: { code: string }) => blocker.code === 'media_unreviewed')).toBe(true);
    res = await request('/api/products/' + fxUnverifiedId, { cookie: admin });
    expect(res.body.item.exportBlockers.some((blocker: { code: string }) => blocker.code === 'fx_unverified')).toBe(true);
    res = await request('/api/products/' + fxStaleId, { cookie: admin });
    expect(res.body.item.exportBlockers.some((blocker: { code: string }) => blocker.code === 'fx_stale')).toBe(true);
    res = await request('/api/products/' + profitId, { cookie: admin });
    expect(res.body.item.exportBlockers.some((blocker: { code: string }) => blocker.code === 'profit_blocked')).toBe(true);

    res = await request('/api/products/' + staleId, { cookie: admin });
    expect(res.body.item.evidenceVersion).toBe(2);
    expect(res.body.item.mediaAssets.some((asset: { evidenceVersion: number; stale: boolean }) =>
      asset.evidenceVersion === 2 && asset.stale === false)).toBe(true);
    expect(res.body.item.mediaAssets.some((asset: { evidenceVersion: number; stale: boolean }) =>
      asset.evidenceVersion === 1 && asset.stale === true)).toBe(true);
    expect(res.body.item.mediaAssets.every((asset: { stale: boolean }) => typeof asset.stale === 'boolean')).toBe(true);
    expect(res.body.item.exportBlockers.some((blocker: { code: string }) => blocker.code === 'media_stale')).toBe(true);

    res = await request('/api/users/9007199254740993', { method: 'PATCH', cookie: admin, body: { displayName: '溢出' } });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_id');
  } finally { await close(); }
}, 90000);

test('(h) docker-compose 串行迁移服务与数据库角色脚本结构检查', () => {
  const compose = readFileSync('docker-compose.yml', 'utf8');
  const servicesBlock = compose.split(/^services:\s*$/m)[1]?.split(/^volumes:\s*$/m)[0] ?? '';
  const block = (name: string) => {
    const index = servicesBlock.indexOf('  ' + name + ':');
    if (index < 0) throw new Error('missing service ' + name);
    const next = servicesBlock.slice(index + name.length + 4).search(/^  [a-z][a-z0-9_-]*:\s*$/m);
    return next < 0 ? servicesBlock.slice(index) : servicesBlock.slice(index, index + name.length + 4 + next);
  };
  const names = [...servicesBlock.matchAll(/^  ([a-z][a-z0-9_-]*):\s*$/gm)].map(match => match[1]);
  expect(names).toEqual(['postgres', 'redis', 'migrate', 'api', 'worker', 'web']);
  const migrate = block('migrate');
  expect(migrate).toContain('image: selection-vn-app:local');
  expect(migrate).toContain('"packages/db/dist/migrate.js"');
  expect(migrate).toMatch(/restart:\s*"no"/);
  expect(migrate).toMatch(/mem_limit:\s*128m/);
  expect(migrate).toContain('logging: *default-logging');
  expect(migrate).toContain('condition: service_healthy');
  expect(compose.match(/DB_AUTO_MIGRATE:\s*"false"/g)?.length).toBe(2);
  expect(block('api')).toContain('DB_AUTO_MIGRATE: "false"');
  expect(block('worker')).toContain('DB_AUTO_MIGRATE: "false"');
  expect(block('api')).toMatch(/migrate:\s*\n\s+condition:\s*service_completed_successfully/);
  expect(block('worker')).toMatch(/migrate:\s*\n\s+condition:\s*service_completed_successfully/);
  expect(compose.match(/condition:\s*service_completed_successfully/g)?.length).toBe(2);

  const roles = readFileSync('ops/setup-db-roles.sql', 'utf8');
  expect(roles).toContain('selection_migrator');
  expect(roles).toContain('selection_app');
  expect(roles).toMatch(/REVOKE CREATE ON SCHEMA public FROM selection_app/);
  expect(roles).toMatch(/REVOKE ALL ON TABLE public\.schema_migrations FROM selection_app/);
  expect(roles).toMatch(/GRANT SELECT ON TABLE public\.schema_migrations TO selection_app/);
  expect(roles).toMatch(/REVOKE ALL ON TABLE public\.audit_logs FROM selection_app/);
  expect(roles).toMatch(/GRANT SELECT, INSERT ON TABLE public\.audit_logs TO selection_app/);
  expect(roles).not.toMatch(/GRANT[^;\n]*(?:UPDATE|DELETE|TRUNCATE)[^;\n]*audit_logs/i);
  expect(roles).toMatch(/ALTER TABLE public\.%I OWNER TO selection_migrator/);
}, 30000);

test('(i) 迁移 CLI 种子、md5 长提示索引、ON CONFLICT 事务、发布不降级与预算护栏', async () => {
  const store = await openDatabase('memory://', createVault());
  try {
    const longProduct = await store.pg.query<{ id: string }>(
      `INSERT INTO products(source_provider, source_platform, source_site_code, source_product_id, title)
       VALUES ('manual', 'tiktok_shop', 'VN', 'REG-LONG-PROMPT', '长提示商品') RETURNING id::text AS id`);
    const longPrompt = '提示'.repeat(1200);
    await store.pg.query(
      `INSERT INTO media_assets(product_id, site_code, asset_kind, slot, locale, storage_url, prompt,
         evidence_version, status)
       VALUES ($1, 'VN', 'set_image', 'main', 'vi', 'https://example.org/long-prompt.png', $2, 1, 'needs_review')`,
      [longProduct.rows[0]!.id, longPrompt]);
    await expect(store.pg.query(
      `INSERT INTO media_assets(product_id, site_code, asset_kind, slot, locale, storage_url, prompt,
         evidence_version, status)
       VALUES ($1, 'VN', 'set_image', 'main', 'vi', 'https://example.org/long-prompt.png', $2, 1, 'needs_review')`,
      [longProduct.rows[0]!.id, longPrompt])).rejects.toThrow(/uq_media_dedup/);
    const indexDef = await store.pg.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'uq_media_dedup'`);
    expect(indexDef.rows[0]?.indexdef).toMatch(/md5/);

    const productId = await seedAuthorityProduct(store, 'reg-dist');
    const shopA = Number((await store.pg.query<{ id: string }>(
      "SELECT id::text AS id FROM shop_accounts WHERE site_code = 'VN' ORDER BY id LIMIT 1")).rows[0]!.id);
    const reserved = await reserveDistribution(store, { productId, shopAccountId: shopA });
    await markDistributionPublished(store, { distributionId: reserved.id });
    const unchanged = await markDistributionExported(store, { distributionId: reserved.id });
    expect(unchanged?.status).toBe('published');

    const conflictProduct = await seedAuthorityProduct(store, 'reg-conflict-tx');
    await store.pg.transaction(async tx => {
      await tx.query(
        `INSERT INTO distribution_records(product_id, site_code, shop_account_id, status)
         VALUES ($1, 'VN', $2, 'reserved')`, [String(conflictProduct), String(shopA)]);
      const duplicate = await tx.query(
        `INSERT INTO distribution_records(product_id, site_code, shop_account_id, status)
         VALUES ($1, 'VN', $2, 'reserved') ON CONFLICT DO NOTHING RETURNING id`,
        [String(conflictProduct), String(shopA)]);
      expect(duplicate.rows).toHaveLength(0);
      const alive = await tx.query<{ ok: number }>('SELECT 1::int AS ok');
      expect(alive.rows[0]?.ok).toBe(1);
    });

    const shopB = Number((await store.pg.query<{ id: string }>(
      `INSERT INTO shop_accounts(platform, site_code, shop_ref, shop_name, status)
       VALUES ('manual_export', 'VN', 'reg-secondary-shop', '回归二店', 'active') RETURNING id::text AS id`
    )).rows[0]!.id);
    await expect(reserveDistribution(store, { productId, shopAccountId: shopB }))
      .rejects.toBeInstanceOf(CrossShopError);
    const overridden = await reserveDistribution(store, {
      productId, shopAccountId: shopB, overrideByUserId: 7, overrideReason: '管理员确认跨店',
    });
    expect(overridden).toMatchObject({ status: 'reserved', overrideByUserId: 7, overrideReason: '管理员确认跨店' });

    await store.pg.query(
      `INSERT INTO budget_counters(counter_key, period_type, period_key, currency, cap_cny)
       VALUES ('reg:day:2026-01-01', 'day', '2026-01-01', 'CNY', 10)`);
    expect(await reserveBudgetCounter(store, {
      counterKey: 'reg:day:2026-01-01', amountCny: '6', key: 'reg-reservation-1',
    })).toBe('reserved');
    expect(await reserveBudgetCounter(store, {
      counterKey: 'reg:day:2026-01-01', amountCny: '4', key: 'reg-reservation-2',
    })).toBe('reserved');
    expect(await settleBudgetCounter(store, {
      counterKey: 'reg:day:2026-01-01', key: 'reg-reservation-1', reservedCny: '6', settledCny: '6',
    })).toBe('settled');
    expect(await settleBudgetCounter(store, {
      counterKey: 'reg:day:2026-01-01', key: 'reg-reservation-1', reservedCny: '6', settledCny: '6',
    })).toBe('blocked_budget');
    expect(await getBudgetCounter(store, { counterKey: 'reg:day:2026-01-01' })).toMatchObject({
      reservedCny: '4.0000', settledCny: '6.0000' });
  } finally { await store.close(); }

  const dir = await mkdtemp(join(tmpdir(), 'batch-c-migrate-cli-'));
  const vault = createVault();
  try {
    const env = { ...process.env, DB_AUTO_MIGRATE: 'false' };
    const first = spawnSync(process.execPath, ['packages/db/dist/migrate.js', dir], { encoding: 'utf8', env });
    expect(first.status, first.stderr).toBe(0);
    const output = JSON.parse(first.stdout.trim().split(/\r?\n/).pop()!);
    expect(output.compatible).toBe(8);
    const db = await openDatabase(dir, vault, { autoMigrate: false });
    try {
      const counts = async () => (await db.pg.query<{ shops: number; rules: number; policies: number; fx: number; fxCount?: number }>(
        `SELECT (SELECT count(*)::int FROM shop_accounts) AS shops,
          (SELECT count(*)::int FROM fee_rules) AS rules,
          (SELECT count(*)::int FROM budget_policies WHERE budget_bucket = 'selection' AND currency = 'CNY') AS policies,
          (SELECT count(*)::int FROM fx_rates) AS fx`)).rows[0]!;
      const seeded = await counts();
      expect(seeded.shops).toBe(5);
      expect(seeded.rules).toBe(15);
      expect(seeded.policies).toBe(1);
      expect(seeded.fx).toBeGreaterThanOrEqual(1);
      const second = spawnSync(process.execPath, ['packages/db/dist/migrate.js', dir], { encoding: 'utf8', env });
      expect(second.status, second.stderr).toBe(0);
      expect(await counts()).toEqual(seeded);
    } finally { await db.close(); }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}, 90000);

test('(j) 正式导出台账回执、沙箱拒绝、利润单防撞与报价权限回归', async () => {
  const { store, request, close } = await startApi({ authRequired: true });
  try {
    const admin = await setupAdmin(request);
    const liveId = await seedAuthorityProduct(store, 'reg-live');
    let res = await request('/api/products/' + liveId + '/export', {
      method: 'POST', cookie: admin, body: { format: 'csv' },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const distribution = await store.pg.query<{ export_receipt_id: string | null }>(
      `SELECT export_receipt_id::text AS export_receipt_id FROM distribution_records
       WHERE product_id = $1 ORDER BY id DESC LIMIT 1`, [String(liveId)]);
    expect(distribution.rows[0]?.export_receipt_id).toBeTruthy();
    const receiptCount = await store.pg.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM export_receipts WHERE product_id = $1', [String(liveId)]);
    expect(receiptCount.rows[0]?.count).toBe(1);

    res = await request('/api/shops', { method: 'POST', cookie: admin,
      body: { siteCode: 'VN', shopName: '利润单冲突店', platform: 'manual_export' } });
    expect(res.status).toBe(201);
    const shopB = res.body.shop.id;
    res = await request('/api/products/' + liveId + '/export?format=profit&shopAccountId=' + shopB,
      { cookie: admin });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.text).toContain('evaluation_id');

    const sandboxId = await seedAuthorityProduct(store, 'reg-sandbox-export', { env: 'sandbox' });
    res = await request('/api/products/' + sandboxId + '/export', {
      method: 'POST', cookie: admin, body: { format: 'csv' },
    });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('sandbox_environment');
    res = await request('/api/publish-jobs', { method: 'POST', cookie: admin, body: { productId: sandboxId } });
    expect(res.status).toBe(409);

    const sandboxQuoteId = await seedAuthorityProduct(store, 'reg-sandbox-quote',
      { env: 'sandbox', status: 'ready' });
    res = await request('/api/products/' + sandboxQuoteId + '/quotes', {
      method: 'POST', cookie: admin,
      body: { offerId: 'reg-offer', supplierName: '供应商', unitPriceCny: '1', declaredWeightKg: '0.1' },
    });
    expect(res.status).toBe(409);
  } finally { await close(); }
}, 90000);
