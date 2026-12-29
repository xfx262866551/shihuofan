import { randomBytes } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { createApi } from '../apps/api/src/index.js';
import { listenLoopback } from './support/listen.js';
import { buildScheduleJobSpec, acquireSelectionGuard, createSelectionQueueRuntime } from '../apps/worker/src/index.js';
import { openDatabase, pipelineStore, productDetail, archiveProduct, clientConfig } from '../packages/db/src/index.js';
import {
  createVault, executePipeline, InvalidKeywordError, normalizeSelectionKeyword, type KeywordSummary,
  type PipelineServices, type Quote, type Signal,
} from '../packages/core/src/index.js';
import {
  GeneratedAssets, ProviderError, SelectionProvider, SelectionProviders, SourcingProvider, registry,
  type ProviderConfig,
} from '../packages/providers/src/index.js';

const baseQuote = (over: Partial<Quote>): Quote => ({
  provider: 'apify_image', offerId: 'o1', supplierName: '义乌厂',
  detailUrl: 'https://detail.1688.com/offer/1.html', unitPriceCny: '3.33', domesticShippingCny: '3.00',
  declaredWeightKg: '0.5', lengthCm: '20', widthCm: '15', heightCm: '8', isPrimary: false, rankInProduct: 1,
  ...over,
});
const threeQuotes = (): Quote[] => [
  baseQuote({ offerId: 'o1', supplierName: '义乌厂一', unitPriceCny: '3.00', isPrimary: true, rankInProduct: 1 }),
  baseQuote({ offerId: 'o2', supplierName: '义乌厂二', unitPriceCny: '4.00', rankInProduct: 2 }),
  baseQuote({ offerId: 'o3', supplierName: '义乌厂三', unitPriceCny: '5.00', rankInProduct: 3 }),
];

const signal = (id: string, title: string, over: Partial<Signal> = {}): Signal => ({
  sourceProvider: 'selection_fastmoss', sourceProductId: id, title, titleZh: undefined,
  categoryPath: 'Thể thao', price: 100000, unitsSold: 20, cargoType: 'general',
  coverUrl: 'https://example.org/' + id + '.jpg', ...over,
});

function stubServices(overrides: Partial<PipelineServices> = {}): PipelineServices {
  return {
    signals: async () => [signal('S-1', 'Kệ bếp inox')],
    embed: async () => Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0)),
    embeddingModel: 'test-emb',
    blacklist: [],
    review: async () => true,
    quotes: async () => threeQuotes(),
    fx: async () => ({ rate: '0.0002812345', source: 'fx_auto', verified: true }),
    copy: async item => ({ titleVi: item.title, titleZh: item.titleZh ?? item.title, descriptionVi: item.title,
      score: 80, recommendation: 'ok',
      claimEvidence: [{ claim: item.title, evidence_type: 'source_image', evidence_url: item.coverUrl, status: 'supported' }] }),
    cutout: async item => item.coverUrl,
    image: async (_prompt, cutout) => cutout,
    notify: async () => true,
    live: { sourcing: false, fx: false, notify: false },
    costs: {},
    ...overrides,
  };
}

const liveConfig = (id: string): ProviderConfig => ({
  id, mode: 'live', enabled: true, priority: 10, model: '', baseUrl: 'https://api.example.org',
  extraConfig: {}, secret: () => 'fixture-secret',
});

test('R14 keyword normalization: blank means auto, NFC/whitespace collapse, invalid rejected', () => {
  expect(normalizeSelectionKeyword(undefined)).toBeUndefined();
  expect(normalizeSelectionKeyword('')).toBeUndefined();
  expect(normalizeSelectionKeyword('   ')).toBeUndefined();
  expect(normalizeSelectionKeyword('  Cafe\u0301   milk  ')).toBe('Café milk');
  expect(normalizeSelectionKeyword('a'.repeat(100))).toBe('a'.repeat(100));
  for (const bad of [null, 123, {}, ['x'], true, 'a\u0000b', 'a\u001fb', 'a'.repeat(101)]) {
    expect(() => normalizeSelectionKeyword(bad)).toThrow(InvalidKeywordError);
  }
});

