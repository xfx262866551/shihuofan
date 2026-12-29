import { ManualExportAdapter, type ExportEvaluation, type ListingDraft } from '@selection/adapters';

export * from './queue.js';
export * from './reconciler.js';

export function exportListing(evaluation: ExportEvaluation, draft: ListingDraft) {
  return new ManualExportAdapter(evaluation).exportPack(draft);
}

import { DEFAULT_SITE_CODE, executePipeline, getSiteConfig, InvalidKeywordError, isEnabledSite, normalizeSelectionKeyword, type PipelineRunView, type ProfitEvaluation, type RunParams } from '@selection/core';
import { clientConfig, pipelineStore, type Database, type productDetail } from '@selection/db';
import { assertMediaDiskWatermark, registry } from '@selection/providers';

export type SelectionJob = Partial<RunParams> & { signal?: AbortSignal };

export const MAX_PRODUCTS = 100;
export class InvalidJob extends Error {
  constructor(message = '选品参数无效') { super(message); }
}
export function validBudget(value: unknown): value is number {
  return typeof value === 'number' && /^\d{1,10}(\.\d{1,4})?$/.test(String(value));
}

// BullMQ can deliver job.data to this same handler. PGlite has one writer per directory.
export function createWorker(store: Database) {
  let tail = Promise.resolve();
  function enqueue<T>(fn: () => Promise<T>) {
    const result = tail.then(fn);
    tail = result.then(() => {}, () => {});
    return result;
  }
  return {
    drain: () => tail,
    setLimit: (limit: number) => enqueue(() => store.setLimit(limit)),
    run: (job: SelectionJob, progress?: (run: PipelineRunView) => void) => enqueue(async () => {
      const assertNotAborted = () => {
        if (job.signal?.aborted) throw job.signal.reason ?? new Error('lease_lost');
      };
      assertNotAborted();
      // Fail fast before heavy media work fills the PG/media volume.
      assertMediaDiskWatermark();
      const { siteCode = 'VN', maxProducts = 10, triggerMode = 'auto', dailyBudgetCny } = job;
      if (!isEnabledSite(siteCode) || !['auto','sandbox'].includes(triggerMode) ||
        dailyBudgetCny !== undefined && !validBudget(dailyBudgetCny)) {
        throw new InvalidJob();
      }
      if (!Number.isInteger(maxProducts) || maxProducts < 1) throw new InvalidJob();
      if (maxProducts > MAX_PRODUCTS) throw new InvalidJob('每轮最多选 100 个商品');
      let keyword: string | undefined;
      try { keyword = normalizeSelectionKeyword(job.keyword); } catch (error) {
        if (error instanceof InvalidKeywordError) throw new InvalidJob(error.message);
        throw error;
      }
      const configs = await store.configs();
      const formal = triggerMode === 'auto' && (job.triggerMode === 'auto' || configs.some(r => r.mode === 'live' && r.enabled));
      const { services } = registry(configs.map(row => clientConfig(row, store.vault, triggerMode === 'sandbox')), undefined, formal);
      // 演示跑只读取配置，不调用 policy()，避免清理写操作回收正式预占记录。
      let limit = 0;
      if (triggerMode !== 'sandbox') {
        const policy = await store.policy();
        services.dayLimitCny = policy.dailyLimitCny;
        limit = Math.min(policy.dailyLimitCny, dailyBudgetCny ?? policy.dailyLimitCny);
      }
      assertNotAborted();
      return executePipeline({ siteCode: isEnabledSite(siteCode) ? siteCode : DEFAULT_SITE_CODE, maxProducts, triggerMode, dailyBudgetCny: limit,
        ...(keyword !== undefined ? { keyword } : {}) },
        services, pipelineStore(store), progress);
    }),
  };
}

type ProductItem = NonNullable<Awaited<ReturnType<typeof productDetail>>>;
export function manualPack(item: ProductItem, options: {
  profit?: ProfitEvaluation;
  feeUnverified?: boolean;
  feeTier?: 'non_mall' | 'mall';
} = {}) {
  if (!item.evaluation || item.status !== 'approved' || !item.titleVi || !item.descriptionVi) return;
  const { id: evaluationId, inputSnapshot: { parcel } } = item.evaluation;
  const feeUnverified = options.feeUnverified ?? options.profit?.feeUnverified ?? item.evaluation.feeUnverified ?? false;
  const feeTier = options.feeTier ?? options.profit?.feeTier ?? item.evaluation.feeTier ?? 'non_mall';
  const profit = { ...(options.profit ?? item.evaluation), feeTier,
    feeUnverified, fee_unverified: feeUnverified, hasUnverifiedRules: feeUnverified,
    feeVerified: !feeUnverified, feeWarning: feeUnverified ? '费率待核实' : null,
    warnings: feeUnverified ? ['费率待核实'] : [] } as ProfitEvaluation;
  const productId = item.id;
  const site = getSiteConfig(item.siteCode || 'VN');
  return exportListing({ productId, evaluationId, siteCode: site.code, profit }, {
    productId, evaluationId, siteCode: site.code, locale: site.locale, title: item.titleVi, description: item.descriptionVi,
    categoryId: item.categoryPath ?? '', attributes: { score: item.score },
    weightKg: Number(item.evaluation.grossWeightKg), lengthCm: Number(parcel.lengthCm),
    widthCm: Number(parcel.widthCm), heightCm: Number(parcel.heightCm),
    skus: [{ skuCode: site.code + '-' + productId, specSignature: 'default', stock: 0, price: item.price,
      currency: site.currency,
      imagePaths: item.mediaAssets.filter(a => a.assetKind !== 'stitched_review')
        .map(a => a.storageUrl).filter((url): url is string => !!url) }],
  });
}
