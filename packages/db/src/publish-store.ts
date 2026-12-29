import { randomUUID } from 'node:crypto';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { getSiteConfig, isEnabledSite } from '@selection/core';
import type { Database } from './runtime.js';
import { checkCrossShop } from './shop-store.js';
import { productEnvironmentFromRow } from './pipeline-store.js';
import {
  markDistributionPublished, markDistributionUncertain, releaseDistribution, reserveDistribution,
} from './distribution-store.js';
import {
  mediaAssets, platformListings, products, profitEvaluationRules, profitEvaluations, publishJobs, shopAccounts, supplierQuotes,
} from './schema.js';

export type ShippingFeasibility = 'pass' | 'warn' | 'block';

export interface ShippingFeasibilityResult {
  feasible: ShippingFeasibility;
  estimatedDispatchHours: number | null;
  reasons: string[];
  summary: string;
}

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

export interface PublishAdapter {
  readonly mode?: 'sandbox' | 'live';
  findExistingListing(idempotencyKey: string): Promise<{
    found: boolean; remoteItemId?: string; remoteSiteItemId?: string | null;
    remoteGlobalId?: string | null; status?: string;
  }>;
  uploadMedia(images: string[]): Promise<string[]>;
  listingCheck(payload: unknown): Promise<{
    ok: boolean; errors?: string[]; warnings?: string[]; shippingCheck?: ShippingFeasibilityResult | null;
  }>;
  createListing(payload: unknown): Promise<{
    remoteItemId: string; remoteGlobalId?: string | null; reusedExisting?: boolean;
  }>;
  checkShippingFeasibility(input: ShippingFeasibilityInput): ShippingFeasibilityResult;
  registerExistingListing?(idempotencyKey: string, record: {
    remoteItemId: string; remoteGlobalId?: string | null; status?: string; mediaUris?: Record<string, string>;
  }): void;
}

export class PublishError extends Error {
  constructor(message: string, readonly status = 409, readonly code?: string) {
    super(message);
    this.name = 'PublishError';
  }
}

class PublishFlowError extends Error {
  constructor(message: string, readonly errorClass: string, readonly code: string) {
    super(message);
    this.name = 'PublishFlowError';
  }
}

