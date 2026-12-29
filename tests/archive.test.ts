import { randomBytes } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { createApi } from '../apps/api/src/index.js';
import { archiveProduct, clientConfig, openDatabase, pipelineStore } from '../packages/db/src/index.js';
import { createVault, executePipeline, type PipelineServices, type Quote, type Signal } from '../packages/core/src/index.js';
import { registry } from '../packages/providers/src/index.js';
import { listenLoopback } from './support/listen.js';

const header = 'source_product_id,title,price_vnd,units_sold,category_path,cover_url,brand,cargo_type';
const manualCsv = [header,
  'ARCHIVE-1,Áo thun nam,251968,5265,Thời trang,https://p16-oec-va.ibyteimg.com/a.jpeg,,general'].join('\r\n');
const twoCsv = [header,
  'ROLE-1,Áo thun nam,251968,5265,Thời trang,https://p16-oec-va.ibyteimg.com/a.jpeg,,general',
  'ROLE-2,Bình nước 500ml,99000,120,,,Nike,general'].join('\r\n');

async function serve() {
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
  return { store, request, close: () => api.close() };
}

test('归档保留原状态、指标与全部台账，恢复按原状态回滚且重复归档幂等', async () => {
  const { store, request, close } = await serve();
  try {
    const imported = await request('/products/import', 'POST', { csv: manualCsv });
    const id = imported.items[0].id;
    const fees = await request('/fees');
    const shipping = fees.items.find((row: { ruleType: string }) => row.ruleType === 'shipping_rate_card');
    await request('/fees/' + shipping.id, 'PUT', { currency: 'CNY', fixedAmount: '0', perKgCny: '16', listingTier: 'non_mall' });
    await store.pg.query(`INSERT INTO fx_rates(base_currency, quote_currency, rate, source, as_of)
      VALUES ('VND','CNY','0.0002800000','manual',current_date)
      ON CONFLICT (base_currency, quote_currency, as_of) DO UPDATE SET rate=excluded.rate, source=excluded.source`);
    const quote = { detailUrl: 'https://detail.1688.com/offer/887102901234.html?spm=test',
      supplierName: '义乌佳禾日用品厂', title: 'Áo thun nam', spec: 'M', unitPriceCny: '28.50',
      domesticShippingCny: '3.00', declaredWeightKg: '0.35', lengthCm: '22', widthCm: '14', heightCm: '8', moq: 2 };
    await request('/products/' + id + '/quotes', 'POST', quote, 201);
    expect((await request('/products/' + id + '/evaluate', 'POST')).item.status).toBe('evaluated');
    const counts = async () => {
      const [row] = (await store.pg.query<{ quotes: number; evaluations: number; media: number; ledger: number }>(`
        SELECT (SELECT count(*)::int FROM supplier_quotes WHERE product_id=$1) AS quotes,
               (SELECT count(*)::int FROM profit_evaluations WHERE product_id=$1) AS evaluations,
               (SELECT count(*)::int FROM media_assets WHERE product_id=$1) AS media,
               (SELECT count(*)::int FROM api_cost_ledger) AS ledger`, [id])).rows;
      return row;
    };
    const before = await counts();
    const first = (await request('/products/' + id + '/archive', 'POST', { reason: '  重复款  ' })).product;
    expect(first.status).toBe('archived');
    expect(first.quotes).toHaveLength(1);
    expect(first.evaluation).not.toBeNull();
    const [row1] = (await store.pg.query<{ status: string; manual_override: boolean; metrics: Record<string, unknown> }>(
      'SELECT status, manual_override, metrics FROM products WHERE id=$1', [id])).rows;
    expect(row1).toMatchObject({ status: 'archived', manual_override: true });
    expect(row1?.metrics).toMatchObject({ archivedFromStatus: 'evaluated', archiveReason: '重复款' });
    const archivedAt = row1?.metrics.archivedAt;
    expect(String(archivedAt)).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(await counts()).toEqual(before);

    const repeat = (await request('/products/' + id + '/archive', 'POST', { reason: '第二次归档' })).product;
    expect(repeat.status).toBe('archived');
    const [row2] = (await store.pg.query<{ metrics: Record<string, unknown> }>(
      'SELECT metrics FROM products WHERE id=$1', [id])).rows;
    expect(row2?.metrics).toMatchObject({ archivedFromStatus: 'evaluated', archiveReason: '重复款', archivedAt });

    const conflict = '已归档商品请先恢复后再审批';
    expect((await request('/products/' + id + '/quotes', 'POST', quote, 409)).error).toBe(conflict);
    expect((await request('/products/' + id + '/evaluate', 'POST', {}, 409)).error).toBe(conflict);
    expect((await request('/products/' + id + '/review', 'POST', { action: 'approve' }, 409)).error).toBe(conflict);
    expect((await request('/products/' + id + '/review', 'POST', { action: 'reject' }, 409)).error).toBe(conflict);

    const restored = (await request('/products/' + id + '/unarchive', 'POST')).product;
    expect(restored.status).toBe('evaluated');
    const [row3] = (await store.pg.query<{ status: string; archived_at: string | null; metrics: Record<string, unknown> }>(
      'SELECT status, archived_at, metrics FROM products WHERE id=$1', [id])).rows;
    expect(row3?.status).toBe('evaluated');
    expect(row3?.archived_at).toBeNull();
    expect(row3?.metrics).not.toHaveProperty('archivedFromStatus');
    expect(row3?.metrics).not.toHaveProperty('archivedAt');
    expect(row3?.metrics).not.toHaveProperty('archiveReason');
    expect((await request('/products/' + id + '/unarchive', 'POST')).product.status).toBe('evaluated');

    await store.pg.query("UPDATE products SET status='compliance_blocked' WHERE id=$1", [id]);
    expect((await request('/products/' + id + '/archive', 'POST')).product.status).toBe('archived');
    const [row4] = (await store.pg.query<{ metrics: Record<string, unknown> }>(
      'SELECT metrics FROM products WHERE id=$1', [id])).rows;
    expect(row4?.metrics).toMatchObject({ archivedFromStatus: 'compliance_blocked' });
    expect(row4?.metrics).not.toHaveProperty('archiveReason');
    expect((await request('/products/' + id + '/unarchive', 'POST')).product.status).toBe('compliance_blocked');

    await request('/products/' + id + '/archive', 'POST', { reason: 'x'.repeat(300) });
    const [row5] = (await store.pg.query<{ metrics: Record<string, unknown> }>(
      'SELECT metrics FROM products WHERE id=$1', [id])).rows;
    expect(String(row5?.metrics.archiveReason)).toHaveLength(200);
    await store.pg.query("UPDATE products SET metrics = metrics - 'archivedFromStatus' WHERE id=$1", [id]);
    expect((await request('/products/' + id + '/unarchive', 'POST')).product.status).toBe('discovered');

    await request('/products/999999/archive', 'POST', {}, 404);
    await request('/products/999999/unarchive', 'POST', {}, 404);
    await request('/products/' + id + '/archive', 'POST', { reason: 123 }, 400);
  } finally { await close(); }
}, 30000);

