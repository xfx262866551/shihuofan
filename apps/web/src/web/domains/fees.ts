import { sequence } from '../core/requests.js';
import { api } from '../api.js';
import { errMessage, handleNetworkFailure, noteSuccess, toast, isCancelled, handleError } from '../core/feedback.js';
import { focusByKey, render } from '../core/shell.js';
import { isRecord, pick } from '../format.js';
import { normalizeFeeImport, normalizeFeeList, normalizeFeeRule } from '../normalize.js';
import { currentSite, feesBusy, canManageProviders, createFeeFormDraft, feeDraftFor, state } from '../store.js';
import type { FeeDraft, FeeRuleView } from '../types.js';
import { FEE_CSV_HEADER } from '../view-fees.js';
import { loadOnboarding } from './onboarding.js';

export async function loadFees(manual = false): Promise<void> {
  if (state.fees.loading || state.fees.savingFx || state.fees.refreshingFx) return;
  if (state.connection === 'offline') {
    if (manual) toast('error', '连不上后台，读不到平台费率与运费');
    return;
  }
  if (manual) state.fees.nudgeRun = false;
  state.fees.loading = true;
  state.fees.error = '';
  render();
  const generation = sequence.site;
  try {
    const json = await api.listFees(state.fees.listingTier);
    if (generation !== sequence.site) return;
    noteSuccess();
    const { items, fxRates } = normalizeFeeList(json);
    state.fees.items = items.filter(matchesFeeFilter);
    state.fees.fxRates = fxRates.filter(rate => rate.baseCurrency === currentSite().currency && rate.quoteCurrency === 'CNY');
    state.fees.loaded = true;
    if (state.fees.editingId !== null && !items.some((item) => item.id === state.fees.editingId)) {
      state.fees.editingId = null;
    }
  } catch (err) {
    if (generation !== sequence.site || isCancelled(err)) return;
    state.fees.error = errMessage(err);
    handleNetworkFailure(err);
    if (state.fees.items.length > 0) toast('error', '刷新平台费率与运费失败：' + errMessage(err));
  } finally {
    if (generation === sequence.site) {
      state.fees.loading = false;
      render();
    }
  }
}

// Fee rule cards

export function findFee(id: string | number): FeeRuleView | undefined {
  const numeric = typeof id === 'number' ? id : Number(id);
  if (!Number.isFinite(numeric)) return undefined;
  return state.fees.items.find((item) => item.id === numeric);
}

function matchesFeeFilter(item: FeeRuleView): boolean {
  return item.siteCode === state.activeSite && (state.fees.listingTier === 'all' || item.listingTier === state.fees.listingTier);
}

function replaceFee(updated: FeeRuleView): void {
  if (!matchesFeeFilter(updated)) return;
  const idx = state.fees.items.findIndex((item) => item.id === updated.id);
  if (idx >= 0) state.fees.items[idx] = updated;
  else state.fees.items.push(updated);
}

export function openFeeEdit(id: string): void {
  const fee = findFee(id);
  if (!fee) return;
  state.fees.editingId = fee.id;
  state.fees.drafts[String(fee.id)] = feeDraftFor(fee);
  render();
}

export function cancelFeeEdit(): void {
  if (state.fees.editingId !== null) delete state.fees.drafts[String(state.fees.editingId)];
  state.fees.editingId = null;
  render();
}

export async function toggleFeeVerified(id: string): Promise<void> {
  const fee = findFee(id);
  const key = String(fee?.id ?? id);
  if (!fee || state.fees.busy[key]) return;
  const next = fee.verifiedStatus === 'verified' ? 'unverified' : 'verified';
  state.fees.busy[key] = 'toggling';
  render();
  const generation = sequence.site;
  try {
    const json = await api.updateFee(fee.id, { verifiedStatus: next });
    if (generation !== sequence.site) return;
    noteSuccess();
    const itemRaw = isRecord(json) ? pick(json, 'item') : undefined;
    const updated = isRecord(itemRaw) ? normalizeFeeRule(itemRaw) : { ...fee, verifiedStatus: next };
    replaceFee(updated);
    toast('success', '第 ' + updated.id + ' 条已标记为' + (next === 'verified' ? '已核实' : '估算值（待核实）'));
    state.fees.nudgeRun = true;
    void loadOnboarding();
  } catch (err) {
    if (generation !== sequence.site) return;
    handleError(err, '改核实状态失败');
  } finally {
    if (generation === sequence.site) {
      delete state.fees.busy[key];
      render();
    }
  }
}

