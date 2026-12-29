import { and, desc, eq, sql } from 'drizzle-orm';
import { FX_FRESHNESS_DAYS, getSiteConfig, isEnabledSite, isVerifiedFx } from '@selection/core';
import type { Database } from './runtime.js';
import { feeRules, fxRates } from './schema.js';

type Rule = typeof feeRules.$inferSelect;
type Fx = typeof fxRates.$inferSelect;
export type FeeRuleView = Omit<Rule, 'id' | 'params'> & { id: number; params: Record<string, unknown> };
export type FxRateView = Omit<Fx, 'id'> & { id: number; verified: boolean; fresh: boolean };
export class FeeError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}
const fields = ['platform','siteCode','ruleType','categoryScope','listingTier','rate','fixedAmount',
  'thresholdAmount','currency','weightBandMinG','weightBandMaxG','effectiveFrom','effectiveTo','verifiedStatus','sourceNote'] as const;
export const feeFields = [...fields, 'updatedBy', 'perKgCny', 'params'];

// Preserve numeric strings, including the ten decimal places of VND/CNY.
function view(rule: Rule): FeeRuleView {
  const params = rule.params && typeof rule.params === 'object' && !Array.isArray(rule.params)
    ? rule.params as Record<string, unknown> : {};
  return { ...rule, id: Number(rule.id), params };
}
function viewFx(rate: Fx): FxRateView {
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  const earliest = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(),
    now.getUTCDate() - FX_FRESHNESS_DAYS)).toISOString().slice(0, 10);
  const verified = isVerifiedFx({ source: rate.source });
  return { ...rate, id: Number(rate.id), verified,
    fresh: verified && rate.asOf >= earliest && rate.asOf <= today };
}
export async function listFees({ db }: Database, platform?: string, siteCode = 'VN', listingTier = 'non_mall',
  options: { includeInactive?: boolean } = {}) {
  const site = getSiteConfig(siteCode);
  const tier = listingTier === 'all' ? undefined : listingTier;
  if (tier !== undefined && tier !== 'non_mall' && tier !== 'mall') throw new FeeError('listingTier 无效');
  const rows = await db.select().from(feeRules).where(and(
    platform ? eq(feeRules.platform, platform) : undefined,
    eq(feeRules.siteCode, site.code),
    tier ? eq(feeRules.listingTier, tier) : undefined,
    options.includeInactive ? undefined : sql`${feeRules.effectiveFrom} <= (now() AT TIME ZONE 'Asia/Shanghai')::date
      AND (${feeRules.effectiveTo} IS NULL OR ${feeRules.effectiveTo} >= (now() AT TIME ZONE 'Asia/Shanghai')::date)`,
  )).orderBy(desc(feeRules.effectiveFrom), feeRules.id);
  const rates = await db.select().from(fxRates).orderBy(desc(fxRates.asOf), fxRates.id);
  // Keep the requested site's currency first while preserving the legacy full list for old screens.
  const ordered = [...rates].sort((a, b) => Number(b.baseCurrency === site.currency) - Number(a.baseCurrency === site.currency));
  return { items: rows.map(view), fxRates: ordered.map(viewFx) };
}

export async function listSiteFxRates({ db }: Database, siteCode = 'VN') {
  const site = getSiteConfig(siteCode);
  const rates = await db.select().from(fxRates).where(eq(fxRates.baseCurrency, site.currency))
    .orderBy(desc(fxRates.asOf), fxRates.id);
  return rates.map(viewFx);
}

export async function saveSiteFxRate({ db }: Database, siteCode: string, input: {
  rate: string; source?: string; asOf?: string; quoteCurrency?: string;
}) {
  const site = getSiteConfig(siteCode);
  const rate = amount(input.rate, 'rate', 10);
  if (rate === null || Number(rate) <= 0) throw new FeeError('汇率须为正数');
  const source = text(input.source ?? 'manual', 'source', 64) || 'manual';
  const asOf = input.asOf === undefined
    ? new Date().toISOString().slice(0, 10) : date(input.asOf, 'asOf');
  const quoteCurrency = text(input.quoteCurrency ?? 'CNY', 'quoteCurrency', 3) || 'CNY';
  if (!/^[A-Z]{3}$/.test(quoteCurrency) || quoteCurrency === site.currency) throw new FeeError('汇率币种无效');
  const [row] = await db.insert(fxRates).values({ baseCurrency: site.currency, quoteCurrency, rate, source, asOf })
    .onConflictDoUpdate({ target: [fxRates.baseCurrency, fxRates.quoteCurrency, fxRates.asOf],
      set: { rate, source, fetchedAt: new Date() } }).returning();
  return row ? { ...row, id: Number(row.id) } : null;
}

