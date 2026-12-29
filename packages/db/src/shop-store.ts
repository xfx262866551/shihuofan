import { randomBytes } from 'node:crypto';
import { and, asc, eq, sql } from 'drizzle-orm';
import { getSiteConfig, SEA_SITES } from '@selection/core';
import type { Database } from './runtime.js';
import { shopAccounts } from './schema.js';

export class ShopError extends Error {
  constructor(message: string, readonly status = 400, readonly code = 'invalid_shop') {
    super(message);
    this.name = 'ShopError';
  }
}

export interface ShopView {
  id: number;
  siteCode: string;
  platform: string;
  shopRef: string;
  shopName: string | null;
  listingTier: 'non_mall' | 'mall';
  currency: string;
  status: 'pending' | 'active' | 'paused' | 'revoked';
  notes: string;
  hasCredentials: boolean;
  tokenExpiresAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface ShopDistribution {
  shopAccountId: number;
  shopName: string;
  listingTier: 'non_mall' | 'mall';
  siteCode: string;
  platform: string;
  status: string;
  exportedAt: string | null;
  listedAt: string | null;
  remoteItemId: string | null;
  listingUrl: string | null;
  inFlight?: boolean;
  jobStatus?: string | null;
  publishJobId?: number | null;
  jobAdapter?: string | null;
  jobCreatedAt?: string | null;
  distributionId?: number | null;
  distributionStatus?: string | null;
}

export interface CrossShopConflict {
  shopAccountId: number;
  shopName: string;
  status: 'exported' | 'listed';
}

export interface ListShopsOptions {
  siteCode?: string;
  includeInactive?: boolean;
}

export interface CreateShopInput {
  siteCode?: unknown;
  shopName?: unknown;
  listingTier?: unknown;
  shopRef?: unknown;
  platform?: unknown;
  notes?: unknown;
}

export interface UpdateShopInput {
  shopName?: unknown;
  listingTier?: unknown;
  status?: unknown;
  notes?: unknown;
}

type ShopRow = typeof shopAccounts.$inferSelect;
type Transaction = Parameters<Parameters<Database['db']['transaction']>[0]>[0];

export class CrossShopError extends ShopError {
  constructor(readonly conflicts: CrossShopConflict[]) {
    super('该商品已在同站其他店铺导出或上架，请确认已更换主图和标题以防重复铺货', 409, 'same_site_shop_conflict');
  }
}

function iso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function hasStoredCredentials(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.length > 0;
  const sized = value as { length?: unknown };
  if (typeof sized.length === 'number') return sized.length > 0;
  return true;
}

// Strictly sanitized projection: credentials_enc never leaves the database layer.
function shopView(row: ShopRow): ShopView {
  return {
    id: Number(row.id),
    siteCode: row.siteCode,
    platform: row.platform,
    shopRef: row.shopRef,
    shopName: row.shopName ?? null,
    listingTier: row.listingTier === 'mall' ? 'mall' : 'non_mall',
    currency: row.currency,
    status: row.status,
    notes: row.notes ?? '',
    hasCredentials: hasStoredCredentials(row.credentialsEnc),
    tokenExpiresAt: iso(row.tokenExpiresAt),
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

function normalizeShopId(value: number | bigint | string | null | undefined): bigint | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return value > 0n ? value : null;
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? BigInt(value) : null;
  }
  const text = String(value).trim();
  return /^\d{1,18}$/.test(text) && BigInt(text) > 0n ? BigInt(text) : null;
}

function shopText(value: unknown, name: string, max: number, required = false): string {
  if (value === undefined || value === null) {
    if (required) throw new ShopError('请填写' + name);
    return '';
  }
  if (typeof value !== 'string') throw new ShopError(name + '格式无效');
  const trimmed = value.trim();
  if (required && !trimmed) throw new ShopError('请填写' + name);
  if (trimmed.length > max) throw new ShopError(name + '不能超过 ' + max + ' 个字');
  if (trimmed.includes('\0')) throw new ShopError(name + '格式无效');
  return trimmed;
}

function enabledSiteConfig(raw: unknown) {
  const code = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  if (!code) throw new ShopError('请选择站点');
  if (!Object.hasOwn(SEA_SITES, code)) throw new ShopError('站点无效：' + code);
  const site = SEA_SITES[code as keyof typeof SEA_SITES];
  if (!site.enabled) throw new ShopError('站点暂未启用：' + site.name);
  return site;
}

function listingTierOf(raw: unknown): 'non_mall' | 'mall' {
  if (raw === undefined || raw === null || raw === '') return 'non_mall';
  if (raw !== 'non_mall' && raw !== 'mall') {
    throw new ShopError('店铺类型仅支持 non_mall（普通店）或 mall（商城店）');
  }
  return raw;
}

function platformOf(raw: unknown): 'tiktok_shop' | 'manual_export' {
  if (raw === undefined || raw === null || raw === '') return 'tiktok_shop';
  if (raw !== 'tiktok_shop' && raw !== 'manual_export') {
    throw new ShopError('店铺平台仅支持 tiktok_shop 或 manual_export');
  }
  return raw;
}

function autoShopRef(siteCode: string, platform: 'tiktok_shop' | 'manual_export', shopName: string) {
  const slug = shopName.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '').slice(0, 24) || 'shop';
  const prefix = platform === 'manual_export' ? 'manual' : 'tiktok';
  return prefix + '-' + siteCode.toLowerCase() + '-' + slug + '-' + randomBytes(3).toString('hex');
}

