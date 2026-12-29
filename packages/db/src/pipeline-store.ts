import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { evidenceReport, complianceBlocked, evaluateQuote, FX_FRESHNESS_DAYS, isVerifiedFx, usablePrimary, type Quote, demoTitleZh, evaluateProfit, profitConfidence, sandboxRules, type Candidate, type ComplianceCheck, type FeeRule, type Fx,
  type PipelineRunView, type PipelineStore, type ProfitEvaluation, type Signal } from '@selection/core';
import { ENABLED_SITE_CODES, getSiteConfig, isEnabledSite } from '@selection/core';
import { feeRules, fxRates, mediaAssets, outboxEvents, products, profitEvaluationRules,
  profitEvaluations, providerConfigs, supplierQuotes } from './schema.js';
import type { Database } from './runtime.js';
import { withBudgetCounters } from './budget-store.js';
import { ensureMediaBlobForAsset } from './media-store.js';

export type DataEnvironment = 'live' | 'sandbox';
export interface ExportBlocker { code: string; message: string }

const identity = (item: Signal, siteCode = 'VN') => and(eq(products.sourceProvider, item.sourceProvider),
  eq(products.sourcePlatform, 'tiktok_shop'), eq(products.sourceSiteCode, siteCode),
  eq(products.sourceProductId, item.sourceProductId));

export class LoopError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

export async function readFeeRules(db: Database['db'] | Transaction, fx?: Fx, category = '', siteCode = 'VN',
  listingTier = 'non_mall'): Promise<FeeRule[]> {
  const site = getSiteConfig(siteCode);
  const rows = await db.select().from(feeRules).where(sql`platform='tiktok_shop' AND site_code=${site.code}
    AND listing_tier=${listingTier} AND category_scope IN ('',${category.trim()})
    AND effective_from <= (now() AT TIME ZONE 'Asia/Shanghai')::date
    AND (effective_to IS NULL OR effective_to >= (now() AT TIME ZONE 'Asia/Shanghai')::date)`);
  const rules: FeeRule[] = [];
  for (const r of rows) {
    if (!r.categoryScope && rows.some(other => other.categoryScope && other.ruleType === r.ruleType)) continue;
    const common = { id: String(r.id), verifiedStatus: r.verifiedStatus,
      weightBandMinG: r.weightBandMinG ?? undefined, weightBandMaxG: r.weightBandMaxG ?? undefined };
    const params = (r.params && typeof r.params === 'object' && !Array.isArray(r.params)
      ? r.params : {}) as { perKgCny?: unknown; per_kg_cny?: unknown; fxToCny?: unknown };
    if (r.ruleType === 'shipping_rate_card' && r.currency === 'CNY') {
      const rawPerKg = params.perKgCny ?? params.per_kg_cny ?? r.rate;
      const perKg = rawPerKg === null || rawPerKg === undefined || rawPerKg === '' ? undefined : String(rawPerKg);
      rules.push({ ...common, type: r.ruleType, amountCny: r.fixedAmount ?? null, perKgCny: perKg });
    } else if (r.ruleType === 'fixed_fee_low_price' && r.fixedAmount !== null) {
      const fxToCny = r.currency === 'CNY' ? '1' : r.currency === site.currency ? fx?.rate ?? null
        : params.fxToCny ? String(params.fxToCny) : null;
      rules.push({ ...common, type: r.ruleType, amount: r.fixedAmount, fxToCny,
        thresholdAmount: r.thresholdAmount ?? undefined });
    } else if ((r.ruleType === 'commission' || r.ruleType === 'transaction_fee' || r.ruleType === 'fx_loss') && r.rate) {
      rules.push({ ...common, type: r.ruleType, rate: r.rate });
    }
  }
  return rules;
}