test('R14 control chars (C0/C1 including newline/tab) and null rejected before trim/blank detection', () => {
  expect(normalizeSelectionKeyword(undefined)).toBeUndefined();
  expect(normalizeSelectionKeyword('')).toBeUndefined();
  expect(normalizeSelectionKeyword('   ')).toBeUndefined();
  const badInputs: unknown[] = [
    null, '\n', '\r', '\t', ' \n ', '\r\n', '\u0000', 'a\u001fb',
    '\u0080', '\u0085', '\u009b', '\u009f', 'a\u0085b',
  ];
  for (const bad of badInputs) {
    expect(() => normalizeSelectionKeyword(bad), JSON.stringify(bad)).toThrow(InvalidKeywordError);
  }
});

test('R14 EchoTik explicit page fetches one upstream page and local scan stays <= 3 HTTP requests', async () => {
  const requestedPageNums: string[] = [];
  class EchoPages extends SelectionProvider {
    constructor() { super(liveConfig('selection_echotik')); }
    protected async request(url: string) {
      const pageNum = new URL(url).searchParams.get('page_num') ?? '';
      requestedPageNums.push(pageNum);
      const n = Number(pageNum);
      return [
        { product_id: n * 100 + 1, product_name: 'Bình nước ' + n, min_price: 12000, total_sale_cnt: 3, region: 'VN', currency: 'VND' },
        { product_id: n * 100 + 2, product_name: 'Túi vải ' + n, min_price: 15000, total_sale_cnt: 4, region: 'VN', currency: 'VND' },
      ];
    }
  }
  const provider = new EchoPages();
  const explicit = await provider.call({ limit: 2, siteCode: 'VN', page: 2 });
  expect(explicit.map(item => item.sourceProductId)).toEqual(['201', '202']);
  expect(requestedPageNums).toEqual(['2']);
  requestedPageNums.length = 0;
  const chain = new SelectionProviders([provider]);
  const services = stubServices({
    supportsNativeKeywordSearch: () => false,
    signals: (limit, site, keyword, page) => chain.call(limit, site, keyword, page),
  });
  const db = await openDatabase('memory://');
  try {
    const run = await executePipeline({ siteCode: 'VN', maxProducts: 2, dailyBudgetCny: 50, triggerMode: 'sandbox', keyword: 'bếp' },
      services, pipelineStore(db));
    expect(run.status).toBe('completed');
    expect(requestedPageNums).toEqual(['1', '2', '3']);
    expect(requestedPageNums.length).toBeLessThanOrEqual(3);
    expect(run.keywordSummary).toMatchObject({ keyword: 'bếp', mode: 'local_filter', scannedCount: 6, matchedCount: 0, createdCount: 0 });
  } finally { await db.close(); }
}, 30000);

test('R14 wholly malformed non-empty EchoTik response throws invalid_response, empty page stays empty', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    class MalformedEcho extends SelectionProvider {
      constructor() { super(liveConfig('selection_echotik')); }
      protected async request() {
        return [{ product_id: '1', product_name: 'Không giá', min_price: 0, total_sale_cnt: 0, region: 'VN' }];
      }
    }
    class EmptyEcho extends SelectionProvider {
      constructor() { super(liveConfig('selection_echotik')); }
      protected async request() { return []; }
    }
    const malformed = new MalformedEcho();
    await expect(malformed.call({ limit: 3, siteCode: 'VN', keyword: 'bếp' })).rejects.toMatchObject({ kind: 'invalid_response' });
    await expect(malformed.call({ limit: 3, siteCode: 'VN', keyword: 'bếp', page: 1 })).rejects.toMatchObject({ kind: 'invalid_response' });
    expect(await new EmptyEcho().call({ limit: 3, siteCode: 'VN', keyword: 'bếp', page: 2 })).toEqual([]);
  } finally { warn.mockRestore(); }
});