export interface PublishJobView {
  id: number;
  productId: number | null;
  productTitle: string | null;
  siteCode: string;
  dataEnvironment: 'live' | 'sandbox';
  platform: string;
  adapter: string;
  jobType: string;
  status: string;
  idempotencyKey: string;
  evaluationId: number | null;
  evaluationVersion: number | null;
  mode: string;
  triggeredBy: string | null;
  remoteItemId: string | null;
  remoteGlobalId: string | null;
  errorMessage: string | null;
  errorCode: string | null;
  errorClass: string | null;
  attempt: number;
  maxAttempts: number;
  listingId: number | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export interface RunPublishJobInput {
  productId: bigint | number | string;
  siteCode?: string;
  mode?: 'sandbox' | 'live';
  triggeredBy?: string | null;
  shopAccountId?: number | string | null;
  confirmCrossShop?: boolean;
  actorRole?: string;
  adapter: PublishAdapter;
}

export interface RunPublishJobResult {
  job: PublishJobView;
  shippingCheck: ShippingFeasibilityResult;
  idempotentReused: boolean;
}

export interface ListPublishJobsFilters {
  productId?: number | string;
  status?: string;
  siteCode?: string;
  limit?: number;
}

const PUBLISH_STATUSES = ['queued', 'leased', 'running', 'succeeded', 'failed', 'dead',
  'blocked_budget', 'needs_reconcile', 'cancelled', 'uncertain'] as const;
const ERROR_CLASSES = ['auth', 'rate_limit', 'validation', 'business_conflict', 'platform_5xx',
  'network', 'unknown'] as const;
const LEASE_MS = 60_000;
const MAX_ATTEMPTS = 3;

type Transaction = Parameters<Parameters<Database['db']['transaction']>[0]>[0];
type ProductRow = typeof products.$inferSelect;
type QuoteRow = typeof supplierQuotes.$inferSelect;
type EvaluationRow = typeof profitEvaluations.$inferSelect;
type JobRow = typeof publishJobs.$inferSelect;

function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function nonNegativeHours(value: unknown): number | null {
  const parsed = finiteNumber(value);
  return parsed !== null && parsed >= 0 ? parsed : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

// Pick the target site's localized copy instead of always reusing the VN keys.
function localizedProductCopy(meta: Record<string, unknown>, siteCode: string, fallbackTitle: string, fallbackDescription: string) {
  const code = siteCode.toLowerCase();
  let locale = code;
  try { locale = getSiteConfig(siteCode).locale.toLowerCase(); } catch { /* keep code */ }
  const keys = (prefix: string) => {
    const base = [
      prefix + 'Local', prefix + '_' + code, prefix + siteCode.toUpperCase(),
      prefix + siteCode[0] + siteCode.slice(1).toLowerCase(), prefix + 'Vi',
    ];
    if (locale.startsWith('en')) base.splice(4, 0, prefix + 'En', prefix + '_en', prefix + 'English');
    return [...new Set(base)];
  };
  const pickText = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : null;
  let title: string | null = null;
  let description: string | null = null;
  for (const key of keys('title')) { title = pickText(meta[key]); if (title) break; }
  for (const key of keys('description')) { description = pickText(meta[key]); if (description) break; }
  return { title: title ?? stringOrNull(fallbackTitle) ?? '', description: description ?? stringOrNull(fallbackDescription) ?? '' };
}

function iso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function normalizeProductId(value: bigint | number | string): bigint {
  if (typeof value === 'bigint') {
    if (value <= 0n) throw new PublishError('商品编号无效', 400);
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) throw new PublishError('商品编号无效', 400);
    return BigInt(value);
  }
  const text = String(value ?? '').trim();
  if (!/^\d{1,18}$/.test(text) || BigInt(text) <= 0n) throw new PublishError('商品编号无效', 400);
  return BigInt(text);
}

function numberOrNull(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string' && /^\d{1,18}$/.test(value.trim())) return Number(value.trim());
  return null;
}

function isDatabase(value: unknown): value is Database {
  return !!value && typeof value === 'object' && 'db' in value && 'pg' in value;
}

function buildJobView(source: {
  id: bigint | number | string;
  adapter: string;
  jobType: string;
  status: string;
  idempotencyKey: string;
  attempt: number;
  maxAttempts: number;
  requestPayload: unknown;
  responsePayload: unknown;
  errorClass: string | null;
  lastError: unknown;
  listingId: bigint | number | string | null;
  createdAt: Date | string | null;
  updatedAt: Date | string | null;
  finishedAt: Date | string | null;
  productTitle?: string | null;
}): PublishJobView {
  const request = recordOf(source.requestPayload);
  const response = recordOf(source.responsePayload);
  const error = recordOf(source.lastError);
  const explicitEnvironment = stringOrNull(request.dataEnvironment);
  const dataEnvironment: 'live' | 'sandbox' = explicitEnvironment === 'sandbox' || explicitEnvironment === 'live'
    ? explicitEnvironment
    : stringOrNull(request.mode) === 'sandbox' ? 'sandbox' : 'live';
  return {
    id: Number(source.id),
    productId: numberOrNull(request.productId),
    productTitle: source.productTitle ?? stringOrNull(request.productTitle),
    siteCode: stringOrNull(request.siteCode) ?? 'VN',
    dataEnvironment,
    platform: source.adapter === 'manual_export' ? 'manual_export' : 'tiktok_shop',
    adapter: source.adapter,
    jobType: source.jobType,
    status: source.status,
    idempotencyKey: source.idempotencyKey,
    evaluationId: numberOrNull(request.evaluationId),
    evaluationVersion: numberOrNull(request.evaluationVersion),
    mode: stringOrNull(request.mode) ?? 'sandbox',
    triggeredBy: stringOrNull(request.triggeredBy),
    remoteItemId: stringOrNull(response.remoteItemId) ?? stringOrNull(response.remoteSiteItemId),
    remoteGlobalId: stringOrNull(response.remoteGlobalId),
    errorMessage: stringOrNull(error.message),
    errorCode: stringOrNull(error.code),
    errorClass: source.errorClass ?? null,
    attempt: source.attempt,
    maxAttempts: source.maxAttempts,
    listingId: source.listingId === null ? null : Number(source.listingId),
    createdAt: iso(source.createdAt) ?? new Date(0).toISOString(),
    updatedAt: iso(source.updatedAt) ?? new Date(0).toISOString(),
    finishedAt: iso(source.finishedAt),
  };
}

function jobRowToView(row: JobRow, productTitle?: string | null): PublishJobView {
  return buildJobView({
    id: row.id, adapter: row.adapter, jobType: row.jobType, status: row.status,
    idempotencyKey: row.idempotencyKey, attempt: row.attempt, maxAttempts: row.maxAttempts,
    requestPayload: row.requestPayload, responsePayload: row.responsePayload,
    errorClass: row.errorClass, lastError: row.lastError, listingId: row.listingId,
    createdAt: row.createdAt, updatedAt: row.updatedAt, finishedAt: row.finishedAt, productTitle,
  });
}

export function buildShippingFeasibilityInput(
  product: Pick<ProductRow, 'cargoType' | 'certRequired' | 'status'>,
  primaryQuote: QuoteRow | null | undefined,
): ShippingFeasibilityInput {
  const raw = recordOf(primaryQuote?.rawPayload);
  const matchStatus = typeof raw.matchStatus === 'string' ? raw.matchStatus : null;
  const supportsDropship = primaryQuote
    ? primaryQuote.dropshipOk === true || raw.dropshipOk === true || raw.supportsDropship === true
    : false;
  const dispatchHours = nonNegativeHours(raw.dispatchHours ?? raw.dispatch_hours);
  const leadTimeHours = nonNegativeHours(raw.leadTimeHours ?? raw.lead_time_hours);
  const shipFromProvince = stringOrNull(primaryQuote?.shipFrom)
    ?? stringOrNull(raw.shipFromProvince) ?? stringOrNull(raw.ship_from_province);
  const domesticRaw = raw.domesticFreightCny ?? raw.domesticShippingCny
    ?? raw.domestic_freight_cny ?? raw.domestic_shipping_cny;
  const domesticFreightCny = typeof domesticRaw === 'number' || typeof domesticRaw === 'string'
    ? domesticRaw : null;
  const priceRaw = primaryQuote?.unitPriceCny ?? raw.unitPriceCny ?? raw.priceCny ?? null;
  const priceCny = typeof priceRaw === 'number' || typeof priceRaw === 'string' ? priceRaw : null;
  const declaredWeightKg = finiteNumber(primaryQuote?.declaredWeightKg
    ?? raw.declaredWeightKg ?? raw.declared_weight_kg);
  const certRequired = product.certRequired === true ? true : product.certRequired === false ? false : null;
  return {
    product: {
      cargoType: product.cargoType, certRequired, declaredWeightKg, status: product.status ?? null,
    },
    primaryQuote: primaryQuote ? {
      moq: primaryQuote.moq ?? null,
      supportsDropship,
      dispatchHours,
      leadTimeHours,
      shipFromProvince,
      domesticFreightCny,
      priceCny,
      matchStatus,
    } : null,
  };
}

async function loadPrimaryQuote(store: Database, productId: bigint): Promise<QuoteRow | undefined> {
  const [quote] = await store.db.select().from(supplierQuotes).where(and(
    eq(supplierQuotes.productId, productId),
    isNull(supplierQuotes.archivedAt),
    eq(supplierQuotes.isPrimary, true),
  )).limit(1);
  return quote;
}

export async function productShippingFeasibilityInput(
  store: Database, productId: bigint | number | string,
): Promise<ShippingFeasibilityInput | null> {
  const id = normalizeProductId(productId);
  const [product] = await store.db.select().from(products).where(eq(products.id, id)).limit(1);
  if (!product) return null;
  const quote = await loadPrimaryQuote(store, id);
  return buildShippingFeasibilityInput(product, quote);
}

function siteCountry(siteCode: string) {
  try { return getSiteConfig(siteCode).name.replace(/站$/, ''); } catch { return '越南'; }
}

function shopNotBoundMessage(siteCode = 'VN') {
  return '尚未绑定' + siteCountry(siteCode) + '店铺正式凭证，请先使用模拟校验或导出上架包';
}

export async function hasTikTokVnLiveCredentials(store: Database, siteCode = 'VN'): Promise<boolean> {
  const providerId = 'tiktok_' + siteCode.toLowerCase() + '_shop';
  const { rows } = await store.pg.query<{ ok: number }>(`
    SELECT 1 AS ok FROM provider_configs
    WHERE id = $2 AND enabled AND mode = 'live'
      AND encrypted_secret IS NOT NULL AND length(btrim(encrypted_secret)) > 0
    UNION ALL
    SELECT 1 AS ok FROM shop_accounts
    WHERE platform = 'tiktok_shop' AND site_code = $1 AND status = 'active'
      AND credentials_enc IS NOT NULL AND octet_length(credentials_enc) > 0
    LIMIT 1`, [siteCode, providerId]);
  return rows.length > 0;
}

export async function rejectLivePublish(store: Database, siteCode = 'VN'): Promise<never> {
  if (!await hasTikTokVnLiveCredentials(store, siteCode)) {
    throw new PublishError(shopNotBoundMessage(siteCode), 400, 'shop_not_bound');
  }
  throw new PublishError('正式上架通道尚未开放，请先使用模拟校验或导出上架包', 400, 'live_mode_unavailable');
}

async function ensureShopAccount(tx: Transaction, siteCode = 'VN') {
  const site = getSiteConfig(siteCode);
  const shopRef = 'tiktok-' + site.code.toLowerCase() + '-sandbox';
  await tx.insert(shopAccounts).values({
    platform: 'tiktok_shop', siteCode: site.code, shopRef, status: 'active', currency: site.currency,
    shopName: site.name + '模拟店铺',
  }).onConflictDoNothing();
  // Serialize first claims even when no matching job row exists yet.
  const [shop] = await tx.select().from(shopAccounts).where(and(
    eq(shopAccounts.platform, 'tiktok_shop'), eq(shopAccounts.siteCode, site.code),
    eq(shopAccounts.shopRef, shopRef), eq(shopAccounts.status, 'active'),
    isNull(shopAccounts.credentialsEnc), isNull(shopAccounts.authAccountRef),
  )).for('update');
  if (!shop) throw new PublishError(site.name + '模拟店铺不可用，请检查账户设置');
  return shop;
}

function normalizeOptionalShopId(value: unknown): bigint | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'bigint') {
    if (value <= 0n) throw new PublishError('店铺编号无效', 400);
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) throw new PublishError('店铺编号无效', 400);
    return BigInt(value);
  }
  const text = String(value).trim();
  if (!/^\d{1,18}$/.test(text) || BigInt(text) <= 0n) throw new PublishError('店铺编号无效', 400);
  return BigInt(text);
}

