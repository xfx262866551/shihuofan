import { expect, test } from 'vitest';
import { executePipeline, type PipelineServices, type Quote, type Signal } from '../packages/core/src/index.js';
import { openDatabase, pipelineStore, productDetail } from '../packages/db/src/index.js';

const bagSignal: Signal = {
  sourceProvider: 'selection_echotik',
  sourceProductId: '110',
  title: 'Túi cói Ẹnjoy mới',
  titleZh: '草编手提包',
  categoryPath: '包袋/手提包',
  price: 50038,
  unitsSold: 120,
  cargoType: 'general',
  coverUrl: 'https://example.org/bag.jpg',
};

const baseQuote = (over: Partial<Quote>): Quote => ({
  provider: 'apify_image',
  offerId: 'o1',
  supplierName: '义乌厂',
  detailUrl: 'https://detail.1688.com/offer/1.html',
  unitPriceCny: '3.33',
  domesticShippingCny: '3.00',
  declaredWeightKg: '0.5',
  lengthCm: '20',
  widthCm: '15',
  heightCm: '8',
  isPrimary: false,
  rankInProduct: 1,
  ...over,
});

function stubServices(overrides: Partial<PipelineServices> = {}): PipelineServices {
  return {
    signals: async () => [bagSignal],
    embed: async () => Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0)),
    embeddingModel: 'test-emb',
    blacklist: [],
    review: async () => true,
    quotes: async () => [
      baseQuote({ offerId: 'hook', supplierName: '挂钩厂', unitPriceCny: '1.50', title: '吸盘挂钩', isPrimary: true }),
      baseQuote({ offerId: 'bag', supplierName: '包袋厂', unitPriceCny: '3.33', title: '麻布手提袋', rankInProduct: 2 }),
      baseQuote({ offerId: 'decal', supplierName: '墙贴厂', unitPriceCny: '4.00', title: '装饰墙贴', rankInProduct: 3 }),
    ],
    fx: async () => ({ rate: '0.000257', source: 'fx_auto', verified: true }),
    copy: async item => ({
      titleVi: item.title,
      titleZh: item.titleZh ?? item.title,
      descriptionVi: item.title,
      score: 80,
      recommendation: 'ok',
      claimEvidence: [{ claim: item.title, evidence_type: 'source_image', evidence_url: item.coverUrl, status: 'supported' }],
    }),
    cutout: async item => item.coverUrl,
    image: async (_p, c) => c,
    notify: async () => true,
    live: { sourcing: true, fx: true, notify: false },
    costs: {},
    ...overrides,
  };
}

test('商品 110 夹具：无确认同款时不拿挂钩算利润，标为 needs_data + source_unmatched', async () => {
  const db = await openDatabase('memory://');
  try {
    const services = stubServices({
      matchQuote: async (_item, q) => {
        if (q.offerId === 'hook') return { status: 'mismatch', reason: '吸盘挂钩与草编手提包品类不符' };
        if (q.offerId === 'decal') return { status: 'mismatch', reason: '装饰墙贴与草编手提包品类不符' };
        return { status: 'uncertain', reason: '麻布材质待人工确认是否同款' };
      },
    });
    const run = await executePipeline({ siteCode: 'VN', maxProducts: 1, dailyBudgetCny: 5, triggerMode: 'sandbox' },
      services, pipelineStore(db));
    expect(run.summary).toMatchObject({ outcome: 'needs_data', readyCount: 0, missingDataCount: 1 });
    const detail = await productDetail(db, 1n);
    expect(detail?.evaluation).toBeNull();
    expect(detail?.riskFlags).toContain('source_unmatched');
    expect(detail?.quotes.every(q => !q.isPrimary)).toBe(true);
    expect(detail?.quotes.some(q => q.offerId === 'bag' && q.matchStatus === 'uncertain')).toBe(true);
  } finally {
    await db.pg.close();
  }
});

test('有确认同款候选时排除错配挂钩，按同款最低价算利润', async () => {
  const db = await openDatabase('memory://');
  try {
    const services = stubServices({
      matchQuote: async (_item, q) => {
        if (q.offerId === 'hook') return { status: 'mismatch', reason: '吸盘挂钩非同款' };
        if (q.offerId === 'decal') return { status: 'mismatch', reason: '装饰墙贴非同款' };
        return { status: 'match', reason: '同为编织手提包' };
      },
    });
    await executePipeline({ siteCode: 'VN', maxProducts: 1, dailyBudgetCny: 5, triggerMode: 'sandbox' },
      services, pipelineStore(db));
    const detail = await productDetail(db, 1n);
    expect(detail?.quotes.find(q => q.isPrimary)?.offerId).toBe('bag');
    expect(detail?.quotes.some(q => q.offerId === 'hook')).toBe(false);
    expect(detail?.evaluation).not.toBeNull();
  } finally {
    await db.pg.close();
  }
});

