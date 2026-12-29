import { decimal, format, multiply, ONE, positive } from './decimal.js';

export type Verification = 'verified' | 'unverified';
export type FeeRule = { id: string; verifiedStatus: Verification; weightBandMinG?: number; weightBandMaxG?: number } & (
  | { type: 'commission' | 'transaction_fee' | 'fx_loss'; rate: string }
  | { type: 'shipping_rate_card'; amountCny: string | null; perKgCny?: string }
  | { type: 'fixed_fee_low_price'; amount: string; fxToCny: string | null; thresholdAmount?: string }
);

export type Parcel = {
  lengthCm: string; widthCm: string; heightCm: string;
  volumetricDivisor?: number;
  weightRounding?: 'none' | 'ceil_100g' | 'ceil_500g';
} & (
  | { weightSource: 'packed_measured'; packedWeightKg: string }
  | { weightSource: 'declared_x_buffer'; declaredWeightKg: string; bufferFactor?: string }
);

export interface ProfitInput {
  currency: string;
  salePrice: string;
  merchantDiscount?: string;
  fxToCny: string;
  fxStatus: Verification;
  purchaseCny: string;
  domesticShippingCny: string;
  parcel: Parcel;
  estimatedParcel?: boolean;
  rules: readonly FeeRule[]; // 已按站点、渠道和生效日匹配
  minMarginRate?: string;
  skuMinPrice?: string;
  // 选品池评估默认使用站点基准档 non_mall 并标记为暂定；绑店重算传入实际店铺档位。
  feeTier?: 'non_mall' | 'mall';
  provisional?: boolean;
}

function ratio(value: string) {
  const n = decimal(value, 6);
  if (n > ONE) throw new RangeError('比例超出 0–1');
  return n;
}

function weights(p: Parcel, estimated = false) {
  const divisor = BigInt(p.volumetricDivisor ?? 5000);
  if (divisor <= 0n) throw new RangeError('体积重除数必须为正');
  const gross = p.weightSource === 'packed_measured'
    ? positive(p.packedWeightKg, 3)
    : multiply(positive(p.declaredWeightKg, 3), positive(p.bufferFactor ?? '1.15', 6));
  const dimension = estimated ? decimal : positive;
  const volume = multiply(multiply(dimension(p.lengthCm, 2), dimension(p.widthCm, 2)), dimension(p.heightCm, 2));
  // 先比较分子，避免除法截断后恰好落在进位边界。
  const numerator = gross * divisor > volume ? gross * divisor : volume;
  const step = { none: 0n, ceil_100g: ONE / 10n, ceil_500g: ONE / 2n }[p.weightRounding ?? 'ceil_100g'];
  const chargeable = step ? (numerator + step * divisor - 1n) / (step * divisor) * step : numerator / divisor;
  return { gross, volumetric: volume / divisor, chargeable };
}

// Only synthetic quotes use a demonstration tariff. A missing live price remains blocking.
export function sandboxRules(rules: readonly FeeRule[]): FeeRule[] {
  return rules.map(rule => rule.type === 'shipping_rate_card' && rule.verifiedStatus === 'unverified'
    && rule.amountCny === null && !rule.perKgCny && rule.weightBandMinG == null && rule.weightBandMaxG == null
    ? { ...rule, amountCny: '0', perKgCny: '16' } : rule);
}

