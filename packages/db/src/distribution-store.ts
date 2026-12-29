import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Database } from './runtime.js';
import { distributionRecords, products, shopAccounts } from './schema.js';
import { parseSafePositiveId } from './ids.js';
import { CrossShopError, type CrossShopConflict } from './shop-store.js';

type Transaction = Parameters<Parameters<Database['db']['transaction']>[0]>[0];
type DistributionTarget = Database | Transaction | { db: Database['db'] };
type DistributionRow = typeof distributionRecords.$inferSelect;

export type DistributionStatus = 'reserved' | 'exported' | 'published' | 'released' | 'uncertain_pending';
export const ACTIVE_DISTRIBUTION_STATUSES: readonly DistributionStatus[] = [
  'reserved', 'exported', 'published', 'uncertain_pending',
] as const;

export class DistributionError extends Error {
  constructor(message: string, readonly status = 409, readonly code = 'distribution_error') {
    super(message);
    this.name = 'DistributionError';
  }
}

export interface DistributionRecordView {
  id: number;
  productId: number;
  siteCode: string;
  shopAccountId: number;
  channelMode: string;
  dataEnvironment: string;
  status: DistributionStatus;
  exportReceiptId: number | null;
  publishJobId: number | null;
  overrideByUserId: number | null;
  overrideReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export type DistributionRecordList = DistributionRecordView[] & { items: DistributionRecordView[]; total: number };

export interface ReserveDistributionInput {
  productId: number | bigint | string;
  siteCode?: string | null;
  shopAccountId: number | bigint | string;
  channelMode?: string | null;
  dataEnvironment?: string | null;
  exportReceiptId?: number | bigint | string | null;
  publishJobId?: number | bigint | string | null;
  overrideByUserId?: number | bigint | string | null;
  overrideReason?: string | null;
}

export interface DistributionTransitionInput {
  distributionId?: number | bigint | string | null;
  productId?: number | bigint | string | null;
  shopAccountId?: number | bigint | string | null;
  siteCode?: string | null;
  channelMode?: string | null;
  dataEnvironment?: string | null;
  exportReceiptId?: number | bigint | string | null;
  publishJobId?: number | bigint | string | null;
  overrideByUserId?: number | bigint | string | null;
  overrideReason?: string | null;
}

export interface ListDistributionsFilters {
  productId?: number | bigint | string;
  shopAccountId?: number | bigint | string;
  siteCode?: string;
  channelMode?: string;
  dataEnvironment?: string;
  status?: DistributionStatus | DistributionStatus[];
  includeReleased?: boolean;
}

function isTransaction(target: unknown): target is Transaction {
  return !!target && typeof target === 'object' && 'nestedIndex' in target;
}

function resolveDb(target: DistributionTarget): Database['db'] | Transaction {
  if ('db' in target) return target.db;
  return target as Database['db'] | Transaction;
}

async function runInTransaction<T>(target: DistributionTarget, run: (tx: Transaction) => Promise<T>): Promise<T> {
  if (isTransaction(target)) return run(target);
  const db = ('db' in target ? target.db : target) as Database['db'];
  if (!db || typeof db.transaction !== 'function') throw new DistributionError('缺少数据库事务入口', 500);
  return db.transaction(tx => run(tx));
}

function finiteId(value: unknown, name: string): number | null {
  if (value === undefined || value === null || value === '') return null;
  return parseSafePositiveId(value, name);
}

function cleanText(value: unknown, max: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, max);
}

function iso(value: Date | string | null | undefined): string {
  if (value instanceof Date) return value.toISOString();
  const parsed = value ? new Date(value) : new Date(0);
  return Number.isNaN(parsed.getTime()) ? new Date(0).toISOString() : parsed.toISOString();
}

