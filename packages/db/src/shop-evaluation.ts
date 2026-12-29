import {
  complianceBlocked, evaluateProfit, evidenceReport, FX_FRESHNESS_DAYS, getSiteConfig, sandboxRules, usablePrimary,
  type FeeRule, type ProfitEvaluation,
} from '@selection/core';
import { readFeeRules, demoProduct, type ProductDetail } from './pipeline-store.js';
import type { Database } from './runtime.js';
import type { ShopView } from './shop-store.js';

export interface EvaluationBlocker { code: string; message: string }
export interface ProvisionalEvaluationSummary {
  evaluationId: number | null;
  version: number | null;
  provisional: boolean;
  feeTier: 'non_mall' | 'mall';
  feeVerified: boolean;
  feeUnverified: boolean;
  fee_unverified: boolean;
  feeWarning: string | null;
  warnings: string[];
  gateResult: string | null;
  netProfit: string | null;
  netMargin: string | null;
  netProfitCny: string | null;
  netMarginRate: string | null;
  fxToCny: string | null;
}

export interface ShopBoundResult {
  shopId: number;
  shopName: string | null;
  shopFeeTier: 'non_mall' | 'mall';
  feeTier: 'non_mall' | 'mall';
  netMargin: string | null;
  netProfit: string | null;
  netMarginRate: string | null;
  netProfitCny: string | null;
  passed: boolean;
  feeVerified: boolean;
  feeUnverified: boolean;
  fee_unverified: boolean;
  feeWarning: string | null;
  fxVerified: boolean;
  fxAsOf: string | null;
  gateResult: 'pass' | 'warn' | 'block' | null;
  gateReasons: string[];
  blockers: EvaluationBlocker[];
  warnings: EvaluationBlocker[];
  provisional: false;
  legacy: boolean;
  evaluation: ProfitEvaluation | null;
  provisionalEvaluation: ProvisionalEvaluationSummary;
}

export class ShopBoundBlockedError extends Error {
  constructor(readonly status: number, message: string, readonly blockers: EvaluationBlocker[],
    readonly result: ShopBoundResult) {
    super(message);
    this.name = 'ShopBoundBlockedError';
  }
}

const FEE_WARNING = '费率待核实';
function verifiedDemoContext(item: ProductDetail) {
  if (!demoProduct(item)) return false;
  const meta = item as ProductDetail & { triggerMode?: string; metrics?: { triggerMode?: string } };
  return item.quotes.some(quote => (quote as { sandbox?: boolean }).sandbox === true)
    || Boolean(item.fxSource?.startsWith('mock'))
    || meta.triggerMode === 'sandbox' || meta.metrics?.triggerMode === 'sandbox';
}
function pushBlocker(list: EvaluationBlocker[], code: string, message: string) {
  if (!list.some(item => item.code === code)) list.push({ code, message });
}

function provisionalSummary(item: ProductDetail): ProvisionalEvaluationSummary {
  const stored = item.evaluation;
  const feeUnverified = stored?.feeUnverified ?? (stored?.hasUnverifiedRules === true || (stored?.unverifiedReasons?.length ?? 0) > 0);
  const feeTier = stored?.feeTier === 'mall' ? 'mall' as const : 'non_mall' as const;
  return {
    evaluationId: stored?.id ?? null,
    version: stored?.version ?? null,
    provisional: stored?.provisional !== false,
    feeTier,
    feeVerified: stored?.feeVerified ?? !feeUnverified,
    feeUnverified,
    fee_unverified: feeUnverified,
    feeWarning: feeUnverified ? FEE_WARNING : null,
    warnings: feeUnverified ? [FEE_WARNING] : [],
    gateResult: stored?.gateResult ?? null,
    netProfit: stored?.netProfitCny ?? null,
    netMargin: stored?.netMarginRate ?? null,
    netProfitCny: stored?.netProfitCny ?? null,
    netMarginRate: stored?.netMarginRate ?? null,
    fxToCny: stored?.fxToCny ?? null,
  };
}

async function readFreshFx(store: Database, siteCurrency: string) {
  type FxRow = { rate: string; source: string; as_of: string };
  const columns = `rate::text AS rate, source, as_of::text AS as_of`;
  const fresh = await store.pg.query<FxRow>(`SELECT ${columns} FROM fx_rates
    WHERE base_currency = $1 AND quote_currency = 'CNY' AND source IN ('manual','fx_auto')
      AND as_of BETWEEN (now() AT TIME ZONE 'UTC')::date - $2::int AND (now() AT TIME ZONE 'UTC')::date
    ORDER BY as_of DESC, id DESC LIMIT 1`, [siteCurrency, FX_FRESHNESS_DAYS]);
  if (fresh.rows[0]) return { fresh: fresh.rows[0], latest: fresh.rows[0], code: null, message: '' };
  const verified = await store.pg.query<FxRow>(`SELECT ${columns} FROM fx_rates
    WHERE base_currency = $1 AND quote_currency = 'CNY' AND source IN ('manual','fx_auto')
    ORDER BY as_of DESC, id DESC LIMIT 1`, [siteCurrency]);
  if (verified.rows[0]) {
    return { fresh: null, latest: verified.rows[0], code: 'fx_stale',
      message: '已核实的汇率已超过 7 天，请刷新或重新维护汇率' };
  }
  const any = await store.pg.query<FxRow>(`SELECT ${columns} FROM fx_rates
    WHERE base_currency = $1 AND quote_currency = 'CNY' ORDER BY as_of DESC, id DESC LIMIT 1`, [siteCurrency]);
  if (any.rows[0]) {
    return { fresh: null, latest: any.rows[0], code: 'fx_unverified',
      message: '汇率尚未核实，请维护或刷新已核实汇率' };
  }
  return { fresh: null, latest: null, code: 'fx_missing', message: '缺少本站已核实汇率，请先维护或刷新汇率' };
}