async function lockTargetShop(tx: Transaction, shopId: bigint, siteCode: string) {
  const [shop] = await tx.select().from(shopAccounts).where(and(
    eq(shopAccounts.id, shopId),
    eq(shopAccounts.siteCode, siteCode),
    eq(shopAccounts.status, 'active'),
  )).for('update');
  if (!shop) throw new PublishError('所选店铺不存在、已停用或不属于当前站点', 400, 'shop_unavailable');
  return shop;
}

async function loadLatestEvaluation(store: Database, productId: bigint, siteCode: string) {
  const [latest] = await store.db.select().from(profitEvaluations).where(and(
    eq(profitEvaluations.productId, productId), eq(profitEvaluations.siteCode, siteCode),
    sql`${profitEvaluations.platform} IN ('manual_export','tiktok_shop')`,
  )).orderBy(desc(profitEvaluations.version), desc(profitEvaluations.id)).limit(1);
  return latest;
}

async function ensureTikTokEvaluation(tx: Transaction, source: EvaluationRow): Promise<bigint> {
  if (source.platform === 'tiktok_shop') return source.id;
  const [existing] = await tx.select({ id: profitEvaluations.id }).from(profitEvaluations).where(and(
    eq(profitEvaluations.productId, source.productId),
    eq(profitEvaluations.platform, 'tiktok_shop'),
    eq(profitEvaluations.siteCode, source.siteCode),
    eq(profitEvaluations.orderChannel, source.orderChannel),
    eq(profitEvaluations.version, source.version),
    source.skuId === null ? isNull(profitEvaluations.skuId) : eq(profitEvaluations.skuId, source.skuId),
  )).limit(1);
  if (existing) return existing.id;
  const [inserted] = await tx.insert(profitEvaluations).values({
    productId: source.productId,
    skuId: source.skuId,
    quoteId: source.quoteId,
    platform: 'tiktok_shop',
    siteCode: source.siteCode,
    orderChannel: source.orderChannel,
    version: source.version,
    salePrice: source.salePrice,
    merchantDiscount: source.merchantDiscount,
    currency: source.currency,
    fxRateId: source.fxRateId,
    fxToCny: source.fxToCny,
    grossWeightKg: source.grossWeightKg,
    lengthCm: source.lengthCm,
    widthCm: source.widthCm,
    heightCm: source.heightCm,
    volumetricDivisor: source.volumetricDivisor,
    weightRounding: source.weightRounding,
    volumetricWeightKg: source.volumetricWeightKg,
    chargeableWeightKg: source.chargeableWeightKg,
    landedCostCny: source.landedCostCny,
    feeBreakdown: source.feeBreakdown,
    netProfitCny: source.netProfitCny,
    netMarginRate: source.netMarginRate,
    breakevenPrice: source.breakevenPrice,
    breakevenRoi: source.breakevenRoi,
    stressResults: source.stressResults,
    skuMinPrice: source.skuMinPrice,
    gateResult: source.gateResult,
    gateReasons: source.gateReasons,
    inputSnapshot: source.inputSnapshot,
    evaluatedAt: source.evaluatedAt,
  }).returning({ id: profitEvaluations.id });
  if (!inserted) throw new PublishError('保存' + getSiteConfig(source.siteCode).name + '发布评估记录失败', 500);
  const ruleLinks = await tx.select({ feeRuleId: profitEvaluationRules.feeRuleId,
    appliedAmount: profitEvaluationRules.appliedAmount }).from(profitEvaluationRules)
    .where(eq(profitEvaluationRules.evaluationId, source.id));
  if (ruleLinks.length) {
    await tx.insert(profitEvaluationRules).values(ruleLinks.map(link => ({
      evaluationId: inserted.id, feeRuleId: link.feeRuleId, appliedAmount: link.appliedAmount,
    }))).onConflictDoNothing();
  }
  return inserted.id;
}