function uniqueViolation(error: unknown) {
  const cause = (error instanceof Error ? error.cause ?? error : error) as { code?: string };
  return cause?.code === '23505';
}

export async function listShops(store: Database, options: ListShopsOptions = {}): Promise<ShopView[]> {
  const filters = [];
  const rawSite = options.siteCode?.trim();
  if (rawSite) {
    let siteCode: string;
    try { siteCode = getSiteConfig(rawSite).code; } catch { throw new ShopError('站点无效：' + rawSite); }
    filters.push(eq(shopAccounts.siteCode, siteCode));
  }
  if (!options.includeInactive) filters.push(eq(shopAccounts.status, 'active'));
  const rows = await store.db.select().from(shopAccounts)
    .where(filters.length ? and(...filters) : undefined)
    .orderBy(asc(shopAccounts.siteCode), asc(shopAccounts.id));
  return rows.map(shopView);
}

export async function getShopById(store: Database, id: number | bigint | string): Promise<ShopView | null> {
  const shopId = normalizeShopId(id);
  if (shopId === null) return null;
  const [row] = await store.db.select().from(shopAccounts)
    .where(eq(shopAccounts.id, shopId)).limit(1);
  return row ? shopView(row) : null;
}

export async function resolveDefaultShop(store: Database | Transaction, siteCode: string,
  platform: 'manual_export' | 'tiktok_shop' | string = 'manual_export'): Promise<ShopView | null> {
  let code: string;
  try { code = getSiteConfig(siteCode).code; } catch { throw new ShopError('站点无效：' + siteCode); }
  const db = 'db' in store ? store.db : store;
  const rows = await db.select().from(shopAccounts).where(and(
    eq(shopAccounts.siteCode, code),
    eq(shopAccounts.platform, platform as ShopRow['platform']),
    eq(shopAccounts.status, 'active'),
  )).orderBy(asc(shopAccounts.id));
  if (!rows.length) return null;
  const preferred = platform === 'manual_export' ? 'manual-' + code.toLowerCase() + '-company'
    : platform === 'tiktok_shop' ? 'tiktok-' + code.toLowerCase() + '-sandbox' : '';
  const row = rows.find(candidate => candidate.shopRef === preferred) ?? rows[0]!;
  return shopView(row);
}

