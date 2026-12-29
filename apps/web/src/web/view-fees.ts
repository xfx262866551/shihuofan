// Page 5: fee rate cards, inline editing, create/import forms and FX rate reference.

import type { FeeRuleView, FxRateView } from './types.js';
import { escapeAttr, escapeHtml, fmtInt, fmtTime, displayText, catalogText } from './format.js';
import { icon, spinner } from './icons.js';
import { currencyInfo } from './sites.js';
import { currentSite, feeDraftFor, feesBusy, canManageProviders, state } from './store.js';
import { renderNextBanner } from './view-onboarding.js';

const shopType = (tier: string): string => {
  switch (tier.trim().toLowerCase()) {
    case 'non_mall': case 'standard': case 'normal': case 'regular': return '普通店';
    case 'mall': return '品牌旗舰店';
    case 'official': return '官方店';
    case 'cross_border': return '跨境店';
    case 'local': return '本土店';
    default: return '其他店铺';
  }
};

// Header required by POST /api/fees/import (matches packages/db feeFields order).
export const FEE_CSV_HEADER = 'platform,site_code,rule_type,category_scope,listing_tier,rate,fixed_amount,threshold_amount,currency,weight_band_min_g,weight_band_max_g,effective_from,effective_to,verified_status,source_note';

const RULE_TYPE_LABELS: Record<string, string> = {
  commission: '平台抽成',
  transaction_fee: '支付手续费',
  fixed_fee_low_price: '低价固定费',
  free_shipping_threshold: '免运门槛（暂未参与自动算账）',
  min_listing_price: '最低上架价（暂未参与自动算账）',
  shipping_rate_card: '跨境运费表',
  fx_loss: '汇损',
  other: '其他（暂未参与自动算账）',
};

const RULE_TYPE_OPTIONS = Object.entries(RULE_TYPE_LABELS).map(([value, label]) => ({ value, label }));
const STORE_OPTIONS = [
  { value: 'non_mall', label: '普通店' }, { value: 'mall', label: '品牌旗舰店' },
];

const currencyLabel = (code: string) => code === 'CNY' ? '人民币' : code === 'USD' ? '美元' : currencyInfo(code)?.currencyName ?? '其他币种';

const PLATFORM_LABELS: Record<string, string> = {
  tiktok_shop: '短视频小店',
  manual_export: '手动导出',
  mercadolibre: '美客多',
};

const PLATFORM_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'tiktok_shop', label: '短视频小店' },
  { value: 'manual_export', label: '手动导出' },
  { value: 'mercadolibre', label: '美客多' },
];

const VERIFIED_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'unverified', label: '估算值（待核实）' },
  { value: 'verified', label: '已核实' },
];

export const feeRuleTypeLabel = (type: string): string => RULE_TYPE_LABELS[type] ?? '其他费用';

export const feePlatformLabel = (platform: string): string => PLATFORM_LABELS[platform] ?? '其他平台';

// Keep the numeric string verbatim (backend stores numeric as string).
const decimalText = (value: string | null | undefined): string => {
  if (value === null || value === undefined) return '';
  return String(value).trim();
};

export const fmtRateValue = (rate: string | null | undefined): string => {
  const raw = decimalText(rate);
  if (!raw) return '—';
  const num = Number(raw);
  if (!Number.isFinite(num)) return '—';
  return String(Number((num * 100).toFixed(8))) + '%';
};

const fmtFixedValue = (value: string | null, currency: string | null): string => {
  const raw = decimalText(value);
  if (!raw || !Number.isFinite(Number(raw))) return '—';
  const site = currentSite();
  const code = currency || site.currency;
  const digits = code === site.currency ? site.decimals : currencyInfo(code)?.decimals ?? 2;
  return Number(raw).toLocaleString('zh-CN', { minimumFractionDigits: digits, maximumFractionDigits: digits }) + ' ' + currencyLabel(code);
};