function publishErrorMessage(error: unknown): string {
  if (error instanceof PublishFlowError) return error.message;
  if (error instanceof PublishError) return error.message;
  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>;
    if (record.code === 'shop_not_bound') return '尚未绑定越南店铺正式凭证，请先使用模拟校验或导出上架包';
    const message = typeof record.message === 'string' ? record.message.trim() : '';
    if (message && /[\u4e00-\u9fff]/.test(message)) return message;
  }
  return '模拟上架失败，请检查商品资料后重试';
}

function publishErrorClass(error: unknown): string {
  if (error instanceof PublishFlowError && (ERROR_CLASSES as readonly string[]).includes(error.errorClass)) {
    return error.errorClass;
  }
  if (error && typeof error === 'object') {
    const candidate = (error as Record<string, unknown>).class;
    if (typeof candidate === 'string' && (ERROR_CLASSES as readonly string[]).includes(candidate)) return candidate;
  }
  return 'unknown';
}

function publishErrorCode(error: unknown): string {
  if (error instanceof PublishFlowError) return error.code;
  if (error instanceof PublishError && error.code) return error.code;
  if (error && typeof error === 'object') {
    const code = (error as Record<string, unknown>).code;
    if (typeof code === 'string' && code.trim()) return code.trim();
  }
  return 'PUBLISH_FAILED';
}

function buildListingPayload(args: {
  key: string; productId: bigint; evaluation: EvaluationRow; siteCode: string;
  product: ProductRow; primaryQuote: QuoteRow | undefined; images: string[];
  shippingCheck: ShippingFeasibilityResult;
}): Record<string, unknown> {
  const { key, productId, evaluation, siteCode, product, primaryQuote, images, shippingCheck } = args;
  const site = getSiteConfig(siteCode);
  const meta = recordOf(product.metrics);
  const localized = localizedProductCopy(meta, siteCode, product.title, product.title);
  const title = localized.title || product.sourceProductId;
  const description = localized.description || product.title;
  const salePrice = finiteNumber(evaluation.salePrice) ?? finiteNumber(product.price) ?? 0;
  const weightKg = finiteNumber(evaluation.grossWeightKg)
    ?? finiteNumber(primaryQuote?.declaredWeightKg) ?? finiteNumber(evaluation.chargeableWeightKg) ?? 0;
  const lengthCm = finiteNumber(evaluation.lengthCm) ?? finiteNumber(primaryQuote?.packageLengthCm) ?? 0;
  const widthCm = finiteNumber(evaluation.widthCm) ?? finiteNumber(primaryQuote?.packageWidthCm) ?? 0;
  const heightCm = finiteNumber(evaluation.heightCm) ?? finiteNumber(primaryQuote?.packageHeightCm) ?? 0;
  return {
    idempotencyKey: key,
    productId: Number(productId),
    evaluationId: Number(evaluation.id),
    evaluationVersion: evaluation.version,
    siteCode,
    locale: site.locale,
    title,
    description,
    categoryId: stringOrNull(product.categoryPath) ?? 'tiktok_' + site.code.toLowerCase() + '_general',
    attributes: {},
    price: salePrice,
    currency: site.currency,
    weightKg,
    lengthCm,
    widthCm,
    heightCm,
    images,
    skus: [{
      skuCode: site.code + '-' + productId.toString(), specSignature: 'default', price: salePrice,
      currency: site.currency, stock: 0, imagePaths: images,
    }],
    shippingCheck,
  };
}

export interface QueuedPublishAdapterContext {
  siteCode: string;
  mode: 'sandbox' | 'live';
  adapterName: string;
  request: Record<string, unknown>;
}

async function failClaimedQueuedPublish(store: Database, jobId: bigint, leaseToken: string, error: unknown) {
  const now = new Date();
  const message = publishErrorMessage(error);
  const errorClass = publishErrorClass(error);
  const code = publishErrorCode(error);
  await store.pg.query(
    `UPDATE publish_jobs SET status='failed', error_class=$3, last_error=$4::jsonb,
       response_payload=$5::jsonb, finished_at=$6, locked_by=NULL, locked_at=NULL,
       lease_expires_at=NULL, updated_at=$6
     WHERE id=$1 AND locked_by=$2`,
    [jobId.toString(), leaseToken, errorClass,
      JSON.stringify({ code, message }), JSON.stringify({ error: { code, message } }), now]);
}

