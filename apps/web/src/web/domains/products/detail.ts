import { advanceEpoch, sequence } from '../../core/requests.js';
import { ApiError, api } from '../../api.js';
import { errMessage, handleNetworkFailure, noteSuccess, toast, isCancelled, handleError } from '../../core/feedback.js';
import { focusByKey, render } from '../../core/shell.js';
import { asString, isRecord } from '../../format.js';
import { normalizeProductDetail, normalizeFees, shopBlockers } from '../../normalize.js';
import { fieldValue, setFormBusy } from '../../shared/ui/forms.js';
import { activeShops, freshDetail, shopTarget, canOperate, canOverride, productAllows, canPublishProduct, regenerationBlocker, reviewChecks, resetManualRun, state } from '../../store.js';
import type { FeeInfo, ManualQuote } from '../../types.js';
import { ExportState } from './export-state.js';
import { loadOnboarding } from '../onboarding.js';
import { loadShops } from '../shops.js';
import { loadProducts } from './pool.js';
import { cancelShopEvaluation, refreshShopEvaluation } from './shop-evaluation.js';

export function switchTargetShop(shopId: number | null) {
  const d = state.detail;
  if (d.targetId === shopId || d.submitting || d.loading) return;
  advanceEpoch('shop');
  resetManualRun();
  d.download = new ExportState();
  d.targetId = shopId;
  d.conflicts = [];
  if (d.id && (d.check === undefined || d.jobs === undefined)) void loadPrechecks(d.id);
  void refreshShopEvaluation();
  render({ focusKey: 'target-shop' });
}

async function loadPrechecks(id: string, refreshJobsOnly = false): Promise<void> {
  const d = state.detail;
  const seq = ++sequence.checks;
  if (!refreshJobsOnly) {
    delete d.check;
    delete d.jobs;
  }
  const current = () => seq === sequence.checks && d === state.detail && d.id === id;
  async function shipping() {
    try {
      const { check } = await api.shippingCheck(id);
      if (current()) d.check = check;
    } catch (err) {
      if (isCancelled(err)) return;
      if (current()) d.check = null;
    }
    if (current() && d.data) render();
  }
  if (!refreshJobsOnly) void shipping();
  try {
    const { items } = await api.listPublishJobs(id);
    if (!current()) return;
    const jobs = items.filter(job => job.mode === 'sandbox' && String(job.productId) === id);
    const latest = refreshJobsOnly && d.jobs?.[0];
    if (latest && !jobs.some(job => job.id === latest.id)) jobs.unshift(latest);
    d.jobs = jobs;
  } catch (err) {
    if (!current() || isCancelled(err)) return;
    if (refreshJobsOnly) toast('info', '已保留本次结果，历史记录请刷新详情后查看。');
    else d.jobs = null;
  }
  if (d.data) render();
}

export const quoteRequired: Record<string, string> = {
  offer: '请填写 1688 链接或商品编号', supplierName: '请填写供应商名称',
  unitPriceCny: '请填写采购单价', declaredWeightKg: '请填写商品重量（公斤）',
};