// High-precision FX rate: at most 10 decimal places, trailing zeros trimmed.
export const fmtFxPrecision = (rate: string | number | null | undefined): string => {
  if (rate === null || rate === undefined) return '—';
  const raw = typeof rate === 'number' ? (Number.isFinite(rate) ? rate.toFixed(10) : '') : String(rate).trim();
  if (!raw) return '—';
  if (!/^\d+(?:\.\d+)?$/.test(raw)) return '—';
  const dot = raw.indexOf('.');
  if (dot < 0) return raw;
  const intPart = raw.slice(0, dot) || '0';
  const frac = raw.slice(dot + 1).slice(0, 10).replace(/0+$/, '');
  return frac ? intPart + '.' + frac : intPart;
};

const fmtWeightBand = (min: number | null, max: number | null): string => {
  if (min === null && max === null) return '';
  if (min !== null && max !== null) return fmtInt(min) + '–' + fmtInt(max) + ' 克';
  if (min !== null) return '≥ ' + fmtInt(min) + ' 克';
  return '≤ ' + fmtInt(max) + ' 克';
};

const effectiveText = (rule: FeeRuleView): string => {
  const from = rule.effectiveFrom || '—';
  if (!rule.effectiveTo) return from + ' 起';
  return from + ' ~ ' + rule.effectiveTo;
};

const latestFx = (): FxRateView | undefined =>
  state.fees.fxRates.find((fx) => fx.baseCurrency.toUpperCase() === currentSite().currency && fx.quoteCurrency.toUpperCase() === 'CNY');

const verifiedFx = (fx: FxRateView) => fx.source === 'fx_auto' || fx.source === 'manual';
const fxStatus = (fx: FxRateView) => verifiedFx(fx) ? '已核实' : '待核实';

// Friendly wording for where a rate came from (raw source stays out of main copy).
const fxSourceLabel = (source: string): string => {
  const s = source.trim().toLowerCase();
  if (!s) return '其他来源';
  if (/mock|demo|sandbox|seed|fake/.test(s)) return '演示汇率';
  if (/manual|hand/.test(s)) return '手动填写';
  if (/api|auto|fetch|remote|live|sync/.test(s)) return '自动获取';
  if (/[\u4e00-\u9fa5]/.test(source)) return displayText(source, '其他来源');
  return '其他来源';
};

const optionList = (options: Array<{ value: string; label: string }>, selected: string): string =>
  options.map((opt) => '<option value="' + escapeAttr(opt.value) + '"' + (opt.value === selected ? ' selected' : '') + '>' +
    escapeHtml(opt.label) + '</option>').join('');

const scopeHtml = (rule: FeeRuleView): string => {
  const parts: string[] = [];
  parts.push('<b>' + escapeHtml(currentSite().name) + ' · ' + escapeHtml(feePlatformLabel(rule.platform)) + '</b>');
  if (rule.listingTier) parts.push('<span class="dim">店铺类型：' + escapeHtml(shopType(rule.listingTier)) + '</span>');
  if (rule.categoryScope) parts.push('<span class="dim">类目：' + escapeHtml(catalogText(rule.categoryScope, '指定类目')) + '</span>');
  const band = fmtWeightBand(rule.weightBandMinG, rule.weightBandMaxG);
  if (band) parts.push('<span class="dim">克重：' + escapeHtml(band) + '</span>');
  return '<div class="cell-stack">' + parts.join('') + '</div>';
};