// Process a queued publish_jobs row while preserving that row's identity and idempotency.
export async function runQueuedPublishJob(
  store: Database,
  jobId: number | bigint | string,
  options: { adapter: (context: QueuedPublishAdapterContext) => PublishAdapter },
): Promise<{ processed: boolean; job?: PublishJobView }> {
  let id: bigint;
  if (typeof jobId === 'bigint') id = jobId;
  else if (typeof jobId === 'number' && Number.isSafeInteger(jobId) && jobId > 0) id = BigInt(jobId);
  else {
    const text = String(jobId ?? '').trim();
    if (!/^\d{1,18}$/.test(text) || BigInt(text) <= 0n) throw new PublishError('发布任务编号无效', 400);
    id = BigInt(text);
  }
  const leaseToken = 'queued-publish:' + randomUUID();
  const claimed = await store.db.transaction(async tx => {
    const [row] = await tx.select().from(publishJobs).where(eq(publishJobs.id, id)).for('update');
    if (!row || row.status !== 'queued') return null;
    const now = new Date();
    if (row.attempt >= row.maxAttempts) {
      await tx.update(publishJobs).set({
        status: 'dead', errorClass: 'unknown',
        lastError: { code: 'MAX_ATTEMPTS', message: '发布任务已达最大重试次数' },
        finishedAt: now, updatedAt: now,
      }).where(eq(publishJobs.id, id));
      return null;
    }
    const [updated] = await tx.update(publishJobs).set({
      status: 'leased', lockedBy: leaseToken, lockedAt: now, leaseExpiresAt: null, updatedAt: now,
    }).where(and(eq(publishJobs.id, id), eq(publishJobs.status, 'queued'))).returning();
    return updated ?? null;
  });
  if (!claimed) return { processed: false };
  const request = recordOf(claimed.requestPayload);
  try {
    const rawProductId = request.productId;
    if (typeof rawProductId !== 'string' && typeof rawProductId !== 'number' && typeof rawProductId !== 'bigint') {
      throw new PublishError('发布任务缺少商品编号', 400);
    }
    const productId = normalizeProductId(rawProductId);
    const rawSiteCode = typeof request.siteCode === 'string' && request.siteCode.trim()
      ? request.siteCode.trim() : 'VN';
    if (!isEnabledSite(rawSiteCode)) throw new PublishError('站点无效或暂未启用', 400, 'site_invalid');
    const siteCode = getSiteConfig(rawSiteCode).code;
    const mode: 'sandbox' | 'live' = request.mode === 'live' ? 'live' : 'sandbox';
    const adapter = options.adapter({
      siteCode, mode, adapterName: claimed.adapter, request,
    });
    const result = await createAndRunSandboxPublishJob(store, {
      productId, siteCode, mode, adapter,
      ...(typeof request.triggeredBy === 'string' && request.triggeredBy.trim()
        ? { triggeredBy: request.triggeredBy.trim() } : {}),
      ...(request.shopAccountId !== undefined && request.shopAccountId !== null
        ? { shopAccountId: request.shopAccountId as number | string } : {}),
      ...(request.confirmCrossShop === true ? { confirmCrossShop: true } : {}),
      ...(typeof request.actorRole === 'string' ? { actorRole: request.actorRole } : {}),
    });
    if (result.job.id !== Number(id)) {
      const [created] = await store.db.select().from(publishJobs)
        .where(eq(publishJobs.id, BigInt(result.job.id))).limit(1);
      const now = new Date();
      await store.db.update(publishJobs).set({
        status: result.job.status as typeof publishJobs.$inferSelect['status'],
        responsePayload: created?.responsePayload ?? { remoteItemId: result.job.remoteItemId },
        listingId: created?.listingId ?? null,
        errorClass: created?.errorClass ?? null,
        lastError: created?.lastError ?? null,
        attempt: claimed.attempt + 1,
        finishedAt: now, lockedBy: null, lockedAt: null, leaseExpiresAt: null, updatedAt: now,
      }).where(and(eq(publishJobs.id, id), eq(publishJobs.lockedBy, leaseToken)));
    }
    return { processed: true, job: result.job };
  } catch (error) {
    await failClaimedQueuedPublish(store, id, leaseToken, error).catch(() => undefined);
    throw error;
  }
}