test('R14 live mapping preserves validated titleZh/tags so keyword matching works', async () => {
  class TranslatedSelection extends SelectionProvider {
    constructor() { super(liveConfig('selection_fastmoss')); }
    protected async request() {
      return [
        { sourceProductId: 'T-1', title: 'Storage rack', titleZh: '厨房置物架', tags: ['bếp', '  kitchen ', 42, 'bad\u0085tag'],
          categoryPath: 'Home', price: 100000, unitsSold: 5, coverUrl: 'https://example.org/t1.jpg' },
        { sourceProductId: 'T-2', title: 'Sports bottle', titleZh: '运动水壶', tags: 'not-an-array',
          categoryPath: 'Sports', price: 90000, unitsSold: 8, coverUrl: 'https://example.org/t2.jpg' },
      ];
    }
  }
  const provider = new TranslatedSelection();
  const plain = await provider.call({ limit: 5, siteCode: 'VN', page: 1 });
  expect(plain.find(item => item.sourceProductId === 'T-1')?.titleZh).toBe('厨房置物架');
  expect(plain.find(item => item.sourceProductId === 'T-1')?.tags).toEqual(['bếp', 'kitchen']);
  expect(plain.find(item => item.sourceProductId === 'T-2')?.tags).toBeUndefined();
  const byTitleZh = await provider.call({ limit: 5, siteCode: 'VN', keyword: '置物架' });
  expect(byTitleZh.map(item => item.sourceProductId)).toEqual(['T-1']);
  const byTag = await provider.call({ limit: 5, siteCode: 'VN', keyword: 'kitchen' });
  expect(byTag.map(item => item.sourceProductId)).toEqual(['T-1']);
  const bySecondTitleZh = await provider.call({ limit: 5, siteCode: 'VN', keyword: '运动水壶' });
  expect(bySecondTitleZh.map(item => item.sourceProductId)).toEqual(['T-2']);
});

test('R14 blank/whitespace keyword preserves default automatic selection', async () => {
  const db = await openDatabase('memory://');
  try {
    const calls: Array<{ keyword?: string; page?: number }> = [];
    const services = stubServices({
      signals: async (limit, _site, keyword, page) => {
        calls.push({ keyword, page });
        return [signal('A-1', 'Kệ bếp inox'), signal('A-2', 'Túi vải')].slice(0, limit);
      },
    });
    const run = await executePipeline({ siteCode: 'VN', maxProducts: 5, dailyBudgetCny: 5, triggerMode: 'sandbox', keyword: '   ' },
      services, pipelineStore(db));
    expect(run.status).toBe('completed');
    expect(run.paramsSnapshot).not.toHaveProperty('keyword');
    expect(run.keywordSummary).toEqual({
      keyword: null, mode: 'none', scannedCount: 2, matchedCount: 2, createdCount: 2,
      note: '未填写关键词，按默认自动选品',
    });
    expect(calls).toEqual([{ keyword: undefined, page: undefined }]);
  } finally { await db.close(); }
}, 30000);

