import { productCapabilities } from './capabilities.js';
import { exportBlocker } from '../ui/blockers.js';
import { asArray, asNumber, asString, dig, digBool, firstDefined, gateMeta, isHardReason, isProfitRisk, isRecord, pick, pickArr, pickBool, pickNum, pickStr, productStatusLabel, riskTagLabel, displayText, productImageSrc } from '../../format.js';
import { siteInfo } from '../../sites.js';
import type { GateKey, ProductDetailView, ProductView, Distribution } from '../../types.js';
import { buildEvaluation } from './evaluation.js';
import { normalizeClaims, normalizeMedia } from './evidence.js';
import { normalizeQuotes } from './quotes.js';
import { mapGateValue, stringList, uniqueStrings, firstNumFrom, marginPercent, riskCodesOf, reasonCodes, issueKeys, warningKeys, matchedQuote, resolveFeeCodes, normalizeFees } from './product-fields.js';

function fallbackMarked(value: unknown): boolean {
  if (typeof value === 'string') return /\b(image_fallback|placeholder|fallback_image)\b|^fallback$|占位图|^\/api\/mock-assets\/|^mock:\/\//i.test(value);
  if (Array.isArray(value)) return value.some(fallbackMarked);
  if (!isRecord(value)) return false;
  return ['image_fallback', 'imageFallback', 'isFallbackImage', 'isPlaceholder', 'is_placeholder', 'placeholder', 'fallback', 'isFallback', 'is_fallback']
    .some(key => pickBool(value, key) === true) ||
    ['code', 'type', 'kind', 'status', 'source', 'provider', 'url', 'assetUrl', 'storageUrl', 'storage_url', 'flags', 'warnings', 'riskTags', 'message', 'reason', 'label',
      'metrics', 'metadata', 'meta', 'mediaAssets', 'media_assets'].some(key => fallbackMarked(value[key]));
}

const hasCjk = (value: string): boolean => /[\u3400-\u4dbf\u4e00-\u9fff]/.test(value);

const extractTitles = (raw: Record<string, unknown>): { vi: string; zh: string } => {
  let vi = '';
  let zh = '';
  const titleObj = pick(raw, 'title', 'name');
  if (isRecord(titleObj)) {
    vi = asString(firstDefined(pick(titleObj, 'vi', 'viTitle', 'vi_title', 'vn', 'original')));
    zh = asString(firstDefined(pick(titleObj, 'zh', 'zhTitle', 'zh_title', 'cn', 'translated')));
  }
  if (!vi) {
    vi = asString(firstDefined(
      pick(raw, 'titleVi', 'viTitle', 'title_vi', 'vi_title', 'titleVn', 'title_vn', 'nameVi', 'name_vi'),
      pick(raw, 'viTitleTranslated'),
      isRecord(titleObj) ? undefined : titleObj,
      pick(raw, 'productTitle', 'product_title', 'originalTitle', 'original_title'),
      dig(raw, 'metrics', 'titleVi'),
      dig(raw, 'copy', 'titleVi'),
      dig(raw, 'product', 'titleVi'),
      dig(raw, 'product', 'title'),
    ));
  }
  if (!zh) {
    zh = asString(firstDefined(
      pick(raw, 'titleZh', 'zhTitle', 'title_zh', 'zh_title', 'titleCn', 'title_cn', 'nameZh', 'name_zh'),
      dig(raw, 'metrics', 'titleZh'),
      dig(raw, 'copy', 'titleZh'),
      dig(raw, 'product', 'titleZh'),
      dig(raw, 'product', 'title_zh'),
      dig(raw, 'translations', 'zh'),
      dig(raw, 'translations', 'zh-CN'),
      dig(raw, 'i18n', 'zh'),
      dig(raw, 'titleTranslation', 'zh'),
    ));
  }
  if (!vi && zh) vi = zh;
  if (!vi) vi = '未命名商品';
  // Only treat the translation as missing when it merely repeats a non-Chinese source title.
  if (zh && zh === vi && !hasCjk(zh)) zh = '';
  return { vi, zh };
};