const renderRuleRow = (rule: FeeRuleView): string => {
  const key = String(rule.id);
  const verified = rule.verifiedStatus === 'verified';
  const busy = state.fees.busy[key] ?? '';
  const editing = canManageProviders() && state.fees.editingId === rule.id;
  const shipping = rule.ruleType === 'shipping_rate_card';
  const saved = feeDraftFor(rule);
  const draft = state.fees.drafts[key] ?? saved;
  const badge = verified
    ? '<span class="badge badge-ok">' + icon('check-circle') + ' 已核实</span>'
    : '<span class="badge badge-warn">' + icon('alert') + ' 待核实</span>';
  const toggleLabel = verified ? '改成待核实' : '标记已核实';
  const toggleBtn = '<button type="button" class="btn btn-ghost btn-sm" data-action="fee-toggle-verify" data-id="' + escapeAttr(key) + '"' + (busy ? ' disabled' : '') + '>' +
    (busy === 'toggling' ? spinner('spinner-sm') : icon(verified ? 'alert' : 'check')) + ' ' + toggleLabel + '</button>';
  const metricCell = editing
    ? '<div class="fee-inline-fields">' +
        '<label class="fee-inline-field"><span>' + (shipping ? '每公斤运费（元）' : '费率（%，填 5 表示 5%）') + '</span>' +
        '<input class="fee-input" type="number" min="0" step="any"' + (shipping ? ' required' : ' max="100"') + ' inputmode="decimal" autocomplete="off" data-input="fee-draft" data-field="' + (shipping ? 'perKgCny' : 'rate') + '" data-fee-id="' + escapeAttr(key) + '" data-focus-key="fee-rate-' + escapeAttr(key) + '" value="' + escapeAttr(shipping ? draft.perKgCny : draft.rate) + '"' + (busy ? ' disabled' : '') + '></label>' +
        '<label class="fee-inline-field"><span>固定额（最多 4 位小数）</span><input class="fee-input" type="text" inputmode="decimal" autocomplete="off" data-input="fee-draft" data-field="fixedAmount" data-fee-id="' + escapeAttr(key) + '" data-focus-key="fee-fixed-' + escapeAttr(key) + '" value="' + escapeAttr(draft.fixedAmount) + '"' + (busy ? ' disabled' : '') + '></label>' +
        (rule.thresholdAmount !== null ? '<span class="dim">门槛：' + escapeHtml(fmtFixedValue(rule.thresholdAmount, rule.currency)) + '</span>' : '') +
      '</div>'
    : '<div class="cell-stack">' +
        (shipping ? '<span class="fee-metric"><span class="dim">每公斤运费</span><b class="num">' + escapeHtml(saved.perKgCny ? saved.perKgCny + ' 元' : '待填写') + '</b></span>' :
          rule.rate !== null ? '<span class="fee-metric"><span class="dim">费率</span><b class="num">' + escapeHtml(fmtRateValue(rule.rate)) + '</b></span>' : '') +
        (rule.fixedAmount !== null ? '<span class="fee-metric"><span class="dim">固定额</span><b class="num">' + escapeHtml(fmtFixedValue(rule.fixedAmount, rule.currency)) + '</b></span>' : '') +
        (rule.thresholdAmount !== null ? '<span class="fee-metric"><span class="dim">门槛</span><b class="num">' + escapeHtml(fmtFixedValue(rule.thresholdAmount, rule.currency)) + '</b></span>' : '') +
        (!shipping && rule.rate === null && rule.fixedAmount === null && rule.thresholdAmount === null ? '<span class="dim">—</span>' : '') +
      '</div>';
  const noteCell = editing
    ? '<textarea class="fee-input fee-textarea" rows="2" maxlength="2000" spellcheck="false" data-input="fee-draft" data-field="sourceNote" data-fee-id="' + escapeAttr(key) + '" data-focus-key="fee-note-' + escapeAttr(key) + '"' + (busy ? ' disabled' : '') + '>' + escapeHtml(draft.sourceNote) + '</textarea>'
    : '<div class="cell-stack"><span class="fee-note">' + escapeHtml(catalogText(rule.sourceNote ?? '', '—')) + '</span>' +
        (rule.updatedBy ? '<span class="dim">填的人：' + escapeHtml(rule.updatedBy) + '</span>' : '') +
        (rule.updatedAt ? '<span class="dim mono">' + escapeHtml(fmtTime(rule.updatedAt, false)) + '</span>' : '') +
      '</div>';
  const actions = editing
    ? '<div class="fee-actions">' +
        '<button type="button" class="btn btn-primary btn-sm" data-action="fee-save-edit" data-id="' + escapeAttr(key) + '"' + (busy ? ' disabled' : '') + '>' + (busy === 'saving' ? spinner('spinner-sm') : icon('check')) + ' 保存</button>' +
        '<button type="button" class="btn btn-ghost btn-sm" data-action="fee-cancel-edit" data-id="' + escapeAttr(key) + '"' + (busy ? ' disabled' : '') + '>取消</button>' +
      '</div>'
    : '<div class="fee-actions">' +
        '<button type="button" class="btn btn-ghost btn-sm" data-action="fee-edit" data-id="' + escapeAttr(key) + '"' + (busy ? ' disabled' : '') + '>' + icon('edit') + ' 编辑</button>' +
      '</div>';
  return [
    '<tr>',
    '<td data-label="费用类型"><div class="cell-stack"><b>' + escapeHtml(feeRuleTypeLabel(rule.ruleType)) + '</b><span class="dim">第 ' + escapeHtml(key) + ' 条</span></div></td>',
    '<td data-label="适用范围">' + scopeHtml(rule) + '</td>',
    '<td data-label="费率 / 固定额">' + metricCell + '</td>',
    '<td data-label="生效日期"><div class="cell-stack"><b class="mono">' + escapeHtml(effectiveText(rule)) + '</b>' +
      (rule.currency ? '<span class="dim">币种：' + escapeHtml(currencyLabel(rule.currency)) + '</span>' : '') + '</div></td>',
    '<td data-label="是否核实"><div class="fee-status-cell">' + badge + (canManageProviders() ? toggleBtn : '') + '</div></td>',
    '<td data-label="来源与依据">' + noteCell + '</td>',
    canManageProviders() ? '<td data-label="操作">' + actions + '</td>' : '',
    '</tr>',
  ].join('');
};

