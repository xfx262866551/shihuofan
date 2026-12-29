import { randomUUID } from 'node:crypto';
import { applyBudget, type BudgetDatabase } from './budget.js';
import { decimal } from './decimal.js';
import { imageClaims, requiredSlots, type ClaimEvidence, type ComplianceCheck,
  type GeneratedImageQaItem, type GeneratedImageQaResult } from './evidence.js';
import { slotPrompt } from './image-slots.js';
import { keywordSummaryNote, matchesSelectionKeyword, normalizeSelectionKeyword, MAX_KEYWORD_SCAN_CANDIDATES,
  MAX_KEYWORD_SCAN_PAGES, type KeywordMode, type KeywordSummary } from './keyword.js';
import { evaluateProfit, profitConfidence, sandboxRules, type FeeRule,
  type ProfitEvaluation } from './profit-gate.js';
import { assertEnabledSite, DEFAULT_SITE_CODE, type EnabledSiteCode, type SiteCode, type SiteConfig } from './sites.js';

export interface Signal {
  sourceProvider: string;
  sourceProductId: string;
  siteCode?: SiteCode;
  title: string;
  titleZh?: string;
  coverUrl: string;
  // Ordered fallback cover URLs from the same source row (for hosts that block hotlinking).
  coverCandidates?: string[];
  categoryPath: string;
  price: number;
  unitsSold: number;
  cargoType: 'general' | 'battery' | 'liquid' | 'magnetic' | 'powder' | 'restricted';
  brand?: string;
  tags?: string[];
}
// Raw upstream pagination metadata attached by providers (non-enumerable) so scan exhaustion is
// decided from upstream rows rather than post-validation normalized rows.
export const UPSTREAM_ROWS = Symbol.for('selection.upstreamRows');
export interface UpstreamRowsMeta { rawRowCount: number }
export function tagUpstreamRows<T extends Signal[]>(items: T, meta: UpstreamRowsMeta): T {
  Object.defineProperty(items, UPSTREAM_ROWS, { value: meta, enumerable: false, configurable: true });
  return items;
}
export function upstreamRowCount(items: readonly Signal[]): number {
  const meta = (items as unknown as Record<symbol, UpstreamRowsMeta | undefined>)[UPSTREAM_ROWS];
  return meta && Number.isFinite(meta.rawRowCount) && meta.rawRowCount >= 0 ? meta.rawRowCount : items.length;
}
export interface Quote {
  provider: '1688_official_ak' | 'tmapi' | 'apify_image' | 'manual';
  supplierName: string;
  title?: string;
  spec?: string;
  moq?: number;
  offerId: string;
  detailUrl: string;
  unitPriceCny: string;
  domesticShippingCny: string;
  declaredWeightKg: string;
  lengthCm: string;
  widthCm: string;
  heightCm: string;
  isPrimary: boolean;
  rankInProduct: number;
  estimatedParcel?: boolean;
  sandbox?: boolean;
  matchStatus?: QuoteMatchStatus;
  matchReason?: string;
}
export type QuoteMatchStatus = 'match' | 'uncertain' | 'mismatch';
export interface QuoteMatch { status: QuoteMatchStatus; reason: string }
export interface Copy {
  titleVi: string;
  titleZh: string;
  descriptionVi: string;
  score: number;
  recommendation: string;
  claimEvidence: ClaimEvidence[];
}
export interface Media {
  status: 'ready';
  assetKind: 'set_image' | 'fission' | 'stitched_review';
  slot: string;
  locale: string;
  prompt: string;
  storageUrl: string;
  ledgerKey?: string;
  complianceChecks?: ComplianceCheck[];
}
export interface Fx { rate: string; source: string; verified: boolean }
export function verifiedFxSource(source: string | null | undefined) {
  return source === 'fx_auto' || source === 'manual';
}
// 五站统一 7 天新鲜度（UTC 日历日），读写共用同一窗口。
export const FX_FRESHNESS_DAYS = 7;
export function isVerifiedFx(rate: Pick<Fx, 'source'> & { verified?: boolean }) {
  if (rate.verified === false) return false;
  if (verifiedFxSource(rate.source)) return true;
  if (rate.source === 'manual_unverified' || (typeof rate.source === 'string' && rate.source.startsWith('mock'))) return false;
  return rate.verified === true;
}
export function complianceBlocked(item: { status: string; cargoType: string; riskFlags: readonly string[] }) {
  return item.cargoType !== 'general' || ['compliance_blocked','visual_duped'].includes(item.status)
    || item.riskFlags.some(flag => ['sensitive_cargo','brand_blacklist','vision_rejected','image_unchecked',
      'compliance_failed','dedupe_failed','visual_duplicate'].includes(flag));
}

export function usablePrimary(q: Pick<Quote, 'isPrimary' | 'matchStatus'> | undefined) {
  return !!q?.isPrimary && (q.matchStatus == null || q.matchStatus === 'match');
}