function quoteInput(form: HTMLFormElement): ManualQuote | null {
  const fields = new FormData(form);
  for (const [field, message] of Object.entries(quoteRequired)) {
    if (!fieldValue(fields, field)) { toast('error', message); return null; }
  }
  const offer = fieldValue(fields, 'offer');
  const byId = /^\d+$/.test(offer);
  if (!byId && !/^https:\/\/detail\.1688\.com\/offer\/\d+\.html(?:[?#].*)?$/i.test(offer)) {
    toast('error', '请填数字货号，或粘贴 1688 商品详情页的完整链接。');
    return null;
  }
  const body: ManualQuote = {
    ...(byId ? { offerId: offer } : { detailUrl: offer.split(/[?#]/)[0]! }),
    unitPriceCny: Number(fields.get('unitPriceCny')), isPrimary: fields.has('isPrimary'),
  };
  for (const name of ['supplierName', 'spec', 'title'] as const) {
    const value = fieldValue(fields, name);
    if (value) body[name] = value;
  }
  for (const name of ['domesticShippingCny', 'declaredWeightKg', 'moq', 'lengthCm', 'widthCm', 'heightCm'] as const) {
    if (fieldValue(fields, name)) body[name] = Number(fields.get(name));
  }
  return body;
}

// Sandbox runs also write listing records. Keep their risk check but label them as simulations.
export function rememberDistribution(shopId: number, simulated: boolean): void {
  const data = state.detail.data;
  const shop = activeShops().find(item => item.id === shopId);
  if (!data || !shop) return;
  const records = data.shopDistributions;
  if (records.some(row => row.shopAccountId === shopId && row.status === 'listed')) return;
  data.shopDistributions = [...records.filter(row => row.shopAccountId !== shopId), {
    shopAccountId: shopId, shopName: shop.shopName ?? '', listingTier: shop.listingTier,
    status: simulated ? 'listed' : 'exported', simulated,
  }];
}

export function applyFeeWarning(result: FeeInfo): string {
  const fees = normalizeFees(result);
  const evaluation = state.detail.shopEvaluation;
  if (!fees.feeUnverified || !evaluation) return '';
  evaluation.feeUnverified = true;
  evaluation.feeWarning = fees.feeWarning || evaluation.feeWarning || null;
  evaluation.feeTier = fees.feeTier || evaluation.feeTier || null;
  return ' · 费率待核实';
}

export function handleShopBlock(err: unknown): boolean {
  const d = state.detail;
  if (!(err instanceof ApiError) || !d.shopEvaluation) return false;
  if (err.status === 422 && err.code === 'shop_bound_blocked') {
    const blockers = shopBlockers(err.payload);
    d.shopEvaluation.blockers = blockers.length ? blockers : [errMessage(err)];
    d.shopEvaluation.profitCny = d.shopEvaluation.profitMarginPct = null;
    applyFeeWarning(normalizeFees(err.payload));
  } else if (err.status === 409 && err.code === 'same_site_shop_conflict') {
    const rows = isRecord(err.payload) && Array.isArray(err.payload.conflicts) ? err.payload.conflicts : [];
    const conflicts = rows.filter(isRecord).map(row => ({
      shopAccountId: Number(row.shopAccountId), shopName: asString(row.shopName), status: asString(row.status),
      inFlight: row.inFlight === true, jobStatus: asString(row.jobStatus),
    })).filter(row => Number.isSafeInteger(row.shopAccountId) && row.shopAccountId > 0 && row.shopAccountId !== d.targetId);
    d.conflicts = conflicts.length ? conflicts : [{ shopAccountId: 0, shopName: '本站其他店铺', status: '' }];
  } else if (err.status === 400) {
    d.shopEvaluation = null;
    d.shopError = errMessage(err);
  } else return false;
  d.confirmed = false;
  document.querySelector<HTMLDetailsElement>('.export-options')?.removeAttribute('open');
  render();
  jumpToSection('target');
  if (err.status === 409) focusByKey(canOverride() ? 'cross-shop' : 'copy-shop-conflict');
  return true;
}

export async function updateProduct(action: 'manual-quote' | 'evaluate-product' | 'simulate-listing', form?: HTMLFormElement) {
  const d = state.detail;
  const id = d.id;
  if (!canOperate() || !d.open || !id || !d.data ||
      d.loading || d.submitting || d.reviewMode || d.exporting || state.products.archiving) return;
  if (action === 'simulate-listing' && !canPublishProduct(d.data)) return;
  if (action !== 'simulate-listing' && !productAllows(d.data, 'canEditQuote')) return;
  if (action === 'evaluate-product' && !d.data.quotes.some(q => q.isPrimary)) return;
  const quote = form && quoteInput(form);
  if (action === 'manual-quote' && !quote) return;
  d.submitting = true;
  if (form) setFormBusy(form, true);
  render();
  try {
    if (action === 'simulate-listing') {
      const target = shopTarget();
      if (!target) { d.submitting = false; render(); return; }
      const result = await api.simulateListing(id, target);
      if (d !== state.detail) return;
      const { job, shippingCheck, idempotentReused } = result;
      d.check = shippingCheck;
      if (job.status === 'succeeded') rememberDistribution(target.shopAccountId, true);
      d.jobs = [job, ...(d.jobs ?? []).filter(item => item.id !== job.id)];
      void loadPrechecks(id, true);
      toast('info', (idempotentReused ? '已找到相同的模拟记录，未重复提交' : '已记录模拟结果，未发布到真实店铺') + applyFeeWarning(result));
    } else {
      if (quote) await api.addQuote(id, quote);
      else await api.evaluateProduct(id);
      if (d !== state.detail) return;
      form?.remove();
      document.querySelector('.quote-trial')?.remove();
      d.submitting = false;
      d.data = null;
      toast('success', quote ? '报价已保存' : '已按主报价重算利润');
      void fetchDetail(id, quote ? 'quotes' : 'profit');
      void loadProducts();
      void loadOnboarding();
      return;
    }
    d.submitting = false;
    render();
  } catch (err) {
    if (d !== state.detail) return;
    d.submitting = false;
    if (isCancelled(err)) { render(); return; }
    if (action === 'simulate-listing' && handleShopBlock(err)) return;
    if (action === 'simulate-listing') void loadPrechecks(id);
    handleError(err, action === 'simulate-listing' ? '模拟预检未完成' : quote ? '报价未保存' : '重算利润失败');
    render();
  } finally {
    if (form) setFormBusy(form, false);
  }
}

export async function regenerateMedia(key: string, confirmedId?: string): Promise<void> {
  const d = state.detail;
  const { id, data } = d;
  const slot = data?.media.find(m => m.group === 'suite' && m.key === key);
  if (!d.open || !id || !data || !slot || regenerationBlocker(data) || slot.status === 'pending' ||
      d.loading || d.submitting || d.regenerating || d.reviewMode || d.exporting || state.products.archiving || state.modal) {
    if (confirmedId) render();
    return;
  }
  if (key === 'main' && !confirmedId) {
    state.modal = {
      kind: 'confirm', action: 'regenerate-main', productId: id, title: '重新生成主图？',
      message: '重新生成主图后，其余 5 张配图会标为待更新，需要逐一核对或重生成，确认继续吗？',
      confirmText: '确认重新生成', danger: false,
    };
    render();
    return;
  }
  if (confirmedId && confirmedId !== id) { render(); return; }
  d.regenerating = key;
  d.submitting = true;
  render();
  try {
    await api.regenerateProductMedia(id, key);
    if (state.detail !== d) return;
    d.submitting = false;
    d.checked = [];
    // Only the full detail response includes the current review and export permissions.
    await fetchDetail(id);
    if (state.detail !== d) return;
    if (d.error) {
      toast('error', '图片已重新生成，但详情读取失败，请刷新后人工核对');
    } else {
      toast('success', '图片已重新生成，请人工核对后再审批');
    }
    void loadProducts(false);
  } catch (err) {
    if (state.detail !== d || isCancelled(err)) return;
    if (err instanceof ApiError && err.status === 0) {
      toast('error', '暂时无法确认生成结果，请先刷新详情，避免重复生成。');
    } else {
      handleError(err, '图片未能重新生成');
    }
  } finally {
    if (state.detail === d) {
      d.submitting = false;
      d.regenerating = null;
      render();
    }
  }
}

export function jumpToSection(section?: string): void {
  if (section !== 'target' && section !== 'quotes' && section !== 'claims' && section !== 'profit') return;
  const target = document.getElementById('detail-' + section);
  target?.focus({ preventScroll: true });
  target?.scrollIntoView({ block: 'start' });
}

export async function fetchDetail(id: string, section?: string): Promise<void> {
  if (state.detail.submitting || state.detail.exporting) return;
  cancelShopEvaluation();
  advanceEpoch('product');
  const seq = ++sequence.detail;
  if (state.detail.id !== id) state.detail = freshDetail(id);
  state.detail.download = new ExportState();
  state.detail.loading = true;
  state.detail.shopEvaluation = null;
  state.detail.shopError = '';
  state.detail.conflicts = [];
  state.detail.confirmed = false;
  state.detail.error = '';
  void loadPrechecks(id);
  void loadShops(true);
  try {
    const json = await api.getProduct(id);
    if (seq !== sequence.detail || !state.detail.open) return;
    noteSuccess();
    const product = normalizeProductDetail(json);
    if (product.id !== id || (state.page === 'products' && product.dataEnvironment !== state.environment)) {
      throw new Error('商品信息已变化，请返回选品池重新选择。');
    }
    if (product.siteCode !== state.activeSite) throw new Error('商品与当前站点不一致，请返回选品池重新选择。');
    state.detail.data = product;
    state.detail.loading = false;
    if (!state.shops.loading) void refreshShopEvaluation();
    render({ afterRender: () => { if (state.detail.id === id) jumpToSection(section); } });
  } catch (err) {
    if (seq !== sequence.detail || !state.detail.open) return;
    if (!isCancelled(err)) state.detail.error = errMessage(err);
    // A successful POST invalidates the old images even if the refresh failed.
    if (state.detail.regenerating) state.detail.data = null;
    state.detail.shopError = '请先刷新商品详情。';
    state.detail.loading = false;
    handleNetworkFailure(err);
    render();
  }
}

export function openDetail(id: string, section?: string): void {
  state.modal = null;
  state.detail = freshDetail(id);
  void fetchDetail(id, section);
}

export function closeDetail(): void {
  advanceEpoch('product');
  cancelShopEvaluation();
  sequence.detail += 1;
  const id = state.detail.id;
  state.detail = freshDetail();
  render({ focusKey: 'product-' + id });
}

export function cancelReview(): void {
  const d = state.detail;
  if (!d.reviewMode || d.submitting) return;
  const mode = d.reviewMode;
  d.reviewMode = null;
  d.checked = [];
  d.note = '';
  render({ focusKey: 'review-' + mode });
}

export async function submitReview(): Promise<void> {
  const d = state.detail;
  if (!d.id || !d.reviewMode || d.submitting) return;
  const action = d.reviewMode;
  if (!d.data || d.loading || d.exporting || !productAllows(d.data, 'canApproveMedia')) return;
  const checks = reviewChecks(d.data);
  if (action === 'approve' && !checks.every((_, i) => d.checked[i] === true)) return;
  const summary = action === 'approve' ? '人工核对通过：' + checks.join('；') : '';
  const note = [d.note.trim(), summary].filter(Boolean).join('\n');
  if (note.length > 2000) {
    toast('error', '说明太长了，请再删掉 ' + (note.length - 2000) + ' 个字。');
    return;
  }
  d.submitting = true;
  render();
  try {
    const body: Record<string, unknown> = { action };
    if (action === 'approve' && d.data.hasFallbackImage) body.confirmFallbackImage = true;
    if (action === 'approve' && d.data.quotes.some(q => q.provider !== '演示报价')) body.confirmQuote = true;
    if (d.reviewer.trim()) body.reviewer = d.reviewer.trim();
    if (note) body.note = note;
    await api.reviewProduct(d.id, body);
    if (state.detail !== d) return;
    noteSuccess();
    d.data = null;
    state.detail.submitting = false;
    state.detail.reviewMode = null;
    state.detail.checked = [];
    state.detail.note = '';
    void fetchDetail(d.id);
    toast('success', action === 'approve' ? '已确认拍板' : '已驳回该商品');
    render();
    void loadProducts(false);
    void loadOnboarding();
  } catch (err) {
    if (state.detail !== d) return;
    state.detail.submitting = false;
    handleError(err, '提交确认结果失败');
    render();
  }
}
