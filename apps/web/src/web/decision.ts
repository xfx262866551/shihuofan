import type { ProductView } from './types.js';
import { fmtCny, missingDataLabel } from './format.js';

export const decisions = {
  try: { label: '可试卖', tone: 'ok', order: 0 },
  watch: { label: '观望', tone: 'warn', order: 1 },
  pending: { label: '需补数据', tone: 'warn', order: 2 },
  skip: { label: '确认亏损', tone: 'danger', order: 3 },
} as const;
export type Decision = keyof typeof decisions;
export type Advice = { key: Decision; reason: string };

export const tiers = {
  profit: { label: '利润款', min: 25, hint: '留足利润空间' },
  test: { label: '测款', min: 15, hint: '小批量试卖' },
  traffic: { label: '引流款', min: 8, hint: '先攒销量' },
} as const;
export type Tier = keyof typeof tiers;
export const tierKeys = Object.keys(tiers) as Tier[];

export function precheckMessage(p: ProductView): string {
  if (p.visionRejectReason) return '预审未通过：' + p.visionRejectReason;
  return p.gate === 'sensitive' ? '预审未通过：需核对合规风险' : '';
}

export function advise(p: ProductView, tier: Tier = 'profit'): Advice {
  // The tier is a display filter, never a permission or an export gate.
  const reason = p.exportBlockers[0]?.message;
  if (p.profitConfidence === 'needs_data') {
    return { key: 'pending', reason: reason || p.missingDataReasons.map(missingDataLabel).join('、') || '请先补齐报价和费用。' };
  }
  if (p.profitConfidence === 'confirmed_loss') {
    return { key: 'skip', reason: p.profitCny !== null && p.profitCny < 0
      ? '按当前售价，每件亏 ' + fmtCny(-p.profitCny) + '。' : '按当前售价卖出，收回的钱不够付成本。' };
  }
  if (reason) return { key: 'watch', reason };
  const { label, min, hint } = tiers[tier];
  if (p.profitMarginPct === null) return { key: 'watch', reason: '还没有净利率，请先核对利润单。' };
  if (p.profitMarginPct < min) return { key: 'watch', reason: '净利率还没到「' + label + '」的 ' + min + '%。' };
  return { key: 'try', reason: '净利率达到「' + label + '」标准，' + hint + '。' };
}