export async function createAndRunSandboxPublishJob(
  store: Database, input: RunPublishJobInput,
): Promise<RunPublishJobResult>;
export async function createAndRunSandboxPublishJob(
  input: RunPublishJobInput & { store: Database },
): Promise<RunPublishJobResult>;
export async function createAndRunSandboxPublishJob(
  first: Database | (RunPublishJobInput & { store: Database }),
  second?: RunPublishJobInput,
): Promise<RunPublishJobResult> {
  const store = isDatabase(first) ? first : first.store;
  const input = isDatabase(first) ? second : first;
  if (!store || !input) throw new PublishError('发布参数无效', 400);
  const id = normalizeProductId(input.productId);
  const siteCode = (input.siteCode ?? 'VN').trim() || 'VN';
  if (!isEnabledSite(siteCode)) throw new PublishError('仅支持已启用站点发布', 400);
  const site = getSiteConfig(siteCode);
  const explicitShopId = normalizeOptionalShopId(input.shopAccountId);
  const mode = input.mode ?? 'sandbox';
  if (mode !== 'sandbox' && mode !== 'live') throw new PublishError('发布模式无效', 400);
  if (mode === 'live' || input.adapter?.mode === 'live') return rejectLivePublish(store, siteCode);
  const adapter = input.adapter;
  if (!adapter) throw new PublishError('缺少上架适配器', 400);

  const [product] = await store.db.select().from(products).where(eq(products.id, id)).limit(1);
  if (!product) throw new PublishError('未找到商品', 409);
  if (product.sourceSiteCode !== siteCode) throw new PublishError('所选站点与商品所属站点不一致', 400, 'site_mismatch');
  if (product.status === 'archived') throw new PublishError('已归档商品请先恢复后再发布', 409);
  if (product.status !== 'approved' && product.status !== 'ready') {
    throw new PublishError('商品尚未审核通过，请先完成审核后再发布', 409);
  }
  const syntheticQuoteRows = await store.pg.query<{ found: number }>(
    "SELECT 1::int AS found FROM supplier_quotes WHERE product_id = $1 AND archived_at IS NULL AND raw_payload->>'sandbox' = 'true' LIMIT 1",
    [Number(id)]);
  const authority = productEnvironmentFromRow({
    sourceProductId: product.sourceProductId,
    coverUrl: product.coverUrl,
    metrics: product.metrics,
    syntheticQuote: syntheticQuoteRows.rows.length > 0,
  });
  if (!authority.demo && authority.environment !== 'live') {
    throw new PublishError(authority.environment === 'sandbox'
      ? '演示或沙箱数据不能发布正式内容' : '商品数据环境未知，禁止正式发布', 409, 'sandbox_environment');
  }
  const evaluation = await loadLatestEvaluation(store, id, siteCode);
  if (!evaluation) throw new PublishError('商品尚未完成利润评估，请先算账后再发布', 409);
  if (evaluation.gateResult === 'block') {
    throw new PublishError('利润闸门拦截：这款商品当前不支持发布', 409);
  }
  const primaryQuote = await loadPrimaryQuote(store, id);
  const shippingInput = buildShippingFeasibilityInput(product, primaryQuote);
  const shippingCheck = adapter.checkShippingFeasibility(shippingInput);
  const leaseToken = randomUUID();
  const triggeredBy = typeof input.triggeredBy === 'string' && input.triggeredBy.trim()
    ? input.triggeredBy.trim() : null;
  const dataEnvironment = String(mode) === 'live' ? 'live' : 'sandbox';

  type LeaseResult =
    | { reused: true; row: JobRow }
    | { reused: false; row: JobRow; shopId: bigint };
  const lease = await store.db.transaction(async (tx): Promise<LeaseResult> => {
    // Reserve the product before the shop. The running job protects it during adapter I/O.
    const [locked] = await tx.select({
      site: products.sourceSiteCode, status: products.status,
      sourceProductId: products.sourceProductId, coverUrl: products.coverUrl, metrics: products.metrics,
    })
      .from(products).where(eq(products.id, id)).for('update');
    if (!locked || locked.status !== product.status) throw new PublishError('商品状态已变化，请刷新后重试');
    if (locked.site !== siteCode) throw new PublishError('所选站点与商品所属站点不一致', 400, 'site_mismatch');
    if (String(mode) === 'live' || input.adapter?.mode === 'live') {
      // Authoritative environment re-read from the locked product row, consistent with export-store.
      const lockedSyntheticQuotes = await tx.select({ id: supplierQuotes.id }).from(supplierQuotes).where(and(
        eq(supplierQuotes.productId, id), isNull(supplierQuotes.archivedAt),
        sql`${supplierQuotes.rawPayload}->>'sandbox' = 'true'`,
      )).limit(1);
      const lockedAuthority = productEnvironmentFromRow({
        sourceProductId: locked.sourceProductId,
        coverUrl: locked.coverUrl,
        metrics: locked.metrics,
        syntheticQuote: lockedSyntheticQuotes.length > 0,
      });
      if (!lockedAuthority.demo && lockedAuthority.environment !== 'live') {
        throw new PublishError(lockedAuthority.environment === 'sandbox'
          ? '演示或沙箱数据不能发布正式内容' : '商品数据环境未知，禁止正式发布', 409, 'sandbox_environment');
      }
    }
    const shop = explicitShopId !== undefined
      ? await lockTargetShop(tx, explicitShopId, siteCode)
      : await ensureShopAccount(tx, siteCode);
    await reserveDistribution(tx, {
      productId: id, siteCode, shopAccountId: shop.id, channelMode: 'tiktok_shop', dataEnvironment,
      ...(input.confirmCrossShop === true ? { overrideReason: 'cross_shop_confirmed' } : {}),
    });
    await checkCrossShop(tx, id, siteCode, shop.id, input.confirmCrossShop, input.actorRole);
    const key = `tiktok_shop:${siteCode}:${mode}:shop:${shop.id}:product:${id}:v${evaluation.version}`;
    const [existing] = await tx.select().from(publishJobs)
      .where(eq(publishJobs.idempotencyKey, key)).for('update');
    const now = new Date();
    if (existing) {
      if (existing.shopAccountId !== shop.id) throw new PublishError('店铺与发布任务不一致');
      const leased = existing.status === 'running' || existing.status === 'leased';
      if (existing.status === 'succeeded' || (leased && existing.leaseExpiresAt && existing.leaseExpiresAt > now)) {
        return { reused: true, row: existing };
      }
      if (existing.attempt >= existing.maxAttempts || (!leased && (
        !['queued', 'failed'].includes(existing.status) || (existing.nextRetryAt && existing.nextRetryAt > now)
      ))) {
        throw new PublishError('该发布任务当前无法重试，请核对任务状态和重试次数');
      }
    }
    const leaseExpiresAt = new Date(now.getTime() + LEASE_MS);
    const claim = {
      shopAccountId: shop.id, status: 'running' as const, attempt: (existing?.attempt ?? 0) + 1,
      lockedBy: leaseToken, lockedAt: now, leaseExpiresAt, updatedAt: now,
      requestPayload: {
        productId: Number(id), productTitle: product.title, siteCode, shopAccountId: Number(shop.id), mode, triggeredBy,
        dataEnvironment,
        evaluationId: Number(evaluation.id), evaluationVersion: evaluation.version,
        adapter: 'tiktok_shop', idempotencyKey: key,
      },
    };
    const [row] = existing
      ? await tx.update(publishJobs).set({
        ...claim, nextRetryAt: null, errorClass: null, lastError: null, finishedAt: null, responsePayload: null,
      }).where(eq(publishJobs.id, existing.id)).returning()
      : await tx.insert(publishJobs).values({
        ...claim, adapter: 'tiktok_shop', jobType: 'publish', idempotencyKey: key, maxAttempts: MAX_ATTEMPTS,
      }).returning();
    return { reused: false, row: row!, shopId: shop.id };
  });
  if (lease.reused) {
    if (lease.row.status === 'succeeded') {
      await markDistributionPublished(store, {
        productId: id, siteCode, shopAccountId: lease.row.shopAccountId, channelMode: 'tiktok_shop',
        dataEnvironment, publishJobId: lease.row.id,
      }).catch(() => undefined);
    }
    return { job: jobRowToView(lease.row, product.title), shippingCheck, idempotentReused: true };
  }
  const key = lease.row.idempotencyKey;
  const jobId = lease.row.id;
  const ownsLease = and(eq(publishJobs.id, jobId), eq(publishJobs.status, 'running'),
    eq(publishJobs.lockedBy, leaseToken), sql`${publishJobs.leaseExpiresAt} > clock_timestamp()`);
  const shopId = lease.shopId;

  type Outcome =
    | {
      ok: true; remoteItemId: string; remoteGlobalId: string | null;
      mediaUris: Record<string, string>; uploadedMedia: string[]; reusedExisting: boolean;
      listingCheck: { ok: boolean; errors: string[]; warnings: string[] } | null;
    }
    | { ok: false; errorMessage: string; errorClass: string; errorCode: string };
  let outcome: Outcome;
  try {
    const assets = await store.db.select({ storageUrl: mediaAssets.storageUrl }).from(mediaAssets).where(and(
      eq(mediaAssets.productId, id),
      sql`${mediaAssets.status} <> 'archived' AND ${mediaAssets.assetKind} <> 'stitched_review'`,
    )).orderBy(mediaAssets.id);
    const images = [...new Set([
      ...assets.map(asset => stringOrNull(asset.storageUrl)).filter((value): value is string => !!value),
      ...(stringOrNull(product.coverUrl) ? [stringOrNull(product.coverUrl)!] : []),
    ])];
    let existingDbRemote: string | null = null;
    const listingResult = await store.pg.query<{ remote_site_item_id: string | null; version: number | null }>(
      `SELECT l.remote_site_item_id, e.version::int AS version
       FROM platform_listings l LEFT JOIN profit_evaluations e ON e.id = l.evaluation_id
       WHERE l.shop_account_id = $1 AND l.platform = 'tiktok_shop' AND l.site_code = $2
         AND l.product_id = $3 LIMIT 1`,
      [shopId.toString(), siteCode, id.toString()],
    );
    const listingRow = listingResult.rows[0];
    if (listingRow?.remote_site_item_id && Number(listingRow.version) === evaluation.version) {
      existingDbRemote = listingRow.remote_site_item_id;
    }
    if (existingDbRemote && typeof adapter.registerExistingListing === 'function') {
      adapter.registerExistingListing(key, { remoteItemId: existingDbRemote, status: 'listed' });
    }
    const lookup = await adapter.findExistingListing(key);
    let existingRemote = lookup.found ? (lookup.remoteItemId ?? lookup.remoteSiteItemId ?? null) : null;
    if (!existingRemote && existingDbRemote) existingRemote = existingDbRemote;
    if (existingRemote) {
      outcome = {
        ok: true, remoteItemId: existingRemote, remoteGlobalId: lookup.remoteGlobalId ?? null,
        mediaUris: {}, uploadedMedia: [], reusedExisting: true, listingCheck: null,
      };
    } else {
      const uploaded = await adapter.uploadMedia(images);
      const mediaUris: Record<string, string> = {};
      images.forEach((image, index) => {
        const uri = uploaded[index] ?? uploaded[0];
        if (uri) mediaUris[image] = uri;
      });
      const listingPayload = buildListingPayload({
        key, productId: id, evaluation, siteCode, product, primaryQuote, images, shippingCheck,
      });
      listingPayload.mediaUris = mediaUris;
      listingPayload.shipping = shippingInput;
      const check = await adapter.listingCheck(listingPayload);
      const errors = Array.isArray(check?.errors) ? check.errors : [];
      const warnings = Array.isArray(check?.warnings) ? check.warnings : [];
      if (!check?.ok) {
        throw new PublishFlowError(errors.join('；') || '上架资料校验未通过', 'validation', 'LISTING_CHECK_FAILED');
      }
      const created = await adapter.createListing(listingPayload);
      if (!created || typeof created.remoteItemId !== 'string' || !created.remoteItemId.trim()) {
        throw new PublishFlowError('模拟上架未返回商品编号', 'unknown', 'REMOTE_ID_MISSING');
      }
      outcome = {
        ok: true, remoteItemId: created.remoteItemId.trim(),
        remoteGlobalId: created.remoteGlobalId ?? null,
        mediaUris, uploadedMedia: uploaded,
        reusedExisting: created.reusedExisting === true,
        listingCheck: { ok: true, errors, warnings },
      };
    }
  } catch (error) {
    outcome = {
      ok: false,
      errorMessage: publishErrorMessage(error),
      errorClass: publishErrorClass(error),
      errorCode: publishErrorCode(error),
    };
  }

  const now = new Date();
  let finalRow: JobRow;
  if (outcome.ok) {
    const success = outcome;
    finalRow = await store.db.transaction(async tx => {
      // Keep the same lock order while replacing the running reservation with the listing.
      await tx.select({ id: products.id }).from(products).where(eq(products.id, id)).for('update');
      const shopAccountId = explicitShopId !== undefined
        ? (await lockTargetShop(tx, explicitShopId, siteCode)).id
        : (await ensureShopAccount(tx, siteCode)).id;
      if (shopAccountId !== shopId) throw new PublishError('店铺已变更');
      const listingEvaluationId = await ensureTikTokEvaluation(tx, evaluation);
      const meta = recordOf(product.metrics);
      const localized = localizedProductCopy(meta, siteCode, product.title, product.title);
      const title = localized.title || product.sourceProductId;
      const description = localized.description || product.title;
      const salePrice = finiteNumber(evaluation.salePrice) ?? finiteNumber(product.price) ?? 0;
      const categoryId = stringOrNull(product.categoryPath) ?? 'tiktok_' + site.code.toLowerCase() + '_general';
      const [listing] = await tx.insert(platformListings).values({
        shopAccountId,
        productId: id,
        platform: 'tiktok_shop',
        siteCode,
        evaluationId: listingEvaluationId,
        locale: site.locale,
        title,
        description,
        categoryId,
        attributes: {},
        price: String(salePrice),
        currency: site.currency,
        remoteSiteItemId: success.remoteItemId,
        platformStatus: 'listed',
        lastError: null,
        listedAt: now,
        archivedAt: null,
        updatedAt: now,
      }).onConflictDoUpdate({
        target: [
          platformListings.shopAccountId, platformListings.platform,
          platformListings.siteCode, platformListings.productId,
        ],
        setWhere: sql`${evaluation.version} >= (SELECT version FROM profit_evaluations
          WHERE id = ${platformListings.evaluationId})`,
        set: {
          evaluationId: listingEvaluationId,
          locale: site.locale,
          title,
          description,
          categoryId,
          attributes: {},
          price: String(salePrice),
          currency: site.currency,
          remoteSiteItemId: success.remoteItemId,
          platformStatus: 'listed',
          lastError: null,
          listedAt: now,
          archivedAt: null,
          updatedAt: now,
        },
      }).returning({ id: platformListings.id });
      const listingId = listing?.id ?? null;
      const responsePayload = {
        remoteItemId: success.remoteItemId,
        remoteSiteItemId: success.remoteItemId,
        remoteGlobalId: success.remoteGlobalId,
        mediaUris: success.mediaUris,
        uploadedMedia: success.uploadedMedia,
        reusedExisting: success.reusedExisting,
        listingCheck: success.listingCheck,
        shippingCheck,
        listingId: listingId === null ? null : Number(listingId),
      };
      const [updated] = await tx.update(publishJobs).set({
        listingId,
        status: 'succeeded',
        responsePayload,
        lastError: null,
        errorClass: null,
        finishedAt: now,
        leaseExpiresAt: null,
        lockedBy: null,
        lockedAt: null,
        updatedAt: now,
      }).where(ownsLease).returning();
      if (!updated) throw new PublishError('发布任务租约已失效，请刷新查看最新进度', 409, 'lease_lost');
      await markDistributionPublished(tx, {
        productId: id, siteCode, shopAccountId: shopId, channelMode: 'tiktok_shop',
        dataEnvironment, publishJobId: jobId,
      });
      return updated;
    });
  } else {
    const failure = outcome;
    finalRow = await store.db.transaction(async tx => {
      const [updated] = await tx.update(publishJobs).set({
        status: 'failed',
        errorClass: failure.errorClass,
        lastError: { code: failure.errorCode, message: failure.errorMessage },
        responsePayload: {
          shippingCheck,
          error: { code: failure.errorCode, message: failure.errorMessage },
        },
        finishedAt: now,
        leaseExpiresAt: null,
        lockedBy: null,
        lockedAt: null,
        updatedAt: now,
      }).where(ownsLease).returning();
      if (!updated) throw new PublishError('发布任务租约已失效，请刷新查看最新进度', 409, 'lease_lost');
      const ambiguous = ['network', 'platform_5xx', 'unknown'].includes(failure.errorClass);
      if (ambiguous) {
        await markDistributionUncertain(tx, {
          productId: id, siteCode, shopAccountId: shopId, channelMode: 'tiktok_shop',
          dataEnvironment, publishJobId: jobId, overrideReason: failure.errorMessage,
        });
      } else {
        await releaseDistribution(tx, {
          productId: id, siteCode, shopAccountId: shopId, channelMode: 'tiktok_shop',
          dataEnvironment, overrideReason: failure.errorMessage,
        });
      }
      return updated;
    });
  }
  return { job: jobRowToView(finalRow, product.title), shippingCheck, idempotentReused: false };
}

