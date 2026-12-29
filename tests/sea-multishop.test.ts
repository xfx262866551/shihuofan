import { expect, test, vi } from 'vitest';
import { createApi } from '../apps/api/src/index.js';
import { listenLoopback } from './support/listen.js';
import { executePipeline } from '../packages/core/src/index.js';
import {
  clientConfig, createShop, getSchedule, listPublishJobs, openDatabase, pipelineStore, productDetail,
  recordExport, recordExportReceipt, resolveDefaultShop, saveSiteFxRate, updateShop, upsertSchedule,
} from '../packages/db/src/index.js';
import { buildScheduleJobSpec, createSelectionQueueRuntime } from '../apps/worker/src/queue.js';
import { registry, sample } from '../packages/providers/src/index.js';

interface CallOptions { method?: string; body?: unknown; cookie?: string }
interface CallResult { status: number; body: any; text: string; cookie: string | null }

async function start() {
  const store = await openDatabase('memory://');
  const api = createApi(store);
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
    const setCookie = typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()[0] : res.headers.get('set-cookie');
    const cookie = setCookie ? setCookie.split(';')[0]! : null;
    if (cookie && body && typeof body.csrfToken === 'string') csrfTokens.set(cookie, body.csrfToken);
    return { status: res.status, body, text, cookie };
  }
  const csrfFor = (cookie: string): Record<string, string> => {
    const headers: Record<string, string> = { Cookie: cookie };
    const csrf = csrfTokens.get(cookie);
    if (csrf) headers['X-CSRF-Token'] = csrf;
    return headers;
  };
  return { store, base, request, csrfFor, close: () => api.close() };
}

async function createAdmin(request: (path: string, opts?: CallOptions) => Promise<CallResult>,
  username = 'boss', password = 'Boss-Pass-2026') {
  const res = await request('/api/auth/setup', { method: 'POST', body: { username, displayName: '工作室管理员', password } });
  expect(res.status).toBe(201);
  if (!res.cookie) throw new Error('missing admin cookie');
  return res.cookie;
}

async function createUserAndLogin(request: (path: string, opts?: CallOptions) => Promise<CallResult>,
  adminCookie: string, username: string, role: 'operator' | 'viewer') {
  const password = role === 'operator' ? 'Op-Pass-2026' : 'View-Pass-2026';
  const created = await request('/api/users', {
    method: 'POST', cookie: adminCookie,
    body: { username, displayName: username, password, role },
  });
  expect(created.status).toBe(201);
  const login = await request('/api/auth/login', { method: 'POST', body: { username, password } });
  expect(login.status).toBe(200);
  if (!login.cookie) throw new Error('missing login cookie');
  return login.cookie;
}

async function enableSiteFees(store: Awaited<ReturnType<typeof openDatabase>>, siteCode: string) {
  await store.pg.exec(`
    UPDATE fee_rules SET effective_from = '2026-01-01', effective_to = NULL, verified_status = 'verified',
      fixed_amount = CASE WHEN rule_type = 'shipping_rate_card' THEN 5 ELSE fixed_amount END,
      currency = CASE WHEN rule_type = 'shipping_rate_card' THEN 'CNY' ELSE currency END
    WHERE site_code = '${siteCode}'
  `);
}

