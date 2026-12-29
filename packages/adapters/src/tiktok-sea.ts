import { createHash } from 'node:crypto';
import { getSiteConfig } from '@selection/core';
import type {
  AdapterCapabilities, AdapterContext, AdapterError, AdapterErrorClass, AttrSchema, AuthGrant,
  CategoryNode, FeeBreakdown, FeeLine, HealthStatus, ListingDraft, ListingInput, ListingPatch,
  ListingRef, MediaBinary, PlatformAdapter, PriceStockPatch, PublishPayload, RemoteLookup,
  ShopRef, SiteCode, SiteResult, SyncResult, UploadedImage,
} from './contract.js';

export type TikTokShopSeaMode = 'sandbox' | 'live';
export type ShippingFeasibility = 'pass' | 'warn' | 'block';

export interface ShippingFeasibilityProductInput {
  cargoType: string;
  certRequired?: boolean | null;
  declaredWeightKg?: number | null;
  status?: string | null;
}

export interface ShippingFeasibilityQuoteInput {
  moq?: number | null;
  supportsDropship?: boolean | null;
  dispatchHours?: number | null;
  leadTimeHours?: number | null;
  shipFromProvince?: string | null;
  domesticFreightCny?: number | string | null;
  priceCny?: number | string | null;
  matchStatus?: string | null;
}

export interface ShippingFeasibilityInput {
  product: ShippingFeasibilityProductInput;
  primaryQuote?: ShippingFeasibilityQuoteInput | null;
}

