import { expect, test } from 'vitest';
import { createApi, createSelectionServer, masterKeyWarning } from '../apps/api/src/index.js';
import { bootstrapAdminFromEnv, openDatabase } from '../packages/db/src/index.js';
import { createVault } from '../packages/core/src/index.js';
import { listenLoopback } from './support/listen.js';

interface CallOptions { method?: string; body?: unknown; cookie?: string; csrf?: string | null; headers?: Record<string, string> }
interface CallResult { status: number; body: any; text: string; setCookie: string | null; cookie: string | null }

function cookieFrom(header: string | null) {
  if (!header) return null;
  const matched = header.match(/selection_session=([^;]*)/);
  return matched && matched[1] ? 'selection_session=' + matched[1] : null;
}

async function start(options: { authRequired?: boolean } = {}) {
  const store = await openDatabase('memory://', createVault());
  const api = createApi(store, undefined, options);
  const port = await listenLoopback(api.server);
  const base = 'http://127.0.0.1:' + port;
  const csrfTokens = new Map<string, string>();
  async function request(path: string, opts: CallOptions = {}): Promise<CallResult> {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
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
    const setCookie = setCookies[0] ?? null;
    const cookie = cookieFrom(setCookie);
    if (cookie && body && typeof body.csrfToken === 'string') csrfTokens.set(cookie, body.csrfToken);
    return { status: res.status, body, text, setCookie, cookie };
  }
  return { store, request, close: () => api.close() };
}

async function createAdmin(request: (path: string, opts?: CallOptions) => Promise<CallResult>,
  username = 'boss', password = 'Boss-Pass-2026') {
  const res = await request('/api/auth/setup', { method: 'POST', body: { username, displayName: '工作室管理员', password } });
  expect(res.status).toBe(201);
  if (!res.cookie) throw new Error('missing admin cookie');
  return res.cookie;
}

test('首次初始化管理员、会话 Cookie、登出失效与 /api/auth/me', async () => {
  const { request, close } = await start();
  try {
    let res = await request('/api/auth/me');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ authRequired: false, initialized: false, user: null, csrfToken: null,
      capabilities: { canManageProviders: false, canManageUsers: false, canOverrideCrossShop: false,
        canExport: false, canPublish: false, canEditQuote: false, canApproveMedia: false,
        canArchive: false, canViewAuditLogs: false } });

    res = await request('/api/auth/setup', { method: 'POST', body: {
      username: ' Admin ', displayName: '工作室管理员', password: 'Initial-Pass-2026' } });
    expect(res.status).toBe(201);
    expect(res.body.user).toMatchObject({ username: 'admin', displayName: '工作室管理员',
      role: 'admin', mustChangePassword: false });
    expect(res.body.user).not.toHaveProperty('passwordHash');
    expect(typeof res.body.csrfToken).toBe('string');
    expect(res.setCookie).toContain('selection_session=');
    expect(res.setCookie).toContain('HttpOnly');
    expect(res.setCookie).toContain('SameSite=Lax');
    expect(res.setCookie).toContain('Path=/');
    expect(res.setCookie).toContain('Max-Age=604800');
    expect(res.setCookie).not.toContain('Secure');
    expect(res.cookie).toBeTruthy();
    const adminCookie = res.cookie!;

    res = await request('/api/auth/setup', { method: 'POST', body: {
      username: 'second', displayName: '第二个管理员', password: 'Another-Pass-2026' } });
    expect(res.status).toBe(409);
    expect(res.body.message).toContain('已完成初始化');

    res = await request('/api/auth/me', { cookie: adminCookie });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ authRequired: true, initialized: true,
      user: { username: 'admin', displayName: '工作室管理员', role: 'admin', mustChangePassword: false } });
    expect(typeof res.body.csrfToken).toBe('string');
    expect(res.body.user).not.toHaveProperty('passwordHash');
    expect(res.text).not.toContain('scrypt$');

    res = await request('/api/auth/me');
    expect(res.body).toMatchObject({ authRequired: true, initialized: true, user: null });

    res = await request('/api/products');
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'unauthorized', message: '请先登录工作室账号' });

    res = await request('/api/health');
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);

    res = await request('/api/auth/login', { method: 'POST',
      body: { username: 'admin', password: 'Initial-Pass-2026' } });
    expect(res.status).toBe(200);
    expect(res.setCookie).toContain('HttpOnly');
    expect(res.body.user).toMatchObject({ username: 'admin', role: 'admin' });
    const loginCookie = res.cookie!;

    res = await request('/api/auth/logout', { method: 'POST', body: {}, cookie: loginCookie });
    expect(res.status).toBe(200);
    expect(res.setCookie).toContain('Max-Age=0');
    expect(res.setCookie).toContain('HttpOnly');

    res = await request('/api/products', { cookie: loginCookie });
    expect(res.status).toBe(401);
    res = await request('/api/products', { cookie: adminCookie });
    expect(res.status).toBe(200);
  } finally { await close(); }
}, 30000);

