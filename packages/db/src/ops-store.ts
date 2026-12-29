import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { eq } from 'drizzle-orm';
import { getSiteConfig, isEnabledSite } from '@selection/core';
import type { Database } from './runtime.js';
import { exportReceipts, products, selectionSchedules, shopAccounts } from './schema.js';

export type TriggerMode = 'auto' | 'sandbox';
export type ListingStatus = 'exported' | 'listed' | 'failed' | 'abandoned';
export const LISTING_STATUSES: readonly ListingStatus[] = ['exported', 'listed', 'failed', 'abandoned'];
export const TRIGGER_MODES: readonly TriggerMode[] = ['auto', 'sandbox'];
export const SCHEDULE_TIMEZONE = 'Asia/Shanghai';
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
const MAX_SEARCH_DAYS = 366 * 5;

export class OpsError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
    this.name = 'OpsError';
  }
}

export interface SelectionScheduleView {
  siteCode: string;
  enabled: boolean;
  cronExpr: string;
  timezone: string;
  maxProducts: number;
  dailyBudgetCny: number;
  triggerMode: TriggerMode;
  lastRunAt: string | null;
  nextRunAt: string | null;
  lastRunId: string | null;
  updatedBy: string | null;
  updatedAt: string;
}

export interface ZipManifestEntry {
  path: string;
  bytes: number;
  sha256: string | null;
}

export interface ExportReceiptView {
  id: number;
  productId: number;
  dataEnvironment: 'live' | 'sandbox';
  productTitle: string;
  productTitleZh: string | null;
  siteCode: string;
  shopAccountId: number | null;
  shopName: string | null;
  coverUrl: string | null;
  sourceImageProxyUrl: string;
  evaluationVersion: number | null;
  netProfitCny: string | null;
  netMarginRate: string | null;
  exportHash: string;
  fileManifest: ZipManifestEntry[];
  zipSizeBytes: number;
  exportedBy: string | null;
  exportedAt: string;
  listingStatus: ListingStatus;
  platformListingUrl: string | null;
  platformItemId: string | null;
  receiptNote: string | null;
  feeUnverified: boolean;
  fee_unverified: boolean;
  feeTier: string;
  feeWarning: string | null;
  feeWarnings: string[];
  updatedBy: string | null;
  updatedAt: string;
}

function iso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

// Pure-TS 5-field cron parser. Strict numeric syntax with plain Chinese messages.
export interface CronFields {
  minutes: number[];
  hours: number[];
  daysOfMonth: number[];
  months: number[];
  daysOfWeek: number[];
  domRestricted: boolean;
  dowRestricted: boolean;
}

const CRON_FIELDS = [
  { name: '分钟', min: 0, max: 59 },
  { name: '小时', min: 0, max: 23 },
  { name: '日期', min: 1, max: 31 },
  { name: '月份', min: 1, max: 12 },
  { name: '星期', min: 0, max: 7 },
] as const;