export interface ShippingFeasibilityResult {
  feasible: ShippingFeasibility;
  estimatedDispatchHours: number | null;
  reasons: string[];
  summary: string;
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function resolveDispatchHours(quote: ShippingFeasibilityQuoteInput): number | null {
  const direct = finiteNumber(quote.dispatchHours);
  if (direct !== null && direct >= 0) return direct;
  const lead = finiteNumber(quote.leadTimeHours);
  if (lead !== null && lead >= 0) return lead;
  return null;
}

// Pure deterministic pre-check: TikTok Shop SEA direct shipping promises 48h pickup.
export function check48hShippingFeasibility(input: ShippingFeasibilityInput): ShippingFeasibilityResult {
  const reasons: string[] = [];
  let blocked = false;
  let warned = false;
  const addBlock = (message: string) => { reasons.push(message); blocked = true; };
  const addWarn = (message: string) => { reasons.push(message); warned = true; };
  const product = input?.product ?? { cargoType: 'general' };
  const quote = input?.primaryQuote ?? null;
  const confirmed = !!quote && quote.matchStatus === 'match';
  if (!quote || quote.matchStatus !== 'match') {
    addBlock('缺少已确认同款的 1688 主报价，无法核验 48 小时发货');
  }
  if (product.cargoType === 'restricted' || product.certRequired !== false) {
    addBlock('含受限或需资质类目，无法走常规 48 小时直邮');
  }
  if (product.cargoType === 'battery' || product.cargoType === 'liquid') {
    addWarn('带电或液体类需走特货通道，时效可能超过 48 小时');
  }
  let dispatchHours: number | null = null;
  if (confirmed && quote) {
    dispatchHours = resolveDispatchHours(quote);
    if (dispatchHours === null) {
      addWarn('未核实供应商 24 小时内发货能力，请下单前确认');
    } else if (dispatchHours > 36) {
      addBlock('供应商发货时效超过 36 小时，存在 48 小时揽收违约风险');
    } else if (dispatchHours > 24) {
      addWarn('发货时效偏紧，建议先备少量现货');
    }
    const moq = finiteNumber(quote.moq) ?? 0;
    const supportsDropship = quote.supportsDropship === true;
    if (moq > 5 && !supportsDropship) {
      addWarn('不支持一件代发且起批量较高，需提前备货以保 48 小时时效');
    }
  }
  const feasible: ShippingFeasibility = blocked ? 'block' : warned ? 'warn' : 'pass';
  const summary = feasible === 'block' ? '48 小时直邮预检不通过'
    : feasible === 'warn' ? '48 小时直邮预检存在风险'
    : '满足东南亚 48 小时直邮时效';
  return { feasible, estimatedDispatchHours: dispatchHours, reasons, summary };
}

export class TikTokAdapterError extends Error {
  readonly class: AdapterErrorClass;
  readonly code: string;
  readonly retryable: boolean;
  readonly remoteTraceId?: string;
  readonly details?: unknown;
  constructor(error: AdapterError) {
    super(error.message);
    this.name = 'TikTokAdapterError';
    this.class = error.class;
    this.code = error.code;
    this.retryable = error.retryable;
    if (error.remoteTraceId !== undefined) this.remoteTraceId = error.remoteTraceId;
    if (error.details !== undefined) this.details = error.details;
  }
  toJSON(): AdapterError {
    return {
      class: this.class, code: this.code, message: this.message, retryable: this.retryable,
      ...(this.remoteTraceId !== undefined ? { remoteTraceId: this.remoteTraceId } : {}),
      ...(this.details !== undefined ? { details: this.details } : {}),
    };
  }
}

export const SHOP_NOT_BOUND_MESSAGE = '尚未绑定越南店铺正式凭证，请先使用模拟校验或导出上架包';

function siteConfigOf(siteCode: string) {
  try { return getSiteConfig(siteCode); } catch { return undefined; }
}

function shopNotBoundMessage(siteCode = 'VN') {
  const site = siteConfigOf(siteCode);
  if (!site) return SHOP_NOT_BOUND_MESSAGE;
  return '尚未绑定' + site.name.replace(/站$/, '') + '店铺正式凭证，请先使用模拟校验或导出上架包';
}

const shopNotBound = (siteCode = 'VN'): AdapterError => ({
  class: 'auth', code: 'shop_not_bound', message: shopNotBoundMessage(siteCode), retryable: false,
});
const liveUnavailable = (): AdapterError => ({
  class: 'business_conflict', code: 'live_mode_unavailable',
  message: '正式上架通道尚未开放，请先使用模拟校验或导出上架包', retryable: false,
});
const validation = (message: string, code = 'INVALID_LISTING'): AdapterError => ({
  class: 'validation', code, message, retryable: false,
});

export type TikTokMediaInput =
  | string
  | { url?: string; path?: string; filePath?: string; sha256?: string; mediaAssetId?: number };

export interface TikTokListingPayload {
  [key: string]: unknown;
  idempotencyKey?: string;
  productId?: number;
  evaluationId?: number;
  evaluationVersion?: number;
  siteCode?: SiteCode;
  locale?: string;
  title?: string;
  description?: string;
  categoryId?: string;
  attributes?: Record<string, unknown>;
  price?: number;
  currency?: string;
  weightKg?: number;
  lengthCm?: number;
  widthCm?: number;
  heightCm?: number;
  images?: TikTokMediaInput[];
  mediaUris?: Record<string, string>;
  skus?: Array<{
    skuCode?: string; specSignature?: string; price?: number; currency?: string; stock?: number; imagePaths?: string[];
  }>;
  shippingCheck?: ShippingFeasibilityResult;
  shipping?: ShippingFeasibilityInput;
}

export interface ListingCheckResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  shippingCheck: ShippingFeasibilityResult | null;
}

export interface CreatedListingResult {
  remoteItemId: string;
  remoteGlobalId: string;
  siteCode: SiteCode;
  status: 'listed';
  reusedExisting: boolean;
}

export interface ExistingListingResult extends RemoteLookup {
  remoteItemId?: string;
}

export interface TikTokPublishData extends PublishPayload {
  remoteItemId: string;
  remoteGlobalId?: string;
  reusedExisting: boolean;
  uploadedMedia: string[];
  listingCheck: ListingCheckResult;
  shippingCheck: ShippingFeasibilityResult | null;
}

interface RegistryEntry {
  remoteItemId: string;
  remoteGlobalId?: string;
  status?: string;
  mediaUris?: Record<string, string>;
}

export interface TikTokShopSEAAdapterOptions {
  mode?: TikTokShopSeaMode;
  accessToken?: string | null;
  shopCipher?: string | null;
  credentials?: { accessToken?: string | null; shopCipher?: string | null } | null;
  siteCode?: SiteCode;
  shopAccountId?: number;
  allowEmptyImages?: boolean;
  sandboxRegistry?: Map<string, ExistingListingResult>;
  existingListings?:
    | Array<{ idempotencyKey: string; remoteItemId: string; remoteGlobalId?: string; status?: string }>
    | Record<string, string>;
  lookupExisting?: (
    idempotencyKey: string,
  ) => ExistingListingResult | null | undefined | Promise<ExistingListingResult | null | undefined>;
  readFees?: (input: ListingInput) => readonly FeeLine[];
}

