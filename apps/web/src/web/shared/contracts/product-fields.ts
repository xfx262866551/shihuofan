import { asArray, asString, dig, firstDefined, isRecord, pickBool, pickNum, pickStr, toPercent } from '../../format.js';
import type { FeeInfo, GateKey, QuoteView } from '../../types.js';

// ---------------------------------------------------------------------------
// Products (summary)
// ---------------------------------------------------------------------------

export const mapGateValue = (value: unknown): GateKey => {
  if (typeof value === 'boolean') return value ? 'pass' : 'block';
  const s = asString(value).trim().toLowerCase();
  if (!s) return 'unknown';
  if (/sensitiv|restricted|prohibit|banned|compliance|合规|敏感|违禁|禁售|资质|brand_blacklist|vision_rejected|品牌黑名单|视觉驳回/.test(s)) return 'sensitive';
  if (/duplicate|dedup|视觉重复|重复|same_shape/.test(s)) return 'duplicate';
  if (/warn|review|pending|manual|caution|attention|alert|待复核|告警|人工/.test(s)) return 'warn';
  if (/block|reject|fail|deny|stop|refus|拦截|拒绝|不通过/.test(s)) return 'block';
  if (/pass|approve|allow|through|green|ok|succeed|通过/.test(s)) return 'pass';
  return 'unknown';
};

export const stringList = (value: unknown): string[] => {
  if (Array.isArray(value)) {
    return value.map((item) => {
      if (isRecord(item)) {
        return asString(firstDefined(item.code, item.message, item.text, item.label, item.claim, item.reason, item.name));
      }
      return asString(item);
    }).map((item) => item.trim()).filter(Boolean);
  }
  if (typeof value === 'string' && value.trim()) {
    return value.split(/[\n;；]+/).map((item) => item.trim()).filter(Boolean);
  }
  return [];
};

export const uniqueStrings = (items: string[]): string[] => {
  const out: string[] = [];
  for (const item of items) {
    const clean = item.trim();
    if (!clean || out.includes(clean)) continue;
    out.push(clean);
  }
  return out;
};

export const firstNumFrom = (sources: unknown[], keys: string[]): number | null => {
  for (const source of sources) {
    const value = pickNum(source, ...keys);
    if (value !== null) return value;
  }
  return null;
};

export function marginPercent(sources: unknown[]): number | null {
  for (const source of sources) {
    const ratio = pickNum(source, 'netMarginRate', 'net_margin_rate', 'netMargin');
    if (ratio !== null) return ratio * 100;
    const pct = pickNum(source, 'netMarginPct', 'profitMarginPct', 'profit_margin_pct', 'marginPct', 'margin_pct');
    if (pct !== null) return pct;
    const value = pickNum(source, 'profitMargin', 'profit_margin', 'margin', 'profitRate', 'profit_rate', 'returnMargin');
    if (value !== null) return toPercent(value);
  }
  return null;
}

export const riskCodesOf = (raw: Record<string, unknown>, evalObj: Record<string, unknown>): string[] => {
  const collected: string[] = [];
  const containers = [raw, evalObj];
  for (const container of containers) {
    for (const key of ['riskTags', 'risk_tags', 'riskFlags', 'risk_flags', 'tags', 'flags', 'risks', 'alerts']) {
      const value = container[key];
      if (Array.isArray(value) || typeof value === 'string') collected.push(...stringList(value));
      else if (isRecord(value)) {
        for (const [flagKey, flagVal] of Object.entries(value)) {
          if (flagVal === true || flagVal === 1 || flagVal === 'true') collected.push(flagKey);
        }
      }
    }
  }
  return uniqueStrings(collected);
};

export const reasonCodes = (raw: Record<string, unknown>, evaluation: Record<string, unknown>, keys: string[]): string[] =>
  uniqueStrings([evaluation, raw].flatMap(source => keys.flatMap(key => stringList(source[key]))));

export const issueKeys = ['blockingReasons', 'blocking_reasons', 'hardBlockReasons', 'hard_block_reasons',
  'gateReasons', 'gate_reasons', 'reasons', 'blockReasons', 'block_reasons', 'violations', 'failedRules'];
export const warningKeys = ['provisionalReasons', 'provisional_reasons', 'unverifiedReasons', 'unverified_reasons',
  'warnings', 'unverifiedWarnings', 'unverified_warnings', 'alerts', 'riskWarnings', 'risk_warnings'];

export const matchedQuote = (quotes: QuoteView[]) =>
  quotes.find(q => q.isPrimary) ?? quotes.find(q => q.matchStatus === 'match');

export function resolveFeeCodes(evaluation: Record<string, unknown>) {
  const fees = [...asArray(evaluation.fees), ...asArray(dig(evaluation, 'inputSnapshot', 'rules'))].filter(isRecord);
  const types = new Map(fees.map(fee => [pickStr(fee, 'ruleId', 'id'), pickStr(fee, 'type')]));
  const resolve = (reason: string) => reason.replace(/^(fee_rule_(?:unverified|missing):)(.+)$/,
    (_, prefix: string, id: string) => prefix + (id === 'demo-transaction' ? id : types.get(id) || id));
  return { fees, resolve };
}

export function normalizeFees(raw: unknown, evaluation?: unknown): FeeInfo {
  return {
    feeTier: pickStr(raw, 'feeTier', 'shopFeeTier') || pickStr(evaluation, 'feeTier'),
    feeVerified: pickBool(raw, 'feeVerified') ?? pickBool(evaluation, 'feeVerified'),
    feeUnverified: [raw, evaluation].some(source =>
      pickBool(source, 'feeUnverified') === true || pickBool(source, 'fee_unverified') === true),
    feeWarning: pickStr(raw, 'feeWarning') || pickStr(evaluation, 'feeWarning'),
  };
}