export function evaluateProfit(input: ProfitInput) {
  const feeTier: 'non_mall' | 'mall' = input.feeTier === 'mall' ? 'mall' : 'non_mall';
  const provisional = input.provisional !== false;
  const parcel = {
    volumetricDivisor: 5000, weightRounding: 'ceil_100g' as const,
    ...(input.parcel.weightSource === 'declared_x_buffer' ? { bufferFactor: '1.15' } : {}),
    ...input.parcel,
  };
  const snapshot = structuredClone({ minMarginRate: '0.25', merchantDiscount: '0', ...input, feeTier, provisional, parcel });
  const { gross, volumetric, chargeable } = weights(parcel, input.estimatedParcel);
  const price = positive(input.salePrice, 2);
  const netPrice = price - decimal(snapshot.merchantDiscount, 2);
  if (netPrice <= 0n || !/^[A-Z]{3}$/.test(input.currency)) throw new RangeError('折后价或币种无效');
  const revenue = multiply(netPrice, positive(input.fxToCny));
  const blockingReasons: string[] = [];
  const provisionalReasons: string[] = [];
  const businessReasons: string[] = [];
  const returnRiskReasons: string[] = [];
  if (input.fxStatus !== 'verified') provisionalReasons.push('fx_unverified');
  if (input.estimatedParcel) provisionalReasons.push('estimated_parcel');
  const grams = chargeable * 1000n;
  const rules = snapshot.rules.filter(rule => {
    if (rule.weightBandMinG != null && grams < BigInt(rule.weightBandMinG) * ONE) return false;
    if (rule.weightBandMaxG != null && grams > BigInt(rule.weightBandMaxG) * ONE) return false;
    if (rule.type === 'fixed_fee_low_price' && rule.thresholdAmount && rule.fxToCny
      && revenue >= multiply(decimal(rule.thresholdAmount, 2), positive(rule.fxToCny))) return false;
    return true;
  });
  snapshot.rules = rules;
  const required = ['commission', 'transaction_fee', 'shipping_rate_card'] as const;
  for (const type of required) {
    if (!rules.some(r => r.type === type)) blockingReasons.push('fee_rule_missing:' + type);
  }
  const domestic = decimal(input.domesticShippingCny, 2);
  let cost = decimal(input.purchaseCny, 2) + domestic;
  const totals = { commission: 0n, transaction_fee: 0n, shipping_rate_card: 0n, fixed_fee_low_price: 0n, fx_loss: 0n };
  const unverifiedReasons: string[] = [];
  const fees = rules.map(rule => {
    if (rule.verifiedStatus !== 'verified') unverifiedReasons.push('fee_rule_unverified:' + rule.id);
    let amount: bigint | null;
    switch (rule.type) {
      case 'commission':
      case 'transaction_fee':
      case 'fx_loss':
        amount = multiply(revenue, ratio(rule.rate));
        break;
      case 'fixed_fee_low_price':
        amount = rule.fxToCny ? multiply(decimal(rule.amount, 4), positive(rule.fxToCny)) : null;
        break;
      case 'shipping_rate_card':
        amount = rule.amountCny === null && !rule.perKgCny ? null
          : decimal(rule.amountCny ?? '0', 4) + multiply(chargeable, decimal(rule.perKgCny ?? '0', 6));
    }
    if (amount === null) blockingReasons.push('fee_rule_missing:' + rule.id);
    else {
      totals[rule.type] += amount;
      cost += amount;
    }
    return { ruleId: rule.id, type: rule.type, verifiedStatus: rule.verifiedStatus,
      amountCny: amount === null ? null : format(amount, 4) };
  });
  provisionalReasons.push(...unverifiedReasons);
  const incomplete = blockingReasons.length > 0;
  const profit = revenue - cost;
  const stressResults = [10, 20, 30].map(percent => ({
    percent, netProfitCny: incomplete ? null : format(profit - revenue * BigInt(percent) / 100n, 4),
  }));
  if (!incomplete) {
    // 第一层：真实亏损才是硬拦截；经营档位与退货压力属于风险提示。
    if (profit <= 0n) blockingReasons.push('negative_profit');
    if (profit * ONE < revenue * ratio(snapshot.minMarginRate)) businessReasons.push('low_margin');
    if (profit * 10n < revenue * 3n) returnRiskReasons.push('return_30_loss');
  }
  if (input.skuMinPrice && price < decimal(input.skuMinPrice, 2)) blockingReasons.push('below_sku_min');
  const hardBlocked = blockingReasons.length > 0;
  const riskReasons = [...businessReasons, ...returnRiskReasons];
  const gateResult: 'pass' | 'warn' | 'block' = hardBlocked ? 'block' : riskReasons.length || provisionalReasons.length ? 'warn' : 'pass';
  const marginRate = profit * ONE / revenue;
  const businessTier = incomplete ? null
    : marginRate >= decimal('0.25', 6) ? 'profit' : marginRate >= decimal('0.15', 6) ? 'test'
      : marginRate >= decimal('0.08', 6) ? 'traffic' : 'below';
  const hasShipping = fees.some(f => f.type === 'shipping_rate_card' && f.amountCny !== null);
  const feeUnverified = unverifiedReasons.length > 0;
  const feeVerified = !feeUnverified;
  return {
    gateResult, hardBlocked, hardBlockReasons: blockingReasons, businessTier,
    gateReasons: [...blockingReasons, ...riskReasons, ...provisionalReasons],
    blockingReasons, businessReasons, returnRiskReasons, riskReasons, provisionalReasons,
    hasUnverifiedRules: unverifiedReasons.length > 0, unverifiedReasons,
    provisional, feeTier, feeVerified, feeUnverified, fee_unverified: feeUnverified,
    feeWarning: feeUnverified ? '费率待核实' : null,
    warnings: feeUnverified ? ['费率待核实'] : [],
    inputSnapshot: snapshot, fees, stressResults, purchaseCny: input.purchaseCny, domesticShippingCny: input.domesticShippingCny,
    shippingCny: hasShipping ? format(domestic + totals.shipping_rate_card, 4) : null,
    crossBorderShippingCny: hasShipping ? format(totals.shipping_rate_card, 4) : null,
    commissionCny: format(totals.commission, 4), transactionFeeCny: format(totals.transaction_fee, 4),
    fixedFeeCny: format(totals.fixed_fee_low_price, 4), fxLossCny: format(totals.fx_loss, 4),
    otherCostCny: format(totals.fixed_fee_low_price + totals.fx_loss, 4),
    weightBreakdown: {
      ...parcel, weightDeclaredG: parcel.weightSource === 'declared_x_buffer' ? format(decimal(parcel.declaredWeightKg) * 1000n, 3) : null,
      weightActualG: parcel.weightSource === 'packed_measured' ? format(gross * 1000n, 3) : null,
      weightBuffer: parcel.weightSource === 'declared_x_buffer' ? parcel.bufferFactor : null,
      weightVolumetricG: format(volumetric * 1000n, 3), weightBilledG: format(grams, 3),
      maxWeightKg: format(gross > volumetric ? gross : volumetric, 6),
      basis: gross >= volumetric ? 'gross' : 'volumetric',
    },
    grossWeightKg: format(gross, 3), volumetricWeightKg: format(volumetric, 3),
    chargeableWeightKg: format(chargeable, 3), revenueCny: format(revenue, 10),
    landedCostCny: incomplete ? null : format(cost, 4),
    netProfitCny: incomplete ? null : format(profit, 4),
    netMarginRate: incomplete ? null : format(profit * ONE / revenue, 6),
  };
}