const renderStats = (): string => {
  const items = state.fees.items;
  const verified = items.filter((rule) => rule.verifiedStatus === 'verified').length;
  const unverified = items.length - verified;
  const fx = latestFx();
  const fxText = fx ? fmtFxPrecision(fx.rate) : '—';
  const fxNote = fx
    ? [fx.asOf, fxSourceLabel(fx.source), fxStatus(fx)].filter(Boolean).join(' · ')
    : '还没有汇率';
  return [
    '<section class="card fee-stats">',
    '<div class="budget-numbers fee-stats-grid">',
    '<div class="budget-cell"><span>费用规则</span><b class="num">' + escapeHtml(String(items.length)) + '</b></div>',
    '<div class="budget-cell is-verified"><span>已核实</span><b class="num">' + escapeHtml(String(verified)) + '</b></div>',
    '<div class="budget-cell is-unverified"><span>待核实</span><b class="num">' + escapeHtml(String(unverified)) + '</b></div>',
    '<div class="budget-cell is-fx"><span>1 ' + currentSite().currencyName + '折合人民币（元）</span><b class="num fee-fx-rate">' + escapeHtml(fxText) + '</b><span class="fee-stat-note">' + escapeHtml(fxNote) + '</span></div>',
    '</div>',
    '</section>',
  ].join('');
};

const renderRuleTable = (): string => {
  const { items, error, loaded, loading } = state.fees;
  if (loading && !loaded && items.length === 0) {
    return '<section class="card skeleton-card"><div class="skeleton-row short"></div><div class="skeleton-row"></div><div class="skeleton-row"></div></section>';
  }
  if (error && items.length === 0) {
    return '<section class="card empty-card"><div class="empty-icon is-danger">' + icon('alert') + '</div><h2>平台费率与运费读不出来</h2><p>' + escapeHtml(error) + '</p><div class="empty-actions"><button class="btn btn-primary" data-action="refresh-fees">' + icon('refresh') + ' 重试</button></div></section>';
  }
  if (items.length === 0) {
    if (state.fees.listingTier !== 'all') {
      return '<section class="card empty-card"><h2>暂时没有' + shopType(state.fees.listingTier) + '的费率</h2><p>可切换到「全部店铺」查看其他费率。</p></section>';
    }
    return '<section class="card empty-card"><div class="empty-icon">' + icon('tag') + '</div><h2>还没填任何费率</h2><p>' + (canManageProviders() ? '请在上方新增费率，或用表格批量导入。' : '请联系管理员添加费率。') + '</p></section>';
  }
  const verified = items.filter((rule) => rule.verifiedStatus === 'verified').length;
  const rows = items.map(renderRuleRow).join('');
  return [
    '<section class="card fee-rules-card">',
    '<div class="card-head">',
    '<div><h3>费率与运费清单</h3><p class="card-sub">共 ' + items.length + ' 条 · 已核实 ' + verified + ' · 待核实 ' + (items.length - verified) + '</p></div>',

    '</div>',
    error ? '<div class="fee-inline-error error-inline">' + icon('alert') + '<span>' + escapeHtml(error) + '</span></div>' : '',
    '<div class="table-wrap">',
    '<table class="ledger-table fee-table">',
    '<thead><tr><th>费用类型</th><th>适用范围</th><th>费率 / 固定额</th><th>生效日期</th><th>是否核实</th><th>来源与依据</th>' + (canManageProviders() ? '<th>操作</th>' : '') + '</tr></thead>',
    '<tbody>' + rows + '</tbody>',
    '</table>',
    '</div>',
    '</section>',
  ].join('');
};