function text(v: unknown, name: string, max = 128) {
  if (v == null) return '';
  if (typeof v !== 'string' || v.length > max || v.includes('\0')) throw new FeeError(name + ' 文本无效或过长');
  return v.trim();
}
function amount(v: unknown, name: string, scale: number) {
  if (v == null || v === '') return null;
  const s = typeof v === 'number' ? String(v) : text(v, name);
  if (!/^\d{1,10}(?:\.\d+)?$/.test(s) || (s.split('.')[1]?.length ?? 0) > scale)
    throw new FeeError(name + ' 须为非负数，最多 ' + scale + ' 位小数');
  return s;
}
function grams(v: unknown, name: string) {
  const value = amount(v, name, 0);
  if (value === null) return null;
  if (Number(value) > 2147483647) throw new FeeError(name + ' 超出克重上限');
  return Number(value);
}
function date(v: unknown, name: string) {
  const s = text(v, name);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || s.startsWith('0000') || !Number.isFinite(Date.parse(s))
      || new Date(s).toISOString().slice(0,10) !== s) throw new FeeError(name + ' 须为有效日期 YYYY-MM-DD');
  return s;
}
function validate(row: Record<string, unknown>) {
  const platform = text(row.platform, 'platform');
  const siteCode = text(row.siteCode, 'siteCode');
  const ruleType = text(row.ruleType, 'ruleType');
  const currency = text(row.currency, 'currency') || null;
  const verifiedStatus = text(row.verifiedStatus, 'verifiedStatus') || 'unverified';
  if (!['tiktok_shop','manual_export','mercadolibre'].includes(platform)) throw new FeeError('platform 无效');
  if (!/^[A-Z]{2}$/.test(siteCode) || (platform === 'tiktok_shop' && !isEnabledSite(siteCode)))
    throw new FeeError('siteCode 无效');
  if (!feeRules.ruleType.enumValues!.includes(ruleType as Rule['ruleType'])) throw new FeeError('ruleType 无效');
  if (currency && !/^[A-Z]{3}$/.test(currency)) throw new FeeError('currency 须为三位大写币种代码');
  if (verifiedStatus !== 'verified' && verifiedStatus !== 'unverified') throw new FeeError('verifiedStatus 无效');
  const effectiveFrom = date(row.effectiveFrom, 'effectiveFrom');
  const effectiveTo = row.effectiveTo == null || row.effectiveTo === '' ? null : date(row.effectiveTo, 'effectiveTo');
  if (effectiveTo && effectiveTo < effectiveFrom) throw new FeeError('生效结束日早于开始日');
  const weightBandMinG = grams(row.weightBandMinG, 'weightBandMinG');
  const weightBandMaxG = grams(row.weightBandMaxG, 'weightBandMaxG');
  if (weightBandMinG !== null && weightBandMaxG !== null && weightBandMaxG < weightBandMinG)
    throw new FeeError('重量上限小于下限');
  const rate = amount(row.rate, 'rate', 6);
  const fixedAmount = amount(row.fixedAmount, 'fixedAmount', 4);
  const thresholdAmount = amount(row.thresholdAmount, 'thresholdAmount', 2);
  if (rate !== null && Number(rate) > 1) throw new FeeError('rate 应在 0 到 1 之间');
  const rawParams = row.params;
  if (rawParams !== undefined && rawParams !== null && (typeof rawParams !== 'object' || Array.isArray(rawParams)))
    throw new FeeError('params 须为对象');
  const params: Record<string, unknown> = rawParams && typeof rawParams === 'object'
    ? { ...(rawParams as Record<string, unknown>) } : {};
  const hasExplicitPerKg = Object.prototype.hasOwnProperty.call(row, 'perKgCny');
  const explicitPerKg = hasExplicitPerKg ? row.perKgCny : undefined;
  const aliasPerKg = params.perKgCny ?? params.per_kg_cny;
  let perKgCny: string | null = null;
  if (ruleType === 'shipping_rate_card') {
    const candidate = hasExplicitPerKg
      ? (explicitPerKg === '' || explicitPerKg === null ? null : explicitPerKg)
      : (aliasPerKg === '' || aliasPerKg === null || aliasPerKg === undefined ? null : aliasPerKg);
    perKgCny = amount(candidate, 'perKgCny', 6);
    delete params.per_kg_cny;
    if (perKgCny === null) delete params.perKgCny;
    else params.perKgCny = perKgCny;
  } else if (hasExplicitPerKg && explicitPerKg !== undefined && explicitPerKg !== null && explicitPerKg !== '') {
    throw new FeeError('仅跨境运费表支持 perKgCny');
  }
  if (ruleType === 'shipping_rate_card' && currency !== 'CNY')
    throw new FeeError('跨境运费表币种必须为 CNY');
  if (['commission','transaction_fee','fx_loss'].includes(ruleType) && rate === null) throw new FeeError('缺少 rate');
  if (ruleType === 'fixed_fee_low_price' && fixedAmount === null) throw new FeeError('缺少 fixedAmount');
  if ((fixedAmount !== null || thresholdAmount !== null || perKgCny !== null || ruleType === 'shipping_rate_card') && !currency)
    throw new FeeError('金额或运费价卡须指定 currency');
  if (rate === null && fixedAmount === null && thresholdAmount === null && perKgCny === null
      && !(ruleType === 'shipping_rate_card' && verifiedStatus === 'unverified'))
    throw new FeeError('缺少费率或金额');
  const listingTier = text(row.listingTier, 'listingTier') || 'non_mall';
  if (!['non_mall', 'mall'].includes(listingTier)) throw new FeeError('listingTier 无效');
  return {
    platform, siteCode, ruleType: ruleType as Rule['ruleType'], currency, rate, fixedAmount, thresholdAmount,
    categoryScope: text(row.categoryScope, 'categoryScope', 512), listingTier, params,
    effectiveFrom, effectiveTo, weightBandMinG, weightBandMaxG, verifiedStatus: verifiedStatus as Rule['verifiedStatus'],
    sourceNote: text(row.sourceNote, 'sourceNote', 2000) || null, updatedBy: text(row.updatedBy, 'updatedBy') || null,
    updatedAt: new Date(),
  };
}