test('错误密码限流 429，改密后旧密码失效并轮换会话', async () => {
  const { request, close } = await start();
  try {
    const admin = await createAdmin(request, 'boss', 'Initial-Pass-2026');
    let res = await request('/api/users', { method: 'POST', cookie: admin, body: {
      username: 'op_rate', displayName: '限流测试员', password: 'Op-Pass-2026', role: 'operator' } });
    expect(res.status).toBe(201);

    for (let i = 0; i < 10; i++) {
      res = await request('/api/auth/login', { method: 'POST',
        body: { username: 'op_rate', password: 'Wrong-Pass-2026' } });
      expect(res.status).toBe(401);
      expect(res.body.message).toBe('用户名或密码不正确');
    }
    res = await request('/api/auth/login', { method: 'POST',
      body: { username: 'op_rate', password: 'Op-Pass-2026' } });
    expect(res.status).toBe(429);
    expect(res.body.message).toContain('登录失败次数过多');
    expect(res.body.message).toContain('15 分钟');

    res = await request('/api/auth/login', { method: 'POST',
      body: { username: 'boss', password: 'Initial-Pass-2026' } });
    expect(res.status).toBe(200);
    const oldCookie = res.cookie!;

    res = await request('/api/auth/password', { method: 'POST', cookie: oldCookie,
      body: { currentPassword: 'Wrong-Pass-2026', newPassword: 'New-Pass-2026' } });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('当前密码不正确');
    res = await request('/api/auth/password', { method: 'POST', cookie: oldCookie,
      body: { currentPassword: 'Initial-Pass-2026', newPassword: 'short' } });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('密码长度需为 8 到 128 位');

    res = await request('/api/auth/password', { method: 'POST', cookie: oldCookie,
      body: { currentPassword: 'Initial-Pass-2026', newPassword: 'New-Pass-2026' } });
    expect(res.status).toBe(200);
    expect(res.body.user.mustChangePassword).toBe(false);
    expect(res.setCookie).toContain('HttpOnly');
    const rotated = res.cookie!;
    expect(rotated).not.toBe(oldCookie);

    res = await request('/api/auth/me', { cookie: oldCookie });
    expect(res.status).toBe(200);
    expect(res.body.user).toBeNull();
    res = await request('/api/products', { cookie: rotated });
    expect(res.status).toBe(200);

    res = await request('/api/auth/login', { method: 'POST',
      body: { username: 'boss', password: 'Initial-Pass-2026' } });
    expect(res.status).toBe(401);
    res = await request('/api/auth/login', { method: 'POST',
      body: { username: 'boss', password: 'New-Pass-2026' } });
    expect(res.status).toBe(200);
  } finally { await close(); }
}, 30000);

