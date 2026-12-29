import { createHash } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { createApi } from '../apps/api/src/index.js';
import { listenLoopback } from './support/listen.js';
import {
  buildScheduleJobSpec, buildSelectionJobOptions, createSelectionQueueRuntime, createWorker,
} from '../apps/worker/src/index.js';
import { recordExportReceipt, getSchedule, nextCronRun, openDatabase, saveSchedule, validateCronExpression } from '../packages/db/src/index.js';

interface CallOptions { method?: string; body?: unknown; cookie?: string }

async function start() {
  const store = await openDatabase('memory://');
  const api = createApi(store);
  const port = await listenLoopback(api.server);
  const base = 'http://127.0.0.1:' + port;
  const csrfTokens = new Map<string, string>();
  async function request(path: string, opts: CallOptions = {}) {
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
    const cookie = setCookie ? setCookie.split(';')[0] : undefined;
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

async function createAdmin(request: (path: string, opts?: CallOptions) => Promise<any>, username = 'boss', password = 'Boss-Pass-2026') {
  const res = await request('/api/auth/setup', { method: 'POST', body: { username, displayName: '工作室管理员', password } });
  expect(res.status).toBe(201);
  if (!res.cookie) throw new Error('missing admin cookie');
  return res.cookie as string;
}

async function createUserAndLogin(
  request: (path: string, opts?: CallOptions) => Promise<any>,
  adminCookie: string, username: string, role: 'operator' | 'viewer',
) {
  const password = role === 'operator' ? 'Op-Pass-2026' : 'View-Pass-2026';
  const created = await request('/api/users', {
    method: 'POST', cookie: adminCookie,
    body: { username, displayName: username, password, role },
  });
  expect(created.status).toBe(201);
  const login = await request('/api/auth/login', { method: 'POST', body: { username, password } });
  expect(login.status).toBe(200);
  if (!login.cookie) throw new Error('missing login cookie');
  return login.cookie as string;
}

test('日期和星期的全范围步长不覆盖另一字段的限制', () => {
  const from = new Date('2026-12-28T01:00:00Z');
  expect(nextCronRun('0 8 */1 * 1', from)).toEqual(nextCronRun('0 8 * * 1', from));
  expect(nextCronRun('0 8 1 * */1', from)).toEqual(nextCronRun('0 8 1 * *', from));
});

test('5 段 cron 严格校验并在 Asia/Shanghai 计算下一次执行时间', () => {
  expect(validateCronExpression(' 0 8 * * * ')).toBe('0 8 * * *');
  expect(validateCronExpression('*/15 9-18 * * 1-5')).toBe('*/15 9-18 * * 1-5');
  const bad: Array<[unknown, RegExp]> = [
    ['', /不能为空/],
    ['0 8 * *', /5 段/],
    ['60 8 * * *', /分钟.*0-59/],
    ['0 24 * * *', /小时.*0-23/],
    ['0 8 32 * *', /日期.*1-31/],
    ['0 8 * 13 *', /月份.*1-12/],
    ['0 8 * * 8', /星期.*0-7/],
    ['0 8 * * MON', /非法字符/],
    ['*/0 * * * *', /步长/],
    ['10-5 * * * *', /起始值不能大于结束值/],
  ];
  for (const [expr, pattern] of bad) {
    expect(() => validateCronExpression(expr), String(expr)).toThrow(pattern);
  }
  expect(nextCronRun('0 8 * * *', new Date('2025-12-31T23:59:00Z')).toISOString())
    .toBe('2026-01-01T00:00:00.000Z');
  expect(nextCronRun('0 8 * * *', new Date('2026-01-01T00:00:00Z')).toISOString())
    .toBe('2026-01-02T00:00:00.000Z');
  expect(nextCronRun('30 9 * * 1', new Date('2026-01-01T02:00:00Z')).toISOString())
    .toBe('2026-01-05T01:30:00.000Z');
  expect(nextCronRun('*/15 * * * *', new Date('2026-01-01T02:07:30Z')).toISOString())
    .toBe('2026-01-01T02:15:00.000Z');
  expect(nextCronRun('0 0 29 2 *', new Date('2026-03-01T00:00:00Z')).toISOString())
    .toBe('2028-02-28T16:00:00.000Z');
  expect(() => nextCronRun('0 8 * * *', new Date(), 'UTC')).toThrow(/Asia\/Shanghai/);
});

test('定时选品配置接口校验与 RBAC，无 Redis 时为 in_process 模式', async () => {
  const previous = process.env.DISABLE_BULLMQ;
  process.env.DISABLE_BULLMQ = 'true';
  const { request, close } = await start();
  try {
    const admin = await createAdmin(request);
    let res = await request('/api/schedule');
    expect(res.status).toBe(401);
    res = await request('/api/schedule', { cookie: admin });
    expect(res.status).toBe(200);
    expect(res.body.schedule).toMatchObject({
      siteCode: 'VN', enabled: false, cronExpr: '0 8 * * *', timezone: 'Asia/Shanghai',
      maxProducts: 10, dailyBudgetCny: 10, triggerMode: 'auto', queueMode: 'in_process',
      lastRunAt: null, nextRunAt: null, lastRunId: null, updatedBy: null,
    });

    res = await request('/api/schedule', {
      method: 'PUT', cookie: admin,
      body: { enabled: true, cronExpr: '30 9 * * 1-5', maxProducts: 25, dailyBudgetCny: 88.5, triggerMode: 'sandbox' },
    });
    expect(res.status).toBe(200);
    expect(res.body.schedule).toMatchObject({
      siteCode: 'VN', enabled: true, cronExpr: '30 9 * * 1-5', timezone: 'Asia/Shanghai',
      maxProducts: 25, dailyBudgetCny: 88.5, triggerMode: 'sandbox', queueMode: 'in_process', updatedBy: 'boss',
    });
    expect(typeof res.body.schedule.nextRunAt).toBe('string');
    const next = new Date(res.body.schedule.nextRunAt);
    const shanghai = new Date(next.getTime() + 8 * 3600 * 1000);
    expect(shanghai.getUTCHours()).toBe(9);
    expect(shanghai.getUTCMinutes()).toBe(30);
    expect([1, 2, 3, 4, 5]).toContain(shanghai.getUTCDay());

    const invalid: Array<[Record<string, unknown>, RegExp]> = [
      [{ maxProducts: 101 }, /1 到 100/],
      [{ maxProducts: 0 }, /1 到 100/],
      [{ maxProducts: 1.5 }, /1 到 100/],
      [{ dailyBudgetCny: 0.4 }, /0\.5 到 500/],
      [{ dailyBudgetCny: 501 }, /0\.5 到 500/],
      [{ dailyBudgetCny: '10' }, /0\.5 到 500/],
      [{ cronExpr: '61 8 * * *' }, /分钟/],
      [{ cronExpr: 'bad' }, /5 段/],
      [{ triggerMode: 'manual' }, /触发模式/],
      [{ enabled: 'yes' }, /布尔/],
    ];
    for (const [body, pattern] of invalid) {
      res = await request('/api/schedule', { method: 'PUT', cookie: admin, body });
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.message).toMatch(pattern);
    }

    const operator = await createUserAndLogin(request, admin, 'op_schedule', 'operator');
    const viewer = await createUserAndLogin(request, admin, 'viewer_schedule', 'viewer');
    for (const cookie of [operator, viewer]) {
      res = await request('/api/schedule', { cookie });
      expect(res.status).toBe(200);
      res = await request('/api/schedule', { method: 'PUT', cookie, body: { enabled: false } });
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ error: 'forbidden', message: '仅管理员可修改定时选品配置' });
    }
    res = await request('/api/schedule', { method: 'PUT', body: { enabled: false } });
    expect(res.status).toBe(401);
  } finally {
    await close();
    if (previous === undefined) delete process.env.DISABLE_BULLMQ;
    else process.env.DISABLE_BULLMQ = previous;
  }
}, 30000);