const firstMediaUrl = (raw: Record<string, unknown>): string => {
  const list = firstDefined(pick(raw, 'mediaAssets', 'media_assets'), pick(raw, 'images'), pick(raw, 'media'));
  if (!Array.isArray(list)) return '';
  const urls: string[] = [];
  for (const item of list) {
    if (isRecord(item) && (item.assetKind === 'stitched_review' || item.stale === true)) continue;
    const url = asString(isRecord(item) ? pick(item, 'url', 'imageUrl', 'image_url', 'src', 'assetUrl', 'asset_url', 'storageUrl', 'storage_url') : item);
    if (url) urls.push(url);
  }
  return urls[0] ?? '';
};

const deriveProductGate = (raw: Record<string, unknown>, evalObj: Record<string, unknown>, tags: string[]): GateKey => {
  if (tags.includes('旧去重结果待复核') || tags.includes('正式商品混入演示数据')) return 'warn';
  let gate: GateKey = 'unknown';
  const candidates = [
    pick(raw, 'gateResult', 'gate_result', 'gate', 'gateStatus', 'gate_status', 'gateVerdict', 'verdict'),
    pick(evalObj, 'gateResult', 'gate_result', 'gate', 'gateStatus', 'gate_status', 'verdict', 'result', 'status', 'level'),
    ['rule_rejected', 'rejected'].includes(pickStr(raw, 'status')) ? undefined : pick(raw, 'status', 'reviewStatus', 'review_status'),
  ];
  for (const candidate of candidates) {
    const mapped = mapGateValue(candidate);
    if (mapped !== 'unknown') { gate = mapped; break; }
  }
  const tagText = tags.join(' ');
  const sensitiveFlag =
    /敏感|违禁|禁售|需特殊资质|不合规|品牌黑名单|视觉驳回/.test(tagText) ||
    /^(battery|liquid|magnetic|powder|restricted|prohibited)$/.test(pickStr(raw, 'cargoType', 'cargo_type')) ||
    asString(pick(raw, 'status', 'reviewStatus', 'review_status')).toLowerCase() === 'compliance_blocked' ||
    pickBool(raw, 'sensitive', 'isSensitive', 'is_sensitive', 'sensitiveBlocked', 'sensitive_blocked') === true ||
    digBool(raw, 'evaluation', 'sensitive') === true ||
    digBool(raw, 'flags', 'sensitive') === true;
  const duplicateFlag =
    tags.some((tag) => /重复/.test(tag) && !tag.includes('没做成')) ||
    Boolean(pick(raw, 'visualDupOf', 'visual_dup_of')) || pickStr(raw, 'status') === 'visual_duped' ||
    pickBool(raw, 'duplicate', 'isDuplicate', 'is_duplicate', 'visualDuplicate', 'visual_duplicate') === true ||
    digBool(raw, 'evaluation', 'duplicate') === true ||
    digBool(raw, 'flags', 'duplicate') === true;
  if (sensitiveFlag) return 'sensitive';
  if (duplicateFlag) return 'duplicate';
  return gate;
};

const primaryQuotePriceOf = (raw: Record<string, unknown>): number | null => {
  const direct = pickNum(raw, 'primaryPriceCny', 'primary_price_cny', 'primaryCostCny', 'primary_cost_cny', 'sourcePriceCny', 'source_price_cny', 'purchasePriceCny', 'purchase_price_cny');
  if (direct !== null) return direct;
  const primary = firstDefined(
    pick(raw, 'primarySourcing', 'primary_sourcing'),
    pick(raw, 'primaryQuote', 'primary_quote'),
    dig(raw, 'sourcing', 'primary'),
    dig(raw, 'sourcing', 'primaryQuote'),
  );
  const nested = pickNum(primary, 'priceCny', 'price_cny', 'price', 'unitPriceCny', 'purchasePriceCny', 'costCny');
  if (nested !== null) return nested;
  return null;
};