const renderCreateForm = (): string => {
  const form = state.fees.form;
  const shipping = form.ruleType === 'shipping_rate_card';
  const busy = state.fees.formSubmitting;
  const dis = busy ? ' disabled' : '';
  return [
    '<details class="card fee-panel" data-detail-key="fee-new-rule">',
    '<summary class="fee-panel-summary">',
    '<span class="fee-panel-ic">' + icon('plus') + '</span>',
    '<span class="fee-panel-title"><b>新增费率</b><span class="fee-panel-sub">生效日期和重量区间不能和已经有的重复</span></span>',
    '<span class="fee-panel-chev">' + icon('chevron-down') + '</span>',
    '</summary>',
    '<form class="fee-panel-body fee-form" data-form="fee-create">',
    '<label class="field"><span class="field-label">平台</span><select class="fee-input" data-input="fee-form" data-field="platform" data-focus-key="fee-form-platform"' + dis + '>' + optionList(PLATFORM_OPTIONS, form.platform) + '</select></label>',
    '<label class="field"><span class="field-label">所属站点</span><input class="fee-input" readonly value="' + currentSite().name + '"></label>',
    '<label class="field"><span class="field-label">费用类型</span><select class="fee-input" data-input="fee-form" data-field="ruleType" data-focus-key="fee-form-ruleType"' + dis + '>' + optionList(RULE_TYPE_OPTIONS, form.ruleType) + '</select></label>',
    '<label class="field"><span class="field-label">是否核实</span><select class="fee-input" data-input="fee-form" data-field="verifiedStatus" data-focus-key="fee-form-verifiedStatus"' + dis + '>' + optionList(VERIFIED_OPTIONS, form.verifiedStatus) + '</select></label>',
    '<label class="field"><span class="field-label">适用类目（可留空）</span><input class="fee-input" type="text" maxlength="512" autocomplete="off" placeholder="可留空" data-input="fee-form" data-field="categoryScope" data-focus-key="fee-form-categoryScope" value="' + escapeAttr(form.categoryScope) + '"' + dis + '></label>',
    '<label class="field"><span class="field-label">店铺类型</span><select class="fee-input" data-input="fee-form" data-field="listingTier" data-focus-key="fee-form-listingTier"' + dis + '>' + optionList(STORE_OPTIONS, form.listingTier) + '</select></label>',
    shipping
      ? '<label class="field"><span class="field-label">每公斤运费（元）</span><input class="fee-input" type="number" min="0" step="any" required inputmode="decimal" placeholder="如 18.5" data-input="fee-form" data-field="perKgCny" data-focus-key="fee-form-perKgCny" value="' + escapeAttr(form.perKgCny) + '"' + dis + '></label>'
      : '<label class="field"><span class="field-label">费率（0–100%，填 5 表示 5%）</span><input class="fee-input" type="number" min="0" max="100" step="any" inputmode="decimal" placeholder="如 5" data-input="fee-form" data-field="rate" data-focus-key="fee-form-rate" value="' + escapeAttr(form.rate) + '"' + dis + '></label>',
    '<label class="field"><span class="field-label">每单固定收费（按所选币种）</span><input class="fee-input" type="text" inputmode="decimal" autocomplete="off" placeholder="可留空" data-input="fee-form" data-field="fixedAmount" data-focus-key="fee-form-fixedAmount" value="' + escapeAttr(form.fixedAmount) + '"' + dis + '></label>',
    '<label class="field"><span class="field-label">门槛金额（比如满多少才收，可留空）</span><input class="fee-input" type="text" inputmode="decimal" autocomplete="off" placeholder="可留空" data-input="fee-form" data-field="thresholdAmount" data-focus-key="fee-form-thresholdAmount" value="' + escapeAttr(form.thresholdAmount) + '"' + dis + '></label>',
    shipping ? '<label class="field"><span class="field-label">币种</span><input class="fee-input" value="人民币" disabled></label>' :
      '<label class="field"><span class="field-label">币种</span><select class="fee-input" data-input="fee-form" data-field="currency" data-focus-key="fee-form-currency"' + dis + '>' +
        optionList([currentSite().currency, 'CNY', 'USD'].map(value => ({ value, label: currencyLabel(value) })), form.currency) + '</select></label>',
    '<label class="field"><span class="field-label">重量下限（克）</span><input class="fee-input" type="number" min="0" step="1" inputmode="numeric" placeholder="克" data-input="fee-form" data-field="weightBandMinG" data-focus-key="fee-form-weightBandMinG" value="' + escapeAttr(form.weightBandMinG) + '"' + dis + '></label>',
    '<label class="field"><span class="field-label">重量上限（克）</span><input class="fee-input" type="number" min="0" step="1" inputmode="numeric" placeholder="克" data-input="fee-form" data-field="weightBandMaxG" data-focus-key="fee-form-weightBandMaxG" value="' + escapeAttr(form.weightBandMaxG) + '"' + dis + '></label>',
    '<label class="field"><span class="field-label">从哪天开始算</span><input class="fee-input" type="date" data-input="fee-form" data-field="effectiveFrom" data-focus-key="fee-form-effectiveFrom" value="' + escapeAttr(form.effectiveFrom) + '"' + dis + '></label>',
    '<label class="field"><span class="field-label">到哪天结束（可留空）</span><input class="fee-input" type="date" data-input="fee-form" data-field="effectiveTo" data-focus-key="fee-form-effectiveTo" value="' + escapeAttr(form.effectiveTo) + '"' + dis + '></label>',
    '<label class="field"><span class="field-label">谁填的（可选）</span><input class="fee-input" type="text" maxlength="128" autocomplete="off" data-input="fee-form" data-field="updatedBy" data-focus-key="fee-form-updatedBy" value="' + escapeAttr(form.updatedBy) + '"' + dis + '></label>',
    '<label class="field span-2"><span class="field-label">依据从哪来（比如官方后台截图 / 货代报价单）</span><textarea class="fee-input fee-textarea" rows="2" maxlength="2000" spellcheck="false" placeholder="数据来源与核实依据" data-input="fee-form" data-field="sourceNote" data-focus-key="fee-form-sourceNote"' + dis + '>' + escapeHtml(form.sourceNote) + '</textarea></label>',
    state.fees.formError ? '<div class="error-box span-2">' + escapeHtml(state.fees.formError) + '</div>' : '',
    '<div class="fee-form-actions span-2"><button type="submit" class="btn btn-primary"' + dis + '>' + (busy ? spinner('spinner-sm') + ' 保存中…' : icon('check') + ' 保存这条费率') + '</button><span class="field-hint">保存后会自动刷新清单。</span></div>',
    '</form>',
    '</details>',
  ].join('');
};

