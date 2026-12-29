import { createHash } from 'node:crypto';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { getSiteConfig, isEnabledSite } from '@selection/core';
import { checkCrossShop, resolveDefaultShop, ShopError } from './shop-store.js';
import { zipFileManifest } from './ops-store.js';
import { markDistributionExported, reserveDistribution } from './distribution-store.js';
import type { Database } from './runtime.js';
import { products, productSkus, shopAccounts, platformListings, listingSkus, publishJobs, outboxEvents, exportReceipts, supplierQuotes } from './schema.js';
import { demoProduct, productEnvironmentFromRow, type productDetail } from './pipeline-store.js';

export interface ExportArchiveMeta {
  exportHash: string;
  fileManifest: { path: string; bytes: number; sha256: string | null }[];
  zipSizeBytes: number;
}

function canonicalFeeUnverified(item: NonNullable<Awaited<ReturnType<typeof productDetail>>>,
  explicit: boolean | undefined) {
  if (typeof explicit === 'boolean') return explicit;
  const evaluation = item.evaluation;
  return evaluation?.feeUnverified === true || evaluation?.fee_unverified === true
    || evaluation?.hasUnverifiedRules === true || (evaluation?.unverifiedReasons?.length ?? 0) > 0;
}

export async function recordExport(store: Database, item: NonNullable<Awaited<ReturnType<typeof productDetail>>>,
  archive: Buffer | ExportArchiveMeta,
  options: {
    siteCode?: string; shopAccountId?: number; explicitShop?: boolean; confirmCrossShop?: boolean;
    receipt?: { exportedBy: string | null }; actorRole?: string;
    feeUnverified?: boolean; feeTier?: string; feeWarning?: string | null;
    dataEnvironment?: string; profitOnly?: boolean;
    overrideByUserId?: number | null; overrideReason?: string | null;
  } = {}) {
  const siteCode = options.siteCode ?? item.siteCode ?? 'VN';
  if (!isEnabledSite(siteCode)) throw new ShopError('站点无效或暂未启用');
  const site = getSiteConfig(siteCode);
  const productId = BigInt(item.id);
  const evaluationId = BigInt(item.evaluation!.id);
  const skuCode = site.code + '-' + productId;
  const price = String(item.price);
  const currency = site.currency;
  const archiveMeta: ExportArchiveMeta = Buffer.isBuffer(archive)
    ? {
      exportHash: createHash('sha256').update(archive).digest('hex'),
      fileManifest: zipFileManifest(archive),
      zipSizeBytes: archive.length,
    }
    : archive;
  const digest = archiveMeta.exportHash;
  const feeUnverified = canonicalFeeUnverified(item, options.feeUnverified);
  const feeWarning = feeUnverified ? '费率待核实' : null;
  if (options.feeTier !== undefined && options.feeTier !== 'mall' && options.feeTier !== 'non_mall') {
    throw new ShopError('费率档位无效', 400, 'fee_tier_invalid');
  }
  const requestedFeeTier: 'non_mall' | 'mall' | undefined = options.feeTier;
  return store.db.transaction(async tx => {
    const [product] = await tx.select({
      status: products.status, updated: products.updatedAt, sourceSiteCode: products.sourceSiteCode,
      sourceProductId: products.sourceProductId, coverUrl: products.coverUrl, metrics: products.metrics,
    }).from(products)
      .where(eq(products.id,productId)).for('update');
    if (!product) return false;
    if (product.sourceSiteCode !== siteCode) throw new ShopError('所选站点与商品所属站点不一致', 400, 'site_mismatch');
    if (product.status !== 'approved' || product.updated.getTime() !== item.updatedAt.getTime()) return false;
    const [syntheticQuote] = await tx.select({ id: supplierQuotes.id }).from(supplierQuotes).where(and(
      eq(supplierQuotes.productId, productId),
      isNull(supplierQuotes.archivedAt),
      sql`${supplierQuotes.rawPayload}->>'sandbox' = 'true'`,
    )).limit(1);
    const authority = productEnvironmentFromRow({
      sourceProductId: product.sourceProductId,
      coverUrl: product.coverUrl,
      metrics: product.metrics,
      syntheticQuote: !!syntheticQuote,
    });
    const isDemo = demoProduct(item) || authority.demo;
    const tracksDistribution = options.profitOnly !== true;
    if (tracksDistribution && !isDemo) {
      if (authority.environment !== 'live') {
        throw new ShopError(authority.environment === 'sandbox'
          ? '演示或沙箱数据不能导出正式内容' : '商品数据环境未知，禁止正式导出', 409, 'sandbox_environment');
      }
      const blockers = Array.isArray(item.exportBlockers) ? item.exportBlockers : [];
      if (blockers.length) {
        throw new ShopError(blockers[0]!.message || '商品存在导出阻断项', 409, blockers[0]!.code || 'export_blocked');
      }
    }
    const shopId = options.shopAccountId ?? (await resolveDefaultShop(tx, siteCode, 'manual_export'))?.id;
    if (shopId === undefined) throw new ShopError('未找到可用的默认手工店铺，请先在店铺管理中启用店铺', 409);
    if (!Number.isSafeInteger(shopId) || shopId <= 0) throw new ShopError('店铺编号无效');
    const [shop] = await tx.select({ id: shopAccounts.id, siteCode: shopAccounts.siteCode,
      status: shopAccounts.status, listingTier: shopAccounts.listingTier })
      .from(shopAccounts).where(eq(shopAccounts.id, BigInt(shopId))).for('share');
    if (!shop || shop.status !== 'active') throw new ShopError('所选店铺不存在或已停用');
    if (shop.siteCode !== siteCode) throw new ShopError('所选店铺与商品所属站点不一致', 400, 'site_mismatch');
    const shopFeeTier: 'non_mall' | 'mall' = shop.listingTier === 'mall' ? 'mall' : 'non_mall';
    if (requestedFeeTier !== undefined && requestedFeeTier !== shopFeeTier) {
      const demoFallback = /^[A-Z]{2}-DEMO-/.test(item.sourceProductId)
        && !!item.coverUrl?.startsWith('/api/mock-assets/')
        && requestedFeeTier === 'non_mall' && shopFeeTier === 'mall';
      if (!demoFallback) throw new ShopError('店铺费率档位已变化，请刷新后重试', 409, 'fee_tier_mismatch');
    }
    // Recalculated/requested or locked-shop tier always wins over the stored evaluation snapshot.
    const feeTier: 'non_mall' | 'mall' = requestedFeeTier ?? shopFeeTier;
    const channelMode = 'manual_export';
    // Authoritative environment read from the locked product row; caller overrides are never trusted.
    const dataEnvironment: 'live' | 'sandbox' = authority.environment === 'sandbox' ? 'sandbox' : 'live';
    const overrideReason = typeof options.overrideReason === 'string' && options.overrideReason.trim()
      ? options.overrideReason.trim().slice(0, 500)
      : options.confirmCrossShop === true ? 'cross_shop_confirmed' : null;
    const overrideByUserId = options.overrideByUserId !== undefined && options.overrideByUserId !== null
      ? options.overrideByUserId : null;
    if (tracksDistribution) {
      // Reserve under the shared cross-shop advisory lock before the conflict scan.
      await reserveDistribution(tx, {
        productId, siteCode, shopAccountId: shop.id, channelMode, dataEnvironment,
        overrideByUserId, overrideReason,
      });
      await checkCrossShop(tx, productId, siteCode, shop.id, options.confirmCrossShop, options.actorRole);
    }
    // Each download gets a receipt, including repeat downloads of the same job.
    let receiptId: number | null = null;
    if (options.receipt || tracksDistribution) {
      const [receipt] = await tx.insert(exportReceipts).values({
        productId: item.id, evaluationId: item.evaluation!.id, evaluationVersion: item.evaluation!.version,
        siteCode, exportHash: digest, fileManifest: archiveMeta.fileManifest, zipSizeBytes: archiveMeta.zipSizeBytes,
        exportedBy: options.receipt?.exportedBy ?? null, feeUnverified, feeTier, feeWarning, shopAccountId: shop.id,
      }).returning({ id: exportReceipts.id });
      receiptId = receipt?.id ?? null;
      if (receiptId === null) throw new ShopError('写入导出回执失败', 500, 'export_receipt_failed');
    }
    const legacyKey = 'EXP-' + siteCode + '-' + productId + '-' + evaluationId;
    const key = legacyKey + '-shop-' + shop.id;
    // A legacy unscoped job belongs only to its recorded shop, even after a default change.
    const [previous] = await tx.select({ id: publishJobs.id }).from(publishJobs).where(and(
      eq(publishJobs.shopAccountId, shop.id), inArray(publishJobs.idempotencyKey, [key, legacyKey]),
    ));
    if (previous) {
      if (tracksDistribution) {
        await markDistributionExported(tx, {
          productId, siteCode, shopAccountId: shop.id, channelMode, dataEnvironment,
          exportReceiptId: receiptId, publishJobId: previous.id,
        });
      }
      return true;
    }
    const listing = {evaluationId,price,currency,title:item.titleVi,description:item.descriptionVi,
      platformStatus:'exported' as const,updatedAt:new Date()};
    const [row] = await tx.insert(platformListings).values({...listing,shopAccountId:shop.id,productId,
      platform:'manual_export',siteCode:site.code,locale:site.locale}).onConflictDoUpdate({
        target:[platformListings.shopAccountId,platformListings.platform,platformListings.siteCode,platformListings.productId],
        set:listing }).returning({id:platformListings.id});
    const listingId = row!.id;
    const [sku] = await tx.insert(productSkus).values({productId,skuCode,specSignature:'default'})
      .onConflictDoUpdate({target:[productSkus.productId,productSkus.skuCode],set:{updatedAt:new Date()}})
      .returning({id:productSkus.id});
    await tx.insert(listingSkus).values({listingId,productSkuId:sku!.id,sellerSku:skuCode,price,currency})
      .onConflictDoUpdate({target:[listingSkus.listingId,listingSkus.sellerSku],set:{price,currency,updatedAt:new Date()}});
    const payload = {productId:item.id,evaluationId:item.evaluation!.id,sha256:digest,bytes:archiveMeta.zipSizeBytes};
    const [job] = await tx.insert(publishJobs).values({shopAccountId:shop.id,listingId,adapter:'manual_export',jobType:'publish',
      requestPayload: { siteCode, productId: item.id, shopAccountId: shopId, evaluationId: item.evaluation!.id, dataEnvironment },
      idempotencyKey:key,status:'succeeded',attempt:1,responsePayload:payload,finishedAt:new Date()}).returning({ id: publishJobs.id });
    await tx.insert(outboxEvents).values({aggregateType:'listing',aggregateId:listingId,eventType:'listing.exported',
      dedupeKey:key,payload,publishedAt:new Date()});
    if (tracksDistribution) {
      await markDistributionExported(tx, {
        productId, siteCode, shopAccountId: shop.id, channelMode, dataEnvironment,
        exportReceiptId: receiptId, publishJobId: job?.id ?? null,
      });
    }
    return true;
  });
}