test('管理员管理账号，操作员与只读账号的接口权限矩阵严格生效', async () => {
  const { store, request, close } = await start();
  try {
    const admin = await createAdmin(request);
    let res = await request('/api/users', { method: 'POST', cookie: admin, body: {
      username: 'op1', displayName: '运营一号', password: 'Op-Pass-2026', role: 'operator' } });
    expect(res.status).toBe(201);
    expect(res.body.user).toMatchObject({ username: 'op1', role: 'operator', enabled: true, mustChangePassword: false });
    expect(res.body.user).not.toHaveProperty('passwordHash');
    expect(res.text).not.toContain('scrypt$');
    const operatorId = res.body.user.id;

    res = await request('/api/users', { method: 'POST', cookie: admin, body: {
      username: 'view1', displayName: '只读一号', password: 'View-Pass-2026', role: 'viewer', mustChangePassword: true } });
    expect(res.status).toBe(201);
    expect(res.body.user).toMatchObject({ role: 'viewer', mustChangePassword: true });
    const viewerId = res.body.user.id;
    expect(operatorId).not.toBe(viewerId);

    res = await request('/api/users', { method: 'POST', cookie: admin, body: {
      username: 'op1', displayName: '重复', password: 'Op-Pass-2026', role: 'operator' } });
    expect(res.status).toBe(409);
    res = await request('/api/users', { method: 'POST', cookie: admin, body: {
      username: 'Bad Name', displayName: '坏名字', password: 'Op-Pass-2026', role: 'operator' } });
    expect(res.status).toBe(400);
    expect(res.body.message).toContain('用户名');
    res = await request('/api/users', { method: 'POST', cookie: admin, body: {
      username: 'shortpw', displayName: '短密码', password: '1234567', role: 'operator' } });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('密码长度需为 8 到 128 位');
    res = await request('/api/users', { method: 'POST', cookie: admin, body: {
      username: 'badrole', displayName: '坏角色', password: 'Good-Pass-2026', role: 'superuser' } });
    expect(res.status).toBe(400);

    res = await request('/api/users', { cookie: admin });
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(3);
    expect(res.text).not.toContain('passwordHash');
    expect(res.text).not.toContain('scrypt$');
    expect(res.body.items[0]).toHaveProperty('lastLoginAt');
    expect(res.body.items[0]).toHaveProperty('createdAt');

    res = await request('/api/auth/login', { method: 'POST',
      body: { username: 'op1', password: 'Op-Pass-2026' } });
    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ role: 'operator' });
    const operator = res.cookie!;

    const adminErrors: Array<[string, string, unknown, string]> = [
      ['/api/providers', 'GET', undefined, '仅管理员可配置服务与权限'],
      ['/api/providers/llm_primary', 'PUT', { model: 'x' }, '仅管理员可配置服务与权限'],
      ['/api/providers/llm_primary/test', 'POST', undefined, '仅管理员可配置服务与权限'],
      ['/api/users', 'GET', undefined, '仅管理员可操作此功能'],
      ['/api/users', 'POST', { username: 'opx', displayName: '新号', password: 'Op-Pass-2026', role: 'viewer' }, '仅管理员可操作此功能'],
      ['/api/users/' + viewerId, 'PATCH', { displayName: '改名' }, '仅管理员可操作此功能'],
      ['/api/fees', 'POST', { platform: 'tiktok_shop', siteCode: 'TH', ruleType: 'commission',
        listingTier: 'non_mall', effectiveFrom: '2026-01-01', rate: '0.12' }, '仅管理员可配置服务与权限'],
      ['/api/fees/1', 'PUT', { sourceNote: 'x' }, '仅管理员可配置服务与权限'],
      ['/api/fees/import', 'POST', { csv: 'platform,site_code\n' }, '仅管理员可配置服务与权限'],
      ['/api/budget/policy', 'PUT', { dailyLimitCny: 99 }, '仅管理员可配置服务与权限'],
    ];
    for (const [path, method, body, message] of adminErrors) {
      const denied = await request(path, { method, body, cookie: operator });
      expect(denied.status, method + ' ' + path).toBe(403);
      expect(denied.body).toEqual({ error: 'forbidden', message });
    }

    for (const path of ['/api/onboarding', '/api/fees', '/api/budget', '/api/pipeline/runs', '/api/products']) {
      const allowed = await request(path, { cookie: operator });
      expect(allowed.status, path).toBe(200);
    }
    res = await request('/api/onboarding', { cookie: operator });
    expect(res.body.steps.every((step: { targetRoute: string }) => step.targetRoute !== '#/providers')).toBe(true);
    expect(res.text).not.toContain('Initial-Pass-2026');
    expect(res.text).not.toContain('Op-Pass-2026');

    const fees = await request('/api/fees?platform=tiktok_shop&siteCode=VN', { cookie: admin });
    const shipping = fees.body.items.find((row: { ruleType: string }) => row.ruleType === 'shipping_rate_card');
    expect(shipping).toBeTruthy();
    res = await request('/api/fees/' + shipping.id, { method: 'PUT', cookie: admin,
      body: { currency: 'CNY', fixedAmount: '0', perKgCny: '16', listingTier: 'non_mall' } });
    expect(res.status).toBe(200);
    await store.pg.query(`INSERT INTO fx_rates(base_currency, quote_currency, rate, source, as_of)
      VALUES ('VND','CNY','0.0002800000','manual_unverified',current_date)
      ON CONFLICT (base_currency, quote_currency, as_of) DO UPDATE SET rate=excluded.rate, source=excluded.source`);

    const csv = ['source_product_id,title,price_vnd,units_sold,category_path,cover_url,brand,cargo_type',
      'AUTH-1,Áo thun nam,251968,5265,Thời trang,https://p16-oec-va.ibyteimg.com/a.jpeg,,general'].join('\r\n');
    res = await request('/api/products/import', { method: 'POST', cookie: operator, body: { csv } });
    expect(res.status).toBe(200);
    expect(res.body.imported).toBe(1);
    const productId = res.body.items[0].id;
    const quote = { detailUrl: 'https://detail.1688.com/offer/887102901234.html?spm=test',
      supplierName: '义乌佳禾日用品厂', title: 'Áo thun nam', spec: 'M', unitPriceCny: '28.50',
      domesticShippingCny: '3.00', declaredWeightKg: '0.35', lengthCm: '22', widthCm: '14', heightCm: '8', moq: 2 };
    res = await request('/api/products/' + productId + '/quotes', { method: 'POST', cookie: operator, body: quote });
    expect(res.status).toBe(201);
    res = await request('/api/products/' + productId + '/evaluate', { method: 'POST', cookie: operator, body: {} });
    expect(res.status).toBe(200);

    res = await request('/api/pipeline/runs', { method: 'POST', cookie: operator, body: { triggerMode: 'sandbox' } });
    expect(res.status).toBe(201);
    expect(res.body.run.status).toBe('completed');
    res = await request('/api/products?status=ready', { cookie: operator });
    expect(res.status).toBe(200);
    const ready = res.body.items[0];
    expect(ready).toBeTruthy();
    const readyPath = '/api/products/' + ready.id;
    res = await request(readyPath + '/review', { method: 'POST', cookie: operator,
      body: { action: 'approve', note: '运营审核', confirmFallbackImage: true } });
    expect(res.status).toBe(200);
    res = await request(readyPath + '/export', { method: 'POST', cookie: operator });
    expect(res.status).toBe(200);

    res = await request('/api/auth/login', { method: 'POST', body: { username: 'view1', password: 'View-Pass-2026' } });
    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ role: 'viewer', mustChangePassword: true });
    const viewer = res.cookie!;

    for (const path of ['/api/onboarding', '/api/fees', '/api/budget', '/api/pipeline/runs',
      '/api/products', '/api/products/' + ready.id]) {
      const allowed = await request(path, { cookie: viewer });
      expect(allowed.status, path).toBe(200);
    }
    const viewerWrites: Array<[string, string, unknown]> = [
      ['/api/pipeline/runs', 'POST', { triggerMode: 'sandbox' }],
      ['/api/products/import', 'POST', { csv }],
      ['/api/products/' + productId + '/quotes', 'POST', quote],
      ['/api/products/' + productId + '/evaluate', 'POST', {}],
      ['/api/products/' + ready.id + '/review', 'POST', { action: 'approve', confirmFallbackImage: true }],
      ['/api/products/' + ready.id + '/export', 'GET', undefined],
      ['/api/products/' + ready.id + '/export', 'POST', undefined],
    ];
    for (const [path, method, body] of viewerWrites) {
      const denied = await request(path, { method, body, cookie: viewer });
      expect(denied.status, method + ' ' + path).toBe(403);
      expect(denied.body).toEqual({ error: 'forbidden', message: '当前只读账号无权执行此操作' });
    }
    res = await request('/api/providers', { cookie: viewer });
    expect(res.status).toBe(403);
    expect(res.body.message).toBe('仅管理员可配置服务与权限');
    res = await request('/api/fees', { method: 'POST', cookie: viewer, body: {
      platform: 'tiktok_shop', siteCode: 'TH', ruleType: 'commission', listingTier: 'non_mall',
      effectiveFrom: '2026-01-01', rate: '0.12' } });
    expect(res.status).toBe(403);
    expect(res.body.message).toBe('仅管理员可配置服务与权限');
    res = await request('/api/users', { cookie: viewer });
    expect(res.status).toBe(403);
    expect(res.body.message).toBe('仅管理员可操作此功能');

    res = await request('/api/auth/password', { method: 'POST', cookie: viewer,
      body: { currentPassword: 'View-Pass-2026', newPassword: 'View-New-2026' } });
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'forbidden', message: '只读账号不允许自行修改密码，请联系管理员处理' });
    res = await request('/api/auth/login', { method: 'POST',
      body: { username: 'view1', password: 'View-Pass-2026' } });
    expect(res.status).toBe(200);
    res = await request('/api/auth/login', { method: 'POST',
      body: { username: 'view1', password: 'View-New-2026' } });
    expect(res.status).toBe(401);

    res = await request('/api/auth/password', { method: 'POST', cookie: operator,
      body: { currentPassword: 'Op-Pass-2026', newPassword: 'Op-New-Pass-2026' } });
    expect(res.status).toBe(200);
    res = await request('/api/auth/login', { method: 'POST',
      body: { username: 'op1', password: 'Op-New-Pass-2026' } });
    expect(res.status).toBe(200);
    res = await request('/api/auth/password', { method: 'POST', cookie: admin,
      body: { currentPassword: 'Boss-Pass-2026', newPassword: 'Boss-New-Pass-2026' } });
    expect(res.status).toBe(200);
    res = await request('/api/auth/login', { method: 'POST',
      body: { username: 'boss', password: 'Boss-New-Pass-2026' } });
    expect(res.status).toBe(200);
  } finally { await close(); }
}, 60000);