export const normalizeProduct = (rawInput: unknown): ProductView => {
  const raw: Record<string, unknown> = isRecord(rawInput) ? rawInput : {};
  const merged: Record<string, unknown> = isRecord(raw.product) ? { ...raw.product, ...raw } : raw;
  const evalObj = firstDefined(
    isRecord(merged.evaluation) ? merged.evaluation : undefined,
    isRecord(merged.profitEvaluation) ? merged.profitEvaluation : undefined,
    isRecord(merged.profit) ? merged.profit : undefined,
    {},
  ) as Record<string, unknown>;
  const codes = riskCodesOf(merged, evalObj);
  const tags = uniqueStrings(codes.filter(code => !isProfitRisk(code)).map(riskTagLabel));
  const reasons = [...codes, ...reasonCodes(merged, evalObj, [...issueKeys, ...warningKeys])];
  const titles = extractTitles(merged);
  const metrics = isRecord(merged.metrics) ? merged.metrics : {};
  const siteCode = pickStr(merged, 'siteCode', 'sourceSiteCode', 'site_code', 'source_site_code') || 'VN';
  const currency = (pickStr(merged, 'currency') || siteInfo(siteCode).currency).toUpperCase();
  const price = firstNumFrom([merged, evalObj, metrics], ['price', 'salePrice', 'currentPrice', 'priceVnd', 'salePriceVnd', 'price_vnd', 'sale_price_vnd']);
  const priceCny = firstNumFrom([evalObj, merged], ['revenueCny', 'revenue_cny', 'salePriceCny', 'sale_price_cny', 'priceCny', 'price_cny']);
  const sales = firstNumFrom([merged, metrics], ['unitsSold', 'units_sold', 'sales', 'salesCount', 'sales_count', 'monthlySales', 'monthly_sales', 'sold', 'salesVolume', 'sales_volume', 'volume']);
  const profit = firstNumFrom([evalObj, merged], ['netProfitCny', 'net_profit_cny', 'netProfit', 'profitCny', 'profit_cny', 'grossProfitCny', 'estimatedProfitCny', 'expectedProfitCny', 'profit']);
  const statusRaw = pickStr(merged, 'status', 'reviewStatus', 'review_status');
  const sources = [merged, metrics, evalObj];
  const rejectReasons = [merged, metrics].map(s => pickStr(s, 'visionRejectReason').trim()).filter(Boolean);
  const visionRejectReason = rejectReasons.map(r => displayText(r)).find(Boolean) ?? '';
  const initialGate = merged.capabilities
    ? mapGateValue(firstDefined(merged.gate, merged.gateResult, evalObj.gate, evalObj.gateResult, statusRaw))
    : rejectReasons.length || codes.includes('vision_rejected') ? 'sensitive' : deriveProductGate(merged, evalObj, tags);
  const screened = initialGate === 'sensitive' || initialGate === 'duplicate';
  const quotes = normalizeQuotes(merged);
  const primary = matchedQuote(quotes);
  const reported = sources.map(s => s.profitConfidence).find(c => c === 'decidable' || c === 'needs_data' || c === 'confirmed_loss');
  // List records omit the quotes array. A missing array alone is not evidence of a mismatch.
  const unconfirmed = !merged.capabilities && !screened && !primary && (quotes.length > 0 || Array.isArray(merged.quotes) || merged.quoteCount === 0
    || (!reported && codes.includes('verify_quote') && statusRaw !== 'approved'));
  const { resolve } = resolveFeeCodes(evalObj);
  const missing = uniqueStrings([
    ...sources.flatMap(s => stringList(s.missingDataReasons)),
    ...reasons.filter(r => /^(source_unmatched|fee_rule_missing|missing_fx|missing_evidence)(:|$)/.test(r)),
    ...(unconfirmed ? ['source_unmatched'] : []),
  ].map(resolve));
  const missingDataReasons = missing.some(r => r.startsWith('fee_rule_missing:'))
    ? missing.filter(r => r !== 'fee_rule_missing') : missing;
  // A missing input invalidates even a negative amount left by a previous calculation.
  const loss = profit !== null ? profit < 0 : reasons.some(r => /^(negative_profit|loss_at_base)(:|$)/.test(r));
  const profitConfidence = merged.capabilities ? reported ?? (profit === null ? null : 'decidable') : missingDataReasons.length ? 'needs_data'
    : reported ?? (screened ? null : loss ? 'confirmed_loss' : profit === null ? 'needs_data' : 'decidable');
  const pending = profitConfidence === 'needs_data';
  const gate = merged.capabilities || screened ? initialGate : pending ? 'warn'
    : profitConfidence === 'confirmed_loss' || reasons.some(isHardReason) ? 'block' : initialGate;
  const primaryPriceCny = missingDataReasons.includes('source_unmatched') ? null : primary?.priceCny ?? primaryQuotePriceOf(merged)
    ?? firstNumFrom([evalObj, evalObj.inputSnapshot], ['purchaseCny', 'purchase_cny', 'purchaseCostCny', 'purchase_cost_cny', 'sourcingCostCny', 'costCny']);
  const id = asString(pick(merged, 'id', 'productId', 'product_id', 'signalId'), 'unknown');
  const imageUrl = productImageSrc(id, merged.sourceImageProxyUrl, firstDefined(
    pick(merged, 'sourceImageUrl', 'imageUrl', 'image_url', 'coverUrl', 'cover_url', 'mainImage', 'main_image', 'thumbnail', 'thumbnailUrl', 'thumbUrl'),
    dig(merged, 'cover', 'url'),
    dig(merged, 'image', 'url'),
    firstMediaUrl(merged),
  ));
  return {
    id,
    capabilities: productCapabilities(merged.capabilities),
    exportBlockers: pickArr(merged, 'exportBlockers').map(exportBlocker),
    dataEnvironment: (merged.dataEnvironment ?? merged.triggerMode) === 'sandbox' ? 'sandbox' : 'live',
    evidenceVersion: pickNum(merged, 'evidenceVersion'),
    ...normalizeFees(merged, evalObj),
    provisional: pickBool(evalObj, 'provisional') ?? pickBool(merged, 'provisional') ?? true,
    titleVi: titles.vi,
    titleZh: titles.zh,
    siteCode, currency, price, priceVnd: price,
    priceCny,
    sales,
    quotes,
    profitConfidence,
    missingDataReasons,
    visionRejectReason,
    profitCny: pending ? null : profit,
    profitMarginPct: pending ? null : marginPercent([evalObj, merged, metrics]),
    primaryPriceCny,
    gate,
    gateText: gateMeta(gate).text,
    hasFallbackImage: merged.capabilities
      ? pickArr(merged, 'exportBlockers').some(b => pickStr(b, 'code') === 'image_fallback')
      : codes.includes('image_fallback') || fallbackMarked(merged) || fallbackMarked(evalObj),
    statusRaw,
    statusText: pending && !screened && ['rule_rejected', 'evaluated', 'ready', 'sourced'].includes(statusRaw)
      ? '待补资料' : productStatusLabel(statusRaw),
    riskTags: tags,
    imageUrl,
    batchRef: pickStr(merged, 'batchRef', 'batch_ref', 'batch', 'runId', 'run_id', 'roundCode', 'round_code'),
    category: pickStr(merged, 'category', 'categoryName', 'category_name', 'niche'),
    updatedAt: pickStr(merged, 'updatedAt', 'updated_at', 'createdAt', 'created_at', 'evaluatedAt', 'evaluated_at'),
    raw: merged,
  };
};

