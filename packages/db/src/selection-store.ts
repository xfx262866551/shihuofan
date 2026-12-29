import { and, eq, sql } from 'drizzle-orm';
import { products, supplierQuotes, mediaAssets } from './schema.js';
import type { Database } from './runtime.js';
import { getSiteConfig, parseOutboundUrl, type SiteConfig } from '@selection/core';
import { checkManualProduct, LoopError } from './pipeline-store.js';

const cargoTypes = ['general','battery','liquid','magnetic','powder','restricted'] as const;
type Cargo = typeof cargoTypes[number];
const selectionTail = ['units_sold','category_path','cover_url','brand','cargo_type'] as const;

function text(value: unknown, name: string, max: number) {
  if (value == null) return '';
  if (typeof value !== 'string' || value.length > max || value.includes('\0')) throw new LoopError(name + ' 文本无效或过长');
  if (/^[=+@\-＝＋＠－]/u.test(value.trim())) throw new LoopError(name + '不能以公式符号开头');
  return value.trim();
}

function decimal(value: unknown, name: string, digits: number, scale: number, allowZero: boolean) {
  const raw = typeof value === 'number' ? String(value) : text(value, name, 40);
  if (!new RegExp('^\\d{1,' + digits + '}(?:\\.\\d{1,' + scale + '})?$').test(raw)) throw new LoopError(name + ' 须为非负数字，最多 ' + scale + ' 位小数');
  if (!allowZero && Number(raw) <= 0) throw new LoopError(name + ' 须大于 0');
  return raw;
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
        cells.push(value); value = ''; closed = false;
      } else if (closed || (c === '"' && value)) {
        message = '引号位置无效'; break;
      } else if (c === '"') quoted = true;
      else value += c;
    }
    if (quoted && i + 1 < lines.length) { value += '\n'; continue; }
    cells.push(value);
    yield { row, cells, message: quoted ? '引号未闭合，至第 ' + (i + 1) + ' 行' : message };
    row = i + 2; cells = []; value = ''; closed = false;
  }
}