test('停用账号立即吊销会话，最后一个管理员不可停用或降级', async () => {
  const { request, close } = await start();
  try {
    const admin = await createAdmin(request);
    let res = await request('/api/users', { method: 'POST', cookie: admin, body: {
      username: 'op2', displayName: '运营二号', password: 'Op-Pass-2026', role: 'operator' } });
    expect(res.status).toBe(201);
    const operatorId = res.body.user.id;
    res = await request('/api/auth/login', { method: 'POST', body: { username: 'op2', password: 'Op-Pass-2026' } });
    expect(res.status).toBe(200);
    const operator = res.cookie!;
    res = await request('/api/products', { cookie: operator });
    expect(res.status).toBe(200);

    res = await request('/api/users/' + operatorId, { method: 'PATCH', cookie: admin, body: { enabled: false } });
    expect(res.status).toBe(200);
    expect(res.body.user.enabled).toBe(false);
    res = await request('/api/products', { cookie: operator });
    expect(res.status).toBe(401);
    res = await request('/api/auth/login', { method: 'POST', body: { username: 'op2', password: 'Op-Pass-2026' } });
    expect(res.status).toBe(403);
    expect(res.body.message).toBe('账号已被停用，请联系管理员');

    res = await request('/api/users/1', { method: 'PATCH', cookie: admin, body: { enabled: false } });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('至少需要保留一个启用中的管理员账号');
    res = await request('/api/users/1', { method: 'PATCH', cookie: admin, body: { role: 'operator' } });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('至少需要保留一个启用中的管理员账号');

    res = await request('/api/users/' + operatorId, { method: 'PATCH', cookie: admin, body: { enabled: true } });
    expect(res.status).toBe(200);
    res = await request('/api/users/' + operatorId, { method: 'PATCH', cookie: admin, body: { displayName: '运营二号改' } });
    expect(res.status).toBe(200);
    expect(res.body.user.displayName).toBe('运营二号改');
    res = await request('/api/auth/login', { method: 'POST', body: { username: 'op2', password: 'Op-Pass-2026' } });
    expect(res.status).toBe(200);
    const operator2 = res.cookie!;
    res = await request('/api/users/' + operatorId, { method: 'PATCH', cookie: admin, body: { password: 'Reset-Pass-2026' } });
    expect(res.status).toBe(200);
    res = await request('/api/products', { cookie: operator2 });
    expect(res.status).toBe(401);
    res = await request('/api/auth/login', { method: 'POST', body: { username: 'op2', password: 'Op-Pass-2026' } });
    expect(res.status).toBe(401);
    res = await request('/api/auth/login', { method: 'POST', body: { username: 'op2', password: 'Reset-Pass-2026' } });
    expect(res.status).toBe(200);
    const operator3 = res.cookie!;
    res = await request('/api/users/' + operatorId, { method: 'PATCH', cookie: admin, body: { role: 'viewer' } });
    expect(res.status).toBe(200);
    expect(res.body.user.role).toBe('viewer');
    res = await request('/api/products', { cookie: operator3 });
    expect(res.status).toBe(401);
    res = await request('/api/auth/login', { method: 'POST', body: { username: 'op2', password: 'Reset-Pass-2026' } });
    expect(res.status).toBe(200);
    const viewerCookie = res.cookie!;
    res = await request('/api/pipeline/runs', { method: 'POST', cookie: viewerCookie, body: { triggerMode: 'sandbox' } });
    expect(res.status).toBe(403);
    expect(res.body.message).toBe('当前只读账号无权执行此操作');
  } finally { await close(); }
}, 30000);

