import { createHmac } from 'node:crypto';
import { decimal, demoTitleZh, format, getSiteConfig, matchesSelectionKeyword, normalizeSelectionKeyword, parseOutboundUrl, tagUpstreamRows, validateOutboundUrl, type Fx, type Quote, type Signal, type SiteCode } from '@selection/core';
import { basicFormatHint, Client, endpoint, fallback, list, object, ProviderError, required, type Json } from './client.js';

const examples = [
  ['Kệ để đồ nhà bếp hai tầng', 'Nhà bếp', 189000, 3270],
  ['Kệ bếp 2 tầng tiện dụng', 'Nhà bếp', 179000, 1520],
  ['Pin lithium sạc dự phòng', 'Điện tử', 259000, 1270],
  ['Túi vải đeo vai', 'Phụ kiện', 139000, 988],
  ['Bình nước Nike', 'Thể thao', 199000, 826],
  ['Hộp đựng bút có logo', 'Văn phòng', 99000, 661],
  ['Giỏ đựng quần áo gấp gọn', 'Gia dụng', 159000, 554],
] as const;
const sitePrices: Record<string, readonly number[]> = {
  VN: [189000, 179000, 259000, 139000, 199000, 99000, 159000],
  TH: [259, 249, 359, 189, 279, 139, 219],
  MY: [35.9, 33.9, 49.9, 25.9, 37.9, 18.9, 29.9],
  PH: [399, 379, 559, 299, 429, 219, 349],
  SG: [10.9, 9.9, 14.9, 7.9, 11.9, 5.9, 8.9],
  ID: [890000, 850000, 1250000, 650000, 950000, 480000, 760000],
};
const sourcingCountries: Record<string, string> = { VN: 'vi', TH: 'th', MY: 'my', PH: 'ph', SG: 'sg' };
function sourcingCountry(siteCode: string | undefined) {
  const code = typeof siteCode === 'string' ? siteCode.trim().toUpperCase() : '';
  return sourcingCountries[code] ?? 'vi';
}
export function sample(index = 0, sourceProvider = 'selection_fastmoss', siteCode: SiteCode = 'VN'): Signal {
  const site = getSiteConfig(siteCode);
  const [title, categoryPath, , unitsSold] = examples[index]!;
  const sourceProductId = site.code + '-DEMO-' + (index + 1);
  const prices = sitePrices[site.code] ?? sitePrices.VN!;
  const price = prices[index] ?? prices[0]!;
  return { sourceProvider, sourceProductId, siteCode: site.code, title, titleZh: demoTitleZh(sourceProductId), categoryPath, price, unitsSold,
    cargoType: index === 2 ? 'battery' : 'general', coverUrl: `/api/mock-assets/vn-${index + 1}.svg` };
}

export interface FxRequest { siteCode?: SiteCode; currency?: string }
const mockRates: Record<string, string> = {
  VND: '0.0002812345', THB: '0.2050000000', MYR: '0.1600000000',
  PHP: '0.1230000000', SGD: '0.5400000000', IDR: '0.0000450000',
};
function fxCurrency(input?: FxRequest) {
  if (input?.currency) return input.currency.trim().toUpperCase();
  try { return getSiteConfig(input?.siteCode ?? 'VN').currency; } catch { return 'VND'; }
}
export class FxProvider extends Client<FxRequest, Fx> {
  protected mock(input: FxRequest) {
    const currency = fxCurrency(input);
    return { rate: mockRates[currency] ?? '0.0002812345', verified: false, source: 'mock' };
  }
  protected async live(input: FxRequest) {
    const currency = fxCurrency(input);
    const url = this.config.baseUrl || 'https://open.er-api.com/v6/latest/CNY';
    const data = object(await this.request(url, undefined, 'none'));
    const base = String(data.base_code ?? data.base ?? 'VND').toUpperCase();
    if ((data.result !== undefined && data.result !== 'success') || (base !== 'CNY' && base !== currency)) {
      throw new ProviderError('invalid_response');
    }
    const rates = object(data.rates ?? data.conversion_rates);
    const value = base === 'CNY' ? rates[currency] : rates.CNY;
    if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+(?:\.\d+)?$/.test(value))) {
      throw new ProviderError('invalid_response');
    }
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) throw new ProviderError('invalid_response');
    const rate = (base === 'CNY' ? 1 / n : n).toFixed(10);
    if (!/^0\.\d{10}$/.test(rate) || !decimal(rate)) throw new ProviderError('invalid_response');
    return { rate, verified: true, source: 'fx_auto' };
  }
  protected probe() { return this.live({}); }
  override async call(input: FxRequest = {}) { return super.call(input); }
  async withFallback(input: FxRequest = {}) {
    try { return await this.call(input); } catch (err) {
      // Live FX never silently turns into demo rates; only explicit mock mode may fall back.
      if (!this.config.enabled || this.config.mode === 'live') throw err;
      return { ...this.mock(input), source: 'mock_fallback' };
    }
  }
}