export function pipelineStore(store: Database): PipelineStore & {
  rulesChanged(saved: NonNullable<Awaited<ReturnType<typeof productDetail>>>): Promise<boolean>;
} {
  const { db, pg } = store;
  const readVersions = new Map<bigint, number>();
  const normalizeNumber = (value: string | undefined | null) => {
    if (value === null || value === undefined || value === '') return '';
    const n = Number(value);
    return Number.isFinite(n) ? String(n) : String(value);
  };
  function ruleKey(rule: FeeRule) {
    const common = [rule.id, rule.type, rule.verifiedStatus,
      rule.weightBandMinG ?? '', rule.weightBandMaxG ?? ''];
    if (rule.type === 'shipping_rate_card')
      return JSON.stringify([...common, normalizeNumber(rule.amountCny), normalizeNumber(rule.perKgCny)]);
    if (rule.type === 'fixed_fee_low_price')
      return JSON.stringify([...common, normalizeNumber(rule.amount), normalizeNumber(rule.thresholdAmount)]);
    return JSON.stringify([...common, normalizeNumber(rule.rate)]);
  }
  const rulesSignature = (rules: readonly FeeRule[]) => JSON.stringify(rules.map(ruleKey).sort());
  async function rulesChanged(saved: NonNullable<Awaited<ReturnType<typeof productDetail>>>) {
    if (!saved.evaluation) return false;
    const input = saved.evaluation.inputSnapshot;
    const current = await readFeeRules(db, { rate: input.fxToCny, verified: input.fxStatus === 'verified',
      source: 'snapshot' }, saved.categoryPath ?? '', saved.siteCode ?? 'VN');
    const comparable = saved.quotes[0]?.sandbox ? sandboxRules(current) : current;
    const applied = evaluateProfit({ ...input, rules: comparable }).inputSnapshot.rules;
    const normalize = (r: FeeRule) => r.id === 'demo-transaction' && saved.quotes[0]?.sandbox
      ? { ...r, id: applied.find(x => x.type === 'transaction_fee')?.id ?? r.id } : r;
    return rulesSignature(applied) !== rulesSignature(input.rules.map(normalize));
  }
  return {
    rulesChanged,
    budget: withBudgetCounters(pg),
    async remaining(dailyCapCny) {
      return (await store.policy(dailyCapCny)).remainingCny;
    },
    async providerLive() {
      const rows = await db.select({ id: providerConfigs.id, mode: providerConfigs.mode, enabled: providerConfigs.enabled })
        .from(providerConfigs);
      return Object.fromEntries(rows.map(r => [r.id, r.enabled && r.mode === 'live']));
    },
    async lookup(item, siteCode) {
      const code = siteCode ?? item.siteCode ?? 'VN';
      const [row] = await db.select().from(products).where(identity(item, code));
      if (!row) return 'new';
      readVersions.set(row.id, row.updatedAt.getTime());
      // 已驳回和已归档商品直接跳过：不重新预审、不寻源、不扣预算，也不改写原状态。
      if (['rejected', 'archived'].includes(row.status)) return 'skip';
      const saved = (await productDetail(store, row.id))!;
      const legacy = saved.riskFlags.some(f => f === 'legacy_duplicate' || f === 'demo_quote');
      if (legacy) return 'new';
      if (row.riskFlags.includes('image_unchecked') && !saved.quotes.length && !row.riskFlags.includes('vision_rejected')) return 'new';
      if (complianceBlocked(row) && saved.quotes.length) return 'skip';
      const interrupted = (flag: string) => flag === 'blocked_budget' || flag.endsWith('_failed') || flag === 'missing_evidence';
      const resumable = row.riskFlags.some(interrupted) || row.status === 'sourced';
      const blocked = row.status === 'rule_rejected';
      if (saved.evaluation && saved.quotes.length && (item.price !== saved.price ||
          item.categoryPath !== saved.categoryPath || await rulesChanged(saved) || await expiredFx(store, saved.evaluation.id))) {
        // 费率/规则已更新：重新评估并生成新版本，旧快照保留在 profit_evaluations。
        return {
          ...item,
          status: 'sourced', riskFlags: saved.riskFlags.filter(f => !interrupted(f)), quotes: saved.quotes,
          evaluation: undefined, copy: !row.riskFlags.includes('missing_evidence') && saved.titleVi && saved.descriptionVi && saved.titleZh && saved.recommendation && saved.score != null
            ? { titleVi: saved.titleVi, titleZh: saved.titleZh, descriptionVi: saved.descriptionVi, score: saved.score,
                recommendation: saved.recommendation, claimEvidence: saved.claimEvidence } : undefined,
          embedding: row.imageEmbedding ?? undefined,
          mediaAssets: saved.mediaAssets.flatMap(a => a.slot && a.storageUrl && a.prompt &&
            (a.assetKind === 'set_image' || a.assetKind === 'fission') ? [{
              assetKind: a.assetKind, status: 'ready' as const, slot: a.slot, prompt: a.prompt, storageUrl: a.storageUrl, locale: a.locale,
            }] : []),
          feishuSynced: false,
        };
      }
      if (!resumable || blocked && saved.evaluation) return 'skip';
      if (saved.evaluation?.gateResult === 'block') return 'skip';
      const copy = saved.titleVi && saved.titleZh && saved.descriptionVi && saved.recommendation && saved.score !== undefined &&
        !row.riskFlags.includes('missing_evidence') ? {
          titleVi: saved.titleVi, titleZh: saved.titleZh, descriptionVi: saved.descriptionVi, score: saved.score,
          recommendation: saved.recommendation, claimEvidence: saved.claimEvidence,
        } : undefined;
      return {
        ...item,
        price: saved.price < 500 && item.price >= 500 ? item.price : saved.price,
        title: saved.title,
        coverUrl: (!saved.coverUrl || saved.coverUrl.trim().startsWith('[')) && item.coverUrl ? item.coverUrl : (saved.coverUrl ?? item.coverUrl),
        status: saved.evaluation ? 'evaluated' : saved.quotes.length ? 'sourced' : 'discovered',
        riskFlags: saved.riskFlags.filter(f => !interrupted(f)), quotes: saved.quotes, copy,
        evaluation: saved.evaluation ?? undefined, embedding: row.imageEmbedding ?? undefined,
        mediaAssets: saved.mediaAssets.flatMap(a => a.slot && a.storageUrl && a.prompt &&
          (a.assetKind === 'set_image' || a.assetKind === 'fission') ? [{
            assetKind: a.assetKind, status: 'ready' as const, slot: a.slot, prompt: a.prompt, storageUrl: a.storageUrl, locale: a.locale,
          }] : []),
        feishuSynced: false,
      };
    },
    async nearest(vector, model, item, siteCode = 'VN') {
      const [match] = (await pg.query<{ source_product_id: string }>(`
        SELECT source_product_id FROM products WHERE embedding_model=$1 AND visual_dup_of IS NULL
          AND NOT (source_provider=$3 AND source_product_id=$4) AND source_site_code=$6
          AND image_embedding <=> $2::vector <= $5
        ORDER BY image_embedding <=> $2::vector, id LIMIT 1`, [model, JSON.stringify(vector), item.sourceProvider, item.sourceProductId,
          model.startsWith('pixels:') ? 0.000001 : 0.05, siteCode])).rows;
      return match?.source_product_id;
    },
    async rules(fx, category, siteCode = 'VN', listingTier = 'non_mall') {
      return readFeeRules(db, fx, category, siteCode, listingTier);
    },
    async save(run, items, model, fx) {
      const site = getSiteConfig(run.siteCode ?? 'VN');
      await db.transaction(async tx => {
        let fxRateId: bigint | undefined;
        if (fx) {
          const [rate] = await tx.insert(fxRates).values({ baseCurrency: site.currency, quoteCurrency: 'CNY',
            rate: fx.rate, source: fx.source, asOf: sql`(now() AT TIME ZONE 'UTC')::date` })
            .onConflictDoUpdate({
              target: [fxRates.baseCurrency, fxRates.quoteCurrency, fxRates.asOf],
              set: { rate: fx.rate, source: fx.source, fetchedAt: new Date() },
              setWhere: sql`fx_rates.source IN ('manual_unverified','mock','mock_fallback') AND ${fx.verified}`,
            }).returning({ id: fxRates.id });
          // One row per currency pair and day. Each evaluation freezes its exact rate independently.
          const [saved] = rate ? [rate] : await tx.select().from(fxRates).where(sql`base_currency=${site.currency}
            AND quote_currency='CNY' AND as_of=(now() AT TIME ZONE 'UTC')::date`);
          fxRateId = saved?.id;
        }
        let first = 0n;
        for (const item of items) {
          const duplicate = item.duplicateOf && (await tx.select({ id: products.id }).from(products)
            .where(and(eq(products.sourceProductId, item.duplicateOf), eq(products.embeddingModel, model)))
            .limit(1))[0];
          const values = {
            batchRef: run.id, sourceProvider: item.sourceProvider, sourcePlatform: 'tiktok_shop', sourceSiteCode: site.code,
            sourceProductId: item.sourceProductId, title: item.title, coverUrl: item.coverUrl, categoryPath: item.categoryPath,
            currency: site.currency, price: String(item.price), unitsSold: item.unitsSold, cargoType: item.cargoType,
            imageEmbedding: item.embedding, embeddingModel: model, visualDupOf: duplicate ? duplicate.id : null,
            status: item.status, riskFlags: item.riskFlags, metrics: { titleZh: item.titleZh, ...item.copy, feishuSynced: item.feishuSynced,
              fxSource: fx?.source, triggerMode: run.paramsSnapshot.triggerMode,
              gateResult: item.evaluation?.gateResult ?? null, mediaCount: item.mediaAssets.length,
              quoteCount: item.quotes.length, primaryPriceCny: item.quotes.find(q => q.isPrimary)?.unitPriceCny ?? null,
              netProfitCny: item.evaluation?.netProfitCny ?? null, netMarginRate: item.evaluation?.netMarginRate ?? null,
              ...(item.reviewReason ? { visionRejectReason: item.reviewReason } : {}),
              ...profitConfidence({ gateResult: item.evaluation?.gateResult ?? null,
                blockingReasons: item.evaluation?.blockingReasons, riskFlags: item.riskFlags,
                missingData: item.missingDataReasons ?? item.riskFlags }) },
          };
          const [previous] = await tx.select({ id: products.id, status: products.status, model: products.embeddingModel, updatedAt: products.updatedAt }).from(products)
            .where(identity(item, site.code)).for('update');
          // Manual edits during a long provider call supersede the in-flight calculation.
          if (previous && readVersions.has(previous.id) && readVersions.get(previous.id) !== previous.updatedAt.getTime()) continue;
          const e = item.evaluation;
          // Resuming media work reuses a saved evaluation. A fresh calculation has no persisted id.
          const recalculated = e && !('id' in e);
          const replaceLegacy = previous && model.startsWith('pixels:') && previous.model !== model;
          // 归档商品保留原状态与全部台账；保存阶段再次跳过，避免长任务期间的手工归档被覆盖。
          if (previous && (['rejected','archived'].includes(previous.status)
            || ['approved','ready'].includes(previous.status) && !recalculated && !replaceLegacy)) continue;
          if (replaceLegacy) {
            await tx.update(mediaAssets).set({status:'archived',slot:sql`concat(slot, '-old-', id)`})
              .where(and(eq(mediaAssets.productId, previous.id),sql`status <> 'archived'`));
          }
          if (previous && model.startsWith('pixels:')) {
            await tx.update(supplierQuotes).set({ rankInProduct: null, isPrimary: false, archivedAt: new Date() })
              .where(and(eq(supplierQuotes.productId, previous.id),isNull(supplierQuotes.archivedAt),
                sql`raw_payload->>'sandbox'='true'`));
          }
          // 纯经济重算（价格/汇率/费率）保留已审套图状态；只有证据事实变化才应影响图片。
          const [product] = previous
            ? await tx.update(products).set({ ...values, updatedAt: new Date() }).where(eq(products.id, previous.id))
              .returning({ id: products.id })
            : await tx.insert(products).values(values).returning({ id: products.id });
          const productId = product!.id;
          first ||= productId;
          let quoteId: bigint | undefined;
          if (previous && item.quotes.length) {
            const [primary] = await tx.select({ id: supplierQuotes.id }).from(supplierQuotes)
              .where(and(eq(supplierQuotes.productId, productId), eq(supplierQuotes.isPrimary, true)));
            quoteId = primary?.id;
          }
          if (item.quotes.length && !quoteId) {
            const quotes = await tx.insert(supplierQuotes).values(item.quotes.map(q => ({
              productId, provider: q.provider, offerId: q.offerId, supplierName: q.supplierName, detailUrl: q.detailUrl,
              moq: q.moq, specSignature: q.spec ?? '',
              isPrimary: q.isPrimary, rankInProduct: q.rankInProduct, unitPriceCny: q.unitPriceCny,
              packageLengthCm: q.lengthCm, packageWidthCm: q.widthCm, packageHeightCm: q.heightCm,
              declaredWeightKg: q.declaredWeightKg, rawPayload: q,
            }))).returning();
            quoteId = quotes.find(q => q.isPrimary)?.id;
          }
          if (recalculated) {
            await saveEvaluation(tx, productId, item.price, e, quoteId, fxRateId, site.code, site.currency);
          }
          if (item.mediaAssets.length) {
            const mediaRows = [];
            for (const asset of item.mediaAssets) {
              const blob = await ensureMediaBlobForAsset(tx, {
                storageUrl: asset.storageUrl,
                generationToken: [asset.assetKind, asset.slot, asset.locale, asset.prompt ?? ''].join('|'),
              }).catch(() => null);
              mediaRows.push({
                assetKind: asset.assetKind, slot: asset.slot, locale: asset.locale, prompt: asset.prompt,
                storageUrl: asset.storageUrl, productId, siteCode: site.code, currency: 'CNY', claimEvidence: item.copy?.claimEvidence,
                complianceChecks: Array.isArray(asset.complianceChecks) ? asset.complianceChecks : [],
                blobId: blob ? BigInt(blob.id) : null,
                costLedgerId: asset.ledgerKey ? sql`(SELECT id FROM api_cost_ledger WHERE idempotency_key=${asset.ledgerKey} AND status='settled')` : null,
                costAmount: asset.ledgerKey ? sql`(SELECT cost_cny FROM api_cost_ledger WHERE idempotency_key=${asset.ledgerKey} AND status='settled')` : '0',
                provider: 'image_gen', status: 'needs_review' as const,
              });
            }
            await tx.insert(mediaAssets).values(mediaRows).onConflictDoNothing();
          }
        }
        await tx.insert(outboxEvents).values({ aggregateType: 'pipeline', aggregateId: first, eventType: 'pipeline.finished',
          dedupeKey: run.id, payload: run, publishedAt: new Date() });
      });
    },
  };
}