test('并发保存配置保留两次修改，跨实例防重，失败任务交给队列记录', async () => {
  const store = await openDatabase('memory://');
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let started!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  const deps = { store, redisUrl: null, logger: () => {} };
  const one = createSelectionQueueRuntime({ ...deps, runner: { async run() {
    started(); await gate; return { id: 'one' };
  } } });
  const two = createSelectionQueueRuntime({ ...deps, runner: { async run() { throw new Error('runner failed'); } } });
  try {
    await saveSchedule(store, { enabled: true });
    await Promise.all([saveSchedule(store, { maxProducts: 7 }), saveSchedule(store, { dailyBudgetCny: 13 })]);
    expect(await getSchedule(store)).toMatchObject({ maxProducts: 7, dailyBudgetCny: 13 });
    const first = one.runScheduled('queue');
    await entered;
    expect(await two.runScheduled('queue')).toEqual({ skipped: true });
    release();
    await first;
    await expect(two.runScheduled('queue')).rejects.toThrow('runner failed');
  } finally { release(); await one.close(); await two.close(); await store.close(); }
}, 30000);

test('初始化失败允许重试，定时器重排失败后恢复，关闭不会无限等待初始化', async () => {
  const store = await openDatabase('memory://');
  const deps = { store, redisUrl: null, logger: () => {}, runner: { async run() { return { id: 'ok' }; } } };
  const runtime = createSelectionQueueRuntime(deps);
  const stuck = createSelectionQueueRuntime(deps);
  try {
    await saveSchedule(store, { enabled: true });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const sync = vi.spyOn(runtime, 'syncSchedule').mockRejectedValueOnce(new Error('temporary'));
    await runtime.initialize();
    await runtime.initialize();
    expect(sync).toHaveBeenCalledTimes(2);
    vi.spyOn(store.pg, 'query').mockRejectedValueOnce(new Error('temporary'));
    await runtime['tickInProcess']();
    await vi.advanceTimersByTimeAsync(5000);
    expect(sync.mock.calls.length).toBeGreaterThan(2);
    vi.spyOn(stuck, 'syncSchedule').mockImplementation(() => new Promise(() => {}));
    void stuck.initialize();
    await vi.waitFor(() => expect(stuck.syncSchedule).toHaveBeenCalled());
    const closed = stuck.close();
    await vi.advanceTimersByTimeAsync(5000);
    await closed;
  } finally {
    vi.restoreAllMocks(); vi.useRealTimers(); await runtime.close(); await store.close();
  }
}, 30000);

