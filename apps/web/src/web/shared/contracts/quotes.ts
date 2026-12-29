import { asNumber, asString, dig, firstDefined, isRecord, pick, pickBool, pickNum, pickStr, displayText, safeHttpUrl, safeUrl } from '../../format.js';
import type { QuoteView } from '../../types.js';

// ---------------------------------------------------------------------------
// Product detail: quotes, evaluation, claims, media
// ---------------------------------------------------------------------------

export const normalizeBuffer = (value: unknown): number | null => {
  const n = asNumber(value);
  if (n === null || n <= 0) return null;
  if (n < 1) return 1 + n;
  return n;
};

const pickGrams = (source: unknown, ...keys: string[]): number | null => {
  if (!isRecord(source)) return null;
  for (const key of keys) {
    const parsed = asNumber(source[key]);
    if (parsed === null) continue;
    if (/kg$/i.test(key) && !/grams?$|_g$/i.test(key)) return parsed * 1000;
    return parsed;
  }
  return null;
};

const collectQuotesRaw = (raw: Record<string, unknown>): unknown[] => {
  const direct = firstDefined(
    pick(raw, 'quotes'),
    pick(raw, 'sourcingQuotes', 'sourcing_quotes'),
    dig(raw, 'sourcing', 'quotes'),
    dig(raw, 'sourcing', 'candidates'),
    dig(raw, 'primarySourcing', 'quotes'),
    dig(raw, 'sourcing', 'items'),
  );
  if (Array.isArray(direct)) return direct;
  const sourcing = firstDefined(pick(raw, 'sourcing'), pick(raw, 'primarySourcing', 'primary_sourcing'));
  if (Array.isArray(sourcing)) return sourcing;
  const single = firstDefined(pick(raw, 'primaryQuote', 'primary_quote'), dig(raw, 'sourcing', 'primaryQuote'), dig(raw, 'primarySourcing', 'primaryQuote'));
  if (isRecord(single)) return [single];
  return [];
};

const leadTimeText = (q: Record<string, unknown>): string => {
  const days = pickNum(q, 'leadTimeDays', 'lead_time_days', 'deliveryDays', 'delivery_days', 'shipDays', 'ship_days');
  if (days !== null) return Math.round(days) + ' 天';
  return asString(pick(q, 'leadTime', 'lead_time', 'deliveryTime', 'delivery_time', 'shipTime', 'ship_time', 'dispatchTime'));
};