function feePricing(type: string, draft: FeeDraft, params: Record<string, unknown> = {}) {
  if (type === 'shipping_rate_card') {
    const perKgCny = Number(draft.perKgCny);
    if (!draft.perKgCny.trim() || !Number.isFinite(perKgCny) || perKgCny < 0) {
      toast('error', '请填写每公斤运费，金额不能小于 0');
      return null;
    }
    const next: Record<string, unknown> = { ...params, perKgCny };
    delete next.per_kg_cny;
    return { rate: '', currency: 'CNY', params: next };
  }
  const pct = draft.rate.trim();
  if (pct && (!Number.isFinite(Number(pct)) || Number(pct) < 0 || Number(pct) > 100)) {
    toast('error', '费率要填 0 到 100 之间的数字，例如 5 表示 5%');
    return null;
  }
  const rate = pct ? (Number(pct) / 100).toFixed(10).replace(/\.?0+$/, '') : '';
  return { rate };
}

export async function saveFeeEdit(id: string): Promise<void> {
  const fee = findFee(id);
  const key = String(fee?.id ?? id);
  if (!fee || state.fees.busy[key]) return;
  const draft = state.fees.drafts[key];
  if (!draft) return;
  const pricing = feePricing(fee.ruleType, draft, fee.params);
  if (!pricing) return;
  const fixedAmount = draft.fixedAmount.trim();
  const sourceNote = draft.sourceNote.trim();
  state.fees.busy[key] = 'saving';
  render();
  const generation = sequence.site;
  try {
    const json = await api.updateFee(fee.id, { ...pricing, fixedAmount, sourceNote });
    if (generation !== sequence.site) return;
    noteSuccess();
    const itemRaw = isRecord(json) ? pick(json, 'item') : undefined;
    const updated = isRecord(itemRaw)
      ? normalizeFeeRule(itemRaw)
      : { ...fee, ...pricing, rate: pricing.rate || null, fixedAmount: fixedAmount || null, sourceNote: sourceNote || null };
    replaceFee(updated);
    delete state.fees.drafts[key];
    state.fees.editingId = null;
    toast('success', '第 ' + updated.id + ' 条已保存');
    state.fees.nudgeRun = true;
    void loadOnboarding();
  } catch (err) {
    if (generation !== sequence.site) return;
    handleError(err, '保存费率失败');
  } finally {
    if (generation === sequence.site) {
      delete state.fees.busy[key];
      render();
    }
  }
}

export async function submitFeeCreate(): Promise<void> {
  if (state.fees.formSubmitting) return;
  const form = state.fees.form;
  state.fees.formError = '';
  const siteCode = state.activeSite;
  const effectiveFrom = form.effectiveFrom.trim();
  if (!effectiveFrom) {
    state.fees.formError = '请填写生效开始日期';
    toast('error', state.fees.formError);
    render();
    return;
  }
  const pricing = feePricing(form.ruleType, form);
  if (!pricing) return;
  const body: Record<string, unknown> = {
    platform: form.platform,
    siteCode,
    ruleType: form.ruleType,
    categoryScope: form.categoryScope.trim(),
    listingTier: form.listingTier.trim(),
    ...pricing,
    fixedAmount: form.fixedAmount.trim(),
    thresholdAmount: form.thresholdAmount.trim(),
    currency: pricing.currency ?? form.currency.trim().toUpperCase(),
    weightBandMinG: form.weightBandMinG.trim(),
    weightBandMaxG: form.weightBandMaxG.trim(),
    effectiveFrom,
    effectiveTo: form.effectiveTo.trim(),
    verifiedStatus: form.verifiedStatus || 'unverified',
    sourceNote: form.sourceNote.trim(),
    updatedBy: form.updatedBy.trim(),
  };
  state.fees.formSubmitting = true;
  render();
  const generation = sequence.site;
  try {
    const json = await api.createFee(body);
    if (generation !== sequence.site) return;
    noteSuccess();
    const itemRaw = isRecord(json) ? pick(json, 'item') : undefined;
    if (isRecord(itemRaw)) replaceFee(normalizeFeeRule(itemRaw));
    state.fees.form = createFeeFormDraft();
    state.fees.loaded = true;
    toast('success', '已添加一条费率');
    state.fees.nudgeRun = true;
    void loadOnboarding();
    state.fees.formSubmitting = false;
    render();
    void loadFees(false);
  } catch (err) {
    if (generation !== sequence.site) return;
    state.fees.formSubmitting = false;
    if (!isCancelled(err)) state.fees.formError = errMessage(err);
    handleError(err, '添加费率失败');
    render();
  }
}