test('列表默认兼容旧行为，includeArchived=false 隐藏归档并返回准确 archivedCount', async () => {
  const { request, close } = await serve();
  try {
    await request('/pipeline/runs', 'POST', { triggerMode: 'sandbox' }, 201);
    await request('/products/import', 'POST', { csv: manualCsv });
    const all = await request('/products');
    expect(all.total).toBe(8);
    expect(all.items).toHaveLength(8);
    expect(all.archivedCount).toBe(0);
    const ready = all.items.find((item: { status: string }) => item.status === 'ready');
    const blocked = all.items.find((item: { status: string }) => item.status === 'compliance_blocked');
    expect(ready).toBeTruthy();
    expect(blocked).toBeTruthy();
    await request('/products/' + ready.id + '/archive', 'POST', { reason: '不打算上架' });
    await request('/products/' + blocked.id + '/archive', 'POST', {});
    const withArchived = await request('/products');
    expect(withArchived.total).toBe(8);
    expect(withArchived.archivedCount).toBe(2);
    expect(withArchived.items.filter((item: { status: string }) => item.status === 'archived')).toHaveLength(2);
    for (const flag of ['false', '0']) {
      const hidden = await request('/products?includeArchived=' + flag);
      expect(hidden.total).toBe(6);
      expect(hidden.items).toHaveLength(6);
      expect(hidden.items.some((item: { status: string }) => item.status === 'archived')).toBe(false);
      expect(hidden.archivedCount).toBe(2);
    }
    expect((await request('/products?includeArchived=true')).total).toBe(8);
    const onlyArchived = await request('/products?status=archived');
    expect(onlyArchived.total).toBe(2);
    expect(onlyArchived.items.every((item: { status: string }) => item.status === 'archived')).toBe(true);
    expect(onlyArchived.archivedCount).toBe(2);
    expect((await request('/products?status=archived&includeArchived=false')).total).toBe(2);
    expect((await request('/products?includeArchived=false&q=VN-DEMO')).total).toBe(5);
    expect((await request('/products?includeArchived=false&siteCode=VN')).archivedCount).toBe(2);
    expect((await request('/products?siteCode=TH')).archivedCount).toBe(0);
    expect((await request('/products/' + ready.id)).item.status).toBe('archived');
  } finally { await close(); }
}, 60000);