export async function createShop(store: Database, input: CreateShopInput): Promise<ShopView> {
  const site = enabledSiteConfig(input.siteCode);
  const shopName = shopText(input.shopName, '店铺名称', 60, true);
  const listingTier = listingTierOf(input.listingTier);
  const platform = platformOf(input.platform);
  const notes = shopText(input.notes, '店铺备注', 1000);
  let providedRef = '';
  if (input.shopRef !== undefined && input.shopRef !== null && String(input.shopRef).trim() !== '') {
    if (typeof input.shopRef !== 'string') throw new ShopError('店铺标识格式无效');
    providedRef = input.shopRef.trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(providedRef)) {
      throw new ShopError('店铺标识仅支持字母、数字、短横线、下划线和点，最长 64 位');
    }
  }
  for (let attempt = 0; attempt < 4; attempt++) {
    const shopRef = providedRef || autoShopRef(site.code, platform, shopName);
    try {
      const [row] = await store.db.insert(shopAccounts).values({
        platform,
        siteCode: site.code,
        shopRef,
        shopName,
        listingTier,
        notes,
        currency: site.currency,
        status: 'active',
      }).returning();
      return shopView(row!);
    } catch (error) {
      if (!uniqueViolation(error)) throw error;
      if (providedRef) throw new ShopError('该站点下已存在相同的店铺标识，请更换后重试', 409, 'shop_conflict');
    }
  }
  throw new ShopError('自动生成店铺标识失败，请手动填写店铺标识', 409, 'shop_conflict');
}

export async function updateShop(store: Database, id: number | bigint | string,
  patch: UpdateShopInput): Promise<ShopView> {
  const shopId = normalizeShopId(id);
  if (shopId === null) throw new ShopError('店铺编号无效');
  for (const key of Object.keys(patch)) {
    if (!['shopName', 'listingTier', 'status', 'notes'].includes(key)) {
      throw new ShopError('包含不支持的更新项');
    }
  }
  return store.db.transaction(async tx => {
    // Read only immutable routing fields. Locking the target first could deadlock two pauses.
    const [existing] = await tx.select({ siteCode: shopAccounts.siteCode, platform: shopAccounts.platform })
      .from(shopAccounts).where(eq(shopAccounts.id, shopId));
    if (!existing) throw new ShopError('未找到店铺', 404, 'shop_not_found');
    const fields: Partial<Pick<ShopRow, 'shopName' | 'listingTier' | 'status' | 'notes'>> = {};
    if (patch.shopName !== undefined) fields.shopName = shopText(patch.shopName, '店铺名称', 60, true);
    if (patch.listingTier !== undefined) {
      if (patch.listingTier !== 'non_mall' && patch.listingTier !== 'mall') {
        throw new ShopError('店铺类型仅支持 non_mall（普通店）或 mall（商城店）');
      }
      fields.listingTier = patch.listingTier;
    }
    if (patch.notes !== undefined) fields.notes = shopText(patch.notes, '店铺备注', 1000);
    if (patch.status !== undefined) {
      if (patch.status !== 'active' && patch.status !== 'paused' && patch.status !== 'revoked') {
        throw new ShopError('店铺状态仅支持 active、paused 或 revoked');
      }
      if (existing.platform === 'manual_export' && patch.status !== 'active') {
        const shops = await tx.select({ id: shopAccounts.id, status: shopAccounts.status }).from(shopAccounts).where(and(
          eq(shopAccounts.siteCode, existing.siteCode),
          eq(shopAccounts.platform, 'manual_export'),
        )).orderBy(asc(shopAccounts.id)).for('update');
        const active = shops.filter(shop => shop.status === 'active');
        if (active.length === 1 && active[0]!.id === shopId) {
          throw new ShopError('不能停用或吊销本站最后一个启用中的默认手工店铺，否则将无法兜底导出', 409, 'last_manual_shop');
        }
      }
      fields.status = patch.status;
    }
    const [updated] = await tx.update(shopAccounts).set({ ...fields, updatedAt: new Date() })
      .where(eq(shopAccounts.id, shopId)).returning();
    return shopView(updated!);
  });
}