type TikTokListingDraft = ListingDraft & {
  images?: TikTokMediaInput[];
  shippingCheck?: ShippingFeasibilityResult | null;
  shipping?: ShippingFeasibilityInput | null;
};

function sha16(value: string) {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

function stableValue(value: unknown): unknown {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => stableValue(item));
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, item]) => [key, stableValue(item)]));
}

function stableJson(value: unknown) {
  return JSON.stringify(stableValue(value));
}

function normalizeMediaInput(image: TikTokMediaInput): string {
  if (typeof image === 'string') return image.trim();
  if (!image || typeof image !== 'object') return '';
  return String(image.sha256 ?? image.filePath ?? image.url ?? image.path ?? image.mediaAssetId ?? '').trim();
}

function isShippingResult(value: unknown): value is ShippingFeasibilityResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record.feasible === 'string' && ['pass', 'warn', 'block'].includes(record.feasible)
    && (record.estimatedDispatchHours === null || typeof record.estimatedDispatchHours === 'number')
    && Array.isArray(record.reasons) && record.reasons.every(reason => typeof reason === 'string')
    && typeof record.summary === 'string';
}

function errorFromUnknown(error: unknown): AdapterError {
  if (error instanceof TikTokAdapterError) return error.toJSON();
  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>;
    if (typeof record.code === 'string' && typeof record.message === 'string') {
      const allowed: AdapterErrorClass[] = ['auth', 'rate_limit', 'validation', 'business_conflict', 'platform_5xx', 'network', 'unknown'];
      const cls = allowed.includes(record.class as AdapterErrorClass) ? record.class as AdapterErrorClass : 'unknown';
      return { class: cls, code: record.code, message: record.message, retryable: record.retryable === true };
    }
  }
  return { class: 'unknown', code: 'TIKTOK_ADAPTER_FAILED', message: '模拟上架失败，请检查商品资料后重试', retryable: false };
}

export class TikTokShopSEAAdapter implements PlatformAdapter {
  readonly mode: TikTokShopSeaMode;
  private readonly accessToken: string;
  private readonly shopCipher: string;
  private readonly siteCode: SiteCode;
  private readonly shopAccountId: number;
  private readonly allowEmptyImages: boolean;
  private readonly registry: Map<string, RegistryEntry>;
  private readonly lookupExisting?: TikTokShopSEAAdapterOptions['lookupExisting'];
  private readonly readFees: (input: ListingInput) => readonly FeeLine[];

  constructor(options: TikTokShopSEAAdapterOptions | TikTokShopSeaMode = {}) {
    const opts: TikTokShopSEAAdapterOptions = typeof options === 'string' ? { mode: options } : options;
    this.mode = opts.mode === 'live' ? 'live' : 'sandbox';
    const token = opts.accessToken ?? opts.credentials?.accessToken ?? '';
    const cipher = opts.shopCipher ?? opts.credentials?.shopCipher ?? '';
    this.accessToken = typeof token === 'string' ? token.trim() : '';
    this.shopCipher = typeof cipher === 'string' ? cipher.trim() : '';
    this.siteCode = opts.siteCode ?? 'VN';
    this.shopAccountId = opts.shopAccountId ?? 0;
    this.allowEmptyImages = opts.allowEmptyImages === true;
    this.registry = new Map();
    if (Array.isArray(opts.existingListings)) {
      for (const item of opts.existingListings) {
        if (item && typeof item.idempotencyKey === 'string' && typeof item.remoteItemId === 'string') {
          this.registry.set(item.idempotencyKey, {
            remoteItemId: item.remoteItemId, remoteGlobalId: item.remoteGlobalId, status: item.status,
          });
        }
      }
    } else if (opts.existingListings && typeof opts.existingListings === 'object') {
      for (const [key, remoteItemId] of Object.entries(opts.existingListings)) {
        if (typeof remoteItemId === 'string') this.registry.set(key, { remoteItemId, status: 'listed' });
      }
    }
    this.lookupExisting = opts.lookupExisting;
    this.readFees = opts.readFees ?? (() => []);
  }

  private hasLiveCredentials() {
    return this.accessToken.length > 0 && this.shopCipher.length > 0;
  }

