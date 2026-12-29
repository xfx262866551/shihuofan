import { randomBytes } from 'node:crypto';
import { expect, test } from 'vitest';
import { createApi } from '../apps/api/src/index.js';
import { listenLoopback } from './support/listen.js';
import type { onboarding } from '../apps/api/src/onboarding.js';
import { createVault } from '../packages/core/src/index.js';
import { openDatabase } from '../packages/db/src/index.js';

type Guide = Awaited<ReturnType<typeof onboarding>>;
const keys = ['security', 'accounts', 'fees', 'first_run', 'review_export', 'shop_auth'];
const routes = ['#/providers', '#/providers', '#/fees', '#/monitor', '#/products', '#/providers'];

async function setup(master = '') {
  const store = await openDatabase('memory://', createVault(master));
  const api = createApi(store);
  const port = await listenLoopback(api.server);
  const base = 'http://127.0.0.1:' + port + '/api';
  async function request(path: string, method = 'GET', body?: unknown, status = 200) {
    const res = await fetch(base + path, { method, body: JSON.stringify(body) });
    expect(res.status).toBe(status);
    return res.json();
  }
  async function guide(completedCount: number, recommendedStepKey: string | null, mode: Guide['mode']) {
    const data: Guide = await request('/onboarding');
    expect(data).toEqual({
      completedCount, totalCount: 5, percent: completedCount * 20, recommendedStepKey, mode,
      steps: keys.map((key, i) => ({
        key, order: i + 1, requiredNow: i < 5, targetRoute: routes[i],
        status: expect.stringMatching(i < 5 ? /^(pending|done)$/ : /^(optional|done)$/),
        title: expect.stringMatching(/\S/), description: expect.stringMatching(/\S/),
        actionLabel: expect.stringMatching(/\S/), progressText: expect.stringMatching(/\S/),
      })),
      glossary: data.glossary.map(() => ({ term: expect.stringMatching(/\S/), plain: expect.stringMatching(/\S/) })),
    });
    expect(data.glossary.length).toBeGreaterThanOrEqual(6);
    expect(data.glossary.length).toBeLessThanOrEqual(8);
    const text = JSON.stringify(data);
    expect(text).not.toMatch(/api[_-]?key|master[_-]?key|secret|credential|token|password|cipher|\.env|\.tmp|[a-z]:[\\/]|https?:|••••|private-marker/i);
    if (master) expect(text).not.toContain(master);
    return data.steps;
  }
  return { store, guide, request, close: api.close };
}

test('无加密、全演示时从零开始，失败轮次和空费率表不能算完成', async () => {
  const { store, guide, close } = await setup();
  try {
    const steps = await guide(0, 'security', 'demo');
    expect(steps.map(s => s.status)).toEqual(['pending','pending','pending','pending','pending','optional']);
    expect(steps[2]!.progressText).toBe('0 / 3 条已核实，还缺跨境运费表（须为 CNY 且填写固定运费或每公斤单价）');
    expect(steps[4]!.progressText).toContain('已有 0 个商品');
    await store.pg.exec(`
      DELETE FROM fee_rules;
      INSERT INTO outbox_events (aggregate_type, aggregate_id, event_type, payload)
      VALUES ('pipeline', 0, 'pipeline.finished', '{"siteCode":"VN","status":"failed"}');
    `);
    const empty = await guide(0, 'security', 'demo');
    expect(empty[2]!.progressText).toContain('0 / 0');
    expect(empty[3]!.progressText).toContain('0 轮');
  } finally { await close(); }
}, 30000);

