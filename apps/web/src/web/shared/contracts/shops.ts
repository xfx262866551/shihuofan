import { asString, gateReasonText, isRecord, pick, pickArr, pickBool, pickNum, pickStr, displayText } from '../../format.js';
import type { ShopEvaluation } from '../../types.js';
import { uniqueStrings, marginPercent, normalizeFees } from './product-fields.js';

function shopReason(value: unknown): string {
  const message = isRecord(value) ? pickStr(value, 'message') : asString(value);
  const code = pickStr(value, 'code') || message;
  return displayText(message.replace(/闸门/g, '检查')) || gateReasonText(code) || '请核对店铺和商品资料。';
}

export function shopBlockers(raw: unknown): string[] {
  return pickArr(raw, 'blockers').map(shopReason);
}

export function normalizeShopEvaluation(raw: unknown, id: string, shopId: number, site: string): ShopEvaluation {
  const shop = pick(raw, 'shop');
  if (pickStr(raw, 'productId') !== id || pickNum(raw, 'shopId') !== shopId ||
      (shop && (pickNum(shop, 'id') !== shopId || pickStr(shop, 'siteCode') !== site)) ||
      pickBool(raw, 'shopBound') === false || !Array.isArray(pick(raw, 'blockers'))) {
    throw new Error('未能核对目标店铺，请刷新后重试。');
  }
  const fees = normalizeFees(raw);
  const warnings = pickArr(raw, 'warnings').map(shopReason);
  if (pickBool(raw, 'fxVerified') === false) warnings.push('汇率待核实，请核对后再上架。');
  return {
    ...fees, shopId, feeTier: fees.feeTier || pickStr(shop, 'shopFeeTier', 'listingTier'),
    profitCny: pickNum(raw, 'netProfitCny', 'netProfit'),
    profitMarginPct: marginPercent([raw]),
    blockers: shopBlockers(raw), warnings: uniqueStrings(warnings.filter(w => w !== fees.feeWarning)),
  };
}