test('R14 native mock keyword search returns mode native and only matching products', async () => {
  const db = await openDatabase('memory://');
  try {
    const mockProvider = new SelectionProvider({ ...liveConfig('selection_fastmoss'), mode: 'mock' });
    const liveFastmoss = new SelectionProvider(liveConfig('selection_fastmoss'));
    const liveEchotik = new SelectionProvider(liveConfig('selection_echotik'));
    expect(mockProvider.supportsNativeKeywordSearch).toBe(true);
    expect(liveFastmoss.supportsNativeKeywordSearch).toBe(false);
    expect(liveEchotik.supportsNativeKeywordSearch).toBe(false);
    const mockMatches = await mockProvider.call({ limit: 7, siteCode: 'VN', keyword: 'bếp' });
    expect(mockMatches.map(item => item.sourceProductId)).toEqual(['VN-DEMO-1', 'VN-DEMO-2']);
    expect(await mockProvider.call({ limit: 7, siteCode: 'VN', keyword: '厨房' })).toHaveLength(2);
    expect((await mockProvider.call({ limit: 7, siteCode: 'VN', keyword: 'nike' })).map(i => i.sourceProductId))
      .toEqual(['VN-DEMO-5']);
    const services = registry((await db.configs()).map(row => clientConfig(row, db.vault))).services;
    const run = await executePipeline({ siteCode: 'VN', maxProducts: 7, dailyBudgetCny: 50, triggerMode: 'sandbox', keyword: 'bếp' },
      services, pipelineStore(db));
    expect(run.status).toBe('completed');
    expect(run.keywordSummary).toEqual({
      keyword: 'bếp', mode: 'native', scannedCount: 2, matchedCount: 2, createdCount: 2,
      note: '已按关键词搜索，匹配 2 个商品',
    });
    const rows = (await db.pg.query<{ source_product_id: string }>(
      'SELECT source_product_id FROM products ORDER BY source_product_id')).rows;
    expect(rows.map(row => row.source_product_id)).toEqual(['VN-DEMO-1', 'VN-DEMO-2']);
  } finally { await db.close(); }
}, 30000);

class PagedLiveSelection extends SelectionProvider {
  readonly requestedPages: number[] = [];
  constructor(private readonly pages: Record<number, Record<string, unknown>[]>) {
    super({ ...liveConfig('selection_fastmoss'), baseUrl: 'https://api.example.org' });
  }
  protected async request(_url: string, body?: unknown) {
    const page = Number((body as { page?: unknown } | undefined)?.page ?? 1);
    this.requestedPages.push(page);
    return this.pages[page] ?? [];
  }
}

test('R14 non-native live-like provider uses bounded local filter before any paid step', async () => {
  const db = await openDatabase('memory://');
  try {
    const row = (id: string, title: string, category: string) => ({
      sourceProductId: id, title, categoryPath: category, price: 100000, unitsSold: 10,
      coverUrl: 'https://example.org/' + id + '.jpg',
    });
    const provider = new PagedLiveSelection({
      1: [row('R14-NM-1', 'Bình nước thể thao', 'Thể thao'), row('R14-MATCH-1', 'Kệ bếp inox 2 tầng', 'Nhà bếp')],
      2: [row('R14-NM-2', 'Túi vải đeo vai', 'Phụ kiện'), row('R14-NM-3', 'Hộp đựng bút', 'Văn phòng')],
      3: [row('R14-NM-4', 'Giỏ đựng quần áo', 'Gia dụng'), row('R14-NM-5', 'Bình giữ nhiệt', 'Gia dụng')],
      4: [row('R14-LATE-4', 'Kệ bếp trang 4', 'Nhà bếp')],
    });
    const chain = new SelectionProviders([provider]);
    expect(chain.supportsNativeKeywordSearch()).toBe(false);
    const reviewed: string[] = [];
    const embedded: string[] = [];
    const sourced: Array<{ id: string; title: string }> = [];
    const services = stubServices({
      supportsNativeKeywordSearch: () => chain.supportsNativeKeywordSearch(),
      signals: (limit, site, keyword, page) => chain.call(limit, site, keyword, page),
      review: async item => { reviewed.push(item.sourceProductId); return true; },
      embed: async item => { embedded.push(item.sourceProductId); return Array.from({ length: 768 }, (_, i) => i === 0 ? 1 : 0); },
      quotes: async item => { sourced.push({ id: item.sourceProductId, title: item.title }); return threeQuotes(); },
    });
    const run = await executePipeline({ siteCode: 'VN', maxProducts: 2, dailyBudgetCny: 50, triggerMode: 'sandbox', keyword: '  kệ   bếp ' },
      services, pipelineStore(db));
    expect(run.status).toBe('completed');
    expect(run.keywordSummary).toEqual({
      keyword: 'kệ bếp', mode: 'local_filter', scannedCount: 6, matchedCount: 1, createdCount: 1,
      note: '仅在本次获取的 6 个商品中筛选出 1 个匹配商品',
    });
    expect(provider.requestedPages).toEqual([1, 2, 3]);
    expect(reviewed).toEqual(['R14-MATCH-1']);
    expect(embedded).toEqual(['R14-MATCH-1']);
    expect(sourced).toEqual([{ id: 'R14-MATCH-1', title: 'Kệ bếp inox 2 tầng' }]);
    const rows = (await db.pg.query<{ source_product_id: string }>('SELECT source_product_id FROM products')).rows;
    expect(rows.map(r => r.source_product_id)).toEqual(['R14-MATCH-1']);
  } finally { await db.close(); }
}, 30000);