export async function refreshFx(form?: HTMLFormElement): Promise<void> {
  const fees = state.fees;
  if (!canManageProviders() || feesBusy()) return;
  const { rate, asOf } = fees.fxDraft;
  if (form) {
    if (!/^\d{1,10}(?:\.\d{1,10})?$/.test(rate) || Number(rate) <= 0) {
      toast('error', '请输入大于零的汇率，整数和小数部分各不超过 10 位。');
      focusByKey('fx-rate');
      return;
    }
    if (!form.checkValidity()) {
      toast('error', '请填完整的生效日期，或留空使用今天的日期。');
      focusByKey('fx-date');
      return;
    }
    fees.savingFx = true;
  } else fees.refreshingFx = true;
  render();
  try {
    if (form) await api.saveManualFxRate(state.activeSite, rate, asOf || undefined);
    else await api.refreshFx();
  } catch (err) {
    if (fees === state.fees) handleError(err, form ? '汇率未保存' : '汇率未更新');
    fees.savingFx = fees.refreshingFx = false;
    if (fees === state.fees) render();
    return;
  }
  if (fees !== state.fees) return;
  fees.savingFx = fees.refreshingFx = false;
  if (form) fees.fxDraft = { rate: '', asOf: '' };
  toast('success', currentSite().currencyName + (form ? '汇率已保存并标记为已核实' : '汇率已更新'));
  await Promise.all([loadFees(), loadOnboarding()]);
}

// The import endpoint takes its site from column two, even when the URL includes a site.
// Inspect complete CSV cells so commas and line breaks in quoted notes never mask a row.
function matchesFeeSite(csv: string): boolean {
  const input = csv.replace(/^\uFEFF/, '');
  const cell = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r\n?|\n|$)/y;
  let row = 0, column = 0;
  while (cell.lastIndex < input.length) {
    const part = cell.exec(input);
    if (!part) return false;
    if (row > 0 && column === 1 && (part[1] ?? part[2] ?? '').trim() !== state.activeSite) return false;
    if (part[3] === ',') column++;
    else { row++; column = 0; }
  }
  return true;
}

export async function submitFeeImport(): Promise<void> {
  if (state.fees.importSubmitting) return;
  const csv = state.fees.importCsv;
  state.fees.importError = '';
  if (!csv.trim()) {
    state.fees.importError = '请粘贴表格内容或选择文件';
    toast('error', state.fees.importError);
    render();
    return;
  }
  if (!matchesFeeSite(csv)) {
    state.fees.importError = '请按本站模板填写，第二列须与' + currentSite().name + '一致。不同站点请分开导入。';
    render();
    return;
  }
  state.fees.importSubmitting = true;
  state.fees.importResult = null;
  render();
  const generation = sequence.site;
  try {
    const json = await api.importFees(csv, state.fees.importUpdatedBy);
    if (generation !== sequence.site) return;
    noteSuccess();
    const result = normalizeFeeImport(json);
    state.fees.importResult = result;
    state.fees.loaded = true;
    toast('success', '导入完成：成功 ' + result.imported + ' 条，跳过 ' + result.skipped + ' 条');
    if (result.imported > 0) state.fees.nudgeRun = true;
    void loadOnboarding();
    state.fees.importSubmitting = false;
    render();
    void loadFees(false);
  } catch (err) {
    if (generation !== sequence.site) return;
    state.fees.importSubmitting = false;
    if (!isCancelled(err)) state.fees.importError = errMessage(err);
    handleError(err, '批量导入失败');
    render();
  }
}

export function downloadFeeTemplate(): void {
  // The CSV importer accepts exactly 15 columns. Only the fee form can save perKgCny.
  const example = [
    'tiktok_shop', state.activeSite, 'shipping_rate_card', '', 'non_mall', '', '', '', 'CNY', '', '',
    createFeeFormDraft().effectiveFrom, '', 'unverified', '示例：' + currentSite().name + '普通店跨境运费每公斤 16 元，导入后请在费率页填写每公斤运费',
  ].join(',');
  const blob = new Blob(['\uFEFF', FEE_CSV_HEADER, '\r\n', example, '\r\n'], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'fee-rules-template.csv';
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 5000);
  toast('success', '模板已开始下载，导入前请替换或删除第二行示例。');
}
