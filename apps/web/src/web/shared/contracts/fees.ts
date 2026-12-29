import { asArray, asString, isRecord, pick, pickNum } from '../../format.js';
import type { FeeImportError, FeeImportResult, FeeRuleView, FxRateView } from '../../types.js';

// ---------------------------------------------------------------------------
// Fee rules & FX rates
// ---------------------------------------------------------------------------

// Keep numeric strings verbatim (rate/fixedAmount/thresholdAmount/rate up to 10 decimals).
const decimalString = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : null;
  const s = asString(value).trim();
  return s ? s : null;
};

const nullableText = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  const s = asString(value);
  return s ? s : null;
};

export const normalizeFeeRule = (rawInput: unknown): FeeRuleView => {
  const raw: Record<string, unknown> = isRecord(rawInput) ? rawInput : {};
  const idNum = pickNum(raw, 'id') ?? 0;
  const verifiedRaw = asString(pick(raw, 'verifiedStatus', 'verified_status'), 'unverified');
  return {
    id: Math.trunc(idNum),
    params: isRecord(raw.params) ? raw.params : {},
    platform: asString(pick(raw, 'platform')),
    siteCode: asString(pick(raw, 'siteCode', 'site_code')),
    ruleType: asString(pick(raw, 'ruleType', 'rule_type')),
    categoryScope: asString(pick(raw, 'categoryScope', 'category_scope')),
    listingTier: asString(pick(raw, 'listingTier', 'listing_tier')),
    rate: decimalString(pick(raw, 'rate')),
    fixedAmount: decimalString(pick(raw, 'fixedAmount', 'fixed_amount')),
    thresholdAmount: decimalString(pick(raw, 'thresholdAmount', 'threshold_amount')),
    currency: nullableText(pick(raw, 'currency')),
    weightBandMinG: pickNum(raw, 'weightBandMinG', 'weight_band_min_g'),
    weightBandMaxG: pickNum(raw, 'weightBandMaxG', 'weight_band_max_g'),
    calcBasis: nullableText(pick(raw, 'calcBasis', 'calc_basis')),
    verifiedStatus: verifiedRaw === 'verified' ? 'verified' : 'unverified',
    verifiedSource: nullableText(pick(raw, 'verifiedSource', 'verified_source')),
    effectiveFrom: asString(pick(raw, 'effectiveFrom', 'effective_from')),
    effectiveTo: nullableText(pick(raw, 'effectiveTo', 'effective_to')),
    sourceNote: nullableText(pick(raw, 'sourceNote', 'source_note')),
    updatedBy: nullableText(pick(raw, 'updatedBy', 'updated_by')),
    updatedAt: asString(pick(raw, 'updatedAt', 'updated_at')),
  };
};

export const normalizeFxRate = (rawInput: unknown): FxRateView => {
  const raw: Record<string, unknown> = isRecord(rawInput) ? rawInput : {};
  return {
    id: Math.trunc(pickNum(raw, 'id') ?? 0),
    baseCurrency: asString(pick(raw, 'baseCurrency', 'base_currency')),
    quoteCurrency: asString(pick(raw, 'quoteCurrency', 'quote_currency')),
    rate: decimalString(pick(raw, 'rate')) ?? '',
    source: asString(pick(raw, 'source')),
    asOf: asString(pick(raw, 'asOf', 'as_of')),
    fetchedAt: asString(pick(raw, 'fetchedAt', 'fetched_at')),
  };
};

export const normalizeFeeList = (json: unknown): { items: FeeRuleView[]; fxRates: FxRateView[] } => {
  const root = isRecord(json) ? json : {};
  const items = asArray(pick(root, 'items')).filter(isRecord).map(normalizeFeeRule);
  const fxRates = asArray(pick(root, 'fxRates', 'fx_rates')).filter(isRecord).map(normalizeFxRate);
  return { items, fxRates };
};

export const normalizeFeeImport = (json: unknown): FeeImportResult => {
  const root = isRecord(json) ? json : {};
  const errors: FeeImportError[] = asArray(pick(root, 'errors')).filter(isRecord).map((entry) => ({
    row: Math.trunc(pickNum(entry, 'row') ?? 0),
    message: asString(pick(entry, 'message', 'error')),
  }));
  const items = asArray(pick(root, 'items')).filter(isRecord).map(normalizeFeeRule);
  return {
    imported: Math.trunc(pickNum(root, 'imported') ?? 0),
    skipped: Math.trunc(pickNum(root, 'skipped') ?? 0),
    errors,
    items,
  };
};