  // Live mode is an offline contract skeleton: never perform outbound HTTP calls.
  private assertSandbox() {
    if (this.mode !== 'live') return;
    throw new TikTokAdapterError(this.hasLiveCredentials() ? liveUnavailable() : shopNotBound(this.siteCode));
  }

  capabilities(): AdapterCapabilities {
    return {
      platform: 'tiktok_shop', contractVersion: 2, supportsApiPublish: true,
      supportsGlobalThenSitePublish: true, supportsImageUpload: true, supportsCategoryQuery: true,
      supportsAttrSchemaQuery: true, supportsListingCheck: true, supportsPriceStockSync: true,
      supportsUpdate: true, supportsPause: true, supportsOrderPull: false, authMode: 'oauth',
      requiredSiteScopes: [this.siteCode], rateLimit: { perSitePerSecond: 1, perSitePerDay: 1000 }, maxAttempts: 3,
    };
  }

  checkShippingFeasibility(input: ShippingFeasibilityInput): ShippingFeasibilityResult {
    return check48hShippingFeasibility(input);
  }

  registerExistingListing(idempotencyKey: string, record: {
    remoteItemId: string; remoteGlobalId?: string | null; status?: string; mediaUris?: Record<string, string>;
  }) {
    if (this.mode !== 'sandbox') return;
    if (typeof idempotencyKey !== 'string' || !idempotencyKey.trim()) return;
    if (typeof record?.remoteItemId !== 'string' || !record.remoteItemId.trim()) return;
    this.registry.set(idempotencyKey.trim(), {
      remoteItemId: record.remoteItemId.trim(),
      remoteGlobalId: record.remoteGlobalId ?? undefined,
      status: record.status ?? 'listed',
      mediaUris: record.mediaUris,
    });
  }

  async findExistingListing(idempotencyKey: string): Promise<ExistingListingResult> {
    this.assertSandbox();
    const key = typeof idempotencyKey === 'string' ? idempotencyKey.trim() : '';
    if (!key) throw new TikTokAdapterError(validation('幂等键不能为空', 'INVALID_IDEMPOTENCY_KEY'));
    let entry = this.registry.get(key);
    if (!entry && this.lookupExisting) {
      const found = await this.lookupExisting(key);
      const remoteItemId = found?.remoteItemId ?? found?.remoteSiteItemId ?? undefined;
      if (found?.found && typeof remoteItemId === 'string' && remoteItemId.trim()) {
        entry = {
          remoteItemId: remoteItemId.trim(), remoteGlobalId: found.remoteGlobalId ?? undefined,
          status: found.status ?? 'listed',
        };
        this.registry.set(key, entry);
      }
    }
    if (!entry) return { found: false, raw: { idempotencyKey: key } };
    return {
      found: true, remoteItemId: entry.remoteItemId, remoteSiteItemId: entry.remoteItemId,
      remoteGlobalId: entry.remoteGlobalId, status: entry.status ?? 'listed',
      raw: { idempotencyKey: key, mediaUris: entry.mediaUris ?? {} },
    };
  }

  async uploadMedia(images: readonly TikTokMediaInput[]): Promise<string[]> {
    this.assertSandbox();
    return this.uploadNormalized(Array.isArray(images) ? images.map(normalizeMediaInput).filter(Boolean) : []);
  }

  private uploadNormalized(list: string[]) {
    if (!list.length) {
      if (this.allowEmptyImages) return [];
      throw new TikTokAdapterError(validation('缺少商品图片，无法上传', 'MEDIA_EMPTY'));
    }
    return list.map((image, index) => 'tos-' + this.siteCode.toLowerCase() + '-sim-' + sha16(String(index) + '|' + image));
  }