test('服务商地址无效返回 400 中文提示，认证激活规则与初始管理员引导幂等', async () => {
  const { request, close } = await start();
  try {
    const admin = await createAdmin(request);
    let res = await request('/api/providers/llm_primary', { method: 'PUT', cookie: admin,
      body: { baseUrl: 'http://example.com' } });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'invalid_url',
      message: '服务商地址必须使用可解析的公网 HTTPS 域名和 443 端口' });
    res = await request('/api/providers/llm_primary', { method: 'PUT', cookie: admin,
      body: { baseUrl: 'https://127.0.0.1' } });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_url');
    expect(res.body.message).toBe('服务商地址必须使用可解析的公网 HTTPS 域名和 443 端口');
  } finally { await close(); }

  const store = await openDatabase('memory://', createVault());
  const server = createSelectionServer({ store, authRequired: true });
  const port = await listenLoopback(server.server);
  const base = 'http://127.0.0.1:' + port + '/api';
  try {
    let res = await fetch(base + '/auth/me');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ authRequired: true, initialized: false, user: null, csrfToken: null,
      capabilities: { canManageProviders: false, canManageUsers: false, canOverrideCrossShop: false,
        canExport: false, canPublish: false, canEditQuote: false, canApproveMedia: false,
        canArchive: false, canViewAuditLogs: false } });
    res = await fetch(base + '/products');
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'unauthorized', message: '请先登录工作室账号' });
  } finally { await server.close(); }

  const envStore = await openDatabase('memory://', createVault());
  const previous = process.env.AUTH_REQUIRED;
  process.env.AUTH_REQUIRED = 'true';
  try {
    const api = createApi(envStore);
    const envPort = await listenLoopback(api.server);
    const res = await fetch('http://127.0.0.1:' + envPort + '/api/products');
    expect(res.status).toBe(401);
    await api.close();
  } finally {
    if (previous === undefined) delete process.env.AUTH_REQUIRED;
    else process.env.AUTH_REQUIRED = previous;
  }

  const bootStore = await openDatabase('memory://', createVault());
  const prevPassword = process.env.ADMIN_PASSWORD;
  const prevUsername = process.env.ADMIN_USERNAME;
  try {
    process.env.ADMIN_PASSWORD = 'Boot-Pass-2026';
    process.env.ADMIN_USERNAME = 'rootadmin';
    const first = await bootstrapAdminFromEnv(bootStore);
    expect(first).toMatchObject({ username: 'rootadmin', role: 'admin', enabled: true });
    expect(first).not.toHaveProperty('passwordHash');
    expect(await bootstrapAdminFromEnv(bootStore)).toBeNull();
  } finally {
    if (prevPassword === undefined) delete process.env.ADMIN_PASSWORD;
    else process.env.ADMIN_PASSWORD = prevPassword;
    if (prevUsername === undefined) delete process.env.ADMIN_USERNAME;
    else process.env.ADMIN_USERNAME = prevUsername;
    await bootStore.close();
  }
}, 60000);