export function evaluateQuote(price: number, q: Quote, rate: Fx, rules: FeeRule[], siteCode: SiteCode = DEFAULT_SITE_CODE,
  options: { feeTier?: 'non_mall' | 'mall'; provisional?: boolean } = {}) {
  const site = assertEnabledSite(siteCode);
  return evaluateProfit({
    currency: site.currency, salePrice: String(price), fxToCny: rate.rate,
    fxStatus: isVerifiedFx(rate) ? 'verified' : 'unverified', estimatedParcel: q.estimatedParcel,
    purchaseCny: q.unitPriceCny, domesticShippingCny: q.domesticShippingCny,
    feeTier: options.feeTier ?? 'non_mall', provisional: options.provisional !== false,
    rules: q.sandbox ? sandboxRules(rules) : rules, parcel: { weightSource: 'declared_x_buffer', declaredWeightKg: q.declaredWeightKg,
      lengthCm: q.lengthCm, widthCm: q.widthCm, heightCm: q.heightCm,
      volumetricDivisor: site.defaultShipping.volumetricDivisor, weightRounding: site.defaultShipping.weightRounding },
  });
}

export interface Candidate extends Signal {
  status: 'discovered' | 'visual_duped' | 'compliance_blocked' | 'sourced' | 'evaluated' | 'ready' | 'rule_rejected';
  embedding?: number[];
  duplicateOf?: string;
  riskFlags: string[];
  quotes: Quote[];
  evaluation?: ProfitEvaluation;
  reviewReason?: string;
  profitConfidence?: 'decidable' | 'confirmed_loss' | 'needs_data';
  missingDataReasons?: string[];
  copy?: Copy;
  mediaAssets: Media[];
  feishuSynced: boolean;
}
export interface PipelineServices {
  dayLimitCny?: number;
  formal?: boolean;
  fingerprint?(item: Signal): Promise<number[]>;
  signals(limit: number, siteCode?: SiteCode, keyword?: string, page?: number): Promise<Signal[]>;
  supportsNativeKeywordSearch?(siteCode?: SiteCode): boolean;
  embed(item: Signal): Promise<number[]>;
  embeddingModel: string;
  blacklist: string[];
  review(item: Signal, onImageUnavailable?: () => void): Promise<boolean>;
  // 最近一次预审的简短中文拒绝原因（可选，服务商未提供时用中文兜底）。
  reviewReason?(): string | undefined;
  quotes(item: Signal, siteCode?: SiteCode): Promise<Quote[]>;
  // 先验同款再比价：可选；返回 null 表示当前不具备同款核验能力，按旧行为直接比价。
  matchQuote?(item: Signal, quote: Quote): Promise<QuoteMatch | null>;
  fx(siteCode?: SiteCode): Promise<Fx>;
  copy(item: Signal, quote: Quote, siteCode?: SiteCode): Promise<Copy>;
  cutout(item: Signal): Promise<string>;
  image(prompt: string, cutout: string, slot: string, siteCode?: SiteCode, referenceUrl?: string): Promise<string>;
  // Formal-mode generated-image visual QA (one batch call per set, or one call per regenerated slot).
  generatedImageQa?(images: readonly GeneratedImageQaItem[],
    options?: { source?: ComplianceCheck['source'] }): Promise<GeneratedImageQaResult>;
  imageFallback?(cutout: string, slot: string): string;
  composeMedia?(storageUrl: string, overlay: { sellingPoint?: string; dimensions?: string; locale?: string }): Promise<string | undefined>;
  // 四宫格拼图只作额外复核资产，不改变 6 图计数。
  composeGrid?(storageUrls: readonly string[]): Promise<string | undefined>;
  notify(text: string): Promise<boolean>;
  live: Record<'sourcing' | 'fx' | 'notify', boolean>;
  costs: Record<string, string>;
}
export interface PipelineStore {
  budget: BudgetDatabase;
  remaining(dailyCapCny: number): Promise<number>;
  // Provider mode from the saved configuration; absent means treat every paid step as live.
  providerLive?(): Promise<Record<string, boolean>>;
  lookup(signal: Signal, siteCode?: SiteCode): Promise<'new' | 'skip' | Candidate>;
  nearest(vector: number[], model: string, signal: Signal, siteCode?: SiteCode): Promise<string | undefined>;
  rules(fx?: Fx, category?: string, siteCode?: SiteCode, listingTier?: string): Promise<FeeRule[]>;
  save(run: PipelineRunView, products: Candidate[], model: string, fx?: Fx): Promise<void>;
}
export interface RunParams {
  siteCode?: EnabledSiteCode;
  maxProducts: number;
  dailyBudgetCny: number;
  triggerMode: 'auto' | 'sandbox';
  keyword?: string;
}
function stageLabels(site: SiteConfig) {
  const country = site.name.replace(/站$/, '');
  return {
    signal: country + '选品信号', dedupe: '主图去重', compliance: '敏感货与视觉预审',
    sourcing: '1688 找货比价', fx_profit: '汇率与利润闸门', evidence_media: '卖点证据与' + site.languageName + '套图',
    feishu_sync: '飞书单向同步',
  } as const;
}
type StageLabels = ReturnType<typeof stageLabels>;
type Step = keyof StageLabels;
function failureReason(error: unknown) {
  const reasons: Record<string,string> = {
    disabled:'没有启用可用的正式渠道', config:'请核对渠道配置', auth:'请核对渠道授权',
    rate_limit:'请求过于频繁', network:'网络异常', timeout:'渠道响应超时', upstream:'服务商返回异常',
    invalid_response:'没有可用的返回数据', validation:'请求参数或商品图片不可用',
  };
  const kind = error instanceof Error && 'kind' in error ? String(error.kind) : '';
  return Object.hasOwn(reasons,kind) ? reasons[kind] : '请核对商品和渠道设置';
}
type StageStatus = 'completed' | 'failed' | 'skipped' | 'warning';
export interface PipelineRunView {
  id: string;
  siteCode: SiteCode;
  status: 'running' | 'completed' | 'failed';
  startedAt: string;
  finishedAt: string | null;
  paramsSnapshot: RunParams;
  keywordSummary: KeywordSummary;
  summary: {
    fetched: number; duplicates: number; complianceBlocked: number; sourced: number;
    evaluated: number; warned: number; blocked: number; ready: number; mediaAssets: number;
    feishuSynced: number; budgetBlocked: number;
    readyCount: number; failedCount: number; blockedCount: number;
    runFailed: boolean; failedStep: string | null; failedStepLabel: string | null;
    failedItemCount: number; missingDataCount: number; rejectedCount: number;
    outcome: 'failed' | 'needs_data' | 'partial' | 'empty' | 'ok';
  };
  steps: { key: Step; label: string; status: StageStatus; count: number; message: string; durationMs: number }[];
  logs: { ts: string; level: 'info' | 'warn' | 'error'; step: Step; message: string }[];
}