test('批量归档支持 rejected 过滤和 ids 列表，校验失败返回中文错误且保留原状态', async () => {
  const { store, request, close } = await serve();
  try {
    await request('/pipeline/runs', 'POST', { triggerMode: 'sandbox' }, 201);
    const csv = [header,
      'BATCH-1,Áo thun nam,251968,5265,Thời trang,https://p16-oec-va.ibyteimg.com/a.jpeg,,general',
      'BATCH-2,Bình nước 500ml,99000,120,,,Nike,general'].join('\r\n');
    await request('/products/import', 'POST', { csv });
    await store.pg.exec("UPDATE products SET status='rejected' WHERE source_product_id='BATCH-1'; UPDATE products SET status='rule_rejected' WHERE source_product_id='BATCH-2'");
    const all = (await request('/products')).items;
    const readyIds = all.filter((item: { status: string }) => item.status === 'ready').map((item: { id: number }) => item.id);
    expect(readyIds).toHaveLength(3);
    await request('/products/' + readyIds[0] + '/archive', 'POST', { reason: '手动归档' });
    const rejected = await request('/products/archive-batch', 'POST', { filter: 'rejected' });
    expect(rejected.archived).toBe(6);
    expect(rejected.ids).toHaveLength(6);
    expect(new Set(rejected.ids).size).toBe(6);
    const rows = (await store.pg.query<{ source_product_id: string; metrics: Record<string, unknown> }>(
      "SELECT source_product_id, metrics FROM products WHERE status='archived'")).rows;
    expect(rows).toHaveLength(7);
    const bySource = Object.fromEntries(rows.map(row => [row.source_product_id, row.metrics]));
    expect(bySource['BATCH-1']).toMatchObject({ archivedFromStatus: 'rejected' });
    expect(bySource['BATCH-2']).toMatchObject({ archivedFromStatus: 'rule_rejected' });
    const restored = Object.values(bySource).map(meta => meta.archivedFromStatus);
    expect(restored.filter(status => status === 'compliance_blocked')).toHaveLength(3);
    expect(restored.filter(status => status === 'visual_duped')).toHaveLength(1);
    expect(restored.filter(status => status === 'ready')).toHaveLength(1);
    expect(Object.values(bySource).find(meta => meta.archiveReason === '手动归档')).toBeTruthy();
    expect((await request('/products/archive-batch', 'POST', { filter: 'rejected' })).archived).toBe(0);
    const byIds = await request('/products/archive-batch', 'POST', { ids: [readyIds[1], readyIds[2], readyIds[0], 999999] });
    expect(byIds.archived).toBe(2);
    expect([...byIds.ids].sort((a: number, b: number) => a - b)).toEqual([readyIds[1], readyIds[2]].sort((a: number, b: number) => a - b));
    const [demo] = (await store.pg.query<{ metrics: Record<string, unknown> }>(
      'SELECT metrics FROM products WHERE id=$1', [readyIds[1]])).rows;
    expect(demo?.metrics).toMatchObject({ archivedFromStatus: 'ready' });
    expect((await request('/products?status=archived')).total).toBe(9);
    const bad: unknown[] = [{}, { ids: [] }, { ids: [0] }, { ids: [-1] }, { ids: ['1'] }, { ids: [1.5] },
      { ids: Array.from({ length: 201 }, (_, i) => i + 1) }, { filter: 'all' }, { filter: '' },
      { ids: [1], filter: 'rejected' }, { ids: 'x' }];
    for (const payload of bad) {
      const response = await request('/products/archive-batch', 'POST', payload as object, 400);
      expect(response.message ?? response.error).toMatch(/[\u4e00-\u9fff]/);
    }
    expect((await request('/products/archive-batch', 'POST', { ids: [999999] })).archived).toBe(0);
  } finally { await close(); }
}, 60000);