function parseCronField(raw: string, def: { name: string; min: number; max: number }, isDow: boolean) {
  if (!raw) throw new OpsError('定时表达式的' + def.name + '字段不能为空');
  const values = new Set<number>();
  for (const item of raw.split(',')) {
    if (!item) throw new OpsError('定时表达式的' + def.name + '字段格式无效');
    if (!/^[0-9*,/-]+$/.test(item)) throw new OpsError('定时表达式的' + def.name + '字段包含非法字符');
    const slash = item.split('/');
    if (slash.length > 2) throw new OpsError('定时表达式的' + def.name + '字段格式无效');
    const base = slash[0]!;
    let step = 1;
    if (slash.length === 2) {
      if (!/^\d+$/.test(slash[1]!)) throw new OpsError('定时表达式的' + def.name + '字段步长必须为正整数');
      step = Number(slash[1]);
      if (!Number.isSafeInteger(step) || step < 1) throw new OpsError('定时表达式的' + def.name + '字段步长必须为正整数');
    }
    let start: number;
    let end: number;
    if (base === '*') {
      start = def.min;
      end = def.max;
    } else {
      const range = /^(\d+)-(\d+)$/.exec(base);
      if (range) {
        start = Number(range[1]);
        end = Number(range[2]);
        if (start > end) throw new OpsError('定时表达式的' + def.name + '字段范围起始值不能大于结束值');
      } else if (/^\d+$/.test(base)) {
        start = Number(base);
        end = slash.length === 2 ? def.max : start;
      } else {
        throw new OpsError('定时表达式的' + def.name + '字段格式无效');
      }
    }
    if (start < def.min || start > def.max || end < def.min || end > def.max) {
      throw new OpsError('定时表达式的' + def.name + '字段超出范围 ' + def.min + '-' + def.max);
    }
    for (let value = start; value <= end; value += step) {
      values.add(isDow && value === 7 ? 0 : value);
    }
  }
  if (!values.size) throw new OpsError('定时表达式的' + def.name + '字段格式无效');
  return [...values].sort((a, b) => a - b);
}

export function parseCronExpression(expr: unknown): CronFields {
  if (typeof expr !== 'string' || !expr.trim()) throw new OpsError('定时表达式不能为空');
  const trimmed = expr.trim();
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) throw new OpsError('定时表达式需为 5 段（分 时 日 月 周）');
  const [minute, hour, dom, month, dow] = parts as [string, string, string, string, string];
  return {
    minutes: parseCronField(minute, CRON_FIELDS[0], false),
    hours: parseCronField(hour, CRON_FIELDS[1], false),
    daysOfMonth: parseCronField(dom, CRON_FIELDS[2], false),
    months: parseCronField(month, CRON_FIELDS[3], false),
    daysOfWeek: parseCronField(dow, CRON_FIELDS[4], true),
    domRestricted: !/^\*(?:\/0*1)?$/.test(dom),
    dowRestricted: !/^\*(?:\/0*1)?$/.test(dow),
  };
}

export function validateCronExpression(expr: unknown): string {
  parseCronExpression(expr);
  return (expr as string).trim();
}

export function nextCronRun(expr: string, from: Date = new Date(), timezone = SCHEDULE_TIMEZONE): Date {
  if (timezone !== SCHEDULE_TIMEZONE) throw new OpsError('仅支持 ' + SCHEDULE_TIMEZONE + ' 时区');
  const fields = parseCronExpression(expr);
  const base = from instanceof Date && !Number.isNaN(from.getTime()) ? from : new Date();
  const startMs = Math.floor(base.getTime() / 60000) * 60000 + 60000;
  const startLocal = new Date(startMs + SHANGHAI_OFFSET_MS);
  let year = startLocal.getUTCFullYear();
  let month = startLocal.getUTCMonth() + 1;
  let day = startLocal.getUTCDate();
  for (let i = 0; i < MAX_SEARCH_DAYS; i++) {
    const local = new Date(Date.UTC(year, month - 1, day));
    const currentYear = local.getUTCFullYear();
    const currentMonth = local.getUTCMonth() + 1;
    const currentDay = local.getUTCDate();
    const monthOk = fields.months.includes(currentMonth);
    const domOk = fields.daysOfMonth.includes(currentDay);
    const dowOk = fields.daysOfWeek.includes(local.getUTCDay());
    const dayOk = fields.domRestricted && fields.dowRestricted
      ? domOk || dowOk
      : fields.domRestricted ? domOk : fields.dowRestricted ? dowOk : true;
    if (monthOk && dayOk) {
      for (const hour of fields.hours) {
        for (const minute of fields.minutes) {
          const candidate = Date.UTC(currentYear, currentMonth - 1, currentDay, hour, minute) - SHANGHAI_OFFSET_MS;
          if (candidate >= startMs) return new Date(candidate);
        }
      }
    }
    const next = new Date(Date.UTC(year, month - 1, day + 1));
    year = next.getUTCFullYear();
    month = next.getUTCMonth() + 1;
    day = next.getUTCDate();
  }
  throw new OpsError('定时表达式在未来 5 年内没有可执行时间');
}

