import { asArray, asBool, asNumber, asString, firstDefined, gateReasonText, isHardReason, isProfitRisk, isRecord, pick, pickBool, pickNum, pickStr, toPercent } from '../../format.js';
import type { EvaluationView, ProductView, ScenarioView } from '../../types.js';
import { mapGateValue, uniqueStrings, firstNumFrom, marginPercent, riskCodesOf, reasonCodes, issueKeys, warningKeys, matchedQuote, resolveFeeCodes } from './product-fields.js';
import { normalizeBuffer } from './quotes.js';

const parseRateKey = (key: string): number | null => {
  const lower = key.toLowerCase();
  if (!/return|stress|scenario|rate|压测|退货|^r\d|_r\d/.test(lower)) return null;
  const match = /(\d+(?:\.\d+)?)/.exec(lower);
  if (!match || !match[1]) return null;
  let rate = Number(match[1]);
  if (!Number.isFinite(rate)) return null;
  if (rate > 0 && rate < 1) rate = rate * 100;
  return rate;
};

const scenarioVerdict = (value: unknown, marginPct: number | null, profitCny: number | null = null): { verdict: ScenarioView['verdict']; text: string } => {
  const result = profitCny ?? marginPct;
  if (result !== null) {
    if (result < 0) return { verdict: 'block', text: '会亏钱' };
    if (result === 0) return { verdict: 'warn', text: '刚好保本' };
    return { verdict: 'pass', text: '还能赚' };
  }
  const flag = asBool(value);
  let verdict: ScenarioView['verdict'] = 'unknown';
  if (flag !== null) verdict = flag ? 'pass' : 'block';
  else {
    const mapped = mapGateValue(value);
    if (mapped === 'pass') verdict = 'pass';
    else if (mapped === 'block' || mapped === 'sensitive' || mapped === 'duplicate') verdict = 'block';
    else if (mapped === 'warn') verdict = 'warn';
  }
  const text = verdict === 'pass' ? '风险较低' : verdict === 'warn' ? '需留意' : verdict === 'block' ? '风险较高' : '待测算';
  return { verdict, text };
};

const normalizeScenarios = (evalObj: Record<string, unknown>, raw: Record<string, unknown>, revenueCny: number | null = null): ScenarioView[] => {
  const found = new Map<number, ScenarioView>();
  const addItem = (item: unknown, fallbackRate?: number | null): void => {
    if (isRecord(item)) {
      let rate = pickNum(item, 'returnRatePct', 'return_rate_pct', 'ratePct', 'rate_pct', 'returnPct', 'return_pct', 'stressRatePct', 'percent');
      if (rate === null) {
        const ratio = pickNum(item, 'returnRate', 'return_rate', 'rate', 'ratio', 'stressRate');
        if (ratio !== null) rate = ratio > 0 && ratio < 1 ? ratio * 100 : ratio;
      }
      if (rate === null && fallbackRate !== undefined && fallbackRate !== null) rate = fallbackRate;
      if (rate === null || !Number.isFinite(rate)) return;
      if (rate > 0 && rate < 1) rate = rate * 100;
      const profitCny = pickNum(item, 'netProfitCny', 'net_profit_cny', 'profitCny', 'profit_cny', 'profit', 'grossProfit', 'netProfit');
      let profitMarginPct = marginPercent([item]);
      if (profitMarginPct === null && profitCny !== null && revenueCny !== null && revenueCny > 0) {
        profitMarginPct = (profitCny / revenueCny) * 100;
      }
      const verdict = scenarioVerdict(pick(item, 'gate', 'status', 'verdict', 'pass', 'passed', 'ok'), profitMarginPct, profitCny);
      found.set(Math.round(rate), {
        ratePct: Math.round(rate),
        profitCny,
        profitMarginPct,
        verdict: verdict.verdict,
        verdictText: verdict.text,
        note: asString(pick(item, 'note', 'message', 'reason', 'label')),
      });
      return;
    }
    if (typeof item === 'number' && fallbackRate !== undefined && fallbackRate !== null) {
      const margin = toPercent(item);
      const verdict = scenarioVerdict(undefined, margin);
      found.set(Math.round(fallbackRate), {
        ratePct: Math.round(fallbackRate),
        profitCny: null,
        profitMarginPct: margin,
        verdict: verdict.verdict,
        verdictText: verdict.text,
        note: '',
      });
    }
  };
  for (const container of [evalObj, raw]) {
    for (const key of ['scenarios', 'stressResults', 'stress_results', 'stressTests', 'stress_tests', 'returnScenarios', 'return_scenarios', 'returnStress', 'return_stress', 'returnStressTests', 'return_stress_tests']) {
      const source = container[key];
      if (Array.isArray(source)) {
        for (const item of source) addItem(item);
      } else if (isRecord(source)) {
        for (const [k, v] of Object.entries(source)) {
          const rate = parseRateKey(k);
          if (rate !== null) addItem(v, rate);
          else if (isRecord(v)) addItem(v);
        }
      }
    }
    for (const [k, v] of Object.entries(container)) {
      if (/^(return|stress|scenario|压测|退货)/i.test(k)) {
        const rate = parseRateKey(k);
        if (rate !== null) addItem(v, rate);
      }
    }
  }
  return [...found.values()].sort((a, b) => a.ratePct - b.ratePct);
};