test('重新导入已归档来源不覆盖状态、不扣预算，归档商品仍参与图片去重', async () => {
  const db = await openDatabase('memory://');
  try {
    await db.pg.exec("UPDATE provider_configs SET mode='live' WHERE id IN ('embedding_image','vision_review','llm_primary','image_matting','image_gen')");
    await db.pg.exec("UPDATE fee_rules SET fixed_amount='0', params='{\"perKgCny\":16}'::jsonb WHERE rule_type='shipping_rate_card'");
    const configs = await db.configs();
    const { services: mock } = registry(configs.map(item => clientConfig(item, db.vault, true)));
    const { services: base } = registry(configs.map(item => clientConfig(item, db.vault)));
    const signal: Signal = { sourceProvider: 'selection_fastmoss', sourceProductId: 'ARCH-1',
      title: 'Kệ bếp inox', titleZh: '不锈钢厨房架', categoryPath: 'Nhà bếp', price: 189000,
      unitsSold: 320, cargoType: 'general', coverUrl: 'https://example.org/a.jpg' };
    const vector = Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0));
    const embed = vi.fn(async () => vector);
    const review = vi.fn(async () => true);
    const copy = vi.fn(mock.copy);
    const image = vi.fn(mock.image);
    const offer = (offerId: string, over: Partial<Quote> = {}): Quote => ({
      provider: 'apify_image', offerId, supplierName: '义乌厂', title: 'Kệ bếp inox',
      detailUrl: 'https://detail.1688.com/offer/' + offerId + '.html',
      unitPriceCny: '12.80', domesticShippingCny: '3.00', declaredWeightKg: '0.35',
      lengthCm: '22', widthCm: '14', heightCm: '8', isPrimary: false, rankInProduct: 1, ...over });
    let offered = signal;
    const services: PipelineServices = { ...base, fingerprint: undefined, signals: async () => [offered],
      embed, review, copy, cutout: mock.cutout, image, matchQuote: undefined,
      fx: async () => ({ rate: '0.00028', source: 'fx_auto', verified: true }),
      quotes: async () => [offer('1001', { isPrimary: true, rankInProduct: 1 }),
        offer('1002', { unitPriceCny: '13.50', rankInProduct: 2 }),
        offer('1003', { unitPriceCny: '15.00', rankInProduct: 3 })],
      notify: mock.notify, live: { sourcing: false, fx: true, notify: false } };
    const store = pipelineStore(db);
    const params = { siteCode: 'VN' as const, maxProducts: 1, dailyBudgetCny: 50, triggerMode: 'auto' as const };
    const first = await executePipeline(params, services, store);
    expect(first.summary).toMatchObject({ fetched: 1, ready: 1 });
    expect(embed).toHaveBeenCalledTimes(1);
    const firstLedger = await db.ledger();
    expect(firstLedger.length).toBeGreaterThan(0);
    expect(firstLedger.every(entry => entry.status === 'settled')).toBe(true);
    const settledBefore = (await db.policy()).settledCny;
    const archived = await archiveProduct(db, 1n, '不打算上架');
    expect(archived?.status).toBe('archived');
    const snapshot = async () => {
      const [product] = (await db.pg.query<{ status: string; metrics: Record<string, unknown>; updated_at: Date; has_vector: boolean }>(
        'SELECT status, metrics, updated_at, image_embedding IS NOT NULL AS has_vector FROM products WHERE id=1')).rows;
      const [counts] = (await db.pg.query<{ quotes: number; evaluations: number; media: number; ledger: number }>(`
        SELECT (SELECT count(*)::int FROM supplier_quotes WHERE product_id=1) AS quotes,
               (SELECT count(*)::int FROM profit_evaluations WHERE product_id=1) AS evaluations,
               (SELECT count(*)::int FROM media_assets WHERE product_id=1) AS media,
               (SELECT count(*)::int FROM api_cost_ledger) AS ledger`)).rows;
      return { product, counts: counts! };
    };
    const archivedSnapshot = await snapshot();
    expect(archivedSnapshot.product?.has_vector).toBe(true);
    expect(archivedSnapshot.product?.metrics).toMatchObject({ archivedFromStatus: 'ready', archiveReason: '不打算上架' });
    expect(archivedSnapshot.counts).toMatchObject({ quotes: 3, evaluations: 1, media: 11 });

    embed.mockClear(); review.mockClear(); copy.mockClear(); image.mockClear();
    const second = await executePipeline(params, services, store);
    expect(second.summary).toMatchObject({ fetched: 0, sourced: 0, evaluated: 0, ready: 0, mediaAssets: 0 });
    expect(embed).not.toHaveBeenCalled();
    expect(review).not.toHaveBeenCalled();
    expect(copy).not.toHaveBeenCalled();
    expect(image).not.toHaveBeenCalled();
    const afterReingest = await snapshot();
    expect(afterReingest.product?.status).toBe('archived');
    expect(afterReingest.product?.metrics).toEqual(archivedSnapshot.product?.metrics);
    expect(afterReingest.product?.updated_at.getTime()).toBe(archivedSnapshot.product?.updated_at.getTime());
    expect(afterReingest.counts).toEqual(archivedSnapshot.counts);
    expect((await db.policy()).settledCny).toBe(settledBefore);

    offered = { ...signal, sourceProductId: 'ARCH-2', coverUrl: 'https://example.org/b.jpg' };
    const third = await executePipeline(params, services, store);
    expect(embed).toHaveBeenCalledTimes(1);
    expect(third.summary).toMatchObject({ fetched: 1, duplicates: 1 });
    const [duplicate] = (await db.pg.query<{ status: string; visual_dup_of: string | null }>(
      "SELECT status, visual_dup_of::text AS visual_dup_of FROM products WHERE source_product_id='ARCH-2'")).rows;
    expect(duplicate).toMatchObject({ status: 'visual_duped', visual_dup_of: '1' });
    const afterDuplicate = await db.ledger();
    expect(afterDuplicate.length).toBe(archivedSnapshot.counts.ledger + 1);
    expect(afterDuplicate.filter(entry => entry.provider === 'embedding_image')).toHaveLength(2);
    expect(afterDuplicate.filter(entry => entry.provider === 'vision_review')).toHaveLength(1);
    const finalSnapshot = await snapshot();
    expect(finalSnapshot.product?.status).toBe('archived');
    expect(finalSnapshot.product?.metrics).toEqual(archivedSnapshot.product?.metrics);
  } finally { await db.close(); }
}, 60000);