async function ensureScheduleRow(store: Database, siteCode: string) {
  await store.pg.query(
    'INSERT INTO selection_schedules (site_code) VALUES ($1) ON CONFLICT (site_code) DO NOTHING',
    [siteCode],
  );
}

function toScheduleView(row: typeof selectionSchedules.$inferSelect, now = new Date()): SelectionScheduleView {
  const timezone = row.timezone || SCHEDULE_TIMEZONE;
  let nextRunAt: string | null = null;
  if (row.enabled) {
    try {
      nextRunAt = nextCronRun(row.cronExpr, now, timezone).toISOString();
    } catch {
      nextRunAt = null;
    }
  }
  return {
    siteCode: row.siteCode,
    enabled: row.enabled,
    cronExpr: row.cronExpr,
    timezone,
    maxProducts: Number(row.maxProducts),
    dailyBudgetCny: Number(row.dailyBudgetCny),
    triggerMode: row.triggerMode as TriggerMode,
    lastRunAt: iso(row.lastRunAt),
    nextRunAt,
    lastRunId: row.lastRunId ?? null,
    updatedBy: row.updatedBy ?? null,
    updatedAt: iso(row.updatedAt) ?? now.toISOString(),
  };
}

export function scheduleSiteCode(siteCode: string) {
  if (!isEnabledSite(siteCode)) throw new OpsError('站点无效或暂未启用');
  return siteCode;
}

export async function getSchedule(store: Database, siteCode = 'VN', now = new Date()): Promise<SelectionScheduleView> {
  scheduleSiteCode(siteCode);
  await ensureScheduleRow(store, siteCode);
  const [row] = await store.db.select().from(selectionSchedules)
    .where(eq(selectionSchedules.siteCode, siteCode)).limit(1);
  if (!row) throw new OpsError('未找到定时选品配置', 404);
  return toScheduleView(row, now);
}

export async function listSchedules(store: Database, now = new Date()): Promise<SelectionScheduleView[]> {
  const rows = await store.db.select().from(selectionSchedules).orderBy(selectionSchedules.id);
  return rows.map(row => toScheduleView(row, now));
}

const SCHEDULE_KEYS = ['enabled', 'cronExpr', 'maxProducts', 'dailyBudgetCny', 'triggerMode'] as const;

export async function saveSchedule(
  store: Database,
  input: Record<string, unknown>,
  updatedBy?: string | null,
  siteCode = 'VN',
): Promise<SelectionScheduleView> {
  for (const key of Object.keys(input)) {
    if (!(SCHEDULE_KEYS as readonly string[]).includes(key)) throw new OpsError('包含不支持的配置项');
  }
  const site = scheduleSiteCode(siteCode);
  return store.db.transaction(async tx => {
    await tx.insert(selectionSchedules).values({ siteCode: site }).onConflictDoNothing();
    const [row] = await tx.select().from(selectionSchedules).where(eq(selectionSchedules.siteCode, site)).for('update');
    if (!row) throw new OpsError('未找到定时选品配置', 404);
    const current = toScheduleView(row);
    const now = new Date();
    const patch = schedulePatch(input, current, now);
    const [updated] = await tx.update(selectionSchedules).set({
      ...patch, updatedBy: updatedBy ?? null, updatedAt: now,
    }).where(eq(selectionSchedules.siteCode, current.siteCode)).returning();
    if (!updated) throw new OpsError('未找到定时选品配置', 404);
    return toScheduleView(updated, now);
  });
}
export const upsertSchedule = saveSchedule;