export interface MainImageRegenerateInput {
  storageUrl: string;
  prompt: string;
  locale?: string;
  claimEvidence?: unknown;
  complianceChecks?: ComplianceCheck[];
  blobId?: bigint | null;
  costLedgerId?: bigint | null;
  costAmount?: string;
}

// Internal helper only (no HTTP route): regenerate the main image by raising its evidence_version to N+1
// and mirroring products.metrics.evidenceVersion. Every other slot then projects as stale while the new
// main image is fresh, and the new row stays needs_review — auto_passed is never written.
export async function regenerateMainImage(store: Database, id: bigint, input: MainImageRegenerateInput) {
  const storageUrl = typeof input.storageUrl === 'string' ? input.storageUrl.trim() : '';
  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
  if (!storageUrl || !prompt) throw new LoopError('主图重生成需要图片地址和提示词', 400);
  return store.db.transaction(async tx => {
    const [row] = await tx.select({ id: products.id, status: products.status, metrics: products.metrics,
      siteCode: products.sourceSiteCode, currency: products.currency }).from(products)
      .where(eq(products.id, id)).for('update');
    if (!row) throw new LoopError('未找到商品', 404);
    if (row.status === 'archived') throw new LoopError('已归档商品请先恢复后再生成主图', 409);
    const [versions] = await tx.select({
      maxMedia: sql<number>`COALESCE((SELECT max(m.evidence_version)::int FROM media_assets m
        WHERE m.product_id=products.id AND m.status <> 'archived'), 1)`,
    }).from(products).where(eq(products.id, id));
    const meta = (row.metrics && typeof row.metrics === 'object' && !Array.isArray(row.metrics)
      ? row.metrics : {}) as Record<string, unknown>;
    const metaVersion = Number(meta.evidenceVersion);
    const current = Math.max(1, Number.isFinite(metaVersion) ? Math.trunc(metaVersion) : 1,
      Number(versions?.maxMedia ?? 1));
    const next = current + 1;
    const site = getSiteConfig(row.siteCode || 'VN');
    const [asset] = await tx.insert(mediaAssets).values({
      productId: id, siteCode: site.code, assetKind: 'set_image', slot: 'main',
      locale: input.locale ?? site.locale, currency: row.currency ?? 'CNY',
      claimEvidence: input.claimEvidence ?? (Array.isArray(meta.claimEvidence) ? meta.claimEvidence : []),
      complianceChecks: Array.isArray(input.complianceChecks) ? input.complianceChecks : [],
      provider: 'image_gen', prompt, storageUrl, evidenceVersion: next, status: 'needs_review' as const,
      blobId: input.blobId ?? null, costLedgerId: input.costLedgerId ?? null, costAmount: input.costAmount ?? '0',
    }).returning({ id: mediaAssets.id });
    await tx.update(products).set({
      metrics: sql`jsonb_set(coalesce(metrics, '{}'::jsonb), '{evidenceVersion}', to_jsonb(${next}::int), true)`,
      updatedAt: new Date(),
    }).where(eq(products.id, id));
    return { productId: Number(id), evidenceVersion: next, assetId: Number(asset!.id), slot: 'main',
      storageUrl, reviewStatus: 'needs_review' as const };
  });
}

export interface SlotImageRegenerateInput {
  slot: string;
  storageUrl: string;
  prompt: string;
  locale?: string;
  claimEvidence?: unknown;
  complianceChecks?: ComplianceCheck[];
  blobId?: bigint | null;
  costLedgerId?: bigint | null;
  costAmount?: string;
}

// Regenerate one non-main slot: archive/replace only that slot's active rows, keep the product
// evidence_version unchanged, insert a fresh needs_review row with compliance_checks. The main image,
// other slots and their stale state are untouched; export stays gated on all media being reviewed.
export async function regenerateSlotImage(store: Database, id: bigint, input: SlotImageRegenerateInput) {
  const slot = typeof input.slot === 'string' ? input.slot.trim() : '';
  const storageUrl = typeof input.storageUrl === 'string' ? input.storageUrl.trim() : '';
  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
  if (!slot || !storageUrl || !prompt) throw new LoopError('子图位重生成需要图位、图片地址和提示词', 400);
  if (!['scene', 'detail', 'dimensions', 'usage', 'package'].includes(slot)) {
    throw new LoopError('仅支持重生成子图位', 400);
  }
  return store.db.transaction(async tx => {
    const [row] = await tx.select({ id: products.id, status: products.status, metrics: products.metrics,
      siteCode: products.sourceSiteCode, currency: products.currency }).from(products)
      .where(eq(products.id, id)).for('update');
    if (!row) throw new LoopError('未找到商品', 404);
    if (row.status === 'archived') throw new LoopError('已归档商品请先恢复后再审批', 409);
    const [versions] = await tx.select({
      maxMedia: sql<number>`COALESCE((SELECT max(m.evidence_version)::int FROM media_assets m
        WHERE m.product_id=products.id AND m.status <> 'archived'), 1)`,
    }).from(products).where(eq(products.id, id));
    const meta = (row.metrics && typeof row.metrics === 'object' && !Array.isArray(row.metrics)
      ? row.metrics : {}) as Record<string, unknown>;
    const metaVersion = Number(meta.evidenceVersion);
    const evidenceVersion = Math.max(1, Number.isFinite(metaVersion) ? Math.trunc(metaVersion) : 1,
      Number(versions?.maxMedia ?? 1));
    const site = getSiteConfig(row.siteCode || 'VN');
    // Archive only this slot's active rows; renaming archived slots frees the dedupe index key
    // (same legacy convention as replaceLegacy) without touching other slots or the main image.
    const archived = await tx.update(mediaAssets).set({ status: 'archived',
      slot: sql`concat(slot, '-old-', id)`, updatedAt: new Date() })
      .where(and(eq(mediaAssets.productId, id), eq(mediaAssets.slot, slot), sql`status <> 'archived'`))
      .returning({ id: mediaAssets.id });
    const [asset] = await tx.insert(mediaAssets).values({
      productId: id, siteCode: site.code, assetKind: 'set_image', slot,
      locale: input.locale ?? site.locale, currency: row.currency ?? 'CNY',
      claimEvidence: input.claimEvidence ?? (Array.isArray(meta.claimEvidence) ? meta.claimEvidence : []),
      complianceChecks: Array.isArray(input.complianceChecks) ? input.complianceChecks : [],
      provider: 'image_gen', prompt, storageUrl, evidenceVersion, status: 'needs_review' as const,
      blobId: input.blobId ?? null, costLedgerId: input.costLedgerId ?? null, costAmount: input.costAmount ?? '0',
    }).returning({ id: mediaAssets.id });
    if (!asset) throw new LoopError('图片内容与历史记录重复，未写入新图位', 409);
    await tx.update(products).set({ updatedAt: new Date() }).where(eq(products.id, id));
    return { productId: Number(id), evidenceVersion, assetId: Number(asset.id), slot,
      storageUrl, reviewStatus: 'needs_review' as const,
      archivedAssetIds: archived.map(item => Number(item.id)) };
  });
}