async function authServe() {
  const store = await openDatabase('memory://', createVault());
  const api = createApi(store);
  const port = await listenLoopback(api.server);
  const base = 'http://127.0.0.1:' + port;
  const csrfTokens = new Map<string, string>();
  const call = async (path: string, opts: { method?: string; body?: unknown; cookie?: string } = {}) => {
    const headers: Record<string, string> = {};
    if (opts.cookie) headers.Cookie = opts.cookie;
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    const method = opts.method ?? 'GET';
    if (opts.cookie && method !== 'GET' && method !== 'HEAD') {
      const csrf = csrfTokens.get(opts.cookie);
      if (csrf) headers['X-CSRF-Token'] = csrf;
    }
    const res = await fetch(base + path, { method, headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
    const text = await res.text();
    let body: any = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = text; }
    const setCookie = res.headers.getSetCookie()[0] ?? null;
    const token = setCookie?.match(/selection_session=([^;]*)/)?.[1];
    const cookie = token ? 'selection_session=' + token : null;
    if (cookie && body && typeof body.csrfToken === 'string') csrfTokens.set(cookie, body.csrfToken);
    return { status: res.status, body, cookie };
  };
  return { store, call, close: () => api.close() };
}

test('归档接口 RBAC：未登录 401，viewer 只读 403，operator 与 admin 可归档和恢复', async () => {
  const { store, call, close } = await authServe();
  try {
    const setup = await call('/api/auth/setup', { method: 'POST',
      body: { username: 'boss', displayName: '管理员', password: 'Boss-Pass-2026' } });
    expect(setup.status).toBe(201);
    const admin = setup.cookie!;
    for (const [username, role] of [['op1', 'operator'], ['view1', 'viewer']] as const) {
      const created = await call('/api/users', { method: 'POST', cookie: admin,
        body: { username, displayName: username, password: 'User-Pass-2026', role } });
      expect(created.status).toBe(201);
    }
    const login = async (username: string) => {
      const res = await call('/api/auth/login', { method: 'POST',
        body: { username, password: 'User-Pass-2026' } });
      expect(res.status).toBe(200);
      return res.cookie!;
    };
    const operator = await login('op1');
    const viewer = await login('view1');
    const imported = await call('/api/products/import', { method: 'POST', cookie: admin, body: { csv: twoCsv } });
    expect(imported.status).toBe(200);
    const [first, second] = imported.body.items.map((item: { id: number }) => item.id);
    await store.pg.query("UPDATE products SET status='rejected' WHERE id=$1", [second]);
    const attempts: Array<[string, string, unknown]> = [
      ['/api/products/archive-batch', 'POST', { filter: 'rejected' }],
      ['/api/products/' + first + '/archive', 'POST', {}],
      ['/api/products/' + first + '/unarchive', 'POST', {}],
    ];
    for (const [path, method, body] of attempts) {
      const anonymous = await call(path, { method, body });
      expect(anonymous.status, path).toBe(401);
      const denied = await call(path, { method, body, cookie: viewer });
      expect(denied.status, path).toBe(403);
      expect(denied.body).toEqual({ error: 'forbidden', message: '当前只读账号无权执行此操作' });
    }
    expect((await call('/api/products/' + first, { cookie: operator })).body.item.status).toBe('discovered');
    const operatorArchive = await call('/api/products/' + first + '/archive', { method: 'POST', cookie: operator, body: { reason: '重复款' } });
    expect(operatorArchive.status).toBe(200);
    expect(operatorArchive.body.product.status).toBe('archived');
    expect((await call('/api/products/' + first + '/unarchive', { method: 'POST', cookie: operator, body: {} })).body.product.status).toBe('discovered');
    const operatorBatch = await call('/api/products/archive-batch', { method: 'POST', cookie: operator, body: { filter: 'rejected' } });
    expect(operatorBatch.status).toBe(200);
    expect(operatorBatch.body).toMatchObject({ archived: 1, ids: [second] });
    expect((await call('/api/products/' + second + '/unarchive', { method: 'POST', cookie: admin, body: {} })).body.product.status).toBe('rejected');
    expect((await call('/api/products/' + second + '/archive', { method: 'POST', cookie: admin, body: {} })).body.product.status).toBe('archived');
    const adminBatch = await call('/api/products/archive-batch', { method: 'POST', cookie: admin, body: { ids: [first] } });
    expect(adminBatch.status).toBe(200);
    expect(adminBatch.body).toMatchObject({ archived: 1, ids: [first] });
  } finally { await close(); }
}, 30000);