  async listingCheck(payload: TikTokListingPayload): Promise<ListingCheckResult> {
    this.assertSandbox();
    const errors: string[] = [];
    const warnings: string[] = [];
    const siteCode = (payload?.siteCode ?? this.siteCode) as SiteCode;
    const site = siteConfigOf(siteCode);
    if (!site) errors.push('站点无效');
    else if (!site.enabled) errors.push('站点暂未启用：' + site.name);
    const currencyName = site?.currencyName ?? '越南盾';
    const expectedCurrency = site?.currency ?? 'VND';
    const title = typeof payload?.title === 'string' ? payload.title.trim() : '';
    if (!title) errors.push('商品标题不能为空');
    const currency = typeof payload?.currency === 'string' && payload.currency.trim()
      ? payload.currency.trim().toUpperCase() : expectedCurrency;
    if (currency !== expectedCurrency) errors.push('商品售价币种必须为' + currencyName + ' ' + expectedCurrency);
    const price = finiteNumber(payload?.price);
    if (price === null || price <= 0) errors.push('商品售价必须大于 0 ' + currencyName);
    if (site && typeof payload?.locale === 'string' && payload.locale.trim() && payload.locale !== site.locale)
      errors.push('商品语种必须为' + site.languageName + '（' + site.locale + '）');
    if (Array.isArray(payload?.skus)) {
      for (const sku of payload.skus) {
        const skuPrice = finiteNumber(sku?.price);
        const skuCurrency = typeof sku?.currency === 'string' && sku.currency.trim()
          ? sku.currency.trim().toUpperCase() : expectedCurrency;
        if (skuCurrency !== expectedCurrency) errors.push('SKU 售价币种必须为' + currencyName + ' ' + expectedCurrency);
        if (skuPrice === null || skuPrice <= 0) errors.push('SKU 售价必须大于 0 ' + currencyName);
      }
    }
    const weight = finiteNumber(payload?.weightKg);
    if (weight === null || weight <= 0) errors.push('商品重量必须大于 0');
    const shippingCheck = payload?.shipping ? check48hShippingFeasibility(payload.shipping) : null;
    if (payload?.shippingCheck != null && !isShippingResult(payload.shippingCheck)) {
      errors.push('48 小时直邮检查结果格式无效');
    }
    if (!shippingCheck) {
      errors.push('缺少 48 小时直邮可行性检查结果');
    } else if (shippingCheck.feasible === 'block') {
      const detail = shippingCheck.reasons.length ? shippingCheck.reasons.join('；') : shippingCheck.summary;
      errors.push('48 小时直邮预检不通过：' + detail);
    } else if (shippingCheck.feasible === 'warn') {
      warnings.push(...shippingCheck.reasons);
    }
    return { ok: errors.length === 0, errors, warnings, shippingCheck };
  }

  async createListing(payload: TikTokListingPayload): Promise<CreatedListingResult> {
    this.assertSandbox();
    const explicitKey = typeof payload?.idempotencyKey === 'string' && payload.idempotencyKey.trim()
      ? payload.idempotencyKey.trim() : '';
    const key = explicitKey || 'adhoc-' + sha16(stableJson(payload ?? {}));
    const siteCode = (payload?.siteCode ?? this.siteCode) as SiteCode;
    const existing = this.registry.get(key);
    if (existing) {
      return {
        remoteItemId: existing.remoteItemId,
        remoteGlobalId: existing.remoteGlobalId ?? 'tt-' + siteCode.toLowerCase() + '-global-sim-' + sha16(key + '|global'),
        siteCode, status: 'listed', reusedExisting: true,
      };
    }
    const identity = [key, payload?.productId ?? '', payload?.evaluationId ?? '', siteCode,
      payload?.title ?? '', payload?.price ?? '', payload?.weightKg ?? ''].join('|');
    const remoteItemId = 'tt-' + siteCode.toLowerCase() + '-sim-' + sha16(identity);
    const remoteGlobalId = 'tt-' + siteCode.toLowerCase() + '-global-sim-' + sha16(key + '|global');
    this.registry.set(key, {
      remoteItemId, remoteGlobalId, status: 'listed',
      mediaUris: payload?.mediaUris && typeof payload.mediaUris === 'object' ? payload.mediaUris : undefined,
    });
    return { remoteItemId, remoteGlobalId, siteCode, status: 'listed', reusedExisting: false };
  }