async function approveDemo(request: (path: string, opts?: CallOptions) => Promise<CallResult>,
  cookie: string, productId: number) {
  const res = await request('/api/products/' + productId + '/review', {
    method: 'POST', cookie,
    body: { action: 'approve', note: '多店测试审核', confirmFallbackImage: true },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

// Sandbox pipeline with a verified site currency rate (new sites never fake verified FX).
async function runSandboxSite(store: Awaited<ReturnType<typeof openDatabase>>, siteCode: 'VN' | 'TH') {
  const configs = await store.configs();
  const { services } = registry(configs.map(row => clientConfig(row, store.vault)));
  const signal = sample(0, 'selection_fastmoss', siteCode);
  services.signals = async () => [signal];
  services.fx = async () => ({
    rate: siteCode === 'TH' ? '0.2050000000' : '0.0002812345', source: 'fx_auto', verified: true,
  });
  const run = await executePipeline({
    siteCode, maxProducts: 1, dailyBudgetCny: 50, triggerMode: 'sandbox',
  }, services, pipelineStore(store));
  expect(run.status).toBe('completed');
  return run;
}

test('定时配置与队列拒绝未启用和未知站点，保留越南站的配置与定时器', async () => {
  const store = await openDatabase('memory://');
  const run = vi.fn(async () => ({ id: 'unexpected' }));
  const runtime = createSelectionQueueRuntime({ store, redisUrl: null, runner: { run } });
  try {
    const vn = await upsertSchedule(store, { enabled: true, maxProducts: 3 });
    await runtime.syncSchedule(vn);
    const timer = runtime['timers'].get('VN');
    expect(timer).toBeDefined();
    for (const siteCode of ['ID', 'XX', '']) {
      const invalid = { ...vn, siteCode, enabled: false };
      await expect(getSchedule(store, siteCode)).rejects.toMatchObject({ status: 400 });
      await expect(upsertSchedule(store, { enabled: false }, null, siteCode)).rejects.toMatchObject({ status: 400 });
      await expect(runtime.syncSchedule(invalid)).rejects.toMatchObject({ status: 400 });
      expect(() => buildScheduleJobSpec(invalid)).toThrow(/站点/);
      await expect(runtime['processBullJob']({ data: { siteCode } } as never)).rejects.toMatchObject({ status: 400 });
      await expect(runtime.runScheduled('timer', siteCode as never)).rejects.toMatchObject({ status: 400 });
      expect(runtime['timers'].get('VN')).toBe(timer);
    }
    expect(run).not.toHaveBeenCalled();
    expect(await getSchedule(store)).toMatchObject({ enabled: true, maxProducts: 3 });
    expect((await store.pg.query('SELECT site_code FROM selection_schedules')).rows).toEqual([{ site_code: 'VN' }]);
  } finally { await runtime.close(); await store.close(); }
}, 60000);

test('同一分钟跨站触发互不跳过，只重排本站，关闭等待在途任务写回', async () => {
  const store = await openDatabase('memory://');
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started: string[] = [];
  const runtime = createSelectionQueueRuntime({
    store, redisUrl: null, logger: () => {},
    runner: { async run({ siteCode }) {
      started.push(siteCode);
      if (siteCode === 'VN') await gate;
      return { id: siteCode };
    } },
  });
  let first: Promise<void> | undefined;
  try {
    for (const site of ['VN', 'TH'] as const) {
      await runtime.syncSchedule(await upsertSchedule(store, { enabled: true, cronExpr: '0 8 * * *' }, null, site));
      runtime['nextDueAt'].set(site, 0);
    }
    const vnTimer = runtime['timers'].get('VN');
    first = runtime['tickInProcess']('VN');
    await vi.waitFor(() => expect(started).toEqual(['VN']));
    await runtime['tickInProcess']('TH');
    expect(started).toEqual(['VN', 'TH']);
    expect(runtime['timers'].get('VN')).toBe(vnTimer);
    expect(await runtime.runScheduled('timer', 'VN')).toEqual({ skipped: true });
    let closed = false;
    const closing = runtime.close().then(() => { closed = true; });
    await new Promise(resolve => setImmediate(resolve));
    expect(closed).toBe(false);
    release();
    await closing;
    expect((await getSchedule(store, 'VN')).lastRunId).toBe('VN');
    expect((await getSchedule(store, 'TH')).lastRunId).toBe('TH');
    expect(runtime['timers'].size).toBe(0);
  } finally { release(); await first; await runtime.close(); await store.close(); }
}, 60000);

test('站点注册表、店铺 CRUD、RBAC、脱敏与默认手工店兜底保护', async () => {
  const { store, request, close } = await start();
  try {
    const admin = await createAdmin(request);
    const operator = await createUserAndLogin(request, admin, 'shop_operator', 'operator');
    const viewer = await createUserAndLogin(request, admin, 'shop_viewer', 'viewer');

    let res = await request('/api/health');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: true, site: 'VN', currency: 'VND', locale: 'vi',
      supportedSites: ['VN', 'TH', 'MY', 'PH', 'SG'],
    });

    res = await request('/api/sites');
    expect(res.status).toBe(401);
    res = await request('/api/sites', { cookie: viewer });
    expect(res.status).toBe(200);
    expect(res.body.defaultSite).toBe('VN');
    expect(Array.isArray(res.body.sites)).toBe(true);
    const siteCodes = res.body.sites.map((s: { code: string }) => s.code);
    expect(siteCodes).toEqual(expect.arrayContaining(['VN', 'TH', 'MY', 'PH', 'SG', 'ID']));
    const thSite = res.body.sites.find((s: { code: string }) => s.code === 'TH');
    expect(thSite).toMatchObject({ currency: 'THB', enabled: true, locale: 'th' });
    expect(res.body.sites.find((s: { code: string }) => s.code === 'ID').enabled).toBe(false);

    res = await request('/api/shops');
    expect(res.status).toBe(401);
    for (const cookie of [admin, operator, viewer]) {
      res = await request('/api/shops?siteCode=VN', { cookie });
      expect(res.status).toBe(200);
      expect(res.body.items.every((item: { siteCode: string }) => item.siteCode === 'VN')).toBe(true);
    }
    res = await request('/api/shops?siteCode=VN', { cookie: viewer });
    expect(res.text).not.toContain('credentialsEnc');
    expect(res.text).not.toContain('credentials_enc');
    expect(res.body.items.length).toBeGreaterThan(0);
    for (const item of res.body.items) {
      expect(Object.keys(item).sort()).toEqual([
        'createdAt', 'currency', 'hasCredentials', 'id', 'listingTier', 'notes', 'platform',
        'shopName', 'shopRef', 'siteCode', 'status', 'tokenExpiresAt', 'updatedAt',
      ]);
      expect(typeof item.hasCredentials).toBe('boolean');
    }

    res = await request('/api/shops', { method: 'POST', cookie: operator, body: { siteCode: 'TH', shopName: '曼谷店' } });
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'forbidden', message: '仅管理员可管理店铺配置' });
    res = await request('/api/shops', { method: 'POST', cookie: viewer, body: { siteCode: 'TH', shopName: '曼谷店' } });
    expect(res.status).toBe(403);
    expect(res.body.message).toBe('仅管理员可管理店铺配置');
    res = await request('/api/shops/1', { method: 'PATCH', cookie: viewer, body: { notes: 'x' } });
    expect(res.status).toBe(403);
    expect(res.body.message).toBe('仅管理员可管理店铺配置');
    res = await request('/api/shops', { method: 'POST', body: { siteCode: 'TH', shopName: '曼谷店' } });
    expect(res.status).toBe(401);

    const invalidShops: Array<[Record<string, unknown>, RegExp]> = [
      [{ siteCode: 'ID', shopName: '雅加达店' }, /暂未启用/],
      [{ siteCode: 'XX', shopName: '未知站店' }, /站点无效/],
      [{ siteCode: 'TH', shopName: '' }, /店铺名称/],
      [{ siteCode: 'TH', shopName: '店'.repeat(61) }, /60/],
      [{ siteCode: 'TH', shopName: '类型店', listingTier: 'gold' }, /non_mall/],
      [{ siteCode: 'TH', shopName: '平台店', platform: 'mercadolibre' }, /tiktok_shop/],
    ];
    for (const [body, pattern] of invalidShops) {
      res = await request('/api/shops', { method: 'POST', cookie: admin, body });
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.message).toMatch(pattern);
    }

    res = await request('/api/shops', { method: 'POST', cookie: admin, body: {
      siteCode: 'TH', shopName: '曼谷旗舰店', listingTier: 'mall', notes: '首店',
    } });
    expect(res.status).toBe(201);
    const created = res.body.shop;
    expect(created).toMatchObject({
      siteCode: 'TH', platform: 'tiktok_shop', shopName: '曼谷旗舰店',
      listingTier: 'mall', currency: 'THB', status: 'active', notes: '首店', hasCredentials: false,
    });
    expect(typeof created.shopRef).toBe('string');
    expect(created.shopRef.length).toBeGreaterThan(0);
    expect(res.text).not.toContain('credentialsEnc');
    expect(res.text).not.toContain('credentials_enc');

    res = await request('/api/shops', { method: 'POST', cookie: admin, body: {
      siteCode: 'TH', shopName: '标识重复店', shopRef: 'bkk-flagship',
    } });
    expect(res.status).toBe(201);
    const explicitRefId = res.body.shop.id;
    res = await request('/api/shops', { method: 'POST', cookie: admin, body: {
      siteCode: 'TH', shopName: '标识重复店2', shopRef: 'bkk-flagship',
    } });
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/店铺标识/);

    res = await request('/api/shops/' + created.id, { method: 'PATCH', cookie: admin, body: {
      shopName: '曼谷旗舰店二店', listingTier: 'non_mall', notes: '更新备注',
    } });
    expect(res.status).toBe(200);
    expect(res.body.shop).toMatchObject({
      id: created.id, shopName: '曼谷旗舰店二店', listingTier: 'non_mall', notes: '更新备注', status: 'active',
    });
    res = await request('/api/shops/' + explicitRefId, { method: 'PATCH', cookie: admin, body: { status: 'pending' } });
    expect(res.status).toBe(400);
    res = await request('/api/shops/999999', { method: 'PATCH', cookie: admin, body: { notes: 'x' } });
    expect(res.status).toBe(404);

    await store.pg.query(`UPDATE shop_accounts SET credentials_enc = decode('0102', 'hex'),
      token_expires_at = now() + interval '1 day' WHERE id = $1`, [created.id]);
    res = await request('/api/shops?siteCode=TH&includeInactive=true', { cookie: admin });
    const withCreds = res.body.items.find((s: { id: number }) => s.id === created.id);
    expect(withCreds).toMatchObject({ hasCredentials: true });
    expect(typeof withCreds.tokenExpiresAt).toBe('string');
    expect(res.text).not.toContain('credentialsEnc');
    expect(res.text).not.toContain('0102');

    res = await request('/api/shops?siteCode=TH&includeInactive=true', { cookie: admin });
    const thManual = res.body.items.find((s: { platform: string; shopRef: string }) =>
      s.platform === 'manual_export' && s.shopRef === 'manual-th-company');
    expect(thManual).toBeTruthy();
    expect(thManual.status).toBe('active');
    res = await request('/api/shops/' + thManual.id, { method: 'PATCH', cookie: admin, body: { status: 'paused' } });
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/最后一个/);
    res = await request('/api/shops/' + thManual.id, { method: 'PATCH', cookie: admin, body: { status: 'revoked' } });
    expect(res.status).toBe(409);

    res = await request('/api/shops', { method: 'POST', cookie: admin, body: {
      siteCode: 'TH', shopName: '泰国备用手工店', platform: 'manual_export',
    } });
    expect(res.status).toBe(201);
    const backup = res.body.shop;
    expect(backup).toMatchObject({ platform: 'manual_export', currency: 'THB', status: 'active' });
    res = await request('/api/shops/' + thManual.id, { method: 'PATCH', cookie: admin, body: { status: 'paused' } });
    expect(res.status).toBe(200);
    res = await request('/api/shops?siteCode=TH', { cookie: admin });
    expect(res.body.items.some((s: { id: number }) => s.id === thManual.id)).toBe(false);
    res = await request('/api/shops?siteCode=TH&includeInactive=true', { cookie: admin });
    expect(res.body.items.find((s: { id: number }) => s.id === thManual.id).status).toBe('paused');
    res = await request('/api/shops/' + backup.id, { method: 'PATCH', cookie: admin, body: { status: 'paused' } });
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/最后一个/);
    res = await request('/api/shops/' + thManual.id, { method: 'PATCH', cookie: admin, body: { status: 'active' } });
    expect(res.status).toBe(200);
    expect(res.body.shop.status).toBe('active');
    const attempts = await Promise.allSettled([
      updateShop(store, thManual.id, { status: 'paused' }),
      updateShop(store, backup.id, { status: 'revoked' }),
    ]);
    expect(attempts.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(attempts.find(r => r.status === 'rejected')).toMatchObject({ reason: { code: 'last_manual_shop' } });
    expect(await resolveDefaultShop(store, 'TH')).toMatchObject({ status: 'active' });
  } finally { await close(); }
}, 60000);