// 手动/粘贴榜单 CSV 兜底建池：不调用任何外部选品 API，重复来源商品直接跳过。
export async function importSelections(store: Database, csv: unknown, sourceProvider?: unknown,
  checkCell?: (value: string) => void,
  siteCodeOrOptions: string | { siteCode?: string } = 'VN') {
  if (typeof csv !== 'string' || !csv.trim()) throw new LoopError('缺少 CSV 内容');
  const siteCode = typeof siteCodeOrOptions === 'string' ? siteCodeOrOptions : siteCodeOrOptions.siteCode ?? 'VN';
  let site: SiteConfig;
  try { site = getSiteConfig(siteCode); } catch { throw new LoopError('站点无效'); }
  if (!site.enabled) throw new LoopError('站点暂未启用');
  const priceColumn = site.code === 'VN' ? 'price_vnd' : 'price';
  const selectionHeader = ['source_product_id', 'title', priceColumn, ...selectionTail] as const;
  const acceptedPriceColumns = new Set([priceColumn, 'price', 'price_vnd', 'price_' + site.currency.toLowerCase()]);
  const chineseHeaders: readonly (readonly string[])[] = [
    ['商品编号'],
    ['商品名称'],
    ['售价', '售价（' + site.currencyName + '）', '售价(' + site.currencyName + ')',
      '售价（' + site.currency + '）', '售价(' + site.currency + ')'],
    ['销量'],
    ['类目', '商品分类'],
    ['主图链接', '封面链接'],
    ['品牌'],
    ['货物类型'],
  ];
  const headerMatches = (value: string, index: number) => {
    const trimmed = value.trim();
    if (index === 2) return acceptedPriceColumns.has(trimmed) || chineseHeaders[2]!.includes(trimmed);
    return trimmed === selectionHeader[index] || (chineseHeaders[index]?.includes(trimmed) ?? false);
  };
  const provider = sourceProvider == null || sourceProvider === '' ? 'csv_import' : text(sourceProvider, '商品来源', 40);
  if (!/^[a-z0-9_]{1,40}$/.test(provider) || /^(selection_|mock|sandbox)/.test(provider))
    throw new LoopError('商品来源无效，请避开自动选品和演示渠道');
  const items: { id: number; sourceProductId: string; title: string }[] = [];
  const errors: { row: number; message: string }[] = [];
  let duplicates = 0;
  const rows = [];
  for (const record of records(csv)) {
    if (rows.length > 1000) throw new LoopError('一次最多导入 1000 条商品，请分批上传', 413);
    // Scan before any inserts. Signed CDN query parameters belong only to the cover URL.
    if (checkCell) record.cells.forEach((value, i) => {
      const signedCover = selectionHeader[i] === 'cover_url' && /^https:\/\//i.test(value.trim());
      checkCell(signedCover ? value.split('?')[0]! : value);
    });
    rows.push(record);
  }
  if (rows.length < 2) throw new LoopError('请填写表头和至少一条商品');
  for (const { row, cells, message } of rows) {
    if (row === 1) {
      if (message || cells.length !== selectionHeader.length || cells.some((v, i) => !headerMatches(v, i)))
        throw new LoopError('第 1 行表头应为 ' + selectionHeader.join(','));
      continue;
    }
    try {
      if (message) throw new LoopError(message);
      if (cells.length !== selectionHeader.length) throw new LoopError('应有 ' + selectionHeader.length + ' 列，实际 ' + cells.length + ' 列');
      const input = Object.fromEntries(selectionHeader.map((name, i) => [name, cells[i]!.trim()]));
      const sourceProductId = text(input.source_product_id, '来源商品编号', 128);
      if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(sourceProductId) || /^[A-Z]{2}-DEMO-/i.test(sourceProductId))
        throw new LoopError('来源商品编号无效或属于演示商品');
      const title = text(input.title, '商品名称', 512);
      if (!title) throw new LoopError('请填写商品名称');
      const rawPrice = input[priceColumn] ?? '';
      const price = site.decimals === 0
        ? (/^\d{1,12}$/.test(rawPrice) && Number(rawPrice) > 0 ? String(BigInt(rawPrice)) : '')
        : (/^\d{1,10}(?:\.\d{1,2})?$/.test(rawPrice) && Number(rawPrice) > 0 ? decimal(rawPrice, '售价', 10, 2, false) : '');
      if (!price) throw new LoopError(site.decimals === 0
        ? '售价须用' + site.currencyName + '填写正整数'
        : '售价须用' + site.currencyName + '填写，最多两位小数');
      const units = input.units_sold === '' ? '0' : input.units_sold ?? '';
      if (!/^\d{1,9}$/.test(units)) throw new LoopError('销量须为非负整数');
      const category = text(input.category_path, '商品分类', 512);
      const cover = text(input.cover_url, '封面链接', 2048);
      if (cover) {
        try { parseOutboundUrl(cover, true); } catch { throw new LoopError('封面请填写公网安全链接（https 开头）'); }
      }
      const brand = text(input.brand, '品牌', 128);
      const cargo = input.cargo_type === '' ? 'general' : input.cargo_type ?? '';
      if (!cargoTypes.includes(cargo as Cargo)) throw new LoopError('货物类型无效');
      const [inserted] = await store.db.insert(products).values({
        sourceProvider: provider, sourcePlatform: 'tiktok_shop', sourceSiteCode: site.code, sourceProductId,
        title, coverUrl: cover || null, categoryPath: category, currency: site.currency,
        price, unitsSold: Number(units),
        cargoType: cargo as Cargo, status: 'discovered', riskFlags: [], metrics: brand ? { brand } : {},
      }).onConflictDoNothing().returning({ id: products.id, sourceProductId: products.sourceProductId, title: products.title });
      if (!inserted) { duplicates++; continue; }
      items.push({ id: Number(inserted.id), sourceProductId: inserted.sourceProductId, title: inserted.title });
    } catch (e) {
      if (!(e instanceof LoopError)) throw e;
      errors.push({ row, message: e.message });
    }
  }
  return { imported: items.length, duplicates, skipped: errors.length, errors, items };
}