function rows(data: unknown): Json[] {
  if (Array.isArray(data)) return data.map(optionalRecord);
  const root = object(data);
  const inner = root.data ?? root.result ?? root;
  if (Array.isArray(inner)) return inner.map(optionalRecord);
  const r = object(inner);
  return list(r.items ?? r.list ?? r.products ?? r.result ?? r.data ?? r.offerList ?? r.quotes).map(optionalRecord);
}
// EchoTik answers HTTP 200 with a business code; only 0/200 mean the product list is real.
function echoTikFailure(payload: unknown) {
  const root = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload as Json : undefined;
  const code = root?.code;
  if (code === undefined || code === null || code === 0 || code === '0' || code === 200 || code === '200') return;
  const n = Number(code);
  throw new ProviderError([401, 403].includes(n) ? 'auth' : n === 429 ? 'rate_limit' : 'upstream');
}
function optionalNumberId(v: unknown) {
  if (typeof v === 'number' && Number.isSafeInteger(v)) return String(v);
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}
const numberId = (v: unknown) => optionalNumberId(v) ?? required(v);
const controlChars = /[\u0000-\u001F\u007F-\u009F]/;
// Optional upstream text/tags are validated and bounded instead of copied blindly.
function optionalKeywordText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength || controlChars.test(trimmed)) return undefined;
  return trimmed;
}
function optionalKeywordTags(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const tags: string[] = [];
  for (const entry of value) {
    const tag = optionalKeywordText(entry, 60);
    if (tag && !tags.includes(tag)) tags.push(tag);
    if (tags.length >= 20) break;
  }
  return tags.length ? tags : undefined;
}
// EchoTik TOS links on this bucket answer anonymous GET with HTTP 403 AccessDenied.
const blockedCoverHost = /^echosell-images\.tos-[a-z0-9-]+\.volces\.com$/i;
function echoTikCoverUrls(row: Record<string, unknown>) {
  const urls = new Map<string, boolean>();
  for (let raw of [row.coverUrl, row.cover_url, row.original_cover_url, row.main_img, row.image, row.cover, row.cover_images, row.thumb_url, row.spu_img]) {
    if (typeof raw === 'string' && /^[\[{"]/.test(raw.trim())) {
      try { raw = JSON.parse(raw); } catch { continue; }
    }
    const entries = (Array.isArray(raw) ? raw : [raw]).map(entry => {
      const rec = optionalRecord(entry);
      const index = Number(rec.index);
      return { values: [entry, rec.url, rec.img_url, rec.src], index: Number.isSafeInteger(index) && index >= 0 ? index : Infinity };
    }).sort((a,b) => a.index - b.index);
    for (const { values } of entries) {
      for (const value of values) {
        if (typeof value !== 'string') continue;
        try {
          const url = parseOutboundUrl(value.trim(), true);
          urls.set(url.href, blockedCoverHost.test(url.hostname));
          break;
        } catch { /* Skip malformed, local or non-HTTPS candidates. */ }
      }
    }
  }
  return [...urls.keys()].sort((a,b) => Number(urls.get(a)) - Number(urls.get(b)));
}
const currencyTokens: Record<string, string[]> = {
  VND: ['₫', 'đ', 'VND'], THB: ['฿', 'THB'], MYR: ['RM', 'MYR'],
  PHP: ['₱', 'PHP'], SGD: ['S$', 'SGD'], IDR: ['Rp', 'IDR'],
};
const usdLocalRates: Record<string, number> = { VND: 25400, THB: 35, MYR: 4.5, PHP: 58, SGD: 1.35, IDR: 16000 };
function stripCurrency(raw: string, siteCode: SiteCode) {
  const site = getSiteConfig(siteCode);
  const tokens = [...new Set([site.currency, site.symbol, ...(currencyTokens[site.currency] ?? []), 'USD', '$'])]
    .filter(Boolean).sort((a, b) => b.length - a.length)
    .map(token => token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const edge = new RegExp('^(?:' + tokens.join('|') + ')|(?:' + tokens.join('|') + ')$', 'gi');
  return raw.replace(/\s/g, '').replace(edge, '');
}
function roundForSite(value: number, siteCode: SiteCode) {
  const site = getSiteConfig(siteCode);
  return site.decimals === 0 ? Math.round(value) : Math.round(value * 100) / 100;
}
function parsePriceNumber(value: unknown, siteCode: SiteCode) {
  if (typeof value === 'number') return value;
  if (typeof value !== 'string') return NaN;
  let price = stripCurrency(value.trim(), siteCode);
  if (/^\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?$/.test(price)) price = price.replace(/\./g, '');
  else if (/^\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?$/.test(price)) price = price.replace(/,/g, '');
  return /^\d+(?:[.,]\d+)?$/.test(price) ? Number(price.replace(',', '.')) : NaN;
}
function echoTikPrice(value: unknown, currency: unknown, siteCode: SiteCode = 'VN', extraConfig: Record<string, unknown> = {}) {
  const site = getSiteConfig(siteCode);
  const cur = typeof currency === 'string' ? currency.trim().toUpperCase() : '';
  const isUsdCurrency = cur === 'USD';
  let isUsdText = false;
  let num = NaN;
  if (typeof value === 'number') {
    num = value;
  } else if (typeof value === 'string') {
    const raw = value.trim();
    isUsdText = /\$|\bUSD\b/i.test(raw);
    let price = stripCurrency(raw, siteCode);
    // Both 189.000,00 and 189,000.00 represent 189000 whole đồng.
    if (/^\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?$/.test(price)) price = price.replace(/\./g, '');
    else if (/^\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?$/.test(price)) price = price.replace(/,/g, '');
    if (/^\d+(?:[.,]\d+)?$/.test(price)) num = Number(price.replace(',', '.'));
  }
  if (!Number.isFinite(num) || num <= 0) return NaN;
  // EchoTik commonly reports prices in USD (e.g. 1.20 or 4.00) unless the site currency is explicit.
  const usdToLocal = Number(extraConfig.usdToVnd) > 0 ? Number(extraConfig.usdToVnd) : usdLocalRates[site.currency] ?? 1;
  if (cur === site.currency) return roundForSite(num, siteCode);
  if (isUsdCurrency || isUsdText) return roundForSite(num * usdToLocal, siteCode);
  if (!cur && (site.code === 'VN' ? num < 500 : num < 5)) return roundForSite(num * usdToLocal, siteCode);
  return roundForSite(num, siteCode);
}
export type SelectionRequest = number | { limit: number; siteCode?: SiteCode; keyword?: string; page?: number };
// Explicit provider capability declaration: neither live FastMoss nor live EchoTik exposes a verified
// native keyword search; the mock/demo selection provider matches keywords deterministically.
export const SELECTION_PROVIDER_CAPABILITIES: Readonly<Record<string, { readonly supportsNativeKeywordSearch: boolean }>> =
  Object.freeze({
    selection_fastmoss: Object.freeze({ supportsNativeKeywordSearch: false }),
    selection_echotik: Object.freeze({ supportsNativeKeywordSearch: false }),
  });
function selectionRequest(input: SelectionRequest) {
  if (typeof input === 'number') return { limit: input, siteCode: 'VN' as SiteCode, keyword: undefined as string | undefined, page: 1, pageProvided: false };
  return {
    limit: input.limit,
    siteCode: input.siteCode ?? 'VN' as SiteCode,
    keyword: normalizeSelectionKeyword(input.keyword),
    page: Number.isInteger(input.page) && (input.page as number) > 0 ? input.page as number : 1,
    pageProvided: input.page !== undefined,
  };
}
export class SelectionProvider extends Client<SelectionRequest, Signal[]> {
  get supportsNativeKeywordSearch(): boolean {
    if (this.config.mode === 'mock') return true;
    return SELECTION_PROVIDER_CAPABILITIES[this.config.id]?.supportsNativeKeywordSearch ?? false;
  }
  protected mock(input: SelectionRequest) {
    const { limit, siteCode, keyword } = selectionRequest(input);
    const items = examples.map((_, i) => sample(i, this.config.id, siteCode));
    const matched = keyword === undefined ? items : items.filter(item => matchesSelectionKeyword(keyword, {
      title: item.title, titleZh: item.titleZh, categoryPath: item.categoryPath, tags: item.tags,
    }));
    return matched.slice(0, limit);
  }
  protected async live(input: SelectionRequest) {
    const { limit, siteCode, keyword, page, pageProvided } = selectionRequest(input);
    const site = getSiteConfig(siteCode);
    const { baseUrl, extraConfig, id } = this.config;
    const url = new URL(baseUrl);
    const echoTik = id === 'selection_echotik';
    url.searchParams.set('region', site.code);
    if (echoTik) {
      url.searchParams.set('page_num', String(page));
      url.searchParams.set('page_size', String(Math.min(10, Math.max(1, limit))));
    } else {
      url.searchParams.set('page', String(page));
      url.searchParams.set('page_size', String(limit));
    }
    const auth = extraConfig.auth === 'apikey' || extraConfig.auth === 'bearer' ? extraConfig.auth
      : echoTik && (extraConfig.auth === 'basic' || this.key().includes(':')) ? 'basic' : 'bearer';
    const records: Json[] = [];
    let rawRowCount = 0;
    if (echoTik) {
      const size = Number(url.searchParams.get('page_size'));
      const seen = new Set<string>();
      // An explicit page request fetches strictly ONE upstream page so page-by-page scans never overlap.
      const pages = pageProvided ? 1 : Math.max(1, Math.ceil(limit / size));
      for (let offset = 0; offset < pages; offset++) {
        url.searchParams.set('page_num', String(page + offset));
        const payload = await this.request(url.href, undefined, auth);
        echoTikFailure(payload);
        const batch = rows(payload);
        rawRowCount += batch.length;
        const before = seen.size;
        for (const row of batch) {
          const key = optionalNumberId(row.sourceProductId ?? row.product_id ?? row.id);
          if (!key) continue;
          if (!seen.has(key)) records.push(row);
          seen.add(key);
        }
        if (batch.length < size || seen.size === before || seen.size >= limit) break;
      }
    } else {
      const batch = rows(await this.request(baseUrl, { filter: { region: site.code }, page, pagesize: limit }));
      rawRowCount += batch.length;
      records.push(...batch);
    }
    const items: Signal[] = [];
    let skipped = 0;
    for (const r of records.slice(0, limit)) {
      try {
        const price = echoTik
          ? echoTikPrice(r.sale_price ?? r.salePrice ?? r.min_price ?? r.price_min ?? r.real_price ?? r.price, r.currency, site.code, extraConfig)
          : roundForSite(parsePriceNumber(r.price ?? r.salePrice ?? r.min_price ?? r.price_min ?? r.real_price, site.code), site.code);
        const unitsSold = Number(r.unitsSold ?? r.units_sold ?? r.sold_count ?? (echoTik ? (r.total_sales ?? r.total_sale_cnt) : undefined) ?? r.sales ?? 0);
        const currencyOk = !r.currency || String(r.currency).toUpperCase() === site.currency
          || (echoTik && String(r.currency).toUpperCase() === 'USD');
        const priceOk = site.decimals === 0 ? Number.isSafeInteger(price) && price > 0 : Number.isFinite(price) && price > 0;
        if (!priceOk || !Number.isSafeInteger(unitsSold) || unitsSold < 0
          || (r.region && String(r.region).toUpperCase() !== site.code) || !currencyOk) throw new ProviderError('invalid_response');
        const cargo = String(r.cargoType ?? 'general');
        const coverCandidates = echoTik ? echoTikCoverUrls(r) : [];
        const coverUrl = echoTik
          ? coverCandidates[0] ?? ''
          : required(r.coverUrl ?? r.cover_url ?? r.image ?? r.cover);
        const titleZh = optionalKeywordText(r.titleZh ?? r.title_zh, 200);
        const tags = optionalKeywordTags(r.tags);
        items.push({ sourceProvider: id, sourceProductId: numberId(r.sourceProductId ?? r.product_id ?? r.id),
          title: required(r.title ?? r.product_title ?? r.product_name), categoryPath: String(r.categoryPath ?? r.category_name ?? ''),
          price, unitsSold, coverUrl,
          ...(coverCandidates.length > 1 ? { coverCandidates: coverCandidates.slice(1) } : {}),
          ...(titleZh !== undefined ? { titleZh } : {}),
          ...(tags !== undefined ? { tags } : {}),
          brand: String(r.brand ?? ''), cargoType: ['general','battery','liquid','magnetic','powder'].includes(cargo)
            ? cargo as Signal['cargoType'] : 'restricted' });
      } catch (e) {
        // One unusable upstream row (missing or zero price, unknown region, ...) must not fail the whole page.
        if (!(e instanceof ProviderError)) throw e;
        skipped++;
      }
    }
    if (skipped) console.warn('[selection-skip]', id, skipped);
    // A non-empty upstream page where every row was malformed must not masquerade as a legitimate
    // 0-match result. Only an actually empty upstream page (rawRowCount === 0) is an empty result.
    if (rawRowCount > 0 && items.length === 0) throw new ProviderError('invalid_response');
    // A healthy 200 answer with zero rows (or zero matching keyword rows) is a legitimate empty result
    // during keyword/paged selection; the legacy chart probe and malformed rows still report invalid_response.
    const matched = keyword === undefined ? items : items.filter(item => matchesSelectionKeyword(keyword, {
      title: item.title, titleZh: item.titleZh, categoryPath: item.categoryPath, tags: item.tags,
    }));
    if (!matched.length) {
      if (keyword !== undefined && rawRowCount === 0) return tagUpstreamRows([], { rawRowCount });
      if (keyword !== undefined && items.length > 0) return tagUpstreamRows([], { rawRowCount });
      if (pageProvided && rawRowCount === 0) return tagUpstreamRows([], { rawRowCount });
      throw new ProviderError('invalid_response');
    }
    return tagUpstreamRows(matched, { rawRowCount });
  }
  protected async probe() {
    const { baseUrl, extraConfig, id } = this.config;
    if (!baseUrl) throw new ProviderError('config');
    await validateOutboundUrl(baseUrl, true).catch(() => { throw new ProviderError('config'); });
    const token = this.key();
    const auth = extraConfig.auth;
    const basic = auth === 'basic' || (id === 'selection_echotik' && auth !== 'bearer' && auth !== 'apikey' && token.includes(':'));
    if (basic && !token.replace(/^(?:Basic\s+)+/i, '').includes(':')) throw new ProviderError('config', basicFormatHint);
    return { verified: 'config' };
  }
  protected probePaid() { return this.live(1); }
}
export class SelectionProviders {
  constructor(private readonly chain: SelectionProvider[]) {}
  call(limit: number, siteCode: SiteCode = 'VN', keyword?: string, page?: number) {
    const input: SelectionRequest = {
      limit, siteCode,
      ...(keyword !== undefined ? { keyword } : {}),
      ...(page !== undefined ? { page } : {}),
    };
    return fallback(this.chain, input);
  }
  supportsNativeKeywordSearch(): boolean {
    const active = this.chain.filter(p => p.config.enabled)
      .sort((a, b) => a.config.priority - b.config.priority)[0];
    return active?.supportsNativeKeywordSearch ?? false;
  }
}

const shipping = { domesticShippingCny: '3.00', declaredWeightKg: '0.35', lengthCm: '22', widthCm: '14', heightCm: '8' };
function rank(offers: Quote[], minimum = 3) {
  const total = (q: Quote) => decimal(q.unitPriceCny, 2) + decimal(q.domesticShippingCny, 2);
  const bulk = (q: Quote) => Number((q.moq ?? 1) > 1);
  const ranked = offers.sort((a, b) => bulk(a) - bulk(b) || (total(a) < total(b) ? -1 : total(a) > total(b) ? 1 : 0))
    .filter((v, i, all) => all.findIndex(a => a.supplierName === v.supplierName || a.offerId === v.offerId) === i)
    .slice(0, 3);
  if (ranked.length < minimum) throw new ProviderError('invalid_response');
  return ranked.map((q, i) => ({ ...q, isPrimary: !i, rankInProduct: i + 1 }));
}

function apifyInput(item: Signal, maxItems: number, baseUrl: string, format: unknown) {
  if (format !== 'pro100chok' && !/pro100chok[~/]1688-scraper/i.test(baseUrl)) {
    return { imageUrl: item.coverUrl, keyword: item.title, maxItems: 20 };
  }
  const limits = { maxItems, maxItemsPerQuery: maxItems };
  try {
    parseOutboundUrl(item.coverUrl, true);
    return { scrapeType: 'image_search', inputs: [item.coverUrl], ...limits };
  } catch {
    return { scrapeType: 'auto', inputs: [item.titleZh || item.title], ...limits };
  }
}

function apifyPrice(value: unknown) {
  if (typeof value !== 'number' && typeof value !== 'string') return;
  const raw = String(value).trim().replace(/^(?:¥|CNY)|(?:¥|CNY)$/gi, '').trim();
  const match = /^0*(\d{1,10})(?:\.(\d+))?$/.exec(raw);
  if (!match) return;
  // Three fractional digits suffice for exact rounding to cents.
  return format(decimal(match[1]! + '.' + (match[2] ?? '0').slice(0, 3)), 2);
}

function optionalRecord(value: unknown): Json {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
}

export class SourcingProvider extends Client<Signal, Quote[]> {
  get provider(): Quote['provider'] {
    return this.config.id === 'sourcing_1688_official' ? '1688_official_ak'
      : this.config.id === 'sourcing_tmapi' ? 'tmapi' : 'apify_image';
  }
  protected mock(item: Signal) {
    return rank(['义乌佳禾日用品厂', '广州悦家供应链', '宁波优品家居厂'].map((supplierName, i) => {
      const offerId = '88710290' + item.sourceProductId.replace(/\D/g, '').slice(-4) + i;
      return { ...shipping, sandbox: true, provider: this.provider, supplierName, offerId,
        detailUrl: `https://detail.1688.com/offer/${offerId}.html`, unitPriceCny: ['15.20','12.80','14.30'][i]!,
        isPrimary: false, rankInProduct: 0 };
    }));
  }
  private async official(item: Signal) {
    const { baseUrl, extraConfig } = this.config;
    if (typeof extraConfig.appKey !== 'string' || !extraConfig.appKey.trim()) {
      throw new ProviderError('config', '缺少 1688 appKey');
    }
    const appKey = required(extraConfig.appKey);
    const credentials = object(JSON.parse(this.key()));
    const path = 'param2/1/com.alibaba.fenxiao.crossborder/product.search.keywordQuery/' + encodeURIComponent(appKey);
    const params = { access_token: required(credentials.accessToken),
      offerQueryParam: JSON.stringify({ keyword: item.title, country: sourcingCountry(item.siteCode), page: 1, pageSize: 20 }) };
    const canonical = path + Object.entries(params).sort().map(([k, v]) => k + v).join('');
    const signature = createHmac('sha1', required(credentials.appSecret)).update(canonical).digest('hex').toUpperCase();
    return this.request(endpoint(baseUrl, '/' + path), new URLSearchParams({ ...params, _aop_signature: signature }), 'none');
  }
  protected async live(item: Signal, maxItems = 20) {
    const { baseUrl, extraConfig } = this.config;
    const apify = this.provider === 'apify_image';
    const data = this.provider === '1688_official_ak' ? await this.official(item)
      : this.provider === 'tmapi' ? await this.request(endpoint(baseUrl, '/1688/search/items') + '?' +
        new URLSearchParams({ keyword: item.title, page_size: '20' }), undefined, 'apikey')
      : await this.request(baseUrl, apifyInput(item, maxItems, baseUrl, extraConfig.format));
    const offers: Quote[] = [];
    for (const r of rows(data)) {
      if (apify && typeof r.type === 'string' && r.type && r.type !== 'product' && r.type !== 'image_match') continue;
      const offerUrl = apify && typeof r.offerUrl === 'string' ? r.offerUrl : '';
      const offerId = r.offerId ?? r.item_id ?? r.id ?? /\/offer\/(\d+)/.exec(offerUrl)?.[1];
      const shop = optionalRecord(r.shop_info);
      const nested = apify ? optionalRecord(r.supplier) : {};
      const supplier = r.supplierName ?? r.companyName ?? r.supplier_name ?? shop.company_name ?? shop.shop_name
        ?? nested.companyName ?? nested.name ?? nested.shopName;
      const price = apify ? apifyPrice(r.unitPriceCny ?? r.price ?? r.priceMin ?? r.min_price
        ?? (Array.isArray(r.priceRanges) ? optionalRecord(r.priceRanges[0]).price : undefined))
        : String(r.unitPriceCny ?? r.price ?? r.min_price ?? r.priceMin);
      if (typeof supplier !== 'string' || !supplier.trim() || !(typeof offerId === 'string' && offerId.trim() ||
        Number.isSafeInteger(offerId) && Number(offerId) > 0) || !price || !/^\d{1,10}(\.\d{1,2})?$/.test(price) || !decimal(price)) continue;
      const validSize = (v: unknown, scale: number) => v == null ||
        (new RegExp('^\\d{1,6}(\\.\\d{1,' + scale + '})?$').test(String(v)) && Number(v) > 0);
      if (![r.lengthCm,r.widthCm,r.heightCm].every(n => validSize(n,2)) || !validSize(r.declaredWeightKg,3)
          || (r.domesticShippingCny != null && !/^\d{1,6}(\.\d{1,2})?$/.test(String(r.domesticShippingCny)))) continue;
      const detail = /^https:\/\/detail\.1688\.com\//i.test(offerUrl) && URL.parse(offerUrl);
      const detailUrl = detail
        ? detail.href : `https://detail.1688.com/offer/${encodeURIComponent(String(offerId))}.html`;
      const title = String(r.title ?? r.subject ?? r.productName ?? '').trim().slice(0, 250);
      const spec = String(r.spec ?? r.specification ?? '').trim().slice(0, 150);
      const moq = Number(r.moq ?? r.minOrder ?? r.minOrderQty);
      if (/包装盒单拍|仅包装|配件专拍|补差价|运费专拍|packaging only|accessor(?:y|ies) only/i.test(title + ' ' + spec)) continue;
      offers.push({ provider: this.provider, offerId: numberId(offerId), supplierName: required(supplier),
        title, spec, moq: Number.isSafeInteger(moq) && moq > 0 && moq <= 2147483647 ? moq : undefined,
        detailUrl, unitPriceCny: price,
        isPrimary: false, rankInProduct: 0, estimatedParcel: Object.keys(shipping).some(k => r[k] == null),
        domesticShippingCny: String(r.domesticShippingCny ?? shipping.domesticShippingCny),
        declaredWeightKg: String(r.declaredWeightKg ?? shipping.declaredWeightKg),
        lengthCm: String(r.lengthCm ?? shipping.lengthCm), widthCm: String(r.widthCm ?? shipping.widthCm),
        heightCm: String(r.heightCm ?? shipping.heightCm) });
    }
    // Production keeps partial results. Connectivity probes still require a full comparison.
    return rank(offers, maxItems === 10 || /^[A-Z]{2}-DEMO-/.test(item.sourceProductId) ? 3 : 1);
  }
  protected async probe() {
    const { baseUrl, extraConfig } = this.config;
    if (!baseUrl) throw new ProviderError('config');
    await validateOutboundUrl(baseUrl, true).catch(() => { throw new ProviderError('config'); });
    if (this.provider === '1688_official_ak') {
      if (typeof extraConfig.appKey !== 'string' || !extraConfig.appKey.trim()) {
        throw new ProviderError('config', '缺少 1688 appKey');
      }
      let credentials: Json;
      try { credentials = object(JSON.parse(this.key())); } catch { throw new ProviderError('auth'); }
      if (typeof credentials.accessToken !== 'string' || !credentials.accessToken.trim()
        || typeof credentials.appSecret !== 'string' || !credentials.appSecret.trim()) {
        throw new ProviderError('auth');
      }
    } else {
      this.key();
    }
    return { verified: 'config' };
  }
  protected probePaid() { return this.live(sample(), 10); }
}
export class SourcingProviders {
  constructor(private readonly chain: SourcingProvider[]) {}
  call(item: Signal, siteCode?: SiteCode) {
    const input = siteCode ? { ...item, siteCode } : item;
    const chain = /^[A-Z]{2}-DEMO-/.test(item.sourceProductId) ? this.chain
      : this.chain.filter(c => c.config.mode === 'live');
    return fallback(chain, input);
  }
}