test('接入部分正式账号，演示选品，逐条核实费率并审核商品后实时更新下一步', async () => {
  const { store, guide, request, close } = await setup(randomBytes(32).toString('hex'));
  try {
    await guide(1, 'accounts', 'demo');
    const apiKey = randomBytes(24).toString('hex');
    await store.configure('selection_fastmoss', { mode: 'live', apiKey, model: 'private-marker' });
    await store.configure('sourcing_tmapi', { mode: 'live', apiKey });
    const accounts = await guide(2, 'fees', 'partial_live');
    expect(accounts[1]!.progressText).toContain('2 个正式账号');
    expect(JSON.stringify(accounts)).not.toContain(apiKey);
    const { run } = await request('/pipeline/runs', 'POST', { triggerMode: 'sandbox' }, 201);
    expect(run.status).toBe('completed');
    const selected = await guide(3, 'fees', 'partial_live');
    expect(selected[3]).toMatchObject({ status: 'done', progressText: '已完成 1 轮选品' });
    expect(selected[4]).toMatchObject({ status: 'pending', title: '确认首个可导出商品',
      progressText: '已有 7 个商品，0 个已审批通过（可导出）' });

    const { items } = await request('/fees?platform=tiktok_shop&siteCode=VN');
    expect(items).toHaveLength(3);
    for (const [i, fee] of items.entries()) {
      await request('/fees/' + fee.id, 'PUT', {
        verifiedStatus: 'verified', sourceNote: 'private-marker',
        ...(fee.ruleType === 'shipping_rate_card' ? { fixedAmount: 5 } : {}),
      });
      if (i < 2) {
        const steps = await guide(3, 'fees', 'partial_live');
        expect(steps[2]!.progressText).toBe(`${i + 1} / 3 条已核实，还缺跨境运费表（须为 CNY 且填写固定运费或每公斤单价）`);
      } else {
        const steps = await guide(4, 'review_export', 'partial_live');
        expect(steps[2]!.progressText).toBe('3 / 3 条已核实');
      }
    }
    const ready = (await request('/products?status=ready')).items[0];
    const path = '/products/' + ready.id;
    const denied = await request(path + '/review', 'POST', { action: 'approve', note: 'private-marker' }, 409);
    expect(denied.error).toContain('占位图');
    const approved = await request(path + '/review', 'POST', { action: 'approve', note: 'private-marker', confirmFallbackImage: true });
    expect(approved.item.review).toMatchObject({ action: 'approve', confirmFallbackImage: true });
    const done = await guide(5, null, 'partial_live');
    expect(done.map(s => s.status)).toEqual(['done','done','done','done','done','optional']);
    expect(done[4]!.progressText).toContain('1 个已审批通过（可导出）');
    expect(done[4]!.description).toContain('审批通过不等于已经导出');
    await request(path + '/export', 'POST');
    await request(path + '/review', 'POST', { action: 'reject' });
    await guide(4, 'review_export', 'partial_live');
  } finally { await close(); }
}, 30000);

test('运费表仅有 VND 或空金额时引导判定未配齐并给出清晰提示', async () => {
  const { store, guide, request, close } = await setup();
  try {
    const seeded = await guide(0, 'security', 'demo');
    expect(seeded[2]!.status).toBe('pending');
    expect(seeded[2]!.progressText).toContain('跨境运费表（须为 CNY 且填写固定运费或每公斤单价）');
    const { items } = await request('/fees?platform=tiktok_shop&siteCode=VN');
    const shipping = items.find((i: { ruleType: string }) => i.ruleType === 'shipping_rate_card');
    await store.pg.exec(`UPDATE fee_rules SET currency='VND', fixed_amount=30000, verified_status='verified' WHERE id=${shipping.id}`);
    const vnd = await guide(0, 'security', 'demo');
    expect(vnd[2]!.status).toBe('pending');
    expect(vnd[2]!.progressText).toContain('须为 CNY');
    await store.pg.exec(`UPDATE fee_rules SET currency='CNY', fixed_amount=NULL, params='{"perKgCny":"16"}', verified_status='verified' WHERE id=${shipping.id}`);
    await store.pg.exec("UPDATE fee_rules SET verified_status='verified' WHERE rule_type IN ('commission','transaction_fee')");
    const ready = await guide(1, 'security', 'demo');
    expect(ready[2]).toMatchObject({ status: 'done', progressText: '3 / 3 条已核实' });
  } finally { await close(); }
}, 30000);

test('免密汇率、停用或缺凭证的工具、开店授权均不冒充正式账号', async () => {
  const { store, guide, request, close } = await setup(randomBytes(32).toString('hex'));
  try {
    const apiKey = randomBytes(24).toString('hex');
    await store.configure('tiktok_vn_shop', { mode: 'live', apiKey });
    await store.configure('selection_fastmoss', { mode: 'live' });
    await store.configure('sourcing_tmapi', { enabled: false, mode: 'live', apiKey });
    await guide(1, 'accounts', 'demo');
    await store.configure('fx_auto', { mode: 'live' });
    await guide(1, 'accounts', 'partial_live');
    await store.pg.exec(`
      UPDATE provider_configs SET enabled = false WHERE mode = 'mock';
      INSERT INTO shop_accounts (platform, site_code, shop_ref, status, credentials_enc)
      VALUES ('tiktok_shop', 'VN', 'private-marker', 'active', 'private-marker');
    `);
    await store.configure('selection_fastmoss', { apiKey });
    const live = await guide(2, 'fees', 'live');
    expect(live[5]).toMatchObject({ requiredNow: false, status: 'done' });
    await request('/fees', 'POST', { platform: 'tiktok_shop', siteCode: 'TH', ruleType: 'commission',
      listingTier: 'non_mall', effectiveFrom: '2026-01-01', rate: '0.12' }, 201);
    await store.pg.exec(`
      UPDATE fee_rules SET verified_status = 'verified',
        fixed_amount = CASE WHEN rule_type = 'shipping_rate_card' THEN 5 ELSE fixed_amount END
      WHERE site_code = 'VN';
    `);
    const verified = await guide(3, 'first_run', 'live');
    expect(verified[2]!.progressText).toBe('3 / 3 条已核实');
    await store.configure('selection_fastmoss', { clearApiKey: true });
    await guide(2, 'accounts', 'partial_live');
  } finally { await close(); }
}, 30000);