export function distributionRecordView(row: DistributionRow): DistributionRecordView {
  return {
    id: Number(row.id),
    productId: Number(row.productId),
    siteCode: row.siteCode,
    shopAccountId: Number(row.shopAccountId),
    channelMode: row.channelMode,
    dataEnvironment: row.dataEnvironment,
    status: row.status as DistributionStatus,
    exportReceiptId: row.exportReceiptId === null || row.exportReceiptId === undefined ? null : Number(row.exportReceiptId),
    publishJobId: row.publishJobId === null || row.publishJobId === undefined ? null : Number(row.publishJobId),
    overrideByUserId: row.overrideByUserId === null || row.overrideByUserId === undefined ? null : Number(row.overrideByUserId),
    overrideReason: row.overrideReason ?? null,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

// Four-tuple cross-shop advisory lock: (site_code, product_id, channel_mode, data_environment).
// The shop id is intentionally excluded so every shop serializes on the same product slot.
async function acquireDistributionLock(tx: Transaction, siteCode: string, productId: number,
  channelMode: string, dataEnvironment: string) {
  const left = siteCode + ':' + productId;
  const right = channelMode + ':' + dataEnvironment;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${left}), hashtext(${right}))`);
}

async function resolveSiteCode(tx: Transaction, productId: number, requested?: string | null): Promise<string> {
  if (requested && requested.trim()) return requested.trim().toUpperCase();
  const [product] = await tx.select({ siteCode: products.sourceSiteCode }).from(products)
    .where(eq(products.id, BigInt(productId))).limit(1);
  if (!product) throw new DistributionError('商品不存在', 404, 'product_not_found');
  return product.siteCode;
}

async function findActiveRow(tx: Transaction, productId: number, shopAccountId: number) {
  const [row] = await tx.select().from(distributionRecords).where(and(
    eq(distributionRecords.productId, BigInt(productId)),
    eq(distributionRecords.shopAccountId, BigInt(shopAccountId)),
    inArray(distributionRecords.status, [...ACTIVE_DISTRIBUTION_STATUSES]),
  )).orderBy(distributionRecords.id).limit(1);
  return row;
}

async function findActiveCrossShopConflicts(tx: Transaction, productId: number, siteCode: string,
  shopAccountId: number, dataEnvironment: string): Promise<CrossShopConflict[]> {
  const rows = await tx.select({
    shopAccountId: distributionRecords.shopAccountId,
    shopName: shopAccounts.shopName,
    shopRef: shopAccounts.shopRef,
    status: distributionRecords.status,
  }).from(distributionRecords)
    .innerJoin(shopAccounts, eq(shopAccounts.id, distributionRecords.shopAccountId))
    .where(and(
      eq(distributionRecords.productId, BigInt(productId)),
      eq(distributionRecords.siteCode, siteCode),
      eq(distributionRecords.dataEnvironment, dataEnvironment),
      inArray(distributionRecords.status, [...ACTIVE_DISTRIBUTION_STATUSES]),
      sql`${distributionRecords.shopAccountId} <> ${BigInt(shopAccountId)}`,
    ));
  return rows.map(row => ({
    shopAccountId: Number(row.shopAccountId),
    shopName: row.shopName ?? row.shopRef,
    status: row.status === 'published' ? 'listed' as const : 'exported' as const,
  }));
}

async function reserveInTransaction(tx: Transaction, input: ReserveDistributionInput): Promise<DistributionRow> {
  if (!input || typeof input !== 'object') throw new DistributionError('配送记录参数无效', 400);
  const productId = parseSafePositiveId(input.productId, '商品编号');
  const shopAccountId = parseSafePositiveId(input.shopAccountId, '店铺编号');
  const siteCode = await resolveSiteCode(tx, productId, input.siteCode);
  if (!/^[A-Z]{2}$/.test(siteCode)) throw new DistributionError('站点无效', 400, 'site_invalid');
  const channelMode = cleanText(input.channelMode, 64) ?? 'manual_export';
  const dataEnvironment = cleanText(input.dataEnvironment, 32) ?? 'live';
  await acquireDistributionLock(tx, siteCode, productId, channelMode, dataEnvironment);
  const [product] = await tx.select({ id: products.id }).from(products)
    .where(eq(products.id, BigInt(productId))).limit(1);
  if (!product) throw new DistributionError('商品不存在', 404, 'product_not_found');
  const [shop] = await tx.select({ id: shopAccounts.id }).from(shopAccounts)
    .where(eq(shopAccounts.id, BigInt(shopAccountId))).limit(1);
  if (!shop) throw new DistributionError('店铺不存在', 404, 'shop_not_found');
  const existing = await findActiveRow(tx, productId, shopAccountId);
  if (existing) return existing;
  const exportReceiptId = finiteId(input.exportReceiptId, '导出回执编号');
  const publishJobId = finiteId(input.publishJobId, '发布任务编号');
  const overrideByUserId = finiteId(input.overrideByUserId, '操作人编号');
  const overrideReason = cleanText(input.overrideReason, 500);
  const conflicts = await findActiveCrossShopConflicts(tx, productId, siteCode, shopAccountId, dataEnvironment);
  if (conflicts.length && !overrideReason) throw new CrossShopError(conflicts);
  const [row] = await tx.insert(distributionRecords).values({
    productId: BigInt(productId),
    siteCode,
    shopAccountId: BigInt(shopAccountId),
    channelMode,
    dataEnvironment,
    status: 'reserved',
    exportReceiptId: exportReceiptId === null ? null : BigInt(exportReceiptId),
    publishJobId: publishJobId === null ? null : BigInt(publishJobId),
    overrideByUserId: overrideByUserId === null ? null : BigInt(overrideByUserId),
    overrideReason,
  }).onConflictDoNothing().returning();
  if (row) return row;
  // ON CONFLICT DO NOTHING keeps the PG transaction usable (no 25P02 aborted state).
  const raced = await findActiveRow(tx, productId, shopAccountId);
  if (raced) return raced;
  throw new DistributionError('创建配送预占失败，请重试', 409, 'distribution_conflict');
}

export async function reserveDistribution(target: DistributionTarget, input: ReserveDistributionInput): Promise<DistributionRecordView> {
  const row = await runInTransaction(target, tx => reserveInTransaction(tx, input));
  return distributionRecordView(row);
}

async function resolveTransitionRow(tx: Transaction, input: DistributionTransitionInput) {
  const distributionId = finiteId(input.distributionId, '配送记录编号');
  if (distributionId !== null) {
    const [row] = await tx.select().from(distributionRecords)
      .where(eq(distributionRecords.id, BigInt(distributionId))).limit(1);
    return row;
  }
  const productId = finiteId(input.productId, '商品编号');
  const shopAccountId = finiteId(input.shopAccountId, '店铺编号');
  if (productId === null || shopAccountId === null) return undefined;
  return findActiveRow(tx, productId, shopAccountId);
}

async function ensureTransitionRow(tx: Transaction, input: DistributionTransitionInput) {
  const row = await resolveTransitionRow(tx, input);
  if (row) return row;
  if (input.productId !== undefined && input.productId !== null
    && input.shopAccountId !== undefined && input.shopAccountId !== null) {
    return reserveInTransaction(tx, {
      productId: input.productId,
      shopAccountId: input.shopAccountId,
      siteCode: input.siteCode,
      channelMode: input.channelMode,
      dataEnvironment: input.dataEnvironment,
      overrideByUserId: input.overrideByUserId,
      overrideReason: input.overrideReason,
    });
  }
  return undefined;
}

export async function markDistributionExported(target: DistributionTarget,
  input: DistributionTransitionInput): Promise<DistributionRecordView | null> {
  const row = await runInTransaction(target, async tx => {
    const current = await ensureTransitionRow(tx, input);
    if (!current) return undefined;
    const exportReceiptId = finiteId(input.exportReceiptId, '导出回执编号');
    const publishJobId = finiteId(input.publishJobId, '发布任务编号');
    const [updated] = await tx.update(distributionRecords).set({
      status: 'exported',
      exportReceiptId: exportReceiptId === null ? current.exportReceiptId : BigInt(exportReceiptId),
      publishJobId: publishJobId === null ? current.publishJobId : BigInt(publishJobId),
      updatedAt: new Date(),
    }).where(and(
      eq(distributionRecords.id, current.id),
      inArray(distributionRecords.status, ['reserved', 'exported']),
    )).returning();
    if (updated) return updated;
    // Never downgrade a published (or uncertain) record back to exported.
    const [unchanged] = await tx.select().from(distributionRecords)
      .where(eq(distributionRecords.id, current.id)).limit(1);
    return unchanged ?? current;
  });
  return row ? distributionRecordView(row) : null;
}

export async function markDistributionPublished(target: DistributionTarget,
  input: DistributionTransitionInput): Promise<DistributionRecordView | null> {
  const row = await runInTransaction(target, async tx => {
    const current = await ensureTransitionRow(tx, input);
    if (!current) return undefined;
    const exportReceiptId = finiteId(input.exportReceiptId, '导出回执编号');
    const publishJobId = finiteId(input.publishJobId, '发布任务编号');
    const [updated] = await tx.update(distributionRecords).set({
      status: 'published',
      exportReceiptId: exportReceiptId === null ? current.exportReceiptId : BigInt(exportReceiptId),
      publishJobId: publishJobId === null ? current.publishJobId : BigInt(publishJobId),
      updatedAt: new Date(),
    }).where(eq(distributionRecords.id, current.id)).returning();
    return updated;
  });
  return row ? distributionRecordView(row) : null;
}

export async function markDistributionUncertain(target: DistributionTarget,
  input: DistributionTransitionInput): Promise<DistributionRecordView | null> {
  const row = await runInTransaction(target, async tx => {
    const current = await ensureTransitionRow(tx, input);
    if (!current) return undefined;
    const publishJobId = finiteId(input.publishJobId, '发布任务编号');
    const [updated] = await tx.update(distributionRecords).set({
      status: 'uncertain_pending',
      publishJobId: publishJobId === null ? current.publishJobId : BigInt(publishJobId),
      overrideReason: cleanText(input.overrideReason, 500) ?? current.overrideReason,
      updatedAt: new Date(),
    }).where(eq(distributionRecords.id, current.id)).returning();
    return updated;
  });
  return row ? distributionRecordView(row) : null;
}

export async function releaseDistribution(target: DistributionTarget,
  input: DistributionTransitionInput): Promise<DistributionRecordView | null> {
  const row = await runInTransaction(target, async tx => {
    const current = await resolveTransitionRow(tx, input);
    if (!current) return undefined;
    const overrideByUserId = finiteId(input.overrideByUserId, '操作人编号');
    const [updated] = await tx.update(distributionRecords).set({
      status: 'released',
      overrideByUserId: overrideByUserId === null ? current.overrideByUserId : BigInt(overrideByUserId),
      overrideReason: cleanText(input.overrideReason, 500) ?? current.overrideReason,
      updatedAt: new Date(),
    }).where(eq(distributionRecords.id, current.id)).returning();
    return updated;
  });
  return row ? distributionRecordView(row) : null;
}

export async function getDistributionRecord(target: DistributionTarget,
  id: number | bigint | string): Promise<DistributionRecordView | null> {
  const distributionId = parseSafePositiveId(id, '配送记录编号');
  const db = resolveDb(target);
  const [row] = await db.select().from(distributionRecords)
    .where(eq(distributionRecords.id, BigInt(distributionId))).limit(1);
  return row ? distributionRecordView(row) : null;
}

export async function listActiveDistributions(target: DistributionTarget,
  filters: ListDistributionsFilters = {}): Promise<DistributionRecordList> {
  const db = resolveDb(target);
  const conditions = [];
  if (filters.status !== undefined) {
    const statuses = (Array.isArray(filters.status) ? filters.status : [filters.status])
      .filter((status): status is DistributionStatus => (ACTIVE_DISTRIBUTION_STATUSES as readonly string[]).includes(status) || status === 'released');
    if (statuses.length) conditions.push(inArray(distributionRecords.status, statuses));
  } else if (!filters.includeReleased) {
    conditions.push(inArray(distributionRecords.status, [...ACTIVE_DISTRIBUTION_STATUSES]));
  }
  if (filters.productId !== undefined && filters.productId !== null && String(filters.productId) !== '') {
    conditions.push(eq(distributionRecords.productId, BigInt(parseSafePositiveId(filters.productId, '商品编号'))));
  }
  if (filters.shopAccountId !== undefined && filters.shopAccountId !== null && String(filters.shopAccountId) !== '') {
    conditions.push(eq(distributionRecords.shopAccountId, BigInt(parseSafePositiveId(filters.shopAccountId, '店铺编号'))));
  }
  if (filters.siteCode) conditions.push(eq(distributionRecords.siteCode, filters.siteCode.trim().toUpperCase()));
  if (filters.channelMode) conditions.push(eq(distributionRecords.channelMode, filters.channelMode.trim()));
  if (filters.dataEnvironment) conditions.push(eq(distributionRecords.dataEnvironment, filters.dataEnvironment.trim()));
  const rows = await db.select().from(distributionRecords)
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(distributionRecords.id);
  const items = rows.map(distributionRecordView);
  const list = items as DistributionRecordList;
  Object.defineProperty(list, 'items', { value: items, enumerable: false, configurable: true });
  Object.defineProperty(list, 'total', { value: items.length, enumerable: false, configurable: true });
  return list;
}