// Refresh the extra 4-grid stitched_review asset after a regenerate; never changes the 6-image count
// and never alters other slots. The new grid row stays needs_review for human review.
export async function refreshReviewGrid(store: Database, id: bigint, input: {
  storageUrl: string; prompt: string; locale?: string; claimEvidence?: unknown; blobId?: bigint | null;
}) {
  const storageUrl = typeof input.storageUrl === 'string' ? input.storageUrl.trim() : '';
  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
  if (!storageUrl || !prompt) throw new LoopError('拼图刷新需要图片地址和提示词', 400);
  return store.db.transaction(async tx => {
    const [row] = await tx.select({ id: products.id, status: products.status, metrics: products.metrics,
      siteCode: products.sourceSiteCode, currency: products.currency }).from(products)
      .where(eq(products.id, id)).for('update');
    if (!row) throw new LoopError('未找到商品', 404);
    if (row.status === 'archived') throw new LoopError('已归档商品请先恢复后再审批', 409);
    const [versions] = await tx.select({
      maxMedia: sql<number>`COALESCE((SELECT max(m.evidence_version)::int FROM media_assets m
        WHERE m.product_id=products.id AND m.status <> 'archived'), 1)`,
    }).from(products).where(eq(products.id, id));
    const meta = (row.metrics && typeof row.metrics === 'object' && !Array.isArray(row.metrics)
      ? row.metrics : {}) as Record<string, unknown>;
    const metaVersion = Number(meta.evidenceVersion);
    const evidenceVersion = Math.max(1, Number.isFinite(metaVersion) ? Math.trunc(metaVersion) : 1,
      Number(versions?.maxMedia ?? 1));
    const site = getSiteConfig(row.siteCode || 'VN');
    await tx.update(mediaAssets).set({ status: 'archived',
      slot: sql`concat(slot, '-old-', id)`, updatedAt: new Date() })
      .where(and(eq(mediaAssets.productId, id), eq(mediaAssets.slot, 'review_grid'), sql`status <> 'archived'`));
    const [asset] = await tx.insert(mediaAssets).values({
      productId: id, siteCode: site.code, assetKind: 'stitched_review', slot: 'review_grid',
      locale: input.locale ?? site.locale, currency: row.currency ?? 'CNY',
      claimEvidence: input.claimEvidence ?? (Array.isArray(meta.claimEvidence) ? meta.claimEvidence : []),
      complianceChecks: [], provider: 'image_gen', prompt, storageUrl, evidenceVersion,
      status: 'needs_review' as const, blobId: input.blobId ?? null, costAmount: '0',
    }).returning({ id: mediaAssets.id });
    if (!asset) throw new LoopError('拼图内容与历史记录重复，未写入', 409);
    return { productId: Number(id), evidenceVersion, assetId: Number(asset.id), slot: 'review_grid', storageUrl };
  });
}

export async function expiredFx(store: Database, evaluationId: number) {
  const result = await store.pg.query(`SELECT 1 FROM profit_evaluations e JOIN fx_rates f ON f.id=e.fx_rate_id
    WHERE e.id=$1 AND f.as_of BETWEEN (now() AT TIME ZONE 'UTC')::date-${FX_FRESHNESS_DAYS} AND (now() AT TIME ZONE 'UTC')::date`,[evaluationId]);
  return !result.rows.length;
}

export async function runs({ db }: Database, id?: string) {
  const rows = await db.select({ payload: outboxEvents.payload }).from(outboxEvents)
    .where(and(eq(outboxEvents.eventType, 'pipeline.finished'), id ? eq(outboxEvents.dedupeKey, id) : undefined))
    .orderBy(desc(outboxEvents.id));
  return rows.map(row => row.payload as PipelineRunView);
}
type SavedEvaluation = ProfitEvaluation & {
  id: number; version: number; fxToCny: string; salePrice: string; currency: string;
};

// JSONB may contain fields from older jobs or upstream responses. Only copy named fields.
function pick<T extends object, K extends keyof T>(value: T, ...keys: K[]): Pick<T, K> {
  const out = {} as Pick<T, K>;
  for (const key of keys) out[key] = value[key];
  return out;
}

function parcelView(p: ProfitEvaluation['inputSnapshot']['parcel']) {
  const dimensions = pick(p, 'lengthCm','widthCm','heightCm','volumetricDivisor','weightRounding');
  return p.weightSource === 'packed_measured'
    ? { ...dimensions, ...pick(p, 'weightSource','packedWeightKg') }
    : { ...dimensions, ...pick(p, 'weightSource','declaredWeightKg','bufferFactor') };
}

function ruleView(r: FeeRule): FeeRule {
  const common = pick(r, 'id','verifiedStatus','weightBandMinG','weightBandMaxG');
  if (r.type === 'shipping_rate_card') return { ...common, ...pick(r, 'type','amountCny','perKgCny') };
  if (r.type === 'fixed_fee_low_price') return { ...common, ...pick(r, 'type','amount','fxToCny','thresholdAmount') };
  return { ...common, ...pick(r, 'type','rate') };
}

function evaluationView(e: SavedEvaluation): SavedEvaluation {
  const input = e.inputSnapshot;
  const feeUnverified = e.feeUnverified ?? (e.hasUnverifiedRules === true || (e.unverifiedReasons?.length ?? 0) > 0);
  const feeTier = e.feeTier === 'mall' ? 'mall' as const : 'non_mall' as const;
  const provisional = e.provisional !== false;
  return {
    ...pick(e, 'id','version','fxToCny','salePrice','currency','gateResult','gateReasons','blockingReasons',
      'provisionalReasons','hasUnverifiedRules','unverifiedReasons','purchaseCny','domesticShippingCny',
      'shippingCny','crossBorderShippingCny','commissionCny','transactionFeeCny','fixedFeeCny','fxLossCny',
      'otherCostCny','grossWeightKg','volumetricWeightKg','chargeableWeightKg','revenueCny','landedCostCny',
      'netProfitCny','netMarginRate'),
    provisional, feeTier, feeVerified: e.feeVerified ?? !feeUnverified, feeUnverified,
    fee_unverified: feeUnverified, feeWarning: feeUnverified ? '费率待核实' : null,
    warnings: feeUnverified ? ['费率待核实'] : [],
    hardBlocked: e.hardBlocked ?? (e.blockingReasons?.length ?? 0) > 0,
    hardBlockReasons: e.hardBlockReasons ?? e.blockingReasons ?? [],
    businessTier: e.businessTier ?? null,
    businessReasons: e.businessReasons ?? [],
    returnRiskReasons: e.returnRiskReasons ?? [],
    riskReasons: e.riskReasons ?? [],
    fees: (e.fees ?? []).map(f => pick(f, 'ruleId','type','verifiedStatus','amountCny')),
    stressResults: (e.stressResults ?? []).map(s => pick(s, 'percent','netProfitCny')),
    weightBreakdown: { ...parcelView(e.weightBreakdown), ...pick(e.weightBreakdown,
      'weightDeclaredG','weightActualG','weightBuffer','weightVolumetricG','weightBilledG','maxWeightKg','basis') },
    inputSnapshot: (() => {
      const snapshot = {
      ...pick(input, 'currency','salePrice','merchantDiscount','fxToCny','fxStatus','purchaseCny',
        'domesticShippingCny','estimatedParcel','minMarginRate','skuMinPrice'),
      feeTier: input.feeTier === 'mall' ? 'mall' : feeTier, provisional: input.provisional ?? provisional,
      parcel: parcelView(input.parcel), rules: (input.rules ?? []).map(ruleView),
      } as Record<string, unknown>;
      for (const key of Object.keys(snapshot)) {
        if (snapshot[key] === undefined) delete snapshot[key];
      }
      return snapshot as unknown as SavedEvaluation['inputSnapshot'];
    })(),
  };
}

function localCover(url: string | null) {
  return url?.replace(/^https:\/\/sandbox\.invalid\/[a-z]{2}\/([1-7])\.webp$/, '/api/mock-assets/vn-$1.svg') ?? null;
}

export type ProductDataEnvironment = 'live' | 'sandbox' | 'unknown';