  private payloadFromDraft(ctx: AdapterContext, draft: ListingDraft): TikTokListingPayload {
    const extended = draft as TikTokListingDraft;
    const skus = Array.isArray(draft.skus) ? draft.skus : [];
    const images: TikTokMediaInput[] = [...(extended.images ?? [])];
    for (const sku of skus) {
      for (const path of sku.imagePaths ?? []) images.push(path);
    }
    const firstSku = skus[0];
    return {
      idempotencyKey: ctx.idempotencyKey,
      productId: draft.productId,
      evaluationId: draft.evaluationId,
      siteCode: draft.siteCode,
      locale: draft.locale,
      title: draft.title,
      description: draft.description,
      categoryId: draft.categoryId,
      attributes: draft.attributes,
      price: firstSku?.price ?? 0,
      currency: firstSku?.currency ?? (siteConfigOf(draft.siteCode)?.currency ?? 'VND'),
      weightKg: draft.weightKg,
      lengthCm: draft.lengthCm,
      widthCm: draft.widthCm,
      heightCm: draft.heightCm,
      images,
      skus: skus.map(sku => ({
        skuCode: sku.skuCode, specSignature: sku.specSignature, price: sku.price,
        currency: sku.currency, stock: sku.stock, imagePaths: sku.imagePaths,
      })),
      ...(extended.shippingCheck ? { shippingCheck: extended.shippingCheck } : {}),
      ...(extended.shipping ? { shipping: extended.shipping } : {}),
    };
  }

  async checkBeforePublish(ctx: AdapterContext, payload: TikTokListingPayload): Promise<TikTokPublishData> {
    this.assertSandbox();
    const siteCode = (payload.siteCode ?? ctx.siteCodes[0] ?? this.siteCode) as SiteCode;
    const key = (ctx.idempotencyKey || payload.idempotencyKey || '').trim();
    if (!key) throw new TikTokAdapterError(validation('缺少发布幂等键', 'INVALID_IDEMPOTENCY_KEY'));
    const effective: TikTokListingPayload = { ...payload, idempotencyKey: key, siteCode };
    const check = await this.listingCheck(effective);
    if (!check.ok) {
      throw new TikTokAdapterError(validation(check.errors.join('；') || '上架资料校验未通过', 'LISTING_CHECK_FAILED'));
    }
    const existing = await this.findExistingListing(key);
    const existingId = existing.remoteItemId ?? existing.remoteSiteItemId ?? undefined;
    if (existing.found && typeof existingId === 'string' && existingId) {
      const rawRecord = existing.raw && typeof existing.raw === 'object'
        ? existing.raw as { mediaUris?: Record<string, string> } : undefined;
      const mediaUris = rawRecord?.mediaUris ?? effective.mediaUris ?? {};
      return {
        remoteSiteItemId: existingId, remoteItemId: existingId,
        remoteGlobalId: existing.remoteGlobalId ?? undefined,
        mediaUris, reusedExisting: true, uploadedMedia: Object.values(mediaUris),
        listingCheck: check, shippingCheck: check.shippingCheck,
      };
    }
    effective.shippingCheck = check.shippingCheck ?? undefined;
    const images = Array.isArray(effective.images) ? effective.images.map(normalizeMediaInput).filter(Boolean) : [];
    effective.images = images;
    const uploaded = this.uploadNormalized(images);
    const mediaUris: Record<string, string> = {};
    images.forEach((image, index) => { mediaUris[image] = uploaded[index]!; });
    effective.mediaUris = mediaUris;
    const created = await this.createListing(effective);
    return {
      remoteSiteItemId: created.remoteItemId, remoteItemId: created.remoteItemId,
      remoteGlobalId: created.remoteGlobalId,
      mediaUris, reusedExisting: created.reusedExisting, uploadedMedia: uploaded,
      listingCheck: check, shippingCheck: check.shippingCheck ?? null,
    };
  }

  async authorize(_authCode: string, ctx: AdapterContext): Promise<AuthGrant> {
    this.assertSandbox();
    return {
      shopAccountId: ctx.shopAccountId || this.shopAccountId, accessTokenRef: 'sandbox:tiktok-' + this.siteCode.toLowerCase(),
      expiresAt: null, scopes: [...ctx.siteCodes],
    };
  }

  async refreshAuth(shop: ShopRef): Promise<AuthGrant> {
    this.assertSandbox();
    return {
      shopAccountId: shop.shopAccountId || this.shopAccountId, accessTokenRef: 'sandbox:tiktok-' + shop.siteCode.toLowerCase(),
      expiresAt: null, scopes: [shop.siteCode],
    };
  }

  async queryCategories(_ctx: AdapterContext, parentId?: string): Promise<CategoryNode[]> {
    this.assertSandbox();
    const categories: CategoryNode[] = [
      { categoryId: '601000', name: '家居日用', parentId: null, isLeaf: false },
      { categoryId: '601001', name: '厨房收纳', parentId: '601000', isLeaf: true },
    ];
    return parentId ? categories.filter(node => node.parentId === parentId) : categories;
  }