// Also used to project Chinese titles for earlier sandbox rows without changing their snapshots.
const demoTitles: Record<string, string> = {
  'VN-DEMO-1': '双层厨房置物架', 'VN-DEMO-2': '实用双层厨房收纳架',
  'VN-DEMO-3': '锂电池充电宝', 'VN-DEMO-4': '布艺单肩包', 'VN-DEMO-5': '耐克运动水壶',
  'VN-DEMO-6': '带标志的文具盒', 'VN-DEMO-7': '可折叠洗衣篮',
};
export function demoTitleZh(id: string) {
  if (Object.hasOwn(demoTitles, id)) return demoTitles[id];
  const match = /^[A-Z]{2}-DEMO-([1-7])$/.exec(id);
  return match ? demoTitles['VN-DEMO-' + match[1]] : undefined;
}

export const mediaSlots = [...requiredSlots,
  'main_1', 'main_2', 'main_3', 'main_4', 'main_5'] as const;
export const budgetBucket = 'selection';
const sourcingLabels: Record<string, string> = {
  '1688_official_ak': '1688 官方接口', tmapi: '1688 第三方找货', apify_image: 'Apify',
  apify_keyword: 'Apify', manual: '人工报价', csv_import: '导入报价',
};
const fxLabels: Record<string, string> = {
  fx_auto: '实时汇率', mock: '演示汇率', mock_fallback: '备用演示汇率',
  manual: '手动汇率', manual_unverified: '手动未核实汇率',
};
const now = () => new Date().toISOString();

export function cosine(a: number[], b: number[]) {
  if (a.length !== b.length || !a.length) throw new Error('向量维度不一致');
  const dot = (x: number[], y: number[]) => x.reduce((sum, v, i) => sum + v * y[i]!, 0);
  const norm = Math.sqrt(dot(a, a) * dot(b, b));
  if (!norm || !Number.isFinite(norm)) throw new Error('无效向量');
  return dot(a, b) / norm;
}

class BudgetExceeded extends Error {}