test('泰国站 THB 与越南站 VND 的商品、费率、定时与导出完全隔离', async () => {
  const { store, base, request, csrfFor, close } = await start();
  try {
    const admin = await createAdmin(request);

    const vnCsv = ['source_product_id,title,price_vnd,units_sold,category_path,cover_url,brand,cargo_type',
      'VN-ISO-1,Áo thun nam,251968,5265,Thời trang,,,general'].join('\r\n');
    let res = await request('/api/products/import', { method: 'POST', cookie: admin, body: { csv: vnCsv } });
    expect(res.status).toBe(200);
    expect(res.body.imported).toBe(1);
    const thCsv = ['商品编号,商品名称,售价（泰铢）,销量,类目,主图链接,品牌,货物类型',
      'TH-ISO-1,โคมไฟตั้งโต๊ะ,259,120,家居,,,general'].join('\r\n');
    res = await request('/api/products/import?siteCode=TH', { method: 'POST', cookie: admin, body: { csv: thCsv } });
    expect(res.status).toBe(200);
    expect(res.body.imported).toBe(1);
    const thImported = res.body.items[0];
    res = await request('/api/products/import', { method: 'POST', cookie: admin, body: {
      csv: ['source_product_id,title,price,units_sold,category_path,cover_url,brand,cargo_type',
        'TH-ISO-2,พัดลมตั้งโต๊ะ,199,80,家居,,,general'].join('\r\n'), siteCode: 'TH',
    } });
    expect(res.status).toBe(200);
    expect(res.body.imported).toBe(1);

    res = await request('/api/products?siteCode=TH', { cookie: admin });
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(2);
    expect(res.body.items.every((p: { siteCode: string; currency: string; locale: string }) =>
      p.siteCode === 'TH' && p.currency === 'THB' && p.locale === 'th')).toBe(true);
    expect(res.body.items.some((p: { sourceProductId: string }) => p.sourceProductId === 'VN-ISO-1')).toBe(false);
    res = await request('/api/products?siteCode=VN', { cookie: admin });
    expect(res.body.total).toBe(1);
    expect(res.body.items[0]).toMatchObject({ sourceProductId: 'VN-ISO-1', siteCode: 'VN', currency: 'VND' });
    res = await request('/api/products', { cookie: admin });
    expect(res.body.total).toBe(1);
    expect(res.body.items[0].sourceProductId).toBe('VN-ISO-1');

    res = await request('/api/products/' + thImported.id + '/archive', { method: 'POST', cookie: admin, body: { reason: '隔离测试' } });
    expect(res.status).toBe(200);
    res = await request('/api/products?siteCode=TH', { cookie: admin });
    expect(res.body.archivedCount).toBe(1);
    res = await request('/api/products?siteCode=VN', { cookie: admin });
    expect(res.body.archivedCount).toBe(0);
    await request('/api/products/' + thImported.id + '/unarchive', { method: 'POST', cookie: admin, body: {} });

    res = await request('/api/products?siteCode=ID', { cookie: admin });
    expect(res.status).toBe(400);
    res = await request('/api/products/import', { method: 'POST', cookie: admin, body: { csv: vnCsv, siteCode: 'ID' } });
    expect(res.status).toBe(400);

    const feeBase = { platform: 'tiktok_shop', ruleType: 'fx_loss', listingTier: 'non_mall',
      effectiveFrom: '2026-12-01', effectiveTo: '2026-12-31', verifiedStatus: 'verified' };
    res = await request('/api/fees', { method: 'POST', cookie: admin, body: { ...feeBase, siteCode: 'VN', rate: '0.011' } });
    expect(res.status).toBe(201);
    res = await request('/api/fees', { method: 'POST', cookie: admin, body: { ...feeBase, siteCode: 'TH', rate: '0.031' } });
    expect(res.status).toBe(201);
    const thFee = res.body.item;
    res = await request('/api/fees/' + thFee.id, { method: 'PATCH', cookie: admin, body: { sourceNote: '泰国站手续费' } });
    expect(res.status).toBe(200);
    expect(res.body.item.sourceNote).toBe('泰国站手续费');
    res = await request('/api/fees?siteCode=TH', { cookie: admin });
    expect(res.body.items.every((f: { siteCode: string }) => f.siteCode === 'TH')).toBe(true);
    expect(res.body.items.some((f: { rate: string }) => f.rate === '0.031000')).toBe(true);
    expect(res.body.items.some((f: { rate: string }) => f.rate === '0.011000')).toBe(false);
    expect(res.body.fxRates.every((f: { baseCurrency: string }) => f.baseCurrency !== 'THB')).toBe(true);
    res = await request('/api/fees?siteCode=VN', { cookie: admin });
    expect(res.body.items.some((f: { rate: string }) => f.rate === '0.011000')).toBe(true);
    expect(res.body.items.some((f: { rate: string }) => f.rate === '0.031000')).toBe(false);

    res = await request('/api/schedule?siteCode=TH', { cookie: admin });
    expect(res.status).toBe(200);
    expect(res.body.schedule).toMatchObject({ siteCode: 'TH', enabled: false });
    res = await request('/api/schedule?siteCode=TH', { method: 'PUT', cookie: admin, body: {
      enabled: true, cronExpr: '15 9 * * *', maxProducts: 5, dailyBudgetCny: 20, triggerMode: 'sandbox',
    } });
    expect(res.status).toBe(200);
    expect(res.body.schedule).toMatchObject({
      siteCode: 'TH', enabled: true, cronExpr: '15 9 * * *', maxProducts: 5, dailyBudgetCny: 20, triggerMode: 'sandbox',
    });
    res = await request('/api/schedule?siteCode=VN', { cookie: admin });
    expect(res.body.schedule).toMatchObject({ siteCode: 'VN', enabled: false, maxProducts: 10, dailyBudgetCny: 10 });
    res = await request('/api/schedule?siteCode=TH', { method: 'PUT', cookie: admin, body: { maxProducts: 6 } });
    expect(res.status).toBe(200);
    res = await request('/api/schedule?siteCode=VN', { cookie: admin });
    expect(res.body.schedule.maxProducts).toBe(10);
    res = await request('/api/schedule?siteCode=ID', { cookie: admin });
    expect(res.status).toBe(400);
    for (const siteCode of ['ID', 'XX', '']) {
      res = await request('/api/schedule?siteCode=' + siteCode, { method: 'PUT', cookie: admin, body: { enabled: true } });
      expect(res.status).toBe(400);
    }
    expect((await getSchedule(store, 'VN')).enabled).toBe(false);

    await enableSiteFees(store, 'TH');
    await runSandboxSite(store, 'TH');
    res = await request('/api/runs', { method: 'POST', cookie: admin, body: {
      siteCode: 'TH', triggerMode: 'sandbox', maxProducts: 1,
    } });
    expect(res.status).toBe(201);
    expect(res.body.run.status).toBe('completed');
    expect(res.body.run.siteCode).toBe('TH');
    res = await request('/api/pipeline/runs', { method: 'POST', cookie: admin, body: {
      siteCode: 'VN', triggerMode: 'sandbox', maxProducts: 1,
    } });
    expect(res.status).toBe(201);
    expect(res.body.run.status).toBe('completed');

    res = await request('/api/products?siteCode=TH&status=ready', { cookie: admin });
    const thReady = res.body.items[0];
    expect(thReady).toBeTruthy();
    expect(thReady).toMatchObject({ siteCode: 'TH', currency: 'THB' });
    await approveDemo(request, admin, thReady.id);
    const thZip = await fetch(base + '/api/products/' + thReady.id + '/export?format=zip', { method: 'POST', headers: csrfFor(admin) });
    expect(thZip.status).toBe(200);
    expect(thZip.headers.get('content-disposition')).toContain('product-' + thReady.id + '-th.zip');
    expect(Buffer.from(await thZip.arrayBuffer()).length).toBeGreaterThan(0);

    res = await request('/api/products?siteCode=VN&status=ready', { cookie: admin });
    const vnReady = res.body.items[0];
    expect(vnReady).toBeTruthy();
    expect(vnReady).toMatchObject({ siteCode: 'VN', currency: 'VND' });
    await approveDemo(request, admin, vnReady.id);
    const vnZip = await fetch(base + '/api/products/' + vnReady.id + '/export?format=zip', { method: 'POST', headers: csrfFor(admin) });
    expect(vnZip.status).toBe(200);
    expect(vnZip.headers.get('content-disposition')).toContain('product-' + vnReady.id + '-vn.zip');

    res = await request('/api/exports?siteCode=TH', { cookie: admin });
    expect(res.body.total).toBe(1);
    expect(res.body.items[0]).toMatchObject({ siteCode: 'TH', productId: thReady.id, shopName: '泰国站默认手工店' });
    expect(typeof res.body.items[0].shopAccountId).toBe('number');
    res = await request('/api/exports?siteCode=VN', { cookie: admin });
    expect(res.body.total).toBe(1);
    expect(res.body.items[0]).toMatchObject({ siteCode: 'VN', productId: vnReady.id, shopName: '越南站默认手工店' });
    const originalShopId = res.body.items[0].shopAccountId;
    const legacyKey = 'EXP-VN-' + vnReady.id + '-' + vnReady.evaluation.id;
    await store.pg.query("UPDATE publish_jobs SET idempotency_key = $1, request_payload = '{}' WHERE shop_account_id = $2",
      [legacyKey, originalShopId]);
    const vnItem = (await productDetail(store, BigInt(vnReady.id)))!;
    const archive = Buffer.from(await vnZip.arrayBuffer());
    expect(await recordExport(store, vnItem, archive)).toBe(true);
    const backup = await createShop(store, { siteCode: 'VN', shopName: '备用店', platform: 'manual_export' });
    expect(await recordExport(store, vnItem, archive, { shopAccountId: backup.id, confirmCrossShop: true })).toBe(true);
    const vnJobs = await listPublishJobs(store, { siteCode: 'VN', productId: vnItem.id });
    expect(vnJobs.items.map(job => job.idempotencyKey).sort()).toEqual([legacyKey, legacyKey + '-shop-' + backup.id]);
    const thShopId = (await request('/api/shops?siteCode=TH', { cookie: admin }))
      .body.items.find((s: { platform: string }) => s.platform === 'manual_export').id;
    res = await request('/api/exports?shopAccountId=' + thShopId, { cookie: admin });
    expect(res.body.total).toBe(1);
    expect(res.body.items[0].productId).toBe(thReady.id);
    res = await request('/api/exports?siteCode=VN&shopAccountId=' + thShopId, { cookie: admin });
    expect(res.body.total).toBe(0);
    res = await request('/api/onboarding?siteCode=TH', { cookie: admin });
    expect(res.status).toBe(200);
    expect(res.body.steps.find((s: { key: string }) => s.key === 'fees').description).toContain('泰国站');
    expect(res.body.steps.find((s: { key: string }) => s.key === 'review_export').progressText).toContain('1 个已审批通过');
    res = await request('/api/onboarding', { cookie: admin });
    expect(res.body.steps.find((s: { key: string }) => s.key === 'fees').description).toContain('越南站');
    res = await request('/api/onboarding?siteCode=ID', { cookie: admin });
    expect(res.status).toBe(400);
  } finally { await close(); }
}, 90000);