export const normalizeProductList = (json: unknown) => {
  const root = isRecord(json) ? json : {};
  const rawItems = Array.isArray(json) ? json : asArray(firstDefined(pick(root, 'items'), pick(root, 'products'), pick(root, 'data'), pick(root, 'rows')));
  const items = rawItems.filter(isRecord).map(normalizeProduct);
  const total = pickNum(root, 'total', 'count', 'totalCount', 'total_count') ?? items.length;
  const archivedCount = pickNum(root, 'archivedCount') ?? 0;
  return { items, total, archivedCount };
};

export const normalizeProductDetail = (rawInput: unknown): ProductDetailView => {
  const envelope = isRecord(rawInput) ? rawInput : {};
  const { item, ...metadata } = envelope;
  const raw = isRecord(item) ? { ...item, ...metadata } : envelope;
  const base = normalizeProduct(raw);
  const evaluation = buildEvaluation(isRecord(base.raw) ? base.raw : raw, base);
  const claims = normalizeClaims(raw);
  const { media, extraMedia, reviewGrid } = normalizeMedia(raw);
  const price = base.price ?? evaluation.salePriceVnd;
  const shopDistributions: Distribution[] = [];
  for (const row of pickArr(raw, 'shopDistributions')) {
    if (!isRecord(row) || (row.siteCode && row.siteCode !== base.siteCode)) continue;
    const shopAccountId = pickNum(row, 'shopAccountId');
    if (shopAccountId && Number.isSafeInteger(shopAccountId)) shopDistributions.push({
      shopAccountId, shopName: pickStr(row, 'shopName'), status: pickStr(row, 'status'),
      inFlight: row.inFlight === true, jobStatus: pickStr(row, 'jobStatus'),
      simulated: /^tt-[a-z]{2}-sim-/i.test(pickStr(row, 'remoteItemId')),
      listingTier: row.listingTier === 'mall' ? 'mall' : 'non_mall',
    });
  }
  const priceCny = base.priceCny ?? evaluation.salePriceCny;
  const pending = base.profitConfidence === 'needs_data';
  const profitCny = pending ? null : base.profitCny ?? evaluation.profitCny;
  const profitMarginPct = pending ? null : base.profitMarginPct ?? evaluation.profitMarginPct;
  const primaryPriceCny = base.missingDataReasons.includes('source_unmatched') ? null : base.primaryPriceCny ?? evaluation.purchaseCostCny;
  const gate: GateKey = base.gate !== 'unknown' ? base.gate : evaluation.gate;
  const unverifiedClaims = claims.filter((c) => c.status !== 'verified');
  const warnings = uniqueStrings([
    ...evaluation.warnings,
    ...(unverifiedClaims.length > 0 ? ['有 ' + unverifiedClaims.length + ' 条卖点还没核实依据，建议人工确认后再上架'] : []),
  ]);
  const unverified = evaluation.unverified || unverifiedClaims.length > 0;
  const feishuSynced = base.dataEnvironment === 'sandbox' ? false : pickBool(raw, 'feishuSynced', 'feishu_synced')
    ?? digBool(raw, 'feishu', 'synced')
    ?? digBool(raw, 'feishuSync', 'synced');
  const recommendation = asString(firstDefined(pick(raw, 'recommendation'), dig(raw, 'metrics', 'recommendation'), dig(raw, 'copy', 'recommendation'))).trim();
  const descriptionVi = asString(firstDefined(pick(raw, 'descriptionVi', 'description_vi'), dig(raw, 'metrics', 'descriptionVi'), dig(raw, 'copy', 'descriptionVi'))).trim();
  const score = pickNum(raw, 'score', 'matchScore') ?? asNumber(dig(raw, 'metrics', 'score'));
  return {
    ...base,
    price, priceVnd: price, shopDistributions,
    priceCny,
    profitCny,
    profitMarginPct,
    primaryPriceCny,
    gate,
    gateText: gateMeta(gate).text,
    evaluation: { ...evaluation, warnings, unverified },
    claims,
    media,
    extraMedia,
    reviewGrid,
    feishuSynced,
    recommendation,
    descriptionVi,
    score,
  };
};