test('BullMQ 选项遵循 attempts: 1，Redis 缺失时回落进程内执行且可干净关闭', async () => {
  const opts = buildSelectionJobOptions();
  expect(opts).toEqual({
    attempts: 1,
    removeOnComplete: { count: 200, age: 86400 },
    removeOnFail: { count: 200, age: 604800 },
  });
  const spec = buildScheduleJobSpec({
    siteCode: 'VN', cronExpr: '0 8 * * *', timezone: 'Asia/Shanghai',
    maxProducts: 5, dailyBudgetCny: 20, triggerMode: 'auto',
  });
  expect(spec.schedulerId).toBeTruthy();
  expect(spec.repeat).toEqual({ pattern: '0 8 * * *', tz: 'Asia/Shanghai' });
  expect(spec.job.opts.attempts).toBe(1);
  expect(spec.job.opts.removeOnComplete).toEqual({ count: 200, age: 86400 });
  expect(spec.job.opts.removeOnFail).toEqual({ count: 200, age: 604800 });
  expect(spec.job.data).toMatchObject({ siteCode: 'VN', maxProducts: 5, dailyBudgetCny: 20, triggerMode: 'auto' });

  const store = await openDatabase('memory://');
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  const runtime = createSelectionQueueRuntime({
    store, redisUrl: null,
    runner: {
      async run(job) {
        calls++;
        expect(job).toMatchObject({ siteCode: 'VN', maxProducts: 3, dailyBudgetCny: 12.5, triggerMode: 'sandbox' });
        await gate;
        return { id: 'run-queue-1' };
      },
    },
    logger: () => undefined,
  });
  try {
    expect(runtime.queueMode).toBe('in_process');
    await runtime.initialize();
    const saved = await saveSchedule(store, {
      enabled: true, cronExpr: '0 8 * * *', maxProducts: 3, dailyBudgetCny: 12.5, triggerMode: 'sandbox',
    }, 'tester');
    await runtime.syncSchedule(saved);
    const first = runtime.runScheduled('manual');
    const skipped = await runtime.runScheduled('manual');
    expect(skipped).toEqual({ skipped: true });
    release();
    expect(await first).toEqual({ skipped: false, runId: 'run-queue-1' });
    expect(calls).toBe(1);
    const after = await getSchedule(store);
    expect(after.lastRunId).toBe('run-queue-1');
    expect(after.lastRunAt).toBeTruthy();
    expect(after.nextRunAt).toBeTruthy();
    await runtime.close();
    await runtime.close();
  } finally {
    await runtime.close();
    await store.close();
  }
}, 30000);