export interface ManualQuoteInput {
  offerId?: unknown; detailUrl?: unknown; supplierName?: unknown; title?: unknown; spec?: unknown;
  unitPriceCny?: unknown; domesticShippingCny?: unknown; declaredWeightKg?: unknown;
  lengthCm?: unknown; widthCm?: unknown; heightCm?: unknown; moq?: unknown; isPrimary?: unknown;
}

// 人工粘贴 1688 链接 + 价格 + 规格 + 重量：解析 offer_id 后入库，一个商品最多 3 条报价。
export async function saveManualQuote(store: Database, productId: bigint, input: ManualQuoteInput) {
  if (input.isPrimary !== undefined && typeof input.isPrimary !== 'boolean') throw new LoopError('请选择是否设为主报价');
  const rawUrl = text(input.detailUrl, '商品链接', 2048);
  let offerId = typeof input.offerId === 'number' && Number.isSafeInteger(input.offerId) && input.offerId > 0
    ? String(input.offerId) : text(input.offerId, '商品编号', 20);
  if (rawUrl) {
    const match = /^https:\/\/detail\.1688\.com\/offer\/([1-9]\d{0,19})\.html(?:[?#][^\s\\]*)?$/i.exec(rawUrl);
    if (!match) throw new LoopError('请填写正确的 1688 商品详情链接');
    if (offerId && offerId !== match[1]) throw new LoopError('商品编号与链接不一致');
    offerId = match[1]!;
  }
  if (!/^[1-9]\d{0,19}$/.test(offerId)) throw new LoopError('请填写有效的 1688 商品编号');
  const detailUrl = 'https://detail.1688.com/offer/' + offerId + '.html';
  const supplierName = text(input.supplierName, '供应商名称', 200);
  if (!supplierName) throw new LoopError('请填写供应商名称');
  const title = text(input.title, '商品名称', 500);
  const spec = input.spec === undefined ? '标准款' : text(input.spec, '规格', 200);
  if (!spec) throw new LoopError('请填写商品规格');
  if (input.unitPriceCny == null || String(input.unitPriceCny).trim() === '') throw new LoopError('请填写采购单价');
  if (input.declaredWeightKg == null || String(input.declaredWeightKg).trim() === '') throw new LoopError('请填写商品重量');
  const unitPriceCny = decimal(input.unitPriceCny, '采购单价', 10, 2, false);
  const domesticShippingCny = input.domesticShippingCny === undefined ? '0' : decimal(input.domesticShippingCny, '国内运费', 10, 2, true);
  const declaredWeightKg = decimal(input.declaredWeightKg, '重量', 7, 3, false);
  const lengthCm = input.lengthCm === undefined ? '0' : decimal(input.lengthCm, '长度', 6, 2, false);
  const widthCm = input.widthCm === undefined ? '0' : decimal(input.widthCm, '宽度', 6, 2, false);
  const heightCm = input.heightCm === undefined ? '0' : decimal(input.heightCm, '高度', 6, 2, false);
  if (Number(declaredWeightKg) * 1.15 > 9999999.9 || Number(lengthCm) * Number(widthCm) * Number(heightCm) / 5000 > 9999999.9)
    throw new LoopError('计费重量过大，请核对重量和尺寸的单位');
  let moq: number | undefined;
  if (input.moq !== undefined && input.moq !== null && input.moq !== '') {
    const raw = typeof input.moq === 'number' ? String(input.moq) : text(input.moq, '起订量', 12);
    if (!/^\d{1,7}$/.test(raw) || Number(raw) < 1) throw new LoopError('起订量须为正整数');
    moq = Number(raw);
  }
  const quoteId = await store.db.transaction(async tx => {
    const [product] = await tx.select().from(products).where(eq(products.id, productId)).for('update');
    if (!product) throw new LoopError('未找到商品', 404);
    checkManualProduct(product);
    const existing = await tx.select().from(supplierQuotes).where(eq(supplierQuotes.productId, productId));
    const active = existing.filter(row => !row.archivedAt);
    if (active.some(row => (row.rawPayload as { sandbox?: boolean } | null)?.sandbox))
      throw new LoopError('演示报价不能和正式报价混用', 409);
    const same = existing.find(row => row.offerId === offerId && row.specSignature === spec);
    if ((!same || same.archivedAt) && active.length >= 3) throw new LoopError('一个商品最多保留 3 条报价', 409);
    const match = (same?.rawPayload as { matchStatus?: string } | null)?.matchStatus;
    if (match != null && match !== 'match')
      throw new LoopError('这条货源还没确认同款，不能用报价覆盖核验结果', 409);
    const wantPrimary = input.isPrimary === true || !active.some(row => row.isPrimary) || !!same?.isPrimary;
    let rank = same?.archivedAt ? null : same?.rankInProduct ?? null;
    if (rank === null) {
      await tx.update(supplierQuotes).set({ rankInProduct: null, isPrimary: false })
        .where(and(eq(supplierQuotes.productId, productId), sql`archived_at IS NOT NULL`));
      const used = new Set(active.map(row => row.rankInProduct).filter((value): value is number => value != null));
      const free = [1, 2, 3].find(value => !used.has(value));
      if (!free) throw new LoopError('一个商品最多保留 3 条报价', 409);
      rank = free;
    }
    if (wantPrimary) {
      await tx.update(supplierQuotes).set({ isPrimary: false, updatedAt: new Date() })
        .where(and(eq(supplierQuotes.productId, productId), eq(supplierQuotes.isPrimary, true)));
    }
    const payload = { provider: 'manual' as const, supplierName, offerId, detailUrl, unitPriceCny,
      domesticShippingCny, declaredWeightKg, lengthCm, widthCm, heightCm,
      ...([lengthCm, widthCm, heightCm].includes('0') ? { estimatedParcel: true } : {}),
      ...(title ? { title } : {}), ...(spec ? { spec } : {}), ...(moq !== undefined ? { moq } : {}),
      isPrimary: wantPrimary, rankInProduct: rank };
    const values = {
      productId, provider: 'manual' as const, offerId, detailUrl, supplierName, rankInProduct: rank,
      isPrimary: wantPrimary, unitPriceCny, specSignature: spec, declaredWeightKg,
      // The normalized columns accept only positive measurements or NULL.
      packageLengthCm: lengthCm === '0' ? null : lengthCm, packageWidthCm: widthCm === '0' ? null : widthCm,
      packageHeightCm: heightCm === '0' ? null : heightCm,
      moq: moq ?? null, rawPayload: payload, archivedAt: null, fetchedAt: new Date(), updatedAt: new Date(),
    };
    const [saved] = same
      ? await tx.update(supplierQuotes).set(values).where(eq(supplierQuotes.id, same.id)).returning({ id: supplierQuotes.id })
      : await tx.insert(supplierQuotes).values(values).returning({ id: supplierQuotes.id });
    const primaryPrice = wantPrimary ? unitPriceCny : active.find(row => row.isPrimary)?.unitPriceCny;
    const count = active.filter(row => row.id !== same?.id).length + 1;
    // Evidence for the old offer/spec cannot justify the new one. Preserve its assets for audit.
    if (wantPrimary) {
      await tx.update(mediaAssets).set({ status: 'archived', slot: sql`concat(slot, '-old-', id)` })
        .where(and(eq(mediaAssets.productId, productId), sql`status <> 'archived' AND asset_kind IN ('set_image','fission')`));
    }
    const summary = { quoteCount: count, primaryPriceCny: primaryPrice,
      ...(wantPrimary ? { gateResult: null, netProfitCny: null, netMarginRate: null,
        claimEvidence: [], mediaCount: 0, feishuSynced: false,
        missingDataReasons: [], profitConfidence: 'needs_data' } : {}) };
    await tx.update(products).set({ ...(wantPrimary ? {
      status: 'sourced' as const, riskFlags: [...new Set([...product.riskFlags, 'verify_quote',
        ...(product.batchRef ? ['missing_evidence'] : [])])],
    } : {}), updatedAt: new Date(),
      metrics: sql`metrics || ${JSON.stringify(summary)}::jsonb` }).where(eq(products.id, productId));
    return saved!.id;
  });
  return { id: Number(quoteId), offerId };
}