export async function listPublishJobs(
  store: Database, filters?: ListPublishJobsFilters,
): Promise<{ items: PublishJobView[]; total: number }>;
export async function listPublishJobs(
  filters: ListPublishJobsFilters & { store: Database },
): Promise<{ items: PublishJobView[]; total: number }>;
export async function listPublishJobs(
  first: Database | (ListPublishJobsFilters & { store: Database }),
  second: ListPublishJobsFilters = {},
): Promise<{ items: PublishJobView[]; total: number }> {
  const store = isDatabase(first) ? first : first.store;
  const filters: ListPublishJobsFilters = isDatabase(first) ? second : first;
  if (!store) throw new PublishError('缺少数据库连接', 500);
  const conditions: string[] = [];
  const params: unknown[] = [];
  const status = filters.status?.trim();
  if (status) {
    if (!(PUBLISH_STATUSES as readonly string[]).includes(status)) {
      throw new PublishError('发布任务状态筛选无效', 400);
    }
    params.push(status);
    conditions.push('j.status = $' + params.length);
  }
  if (filters.productId !== undefined) {
    const raw = filters.productId;
    const text = typeof raw === 'number' ? (Number.isSafeInteger(raw) && raw > 0 ? String(raw) : '')
      : /^\d{1,18}$/.test(String(raw).trim()) ? String(raw).trim() : '';
    if (!text || BigInt(text) <= 0n) throw new PublishError('商品编号无效', 400);
    params.push(text);
    conditions.push("COALESCE(j.request_payload->>'productId', l.product_id::text) = $" + params.length);
  }
  if (filters.siteCode !== undefined && filters.siteCode !== '') {
    let site: string;
    try { site = getSiteConfig(filters.siteCode).code; } catch { throw new PublishError('站点筛选无效', 400); }
    params.push(site);
    conditions.push("COALESCE(j.request_payload->>'siteCode', l.site_code, 'VN') = $" + params.length);
  }
  const limit = filters.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new PublishError('返回数量必须在 1 到 200 之间', 400);
  }
  params.push(limit);
  const where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : '';
  const { rows } = await store.pg.query<{
    id: string; adapter: string; job_type: string; status: string; idempotency_key: string;
    attempt: number; max_attempts: number; request_payload: unknown; response_payload: unknown;
    error_class: string | null; last_error: unknown; listing_id: string | null;
    created_at: Date | string; updated_at: Date | string; finished_at: Date | string | null;
    product_id: string | null; product_title: string | null; listing_site: string | null;
    product_trigger_mode: string | null;
  }>(`SELECT j.id::text AS id, j.adapter, j.job_type, j.status, j.idempotency_key,
        j.attempt, j.max_attempts, j.request_payload, j.response_payload,
        j.error_class, j.last_error, j.listing_id::text AS listing_id,
        j.created_at, j.updated_at, j.finished_at,
        p.id::text AS product_id, p.title AS product_title, l.site_code AS listing_site,
        p.metrics->>'triggerMode' AS product_trigger_mode
      FROM publish_jobs j
      LEFT JOIN platform_listings l ON l.id = j.listing_id
      LEFT JOIN products p ON p.id::text = COALESCE(j.request_payload->>'productId', l.product_id::text)
      ${where}
      ORDER BY j.created_at DESC, j.id DESC
      LIMIT $${params.length}`,
    params,
  );
  const items = rows.map(row => {
    const requestPayload: Record<string, unknown> = { siteCode: row.listing_site, productId: row.product_id, ...recordOf(row.request_payload) };
    if (requestPayload.dataEnvironment === undefined && row.product_trigger_mode === 'sandbox') {
      requestPayload.dataEnvironment = 'sandbox';
    }
    return buildJobView({
    id: row.id, adapter: row.adapter, jobType: row.job_type, status: row.status,
    idempotencyKey: row.idempotency_key, attempt: row.attempt, maxAttempts: row.max_attempts,
    requestPayload,
    responsePayload: row.response_payload,
    errorClass: row.error_class, lastError: row.last_error,
    listingId: row.listing_id, createdAt: row.created_at,
    updatedAt: row.updated_at, finishedAt: row.finished_at,
    productTitle: row.product_title,
  });
  });
  return { items, total: items.length };
}