test('CSRF 令牌随会话签发，缺失或错误令牌拒绝写请求，登录与初始化豁免', async () => {
  const { request, close } = await start();
  try {
    const admin = await createAdmin(request);
    const me = await request('/api/auth/me', { cookie: admin });
    expect(typeof me.body.csrfToken).toBe('string');
    let res = await request('/api/products/archive-batch', {
      method: 'POST', cookie: admin, csrf: null, body: { filter: 'rejected' },
    });
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'csrf_invalid', message: '安全校验未通过，请刷新页面后重试' });
    res = await request('/api/products/archive-batch', {
      method: 'POST', cookie: admin, csrf: '0'.repeat(64), body: { filter: 'rejected' },
    });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('csrf_invalid');
    res = await request('/api/products/archive-batch', {
      method: 'POST', cookie: admin, csrf: me.body.csrfToken, body: { filter: 'rejected' },
    });
    expect(res.status).toBe(200);
    res = await request('/api/auth/logout', { method: 'POST', cookie: admin, csrf: null, body: {} });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('csrf_invalid');
  } finally { await close(); }
}, 30000);

test('TRUST_PROXY=false 时伪造 X-Forwarded-For 无法绕过登录限流', async () => {
  const previous = process.env.TRUST_PROXY;
  process.env.TRUST_PROXY = 'false';
  const { request, close } = await start();
  try {
    const admin = await createAdmin(request);
    let res = await request('/api/users', { method: 'POST', cookie: admin, body: {
      username: 'spoof_ip', displayName: '伪造来源测试', password: 'Spoof-Pass-2026', role: 'operator' } });
    expect(res.status).toBe(201);
    for (let i = 0; i < 10; i++) {
      res = await request('/api/auth/login', { method: 'POST',
        body: { username: 'spoof_ip', password: 'Wrong-Pass-2026' },
        headers: { 'X-Forwarded-For': '203.0.113.' + (i + 1) } });
      expect(res.status).toBe(401);
    }
    res = await request('/api/auth/login', { method: 'POST',
      body: { username: 'spoof_ip', password: 'Spoof-Pass-2026' },
      headers: { 'X-Forwarded-For': '203.0.113.200' } });
    expect(res.status).toBe(429);
    expect(res.body.message).toContain('登录失败次数过多');
  } finally {
    await close();
    if (previous === undefined) delete process.env.TRUST_PROXY;
    else process.env.TRUST_PROXY = previous;
  }
}, 30000);