const renderImportPanel = (): string => {
  const busy = state.fees.importSubmitting;
  const dis = busy ? ' disabled' : '';
  const result = state.fees.importResult;
  let resultHtml = '';
  if (result) {
    const errorList = result.errors.length > 0
      ? '<ul class="fee-error-list">' + result.errors.map((err) => '<li>第 ' + escapeHtml(String(err.row)) + ' 行：' + escapeHtml(displayText(err.message, '请按模板核对这一行的内容')) + '</li>').join('') + '</ul>'
      : '<span class="dim">每一行都没问题。</span>';
    resultHtml = '<div class="fee-import-result" role="status">' +
      '<div class="fee-import-summary"><span>导入成功 <b class="is-ok num">' + escapeHtml(String(result.imported)) + '</b> 条</span>' +
      '<span>跳过 <b class="is-warn num">' + escapeHtml(String(result.skipped)) + '</b> 条</span>' +
      '<span class="dim">清单里现在有 ' + escapeHtml(String(result.items.length)) + ' 条</span></div>' +
      errorList + '</div>';
  }
  return [
    '<details class="card fee-panel" data-detail-key="fee-import">',
    '<summary class="fee-panel-summary">',
    '<span class="fee-panel-ic">' + icon('upload') + '</span>',
    '<span class="fee-panel-title"><b>批量导入费率</b><span class="fee-panel-sub">第一行的表头要和下载的模板一样</span></span>',
    '<span class="fee-panel-chev">' + icon('chevron-down') + '</span>',
    '</summary>',
    '<form class="fee-panel-body fee-import-form" data-form="fee-import">',
    '<div class="fee-import-actions">',
    '<button type="button" class="btn btn-ghost btn-sm" data-action="fee-download-template">' + icon('download') + ' 下载含示例的表格模板</button>',
    '<label class="btn btn-ghost btn-sm fee-file-btn">' + icon('upload') + ' 选择表格文件<input type="file" class="visually-hidden" accept=".csv,text/csv" data-input="fee-import-file"' + dis + '></label>',
    '<button type="button" class="btn btn-ghost btn-sm" data-action="fee-import-clear"' + dis + '>' + icon('x') + ' 清空</button>',
    '</div>',
    '<p class="field-hint fee-csv-hint">请保留首行列名，导入前替换或删除第二行示例。百分比费率填小数，例如 5% 填 0.05。表格备注中的运费不会自动生效，导入后请在费率页填写并保存每公斤运费。</p>',
    '<label class="field"><span class="field-label">表格内容</span><textarea class="fee-input fee-csv-input" rows="7" spellcheck="false" placeholder="粘贴表格内容，或选择表格文件…" data-input="fee-import-csv" data-focus-key="fee-import-csv"' + dis + '>' + escapeHtml(state.fees.importCsv) + '</textarea></label>',
    '<div class="fee-import-row">',
    '<label class="field"><span class="field-label">谁导入的（可选）</span><input class="fee-input" type="text" maxlength="128" autocomplete="off" data-input="fee-import-updated-by" data-focus-key="fee-import-updated-by" value="' + escapeAttr(state.fees.importUpdatedBy) + '"' + dis + '></label>',
    '<button type="submit" class="btn btn-primary"' + dis + '>' + (busy ? spinner('spinner-sm') + ' 导入中…' : icon('upload') + ' 开始导入') + '</button>',
    '</div>',
    state.fees.importError ? '<div class="error-box">' + escapeHtml(state.fees.importError) + '</div>' : '',
    resultHtml,
    '</form>',
    '</details>',
  ].join('');
};