// Authoritative data-environment projection shared by listing, export and publish guards.
export function productEnvironmentFromRow(row: {
  sourceProductId?: string | null;
  coverUrl?: string | null;
  metrics?: unknown;
  syntheticQuote?: boolean;
}): { environment: ProductDataEnvironment; demo: boolean } {
  const cover = localCover(row.coverUrl ?? null);
  const synthetic = /^[A-Z]{2}-DEMO-/.test(row.sourceProductId ?? '')
    && !!cover?.startsWith('/api/mock-assets/');
  const meta = row.metrics && typeof row.metrics === 'object' && !Array.isArray(row.metrics)
    ? row.metrics as Record<string, unknown> : null;
  if (!meta) return { environment: synthetic ? 'sandbox' : 'unknown', demo: synthetic };
  const triggerMode = typeof meta.triggerMode === 'string' ? meta.triggerMode : undefined;
  const fxSource = typeof meta.fxSource === 'string' ? meta.fxSource : '';
  const invalid = !synthetic && (row.syntheticQuote === true || fxSource.startsWith('mock'));
  if (triggerMode === 'sandbox' || synthetic || invalid) return { environment: 'sandbox', demo: synthetic };
  if (triggerMode === undefined || triggerMode === 'auto') return { environment: 'live', demo: synthetic };
  return { environment: 'unknown', demo: synthetic };
}

const columns = {
  legacyDuplicate: sql<boolean>`products.status='visual_duped' AND products.embedding_model IS DISTINCT FROM 'pixels:128:v1'`,
  syntheticQuote: sql<boolean>`EXISTS(SELECT 1 FROM supplier_quotes q WHERE q.product_id=products.id
    AND q.archived_at IS NULL AND q.raw_payload->>'sandbox'='true')`,
  evaluation: sql<SavedEvaluation | null>`(SELECT e.fee_breakdown || jsonb_build_object(
    'id', e.id, 'version', e.version, 'fxToCny', e.fx_to_cny::text, 'salePrice', e.sale_price::text, 'currency', e.currency)
    FROM profit_evaluations e WHERE e.product_id=products.id AND e.sku_id IS NULL
      AND e.platform='manual_export' AND e.site_code=products.source_site_code AND e.order_channel='self_operated'
    ORDER BY e.version DESC LIMIT 1)`,
  id: products.id, batchRef: products.batchRef, sourceProvider: products.sourceProvider, sourceProductId: products.sourceProductId,
  sourceSiteCode: products.sourceSiteCode,
  title: products.title, coverUrl: products.coverUrl, categoryPath: products.categoryPath, price: products.price,
  unitsSold: products.unitsSold, cargoType: products.cargoType, status: products.status, riskFlags: products.riskFlags,
  visualDupOf: products.visualDupOf, createdAt: products.createdAt, updatedAt: products.updatedAt, metrics: products.metrics,
  unreviewedMedia: sql<number>`(SELECT count(*)::int FROM media_assets m WHERE m.product_id=products.id AND m.status <> 'archived' AND m.status <> 'reviewed')`,
  maxMediaEvidenceVersion: sql<number>`COALESCE((SELECT max(m.evidence_version)::int FROM media_assets m WHERE m.product_id=products.id AND m.status <> 'archived'), 1)`,
  freshFx: sql<boolean>`EXISTS (SELECT 1 FROM fx_rates f WHERE f.base_currency=products.currency AND f.quote_currency='CNY' AND f.source IN ('manual','fx_auto') AND f.as_of BETWEEN (now() AT TIME ZONE 'UTC')::date - ${sql.raw(String(FX_FRESHNESS_DAYS))} AND (now() AT TIME ZONE 'UTC')::date)`,
  verifiedFx: sql<boolean>`EXISTS (SELECT 1 FROM fx_rates f WHERE f.base_currency=products.currency AND f.quote_currency='CNY' AND f.source IN ('manual','fx_auto'))`,
};
interface Filters { status?: string; gate?: string; q?: string; id?: bigint; includeArchived?: boolean; siteCode?: string; env?: string }
export async function listProducts({ db }: Database, { status, gate, q, id, includeArchived = true, siteCode = 'VN', env }: Filters = {}) {
  if (env !== undefined && env !== '' && env !== 'live' && env !== 'sandbox') {
    throw new LoopError('数据环境筛选无效');
  }
  const rows = await db.select(columns).from(products).where(and(
    id === undefined ? eq(products.sourceSiteCode, siteCode) : undefined,
    id !== undefined ? eq(products.id, id) : undefined,
    status ? sql`status = ${status}` : undefined,
    includeArchived === false && status !== 'archived' ? sql`status <> 'archived'` : undefined,
    q ? sql`strpos(lower(concat_ws(' ',title,source_product_id,metrics->>'titleVi',metrics->>'titleZh',category_path)),lower(${q}::text))>0` : undefined,
  )).orderBy(desc(products.createdAt), products.id);
  return rows.map(({ metrics, id, visualDupOf, price, evaluation, sourceSiteCode,
    unreviewedMedia, maxMediaEvidenceVersion, freshFx, verifiedFx, ...row }) => {
    const site = getSiteConfig(sourceSiteCode || siteCode);
    const meta = metrics as Partial<NonNullable<Candidate['copy']>> & {
      gateResult?: string; feishuSynced?: boolean; mediaCount?: number; quoteCount?: number;
      primaryPriceCny?: string; fxSource?: string; triggerMode?: string;
      profitConfidence?: string; missingDataReasons?: string[]; visionRejectReason?: string;
      review?: { action: string; reviewer: string; note: string; at: string;
        confirmQuote?: boolean; confirmFallbackImage?: boolean; fallbackImageConfirmed?: boolean } };
    const coverUrl = localCover(row.coverUrl);
    const synthetic = /^[A-Z]{2}-DEMO-/.test(row.sourceProductId) && coverUrl?.startsWith('/api/mock-assets/');
    if (!synthetic && row.legacyDuplicate) row.riskFlags = [...row.riskFlags, 'legacy_duplicate'];
    const invalid = !synthetic && (row.syntheticQuote || meta.fxSource?.startsWith('mock'));
    if (invalid) {
      row.riskFlags = [...row.riskFlags, 'demo_quote'];
      meta.primaryPriceCny = undefined;
    }
    // Keep old evaluations in the audit trail, never use them after a failed refresh.
    if (invalid || meta.gateResult === null) evaluation = null;
    // Old demo rows predate the transaction fee seed and contain null freight.
    // Project a labelled provisional calculation without rewriting historical snapshots.
    if (evaluation?.inputSnapshot && !evaluation.blockingReasons) {
      const input = evaluation.inputSnapshot;
      const demo = coverUrl?.startsWith('/api/mock-assets/') && /^[A-Z]{2}-DEMO-/.test(row.sourceProductId);
      const rules = demo ? sandboxRules(input.rules) : [...input.rules];
      if (demo && !rules.some(r => r.type === 'transaction_fee')) {
        rules.push({ id: 'demo-transaction', type: 'transaction_fee', rate: '0.02', verifiedStatus: 'unverified' });
      }
      evaluation = { ...evaluation, ...evaluateProfit({ ...input, rules }) };
    }
    if ((metrics as {imageFallback?: boolean}).imageFallback || ['flags','riskFlags'].some(key => {
      const value = (metrics as Record<string, unknown>)[key];
      return Array.isArray(value) && value.includes('image_fallback');
    })) row.riskFlags = [...new Set([...row.riskFlags, 'image_fallback'])];
    const claimEvidence = (meta.claimEvidence ?? []).map(c => ({
      ...pick(c, 'claim','evidence_type','status'), evidence_url: localCover(c.evidence_url ?? null),
    }));
    const safe = evaluation && evaluationView(evaluation);
    const gateResult = invalid ? null : evaluation?.gateResult ?? meta.gateResult ?? null;
    // 利润可信度三态：缺资料优先，其次确认真实亏损，其余可判定。
    const confidence = profitConfidence({ gateResult, blockingReasons: evaluation?.blockingReasons,
      riskFlags: row.riskFlags, missingData: meta.missingDataReasons ?? row.riskFlags });
    const authority = productEnvironmentFromRow({
      sourceProductId: row.sourceProductId,
      coverUrl: row.coverUrl,
      metrics,
      syntheticQuote: row.syntheticQuote,
    });
    const dataEnvironment: DataEnvironment = authority.environment === 'sandbox' ? 'sandbox' : 'live';
    const metaEvidenceVersion = Number((meta as { evidenceVersion?: unknown }).evidenceVersion);
    const evidenceVersion = Math.max(1,
      Number.isFinite(metaEvidenceVersion) ? Math.trunc(metaEvidenceVersion) : 1,
      Number(maxMediaEvidenceVersion ?? 1));
    const exportBlockers: ExportBlocker[] = [];
    const addBlocker = (code: string, message: string) => {
      if (!exportBlockers.some(entry => entry.code === code)) exportBlockers.push({ code, message });
    };
    if (row.status === 'archived') addBlocker('archived', '已归档商品请先恢复后再操作');
    if (dataEnvironment === 'sandbox') addBlocker('sandbox_environment', '演示或沙箱数据不能导出或发布正式内容');
    if (row.status !== 'approved') addBlocker('not_approved', '商品尚未审核通过，请先完成审核');
    if (gateResult === 'block') addBlocker('profit_blocked', '利润闸门拦截：当前利润未通过，请调整报价或补齐费率');
    else if (!evaluation || gateResult == null) addBlocker('profit_missing', '尚未完成利润核算，请先补齐资料后重新算账');
    else if (confidence.profitConfidence === 'needs_data') addBlocker('profit_unverified', '利润缺少可核实数据，请补齐资料后重新算账');
    if (freshFx !== true) {
      if (verifiedFx === true) addBlocker('fx_stale', '已核实的汇率已超过 7 天，请刷新或重新维护汇率');
      else addBlocker('fx_unverified', '汇率尚未核实，请维护或刷新已核实汇率');
    }
    if (Number(unreviewedMedia ?? 0) > 0) addBlocker('media_unreviewed', '还有图片未完成复核，请先复核全部图片');
    if (row.riskFlags.includes('missing_evidence')) addBlocker('missing_evidence', '缺少可核实的卖点依据或完整套图');
    if (row.riskFlags.includes('image_fallback')) addBlocker('image_fallback', '当前仍在使用占位图，请替换正式图片或确认占位图风险');
    if (row.riskFlags.includes('image_unchecked')) addBlocker('image_unchecked', '图片尚未核实，请重新选品');
    if (row.status === 'compliance_blocked' || row.riskFlags.includes('compliance_blocked')) {
      addBlocker('compliance_blocked', '商品未通过合规或图片检查');
    }
    if (row.riskFlags.includes('source_unmatched')) addBlocker('source_unmatched', '主报价尚未确认同款，请先核对');
    if (!synthetic && (row.syntheticQuote || meta.fxSource?.startsWith('mock'))) {
      addBlocker('demo_quote', '含演示报价、汇率或占位图，请重新正式选品');
    }
    if (!synthetic && row.status === 'approved' && !meta.review?.confirmQuote) {
      addBlocker('quote_unconfirmed', '请重新审批并确认货源规格和到手价');
    }
    return {
      ...pick(row, 'batchRef','sourceProvider','sourceProductId','title','categoryPath','unitsSold',
        'cargoType','status','riskFlags','createdAt','updatedAt'),
      ...pick(meta, 'titleVi','descriptionVi','score','recommendation','mediaCount','quoteCount',
        'primaryPriceCny','fxSource','triggerMode'),
      profitConfidence: meta.profitConfidence === 'needs_data' ? 'needs_data' as const : confidence.profitConfidence,
      missingDataReasons: confidence.missingDataReasons,
      visionRejectReason: row.riskFlags.includes('vision_rejected')
        ? meta.visionRejectReason ?? '视觉预审判定不适合上架' : meta.visionRejectReason ?? null,
      review: meta.review && pick(meta.review, 'action','reviewer','note','at','confirmQuote','confirmFallbackImage','fallbackImageConfirmed'),
      evaluation: safe, netProfitCny: safe?.netProfitCny ?? null, netMarginRate: safe?.netMarginRate ?? null,
      feeTier: safe?.feeTier ?? 'non_mall', feeVerified: safe?.feeVerified ?? false,
      feeUnverified: safe?.feeUnverified ?? false, fee_unverified: safe?.feeUnverified ?? false,
      feeWarning: safe?.feeUnverified ? '费率待核实' : null,
      sourceImageProxyUrl: '/api/products/' + Number(id) + '/source-image',
      coverUrl, id: Number(id), siteCode: site.code, locale: site.locale, currency: site.currency,
      titleZh: meta.titleZh ?? (coverUrl?.startsWith('/api/mock-assets/') ? demoTitleZh(row.sourceProductId) : undefined) ?? null,
      price: Number(price), priceVnd: Number(price), visualDupOf: visualDupOf ? Number(visualDupOf) : null,
      gateResult, claimEvidence, feishuSynced: !!meta.feishuSynced,
      dataEnvironment, evidenceVersion, exportBlockers };
  }).filter(item => (!gate || item.gateResult === gate)
    && (!env || item.dataEnvironment === env));
}
function quoteView(q: typeof supplierQuotes.$inferSelect) {
  const raw = (q.rawPayload ?? {}) as Quote;
  return { ...pick(raw, 'provider','supplierName','offerId','detailUrl','unitPriceCny','domesticShippingCny',
    'declaredWeightKg','title','spec','moq','lengthCm','widthCm','heightCm','estimatedParcel','sandbox',
    'matchStatus','matchReason'), id: Number(q.id), isPrimary: q.isPrimary, rankInProduct: q.rankInProduct ?? 0 };
}