export const buildEvaluation = (raw: Record<string, unknown>, base: ProductView): EvaluationView => {
  const evalObj: Record<string, unknown> = firstDefined(
    isRecord(raw.evaluation) ? raw.evaluation : undefined,
    isRecord(raw.profitEvaluation) ? raw.profitEvaluation : undefined,
    isRecord(raw.profitGate) ? raw.profitGate : undefined,
    isRecord(raw.gateResult) ? raw.gateResult : undefined,
    isRecord(raw.profit) ? raw.profit : undefined,
    {},
  ) as Record<string, unknown>;
  const snapshot: Record<string, unknown> = isRecord(evalObj.inputSnapshot) ? evalObj.inputSnapshot : {};
  const costObj: Record<string, unknown> = firstDefined(
    isRecord(evalObj.costs) ? evalObj.costs : undefined,
    isRecord(evalObj.costBreakdown) ? evalObj.costBreakdown : undefined,
    isRecord(evalObj.breakdown) ? evalObj.breakdown : undefined,
    isRecord(raw.costs) ? raw.costs : undefined,
    isRecord(raw.costBreakdown) ? raw.costBreakdown : undefined,
    {},
  ) as Record<string, unknown>;
  const fxContainers = [
    evalObj, snapshot, raw, isRecord(evalObj.fx) ? evalObj.fx : {}, isRecord(raw.fx) ? raw.fx : {},
  ];
  let fxRate = firstNumFrom(fxContainers, ['fxToCny', 'fx_to_cny', 'fxRate', 'fx_rate', 'vndToCny', 'vnd_to_cny', 'exchangeRate', 'exchange_rate', 'rate', 'fx']);
  if (fxRate !== null && fxRate > 10) fxRate = 1 / fxRate;
  if (fxRate !== null && fxRate <= 0) fxRate = null;
  const salePriceVnd = firstNumFrom([evalObj, snapshot, raw], ['salePrice', 'price', 'salePriceVnd', 'sale_price_vnd', 'priceVnd', 'price_vnd']) ?? base.price;
  let salePriceCny = firstNumFrom([evalObj, costObj, raw, snapshot], ['revenueCny', 'revenue_cny', 'salePriceCny', 'sale_price_cny', 'priceCny', 'price_cny']);
  if (salePriceCny === null && salePriceVnd !== null && fxRate !== null) salePriceCny = salePriceVnd * fxRate;
  if (fxRate === null && salePriceVnd !== null && salePriceCny !== null && salePriceVnd > 0) fxRate = salePriceCny / salePriceVnd;
  const purchaseCostCny = firstNumFrom([evalObj, snapshot, costObj, raw], ['purchaseCny', 'purchase_cny', 'purchaseCostCny', 'purchase_cost_cny', 'sourcingCostCny', 'sourcing_cost_cny', 'sourceCostCny', 'costGoodsCny', 'goodsCostCny', 'costCny', 'cost_cny', 'procurementCny']);
  const shippingCny = firstNumFrom([evalObj, costObj, raw, snapshot], ['shippingCny', 'shipping_cny', 'freightCny', 'freight_cny', 'firstLegCny', 'first_leg_cny', 'logisticsCny', 'headShippingCny', 'shippingFeeCny', 'crossBorderFreightCny']);
  const commissionCny = firstNumFrom([evalObj, costObj, raw], ['commissionCny', 'commission_cny', 'platformCommissionCny', 'platformFeeCny', 'platform_fee_cny', 'commissionFeeCny', 'referralFeeCny', 'tiktokFeeCny']);
  const transactionFeeCny = firstNumFrom([evalObj, costObj, raw], ['transactionFeeCny', 'transaction_fee_cny', 'paymentFeeCny', 'payment_fee_cny', 'paymentCny', 'payoutFeeCny', 'transactionFee', 'paymentFee']);
  const fxLossCny = firstNumFrom([evalObj, costObj, raw], ['fxLossCny', 'fx_loss_cny', 'fxCostCny', 'exchangeLossCny', 'fxLoss']);
  const paymentFeeCny = (transactionFeeCny !== null || fxLossCny !== null)
    ? (transactionFeeCny ?? 0) + (fxLossCny ?? 0)
    : firstNumFrom([evalObj, costObj, raw], ['paymentFeeCny', 'payment_fee_cny']);
  const fixedFeeCny = firstNumFrom([evalObj, costObj, raw], ['fixedFeeCny', 'fixed_fee_cny', 'lowPriceFeeCny', 'fixedFeeLowPriceCny']);
  const otherCostRaw = firstNumFrom([evalObj, costObj, raw], ['otherCostCny', 'other_cost_cny', 'otherCny', 'miscCny', 'packagingCny', 'otherFeeCny']);
  // Backend otherCostCny = fixedFee + fxLoss; keep rows additive without double counting.
  const otherCostCny = fixedFeeCny !== null
    ? fixedFeeCny
    : otherCostRaw !== null ? Math.max(0, otherCostRaw - (fxLossCny ?? 0)) : null;
  const totalKeys = ['landedCostCny', 'landed_cost_cny', 'totalCostCny', 'total_cost_cny', 'costTotalCny', 'totalCostsCny', 'totalCny'];
  let totalCostCny: number | null = null;
  let totalExplicit = false;
  for (const key of totalKeys) {
    if (key in evalObj) { totalExplicit = true; totalCostCny = asNumber(evalObj[key]); break; }
  }
  if (!totalExplicit) {
    const fallbackTotal = firstNumFrom([costObj, raw], totalKeys);
    if (fallbackTotal !== null) { totalCostCny = fallbackTotal; totalExplicit = true; }
  }
  if (!totalExplicit) {
    const parts = [purchaseCostCny, shippingCny, commissionCny, paymentFeeCny, otherCostCny].filter((v): v is number => v !== null);
    if (parts.length === 5) totalCostCny = parts.reduce((sum, v) => sum + v, 0);
  }
  const profitCny = base.profitCny;
  const profitMarginPct = marginPercent([evalObj, snapshot, raw, costObj]) ?? base.profitMarginPct;
  const returnRateRaw = firstNumFrom([evalObj, raw], ['returnRatePct', 'return_rate_pct', 'returnRate', 'return_rate', 'expectedReturnRate']);
  const returnRatePct = returnRateRaw === null ? null : returnRateRaw > 0 && returnRateRaw < 1 ? returnRateRaw * 100 : returnRateRaw;
  const weightObj: Record<string, unknown> = firstDefined(
    isRecord(evalObj.weightBreakdown) ? evalObj.weightBreakdown : undefined,
    isRecord(evalObj.weight) ? evalObj.weight : undefined,
    isRecord(evalObj.weights) ? evalObj.weights : undefined,
    isRecord(raw.weightBreakdown) ? raw.weightBreakdown : undefined,
    isRecord(raw.weight) ? raw.weight : undefined,
    {},
  ) as Record<string, unknown>;
  const primaryQuote = matchedQuote(base.quotes);
  const weightSources = [weightObj, evalObj, raw];
  const weightActualG = firstNumFrom(weightSources, ['weightActualG', 'actualWeightG', 'actual_weight_g', 'weight_actual_g', 'actualWeight', 'actual_weight']) ?? primaryQuote?.actualWeightG ?? null;
  const weightVolumetricG = firstNumFrom(weightSources, ['weightVolumetricG', 'volumetricWeightG', 'volumetric_weight_g', 'volumeWeightG', 'volume_weight_g']) ?? null;
  const weightDeclaredG = firstNumFrom(weightSources, ['weightDeclaredG', 'declaredWeightG', 'declared_weight_g', 'labelWeightG', 'grossWeightG']) ?? primaryQuote?.declaredWeightG ?? null;
  const weightBuffer = normalizeBuffer(firstDefined(pick(weightObj, 'bufferFactor', 'buffer', 'weightBuffer', 'multiplier'), pick(evalObj, 'weightBuffer', 'buffer'), pick(raw, 'weightBuffer'), primaryQuote?.buffer)) ?? null;
  let weightBilledG = firstNumFrom(weightSources, ['weightBilledG', 'billedWeightG', 'billed_weight_g', 'chargeWeightG', 'charge_weight_g', 'chargeableWeightG', 'chargeable_weight_g', 'weightChargeG']) ?? primaryQuote?.billedWeightG ?? null;
  if (weightBilledG === null && weightDeclaredG !== null && weightBuffer !== null) weightBilledG = Math.ceil(weightDeclaredG * weightBuffer);
  if (weightBilledG === null && weightVolumetricG !== null) weightBilledG = weightVolumetricG;
  let weightFinalG: number | null = firstNumFrom(weightSources, ['weightFinalG', 'finalWeightG', 'final_weight_g', 'billedWeightG']);
  if (weightFinalG === null) {
    const maxKg = asNumber(pick(weightObj, 'maxWeightKg', 'max_weight_kg'));
    if (maxKg !== null) weightFinalG = maxKg * 1000;
  }
  if (weightFinalG === null) {
    const options = [weightActualG, weightBilledG, weightVolumetricG].filter((v): v is number => v !== null);
    if (options.length > 0) weightFinalG = Math.max(...options);
  }
  const formulaParts: string[] = [];
  const basis = asString(pick(weightObj, 'basis')).toLowerCase();
  if (basis === 'gross') formulaParts.push('哪个大按哪个算：实际打包重 / 标重那一侧更大');
  else if (basis === 'volumetric') formulaParts.push('哪个大按哪个算：体积重更大');
  const divisor = asNumber(pick(weightObj, 'volumetricDivisor', 'volumetric_divisor'));
  if (divisor !== null) formulaParts.push('体积重 = 长×宽×高 ÷ ' + divisor + '（物流公司按占地方折算重量）');
  const rounding = asString(pick(weightObj, 'weightRounding', 'weight_rounding')).toLowerCase();
  if (rounding === 'ceil_100g') formulaParts.push('每 100 克向上凑整');
  else if (rounding === 'ceil_500g') formulaParts.push('每 500 克向上凑整');
  else if (rounding === 'none') formulaParts.push('不凑整');
  if (weightBuffer !== null) formulaParts.push('标重 × 加放系数 ' + weightBuffer.toFixed(2));
  const rawFormula = asString(firstDefined(pick(weightObj, 'formula', 'expression', 'description', 'note'), pick(evalObj, 'weightFormula', 'formula')));
  const weightFormula = rawFormula || formulaParts.join('；');
  // Some older calculations send rule IDs only. Use the fee type from the same snapshot.
  const { fees, resolve } = resolveFeeCodes(evalObj);
  const explain = (reason: string): string => gateReasonText(resolve(reason));
  const issues = reasonCodes(raw, evalObj, issueKeys);
  const notices = reasonCodes(raw, evalObj, warningKeys);
  const codes = [...issues, ...notices, ...riskCodesOf(raw, evalObj)];
  const hardReasons = uniqueStrings(codes.filter(isHardReason).map(explain));
  if (!raw.capabilities && profitCny !== null && profitCny < 0 && !hardReasons.length) hardReasons.push(explain('loss_at_base'));
  const profitRisks = uniqueStrings(codes.filter(isProfitRisk).map(explain));
  const otherIssue = (code: string) => !isHardReason(code) && !isProfitRisk(code) && code !== 'image_fallback';
  const feeWarnings = fees
    .filter((fee) => fee.verifiedStatus === 'unverified')
    .map((fee) => explain('fee_rule_unverified:' + pickStr(fee, 'ruleId', 'id', 'type')));
  const warnings = uniqueStrings([...notices.filter(otherIssue).map(explain), ...feeWarnings]);
  const reasons = uniqueStrings([...hardReasons, ...issues.filter(otherIssue).map(explain).filter(r => !warnings.includes(r))]);
  const gate = mapGateValue(firstDefined(
    pick(evalObj, 'gateResult', 'gate_result', 'gate', 'gateStatus', 'gate_status', 'verdict', 'status', 'result'),
    pick(raw, 'gateResult', 'gate_result'),
    base.gate !== 'unknown' ? base.gate : undefined,
  ));
  const feeFlags = [evalObj, raw].map(source => pickBool(source, 'hasUnverifiedRules', 'has_unverified_rules'));
  const hasUnverifiedRules = feeFlags.includes(true);
  // Weight, FX, claims and manual approval are independent of fee verification.
  const feeIssue = [evalObj, raw].some(source =>
    ['blockingReasons', 'gateReasons', 'provisionalReasons', 'unverifiedReasons'].some(key =>
      asArray(source[key]).some(reason => typeof reason === 'string' && /^fee_rule_(missing|unverified)/.test(reason))));
  const feesVerified = !base.feeUnverified && (base.feeVerified ?? (!hasUnverifiedRules && !feeIssue &&
    (fees.length > 0 || feeFlags.includes(false)) && fees.every(fee => fee.verifiedStatus === 'verified')));
  const fxStatusRaw = asString(firstDefined(snapshot.fxStatus, snapshot.fx_status, evalObj.fxStatus, evalObj.fx_status, raw.fxStatus)).toLowerCase();
  const fxUnverified = fxStatusRaw === 'unverified';
  const estimatedParcel = pickBool(snapshot, 'estimatedParcel', 'estimated_parcel') === true
    || pickBool(evalObj, 'estimatedParcel', 'estimated_parcel') === true
    || pickBool(raw, 'estimatedParcel', 'estimated_parcel') === true || primaryQuote?.estimatedParcel === true;
  if (estimatedParcel && !warnings.some(w => /重量|包裹/.test(w))) warnings.push(gateReasonText('estimated_parcel'));
  if (fxUnverified && !warnings.some(w => w.includes('汇率'))) warnings.push(gateReasonText('fx_unverified'));
  const unverifiedFlag = [evalObj, raw].some(source =>
    pickBool(source, 'unverified', 'hasUnverified', 'has_unverified') === true ||
    pickStr(source, 'verifiedStatus', 'verified_status') === 'unverified');
  const unverified = !!base.feeUnverified || unverifiedFlag || hasUnverifiedRules || fxUnverified || estimatedParcel || warnings.length > 0;
  return {
    gate: hardReasons.length ? 'block' : gate === 'unknown' ? base.gate : gate,
    hardReasons,
    profitRisks,
    feesVerified,
    fxRate,
    salePriceVnd,
    salePriceCny,
    purchaseCostCny,
    shippingCny,
    commissionCny,
    paymentFeeCny,
    otherCostCny,
    totalCostCny,
    profitCny,
    profitMarginPct,
    returnRatePct,
    weightActualG,
    weightVolumetricG,
    weightDeclaredG,
    weightBuffer,
    weightBilledG,
    weightFinalG,
    weightFormula,
    scenarios: normalizeScenarios(evalObj, raw, salePriceCny),
    warnings,
    reasons,
    unverified,
  };
};