function renderManualFx(): string {
  if (!canManageProviders()) return '';
  const { fxDraft, savingFx } = state.fees;
  const disabled = feesBusy() ? 'disabled' : '';
  return `<form class="manual-fx" data-form="fee-fx" novalidate>
    <label class="field"><span class="field-label">手动维护汇率</span>
      <span class="fx-equation">1 ${escapeHtml(currentSite().currencyName)} =
        <input class="fee-input num" type="number" step="any" min="0.0000000001" inputmode="decimal" required
          name="rate" aria-label="折合人民币金额" data-input="fx-rate" data-focus-key="fx-rate" value="${escapeAttr(fxDraft.rate)}" ${disabled}>
        人民币</span></label>
    <label class="field"><span class="field-label">生效日期（不填按今天算）</span>
      <input class="fee-input" type="date" name="asOf" data-input="fx-date" data-focus-key="fx-date" value="${escapeAttr(fxDraft.asOf)}" ${disabled}></label>
    <button type="submit" class="btn btn-primary" ${disabled}>${savingFx ? spinner('spinner-sm') + ' 保存中…' : icon('check') + ' 保存汇率'}</button>
  </form>`;
}

const renderFxTable = (): string => {
  const { fxRates } = state.fees;
  const rows = fxRates.map(fx => `<tr>
    <td data-label="换算币种">${escapeHtml(currencyLabel(fx.baseCurrency) + ' 兑 ' + currencyLabel(fx.quoteCurrency))}</td>
    <td data-label="汇率"><b class="num mono">${escapeHtml(fmtFxPrecision(fx.rate))}</b></td>
    <td data-label="来源">${escapeHtml(fxSourceLabel(fx.source))}</td>
    <td data-label="是否核实"><span class="badge badge-${verifiedFx(fx) ? 'ok' : 'warn'}">${fxStatus(fx)}</span></td>
    <td data-label="生效日" class="mono">${escapeHtml(fx.asOf || '—')}</td>
    <td data-label="记录时间" class="mono">${escapeHtml(fx.fetchedAt ? fmtTime(fx.fetchedAt, true) : '—')}</td>
  </tr>`).join('');
  return `<section class="card fee-fx-card">
    <div class="card-head"><div><h3>汇率表</h3>
      <p class="card-sub">按生效日期从新到旧排列，汇率最多保留 10 位小数。</p></div></div>
    ${renderManualFx()}
    ${rows ? `<div class="table-wrap"><table class="ledger-table fee-table fx-table">
      <thead><tr><th>换算币种</th><th>汇率</th><th>来源</th><th>是否核实</th><th>生效日</th><th>记录时间</th></tr></thead>
      <tbody>${rows}</tbody></table></div>`
      : '<div class="empty-inline ledger-empty">' + icon('exchange') + ' 还没有汇率记录。</div>'}
  </section>`;
};