export async function productDetail(store: Database, id: bigint) {
  const [item] = await listProducts(store, { id });
  if (!item) return;
  const { db } = store;
  const quotes = await db.select().from(supplierQuotes).where(and(eq(supplierQuotes.productId, id),
    isNull(supplierQuotes.archivedAt))).orderBy(desc(supplierQuotes.isPrimary), supplierQuotes.rankInProduct);
  const assets = await db.select().from(mediaAssets).where(and(eq(mediaAssets.productId, id),sql`status <> 'archived'`)).orderBy(mediaAssets.id);
  const evidenceVersion = item.evidenceVersion ?? 1;
  const mediaAssetViews = assets.map(a => {
    const reviewStatus: string = a.status;
    const assetEvidenceVersion = Number(a.evidenceVersion ?? 1);
    const stale = reviewStatus === 'stale' || assetEvidenceVersion < evidenceVersion;
    return { id: Number(a.id), slot: a.slot, locale: a.locale, assetKind: a.assetKind,
      storageUrl: a.storageUrl?.replace(/^mock:\/\/[^/]+\/[A-Z]{2}-DEMO-([1-7])\/([\w-]+)\.webp$/, '/api/mock-assets/vn-$1-$2.svg') ?? null,
      status: a.storageUrl && ['generated','needs_review','auto_passed'].includes(a.status) ? 'ready' : a.status,
      reviewStatus, prompt: a.prompt,
      complianceChecks: Array.isArray(a.complianceChecks) ? a.complianceChecks : [],
      blobId: a.blobId === null || a.blobId === undefined ? null : Number(a.blobId),
      evidenceVersion: assetEvidenceVersion, stale };
  });
  const exportBlockers = [...(item.exportBlockers ?? [])];
  if (mediaAssetViews.some(asset => asset.stale) && !exportBlockers.some(blocker => blocker.code === 'media_stale')) {
    exportBlockers.push({ code: 'media_stale', message: '部分图片证据版本已过期，请重新生成或复核图片' });
  }
  return { ...item, evidenceVersion, exportBlockers, quotes: quotes.map(quoteView), mediaAssets: mediaAssetViews };
}

export type ProductDetail = NonNullable<Awaited<ReturnType<typeof productDetail>>>;

export function demoProduct(item: ProductDetail) {
  return /^[A-Z]{2}-DEMO-/.test(item.sourceProductId) && !!item.coverUrl?.startsWith('/api/mock-assets/');
}

export async function productEvidence(store: Database, item: ProductDetail, confirmFallback = false) {
  const demo = demoProduct(item);
  const confirmed = confirmFallback || (item.status === 'approved' && item.review?.confirmFallbackImage === true);
  const report = evidenceReport(item, demo && confirmed);
  const { issues } = report;
  const primary = item.quotes.find(q => q.isPrimary);
  const gatePassed = !!item.evaluation && ['pass','warn'].includes(item.gateResult ?? '') && item.profitConfidence === 'decidable';
  if (!gatePassed) issues.push('profit_not_passed');
  if (complianceBlocked(item)) issues.push('compliance_blocked');
  if (!usablePrimary(primary)) issues.push('source_unmatched');
  if (!demo && (item.quotes.some(q => q.sandbox) || item.fxSource?.startsWith('mock'))) issues.push('demo_quote');
  if (item.evaluation) {
    if (await expiredFx(store, item.evaluation.id)) issues.push('expired_fx');
    if (await pipelineStore(store).rulesChanged(item)) issues.push('rules_changed');
    if (primary && (Number(item.evaluation.purchaseCny) !== Number(primary.unitPriceCny)
        || Number(item.evaluation.domesticShippingCny) !== Number(primary.domesticShippingCny)))
      issues.push('quote_changed');
  }
  if (!issues.length && !['ready','approved'].includes(item.status)) issues.push('not_ready');
  return { ...report, passed: !issues.length, productId: item.id, status: item.status,
    gateResult: item.gateResult, profitConfidence: item.profitConfidence, gatePassed };
}