test('泰国站缺汇率降级为 needs_data 并阻止导出，补齐 THB 汇率与运费后可正常导出', async () => {
  const { store, base, request, csrfFor, close } = await start();
  try {
    const admin = await createAdmin(request);
    const csv = ['商品编号,商品名称,售价（泰铢）,销量,类目,主图链接,品牌,货物类型',
      'TH-FX-1,โคมไฟตั้งโต๊ะ,259,120,家居,,,general'].join('\r\n');
    let res = await request('/api/products/import', { method: 'POST', cookie: admin, body: { csv, siteCode: 'TH' } });
    expect(res.status).toBe(200);
    expect(res.body.imported).toBe(1);
    const productId = res.body.items[0].id;

    res = await request('/api/products/' + productId + '/quotes', { method: 'POST', cookie: admin, body: {
      detailUrl: 'https://detail.1688.com/offer/887102909999.html',
      supplierName: '义乌佳禾日用品厂', title: 'โคมไฟตั้งโต๊ะ', spec: '标准款',
      unitPriceCny: '28.50', domesticShippingCny: '3.00', declaredWeightKg: '0.35',
      lengthCm: '22', widthCm: '14', heightCm: '8', moq: 2,
    } });
    expect(res.status).toBe(201);
    res = await request('/api/products/' + productId + '/evaluate', { method: 'POST', cookie: admin, body: {} });
    expect(res.status).toBe(200);
    expect(res.body.item.profitConfidence).toBe('needs_data');
    expect(res.body.item.missingDataReasons).toContain('missing_fx');
    expect(res.body.item.riskFlags).toContain('missing_fx');
    expect(res.body.item.evaluation).toBeNull();

    res = await request('/api/products/' + productId, { cookie: admin });
    expect(res.body.item.profitConfidence).toBe('needs_data');
    expect(res.body.item.missingDataReasons).toContain('missing_fx');

    const blockedExport = await fetch(base + '/api/products/' + productId + '/export?format=zip',
      { method: 'POST', headers: csrfFor(admin) });
    expect(blockedExport.status).toBe(409);

    res = await request('/api/fees/fx/refresh?siteCode=TH', { method: 'POST', cookie: admin, body: {} });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/实时汇率/);
    res = await request('/api/fees/fx/refresh?siteCode=ID', { method: 'POST', cookie: admin, body: {} });
    expect(res.status).toBe(400);
    const fxRows = await store.pg.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM fx_rates WHERE base_currency = 'THB'");
    expect(fxRows.rows[0]!.n).toBe(0);

    const today = new Date().toISOString().slice(0, 10);
    await saveSiteFxRate(store, 'TH', { rate: '0.2050000000', source: 'fx_auto', asOf: today });
    const feeBase = { platform: 'tiktok_shop', siteCode: 'TH', listingTier: 'non_mall',
      effectiveFrom: '2026-12-01', effectiveTo: '2026-12-31', verifiedStatus: 'verified' };
    res = await request('/api/fees', { method: 'POST', cookie: admin, body: { ...feeBase, ruleType: 'commission', rate: '0.14' } });
    expect(res.status).toBe(201);
    res = await request('/api/fees', { method: 'POST', cookie: admin, body: { ...feeBase, ruleType: 'transaction_fee', rate: '0.02' } });
    expect(res.status).toBe(201);
    res = await request('/api/fees', { method: 'POST', cookie: admin, body: {
      ...feeBase, ruleType: 'shipping_rate_card', currency: 'CNY', fixedAmount: '5',
    } });
    expect(res.status).toBe(201);

    res = await request('/api/products/' + productId + '/evaluate', { method: 'POST', cookie: admin, body: {} });
    expect(res.status).toBe(200);
    expect(res.body.item.profitConfidence).toBe('decidable');
    expect(res.body.item.missingDataReasons).not.toContain('missing_fx');
    expect(res.body.item.riskFlags).not.toContain('missing_fx');
    expect(res.body.item.evaluation).toBeTruthy();
    expect(res.body.item.evaluation.gateResult).not.toBe('block');
    expect(res.body.item.evaluation.netProfitCny).not.toBeNull();
    expect(res.body.item.evaluation.currency).toBe('THB');

    await runSandboxSite(store, 'TH');
    res = await request('/api/products?siteCode=TH&status=ready', { cookie: admin });
    const ready = res.body.items.find((p: { sourceProductId: string }) => p.sourceProductId !== 'TH-FX-1');
    expect(ready).toBeTruthy();
    expect(ready.currency).toBe('THB');
    await approveDemo(request, admin, ready.id);
    const zip = await fetch(base + '/api/products/' + ready.id + '/export?format=zip', { method: 'POST', headers: csrfFor(admin) });
    expect(zip.status).toBe(200);
    expect(zip.headers.get('content-disposition')).toContain('product-' + ready.id + '-th.zip');
    res = await request('/api/exports?siteCode=TH', { cookie: admin });
    expect(res.body.total).toBe(1);
    expect(res.body.items[0]).toMatchObject({ siteCode: 'TH', productId: ready.id, shopName: '泰国站默认手工店' });
    const archive = Buffer.from(await zip.arrayBuffer());
    const item = (await productDetail(store, BigInt(ready.id)))!;
    const first = res.body.items[0].shopAccountId;
    const second = await createShop(store, { siteCode: 'TH', shopName: '备用店', platform: 'manual_export' });
    await updateShop(store, first, { status: 'paused' });
    await expect(recordExportReceipt(store, { productId: ready.id, archive, shopAccountId: first }))
      .rejects.toMatchObject({ status: 400 });
    await expect(recordExport(store, item, archive)).rejects.toMatchObject({ code: 'same_site_shop_conflict' });
    expect(await recordExport(store, item, archive, { confirmCrossShop: true })).toBe(true);
    const jobs = await store.pg.query(`SELECT idempotency_key, request_payload FROM publish_jobs ORDER BY id`);
    expect(jobs.rows).toEqual([first, second.id].map(shopAccountId => ({
      idempotency_key: 'EXP-TH-' + item.id + '-' + item.evaluation!.id + '-shop-' + shopAccountId,
      request_payload: expect.objectContaining({ productId: item.id, shopAccountId, siteCode: 'TH' }),
    })));
    await store.pg.query("UPDATE publish_jobs SET request_payload = '{}' WHERE shop_account_id = $1", [first]);
    const filtered = await listPublishJobs(store, { siteCode: 'TH', productId: item.id });
    expect(filtered.total).toBe(2);
    for (const job of filtered.items) expect(job).toMatchObject({ siteCode: 'TH', productId: item.id });
  } finally { await close(); }
}, 90000);