export const renderFees = (): string => {
  const { loading, loaded, items } = state.fees;
  const head = [
    '<section class="page-head">',
    '<div class="page-head-main">',
    '<h1>费率与运费</h1>',
    '<p class="page-sub">' + currentSite().name + ' · 对照店铺账单和货代报价，核实每件商品的销售成本。</p>',
    '</div>',
    '<div class="page-head-actions">',
    '<select class="shop-filter fee-tier" aria-label="按店铺类型筛选费率" data-input="fee-tier" data-focus-key="fee-tier"' +
      (feesBusy() || state.fees.editingId !== null ? ' disabled' : '') + '>' +
      optionList([{ value: 'all', label: '全部店铺' }, ...STORE_OPTIONS], state.fees.listingTier) + '</select>',
    '<span class="count-pill"><b class="num">' + escapeHtml(fmtInt(items.length)) + '</b> 条费率</span>',
    canManageProviders() ? '<button class="btn btn-ghost" data-action="fee-refresh-fx"' + (feesBusy() ? ' disabled' : '') + '>' +
      (state.fees.refreshingFx ? spinner('spinner-sm') : icon('exchange')) + ' 更新汇率</button>' : '',
    '<button class="btn btn-ghost" data-action="refresh-fees"' + (loading || state.fees.savingFx || state.fees.refreshingFx ? ' disabled' : '') + '>' + (loading ? spinner('spinner-sm') : icon('refresh')) + ' 刷新</button>',
    '</div>',
    '</section>',
  ].join('');
  if (state.connection === 'offline' && !loaded && items.length === 0) {
    return head + [
      '<section class="card empty-card">',
      '<div class="empty-icon">' + icon('wifi-off') + '</div>',
      '<h2>连不上后台服务，平台费率与运费暂时看不了</h2>',
      '<p>请确认后台程序已经启动，或者改一下连接地址后重新连接。</p>',
      state.lastError ? '<div class="error-box">' + escapeHtml(state.lastError) + '</div>' : '',
      '<div class="empty-actions"><button class="btn btn-primary" data-action="reconnect">' + icon('refresh') + ' 重试连接</button>',
      '<button class="btn btn-ghost" data-action="open-connection">' + icon('settings') + ' 打开连接设置</button></div>',
      '</section>',
    ].join('');
  }
  const nudge = state.fees.nudgeRun ? renderNextBanner('已保存，去重新选品', 'monitor') : '';
  return head + nudge + renderStats() + (canManageProviders() ? renderCreateForm() + renderImportPanel() : '<p class="card-sub">费率和运费由管理员维护。</p>') + renderRuleTable() + renderFxTable();
};