function schedulePatch(input: Record<string, unknown>, current: SelectionScheduleView, now: Date) {
  let enabled = current.enabled;
  if (input.enabled !== undefined) {
    if (typeof input.enabled !== 'boolean') throw new OpsError('启用状态必须为布尔值');
    enabled = input.enabled;
  }
  let cronExpr = current.cronExpr;
  if (input.cronExpr !== undefined) cronExpr = validateCronExpression(input.cronExpr);
  let maxProducts = current.maxProducts;
  if (input.maxProducts !== undefined) {
    if (typeof input.maxProducts !== 'number' || !Number.isInteger(input.maxProducts)
      || input.maxProducts < 1 || input.maxProducts > 100) {
      throw new OpsError('每轮选品数量需为 1 到 100 的整数');
    }
    maxProducts = input.maxProducts;
  }
  let dailyBudgetCny = current.dailyBudgetCny;
  if (input.dailyBudgetCny !== undefined) {
    if (typeof input.dailyBudgetCny !== 'number' || !Number.isFinite(input.dailyBudgetCny)
      || input.dailyBudgetCny < 0.5 || input.dailyBudgetCny > 500) {
      throw new OpsError('每日预算需为 0.5 到 500 元之间的数字');
    }
    dailyBudgetCny = input.dailyBudgetCny;
  }
  let triggerMode = current.triggerMode;
  if (input.triggerMode !== undefined) {
    if (input.triggerMode !== 'auto' && input.triggerMode !== 'sandbox') {
      throw new OpsError('触发模式只能为自动或演示');
    }
    triggerMode = input.triggerMode;
  }
  const nextRunAt = enabled ? nextCronRun(cronExpr, now, current.timezone) : null;
  return { enabled, cronExpr, maxProducts, dailyBudgetCny: String(dailyBudgetCny), triggerMode, nextRunAt };
}

export async function recordScheduleRun(store: Database, runId: string, at = new Date(), siteCode = 'VN') {
  const current = await getSchedule(store, siteCode, at);
  let nextRunAt: Date | null = null;
  if (current.enabled) {
    try {
      nextRunAt = nextCronRun(current.cronExpr, at, current.timezone);
    } catch {
      nextRunAt = null;
    }
  }
  await store.db.update(selectionSchedules).set({
    lastRunAt: at, lastRunId: runId || null, nextRunAt,
  }).where(eq(selectionSchedules.siteCode, current.siteCode));
  return getSchedule(store, current.siteCode, at);
}

