import { getSiteConfig, type EnabledSiteCode } from '@selection/core';
import type { feeRules, shopAccounts } from './schema.js';

export const SEA_SEED_SITE_CODES = ['TH', 'MY', 'PH', 'SG'] as const satisfies readonly EnabledSiteCode[];
export type SeaSeedSiteCode = typeof SEA_SEED_SITE_CODES[number];

export function seaDefaults(siteCode: SeaSeedSiteCode) {
  const site = getSiteConfig(siteCode);
  return {
    siteCode: site.code, locale: site.locale, currency: site.currency, entityType: 'company',
    platform: 'tiktok_shop', listingTier: 'non_mall',
  } as const;
}

export const seaDefaultsBySite = Object.fromEntries(SEA_SEED_SITE_CODES.map(code => [code, seaDefaults(code)])) as
  Record<SeaSeedSiteCode, ReturnType<typeof seaDefaults>>;

export const seaShopSeeds: (typeof shopAccounts.$inferInsert)[] = SEA_SEED_SITE_CODES.map(code => {
  const site = getSiteConfig(code);
  return {
    platform: 'manual_export', siteCode: code, currency: site.currency,
    shopRef: 'manual-' + code.toLowerCase() + '-company',
    shopName: site.name + '默认手工店',
    listingTier: 'non_mall', notes: '', status: 'active',
  };
});

// 新站占位规则保持未核实；生效日放在历史窗口，避免与运营新增的现行规则区间冲突。
// 新站绝不写入伪造汇率，缺少汇率时由利润引擎降级为 needs_data（missing_fx）。
export const seaFeeRules: (typeof feeRules.$inferInsert)[] = SEA_SEED_SITE_CODES.flatMap(code => {
  const provisional = {
    platform: 'tiktok_shop', siteCode: code, listingTier: 'non_mall',
    effectiveFrom: '2025-01-01', effectiveTo: '2025-12-31', verifiedStatus: 'unverified' as const,
    sourceNote: '新站点占位规则，待运营核实后调整生效日与费率',
  };
  return [
    { ...provisional, ruleType: 'commission' as const, rate: '0.140000', calcBasis: 'sale_minus_discount' },
    { ...provisional, ruleType: 'transaction_fee' as const, rate: '0.020000', calcBasis: 'sale_minus_discount' },
    { ...provisional, ruleType: 'shipping_rate_card' as const, fixedAmount: null, currency: 'CNY' },
  ];
});