  async queryRequiredAttributes(_ctx: AdapterContext, categoryId: string): Promise<AttrSchema> {
    this.assertSandbox();
    return {
      categoryId, provisional: true,
      required: [{ key: 'title', label: '商品标题', required: true, valueType: 'text' }],
      optional: [{ key: 'description', label: '商品描述', required: false, valueType: 'text' }],
    };
  }

  async uploadImage(_ctx: AdapterContext, media: MediaBinary): Promise<UploadedImage> {
    this.assertSandbox();
    const uri = 'tos-' + this.siteCode.toLowerCase() + '-sim-' + sha16([media.mediaAssetId, media.mime, media.sha256, media.filePath].join('|'));
    return { mediaAssetId: media.mediaAssetId, platformMediaUri: uri, provisional: true };
  }

  async publishProduct(ctx: AdapterContext, draft: ListingDraft): Promise<SiteResult<TikTokPublishData>[]> {
    const siteCodes = ctx.siteCodes?.length ? ctx.siteCodes : [draft.siteCode];
    const results: SiteResult<TikTokPublishData>[] = [];
    for (const siteCode of siteCodes) {
      try {
        this.assertSandbox();
        if (siteCode !== draft.siteCode) {
          results.push({ siteCode, ok: false, error: validation('站点不匹配', 'SITE_MISMATCH') });
          continue;
        }
        const payload = this.payloadFromDraft(ctx, draft);
        const data = await this.checkBeforePublish({ ...ctx, siteCodes: [siteCode] }, payload);
        results.push({ siteCode, ok: true, data });
      } catch (error) {
        results.push({ siteCode, ok: false, error: errorFromUnknown(error) });
      }
    }
    return results;
  }

  async updateListing(_ctx: AdapterContext, ref: ListingRef, _patch: ListingPatch): Promise<SyncResult> {
    this.assertSandbox();
    return {
      siteCode: ref.siteCode, ok: true,
      data: { remoteSiteItemId: ref.remoteSiteItemId ?? 'tt-' + ref.siteCode.toLowerCase() + '-sim-' + sha16('listing|' + ref.listingId) },
    };
  }

  async pauseListing(_ctx: AdapterContext, ref: ListingRef, _reason: string): Promise<SyncResult> {
    this.assertSandbox();
    return {
      siteCode: ref.siteCode, ok: true,
      data: { remoteSiteItemId: ref.remoteSiteItemId ?? 'tt-' + ref.siteCode.toLowerCase() + '-sim-' + sha16('listing|' + ref.listingId) },
    };
  }

  async syncPriceStock(_ctx: AdapterContext, ref: ListingRef, _patch: PriceStockPatch): Promise<SyncResult> {
    this.assertSandbox();
    return {
      siteCode: ref.siteCode, ok: true,
      data: { remoteSiteItemId: ref.remoteSiteItemId ?? 'tt-' + ref.siteCode.toLowerCase() + '-sim-' + sha16('listing|' + ref.listingId) },
    };
  }

  async calcPlatformFees(_ctx: AdapterContext, input: ListingInput): Promise<FeeBreakdown> {
    this.assertSandbox();
    const lines = [...this.readFees(input)];
    const warnings = lines.filter(line => line.verifiedStatus === 'unverified')
      .map(line => 'fee_rule_unverified:' + line.ruleId);
    if (!lines.length) warnings.push('fee_rule_missing');
    const total = lines.reduce((sum, line) => sum + Math.round(line.amountCny * 100), 0) / 100;
    return { lines, totalFeeCny: total, warnings };
  }

  async healthCheck(shop: ShopRef): Promise<HealthStatus> {
    if (this.mode === 'live') {
      return {
        ok: false, checkedAt: new Date(),
        error: this.hasLiveCredentials() ? liveUnavailable() : shopNotBound(shop.siteCode),
      };
    }
    return { ok: siteConfigOf(shop.siteCode)?.enabled === true, checkedAt: new Date() };
  }

  async lookupByIdempotency(_ctx: AdapterContext, key: string): Promise<RemoteLookup> {
    return this.findExistingListing(key);
  }
}