export async function getProductShopDistributions(store: Database,
  productId: number | bigint | string): Promise<ShopDistribution[]> {
  const pid = normalizeShopId(productId);
  if (pid === null) return [];
  const productRows = (await store.pg.query<{ source_site_code: string }>(
    'SELECT source_site_code FROM products WHERE id = $1', [Number(pid)])).rows;
  const siteCode = productRows[0]?.source_site_code;
  if (!siteCode) return [];
  const { rows } = await store.pg.query<{
    shop_account_id: string;
    shop_name: string | null;
    shop_ref: string;
    listing_tier: string;
    site_code: string;
    shop_platform: string;
    receipt_id: string | null;
    listing_status: string | null;
    exported_at: Date | string | null;
    platform_item_id: string | null;
    platform_listing_url: string | null;
    listing_id: string | null;
    listing_platform: string | null;
    platform_status: string | null;
    listed_at: Date | string | null;
    remote_site_item_id: string | null;
    job_id: string | null;
    job_status: string | null;
    job_adapter: string | null;
    job_created_at: Date | string | null;
    distribution_id: string | null;
    distribution_status: string | null;
  }>(`
    SELECT s.id::text AS shop_account_id, s.shop_name, s.shop_ref, s.listing_tier, s.site_code,
      s.platform AS shop_platform,
      r.id::text AS receipt_id, r.listing_status, r.exported_at, r.platform_item_id, r.platform_listing_url,
      l.id::text AS listing_id, l.platform AS listing_platform, l.platform_status, l.listed_at,
      l.remote_site_item_id,
      j.id::text AS job_id, j.status AS job_status, j.adapter AS job_adapter, j.created_at AS job_created_at,
      d.id::text AS distribution_id, d.status AS distribution_status
    FROM shop_accounts s
    LEFT JOIN LATERAL (
      SELECT * FROM export_receipts er
      WHERE er.product_id = $1 AND er.shop_account_id = s.id
      ORDER BY er.exported_at DESC, er.id DESC LIMIT 1
    ) r ON true
    LEFT JOIN LATERAL (
      SELECT * FROM platform_listings pl
      WHERE pl.product_id = $1 AND pl.shop_account_id = s.id
      ORDER BY pl.listed_at DESC NULLS LAST, pl.id DESC LIMIT 1
    ) l ON true
    LEFT JOIN LATERAL (
      SELECT pj.id, pj.status, pj.adapter, pj.created_at
      FROM publish_jobs pj
      LEFT JOIN platform_listings pl ON pl.id = pj.listing_id
      WHERE pj.shop_account_id = s.id AND pj.job_type = 'publish'
        AND pj.status IN ('queued','leased','running','uncertain')
        AND COALESCE(pj.request_payload->>'productId', pl.product_id::text) = $1::text
        AND COALESCE(pj.request_payload->>'siteCode', pl.site_code, 'VN') = $2
      ORDER BY pj.id DESC LIMIT 1
    ) j ON true
    LEFT JOIN LATERAL (
      SELECT dr.id, dr.status FROM distribution_records dr
      WHERE dr.product_id = $1 AND dr.shop_account_id = s.id AND dr.site_code = $2
      ORDER BY (dr.status IN ('reserved','exported','published','uncertain_pending')) DESC, dr.id DESC LIMIT 1
    ) d ON true
    WHERE s.site_code = $2 AND (r.id IS NOT NULL OR l.id IS NOT NULL OR j.id IS NOT NULL OR d.id IS NOT NULL)
    ORDER BY s.id
  `, [Number(pid), siteCode]);
  return rows.map(row => {
    let status = 'exported';
    if (row.listing_status === 'listed' || row.platform_status === 'listed') status = 'listed';
    else if (row.listing_status) status = row.listing_status;
    else if (row.platform_status) status = row.platform_status;
    else if (row.job_status) status = row.job_status;
    else if (row.distribution_status) status = row.distribution_status;
    return {
      shopAccountId: Number(row.shop_account_id),
      shopName: row.shop_name ?? row.shop_ref,
      listingTier: row.listing_tier === 'mall' ? 'mall' as const : 'non_mall' as const,
      siteCode: row.site_code,
      platform: row.listing_platform ?? row.shop_platform,
      status,
      exportedAt: iso(row.exported_at),
      listedAt: iso(row.listed_at),
      remoteItemId: row.remote_site_item_id ?? row.platform_item_id ?? null,
      listingUrl: row.platform_listing_url ?? null,
      inFlight: row.job_id !== null && row.job_id !== undefined,
      jobStatus: row.job_status ?? null,
      publishJobId: row.job_id ? Number(row.job_id) : null,
      jobAdapter: row.job_adapter ?? null,
      jobCreatedAt: iso(row.job_created_at),
      distributionId: row.distribution_id ? Number(row.distribution_id) : null,
      distributionStatus: row.distribution_status ?? null,
    };
  });
}