test('R14 legitimate 0-match is completed, not invalid_response and not mock fallback', async () => {
  class StaticSelection extends SelectionProvider {
    constructor(private readonly payload: unknown) { super(liveConfig('selection_fastmoss')); }
    protected async request() { return this.payload; }
  }
  const empty = new StaticSelection([]);
  expect(await empty.call({ limit: 3, siteCode: 'VN', keyword: 'bếp' })).toEqual([]);
  await expect(empty.call(1)).rejects.toMatchObject({ kind: 'invalid_response' });
  const nonMatching = new StaticSelection([{
    sourceProductId: 'X-1', title: 'Bình nước', categoryPath: 'Thể thao', price: 100000, unitsSold: 1,
    coverUrl: 'https://example.org/x.jpg',
  }]);
  expect(await nonMatching.call({ limit: 3, siteCode: 'VN', keyword: 'bếp' })).toEqual([]);
  const db = await openDatabase('memory://');
  try {
    const services = stubServices({
      supportsNativeKeywordSearch: () => false,
      signals: async () => [signal('R14-NONE-1', 'Bình nước thể thao', { categoryPath: 'Thể thao' })],
    });
    const run = await executePipeline({ siteCode: 'VN', maxProducts: 3, dailyBudgetCny: 50, triggerMode: 'sandbox', keyword: 'bếp' },
      services, pipelineStore(db));
    expect(run.status).toBe('completed');
    expect(run.summary.outcome).toBe('empty');
    expect(run.keywordSummary).toEqual({
      keyword: 'bếp', mode: 'local_filter', scannedCount: 1, matchedCount: 0, createdCount: 0,
      note: '本次没有找到匹配商品',
    });
    expect((await db.pg.query<{ n: number }>('SELECT count(*)::int AS n FROM products')).rows).toEqual([{ n: 0 }]);
    const mockServices = registry((await db.configs()).map(row => clientConfig(row, db.vault))).services;
    const nativeEmpty = await executePipeline({ siteCode: 'VN', maxProducts: 7, dailyBudgetCny: 50,
      triggerMode: 'sandbox', keyword: '不存在的关键词' }, mockServices, pipelineStore(db));
    expect(nativeEmpty.status).toBe('completed');
    expect(nativeEmpty.keywordSummary).toMatchObject({
      keyword: '不存在的关键词', mode: 'native', scannedCount: 0, matchedCount: 0, createdCount: 0,
      note: '本次没有找到匹配商品',
    });
    expect((await db.pg.query<{ n: number }>('SELECT count(*)::int AS n FROM products')).rows).toEqual([{ n: 0 }]);
  } finally { await db.close(); }
}, 30000);