// Parse stored ZIP central directory entries so receipts keep a verifiable file manifest.
export function zipFileManifest(archive: Buffer): ZipManifestEntry[] {
  const invalid = () => { throw new OpsError('上架包格式无效或文件不完整，请重新导出'); };
  if (!Buffer.isBuffer(archive) || archive.length < 22) invalid();
  let eocd = archive.length - 22;
  const minOffset = Math.max(0, eocd - 65535);
  while (eocd >= minOffset && (archive.readUInt32LE(eocd) !== 0x06054b50
    || eocd + 22 + archive.readUInt16LE(eocd + 20) !== archive.length)) eocd--;
  if (eocd < minOffset || archive.readUInt32LE(eocd + 4) !== 0) invalid();
  const total = archive.readUInt16LE(eocd + 10);
  const directory = archive.readUInt32LE(eocd + 16);
  if (!total || archive.readUInt16LE(eocd + 8) !== total
    || directory + archive.readUInt32LE(eocd + 12) !== eocd) invalid();

  // Our ZIP32 writer stores contiguous files in directory order, without data descriptors.
  const files: { path: string; data: Buffer }[] = [];
  let offset = directory;
  let local = 0;
  for (let i = 0; i < total; i++) {
    if (offset + 46 > eocd || archive.readUInt32LE(offset) !== 0x02014b50) invalid();
    const nameLen = archive.readUInt16LE(offset + 28);
    const next = offset + 46 + nameLen + archive.readUInt16LE(offset + 30) + archive.readUInt16LE(offset + 32);
    const size = archive.readUInt32LE(offset + 24);
    const flags = archive.readUInt16LE(offset + 8);
    if (!nameLen || next > eocd || (flags & ~0x0800) !== 0 || archive.readUInt16LE(offset + 10) !== 0
      || archive.readUInt32LE(offset + 20) !== size || archive.readUInt16LE(offset + 34) !== 0
      || archive.readUInt32LE(offset + 42) !== local || local + 30 > directory
      || archive.readUInt32LE(local) !== 0x04034b50 || archive.readUInt16LE(local + 6) !== flags
      || archive.readUInt16LE(local + 8) !== 0 || archive.readUInt32LE(local + 18) !== size
      || archive.readUInt32LE(local + 22) !== size || archive.readUInt16LE(local + 26) !== nameLen) invalid();
    const name = archive.subarray(offset + 46, offset + 46 + nameLen);
    const start = local + 30 + nameLen + archive.readUInt16LE(local + 28);
    if (start + size > directory || !name.equals(archive.subarray(local + 30, local + 30 + nameLen))) invalid();
    const data = archive.subarray(start, start + size);
    const checksum = archive.readUInt32LE(offset + 16);
    if (archive.readUInt32LE(local + 14) !== checksum || crc32(data) !== checksum) invalid();
    files.push({ path: name.toString('utf8'), data });
    local = start + size;
    offset = next;
  }
  if (offset !== eocd || local !== directory) invalid();
  return files.map(({ path, data }) => ({
    path, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex'),
  }));
}

interface ExportReceiptRow {
  id: number;
  product_id: number;
  data_environment: string | null;
  product_title: string;
  product_title_zh: string | null;
  site_code: string | null;
  shop_account_id: number | string | null;
  shop_name: string | null;
  cover_url: string | null;
  source_image_proxy_url: string;
  evaluation_version: number | null;
  net_profit_cny: string | null;
  net_margin_rate: string | null;
  export_hash: string;
  file_manifest: unknown;
  zip_size_bytes: number;
  exported_by: string | null;
  exported_at: Date | string;
  listing_status: string;
  platform_listing_url: string | null;
  platform_item_id: string | null;
  receipt_note: string | null;
  fee_unverified: boolean | null;
  fee_tier: string | null;
  fee_warning: string | null;
  updated_by: string | null;
  updated_at: Date | string;
}

function localCover(url: string | null) {
  return url?.replace(/^https:\/\/sandbox\.invalid\/[a-z]{2}\/([1-7])\.webp$/, '/api/mock-assets/vn-$1.svg') ?? null;
}

function toExportReceiptView(row: ExportReceiptRow): ExportReceiptView {
  const manifest = Array.isArray(row.file_manifest) ? row.file_manifest as ZipManifestEntry[] : [];
  const feeUnverified = row.fee_unverified === true;
  return {
    id: Number(row.id),
    productId: Number(row.product_id),
    dataEnvironment: row.data_environment === 'sandbox' ? 'sandbox' : 'live',
    productTitle: row.product_title,
    productTitleZh: row.product_title_zh ?? null,
    siteCode: row.site_code ?? 'VN',
    shopAccountId: row.shop_account_id === null || row.shop_account_id === undefined ? null : Number(row.shop_account_id),
    shopName: row.shop_name ?? null,
    coverUrl: localCover(row.cover_url ?? null),
    sourceImageProxyUrl: row.source_image_proxy_url,
    evaluationVersion: row.evaluation_version === null || row.evaluation_version === undefined
      ? null : Number(row.evaluation_version),
    netProfitCny: row.net_profit_cny ?? null,
    netMarginRate: row.net_margin_rate ?? null,
    exportHash: row.export_hash,
    fileManifest: manifest,
    zipSizeBytes: Number(row.zip_size_bytes ?? 0),
    exportedBy: row.exported_by ?? null,
    exportedAt: iso(row.exported_at) ?? new Date(0).toISOString(),
    listingStatus: row.listing_status as ListingStatus,
    platformListingUrl: row.platform_listing_url ?? null,
    platformItemId: row.platform_item_id ?? null,
    receiptNote: row.receipt_note ?? null,
    feeUnverified,
    fee_unverified: feeUnverified,
    feeTier: row.fee_tier === 'mall' ? 'mall' : 'non_mall',
    feeWarning: feeUnverified ? row.fee_warning ?? '费率待核实' : null,
    feeWarnings: feeUnverified ? ['费率待核实'] : [],
    updatedBy: row.updated_by ?? null,
    updatedAt: iso(row.updated_at) ?? new Date(0).toISOString(),
  };
}