export const normalizeQuotes = (raw: Record<string, unknown>): QuoteView[] => {
  const list = collectQuotesRaw(raw);
  const quotes: QuoteView[] = list.filter(isRecord).map((q, index) => {
    const actualWeightG = pickGrams(q, 'weightActualG', 'actualWeightG', 'actual_weight_g', 'weight_actual_g', 'actualWeight', 'actual_weight', 'weightG', 'weight_g', 'weight') ?? pickGrams(q, 'actualWeightKg', 'weightKg', 'weight_kg');
    const declaredWeightG = pickGrams(q, 'weightDeclaredG', 'declaredWeightKg', 'declared_weight_kg', 'declaredWeightG', 'declared_weight_g', 'labelWeightG', 'label_weight_g', 'grossWeightG', 'gross_weight_g', 'packageWeightG', 'weightDeclared', 'declaredWeight');
    const buffer = normalizeBuffer(pick(q, 'weightBuffer', 'weight_buffer', 'buffer', 'bufferRatio', 'buffer_ratio', 'weightMultiplier', 'weight_multiplier', 'multiplier'));
    const volumetricG = pickGrams(q, 'volumetricWeightG', 'volumetric_weight_g', 'volumeWeightG', 'volume_weight_g');
    let billedWeightG = pickGrams(q, 'weightBilledG', 'billedWeightG', 'billed_weight_g', 'chargeWeightG', 'charge_weight_g', 'weightChargeG', 'weight_charge_g', 'chargeableWeightG', 'chargeable_weight_g');
    if (billedWeightG === null && declaredWeightG !== null && buffer !== null) billedWeightG = Math.ceil(declaredWeightG * buffer);
    if (billedWeightG === null && volumetricG !== null) billedWeightG = volumetricG;
    const rawDetailUrl = asString(pick(q, 'detailUrl', 'detail_url', 'offerUrl', 'offer_url', 'url', 'link')).trim();
    const demo = q.sandbox === true;
    const detailUrl = demo ? '' : safeHttpUrl(rawDetailUrl);
    const payload = isRecord(q.rawPayload) ? q.rawPayload : {};
    const explicitMatch = [q.matchStatus, payload.matchStatus].find(v => v === 'match' || v === 'uncertain' || v === 'mismatch');
    const matchStatus = explicitMatch ?? 'uncertain';
    const isDemoUnchecked = explicitMatch === undefined && (payload.sandbox === true || pickBool(q, 'sandbox') === true || pickStr(raw, 'triggerMode') === 'sandbox' || pickStr(isRecord(raw.metrics) ? raw.metrics : {}, 'triggerMode') === 'sandbox');
    const image = (source: unknown) => safeUrl(pick(source, 'sourceImageProxyUrl', 'imageUrl', 'imgUrl', 'image', 'coverUrl', 'mainImage', 'img', 'picUrl'));
    return {
      title: pickStr(q, 'title') || pickStr(payload, 'title'),
      imageUrl: image(q) || image(payload),
      matchStatus,
      matchReason: displayText(pickStr(q, 'matchReason')) || displayText(pickStr(payload, 'matchReason')),
      shippingRisk: pickBool(q, 'shippingVerified') === false || pickBool(q, 'inStock') === false ||
        (pickNum(q, 'leadTimeDays', 'deliveryDays', 'shipDays') ?? 0) > 2,
      id: asString(pick(q, 'id', 'quoteId', 'quote_id'), 'quote-' + (index + 1)),
      provider: demo ? '演示报价' : asString(pick(q, 'provider', 'providerId', 'provider_id', 'source')),
      offerId: asString(pick(q, 'offerId', 'offer_id', 'offerID', 'offerCode', 'offer_code')),
      supplier: asString(pick(q, 'supplierName', 'supplier_name', 'supplier', 'companyName', 'company_name', 'shopName', 'shop_name', 'seller', 'merchant', 'vendor'), '1688 供应商 ' + (index + 1)),
      priceCny: pickNum(q, 'unitPriceCny', 'unit_price_cny', 'priceCny', 'price_cny', 'price', 'purchasePriceCny', 'wholesalePriceCny', 'quotePriceCny', 'quotePrice'),
      moq: pickNum(q, 'moq', 'minOrder', 'min_order', 'minOrderQty', 'min_order_qty', 'moqQty', 'moq_qty', 'minimumOrder'),
      shipFrom: asString(pick(q, 'shipFrom', 'ship_from', 'shippingFrom', 'shipping_from', 'location', 'city', 'province', 'origin', 'warehouse')),
      domesticShippingCny: pickNum(q, 'domesticShippingCny', 'domestic_shipping_cny', 'domesticShipping', 'domestic_shipping', 'domesticFreightCny', 'domestic_freight_cny'),
      lengthCm: pickNum(q, 'lengthCm', 'length_cm', 'packageLengthCm', 'package_length_cm'),
      widthCm: pickNum(q, 'widthCm', 'width_cm', 'packageWidthCm', 'package_width_cm'),
      heightCm: pickNum(q, 'heightCm', 'height_cm', 'packageHeightCm', 'package_height_cm'),
      estimatedParcel: pickBool(q, 'estimatedParcel', 'estimated_parcel') ?? false,
      detailUrl,
      detailUrlBlocked: !demo && Boolean(rawDetailUrl) && !detailUrl,
      isPrimary: (explicitMatch === 'match' || isDemoUnchecked) && pickBool(q, 'isPrimary', 'is_primary', 'primary', 'selected', 'isSelected', 'is_selected', 'chosen') === true,
      actualWeightG: actualWeightG ?? null,
      declaredWeightG: declaredWeightG ?? null,
      billedWeightG: billedWeightG ?? null,
      buffer,
      leadTime: leadTimeText(q),
      matchScore: pickNum(q, 'matchScore', 'match_score', 'score', 'similarity', 'confidence'),
      note: [asString(q.spec), asString(pick(q, 'note', 'remark', 'notes', 'comment', 'description'))].filter(Boolean).join(' · '),
    };
  });
  return quotes;
};