test('同站多店防撞款：导出与刊登 409、确认后放行、独立幂等与店铺分发记录', async () => {
  const { store, base, request, csrfFor, close } = await start();
  try {
    const admin = await createAdmin(request);
    const operator = await createUserAndLogin(request, admin, 'multi_operator', 'operator');
    let res = await request('/api/pipeline/runs', { method: 'POST', cookie: admin, body: {
      siteCode: 'VN', triggerMode: 'sandbox', maxProducts: 1,
    } });
    expect(res.status).toBe(201);
    res = await request('/api/products?siteCode=VN&status=ready', { cookie: admin });
    const product = res.body.items[0];
    expect(product).toBeTruthy();
    await approveDemo(request, operator, product.id);
    await store.pg.query(`UPDATE supplier_quotes SET dropship_ok = true,
      raw_payload = raw_payload || '{"matchStatus":"match","dispatchHours":12,"dropshipOk":true}'::jsonb
      WHERE product_id = $1`, [product.id]);
    const productPath = '/api/products/' + product.id;

    const createShop = async (body: Record<string, unknown>) => {
      const created = await request('/api/shops', { method: 'POST', cookie: admin, body });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      return created.body.shop as { id: number; shopName: string; shopRef: string; platform: string };
    };
    const shopA = await createShop({ siteCode: 'VN', shopName: '越南A店', platform: 'manual_export', listingTier: 'non_mall' });
    const shopB = await createShop({ siteCode: 'VN', shopName: '越南B店', platform: 'manual_export', listingTier: 'mall' });
    const shopC = await createShop({ siteCode: 'VN', shopName: '越南C店', platform: 'tiktok_shop', listingTier: 'mall' });
    const shopD = await createShop({ siteCode: 'VN', shopName: '越南D店', platform: 'tiktok_shop', listingTier: 'non_mall' });
    const pausedShop = await createShop({ siteCode: 'VN', shopName: '越南停用店', platform: 'manual_export' });
    res = await request('/api/shops/' + pausedShop.id, { method: 'PATCH', cookie: admin, body: { status: 'paused' } });
    expect(res.status).toBe(200);
    const thShop = (await request('/api/shops?siteCode=TH', { cookie: admin }))
      .body.items.find((s: { platform: string }) => s.platform === 'manual_export');

    const pending = await store.pg.query<{ id: string }>(`INSERT INTO publish_jobs
      (adapter, job_type, idempotency_key, shop_account_id, request_payload)
      VALUES ('tiktok_shop','publish','pending-test',$1,$2) RETURNING id`,
    [shopC.id, JSON.stringify({ siteCode: 'VN', productId: product.id })]);
    for (const status of ['queued', 'leased', 'running', 'succeeded']) {
      await store.pg.query('UPDATE publish_jobs SET status = $1 WHERE id = $2', [status, pending.rows[0]!.id]);
      const blocked = await request('/api/publish-jobs', { method: 'POST', cookie: operator,
        body: { productId: product.id, shopAccountId: shopD.id } });
      expect(blocked.status, status).toBe(409);
      expect(blocked.body.conflicts).toMatchObject([{ shopAccountId: shopC.id }]);
    }
    await store.pg.query('DELETE FROM publish_jobs WHERE id = $1', [pending.rows[0]!.id]);

    const shopAExport = await fetch(base + productPath + '/export?format=zip&shopAccountId=' + shopA.id,
      { method: 'POST', headers: csrfFor(operator) });
    expect(shopAExport.status).toBe(200);
    const archive = Buffer.from(await shopAExport.arrayBuffer());
    const item = (await productDetail(store, BigInt(product.id)))!;
    await expect(recordExport(store, item, archive, { siteCode: 'TH', shopAccountId: thShop.id, confirmCrossShop: true }))
      .rejects.toMatchObject({ status: 400, message: expect.stringContaining('站点') });
    await expect(recordExport(store, item, archive, { shopAccountId: thShop.id })).rejects.toMatchObject({ status: 400 });
    await expect(recordExport(store, item, archive, { shopAccountId: shopB.id }))
      .rejects.toMatchObject({ status: 409, code: 'same_site_shop_conflict' });
    await expect(recordExport(store, item, archive, {
      shopAccountId: shopB.id, confirmCrossShop: true, actorRole: 'operator',
    })).rejects.toMatchObject({ status: 403, code: 'forbidden', message: '跨店铺防撞确认仅限管理员操作' });
    for (const params of [{ siteCode: 'TH', shopAccountId: thShop.id }, { shopAccountId: thShop.id },
      { shopAccountId: 999999 }, { productId: 999999 }]) {
      await expect(recordExportReceipt(store, { productId: item.id, archive, ...params }))
        .rejects.toMatchObject({ status: 400 });
    }
    expect((await store.pg.query('SELECT id FROM export_receipts')).rows).toHaveLength(1);
    res = await request('/api/exports?shopAccountId=' + shopA.id, { cookie: operator });
    expect(res.body.total).toBe(1);
    expect(res.body.items[0]).toMatchObject({
      productId: product.id, siteCode: 'VN', shopAccountId: shopA.id, shopName: '越南A店',
    });

    const conflict = await fetch(base + productPath + '/export?format=zip&shopAccountId=' + shopB.id,
      { method: 'POST', headers: csrfFor(operator) });
    expect(conflict.status).toBe(409);
    const conflictBody = await conflict.json();
    expect(conflictBody).toMatchObject({
      error: 'same_site_shop_conflict',
      message: '该商品已在同站其他店铺导出或上架，请确认已更换主图和标题以防重复铺货',
    });
    expect(conflictBody.conflicts).toEqual([
      { shopAccountId: shopA.id, shopName: '越南A店', status: 'exported' },
    ]);

    const operatorConfirm = await fetch(base + productPath + '/export?format=zip&shopAccountId=' + shopB.id
      + '&confirmCrossShop=true', { method: 'POST', headers: csrfFor(operator) });
    expect(operatorConfirm.status).toBe(403);
    expect(await operatorConfirm.json()).toEqual({ error: 'forbidden', message: '跨店铺防撞确认仅限管理员操作' });
    const confirmed = await fetch(base + productPath + '/export?format=zip&shopAccountId=' + shopB.id
      + '&confirmCrossShop=true', { method: 'POST', headers: csrfFor(admin) });
    expect(confirmed.status).toBe(200);
    res = await request('/api/exports?shopAccountId=' + shopB.id, { cookie: operator });
    expect(res.body.total).toBe(1);
    expect(res.body.items[0]).toMatchObject({
      productId: product.id, siteCode: 'VN', shopAccountId: shopB.id, shopName: '越南B店',
    });
    res = await request('/api/exports?siteCode=VN&shopAccountId=' + shopB.id, { cookie: operator });
    expect(res.body.total).toBe(1);
    res = await request('/api/exports?siteCode=TH&shopAccountId=' + shopB.id, { cookie: operator });
    expect(res.body.total).toBe(0);

    const badShop = await fetch(base + productPath + '/export?format=zip&shopAccountId=' + thShop.id,
      { method: 'POST', headers: csrfFor(operator) });
    expect(badShop.status).toBe(400);
    expect((await badShop.json()).error).toContain('站点');
    const missingShop = await fetch(base + productPath + '/export?format=zip&shopAccountId=999999',
      { method: 'POST', headers: csrfFor(operator) });
    expect(missingShop.status).toBe(400);
    const pausedExport = await fetch(base + productPath + '/export?format=zip&shopAccountId=' + pausedShop.id,
      { method: 'POST', headers: csrfFor(operator) });
    expect(pausedExport.status).toBe(400);

    res = await request(productPath, { cookie: operator });
    expect(res.status).toBe(200);
    expect(res.body.item.shopDistributions).toEqual([
      expect.objectContaining({
        shopAccountId: shopA.id, shopName: '越南A店', listingTier: 'non_mall', siteCode: 'VN',
        platform: 'manual_export', status: 'exported', listingUrl: null,
      }),
      expect.objectContaining({
        shopAccountId: shopB.id, shopName: '越南B店', listingTier: 'mall', siteCode: 'VN',
        platform: 'manual_export', status: 'exported',
      }),
    ]);
    expect(typeof res.body.item.shopDistributions[0].exportedAt).toBe('string');

    const publish = (body: Record<string, unknown>, cookie = operator) => request('/api/publish-jobs', {
      method: 'POST', cookie, body: { productId: product.id, mode: 'sandbox', ...body },
    });
    res = await publish({ shopAccountId: shopC.id });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('same_site_shop_conflict');
    expect(res.body.message).toBe('该商品已在同站其他店铺导出或上架，请确认已更换主图和标题以防重复铺货');
    expect(res.body.conflicts).toEqual(expect.arrayContaining([
      { shopAccountId: shopA.id, shopName: '越南A店', status: 'exported' },
      { shopAccountId: shopB.id, shopName: '越南B店', status: 'exported' },
    ]));

    res = await publish({ shopAccountId: shopC.id, confirmCrossShop: true }, admin);
    expect(res.status).toBe(201);
    expect(res.body.job).toMatchObject({
      productId: product.id, siteCode: 'VN', status: 'succeeded', platform: 'tiktok_shop',
    });
    expect(res.body.job.idempotencyKey).toBe(
      'tiktok_shop:VN:sandbox:shop:' + shopC.id + ':product:' + product.id + ':v1');
    const jobC = res.body.job;
    res = await publish({ shopAccountId: shopC.id, confirmCrossShop: true }, admin);
    expect(res.status).toBe(200);
    expect(res.body.idempotentReused).toBe(true);
    expect(res.body.job.id).toBe(jobC.id);
    expect(res.body.job.idempotencyKey).toBe(jobC.idempotencyKey);

    res = await publish({ shopAccountId: shopD.id });
    expect(res.status).toBe(409);
    expect(res.body.conflicts).toEqual(expect.arrayContaining([
      { shopAccountId: shopC.id, shopName: '越南C店', status: 'listed' },
      { shopAccountId: shopA.id, shopName: '越南A店', status: 'exported' },
      { shopAccountId: shopB.id, shopName: '越南B店', status: 'exported' },
    ]));
    res = await publish({ shopAccountId: shopD.id, confirmCrossShop: true }, admin);
    expect(res.status).toBe(201);
    expect(res.body.job.idempotencyKey).toBe(
      'tiktok_shop:VN:sandbox:shop:' + shopD.id + ':product:' + product.id + ':v1');
    expect(res.body.job.id).not.toBe(jobC.id);
    expect(res.body.job.remoteItemId).not.toBe(jobC.remoteItemId);

    const jobs = await store.pg.query<{ idempotency_key: string; shop_account_id: string }>(
      "SELECT idempotency_key, shop_account_id::text FROM publish_jobs WHERE adapter = 'tiktok_shop' ORDER BY id");
    expect(jobs.rows).toHaveLength(2);
    expect(jobs.rows[0]!.idempotency_key).toBe(jobC.idempotencyKey);
    expect(jobs.rows[1]!.idempotency_key).toBe(
      'tiktok_shop:VN:sandbox:shop:' + shopD.id + ':product:' + product.id + ':v1');
    expect(jobs.rows.map(row => row.shop_account_id)).toEqual([String(shopC.id), String(shopD.id)]);
    const exportJobs = await store.pg.query<{ idempotency_key: string }>(
      "SELECT idempotency_key FROM publish_jobs WHERE adapter = 'manual_export' ORDER BY id");
    expect(exportJobs.rows.map(row => row.idempotency_key)).toEqual([
      'EXP-VN-' + product.id + '-' + product.evaluation.id + '-shop-' + shopA.id,
      'EXP-VN-' + product.id + '-' + product.evaluation.id + '-shop-' + shopB.id,
    ]);

    res = await publish({ shopAccountId: shopC.id, confirmCrossShop: true });
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'forbidden', message: '跨店铺防撞确认仅限管理员操作' });
    res = await publish({ shopAccountId: thShop.id, confirmCrossShop: true }, admin);
    expect(res.status).toBe(400);
    res = await publish({ shopAccountId: 999999, confirmCrossShop: true }, admin);
    expect(res.status).toBe(400);
    res = await publish({ shopAccountId: pausedShop.id, confirmCrossShop: true }, admin);
    expect(res.status).toBe(400);
    res = await publish({ siteCode: 'TH', confirmCrossShop: true }, admin);
    expect(res.status).toBe(400);

    res = await request(productPath, { cookie: operator });
    const distributions = res.body.item.shopDistributions as Array<Record<string, unknown>>;
    expect(distributions).toHaveLength(4);
    expect(distributions.find(d => d.shopAccountId === shopC.id)).toMatchObject({
      shopName: '越南C店', listingTier: 'mall', siteCode: 'VN', platform: 'tiktok_shop', status: 'listed',
    });
    expect(distributions.find(d => d.shopAccountId === shopC.id)!.remoteItemId).toBe(jobC.remoteItemId);
    expect(distributions.find(d => d.shopAccountId === shopD.id)).toMatchObject({
      shopName: '越南D店', status: 'listed', platform: 'tiktok_shop',
    });
    expect(typeof distributions.find(d => d.shopAccountId === shopC.id)!.listedAt).toBe('string');
  } finally { await close(); }
}, 90000);