const RECEIPT_SELECT = `SELECT r.id, r.product_id, p.title AS product_title,
    COALESCE(
      (SELECT dr.data_environment FROM distribution_records dr WHERE dr.export_receipt_id = r.id ORDER BY dr.id DESC LIMIT 1),
      CASE WHEN p.metrics->>'triggerMode' = 'sandbox' THEN 'sandbox' ELSE 'live' END
    ) AS data_environment,
    p.metrics->>'titleZh' AS product_title_zh,
    COALESCE(r.site_code, p.source_site_code) AS site_code, r.shop_account_id, s.shop_name,
    p.cover_url,
    ('/api/products/' || p.id || '/source-image') AS source_image_proxy_url,
    r.evaluation_version, e.net_profit_cny::text AS net_profit_cny,
    e.net_margin_rate::text AS net_margin_rate,
    r.export_hash, r.file_manifest, r.zip_size_bytes,
    r.exported_by, r.exported_at, r.listing_status,
    r.platform_listing_url, r.platform_item_id, r.receipt_note,
    r.fee_unverified, r.fee_tier, r.fee_warning,
    r.updated_by, r.updated_at
  FROM export_receipts r
  JOIN products p ON p.id = r.product_id
  LEFT JOIN profit_evaluations e ON e.id = r.evaluation_id
  LEFT JOIN shop_accounts s ON s.id = r.shop_account_id`;

export async function getExportReceipt(store: Database, id: number) {
  if (!Number.isInteger(id) || id <= 0) return null;
  const { rows } = await store.pg.query<ExportReceiptRow>(RECEIPT_SELECT + ' WHERE r.id = $1', [id]);
  return rows[0] ? toExportReceiptView(rows[0]) : null;
}

