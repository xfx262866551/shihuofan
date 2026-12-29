import { expect, test, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { applyBudget, budgetSql, executePipeline, isVerifiedFx, type BudgetDatabase, type Candidate } from '../packages/core/src/index.js';
import { clientConfig, openDatabase, pipelineStore, productDetail } from '../packages/db/src/index.js';
import { registry } from '../packages/providers/src/index.js';

const params = { siteCode: 'VN', maxProducts: 1, dailyBudgetCny: 50, triggerMode: 'auto' } as const;
const verifiedFx = async () => ({ rate: '0.0002812345', source: 'fx_auto', verified: true });

test('结算异常或拒绝都补偿释放，过期预占自动回收且保留新预占', async () => {
  const db = await openDatabase('memory://');
  try {
    const store = pipelineStore(db);
    await db.pg.exec("UPDATE provider_configs SET mode='live' WHERE id IN ('embedding_image','vision_review','llm_primary','image_matting','image_gen')");
    const rows = await db.configs();
    const { services: mock } = registry(rows.map(c => clientConfig(c, db.vault, true)));
    const { services } = registry(rows.map(c => clientConfig(c, db.vault)));
    services.embed = mock.embed;
    services.review = mock.review;
    services.copy = mock.copy;
    services.cutout = mock.cutout;
    services.image = mock.image;
    for (const failure of ['throw','refused']) {
      const budget: BudgetDatabase = {
        transaction: run => db.pg.transaction(tx => run({
          async query(sql, args) {
            if (sql === budgetSql.settle) {
              if (failure === 'throw') throw new Error('sensitive');
              return { rows: [] };
            }
            return tx.query(sql, args);
          },
        })),
      };
      const result = await executePipeline(params, services, { ...store, budget, save: async () => {} });
      expect(result.logs.some(l => l.level === 'error' && l.message.includes('结算失败'))).toBe(true);
      expect(JSON.stringify(result.logs)).not.toContain('sensitive');
      expect((await db.policy()).reservedCny).toBe(0);
    }
    expect((await db.ledger()).map(l => l.status)).toEqual(['settled','settled']);
    expect((await db.pg.query<{ meta: Record<string, unknown> }>(
      'SELECT meta FROM api_cost_ledger ORDER BY id')).rows.map(r => r.meta)).toEqual([
      { uncertainSettled: true, reason: 'settle_failed' },
      { uncertainSettled: true, reason: 'settle_failed' },
    ]);
    for (const key of ['stale','fresh']) {
      await applyBudget(db.pg, { bucket: 'selection', key, type: 'reserve', provider: 'fx_auto', operation: 'fx', maxCny: '1' });
    }
    await db.pg.exec("UPDATE api_cost_ledger SET occurred_at=now()-interval '1 day' WHERE idempotency_key='stale'");
    expect((await db.policy()).reservedCny).toBe(1);
    expect((await db.ledger()).find(l => l.idempotencyKey === 'stale')?.status).toBe('released');
  } finally { await db.close(); }
}, 30000);

test('按进位计费重匹配价卡、低价固定费和汇损，重算取最新版本', async () => {
  const db = await openDatabase('memory://');
  try {
    await db.pg.exec(`
      UPDATE fee_rules SET weight_band_max_g=499, fixed_amount=99 WHERE rule_type='shipping_rate_card';
      INSERT INTO fee_rules(platform,site_code,listing_tier,rule_type,effective_from,currency,fixed_amount,weight_band_min_g,params)
        VALUES ('tiktok_shop','VN','non_mall','shipping_rate_card',current_date,'CNY',1,500,'{"perKgCny":"8"}');
      INSERT INTO fee_rules(platform,site_code,listing_tier,rule_type,effective_from,currency,fixed_amount,threshold_amount)
        VALUES ('tiktok_shop','VN','non_mall','fixed_fee_low_price',current_date,'VND',1000,200000);
      INSERT INTO fee_rules(platform,site_code,listing_tier,rule_type,effective_from,rate)
        VALUES ('tiktok_shop','VN','non_mall','fx_loss',current_date,0.01);
    `);
    const store = pipelineStore(db);
    const { services } = registry((await db.configs()).map(c => clientConfig(c, db.vault)));
    services.fx = verifiedFx;
    services.copy = async () => { throw new Error(); };
    let candidate: Candidate | undefined;
    const run = await executePipeline(params, services, {
      ...store, async save(...args) { candidate = args[1][0]; await store.save(...args); },
    });
    expect(candidate?.evaluation).toMatchObject({ crossBorderShippingCny: '5.0000', fxLossCny: '0.5315',
      fixedFeeCny: '0.2812', gateResult: 'warn' });
    await store.save({ ...run, id: randomUUID() }, [candidate!], services.embeddingModel);
    expect((await productDetail(db, 1n))?.evaluation?.version).toBe(2);
    expect((await db.pg.query('SELECT version FROM profit_evaluations ORDER BY version')).rows)
      .toEqual([{ version: 1 }, { version: 2 }]);
  } finally { await db.close(); }
}, 30000);

test('恰好花完日预算时停止 live 寻源、汇率和通知', async () => {
  const db = await openDatabase('memory://');
  try {
    await db.pg.exec(`UPDATE provider_configs SET mode='live'
      WHERE id IN ('embedding_image','vision_review','fx_auto','feishu_webhook') OR category='sourcing'`);
    const configs = await db.configs();
    const { services: mock } = registry(configs.map(c => clientConfig(c, db.vault, true)));
    const live = registry(configs.map(c => clientConfig(c, db.vault))).services;
    live.embed = vi.fn(mock.embed);
    live.review = vi.fn(mock.review);
    live.quotes = vi.fn(mock.quotes);
    live.fx = vi.fn(mock.fx);
    live.notify = vi.fn(mock.notify);
    const store = pipelineStore(db);
    const spent = await executePipeline({ ...params, dailyBudgetCny: 0.04 }, live, store);
    expect((await db.policy()).settledCny).toBe(0.04);
    expect(spent.summary).toMatchObject({ fetched: 1, sourced: 0, budgetBlocked: 1 });
    expect(spent.logs.some(l => l.step === 'sourcing' && l.message.includes('预算熔断'))).toBe(true);
    expect(live.quotes).not.toHaveBeenCalled();
    const waiting = await executePipeline({ ...params, dailyBudgetCny: 0.04 }, live, {
      ...store, lookup: async signal => ({ ...signal, status: 'sourced', quotes: await mock.quotes(signal),
        riskFlags: [], mediaAssets: [], feishuSynced: false }), save: async () => {},
    });
    expect(waiting.logs.some(l => l.step === 'fx_profit' && l.message.includes('预算熔断'))).toBe(true);
    expect(live.fx).not.toHaveBeenCalled();
    expect(live.notify).not.toHaveBeenCalled();
    expect(await store.remaining(1)).toBeCloseTo(0.96);
    await db.pg.exec("UPDATE budget_policies SET monthly_limit=0.04 WHERE budget_bucket='selection'");
    expect(await store.remaining(1)).toBe(0);
    expect((await db.policy()).fuseTripped).toBe(true);
  } finally { await db.close(); }
}, 30000);

test('演示跑跳过正式预算和每日熔断，余额为 0 也能跑完且不写台账', async () => {
  const db = await openDatabase('memory://');
  try {
    await db.pg.exec("UPDATE budget_policies SET daily_limit=0, monthly_limit=0 WHERE budget_bucket='selection'");
    const store = pipelineStore(db);
    const { services } = registry((await db.configs()).map(c => clientConfig(c, db.vault)));
    const run = await executePipeline({ ...params, triggerMode: 'sandbox', dailyBudgetCny: 0 }, services, store);
    expect(run.status).toBe('completed');
    expect(run.summary).toMatchObject({ fetched: 1, ready: 1, mediaAssets: 11, budgetBlocked: 0 });
    expect(await db.ledger()).toEqual([]);
    expect(await db.policy()).toMatchObject({ reservedCny: 0, settledCny: 0, fuseTripped: true });
  } finally { await db.close(); }
}, 30000);

test('正式模式下的 mock 服务不按真金白银扣减正式预算', async () => {
  const db = await openDatabase('memory://');
  try {
    await db.pg.exec("UPDATE budget_policies SET daily_limit=0, monthly_limit=0 WHERE budget_bucket='selection'");
    const store = pipelineStore(db);
    const { services } = registry((await db.configs()).map(c => clientConfig(c, db.vault)));
    services.fx = verifiedFx;
    const run = await executePipeline({ ...params, triggerMode: 'auto', dailyBudgetCny: 0 }, services, store);
    expect(run.status).toBe('completed');
    expect(run.summary).toMatchObject({ fetched: 1, ready: 1, mediaAssets: 11, budgetBlocked: 0 });
    expect(await db.ledger()).toEqual([]);
    expect(await db.policy()).toMatchObject({ reservedCny: 0, settledCny: 0 });
  } finally { await db.close(); }
}, 30000);

test('缺运费拦截后补齐费率重评生成新版本并保留历史快照', async () => {
  const db = await openDatabase('memory://');
  try {
    const store = pipelineStore(db);
    const { services } = registry((await db.configs()).map(c => clientConfig(c, db.vault)));
    services.fx = verifiedFx;
    const quotes = services.quotes;
    services.quotes = async item => (await quotes(item)).map(q => ({ ...q, sandbox: false }));
    const first = await executePipeline({ ...params, triggerMode: 'auto' }, services, store);
    expect(first.summary).toMatchObject({ fetched: 1, evaluated: 1, blocked: 1, ready: 0 });
    const blocked = await productDetail(db, 1n);
    expect(blocked?.status).toBe('rule_rejected');
    expect(blocked?.evaluation).toMatchObject({ version: 1, gateResult: 'block', hardBlocked: true });
    expect(blocked?.evaluation?.blockingReasons).toEqual([expect.stringMatching(/^fee_rule_missing:/)]);
    const unchanged = await executePipeline({ ...params, triggerMode: 'auto' }, services, store);
    expect(unchanged.summary.fetched).toBe(0);
    const shipping = (await store.rules()).find(rule => rule.type === 'shipping_rate_card')!;
    await db.pg.exec(`UPDATE fee_rules SET fixed_amount=8, verified_status='verified' WHERE id=${BigInt(shipping.id)}`);
    const second = await executePipeline({ ...params, triggerMode: 'auto' }, services, store);
    expect(second.summary).toMatchObject({ fetched: 1, evaluated: 1, ready: 1 });
    const updated = await productDetail(db, 1n);
    expect(updated?.status).toBe('ready');
    expect(updated?.evaluation).toMatchObject({ version: 2, gateResult: 'warn', hardBlocked: false });
    expect(updated?.evaluation?.blockingReasons).toEqual([]);
    expect((await db.pg.query('SELECT version FROM profit_evaluations ORDER BY version')).rows)
      .toEqual([{ version: 1 }, { version: 2 }]);
    const old = await db.pg.query<{ fee_breakdown: { gateResult: string } }>(
      'SELECT fee_breakdown FROM profit_evaluations WHERE version=1');
    expect(old.rows[0]?.fee_breakdown.gateResult).toBe('block');
  } finally { await db.close(); }
}, 30000);

test('统计区分整轮完成、部分失败与无可用商品', async () => {
  const db = await openDatabase('memory://');
  try {
    const store = pipelineStore(db);
    const configs = await db.configs();
    const { services: ok } = registry(configs.map(c => clientConfig(c, db.vault)));
    ok.fx = verifiedFx;
    const first = await executePipeline(params, ok, store);
    expect(first.summary).toMatchObject({ readyCount: 1, failedCount: 0, blockedCount: 0, outcome: 'ok' });

    const { services: empty } = registry(configs.map(c => clientConfig(c, db.vault)));
    empty.fx = verifiedFx;
    const signals = await empty.signals(7);
    const copy = empty.copy;
    empty.signals = async () => [signals[3]!];
    empty.copy = async (item, quote) => ({ ...(await copy(item, quote)), claimEvidence: [] });
    const second = await executePipeline(params, empty, store);
    expect(second.summary).toMatchObject({ readyCount: 0, failedCount: 1, outcome: 'empty' });

    const { services: partial } = registry(configs.map(c => clientConfig(c, db.vault)));
    partial.fx = verifiedFx;
    const partialSignals = await partial.signals(7);
    const partialCopy = partial.copy;
    partial.signals = async () => [partialSignals[3]!, partialSignals[6]!];
    partial.copy = async (item, quote) => item.sourceProductId === 'VN-DEMO-7'
      ? { ...(await partialCopy(item, quote)), claimEvidence: [] } : partialCopy(item, quote);
    const third = await executePipeline({ ...params, maxProducts: 2 }, partial, store);
    expect(third.summary).toMatchObject({ readyCount: 1, failedCount: 1, outcome: 'partial' });
  } finally { await db.close(); }
}, 30000);

test('主图合成路径可调用，异常或占位图时平滑降级', async () => {
  const db = await openDatabase('memory://');
  try {
    const store = pipelineStore(db);
    const configs = await db.configs();
    const { services } = registry(configs.map(c => clientConfig(c, db.vault)));
    services.fx = verifiedFx;
    const calls: { url: string; sellingPoint?: string; dimensions?: string }[] = [];
    services.composeMedia = async (url, overlay) => {
      calls.push({ url, ...overlay });
      return '/api/assets/composed-main.png';
    };
    let saved: Candidate | undefined;
    const run = await executePipeline(params, services, {
      ...store, async save(_run, products) { saved = products[0]; },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: '/api/mock-assets/vn-1-main.svg', sellingPoint: expect.any(String), dimensions: '22×14×8 cm' });
    expect(saved?.mediaAssets[0]?.storageUrl).toBe('/api/assets/composed-main.png');
    expect(run.summary).toMatchObject({ ready: 1, outcome: 'ok' });

    const { services: broken } = registry(configs.map(c => clientConfig(c, db.vault)));
    broken.fx = verifiedFx;
    broken.composeMedia = async () => { throw new Error('sharp broken'); };
    let fallback: Candidate | undefined;
    const degraded = await executePipeline(params, broken, {
      ...store, async save(_run, products) { fallback = products[0]; },
    });
    expect(degraded.status).toBe('completed');
    expect(fallback?.mediaAssets[0]?.storageUrl).toBe('/api/mock-assets/vn-1-main.svg');
    expect(degraded.logs.some(l => l.message.includes('主图合成失败，已保留原图'))).toBe(true);

    const { services: builtin } = registry(configs.map(c => clientConfig(c, db.vault)));
    builtin.fx = verifiedFx;
    const untouched = await executePipeline(params, builtin, {
      ...store, async save(_run, products) { saved = products[0]; },
    });
    expect(untouched.status).toBe('completed');
    expect(saved?.mediaAssets[0]?.storageUrl).toBe('/api/mock-assets/vn-1-main.svg');
  } finally { await db.close(); }
}, 30000);

test('调用结果不确定时保守记未决结算，确定未计费错误才释放预占', async () => {
  const db = await openDatabase('memory://');
  try {
    await db.pg.exec("UPDATE provider_configs SET mode='live', enabled=true WHERE id='embedding_image'");
    const store = pipelineStore(db);
    const { services: base } = registry((await db.configs()).map(c => clientConfig(c, db.vault)));
    const [signal] = await base.signals(1);
    for (const [kind, expected] of [['timeout', 'settled'], ['upstream', 'settled'], ['network', 'settled'],
      ['rate_limit', 'released'], ['validation', 'released'], ['config', 'released'], ['auth', 'released']] as const) {
      const services = registry((await db.configs()).map(c => clientConfig(c, db.vault))).services;
      services.signals = async () => [signal!];
      services.fx = verifiedFx;
      services.embed = async () => { throw Object.assign(new Error('ambiguous'), { kind }); };
      await executePipeline(params, services, { ...store, save: async () => {} });
      const latest = (await db.pg.query<{ status: string; meta: Record<string, unknown> }>(
        'SELECT status, meta FROM api_cost_ledger ORDER BY id DESC LIMIT 1')).rows[0]!;
      expect(latest.status, kind).toBe(expected);
      if (expected === 'settled') expect(latest.meta, kind).toMatchObject({ uncertainSettled: true, reason: kind });
    }
    expect((await db.policy()).reservedCny).toBe(0);
  } finally { await db.close(); }
}, 60000);

test('在途预占 30 分钟才回收，未决结算永不被过期释放', async () => {
  const db = await openDatabase('memory://');
  try {
    await applyBudget(db.pg, { bucket: 'selection', key: 'recent', type: 'reserve', provider: 'fx_auto', operation: 'fx', maxCny: '1' });
    await applyBudget(db.pg, { bucket: 'selection', key: 'expired', type: 'reserve', provider: 'fx_auto', operation: 'fx', maxCny: '1' });
    await db.pg.exec("UPDATE api_cost_ledger SET occurred_at=now()-interval '20 minutes' WHERE idempotency_key='recent'");
    await db.pg.exec("UPDATE api_cost_ledger SET occurred_at=now()-interval '31 minutes' WHERE idempotency_key='expired'");
    const policy = await db.policy();
    expect(policy.reservedCny).toBe(1);
    expect((await db.ledger()).find(l => l.idempotencyKey === 'recent')?.status).toBe('reserved');
    expect((await db.ledger()).find(l => l.idempotencyKey === 'expired')?.status).toBe('released');
    await applyBudget(db.pg, { bucket: 'selection', key: 'uncertain', type: 'reserve', provider: 'fx_auto', operation: 'fx', maxCny: '1' });
    expect(await applyBudget(db.pg, { bucket: 'selection', key: 'uncertain', type: 'uncertain_settle', reason: 'timeout' })).toBe('settled');
    await db.pg.exec("UPDATE api_cost_ledger SET occurred_at=now()-interval '2 days' WHERE idempotency_key='uncertain'");
    await db.policy();
    expect((await db.ledger()).find(l => l.idempotencyKey === 'uncertain')?.status).toBe('settled');
  } finally { await db.close(); }
}, 30000);

test('五站统一已核实汇率：VN 与 TH 未核实汇率同样降级 needs_data', async () => {
  const db = await openDatabase('memory://');
  try {
    const store = pipelineStore(db);
    for (const siteCode of ['VN', 'TH'] as const) {
      const services = registry((await db.configs()).map(c => clientConfig(c, db.vault))).services;
      const [signal] = await services.signals(1, siteCode);
      services.signals = async () => [signal!];
      services.fx = async () => ({
        rate: siteCode === 'VN' ? '0.0002812345' : '0.2050000000', source: 'manual_unverified', verified: false,
      });
      const run = await executePipeline({ siteCode, maxProducts: 1, dailyBudgetCny: 50, triggerMode: 'auto' }, services, store);
      expect(run.summary.outcome, siteCode).toBe('needs_data');
      expect(run.summary.missingDataCount, siteCode).toBe(1);
      expect(run.logs.some(l => l.message.includes('缺少已核实')), siteCode).toBe(true);
    }
    expect(isVerifiedFx({ source: 'manual', verified: false })).toBe(false);
    expect(isVerifiedFx({ source: 'fx_auto', verified: false })).toBe(false);
    expect(isVerifiedFx({ source: 'manual', verified: true })).toBe(true);
    expect(isVerifiedFx({ source: 'manual_unverified', verified: true })).toBe(false);
  } finally { await db.close(); }
}, 30000);