test('ZIP 导出自动记录回执，支持历史筛选与人工刊登回执更新', async () => {
  const previous = process.env.DISABLE_BULLMQ;
  process.env.DISABLE_BULLMQ = 'true';
  const { store, base, request, csrfFor, close } = await start();
  try {
    const admin = await createAdmin(request);
    const operator = await createUserAndLogin(request, admin, 'op_export', 'operator');
    const viewer = await createUserAndLogin(request, admin, 'viewer_export', 'viewer');

    const worker = createWorker(store);
    const run = await worker.run({ triggerMode: 'sandbox', maxProducts: 1 });
    expect(run.status).toBe('completed');
    let res = await request('/api/products/1/review', {
      method: 'POST', cookie: operator, body: { action: 'approve', confirmFallbackImage: true },
    });
    expect(res.status).toBe(200);

    const zipRes = await fetch(base + '/api/products/1/export?format=zip', { method: 'POST', headers: csrfFor(operator) });
    expect(zipRes.status).toBe(200);
    const bytes = Buffer.from(await zipRes.arrayBuffer());
    const hash = createHash('sha256').update(bytes).digest('hex');
    const end = bytes.length - 22;
    const directory = bytes.readUInt32LE(end + 16);
    for (const offset of [end, end + 10, end + 12, end + 16, directory, directory + 24, 0, 18, 22, 30]) {
      const broken = Buffer.from(bytes);
      broken[offset] = broken[offset]! ^ 1;
      await expect(recordExportReceipt(store, { productId: 1, archive: broken })).rejects.toThrow(/上架包/);
    }

    res = await request('/api/exports');
    expect(res.status).toBe(401);
    res = await request('/api/exports', { cookie: viewer });
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(1);
    const item = res.body.items[0];
    expect(item).toMatchObject({
      id: expect.any(Number), productId: 1, productTitle: expect.any(String), siteCode: 'VN',
      evaluationVersion: 1, exportHash: hash, zipSizeBytes: bytes.length,
      exportedBy: 'op_export', listingStatus: 'exported', platformListingUrl: null,
      platformItemId: null, receiptNote: null, updatedBy: null,
    });
    expect(item.productTitleZh).toBeTruthy();
    expect(item.netProfitCny).not.toBeNull();
    expect(item.netMarginRate).not.toBeNull();
    expect(typeof item.exportedAt).toBe('string');
    expect(Array.isArray(item.fileManifest)).toBe(true);
    const paths = item.fileManifest.map((entry: { path: string }) => entry.path);
    expect(paths).toEqual(expect.arrayContaining(['manifest.json', 'listing.csv', 'profit-sheet.csv', 'profit-sheet.json']));
    expect(item.fileManifest.find((entry: { path: string }) => entry.path === 'images/01.png'))
      .toMatchObject({ bytes: expect.any(Number), sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });

    res = await request('/api/exports?status=exported', { cookie: viewer });
    expect(res.body.total).toBe(1);
    res = await request('/api/exports?status=listed', { cookie: viewer });
    expect(res.body.total).toBe(0);
    res = await request('/api/exports?productId=1', { cookie: viewer });
    expect(res.body.total).toBe(1);
    res = await request('/api/exports?productId=999', { cookie: viewer });
    expect(res.body.total).toBe(0);
    res = await request('/api/exports?status=sold', { cookie: viewer });
    expect(res.status).toBe(400);
    res = await request('/api/exports?productId=abc', { cookie: viewer });
    expect(res.status).toBe(400);

    const receiptId = item.id;
    res = await request('/api/exports/' + receiptId + '/receipt', { method: 'PATCH', body: { listingStatus: 'listed' } });
    expect(res.status).toBe(401);
    res = await request('/api/exports/' + receiptId + '/receipt', {
      method: 'PATCH', cookie: viewer, body: { listingStatus: 'listed' },
    });
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'forbidden', message: '当前只读账号无权执行此操作' });

    const invalidPatches: Array<[Record<string, unknown>, RegExp]> = [
      [{ listingStatus: 'sold' }, /待上架、已上架、上架失败或已放弃/],
      [{ platformListingUrl: 'javascript:alert(1)' }, /https/],
      [{ platformListingUrl: 'http://example.com/item' }, /https/],
      [{ platformListingUrl: 'data:text/html,hi' }, /https/],
      [{ platformListingUrl: 'not a url' }, /格式无效/],
      [{ platformListingUrl: 'https://example.com/' + 'a'.repeat(500) }, /500/],
      [{ platformItemId: 'x'.repeat(129) }, /128/],
      [{ receiptNote: 'x'.repeat(301) }, /300/],
    ];
    for (const [body, pattern] of invalidPatches) {
      res = await request('/api/exports/' + receiptId + '/receipt', { method: 'PATCH', cookie: operator, body });
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.message).toMatch(pattern);
    }

    const validPatch = {
      listingStatus: 'listed',
      platformListingUrl: 'https://shop.tiktok.com/view/product/123',
      platformItemId: 'TT-123',
      receiptNote: '已手工上架越南站',
    };
    res = await request('/api/exports/' + receiptId + '/receipt', { method: 'PATCH', cookie: operator, body: validPatch });
    expect(res.status).toBe(200);
    expect(res.body.receipt).toMatchObject({ id: receiptId, ...validPatch, updatedBy: 'op_export' });
    res = await request('/api/exports?status=listed', { cookie: viewer });
    expect(res.body.total).toBe(1);
    expect(res.body.items[0]).toMatchObject(validPatch);

    res = await request('/api/exports/' + receiptId + '/receipt', {
      method: 'PATCH', cookie: admin,
      body: { listingStatus: 'abandoned', platformListingUrl: '', platformItemId: '', receiptNote: '' },
    });
    expect(res.status).toBe(200);
    expect(res.body.receipt).toMatchObject({
      listingStatus: 'abandoned', platformListingUrl: null, platformItemId: null, receiptNote: null, updatedBy: 'boss',
    });
    res = await request('/api/exports/9999/receipt', {
      method: 'PATCH', cookie: admin, body: { listingStatus: 'failed' },
    });
    expect(res.status).toBe(404);

    const again = await fetch(base + '/api/products/1/export?format=zip', { method: 'POST', headers: csrfFor(operator) });
    expect(again.status).toBe(200);
    expect(Buffer.from(await again.arrayBuffer()).length).toBe(bytes.length);
    res = await request('/api/exports?productId=1', { cookie: admin });
    expect(res.body.total).toBe(2);
    const jobs = await store.pg.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM publish_jobs WHERE status='succeeded'",
    );
    expect(jobs.rows).toEqual([{ n: 1 }]);
  } finally {
    await close();
    if (previous === undefined) delete process.env.DISABLE_BULLMQ;
    else process.env.DISABLE_BULLMQ = previous;
  }
}, 60000);
