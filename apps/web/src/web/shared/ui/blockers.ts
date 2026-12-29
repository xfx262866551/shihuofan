import { displayText, pickStr } from '../../format.js';
import type { ExportBlocker } from '../../types.js';

const messages = new Map(Object.entries({
  archived: '这款商品已归档，请先恢复。',
  sandbox_environment: '演示商品不能用于正式上架。',
  not_approved: '请先核对商品资料，确认拍板。',
  profit_blocked: '利润检查未通过，请核对售价和成本。',
  profit_missing: '还没有利润结果，请补齐资料后重算。',
  profit_unverified: '利润还没核实，请核对报价和费用。',
  fx_stale: '汇率已过期，请更新后再算。',
  fx_unverified: '汇率还没核实，请先确认。',
  media_unreviewed: '商品图片还没有全部审核通过。',
  missing_evidence: '卖点依据还不齐，请补齐后再审核。',
  image_fallback: '请把占位图换成真实商品图。',
  image_unchecked: '请先核对商品图片。',
  compliance_blocked: '合规检查未通过，请核对商品和图片。',
  source_unmatched: '还没确认同款，请核对货源和规格。',
  demo_quote: '请把演示报价换成真实报价。',
  quote_unconfirmed: '请先核对并确认拿货报价。',
  media_stale: '卖点依据已更新，请重新审核标黄的图片。',
}));

export function exportBlocker(raw: unknown): ExportBlocker {
  const code = typeof raw === 'string' ? raw : pickStr(raw, 'code');
  const message = displayText(pickStr(raw, 'message').replace(/闸门/g, '检查'));
  const fallback = messages.get(code) ?? '还有资料需要核对，请刷新商品详情。';
  return { code, message: code === 'media_stale' ? fallback : message || fallback };
}