test('手动核实汇率接口仅管理员可写，严格校验并解锁泰国站利润结论', async () => {
  const { store, request, close } = await start();
  try {
    const admin = await createAdmin(request);
    const operator = await createUserAndLogin(request, admin, 'fx_operator', 'operator');
    const viewer = await createUserAndLogin(request, admin, 'fx_viewer', 'viewer');

    let res = await request('/api/fees/fx', { method: 'POST', body: { siteCode: 'TH', rate: '0.2050000000' } });
    expect(res.status).toBe(401);
    for (const cookie of [operator, viewer]) {
      res = await request('/api/fees/fx', { method: 'POST', cookie, body: { siteCode: 'TH', rate: '0.2050000000' } });
      expect(res.status).toBe(403);
      expect(res.body.message).toBe('仅管理员可配置服务与权限');
    }

    const invalidBodies: unknown[] = [
      { siteCode: 'ID', rate: '0.205' },
      { siteCode: 'XX', rate: '0.205' },
      { siteCode: 123, rate: '0.205' },
      { siteCode: '', rate: '0.205' },
      { siteCode: 'TH' },
      { siteCode: 'TH', rate: null },
      { siteCode: 'TH', rate: '0' },
      { siteCode: 'TH', rate: '-0.1' },
      { siteCode: 'TH', rate: 'abc' },
      { siteCode: 'TH', rate: '0.12345678901' },
      { siteCode: 'TH', rate: '0.205', asOf: 123 },
      { siteCode: 'TH', rate: '0.205', asOf: '2026/01/01' },
      { siteCode: 'TH', rate: '0.205', asOf: '2026-02-30' },
    ];
    for (const body of invalidBodies) {
      res = await request('/api/fees/fx', { method: 'POST', cookie: admin, body });
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    res = await request('/api/fees/fx?siteCode=TH', { method: 'POST', cookie: admin, body: { siteCode: 'VN', rate: '0.205' } });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('两处填写的站点不一致');
    expect((await store.pg.query<{ n: number }>("SELECT count(*)::int AS n FROM fx_rates WHERE base_currency = 'THB'"))
      .rows[0]!.n).toBe(0);

    await enableSiteFees(store, 'TH');
    const csv = ['商品编号,商品名称,售价（泰铢）,销量,类目,主图链接,品牌,货物类型',
      'TH-MANUAL-FX,โคมไฟตั้งโต๊ะ,259,120,家居,,,general'].join('\r\n');
    res = await request('/api/products/import', { method: 'POST', cookie: admin, body: { csv, siteCode: 'TH' } });
    expect(res.status).toBe(200);
    const productId = res.body.items[0].id;
    res = await request('/api/products/' + productId + '/quotes', { method: 'POST', cookie: admin, body: {
      detailUrl: 'https://detail.1688.com/offer/887102908888.html',
      supplierName: '义乌佳禾日用品厂', title: 'โคมไฟตั้งโต๊ะ', spec: '标准款',
      unitPriceCny: '28.50', domesticShippingCny: '3.00', declaredWeightKg: '0.35',
      lengthCm: '22', widthCm: '14', heightCm: '8', moq: 2,
    } });
    expect(res.status).toBe(201);
    res = await request('/api/products/' + productId + '/evaluate', { method: 'POST', cookie: admin, body: {} });
    expect(res.status).toBe(200);
    expect(res.body.item.profitConfidence).toBe('needs_data');
    expect(res.body.item.missingDataReasons).toContain('missing_fx');

    const today = new Date().toISOString().slice(0, 10);
    res = await request('/api/fees/fx?siteCode=TH', { method: 'POST', cookie: admin, body: { siteCode: 'TH', rate: '0.2050000000' } });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toEqual({ ok: true, siteCode: 'TH', fxRate: {
      baseCurrency: 'THB', quoteCurrency: 'CNY', rate: '0.2050000000', source: 'manual', asOf: today, verified: true,
    } });
    res = await request('/api/fees/fx', { method: 'POST', cookie: admin, body: { siteCode: 'TH', rate: 0.205, asOf: today } });
    expect(res.status).toBe(201);
    expect(res.body.fxRate).toMatchObject({ rate: '0.2050000000', source: 'manual', asOf: today, verified: true });

    res = await request('/api/products/' + productId + '/evaluate', { method: 'POST', cookie: admin, body: {} });
    expect(res.status).toBe(200);
    expect(res.body.item.profitConfidence).toBe('decidable');
    expect(res.body.item.missingDataReasons).not.toContain('missing_fx');
    expect(res.body.item.evaluation).toBeTruthy();
    expect(res.body.item.evaluation.gateResult).not.toBe('block');
    expect(res.body.item.evaluation.netProfitCny).not.toBeNull();
    expect(res.body.item.evaluation.currency).toBe('THB');
    res = await request('/api/fees?siteCode=TH', { cookie: admin });
    expect(res.body.fxRates).toEqual(expect.arrayContaining([
      expect.objectContaining({ baseCurrency: 'THB', quoteCurrency: 'CNY', source: 'manual', rate: '0.2050000000', asOf: today }),
    ]));
  } finally { await close(); }
}, 90000);

test('站点筛选严格校验、店铺类型更新校验、费率档位筛选、历史回执与 README 合规提示', async () => {
  const { store, base, request, csrfFor, close } = await start();
  try {
    const admin = await createAdmin(request);
    for (const path of ['/api/shops', '/api/exports', '/api/publish-jobs']) {
      for (const siteCode of ['ID', 'XX']) {
        const res = await request(path + '?siteCode=' + siteCode, { cookie: admin });
        expect(res.status, path + ' ' + siteCode).toBe(400);
        expect(res.body.message).toBe('站点无效或暂未启用');
      }
    }
    let res = await request('/api/products/import', { method: 'POST', cookie: admin, body: {
      csv: 'source_product_id,title,price_vnd,units_sold,category_path,cover_url,brand,cargo_type\r\nVN-STRICT-1,Áo thun nam,251968,5265,Thời trang,,,general',
      siteCode: 123,
    } });
    expect(res.status).toBe(400);
    res = await request('/api/products/import?siteCode=TH', { method: 'POST', cookie: admin, body: {
      csv: 'source_product_id,title,price_vnd,units_sold,category_path,cover_url,brand,cargo_type\r\nVN-STRICT-2,Áo thun nam,251968,5265,Thời trang,,,general',
      siteCode: 'VN',
    } });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('两处填写的站点不一致');
    res = await request('/api/fees/fx/refresh?siteCode=TH', { method: 'POST', cookie: admin, body: { siteCode: 'VN' } });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('两处填写的站点不一致');
    res = await request('/api/fees/fx/refresh', { method: 'POST', cookie: admin, body: { siteCode: 123 } });
    expect(res.status).toBe(400);

    res = await request('/api/shops', { method: 'POST', cookie: admin, body: { siteCode: 'TH', shopName: '类型校验店' } });
    expect(res.status).toBe(201);
    const shopId = res.body.shop.id;
    for (const listingTier of [null, '', 'gold']) {
      res = await request('/api/shops/' + shopId, { method: 'PATCH', cookie: admin, body: { listingTier } });
      expect(res.status, String(listingTier)).toBe(400);
      expect(res.body.message).toMatch(/non_mall/);
    }

    await enableSiteFees(store, 'TH');
    await runSandboxSite(store, 'TH');
    res = await request('/api/products?siteCode=TH&status=ready', { cookie: admin });
    const thReady = res.body.items[0];
    expect(thReady).toBeTruthy();
    await approveDemo(request, admin, thReady.id);
    const zip = await fetch(base + '/api/products/' + thReady.id + '/export?format=zip', { method: 'POST', headers: csrfFor(admin) });
    expect(zip.status).toBe(200);
    const archiveText = Buffer.from(await zip.arrayBuffer()).toString('utf8');
    expect(archiveText).toContain('README.txt');
    expect(archiveText).toContain('合规提示：泰国 FDA 认证类目需提前备案；泰语标签需标注进口商信息');
    expect(archiveText).toContain('泰语');
    expect(archiveText).not.toMatch(/（th）|\(th\)/);

    const feeBase = { platform: 'tiktok_shop', siteCode: 'TH', ruleType: 'fx_loss',
      effectiveFrom: '2026-12-01', effectiveTo: '2026-12-31', verifiedStatus: 'verified' };
    res = await request('/api/fees', { method: 'POST', cookie: admin, body: { ...feeBase, listingTier: 'non_mall', rate: '0.031' } });
    expect(res.status).toBe(201);
    res = await request('/api/fees', { method: 'POST', cookie: admin, body: { ...feeBase, listingTier: 'mall', rate: '0.032' } });
    expect(res.status).toBe(201);
    res = await request('/api/fees?siteCode=TH', { cookie: admin });
    expect(res.body.items.some((f: { rate: string }) => f.rate === '0.031000')).toBe(true);
    expect(res.body.items.some((f: { rate: string }) => f.rate === '0.032000')).toBe(false);
    res = await request('/api/fees?siteCode=TH&listingTier=non_mall', { cookie: admin });
    expect(res.body.items.some((f: { rate: string }) => f.rate === '0.031000')).toBe(true);
    expect(res.body.items.some((f: { rate: string }) => f.rate === '0.032000')).toBe(false);
    res = await request('/api/fees?siteCode=TH&listingTier=mall', { cookie: admin });
    expect(res.body.items.some((f: { rate: string }) => f.rate === '0.032000')).toBe(true);
    expect(res.body.items.some((f: { rate: string }) => f.rate === '0.031000')).toBe(false);
    res = await request('/api/fees?siteCode=TH&listingTier=all', { cookie: admin });
    expect(res.body.items.some((f: { rate: string }) => f.rate === '0.031000')).toBe(true);
    expect(res.body.items.some((f: { rate: string }) => f.rate === '0.032000')).toBe(true);
    res = await request('/api/fees?siteCode=TH&listingTier=gold', { cookie: admin });
    expect(res.status).toBe(400);

    await store.pg.query(`INSERT INTO export_receipts(product_id, site_code, export_hash, exported_by)
      VALUES ($1, 'TH', 'legacy-null-shop-hash', 'legacy-operator')`, [thReady.id]);
    res = await request('/api/exports?siteCode=TH', { cookie: admin });
    expect(res.status).toBe(200);
    expect(res.body.items.find((item: { exportHash: string }) => item.exportHash === 'legacy-null-shop-hash'))
      .toMatchObject({ productId: thReady.id, siteCode: 'TH', shopAccountId: null, shopName: null, exportedBy: 'legacy-operator' });
  } finally { await close(); }
}, 90000);