export async function saveFee({ db }: Database, input: Record<string, unknown>, id?: bigint) {
  try {
    if (id === undefined) {
      const [row] = await db.insert(feeRules).values(validate(input)).returning();
      return view(row!);
    }
    if (!Object.keys(input).length) throw new FeeError('请提供修改字段');
    return await db.transaction(async tx => {
      const [old] = await tx.select().from(feeRules).where(eq(feeRules.id, id)).for('update');
      if (!old) throw new FeeError('未找到价卡', 404);
      const [row] = await tx.update(feeRules).set(validate({ ...old, ...input })).where(eq(feeRules.id, id)).returning();
      return view(row!);
    });
  } catch (error) {
    // The database enforces both inclusive date and gram ranges, including concurrent writes.
    const cause = (error instanceof Error ? error.cause ?? error : error) as { code?: string };
    if (cause?.code === '23505') throw new FeeError('已存在相同的费率规则，请直接修改原记录', 409);
    if (cause?.code === '23P01') throw new FeeError('有效日期或重量区间与现有规则重叠', 409);
    throw error;
  }
}

// Track physical lines even inside quoted notes. Invalid records never become partial writes.
function* records(csv: string) {
  const lines = csv.replace(/^\uFEFF/, '').split(/\r\n?|\n/);
  if (lines.at(-1) === '') lines.pop();
  let cells: string[] = [], value = '', quoted = false, closed = false, row = 1;
  for (const [i, line] of lines.entries()) {
    let message = '';
    for (let j = 0; j < line.length; j++) {
      const c = line[j]!;
      if (quoted) {
        if (c !== '"') value += c;
        else if (line[j + 1] === '"') { value += '"'; j++; }
        else { quoted = false; closed = true; }
      } else if (c === ',') {
        cells.push(value);
        value = '';
        closed = false;
      } else if (closed || (c === '"' && value)) {
        message = '引号位置无效';
        break;
      } else if (c === '"') quoted = true;
      else value += c;
    }
    if (quoted && i + 1 < lines.length) { value += '\n'; continue; }
    cells.push(value);
    yield { row, cells, message: quoted ? '引号未闭合，至第 ' + (i + 1) + ' 行' : message };
    row = i + 2;
    cells = [];
    value = '';
    closed = false;
  }
}

export async function importFees(store: Database, csv: unknown, updatedBy?: unknown) {
  if (typeof csv !== 'string' || !csv.trim()) throw new FeeError('缺少 CSV 内容');
  const author = text(updatedBy, 'updatedBy');
  const items: FeeRuleView[] = [];
  const errors: { row: number; message: string }[] = [];
  const header = fields.map(k => k.replace(/[A-Z]/g, c => '_' + c.toLowerCase()));
  for (const { row, cells, message } of records(csv)) {
    if (row === 1) {
      if (message || cells.length !== header.length || cells.some((v, i) => v.trim() !== header[i]))
        throw new FeeError('第 1 行表头应为 ' + header.join(','));
      continue;
    }
    try {
      if (message) throw new FeeError(message);
      if (cells.length !== fields.length) throw new FeeError('应有 ' + fields.length + ' 列，实际 ' + cells.length + ' 列');
      const input = Object.fromEntries(fields.map((name, i) => [name, cells[i]!.trim()]));
      items.push(await saveFee(store, { ...input, updatedBy: author }));
    } catch (e) {
      if (!(e instanceof FeeError)) throw e;
      errors.push({ row, message: e.message });
    }
  }
  return { imported: items.length, skipped: errors.length, errors, items };
}