export async function recordExportReceipt(store: Database, input: {
  productId: number;
  evaluationId?: number | null;
  evaluationVersion?: number | null;
  shopAccountId?: number | null;
  siteCode?: string;
  archive: Buffer;
  exportedBy?: string | null;
  feeUnverified?: boolean;
  feeTier?: string;
  feeWarning?: string | null;
}) {
  if (!Number.isInteger(input.productId) || input.productId <= 0) throw new OpsError('商品编号无效');
  const evaluationId = input.evaluationId === undefined || input.evaluationId === null
    ? null : input.evaluationId;
  if (evaluationId !== null && (!Number.isInteger(evaluationId) || evaluationId <= 0)) {
    throw new OpsError('评估编号无效');
  }
  const evaluationVersion = input.evaluationVersion === undefined || input.evaluationVersion === null
    ? null : input.evaluationVersion;
  if (evaluationVersion !== null && (!Number.isInteger(evaluationVersion) || evaluationVersion < 1)) {
    throw new OpsError('评估版本无效');
  }
  const archive = Buffer.isBuffer(input.archive) ? input.archive : Buffer.from(input.archive ?? '');
  const manifest = zipFileManifest(archive);
  const exportHash = createHash('sha256').update(archive).digest('hex');
  let shopAccountId: bigint | null = null;
  if (input.shopAccountId !== undefined && input.shopAccountId !== null) {
    if (!Number.isInteger(input.shopAccountId) || input.shopAccountId <= 0) throw new OpsError('店铺编号无效');
    shopAccountId = BigInt(input.shopAccountId);
  }
  const [inserted] = await store.db.transaction(async tx => {
    const [product] = await tx.select({ sourceSiteCode: products.sourceSiteCode }).from(products)
      .where(eq(products.id, BigInt(input.productId))).for('update');
    if (!product) throw new OpsError('未找到商品，请刷新后重试');
    const siteCode = input.siteCode === undefined ? product.sourceSiteCode : input.siteCode;
    if (!isEnabledSite(siteCode)) throw new OpsError('站点无效或暂未启用');
    if (product.sourceSiteCode !== siteCode) throw new OpsError('回执站点与商品所属站点不一致');
    if (shopAccountId !== null) {
      const [shop] = await tx.select({ siteCode: shopAccounts.siteCode, status: shopAccounts.status })
        .from(shopAccounts).where(eq(shopAccounts.id, shopAccountId)).for('share');
      if (!shop || shop.status !== 'active') throw new OpsError('所选店铺不存在或已停用');
      if (shop.siteCode !== siteCode) throw new OpsError('所选店铺与商品所属站点不一致');
    }
    return tx.insert(exportReceipts).values({
      productId: input.productId, evaluationId, evaluationVersion, shopAccountId, siteCode,
      exportHash, fileManifest: manifest, zipSizeBytes: archive.length, exportedBy: input.exportedBy ?? null,
      feeUnverified: input.feeUnverified === true,
      feeTier: input.feeTier === 'mall' ? 'mall' : 'non_mall',
      feeWarning: input.feeUnverified === true ? input.feeWarning ?? '费率待核实' : null,
    }).returning({ id: exportReceipts.id });
  });
  if (!inserted) throw new OpsError('保存导出回执失败', 500);
  return (await getExportReceipt(store, Number(inserted.id)))!;
}

export async function listExportReceipts(store: Database, filters: {
  status?: string; productId?: number; siteCode?: string; shopAccountId?: number;
} = {}) {
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (filters.status !== undefined && filters.status !== '') {
    if (!LISTING_STATUSES.includes(filters.status as ListingStatus)) {
      throw new OpsError('回执状态筛选无效');
    }
    params.push(filters.status);
    conditions.push('r.listing_status = $' + params.length);
  }
  if (filters.productId !== undefined) {
    if (!Number.isInteger(filters.productId) || filters.productId <= 0) {
      throw new OpsError('商品编号无效');
    }
    params.push(filters.productId);
    conditions.push('r.product_id = $' + params.length);
  }
  if (filters.siteCode !== undefined && filters.siteCode !== '') {
    let site: string;
    try { site = getSiteConfig(filters.siteCode).code; } catch { throw new OpsError('站点筛选无效'); }
    params.push(site);
    conditions.push('COALESCE(r.site_code, p.source_site_code) = $' + params.length);
  }
  if (filters.shopAccountId !== undefined) {
    if (!Number.isInteger(filters.shopAccountId) || filters.shopAccountId <= 0) throw new OpsError('店铺编号无效');
    params.push(filters.shopAccountId);
    conditions.push('r.shop_account_id = $' + params.length);
  }
  const where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : '';
  const { rows } = await store.pg.query<ExportReceiptRow>(
    RECEIPT_SELECT + where + ' ORDER BY r.exported_at DESC, r.id DESC',
    params,
  );
  const items = rows.map(toExportReceiptView);
  return { items, total: items.length };
}

const RECEIPT_KEYS = ['listingStatus', 'platformListingUrl', 'platformItemId', 'receiptNote'] as const;