export async function executePipeline(params: RunParams, services: PipelineServices, store: PipelineStore,
  progress?: (run: PipelineRunView) => void) {
  const site = assertEnabledSite(params.siteCode ?? DEFAULT_SITE_CODE);
  const siteCode = site.code as EnabledSiteCode;
  const keyword = normalizeSelectionKeyword(params.keyword);
  const stages = stageLabels(site);
  const run: PipelineRunView = {
    id: randomUUID(), siteCode, status: 'running', startedAt: now(), finishedAt: null,
    paramsSnapshot: {
      siteCode, maxProducts: params.maxProducts, dailyBudgetCny: params.dailyBudgetCny,
      triggerMode: params.triggerMode, ...(keyword !== undefined ? { keyword } : {}),
    },
    keywordSummary: {
      keyword: keyword ?? null, mode: 'none', scannedCount: 0, matchedCount: 0, createdCount: 0,
      note: keyword === undefined ? keywordSummaryNote('none', null, 0, 0) : '正在执行关键词选品',
    },
    steps: [], logs: [],
    summary: { fetched: 0, duplicates: 0, complianceBlocked: 0, sourced: 0, evaluated: 0, warned: 0,
      blocked: 0, ready: 0, mediaAssets: 0, feishuSynced: 0, budgetBlocked: 0,
      readyCount: 0, failedCount: 0, blockedCount: 0,
      runFailed: false, failedStep: null, failedStepLabel: null,
      failedItemCount: 0, missingDataCount: 0, rejectedCount: 0, outcome: 'empty' },
  };
  const stats = run.summary;
  progress?.(run);
  const items: Candidate[] = [];
  let fx: Fx | undefined;
  let current: Step = 'signal';
  const sandbox = params.triggerMode === 'sandbox';
  let providerModes: Record<string, boolean> | undefined;
  const log = (message: string, level: 'info' | 'warn' | 'error' = 'info') =>
    run.logs.push({ ts: now(), level, step: current, message });

  async function providerIsLive(provider: string) {
    if (sandbox) return false;
    if (!store.providerLive) return true;
    providerModes ??= await store.providerLive();
    return providerModes[provider] === true;
  }

  const dayLimit = services.dayLimitCny ?? params.dailyBudgetCny;
  let roundSpent = 0;
  let lastLedgerKey: string | undefined;
  const definitePrecharge = new Set(['rate_limit', 'validation', 'config', 'auth']);
  const errorKind = (error: unknown) => error instanceof Error && 'kind' in error
    ? String((error as { kind?: unknown }).kind ?? '') : '';
  async function holdUncertain(key: { bucket: string; key: string }, reason: string) {
    try {
      const status = await applyBudget(store.budget, { ...key, type: 'uncertain_settle', reason });
      if (status !== 'settled') log('预占未转为未决结算，请核对台账 ' + key.key, 'error');
    } catch {
      log('未决结算写入异常，预占保留待核对 ' + key.key, 'error');
    }
  }
  async function paid<T>(provider: string, operation: string, work: () => Promise<T>) {
    lastLedgerKey = undefined;
    // Demo runs and mock providers never touch the formal budget ledger.
    if (!await providerIsLive(provider)) return work();
    const maxCny = services.costs[provider]!;
    const micros = Math.round(Number(maxCny) * 1e6);
    if (roundSpent + micros > Math.round(params.dailyBudgetCny * 1e6)) throw new BudgetExceeded();
    const key = { bucket: budgetBucket, key: run.id + ':' + randomUUID() };
    if (await applyBudget(store.budget, { ...key, type: 'reserve', provider, operation, maxCny, dailyCapCny: String(dayLimit) }) !== 'reserved') {
      throw new BudgetExceeded();
    }
    let workSucceeded = false;
    try {
      const result = await work();
      workSucceeded = true;
      try {
        const status = await applyBudget(store.budget, { ...key, type: 'settle', units: '1',
          currency: 'CNY', costAmount: maxCny, fxToCny: '1' });
        if (status !== 'settled') throw new Error('预算待核对');
      } catch (error) {
        // 已完成的付费工作绝不释放额度：保守记为未决结算，后续重试需另占额度。
        await holdUncertain(key, 'settle_failed');
        roundSpent += micros;
        log(provider + ' 预算结算失败，已记为未决结算(uncertainSettled) ' + key.key, 'error');
        throw error;
      }
      roundSpent += micros;
      lastLedgerKey = key.key;
      return result;
    } catch (error) {
      if (workSucceeded) throw error;
      const kind = errorKind(error);
      if (definitePrecharge.has(kind)) {
        try {
          const result = await applyBudget(store.budget, { ...key, type: 'release' });
          if (result !== 'released') log('预占未释放，请核对台账 ' + key.key, 'error');
        } catch {
          log('预占释放异常，请核对台账 ' + key.key, 'error');
        }
      } else {
        // 超时/上游/网络及未知错误可能已产生费用，保守转为未决结算，绝不释放。
        await holdUncertain(key, kind || 'uncertain');
        roundSpent += micros;
        log(provider + ' 调用结果不确定（' + (kind || 'unknown') + '），已记为未决结算(uncertainSettled) ' + key.key, 'error');
      }
      throw error;
    }
  }

  async function noBalance(service: keyof PipelineServices['live']) {
    if (sandbox) return false;
    return services.live[service] && (roundSpent >= Math.round(params.dailyBudgetCny * 1e6)
      || await store.remaining(dayLimit) <= 0);
  }

  async function each(status: Candidate['status'], action: (item: Candidate) => Promise<void>) {
    for (const item of items.filter(i => i.status === status && !i.riskFlags.includes('blocked_budget'))) {
      try {
        await action(item);
      } catch (err) {
        if (err instanceof BudgetExceeded) {
          item.riskFlags.push('blocked_budget');
          stats.budgetBlocked++;
          log('预算熔断，已停止该商品的付费调用', 'warn');
        } else {
          item.riskFlags.push(current + '_failed');
          if (current === 'dedupe' || current === 'compliance') item.status = 'rule_rejected';
          log(stages[current] + '失败，' + failureReason(err) + '，已停止该商品的后续处理', 'error');
        }
      }
    }
  }
  const actions: Record<Step, () => Promise<[number, string]>> = {
    async signal() {
      let mode: KeywordMode = 'none';
      let scannedCount = 0;
      let matchedCount = 0;
      let matched: Signal[];
      if (keyword === undefined) {
        const signals = await services.signals(params.maxProducts, siteCode);
        scannedCount = signals.length;
        matched = signals.slice(0, params.maxProducts);
        matchedCount = matched.length;
      } else if (services.supportsNativeKeywordSearch?.(siteCode) === true) {
        mode = 'native';
        const signals = await services.signals(params.maxProducts, siteCode, keyword);
        scannedCount = signals.length;
        matched = signals.slice(0, params.maxProducts);
        matchedCount = matched.length;
      } else {
        mode = 'local_filter';
        const pageLimit = Math.max(1, Math.min(params.maxProducts, 20, MAX_KEYWORD_SCAN_CANDIDATES));
        const seen = new Set<string>();
        const scanned: Signal[] = [];
        for (let page = 1; page <= MAX_KEYWORD_SCAN_PAGES && scanned.length < MAX_KEYWORD_SCAN_CANDIDATES; page++) {
          const batch = await services.signals(pageLimit, siteCode, undefined, page);
          if (!Array.isArray(batch) || !batch.length) break;
          let added = 0;
          for (const signal of batch) {
            if (scanned.length >= MAX_KEYWORD_SCAN_CANDIDATES) break;
            const key = signal.sourceProvider + ':' + signal.sourceProductId;
            if (seen.has(key)) continue;
            seen.add(key);
            scanned.push(signal);
            added++;
          }
          if (upstreamRowCount(batch) < pageLimit || added === 0) break;
        }
        scannedCount = scanned.length;
        const localMatches = scanned.filter(signal => matchesSelectionKeyword(keyword, {
          title: signal.title, titleZh: signal.titleZh, categoryPath: signal.categoryPath, tags: signal.tags,
        }));
        matchedCount = localMatches.length;
        matched = localMatches.slice(0, params.maxProducts);
      }
      let createdCount = 0;
      for (const signal of matched) {
        if (items.some(i => i.sourceProductId === signal.sourceProductId)) continue;
        const scoped: Signal = { ...signal, siteCode };
        const previous = await store.lookup(scoped, siteCode);
        if (previous === 'skip') continue;
        if (previous === 'new') createdCount++;
        items.push(previous === 'new' ? { ...scoped, status: 'discovered', riskFlags: [], quotes: [],
          mediaAssets: [], feishuSynced: false } : previous);
      }
      stats.fetched = items.length;
      run.keywordSummary = {
        keyword: keyword ?? null, mode, scannedCount, matchedCount, createdCount,
        note: keywordSummaryNote(mode, keyword ?? null, scannedCount, matchedCount),
      };
      if (!items.length && keyword !== undefined) return [0, run.keywordSummary.note];
      return [items.length, `${matched[0]?.sourceProvider ?? site.code} 新增或续跑 ${items.length} 款`];
    },
    async dedupe() {
      await each('discovered', async item => {
        const vector = services.fingerprint ? await services.fingerprint(item).catch(() => undefined)
          : await paid('embedding_image', 'embed', () => services.embed(item));
        if (!vector) {
          item.riskFlags.push('image_unchecked');
          log('原图不可用，已跳过去重，需人工检查', 'warn');
          return;
        }
        cosine(vector, vector);
        const duplicate = items.find(i => i !== item && i.embedding && !i.duplicateOf &&
          cosine(vector, i.embedding) >= (services.fingerprint ? 0.999999 : 0.95));
        item.embedding = vector;
        item.duplicateOf = duplicate?.sourceProductId ?? await store.nearest(vector, services.embeddingModel, item, siteCode);
        if (item.duplicateOf) {
          item.status = 'visual_duped';
          item.riskFlags.push('visual_duplicate');
          stats.duplicates++;
        }
      });
      return [stats.duplicates, `拦截 ${stats.duplicates} 款相似图片`];
    },
    async compliance() {
      await each('discovered', async item => {
        const text = (item.title + ' ' + (item.brand ?? '')).toLowerCase();
        if (item.cargoType !== 'general' || /pin lithium|nước hoa|battery|锂电|液体|แบตเตอรี่|น้ำหอม|bateri|minyak wangi|perfume|liquid/.test(text)) item.riskFlags.push('sensitive_cargo');
        if (services.blacklist.some(b => b && text.includes(b.toLowerCase()))) item.riskFlags.push('brand_blacklist');
        if (!item.riskFlags.some(f => f === 'sensitive_cargo' || f === 'brand_blacklist')) {
          const safe = await paid('vision_review', 'vision', () => services.review(item, () => {
            if (!item.riskFlags.includes('image_unchecked')) item.riskFlags.push('image_unchecked');
          }));
          if (item.riskFlags.includes('image_unchecked')) {
            item.riskFlags.push('compliance_failed');
            item.status = 'rule_rejected';
            log('图片未核实，已停止找货和算账，请换图后重试', 'warn');
            return;
          }
          if (!safe) {
            item.riskFlags.push('vision_rejected');
            item.reviewReason = (services.reviewReason?.() ?? '').trim().slice(0, 30) || '视觉预审判定不适合上架';
          }
        }
        if (item.riskFlags.some(f => ['sensitive_cargo','brand_blacklist','vision_rejected'].includes(f))) {
          item.status = 'compliance_blocked';
          stats.complianceBlocked++;
        }
      });
      return [stats.complianceBlocked, `合规拦截 ${stats.complianceBlocked} 款`];
    },
    async sourcing() {
      await each('discovered', async item => {
        if (await noBalance('sourcing')) throw new BudgetExceeded();
        const offers = await services.quotes(item, siteCode);
        if (!offers.length || offers.length > 3 || !offers[0]?.isPrimary || (services.formal && offers.some(q => q.sandbox))) throw new Error();
        if (services.formal) item.riskFlags.push('verify_quote');
        if (offers.length < 3) log('只找到 ' + offers.length + ' 家有效货源，已保留供核对', 'warn');
        // 先验同款、再比价：同款候选才参与主选，错配候选直接排除。
        let picked: Quote[] = offers;
        if (services.matchQuote) {
          const checked: Quote[] = [];
          let anyChecked = false;
          for (const offer of offers) {
            let verdict: QuoteMatch | null;
            try {
              verdict = await services.matchQuote(item, offer);
            } catch {
              verdict = { status: 'uncertain', reason: '同款核验不可用' };
            }
            if (verdict === null) {
              checked.push(offer);
              continue;
            }
            anyChecked = true;
            const status: QuoteMatchStatus = ['match', 'uncertain', 'mismatch'].includes(verdict.status)
              ? verdict.status : 'uncertain';
            checked.push({ ...offer, matchStatus: status, matchReason: verdict.reason ?? '' });
          }
          if (anyChecked) {
            const matched = checked.filter(q => q.matchStatus === 'match');
            const kept = checked.filter(q => q.matchStatus !== 'mismatch');
            if (!matched.length) {
              // 0 条同款候选：保留报价供人工核对，绝不拿错配价算利润。
              item.quotes = (kept.length ? kept : checked).map((q, i) => ({ ...q, isPrimary: false, rankInProduct: i + 1 }))
                .sort((a, b) => Number(Boolean(a.sandbox)) - Number(Boolean(b.sandbox)));
              if (!item.riskFlags.includes('source_unmatched')) item.riskFlags.push('source_unmatched');
              item.profitConfidence = 'needs_data';
              item.missingDataReasons = [...new Set([...(item.missingDataReasons ?? []), 'source_unmatched'])];
              log('未找到确认同款的货源，已保留 ' + item.quotes.length + ' 条候选报价待人工核对', 'warn');
              return;
            }
            if (checked.some(q => q.matchStatus === 'mismatch')) {
              log('已排除 ' + checked.filter(q => q.matchStatus === 'mismatch').length + ' 条不同款报价', 'warn');
            }
            picked = matched.sort((a, b) => decimal(a.unitPriceCny, 2) + decimal(a.domesticShippingCny, 2)
              < decimal(b.unitPriceCny, 2) + decimal(b.domesticShippingCny, 2) ? -1 : 1)
              .map((q, i) => ({ ...q, isPrimary: !i, rankInProduct: i + 1 }));
          }
        }
        item.quotes = picked;
        if (picked[0]!.estimatedParcel) item.riskFlags.push('estimated_parcel');
        item.status = 'sourced';
        stats.sourced++;
      });
      const sources = [...new Set(items.flatMap(i => i.quotes.map(q => q.sandbox ? '演示数据'
        : sourcingLabels[q.provider] ?? '其他货源')))];
      return [stats.sourced, `${sources.join('、') || '货源'} 新查到 ${stats.sourced} 款，共保留 ${items.reduce((n,i)=>n+i.quotes.length,0)} 条报价`];
    },
    async fx_profit() {
      if (!items.some(i => i.status === 'sourced')) return [0, '无待评估商品'];
      if (await noBalance('fx')) {
        await each('sourced', async () => { throw new BudgetExceeded(); });
        return [0, '预算不足，已跳过实时汇率'];
      }
      const rate = await services.fx(siteCode);
      // 五站统一要求已核实汇率；仅演示跑允许 mock 演示汇率继续试算并保留 fx_unverified 预警。
      if (!isVerifiedFx(rate) && !(sandbox && rate.source.startsWith('mock'))) {
        fx = undefined;
        await each('sourced', async item => {
          if (!item.riskFlags.includes('missing_fx')) item.riskFlags.push('missing_fx');
          item.profitConfidence = 'needs_data';
          item.missingDataReasons = [...new Set([...(item.missingDataReasons ?? []), 'missing_fx'])];
        });
        log('缺少已核实的' + site.currencyName + '汇率，已跳过自动利润结论', 'warn');
        return [0, `${site.currency} → CNY 缺少已核实汇率`];
      }
      fx = rate;
      if (rate.source === 'mock_fallback') log('实时汇率不可用，试算已改用演示汇率', 'warn');
      const byCategory = new Map<string, FeeRule[]>();
      await each('sourced', async item => {
        const q = item.quotes[0]!;
        if (complianceBlocked(item) || item.riskFlags.includes('source_unmatched') || !usablePrimary(q)) {
          // 同款未确认：留空 evaluation，只标注缺口，绝不给出赚钱结论。
          const confidence = profitConfidence({ gateResult: null, missingData: item.riskFlags, riskFlags: item.riskFlags });
          item.profitConfidence = confidence.profitConfidence;
          item.missingDataReasons = confidence.missingDataReasons;
          log('同款未确认，已跳过自动利润结论', 'warn');
          return;
        }
        const rules = byCategory.get(item.categoryPath) ?? await store.rules(rate, item.categoryPath, siteCode);
        byCategory.set(item.categoryPath, rules);
        const evaluation = evaluateQuote(item.price, q, rate, rules, siteCode);
        item.evaluation = evaluation;
        const confidence = profitConfidence({ gateResult: evaluation.gateResult,
          blockingReasons: evaluation.blockingReasons, riskFlags: item.riskFlags });
        item.profitConfidence = confidence.profitConfidence;
        item.missingDataReasons = confidence.missingDataReasons;
        item.status = evaluation.gateResult === 'block' ? 'rule_rejected' : 'evaluated';
        stats.evaluated++;
        if (evaluation.gateResult === 'warn') stats.warned++;
        if (evaluation.gateResult === 'block') stats.blocked++;
      });
      return [stats.evaluated, `${site.currency} → CNY ${rate.rate}（${fxLabels[rate.source] ?? '参考汇率'}），预警 ${stats.warned}，拦截 ${stats.blocked}`];
    },
    async evidence_media() {
      await each('evaluated', async item => {
        const copy = item.copy ?? await paid('llm_primary', 'copy_vi', () => services.copy(item, item.quotes[0]!, siteCode));
        item.copy = copy;
        const claims = imageClaims(copy.claimEvidence);
        if (!claims.length) {
          item.riskFlags.push('missing_evidence');
          log('缺少可验证卖点，停止生图', 'warn');
          return;
        }
        const slots = (services.formal ? mediaSlots.slice(0,6) : mediaSlots)
          .filter(slot => !item.mediaAssets.some(asset => asset.slot === slot));
        const cutout = slots.length ? await paid('image_matting', 'cutout', () => services.cutout(item)) : '';
        const isLocalAsset = (url: string | undefined | null) =>
          !!url && /^\/api\/assets\/[A-Za-z0-9][A-Za-z0-9._-]{0,80}\.(png|jpe?g|webp)$/.test(url);
        // Main-image-first chaining is formal-only: local main asset becomes the reference for the other 5 slots.
        let mainReference: string | undefined = services.formal
          ? item.mediaAssets.find(asset => asset.assetKind === 'set_image' && asset.slot === 'main')?.storageUrl
          : undefined;
        if (!isLocalAsset(mainReference)) mainReference = undefined;
        let mainReferenceReason: string | null = null;
        let mainFailure: unknown;
        let referenceNoteLogged = false;
        let generatedAny = false;
        for (const slot of slots) {
          const prompt = slotPrompt(slot, { claims, locale: site.locale });
          let referenceUrl: string | undefined;
          if (slot !== 'main') {
            if (services.formal && mainReference) {
              referenceUrl = mainReference;
            } else if (!referenceNoteLogged) {
              referenceNoteLogged = true;
              if (!services.formal) {
                log('非正式模式：子图位沿用原图抠图，不做主图链式参考', 'info');
              } else {
                const reason = mainFailure ? '主图生成失败' : mainReferenceReason === 'not_local'
                  ? '主图不是本地资产' : '主图不可用';
                log(reason + '，子图位已回退原图抠图，不做主图链式参考', 'warn');
              }
            }
          }
          let storageUrl: string;
          let imageFailed = false;
          try {
            storageUrl = await paid('image_gen', slot, async () => {
              try { return await services.image(prompt, cutout, slot, siteCode, referenceUrl); }
              catch (error) { imageFailed = true; throw error; }
            });
          } catch (error) {
            // Formal main failure: keep the remaining slots honest with the original cutout (no chaining),
            // then rethrow so the item still fails instead of pretending a full set exists.
            if (slot === 'main' && services.formal && !(error instanceof BudgetExceeded)) {
              mainFailure = error;
              referenceNoteLogged = true;
              log('主图生成失败，后续子图位回退原图抠图，不做主图链式参考', 'warn');
              continue;
            }
            // Only substitute after paid() releases the reservation. Budget and settlement errors propagate.
            if (!imageFailed || !services.imageFallback) throw error;
            storageUrl = services.imageFallback(cutout, slot);
            if (!item.riskFlags.includes('image_fallback')) item.riskFlags.push('image_fallback');
            log(`生图或保存失败，${slot} 已使用占位图，请人工复核`, 'warn');
          }
          const ledgerKey = lastLedgerKey;
          if (slot === 'main' && services.composeMedia) {
            try {
              const point = Array.from((claims[0] ?? copy.titleVi).normalize('NFC').trim()).slice(0, 48).join('');
              const q = item.quotes[0];
              const size = q && !q.estimatedParcel && !services.formal ? `${q.lengthCm}×${q.widthCm}×${q.heightCm} cm` : '';
              const composed = await services.composeMedia(storageUrl, {
                sellingPoint: point || undefined,
                dimensions: size && Array.from(size).length <= 24 ? size : undefined,
                locale: site.locale,
              });
              if (composed) storageUrl = composed;
            } catch {
              log('主图合成失败，已保留原图', 'warn');
            }
          }
          item.mediaAssets.push({ slot, status: 'ready', locale: site.locale, assetKind: slot.startsWith('main_') ? 'fission' : 'set_image',
            prompt, storageUrl, ledgerKey, complianceChecks: [] });
          generatedAny = true;
          if (slot === 'main' && services.formal) {
            if (isLocalAsset(storageUrl)) { mainReference = storageUrl; mainReferenceReason = null; }
            else { mainReference = undefined; mainReferenceReason = 'not_local'; }
          }
          stats.mediaAssets++;
        }
        if (mainFailure) throw mainFailure;
        // 四宫格拼图只是额外复核资产：不进 6 图计数，也不改变各图位的状态。
        if (services.composeGrid) {
          const tiles = ['main', 'scene', 'detail', 'dimensions']
            .map(name => item.mediaAssets.find(asset => asset.assetKind === 'set_image' && asset.slot === name)?.storageUrl)
            .filter((url): url is string => !!url);
          if (tiles.length === 4) {
            try {
              const grid = await services.composeGrid(tiles);
              if (grid) item.mediaAssets.push({ slot: 'review_grid', status: 'ready', locale: site.locale,
                assetKind: 'stitched_review', prompt: slotPrompt('main', { claims, locale: site.locale }) + ' • 4-grid review',
                storageUrl: grid });
            } catch {
              log('四宫格拼图失败，已跳过复核拼图', 'warn');
            }
          }
        }
        // Generated-image vision QA: exactly one batch paid() call per formal item (0.03 CNY).
        // QA is advisory: failures or budget exhaustion write warn/skipped reasons and never auto_pass images.
        if (services.formal && services.generatedImageQa && generatedAny) {
          const setAssets = item.mediaAssets.filter(asset => (asset.assetKind === 'set_image' || asset.assetKind === 'fission')
            && asset.slot && asset.storageUrl);
          const gridAsset = item.mediaAssets.find(asset => asset.assetKind === 'stitched_review'
            && asset.slot === 'review_grid' && asset.storageUrl);
          const mainAsset = setAssets.find(asset => asset.slot === 'main');
          const qaImages: GeneratedImageQaItem[] = gridAsset
            ? [...(mainAsset ? [{ slot: 'main', storageUrl: mainAsset.storageUrl }] : []),
              { slot: 'stitched_review', storageUrl: gridAsset.storageUrl }]
            : setAssets.map(asset => ({ slot: asset.slot, storageUrl: asset.storageUrl }));
          if (qaImages.length) {
            const checkedAt = now();
            try {
              const result = await paid('vision_review', 'media_qa', () =>
                services.generatedImageQa!(qaImages, { source: 'vision_review_batch' }));
              for (const asset of item.mediaAssets) {
                const key = asset.assetKind === 'stitched_review' ? 'stitched_review' : asset.slot;
                const checks = key ? result.slots?.[key] : undefined;
                asset.complianceChecks = checks?.length ? checks : [{
                  code: 'generated_image_qa', status: 'skipped',
                  message: result.reason ?? '视觉质检未返回该图位结论，请人工复核',
                  source: 'vision_review_batch', checkedAt,
                }];
              }
            } catch (error) {
              const message = error instanceof BudgetExceeded
                ? '视觉质检预算不足，已跳过生成图质检，请人工复核'
                : '生成图视觉质检失败（' + failureReason(error) + '），请人工复核';
              log(message, 'warn');
              for (const asset of item.mediaAssets) {
                asset.complianceChecks = [{ code: 'generated_image_qa', status: 'skipped', message,
                  source: 'vision_review_batch', checkedAt }];
              }
            }
          }
        }
        item.status = 'ready';
        stats.ready++;
      });
      return [stats.ready, `${stats.ready} 套${site.languageName}图片，预算拦截 ${stats.budgetBlocked} 款`];
    },
    async feishu_sync() {
      const ready = items.filter(i => i.status === 'ready');
      if (services.formal && (!services.live.notify || !ready.length)) return [0, '本轮未发送飞书消息'];
      const message = [`${site.code} 选品 ${run.id}，待审核 ${ready.length}，预算拦截 ${stats.budgetBlocked}`,
        ...ready.map(i => `${i.copy!.titleVi} · ${i.price} ${site.currency} · ${i.evaluation!.gateResult}`)].join('\n');
      if (await noBalance('notify')) {
        log('预算不足，已跳过实时通知', 'warn');
        return [0, '预算不足'];
      }
      if (!await services.notify(message)) return [0, '飞书未启用'];
      for (const item of ready) item.feishuSynced = true;
      stats.feishuSynced = ready.length;
      return [ready.length, services.live.notify ? `已单向通知 ${ready.length} 款` : '仅模拟通知，未实际发送'];
    },
  };
  for (const key of Object.keys(stages) as Step[]) {
    current = key;
    const start = Date.now();
    const before = run.logs.length;
    let count = 0, message = '上游失败，已跳过';
    let status: StageStatus = 'skipped';
    if (run.status !== 'failed') {
      try {
        [count, message] = await actions[key]();
        status = run.logs.length > before ? 'warning' : 'completed';
        log(message);
      } catch (error) {
        message = key === 'signal' && !sandbox
          ? '正式选品渠道暂时不可用，' + failureReason(error)
          : stages[key] + '失败，' + failureReason(error);
        log(message, 'error');
        run.status = 'failed';
        status = 'failed';
      }
    }
    run.steps.push({ key, label: stages[key], count, status, message, durationMs: Date.now() - start });
    progress?.(run);
  }
  if (run.status === 'running') run.status = 'completed';
  const readyCount = items.filter(i => i.status === 'ready').length;
  const failedCount = items.filter(i => i.status !== 'ready' && (i.riskFlags.includes('blocked_budget')
    || i.riskFlags.includes('missing_evidence') || i.riskFlags.some(flag => flag.endsWith('_failed')))).length;
  const blockedCount = items.filter(i => ['compliance_blocked', 'visual_duped', 'rule_rejected'].includes(i.status)).length;
  stats.readyCount = readyCount;
  stats.failedCount = failedCount;
  stats.blockedCount = blockedCount;
  const failedStep = run.steps.find(step => step.status === 'failed');
  stats.runFailed = run.status === 'failed';
  stats.failedStep = failedStep?.key ?? null;
  stats.failedStepLabel = failedStep?.label ?? null;
  stats.failedItemCount = failedCount;
  stats.rejectedCount = blockedCount;
  // 缺资料待补（同款未确认、费率或汇率缺失）：只统计确实卡在资料上的商品。
  stats.missingDataCount = items.filter(i => i.status !== 'ready'
    && profitConfidence({ gateResult: i.evaluation?.gateResult ?? null,
      blockingReasons: i.evaluation?.blockingReasons, missingData: i.missingDataReasons,
      riskFlags: i.riskFlags }).profitConfidence === 'needs_data').length;
  stats.outcome = run.status === 'failed' ? 'failed'
    : readyCount === 0 && stats.missingDataCount > 0 ? 'needs_data'
    : readyCount === 0 ? 'empty'
    : failedCount > 0 || stats.budgetBlocked > 0 ? 'partial' : 'ok';
  run.finishedAt = now();
  await store.save(run, items, services.embeddingModel, fx);
  return run;
}