test('非回环或生产环境缺省/关闭 AUTH_REQUIRED 时拒绝启动，回环显式关闭仍可用', async () => {
  const prevAuth = process.env.AUTH_REQUIRED;
  const prevHost = process.env.HOST;
  const prevNode = process.env.NODE_ENV;
  try {
    expect(masterKeyWarning(true)).toBeNull();
    expect(masterKeyWarning(false)).toBe('未配置 APP_MASTER_KEY，凭证加密与写入已禁用');
    process.env.HOST = '0.0.0.0';
    process.env.AUTH_REQUIRED = 'false';
    const store = await openDatabase('memory://', createVault());
    expect(() => createApi(store)).toThrow(/AUTH_REQUIRED/);
    await store.close();
    process.env.AUTH_REQUIRED = 'true';
    const storeOk = await openDatabase('memory://', createVault());
    const api = createApi(storeOk);
    await api.close();
    process.env.AUTH_REQUIRED = 'false';
    process.env.HOST = '127.0.0.1';
    process.env.NODE_ENV = 'production';
    const storeProd = await openDatabase('memory://', createVault());
    expect(() => createApi(storeProd)).toThrow(/AUTH_REQUIRED/);
    await storeProd.close();
    process.env.NODE_ENV = prevNode ?? 'test';
    const storeLocal = await openDatabase('memory://', createVault());
    const server = createSelectionServer({ store: storeLocal, authRequired: false });
    expect(server.server).toBeTruthy();
    await server.close();
  } finally {
    if (prevAuth === undefined) delete process.env.AUTH_REQUIRED; else process.env.AUTH_REQUIRED = prevAuth;
    if (prevHost === undefined) delete process.env.HOST; else process.env.HOST = prevHost;
    if (prevNode === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prevNode;
  }
}, 30000);