export async function findCrossShopConflicts(store: Database | Transaction, productId: number | bigint | string,
  siteCode: string, targetShopAccountId: number | bigint | string | null | undefined): Promise<CrossShopConflict[]> {
  const pid = normalizeShopId(productId);
  if (pid === null) return [];
  let code: string;
  try { code = getSiteConfig(siteCode).code; } catch { throw new ShopError('站点无效：' + siteCode); }
  let target: bigint | null = null;
  if (targetShopAccountId !== null && targetShopAccountId !== undefined && targetShopAccountId !== '') {
    target = normalizeShopId(targetShopAccountId);
    if (target === null) throw new ShopError('店铺编号无效');
  }
  const db = 'db' in store ? store.db : store;
  const { rows } = await db.execute<{
    shop_account_id: string;
    shop_name: string | null;
    shop_ref: string;
    listed: number;
  }>(sql`
    SELECT s.id::text AS shop_account_id, s.shop_name, s.shop_ref,
      bool_or(activity.listed)::int AS listed
    FROM shop_accounts s JOIN (
      SELECT shop_account_id, listing_status = 'listed' AS listed FROM export_receipts
        WHERE product_id = ${String(pid)} AND site_code = ${code} AND listing_status IN ('exported','listed')
      UNION ALL
      SELECT shop_account_id, platform_status = 'listed' FROM platform_listings
        WHERE product_id = ${String(pid)} AND site_code = ${code} AND platform_status IN ('exported','listed')
      UNION ALL
      SELECT j.shop_account_id, j.adapter <> 'manual_export' AND j.status = 'succeeded'
        FROM publish_jobs j LEFT JOIN platform_listings l ON l.id = j.listing_id
        WHERE j.job_type = 'publish' AND j.status IN ('queued','leased','running','uncertain','succeeded')
          AND COALESCE(j.request_payload->>'productId', l.product_id::text) = ${String(pid)}
          AND COALESCE(j.request_payload->>'siteCode', l.site_code, 'VN') = ${code}
      UNION ALL
      SELECT shop_account_id, status = 'published' AS listed FROM distribution_records
        WHERE product_id = ${String(pid)} AND site_code = ${code}
          AND status IN ('reserved','exported','published','uncertain_pending')
    ) activity ON activity.shop_account_id = s.id
    WHERE s.site_code = ${code} AND s.id IS DISTINCT FROM ${target?.toString() ?? null}::bigint
    GROUP BY s.id
    ORDER BY s.id
  `);
  return rows.map(row => ({
    shopAccountId: Number(row.shop_account_id),
    shopName: row.shop_name ?? row.shop_ref,
    status: Number(row.listed) === 1 ? 'listed' as const : 'exported' as const,
  }));
}

export async function checkCrossShop(store: Database | Transaction, productId: number | bigint,
  siteCode: string, shopId: number | bigint, confirmed?: boolean, actorRole?: string) {
  if (confirmed === true) {
    if (actorRole !== undefined && actorRole !== 'admin') {
      throw new ShopError('跨店铺防撞确认仅限管理员操作', 403, 'forbidden');
    }
    return;
  }
  const conflicts = await findCrossShopConflicts(store, productId, siteCode, shopId);
  if (conflicts.length) throw new CrossShopError(conflicts);
}