test('R14 live upstream failure fails explicitly without live to mock fallback', async () => {
  class FailingSelection extends SelectionProvider {
    constructor() { super(liveConfig('selection_fastmoss')); }
    protected async request(): Promise<unknown> { throw new ProviderError('upstream'); }
  }
  const mock = new SelectionProvider({ ...liveConfig('selection_echotik'), mode: 'mock' });
  const chain = new SelectionProviders([new FailingSelection(), mock]);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    await expect(chain.call(1, 'VN', 'bếp')).rejects.toMatchObject({ kind: 'upstream' });
  } finally { warn.mockRestore(); }
  const db = await openDatabase('memory://');
  try {
    const services = stubServices({
      supportsNativeKeywordSearch: () => false,
      signals: async () => { throw new ProviderError('upstream'); },
    });
    const run = await executePipeline({ siteCode: 'VN', maxProducts: 3, dailyBudgetCny: 50, triggerMode: 'auto', keyword: 'bếp' },
      services, pipelineStore(db));
    expect(run.status).toBe('failed');
    expect(run.summary).toMatchObject({ outcome: 'failed', runFailed: true, failedStep: 'signal' });
    expect(run.steps[0]?.message).toContain('正式选品渠道暂时不可用');
    expect(run.keywordSummary).toMatchObject({ keyword: 'bếp', matchedCount: 0, createdCount: 0 });
    expect((await db.pg.query<{ n: number }>('SELECT count(*)::int AS n FROM products')).rows).toEqual([{ n: 0 }]);
  } finally { await db.close(); }
}, 30000);

test('R14 sourcing receives candidate real title, never replaced by the user keyword', async () => {
  class CaptureTmapi extends SourcingProvider {
    capturedKeyword: string | null = null;
    protected async request(url: string) {
      this.capturedKeyword = new URL(url).searchParams.get('keyword');
      return [{ offerId: '9', supplierName: '义乌厂', title: 'Kệ bếp inox', price: '5.00' }];
    }
  }
  const realTitle = 'Kệ bếp inox 2 tầng';
  const provider = new CaptureTmapi({ ...liveConfig('sourcing_tmapi'), baseUrl: 'https://api.example.org' });
  const offers = await provider.call(signal('R14-SRC-1', realTitle));
  expect(offers).toHaveLength(1);
  expect(provider.capturedKeyword).toBe(realTitle);
  expect(provider.capturedKeyword).not.toBe('bếp');
  const db = await openDatabase('memory://');
  try {
    const titles: string[] = [];
    const services = stubServices({
      supportsNativeKeywordSearch: () => false,
      signals: async () => [signal('R14-SRC-2', realTitle, { categoryPath: 'Nhà bếp' })],
      quotes: async item => { titles.push(item.title); return threeQuotes(); },
    });
    const run = await executePipeline({ siteCode: 'VN', maxProducts: 1, dailyBudgetCny: 50, triggerMode: 'sandbox', keyword: 'bếp' },
      services, pipelineStore(db));
    expect(run.summary.sourced).toBe(1);
    expect(titles).toEqual([realTitle]);
  } finally { await db.close(); }
}, 30000);

