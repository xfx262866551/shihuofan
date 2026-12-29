import type { feeRules, fxRates, shopAccounts } from './schema.js';

export const vnDefaults = {
  siteCode: 'VN', locale: 'vi', currency: 'VND', entityType: 'company',
  platform: 'tiktok_shop', listingTier: 'non_mall',
} as const;

export const manualShop = {
  platform: 'manual_export', siteCode: vnDefaults.siteCode, currency: vnDefaults.currency,
  shopRef: 'manual-vn-company', shopName: '越南站默认手工店', status: 'active',
} satisfies typeof shopAccounts.$inferInsert;

// 仅作离店试算，未知直邮运费不能当作已核实的零运费。
const provisional = {
  platform: vnDefaults.platform, siteCode: vnDefaults.siteCode,
  listingTier: vnDefaults.listingTier, effectiveFrom: '2026-12-27',
  verifiedStatus: 'unverified',
} as const;

export const vnFeeRules = [
  { ...provisional, ruleType: 'commission', rate: '0.140000', calcBasis: 'sale_minus_discount' },
  { ...provisional, ruleType: 'transaction_fee', rate: '0.020000', calcBasis: 'sale_minus_discount' },
  { ...provisional, ruleType: 'shipping_rate_card', fixedAmount: null, currency: 'CNY' },
] satisfies (typeof feeRules.$inferInsert)[];

// fx_rates 无 verified_status 列，以 source 区分示例汇率。
export const vnFxRate = {
  baseCurrency: vnDefaults.currency, quoteCurrency: 'CNY', rate: '0.0002800000',
  asOf: provisional.effectiveFrom, source: 'manual_unverified',
} satisfies typeof fxRates.$inferInsert;