export type ProfitEvaluation = ReturnType<typeof evaluateProfit>;

export type ProfitConfidence = 'decidable' | 'confirmed_loss' | 'needs_data';

// 利润结论卡在资料上的三种原因：同款未确认、费率缺失、汇率缺失。
export const dataGapReasons = ['source_unmatched', 'fee_rule_missing', 'missing_fx'] as const;
// 仅在缺口清单里透出，不影响利润结论是否可判定。
export const optionalGapReasons = ['missing_evidence'] as const;
const trackedGapReasons: readonly string[] = [...dataGapReasons, ...optionalGapReasons];

export function profitConfidence(input: {
  gateResult?: string | null; blockingReasons?: readonly string[]; missingData?: readonly string[]; riskFlags?: readonly string[];
}): { profitConfidence: ProfitConfidence; missingDataReasons: string[] } {
  const missing = new Set<string>();
  for (const reason of [...input.missingData ?? [], ...input.riskFlags ?? []]) {
    if (trackedGapReasons.includes(reason)) missing.add(reason);
  }
  const blocks = input.blockingReasons ?? [];
  if (blocks.some(reason => reason.startsWith('fee_rule_missing'))) missing.add('fee_rule_missing');
  if (blocks.some(reason => ['missing_fx', 'fx_missing', 'fx_unverified', 'missing_fx_rate'].includes(reason))) {
    missing.add('missing_fx');
  }
  const missingDataReasons = [...missing];
  // 缺资料优先于亏损判定，避免把“还算不出来”当成“确认亏损”。
  if (missingDataReasons.some(reason => (dataGapReasons as readonly string[]).includes(reason))) {
    return { profitConfidence: 'needs_data', missingDataReasons };
  }
  const loss = input.gateResult === 'block' || blocks.length > 0;
  return { profitConfidence: loss ? 'confirmed_loss' : 'decidable', missingDataReasons };
}