test('R14 archive/dedupe isolation, multi-site lookup, shared selection lock and schedule isolation', async () => {
  const db = await openDatabase('memory://');
  try {
    const shared = (siteCode: 'VN' | 'TH'): Signal => ({
      ...signal('R14-SHARED-1', 'Kệ bếp inox', { categoryPath: 'Nhà bếp' }),
      price: siteCode === 'TH' ? 199 : 199000,
    });
    const services = (siteCode: 'VN' | 'TH') => stubServices({
      supportsNativeKeywordSearch: () => false,
      signals: async () => [shared(siteCode)],
    });
    const vnRun = await executePipeline({ siteCode: 'VN', maxProducts: 1, dailyBudgetCny: 50, triggerMode: 'sandbox', keyword: 'bếp' },
      services('VN'), pipelineStore(db));
    const thRun = await executePipeline({ siteCode: 'TH', maxProducts: 1, dailyBudgetCny: 50, triggerMode: 'sandbox', keyword: 'bếp' },
      services('TH'), pipelineStore(db));
    expect(vnRun.paramsSnapshot.keyword).toBe('bếp');
    expect(thRun.paramsSnapshot.keyword).toBe('bếp');
    const before = (await db.pg.query<{ id: string; source_site_code: string; source_product_id: string }>(
      'SELECT id::text AS id, source_site_code, source_product_id FROM products ORDER BY id')).rows;
    expect(before.map(row => [row.source_site_code, row.source_product_id])).toEqual([
      ['VN', 'R14-SHARED-1'], ['TH', 'R14-SHARED-1'],
    ]);
    const vnId = BigInt(before[0]!.id);
    await archiveProduct(db, vnId, 'R14 regression');
    expect((await productDetail(db, vnId))?.status).toBe('archived');
    const archivedRun = await executePipeline({ siteCode: 'VN', maxProducts: 1, dailyBudgetCny: 50, triggerMode: 'sandbox', keyword: 'bếp' },
      services('VN'), pipelineStore(db));
    expect(archivedRun.keywordSummary).toEqual({
      keyword: 'bếp', mode: 'local_filter', scannedCount: 1, matchedCount: 1, createdCount: 0,
      note: '仅在本次获取的 1 个商品中筛选出 1 个匹配商品',
    });
    const after = (await db.pg.query<{ n: number }>('SELECT count(*)::int AS n FROM products')).rows;
    expect(after).toEqual([{ n: 2 }]);
    expect((await productDetail(db, vnId))?.status).toBe('archived');
    // The manual keyword run and scheduled runs share selection:<siteCode> mutual exclusion.
    const manual = await acquireSelectionGuard(db, { siteCode: 'VN', ownerId: 'api:r14-test' });
    expect(manual.acquired).toBe(true);
    if (!manual.acquired) throw new Error('manual guard not acquired');
    const leases = (await db.pg.query<{ lease_key: string; slot_kind: string }>(
      "SELECT lease_key, slot_kind FROM job_leases WHERE slot_kind='selection'")).rows;
    expect(leases.map(row => row.lease_key)).toContain('selection:VN');
    const runner = { run: vi.fn(async () => ({ id: 'sched-run' })) };
    const runtime = createSelectionQueueRuntime({ store: db, runner, disableBullmq: true, redisUrl: null });
    try {
      const skipped = await runtime.runScheduled('manual', 'VN');
      expect(skipped).toEqual({ skipped: true });
      expect(runner.run).not.toHaveBeenCalled();
    } finally { await runtime.close(); }
    await manual.handle.release();
    const runtime2 = createSelectionQueueRuntime({
      store: db, disableBullmq: true, redisUrl: null,
      runner: { run: async job => { expect(job).not.toHaveProperty('keyword'); return { id: 'sched-run-2' }; } },
    });
    try {
      const scheduled = await runtime2.runScheduled('manual', 'VN');
      expect(scheduled).toEqual({ skipped: false, runId: 'sched-run-2' });
    } finally { await runtime2.close(); }
    const spec = buildScheduleJobSpec({
      siteCode: 'VN', cronExpr: '0 3 * * *', timezone: 'Asia/Shanghai', maxProducts: 5,
      dailyBudgetCny: 20, triggerMode: 'auto',
    } as Parameters<typeof buildScheduleJobSpec>[0]);
    expect(spec.job.data).not.toHaveProperty('keyword');
  } finally { await db.close(); }
}, 30000);