export async function evaluateShopBound(store: Database, item: ProductDetail, shop: ShopView,
  options: { requireApproved?: boolean; demoFxBypass?: boolean; skipEvidence?: boolean } = {}): Promise<ShopBoundResult> {
  const shopFeeTier: 'non_mall' | 'mall' = shop.listingTier === 'mall' ? 'mall' : 'non_mall';
  let feeTier: 'non_mall' | 'mall' = shopFeeTier;
  const provisionalEvaluation = provisionalSummary(item);
  const blockers: EvaluationBlocker[] = [];
  const warnings: EvaluationBlocker[] = [];
  const siteCode = item.siteCode || 'VN';
  const site = getSiteConfig(siteCode);
  const stored = item.evaluation;
  const input = stored?.inputSnapshot as Record<string, unknown> | undefined;
  const hasSnapshot = !!input && typeof input === 'object' && !!input.parcel && typeof input.parcel === 'object'
    && Array.isArray(input.rules) && input.salePrice != null && input.purchaseCny != null && input.fxToCny != null;
  const legacy = !hasSnapshot;
  const base = {
    shopId: shop.id, shopName: shop.shopName, shopFeeTier, feeTier,
    provisional: false as const, legacy, provisionalEvaluation,
    blockers, warnings,
  };
  if (!stored || !hasSnapshot) {
    pushBlocker(blockers, 'missing_evaluation_snapshot', '评估快照不完整，请先重新算账');
    return { ...base, netMargin: stored?.netMarginRate ?? null, netProfit: stored?.netProfitCny ?? null,
      netMarginRate: stored?.netMarginRate ?? null, netProfitCny: stored?.netProfitCny ?? null,
      passed: false, feeVerified: Boolean(stored?.feeVerified), feeUnverified: provisionalEvaluation.feeUnverified,
      fee_unverified: provisionalEvaluation.feeUnverified, feeWarning: provisionalEvaluation.feeWarning,
      fxVerified: false, fxAsOf: null, gateResult: (stored?.gateResult ?? null) as 'pass'|'warn'|'block'|null,
      gateReasons: stored?.gateReasons ?? [], evaluation: null };
  }
  if (shop.siteCode !== siteCode) pushBlocker(blockers, 'shop_site_mismatch', '所选店铺与商品所属站点不一致，请选择本站店铺');
  if (options.requireApproved !== false && item.status !== 'approved') {
    pushBlocker(blockers, 'not_approved', item.status === 'archived' ? '已归档商品请先恢复后再操作' : '商品尚未审核通过，请先完成审核');
  }
  const fx = await readFreshFx(store, site.currency);
  const fxVerified = Boolean(fx.fresh);
  const fxAsOf = fx.fresh?.as_of ?? fx.latest?.as_of ?? null;
  const verifiedDemo = verifiedDemoContext(item);
  const demoBypass = verifiedDemo && (options.demoFxBypass === true || demoProduct(item));
  if (!fxVerified && !demoBypass && fx.code) pushBlocker(blockers, fx.code, fx.message);
  const primary = item.quotes.find(quote => quote.isPrimary);
  const fxRate = fx.fresh?.rate ?? String(input.fxToCny);
  const fxStatus = fxVerified ? 'verified' as const : 'unverified' as const;
  let rules: FeeRule[];
  try {
    rules = await readFeeRules(store.db, { rate: fxRate, verified: fxVerified, source: fx.fresh?.source ?? 'snapshot' },
      item.categoryPath ?? '', siteCode, feeTier);
    const requiredTypes: readonly string[] = ['commission', 'transaction_fee', 'shipping_rate_card'];
    if (demoProduct(item) && feeTier === 'mall'
      && !requiredTypes.every(type => rules.some(rule => rule.type === type))) {
      // Legacy sandbox demo traffic predates mall tariff seeds; downgrade honestly to baseline rules.
      const baseline = await readFeeRules(store.db, { rate: fxRate, verified: fxVerified, source: fx.fresh?.source ?? 'snapshot' },
        item.categoryPath ?? '', siteCode, 'non_mall');
      if (requiredTypes.every(type => baseline.some(rule => rule.type === type))) {
        rules = baseline;
        feeTier = 'non_mall';
        base.feeTier = 'non_mall';
        warnings.push({ code: 'fee_tier_fallback', message: '演示商品缺少商城费率，已按基准档位试算' });
      }
    }
    if ((primary as { sandbox?: boolean } | undefined)?.sandbox) rules = sandboxRules(rules);
  } catch {
    pushBlocker(blockers, 'fee_rule_invalid', '读取平台费率失败，请检查费率配置');
    rules = [];
  }
  let evaluation: ProfitEvaluation | null = null;
  try {
    evaluation = evaluateProfit({
      currency: stored.currency || site.currency,
      salePrice: String(input.salePrice),
      merchantDiscount: String(input.merchantDiscount ?? '0'),
      fxToCny: fxRate, fxStatus,
      purchaseCny: String(input.purchaseCny),
      domesticShippingCny: String(input.domesticShippingCny ?? '0'),
      parcel: input.parcel as Parameters<typeof evaluateProfit>[0]['parcel'],
      estimatedParcel: input.estimatedParcel === true || undefined,
      rules,
      ...(typeof input.minMarginRate === 'string' ? { minMarginRate: input.minMarginRate } : {}),
      ...(typeof input.skuMinPrice === 'string' ? { skuMinPrice: input.skuMinPrice } : {}),
      feeTier, provisional: false,
    });
  } catch {
    pushBlocker(blockers, 'invalid_evaluation', '评估参数不完整，请重新核对报价和尺寸');
  }
  if (evaluation) {
    for (const reason of evaluation.blockingReasons) {
      if (reason === 'negative_profit') pushBlocker(blockers, 'negative_profit', '利润为负，未通过利润闸门');
      else if (reason === 'below_sku_min') pushBlocker(blockers, 'below_sku_min', '售价低于 SKU 最低价，未通过利润闸门');
      else if (reason.startsWith('fee_rule_missing')) pushBlocker(blockers, 'fee_rule_missing', '缺少必要的平台费率规则，请先补齐费率');
      else pushBlocker(blockers, 'profit_gate_blocked', '利润闸门拦截，请核对平台费率和报价');
    }
    if (evaluation.feeUnverified) warnings.push({ code: 'fee_unverified', message: FEE_WARNING });
  }
  if (options.skipEvidence !== true || !verifiedDemo) {
    const demo = demoProduct(item);
    const confirmed = item.review?.confirmFallbackImage === true;
    const report = evidenceReport(item, demo && confirmed);
    for (const issue of report.issues) {
      if (issue === 'missing_claim_evidence') pushBlocker(blockers, 'missing_evidence', '缺少可核实的卖点依据');
      else if (issue.startsWith('missing_media_slots')) pushBlocker(blockers, 'missing_media', '图片套图不完整，请补齐必需图片');
      else if (issue === 'image_fallback') pushBlocker(blockers, 'image_fallback', '仍在使用占位图，请替换正式图片或先确认占位图风险');
      else if (issue === 'image_unchecked') pushBlocker(blockers, 'image_unchecked', '图片尚未核实，请重新选品');
      else if (issue === 'needs_data') pushBlocker(blockers, 'needs_data', '商品资料不完整，需人工核对');
    }
    if (complianceBlocked(item)) pushBlocker(blockers, 'compliance_blocked', '商品未通过合规或图片检查');
    if (!usablePrimary(primary)) pushBlocker(blockers, 'source_unmatched', '主报价尚未确认同款，请先核对');
    if (!demo && (item.quotes.some(quote => quote.sandbox) || item.fxSource?.startsWith('mock'))) {
      pushBlocker(blockers, 'demo_quote', '含演示报价、汇率或占位图，请重新正式选品');
    }
  }
  const feeUnverified = evaluation?.feeUnverified ?? false;
  const feeVerified = evaluation?.feeVerified ?? false;
  const passed = Boolean(evaluation) && blockers.length === 0 && !evaluation!.hardBlocked
    && evaluation!.gateResult !== 'block';
  return {
    ...base,
    netMargin: evaluation?.netMarginRate ?? null,
    netProfit: evaluation?.netProfitCny ?? null,
    netMarginRate: evaluation?.netMarginRate ?? null,
    netProfitCny: evaluation?.netProfitCny ?? null,
    passed,
    feeVerified,
    feeUnverified,
    fee_unverified: feeUnverified,
    feeWarning: feeUnverified ? FEE_WARNING : null,
    fxVerified,
    fxAsOf,
    gateResult: evaluation?.gateResult ?? null,
    gateReasons: evaluation?.gateReasons ?? [],
    evaluation,
  };
}

export async function hasCompleteEvaluationSnapshot(store: Database, productId: bigint): Promise<boolean> {
  const rows = await store.pg.query<{ input_snapshot: unknown }>(`SELECT input_snapshot FROM profit_evaluations
    WHERE product_id = $1 AND platform IN ('manual_export','tiktok_shop')
    ORDER BY version DESC, id DESC LIMIT 1`, [Number(productId)]);
  const snapshot = rows.rows[0]?.input_snapshot as Record<string, unknown> | undefined;
  return !!snapshot && typeof snapshot === 'object' && !!snapshot.parcel && Array.isArray(snapshot.rules)
    && snapshot.salePrice != null && snapshot.purchaseCny != null && snapshot.fxToCny != null;
}