export async function reviewProduct(store: Database, id: bigint, action: 'approve' | 'reject', reviewer: string, note: string,
  options: { confirmFallbackImage?: boolean; confirmQuote?: boolean; expectedBatch?: string | null; expectedEvaluationId?: number } = {}) {
  const approved = action === 'approve';
  let checkedAt: Date | undefined;
  if (approved) {
    const current = await productDetail(store, id);
    if (!current || (options.expectedEvaluationId !== undefined && options.expectedEvaluationId !== current.evaluation?.id)
      || (!demoProduct(current) && !options.confirmQuote)
      || !(await productEvidence(store, current, options.confirmFallbackImage)).passed) return false;
    checkedAt = current.updatedAt;
  }
  const review = { action, reviewer, note, at: new Date(),
    ...(approved && options.confirmQuote ? {confirmQuote:true} : {}),
    ...(options.confirmFallbackImage ? { confirmFallbackImage: true, fallbackImageConfirmed: true } : {}) };
  return store.db.transaction(async tx => {
    const [row] = await tx.update(products).set({ status: approved ? 'approved' : 'rejected',
      metrics: sql`metrics || ${JSON.stringify({ review })}::jsonb`,
      updatedAt: new Date() }).where(and(eq(products.id, id),
      options.expectedBatch ? eq(products.batchRef, options.expectedBatch) : undefined,
      checkedAt ? sql`date_trunc('milliseconds', updated_at) = ${checkedAt.toISOString()}::timestamptz` : undefined,
      sql`status <> 'archived'`,
      approved ? and(inArray(products.status, ['ready', 'approved']), sql`metrics->>'gateResult' IN ('pass','warn')`) : undefined))
      .returning({ id: products.id });
    if (!row) return false;
    await tx.update(mediaAssets).set({ status: approved ? 'reviewed' : 'rejected',
      reviewedAt: new Date(), reviewedBy: reviewer }).where(and(eq(mediaAssets.productId, id),sql`status <> 'archived'`));
    return true;
  });
}

const restorableStatuses = ['discovered','rule_rejected','visual_duped','compliance_blocked','sourcing',
  'sourced','evaluated','approved','rejected','imaging','ready'] as const;
const rejectedStatuses = sql`status IN ('rule_rejected','compliance_blocked','visual_duped','rejected')`;

// 归档只切换商品状态并在 metrics 记录原状态；报价、评估、图片、向量和费用台账全部保留。
export async function archiveProduct(store: Database, id: bigint, reason?: string) {
  if (reason !== undefined && typeof reason !== 'string') throw new LoopError('归档原因文本无效');
  const trimmed = typeof reason === 'string' ? reason.trim() : '';
  if (trimmed.includes('\0')) throw new LoopError('归档原因文本无效');
  const archiveReason = trimmed.slice(0, 200);
  const found = await store.db.transaction(async tx => {
    const [row] = await tx.select({ id: products.id, status: products.status }).from(products)
      .where(eq(products.id, id)).for('update');
    if (!row) return false;
    // 重复归档保持幂等：不改写 archivedFromStatus、archivedAt 与归档原因。
    if (row.status === 'archived') return true;
    const at = new Date();
    await tx.update(products).set({
      status: 'archived', manualOverride: true, archivedAt: at,
      metrics: sql`metrics || ${JSON.stringify({ archivedFromStatus: row.status, archivedAt: at.toISOString(),
        ...(archiveReason ? { archiveReason } : {}) })}::jsonb`,
      updatedAt: at,
    }).where(eq(products.id, id));
    return true;
  });
  if (!found) return null;
  return await productDetail(store, id) ?? null;
}

export async function unarchiveProduct(store: Database, id: bigint) {
  const found = await store.db.transaction(async tx => {
    const [row] = await tx.select({ id: products.id, status: products.status, metrics: products.metrics })
      .from(products).where(eq(products.id, id)).for('update');
    if (!row) return false;
    if (row.status !== 'archived') return true;
    const meta = (row.metrics ?? {}) as Record<string, unknown>;
    const previous = typeof meta.archivedFromStatus === 'string' ? meta.archivedFromStatus : '';
    const status = (restorableStatuses as readonly string[]).includes(previous) ? previous : 'discovered';
    await tx.update(products).set({
      status: status as typeof products.$inferSelect['status'],
      archivedAt: null,
      metrics: sql`metrics - 'archivedFromStatus' - 'archivedAt' - 'archiveReason'`,
      updatedAt: new Date(),
    }).where(eq(products.id, id));
    return true;
  });
  if (!found) return null;
  return await productDetail(store, id) ?? null;
}

export interface ArchiveBatchInput { ids?: unknown; filter?: unknown }
// 批量归档在单个事务内完成，逐条保留各自原状态，已归档商品不会重复改写。
export async function archiveProductsBatch(store: Database, input: ArchiveBatchInput) {
  const hasIds = input.ids !== undefined && input.ids !== null;
  const hasFilter = input.filter !== undefined && input.filter !== null;
  if (hasIds && hasFilter) throw new LoopError('请只提交 ids 或 filter 其中一种归档条件');
  let ids: bigint[] = [];
  let rejectedOnly = false;
  if (hasIds) {
    if (!Array.isArray(input.ids) || !input.ids.length || input.ids.length > 200)
      throw new LoopError('请选择 1 到 200 个要归档的商品');
    for (const value of input.ids) {
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0)
        throw new LoopError('商品编号须为正整数');
      ids.push(BigInt(value));
    }
    ids = [...new Set(ids)];
  } else if (hasFilter) {
    if (input.filter !== 'rejected') throw new LoopError('归档范围无效，只能归档已驳回商品');
    rejectedOnly = true;
  } else {
    throw new LoopError('请选择要归档的商品或归档范围');
  }
  const archived = await store.db.transaction(async tx => {
    const targets = rejectedOnly
      ? (await tx.select({ id: products.id }).from(products).where(rejectedStatuses).for('update')).map(row => row.id)
      : (await tx.select({ id: products.id, status: products.status }).from(products)
          .where(inArray(products.id, ids)).for('update')).filter(row => row.status !== 'archived').map(row => row.id);
    if (!targets.length) return [] as number[];
    const at = new Date();
    const rows = await tx.update(products).set({
      status: 'archived', manualOverride: true, archivedAt: at,
      metrics: sql`metrics || jsonb_build_object('archivedFromStatus', status, 'archivedAt', ${at.toISOString()}::text)`,
      updatedAt: at,
    }).where(and(inArray(products.id, targets), sql`status <> 'archived'`)).returning({ id: products.id });
    return rows.map(row => Number(row.id));
  });
  return { archived: archived.length, ids: archived };
}

// 列表页统计归档数量，可按站点和环境过滤；未指定时沿用越南站默认。
export async function archivedProductCount(store: Database, siteCode?: string, env?: string) {
  const site = siteCode?.trim() || 'VN';
  if (env !== undefined && env !== '' && env !== 'live' && env !== 'sandbox') {
    throw new LoopError('数据环境筛选无效');
  }
  const rows = await listProducts(store, { status: 'archived', siteCode: site, env, includeArchived: true });
  return rows.length;
}