interface ApiCall { method?: string; body?: unknown; cookie?: string; headers?: Record<string, string> }
async function startAuthApi() {
  const store = await openDatabase('memory://', createVault(randomBytes(32).toString('hex')));
  const api = createApi(store, new GeneratedAssets(), { authRequired: true });
  const port = await listenLoopback(api.server);
  const base = 'http://127.0.0.1:' + port;
  const csrf = new Map<string, string>();
  async function request(path: string, call: ApiCall = {}) {
    const headers: Record<string, string> = { ...(call.headers ?? {}) };
    if (call.cookie) headers.Cookie = call.cookie;
    if (call.body !== undefined) headers['Content-Type'] = 'application/json';
    if (call.cookie && call.method && call.method !== 'GET') {
      const token = csrf.get(call.cookie);
      if (token) headers['X-CSRF-Token'] = token;
    }
    const res = await fetch(base + path, {
      method: call.method ?? 'GET', headers,
      body: call.body === undefined ? undefined : JSON.stringify(call.body),
    });
    const text = await res.text();
    let body: any = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = text; }
    const setCookie = typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()[0] ?? null : res.headers.get('set-cookie');
    const cookie = /selection_session=([^;]+)/.exec(setCookie ?? '')?.[0] ?? null;
    if (cookie && body && typeof body.csrfToken === 'string') csrf.set(cookie, body.csrfToken);
    return { status: res.status, body, cookie };
  }
  return { store, request, close: () => api.close() };
}

test('R14 API contracts: keywordSummary, invalid_keyword 400, paramsSnapshot, viewer 403', async () => {
  const { request, close } = await startAuthApi();
  try {
    const setup = await request('/api/auth/setup', { method: 'POST', body: {
      username: 'boss', displayName: '管理员', password: 'Boss-Pass-2026',
    } });
    expect(setup.status).toBe(201);
    const admin = setup.cookie!;
    const created = await request('/api/users', { method: 'POST', cookie: admin, body: {
      username: 'view1', displayName: '只读账号', password: 'View-Pass-2026', role: 'viewer',
    } });
    expect(created.status).toBe(201);
    const runRes = await request('/api/selection/run', { method: 'POST', cookie: admin, body: {
      siteCode: 'VN', maxProducts: 5, triggerMode: 'sandbox', keyword: '  Kệ   bếp  ',
    } });
    expect(runRes.status).toBe(201);
    const summary: KeywordSummary = {
      keyword: 'Kệ bếp', mode: 'native', scannedCount: 2, matchedCount: 2, createdCount: 2,
      note: '已按关键词搜索，匹配 2 个商品',
    };
    expect(runRes.body.keywordSummary).toEqual(summary);
    expect(runRes.body.run.keywordSummary).toEqual(summary);
    expect(runRes.body.run.paramsSnapshot.keyword).toBe('Kệ bếp');
    const listed = await request('/api/selection/runs', { cookie: admin });
    expect(listed.status).toBe(200);
    expect(listed.body.items[0].keywordSummary).toEqual(summary);
    expect(listed.body.items[0].paramsSnapshot.keyword).toBe('Kệ bếp');
    const single = await request('/api/selection/runs/' + runRes.body.run.id, { cookie: admin });
    expect(single.status).toBe(200);
    expect(single.body.run.keywordSummary).toEqual(summary);
    for (const path of ['/api/selection/run', '/api/pipeline/runs', '/api/runs']) {
      const invalidCases: unknown[] = [42, {}, ['x'], 'bad\u0001keyword', 'a'.repeat(101)];
      for (const keyword of invalidCases) {
        const res = await request(path, { method: 'POST', cookie: admin,
          body: { siteCode: 'VN', triggerMode: 'sandbox', keyword } });
        expect(res.status, path + ' ' + JSON.stringify(keyword)).toBe(400);
        expect(res.body.error).toBe('invalid_keyword');
        expect(typeof res.body.message).toBe('string');
      }
    }
    const login = await request('/api/auth/login', { method: 'POST', body: {
      username: 'view1', password: 'View-Pass-2026',
    } });
    expect(login.status).toBe(200);
    const viewer = login.cookie!;
    const denied = await request('/api/selection/run', { method: 'POST', cookie: viewer, body: {
      siteCode: 'VN', triggerMode: 'sandbox', keyword: 'bếp',
    } });
    expect(denied.status).toBe(403);
    expect(denied.body).toEqual({ error: 'forbidden', message: '当前只读账号无权执行此操作' });
  } finally { await close(); }
}, 60000);