test('缺跨境运费为 needs_data，完整费率且真实亏损为 confirmed_loss', async () => {
  const db = await openDatabase('memory://');
  try {
    const matchAll = async () => ({ status: 'match' as const, reason: '同款' });
    await db.pg.exec("DELETE FROM fee_rules WHERE rule_type='shipping_rate_card'");
    const services = stubServices({ matchQuote: matchAll });
    const r1 = await executePipeline({ siteCode: 'VN', maxProducts: 1, dailyBudgetCny: 5, triggerMode: 'auto' },
      services, pipelineStore(db));
    expect(r1.summary.outcome).toBe('needs_data');
    const [row1] = (await db.pg.query<{ metrics: Record<string, unknown> }>('SELECT metrics FROM products LIMIT 1')).rows;
    expect(row1?.metrics.profitConfidence).toBe('needs_data');
    expect(row1?.metrics.missingDataReasons).toContain('fee_rule_missing');

    await db.pg.exec("INSERT INTO fee_rules (platform,site_code,rule_type,currency,fixed_amount,listing_tier,category_scope,effective_from,verified_status,params) VALUES ('tiktok_shop','VN','shipping_rate_card','CNY','0','non_mall','',current_date,'verified','{\"perKgCny\":16}'::jsonb)");
    const r2 = await executePipeline({ siteCode: 'VN', maxProducts: 1, dailyBudgetCny: 5, triggerMode: 'auto' },
      stubServices({
        matchQuote: matchAll,
        quotes: async () => [baseQuote({ offerId: 'expensive', unitPriceCny: '25.00', isPrimary: true })],
      }), pipelineStore(db));
    expect(r2.summary.outcome).toBe('empty');
    const [row2] = (await db.pg.query<{ metrics: Record<string, unknown> }>('SELECT metrics FROM products LIMIT 1')).rows;
    expect(row2?.metrics.profitConfidence).toBe('confirmed_loss');
  } finally {
    await db.pg.close();
  }
});

test('第 1 步失败时 summary.outcome 为 failed 并标出 failedStep', async () => {
  const db = await openDatabase('memory://');
  try {
    const run = await executePipeline({ siteCode: 'VN', maxProducts: 3, dailyBudgetCny: 5, triggerMode: 'sandbox' },
      stubServices({ signals: async () => { throw new Error('upstream down'); } }), pipelineStore(db));
    expect(run.status).toBe('failed');
    expect(run.summary).toMatchObject({ outcome: 'failed', runFailed: true, failedStep: 'signal' });
  } finally {
    await db.pg.close();
  }
});

test('vision_review 拒绝原因写入 metrics.visionRejectReason', async () => {
  const db = await openDatabase('memory://');
  try {
    await executePipeline({ siteCode: 'VN', maxProducts: 1, dailyBudgetCny: 5, triggerMode: 'sandbox' },
      stubServices({
        review: async () => false,
        reviewReason: () => '含受保护品牌标识',
      }), pipelineStore(db));
    const [row] = (await db.pg.query<{ metrics: Record<string, unknown> }>('SELECT metrics FROM products LIMIT 1')).rows;
    expect(row?.metrics.visionRejectReason).toBe('含受保护品牌标识');
  } finally {
    await db.pg.close();
  }
});

test('抓不到图时即使文字审核通过也不找货、不算账，重跑换图后重新审核', async () => {
  const db = await openDatabase('memory://');
  try {
    const services = stubServices({ fingerprint: async () => { throw new Error(); } });
    const run = () => executePipeline({ siteCode: 'VN', maxProducts: 1, dailyBudgetCny: 5, triggerMode: 'sandbox' },
      services, pipelineStore(db));
    expect((await run()).summary).toMatchObject({ sourced: 0, evaluated: 0, ready: 0 });
    expect((await productDetail(db, 1n))?.riskFlags).toContain('image_unchecked');
    services.fingerprint = async () => services.embed(bagSignal);
    services.signals = async () => [{ ...bagSignal, coverUrl: 'https://example.org/new.png' }];
    expect((await run()).summary.sourced).toBe(1);
    expect((await productDetail(db, 1n))?.coverUrl).toBe('https://example.org/new.png');
  } finally { await db.close(); }
}, 30000);

test('图像预审只返回文字结论时登记未检查，后续手工修改不会被旧任务覆盖', async () => {
  const db = await openDatabase('memory://');
  try {
    const run = (services: PipelineServices) => executePipeline({ siteCode: 'VN', maxProducts: 1,
      dailyBudgetCny: 5, triggerMode: 'sandbox' }, services, pipelineStore(db));
    await run(stubServices({ review: async (_item, unavailable) => { unavailable?.(); return false; } }));
    expect((await productDetail(db, 1n))?.riskFlags).toContain('image_unchecked');
    await run(stubServices({ fx: async () => {
      await db.pg.exec("UPDATE products SET updated_at=now(),status='compliance_blocked', risk_flags=ARRAY['vision_rejected']");
      return { source: 'fx_auto', verified: true, rate: '0.00028' };
    } }));
    expect(await productDetail(db, 1n)).toMatchObject({ status: 'compliance_blocked', evaluation: null });
  } finally { await db.close(); }
}, 30000);