type Transaction = Parameters<Parameters<Database['db']['transaction']>[0]>[0];
async function saveEvaluation(tx: Transaction, productId: bigint, price: number, e: ProfitEvaluation,
    quoteId?: bigint, fxRateId?: bigint, siteCode = 'VN', currency?: string) {
  const site = getSiteConfig(siteCode);
  // The product row lock above serializes version allocation for this evaluation line.
  const version = sql`(SELECT coalesce(max(version),0)+1 FROM profit_evaluations
    WHERE product_id=${productId} AND sku_id IS NULL AND platform='manual_export'
      AND site_code=${site.code} AND order_channel='self_operated')`;
  const [evaluation] = await tx.insert(profitEvaluations).values({
    productId, version, quoteId, platform: 'manual_export', siteCode: site.code, salePrice: String(price), currency: currency ?? site.currency,
    lengthCm: e.inputSnapshot.parcel.lengthCm, widthCm: e.inputSnapshot.parcel.widthCm,
    heightCm: e.inputSnapshot.parcel.heightCm, volumetricDivisor: e.inputSnapshot.parcel.volumetricDivisor,
    weightRounding: e.inputSnapshot.parcel.weightRounding, merchantDiscount: e.inputSnapshot.merchantDiscount,
    fxRateId, fxToCny: e.inputSnapshot.fxToCny, grossWeightKg: e.grossWeightKg,
    volumetricWeightKg: Number(e.volumetricWeightKg) > 0 ? e.volumetricWeightKg : null,
    chargeableWeightKg: e.chargeableWeightKg,
    landedCostCny: e.landedCostCny, netProfitCny: e.netProfitCny,
    netMarginRate: Number.isFinite(Number(e.netMarginRate))
      ? Math.max(-99.999999, Math.min(99.999999, Number(e.netMarginRate))).toFixed(6)
      : null,
    gateResult: e.gateResult, gateReasons: e.gateReasons, inputSnapshot: e.inputSnapshot, stressResults: e.stressResults,
    feeBreakdown: e,
  }).returning({ id: profitEvaluations.id });
  if (e.fees.length) await tx.insert(profitEvaluationRules).values(e.fees.map(fee => ({
    evaluationId: evaluation!.id, feeRuleId: BigInt(fee.ruleId), appliedAmount: fee.amountCny,
  })));
}

// Keep the onboarding examples current as the operator verifies the initial tariffs.
// Real products and approved decisions require an explicit rerun and fresh review.
export async function refreshDemoFees(store: Database) {
  const pipeline = pipelineStore(store);
  const ready = (await Promise.all(ENABLED_SITE_CODES.map(siteCode => listProducts(store, { status: 'ready', siteCode })))).flat();
  for (const row of ready) {
    if (!/^[A-Z]{2}-DEMO-/.test(row.sourceProductId) || !row.coverUrl?.startsWith('/api/mock-assets/')) continue;
    const productId = BigInt(row.id);
    const item = await productDetail(store, productId);
    if (!item?.evaluation || !item.quotes[0]?.sandbox || !await pipeline.rulesChanged(item)) continue;
    const input = item.evaluation.inputSnapshot;
    const rules = await pipeline.rules({rate:input.fxToCny, verified:false, source:'mock'}, item.categoryPath ?? '', item.siteCode);
    const e = evaluateProfit({...input,rules:sandboxRules(rules)});
    const evaluationId = BigInt(item.evaluation.id);
    await store.db.transaction(async tx => {
      const [locked] = await tx.select().from(products).where(eq(products.id,productId)).for('update');
      if (locked?.status !== 'ready' || locked.updatedAt.getTime() !== item.updatedAt.getTime()) return;
      const [old] = await tx.select().from(profitEvaluations).where(eq(profitEvaluations.id,evaluationId));
      if (!old?.fxRateId || !old.quoteId) return;
      await saveEvaluation(tx, productId, item.price, e, old.quoteId, old.fxRateId, item.siteCode, item.currency);
      const summary = {gateResult:e.gateResult, netProfitCny:e.netProfitCny, netMarginRate:e.netMarginRate,
        ...profitConfidence({ gateResult: e.gateResult, blockingReasons: e.blockingReasons, riskFlags: item.riskFlags }) };
      await tx.update(products).set({status:e.gateResult==='block'?'rule_rejected':'ready',
        metrics:sql`metrics || ${JSON.stringify(summary)}::jsonb`, updatedAt:new Date()}).where(eq(products.id, productId));
    });
  }
}

export function checkManualProduct(item: typeof products.$inferSelect) {
  if (item.status === 'archived') throw new LoopError('已归档商品请先恢复后再审批', 409);
  if (!isEnabledSite(item.sourceSiteCode)) throw new LoopError('仅支持已启用站点的商品', 409);
  const site = getSiteConfig(item.sourceSiteCode);
  const priceText = item.price == null ? '' : String(item.price);
  const validPrice = site.decimals === 0
    ? Number.isSafeInteger(Number(priceText)) && Number(priceText) > 0
    : /^\d{1,12}(?:\.\d{1,2})?$/.test(priceText) && Number(priceText) > 0;
  if (item.currency !== site.currency || !validPrice)
    throw new LoopError(site.code === 'VN' ? '仅支持按越南盾整数定价的越南站商品'
      : '仅支持按' + site.currencyName + '定价的' + site.name + '商品', 409);
  if (/^[A-Z]{2}-DEMO-/.test(item.sourceProductId) || (item.metrics as { triggerMode?: string }).triggerMode === 'sandbox')
    throw new LoopError('演示商品不能使用正式报价或汇率', 409);
  if (complianceBlocked(item)) throw new LoopError('商品未通过合规或图片检查，请先核对后重新选品', 409);
  if (item.riskFlags.includes('source_unmatched')) throw new LoopError('货源尚未确认同款，请先核对', 409);
  if (!['discovered','sourced','rule_rejected','evaluated','ready'].includes(item.status))
    throw new LoopError('当前状态不能改报价或重算利润', 409);
}

// Lock before reading the quote and assigning a version, including for simultaneous manual edits.
export async function evaluateProduct(store: Database, id: bigint) {
  await store.db.transaction(async tx => {
    const [item] = await tx.select().from(products).where(eq(products.id, id)).for('update');
    if (!item) throw new LoopError('未找到商品', 404);
    checkManualProduct(item);
    const rows = await tx.select().from(supplierQuotes).where(and(eq(supplierQuotes.productId, id),
      isNull(supplierQuotes.archivedAt)));
    const primary = rows.find(row => row.isPrimary);
    if (!primary) throw new LoopError('请先录入并选定主报价', 409);
    if (rows.some(row => (row.rawPayload as Quote | null)?.sandbox)) throw new LoopError('不能使用演示报价算账', 409);
    const quote = quoteView(primary);
    if (!usablePrimary(quote)) throw new LoopError('请先核对主报价是否同款', 409);
    const site = getSiteConfig(item.sourceSiteCode);
    const [rate] = await tx.select().from(fxRates).where(sql`base_currency=${site.currency} AND quote_currency='CNY'
      AND source IN ('manual','fx_auto')
      AND as_of BETWEEN (now() AT TIME ZONE 'UTC')::date - ${FX_FRESHNESS_DAYS}::int
        AND (now() AT TIME ZONE 'UTC')::date`)
      .orderBy(desc(fxRates.asOf)).limit(1);
    if (!rate) {
      const summary = { gateResult: null, profitConfidence: 'needs_data', missingDataReasons: ['missing_fx'] };
      await tx.update(products).set({
        riskFlags: sql`array_append(array_remove(risk_flags, 'missing_fx'), 'missing_fx')`,
        metrics: sql`metrics || ${JSON.stringify(summary)}::jsonb`, updatedAt: new Date(),
      }).where(eq(products.id, id));
      return;
    }
    const fx: Fx = { rate: rate.rate, source: rate.source, verified: isVerifiedFx({ source: rate.source }) };
    const rules = await readFeeRules(tx, fx, item.categoryPath ?? '', site.code);
    const price = Number(item.price);
    let evaluation: ProfitEvaluation;
    try {
      evaluation = evaluateQuote(price, quote, fx, rules, site.code);
    } catch (error) {
      if (error instanceof RangeError || error instanceof TypeError)
        throw new LoopError('报价或费率不完整，请核对价格、运费、重量和尺寸', 409);
      throw error;
    }
    if ([evaluation.landedCostCny, evaluation.netProfitCny, ...evaluation.fees.map(f => f.amountCny)]
      .some(value => Math.abs(Number(value)) >= 1e10) || Number(evaluation.chargeableWeightKg) >= 1e7)
      throw new LoopError('金额或计费重量过大，请核对单位', 409);
    const riskFlags = item.riskFlags.filter(flag => flag !== 'missing_fx');
    const confidence = profitConfidence({ gateResult: evaluation.gateResult,
      blockingReasons: evaluation.blockingReasons, riskFlags });
    const status = evaluation.gateResult === 'block' ? 'rule_rejected' : item.status === 'ready' ? 'ready' : 'evaluated';
    await saveEvaluation(tx, id, price, evaluation, primary.id, rate.id, site.code, site.currency);
    const summary = { gateResult: evaluation.gateResult, netProfitCny: evaluation.netProfitCny,
      netMarginRate: evaluation.netMarginRate, quoteCount: rows.length,
      primaryPriceCny: quote.unitPriceCny, fxSource: fx.source, ...confidence };
    await tx.update(products).set({ status, riskFlags, metrics: sql`metrics || ${JSON.stringify(summary)}::jsonb`,
      updatedAt: new Date() }).where(eq(products.id, id));
  });
  return productDetail(store, id);
}