function validHttpsUrl(value: string) {
  if (value.length > 500) throw new OpsError('平台商品链接不能超过 500 个字符');
  if (/[\s\u0000-\u001f]/.test(value)) throw new OpsError('平台商品链接格式无效');
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new OpsError('平台商品链接仅支持有效的 https:// 链接');
  }
  if (parsed.protocol !== 'https:' || !/^https:\/\//i.test(value)) {
    throw new OpsError('平台商品链接仅支持有效的 https:// 链接');
  }
  return value;
}

export async function updateExportReceipt(
  store: Database,
  id: number,
  patch: Record<string, unknown>,
  updatedBy?: string | null,
) {
  if (!Number.isInteger(id) || id <= 0) throw new OpsError('未找到导出回执', 404);
  for (const key of Object.keys(patch)) {
    if (!(RECEIPT_KEYS as readonly string[]).includes(key)) throw new OpsError('包含不支持的更新项');
  }
  const existing = await getExportReceipt(store, id);
  if (!existing) throw new OpsError('未找到导出回执', 404);

  let listingStatus: ListingStatus | undefined;
  if (patch.listingStatus !== undefined) {
    if (typeof patch.listingStatus !== 'string'
      || !LISTING_STATUSES.includes(patch.listingStatus as ListingStatus)) {
      throw new OpsError('回执状态只能为待上架、已上架、上架失败或已放弃');
    }
    listingStatus = patch.listingStatus as ListingStatus;
  }
  let platformListingUrl: string | null | undefined;
  if (patch.platformListingUrl !== undefined) {
    if (patch.platformListingUrl === null || patch.platformListingUrl === '') {
      platformListingUrl = null;
    } else if (typeof patch.platformListingUrl !== 'string') {
      throw new OpsError('平台商品链接仅支持有效的 https:// 链接');
    } else {
      platformListingUrl = validHttpsUrl(patch.platformListingUrl.trim());
    }
  }
  let platformItemId: string | null | undefined;
  if (patch.platformItemId !== undefined) {
    if (patch.platformItemId === null || patch.platformItemId === '') {
      platformItemId = null;
    } else if (typeof patch.platformItemId !== 'string') {
      throw new OpsError('平台商品编号格式无效');
    } else {
      const trimmed = patch.platformItemId.trim();
      if (!trimmed) platformItemId = null;
      else {
        if (trimmed.length > 128) throw new OpsError('平台商品编号不能超过 128 个字符');
        if (/[\u0000-\u001f]/.test(trimmed)) throw new OpsError('平台商品编号格式无效');
        platformItemId = trimmed;
      }
    }
  }
  let receiptNote: string | null | undefined;
  if (patch.receiptNote !== undefined) {
    if (patch.receiptNote === null || patch.receiptNote === '') {
      receiptNote = null;
    } else if (typeof patch.receiptNote !== 'string') {
      throw new OpsError('回执备注格式无效');
    } else {
      const trimmed = patch.receiptNote.trim();
      if (trimmed.length > 300) throw new OpsError('回执备注不能超过 300 个字符');
      if (trimmed.includes('\u0000')) throw new OpsError('回执备注格式无效');
      receiptNote = trimmed || null;
    }
  }

  const sets: string[] = [];
  const params: unknown[] = [];
  const push = (column: string, value: unknown) => {
    params.push(value);
    sets.push(column + ' = $' + params.length);
  };
  if (listingStatus !== undefined) push('listing_status', listingStatus);
  if (platformListingUrl !== undefined) push('platform_listing_url', platformListingUrl);
  if (platformItemId !== undefined) push('platform_item_id', platformItemId);
  if (receiptNote !== undefined) push('receipt_note', receiptNote);
  push('updated_by', updatedBy ?? null);
  sets.push('updated_at = now()');
  params.push(id);
  await store.pg.query('UPDATE export_receipts SET ' + sets.join(', ') + ' WHERE id = $' + params.length, params);
  return (await getExportReceipt(store, id))!;
}
