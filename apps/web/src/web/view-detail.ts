// Product detail drawer: quotes, profit math, evidence claims, 6+5 media slots.

import type { ClaimView, Distribution, EvaluationView, ExportFormat, MediaSlotView, ProductDetailView, QuoteView, ScenarioView } from './types.js';
import {
  esc, evidenceMeta, evidenceTypeLabel, fmtCny, fmtFx, fmtInt, fmtNum, fmtPct, fmtTime, fmtSiteMoney, fmtWeight, 
  marginClass, mediaStatusMeta, displayText, catalogText, safeEvidenceUrl, safeLocalImageSrc, feeNotice, feeTierLabel, digNum,
} from './format.js';

// Class-name whitelists: never interpolate raw backend strings into class attributes.
const CLAIM_CLASS: Record<string, string> = { verified: 'verified', unverified: 'unverified', rejected: 'rejected', unknown: 'unknown' };
const VERDICT_CLASS: Record<string, string> = { pass: 'pass', warn: 'warn', block: 'block', unknown: 'unknown' };
const MEDIA_CLASS: Record<string, string> = { done: 'done', pending: 'pending', error: 'error', skipped: 'skipped', missing: 'missing' };
const claimClass = (status: string): string => CLAIM_CLASS[status] ?? 'unknown';
const verdictClass = (verdict: string): string => VERDICT_CLASS[verdict] ?? 'unknown';
const mediaClass = (status: string): string => MEDIA_CLASS[status] ?? 'missing';
import { icon, spinner } from './icons.js';
import { progressLabel } from './domains/products/export-state.js';
import { advise, precheckMessage } from './decision.js';
import { archiveButton, missingActions, tierPicker, verdict, cover } from './view-products.js';
import { matchedQuote } from './normalize.js';
import { renderComplianceHints, shopName } from './view-shops.js';
import { activeShops, currentSite, otherShops, shopTarget, productAllows, canPublishProduct, canExportProduct, canOperate, canOverride, regenerationBlocker, reviewChecks, state } from './store.js';

const scoreText = (score: number | null): string => {
  if (score === null) return '—';
  const pct = score <= 1 ? score * 100 : score;
  return fmtPct(pct, 0);
};

const matchBadges = {
  match: { label: '同款已核对', tone: 'ok', hint: '请再核对规格和起订量。' },
  uncertain: { label: '待确认同款', tone: 'warn', hint: '请对照商品图片和规格，人工确认是否同款。' },
  mismatch: { label: '疑似不同款', tone: 'danger', hint: '可能是其他款式，请核对商品和配件。' },
};

const renderQuote = (quote: QuoteView, index: number): string => {
  const match = matchBadges[quote.matchStatus];
  const weights: string[] = [];
  if (quote.actualWeightG !== null) weights.push('<span class="w-chip">实重 <b>' + esc(fmtWeight(quote.actualWeightG)) + '</b></span>');
  if (quote.declaredWeightG !== null) {
    const label = quote.buffer !== null
      ? esc(fmtWeight(quote.declaredWeightG)) + ' × ' + quote.buffer.toFixed(2)
      : esc(fmtWeight(quote.declaredWeightG));
    weights.push('<span class="w-chip">标重 <b>' + label + '</b></span>');
  }
  if (quote.billedWeightG !== null) weights.push('<span class="w-chip is-strong">计费重 <b>' + esc(fmtWeight(quote.billedWeightG)) + '</b></span>');
  const hasDims = quote.lengthCm !== null && quote.widthCm !== null && quote.heightCm !== null;
  const dimsText = hasDims
    ? fmtNum(quote.lengthCm, 1) + ' × ' + fmtNum(quote.widthCm, 1) + ' × ' + fmtNum(quote.heightCm, 1) + ' 厘米'
    : '—';
  const linkHtml = quote.detailUrl
    ? '<a class="quote-link" href="' + esc(quote.detailUrl) + '" target="_blank" rel="noopener noreferrer nofollow">' + icon('external') + ' 打开 1688 报价页</a>'
    : quote.detailUrlBlocked
      ? '<span class="quote-link is-blocked">这个报价链接不安全，已经拦掉</span>'
      : '';
  return [
    '<div class="quote-card' + (quote.isPrimary ? ' is-primary' : '') + '">',
    '<div class="quote-candidate">',
    cover(quote.imageUrl, '候选商品图'),
    '<div><b>' + esc(catalogText(quote.title, '暂无商品名称')) + '</b><span class="badge badge-' + match.tone + '">' + match.label +
      '</span><p>' + esc(quote.matchReason || match.hint) + '</p></div></div>',
    '<div class="quote-head">',
    '<div class="quote-name">',
    quote.isPrimary ? '<span class="badge badge-brand">主选</span>' : '<span class="badge badge-neutral">候选 ' + (index + 1) + '</span>',
    '<b>' + esc(catalogText(quote.supplier)) + '</b>',
    quote.estimatedParcel ? '<span class="tag tag-warn">尺寸为估算</span>' : '',
    quote.provider ? '<span class="tag tag-ghost">' + esc(quote.provider === 'manual' ? '手动补录' : displayText(quote.provider, '找货工具')) + '</span>' : '',
    '</div>',
    '<div class="quote-price"><b class="num">' + esc(fmtCny(quote.priceCny, 2)) + '</b><span>1688 单价</span></div>',
    '</div>',
    `<details data-detail-key="quote-${index}"><summary>规格、起订量和运费${icon('chevron-down')}</summary>`,
    '<div class="quote-grid">',
    '<div class="q-item"><span>最低起订量</span><b class="num">' + (quote.moq !== null ? esc(fmtInt(quote.moq)) + ' 件' : '—') + '</b></div>',
    '<div class="q-item"><span>发货地</span><b>' + esc(catalogText(quote.shipFrom) || '—') + '</b></div>',
    '<div class="q-item"><span>交期</span><b>' + esc(catalogText(quote.leadTime) || '—') + '</b></div>',
    '<div class="q-item"><span>匹配度</span><b class="num">' + esc(scoreText(quote.matchScore)) + '</b></div>',
    '<div class="q-item"><span>国内运费</span><b class="num">' + esc(fmtCny(quote.domesticShippingCny, 2)) + '</b></div>',
    '<div class="q-item"><span>包装尺寸</span><b class="num">' + esc(dimsText) + '</b></div>',
    '<div class="q-item"><span>1688 货号</span><b class="mono">' + esc(quote.offerId || '—') + '</b></div>',
    '</div>',
    weights.length ? '<div class="quote-weights">' + weights.join('') + '</div>' : '<div class="quote-weights"><span class="w-chip">未提供重量数据</span></div>',
    '</details>',
    quote.provider !== '演示报价' && (quote.offerId || linkHtml) ? '<div class="quote-links">' + (linkHtml || '<span class="quote-link is-muted">报价链接未返回</span>') + '</div>' : '',
    quote.note ? '<p class="quote-note">' + esc(catalogText(quote.note)) + '</p>' : '',
    '</div>',
  ].join('');
};

const calcRow = (label: string, value: string, cls = ''): string =>
  '<div class="calc-row ' + cls + '"><span>' + esc(label) + '</span><b class="num">' + esc(value) + '</b></div>';

const costValue = (value: number | null): string => value === null ? '—' : '−' + fmtCny(value, 2);

const renderWeightFlow = (evaluation: EvaluationView): string => {
  const chips: string[] = [];
  if (evaluation.weightActualG !== null) chips.push('<span class="flow-chip">实重<b>' + esc(fmtWeight(evaluation.weightActualG)) + '</b></span>');
  if (evaluation.weightVolumetricG !== null) chips.push('<span class="flow-chip">体积重<b>' + esc(fmtWeight(evaluation.weightVolumetricG)) + '</b></span>');
  if (evaluation.weightDeclaredG !== null) {
    const text = evaluation.weightBuffer !== null
      ? fmtWeight(evaluation.weightDeclaredG) + ' × ' + evaluation.weightBuffer.toFixed(2)
      : fmtWeight(evaluation.weightDeclaredG);
    chips.push('<span class="flow-chip">标重×加放<b>' + esc(text) + '</b></span>');
  }
  if (evaluation.weightBilledG !== null) chips.push('<span class="flow-chip is-strong">计费重<b>' + esc(fmtWeight(evaluation.weightBilledG)) + '</b></span>');
  if (evaluation.weightFinalG !== null) chips.push('<span class="flow-chip is-final">最后按这个算<b>' + esc(fmtWeight(evaluation.weightFinalG)) + '</b></span>');
  if (chips.length === 0) return '<div class="empty-inline">没有重量计算过程；一般按实际打包重和体积重哪个大算哪个。</div>';
  const arrows = chips.map((chip, index) => (index > 0 ? '<span class="flow-arrow">' + icon('arrowRight') + '</span>' : '') + chip).join('');
  return '<div class="flow-row">' + arrows + '</div>' +
    (evaluation.weightFormula ? '<div class="flow-formula">' + esc(displayText(evaluation.weightFormula, '按物流公司规则计算')) + '</div>' : '');
};

const scenarioBadge = (s: ScenarioView): string => {
  if (s.verdict === 'pass') return 'badge badge-ok';
  if (s.verdict === 'warn') return 'badge badge-warn';
  if (s.verdict === 'block') return 'badge badge-danger';
  return 'badge badge-neutral';
};

const renderScenarios = (evaluation: EvaluationView): string => {
  if (evaluation.scenarios.length === 0) {
    return '<div class="empty-inline">还没有退货测试结果（一般会按退货率 10% / 20% / 30% 各算一次）。</div>';
  }
  return '<div class="stress-grid">' + evaluation.scenarios.map((s) => [
    '<div class="stress-card is-' + verdictClass(s.verdict) + '">',
    '<div class="stress-head"><span>假设退货 ' + esc(String(s.ratePct)) + '%</span><span class="' + scenarioBadge(s) + '">' + esc(s.verdictText) + '</span></div>',
    '<div class="stress-main"><b class="num ' + marginClass(s.profitMarginPct) + '">' + esc(fmtPct(s.profitMarginPct, 1, true)) + '</b><span>净利率</span></div>',
    '<div class="stress-profit">预估净利润 <b class="num">' + esc(fmtCny(s.profitCny, 2)) + '</b></div>',
    s.note ? '<div class="stress-note">' + esc(catalogText(s.note)) + '</div>' : '',
    '</div>',
  ].join('')).join('') + '</div>';
};

const renderEvaluation = (data: ProductDetailView): string => {
  const e = data.evaluation;
  const feeBadge = e.feesVerified ? '<span class="badge badge-ok">已核实费率</span>' :
    '<span class="badge badge-warn">估算费率待核实</span>';
  const fx = e.fxRate;
  const currency = currentSite().currencyName;
  const fxBlock = fx !== null
    ? '<div class="fx-card"><div class="fx-main"><span class="fx-label">' + currency + '换人民币汇率</span>' +
      '<b class="num mono">1 ' + currency + ' = ' + esc(fmtFx(fx)) + ' 元人民币</b></div>' +
      '<div class="fx-side">大约 1 元人民币 = ' + esc(fmtNum(fx > 0 ? 1 / fx : null, currentSite().decimals)) + ' ' + currency + '</div></div>'
    : '<div class="fx-card"><span class="fx-label">' + currency + '换人民币汇率</span><b class="num">—（还没拿到汇率）</b></div>';
  const rows = [
    calcRow(currentSite().name + '售价（' + currency + '）', fmtSiteMoney(e.salePriceVnd, data.currency), 'is-revenue'),
    calcRow('折合人民币（元）', fmtCny(e.salePriceCny, 2), 'is-revenue'),
    calcRow('1688 拿货成本', costValue(e.purchaseCostCny)),
    calcRow('寄到' + currentSite().name.replace(/站$/, '') + '的运费', costValue(e.shippingCny)),
    calcRow('平台抽成', costValue(e.commissionCny)),
    calcRow('支付手续费和汇率损耗', costValue(e.paymentFeeCny)),
    calcRow('其他成本', costValue(e.otherCostCny)),
    calcRow('总成本', costValue(e.totalCostCny), 'is-total'),
    calcRow('预估净利润', fmtCny(e.profitCny, 2), 'is-profit ' + marginClass(e.profitMarginPct)),
    calcRow('预估净利率', fmtPct(e.profitMarginPct, 1, true), 'is-profit ' + marginClass(e.profitMarginPct)),
  ].join('');
  return [
    '<details class="breakdown" data-detail-key="costs"><summary>费用与计费重量' + feeBadge + icon('chevron-down') + '</summary>',
    fxBlock, '<div class="calc-table">' + rows + '</div>',
    '<p class="section-note">实重与体积重，通常按较大的一项计费。</p>',
    renderWeightFlow(e), '</details>',
    '<details data-detail-key="returns"><summary>退货试算' +
      (e.returnRatePct !== null ? '<span class="tag">平时退货率约 ' + esc(fmtPct(e.returnRatePct)) + '</span>' : '') +
      icon('chevron-down') + '</summary>', renderScenarios(e), '</details>',
  ].join('');
};

const costBar = (e: EvaluationView) => {
  const { purchaseCostCny: goods, shippingCny: freight, profitCny: profit } = e;
  if (goods === null || freight === null || profit === null || e.commissionCny === null ||
      e.paymentFeeCny === null || e.otherCostCny === null) return '';
  const fees = e.commissionCny + e.paymentFeeCny + e.otherCostCny;
  // A loss is a shortfall, never an extra slice of revenue.
  if (fees < -0.02 || goods < 0 || freight < 0) return '';
  const parts = [goods, freight, Math.max(0, fees), Math.max(0, profit)];
  const labels = ['货本', '跨境运费', '平台费等', profit < 0 ? '净亏损' : '净利润'];
  return `<div class="cost-stack" aria-hidden="true">${parts.map(n => `<i style="flex:${n}"></i>`).join('')}</div>
    <div class="cost-labels">${parts.map((n,i) => `<div>${labels[i]}<b>${fmtCny(i === 3 ? profit : n)}</b></div>`).join('')}</div>`;
};

const quoteTrial = (data: ProductDetailView) => `<details class="quote-trial" data-detail-key="trial-${esc(data.id)}">
  <summary>${icon('edit')}手动报价试算${icon('chevron-down')}</summary>
  <p>只在本页对照到手成本，关闭决策单即清空。正式利润和拍板条件保持不变。</p>
  <label class="field">参考货源<select class="fee-input" data-input="trial-source" data-focus-key="trial-source">
    <option value="">自己填写</option>${data.quotes.map((q,i) => `<option value="${i}">候选 ${i+1} · ${esc(catalogText(q.title || q.supplier, '待核对'))}（${matchBadges[q.matchStatus].label}）</option>`).join('')}
  </select></label>
  <div class="trial-fields">${['进货单价','国内运费','跨境运费'].map((label,i) => `<label class="field">${label}（元）<input type="number" min="0" step="any" class="fee-input" inputmode="decimal" data-input="trial-cost" data-focus-key="trial-${i}" placeholder="请填写"></label>`).join('')}</div>
  <output aria-live="polite"></output>
</details>`;

const renderClaims = (claims: ClaimView[]): string => {
  const verified = claims.filter((c) => c.status === 'verified').length;
  const unverified = claims.filter((c) => c.status === 'unverified').length;
  const rejected = claims.filter((c) => c.status === 'rejected').length;
  let body = '';
  if (claims.length === 0) {
    body = '<div class="empty-inline">还没有卖点依据记录。写进' + currentSite().languageName + '套图之前，每条卖点都要说清楚依据是什么。</div>';
  } else {
    body = '<div class="claim-list">' + claims.map((claim) => {
      const meta = evidenceMeta(claim.status);
      const typeTag = claim.evidenceType
        ? '<span class="tag tag-ghost">' + esc(evidenceTypeLabel(claim.evidenceType)) + '</span>'
        : '';
      let sourceHtml = '<span class="is-muted">未提供证据来源</span>';
      const sourceUrl = safeEvidenceUrl(claim.sourceUrl);
      if (sourceUrl) {
        const isExternal = /^https:\/\//i.test(sourceUrl);
        if (isExternal) {
          sourceHtml = '<a class="claim-link" href="' + esc(sourceUrl) + '" target="_blank" rel="noopener noreferrer nofollow">查看原始依据</a>';
        } else {
          sourceHtml = '<a class="claim-link" href="' + esc(sourceUrl) + '" target="_blank" rel="noopener noreferrer">' +
            (sourceUrl.startsWith('/api/mock-assets/') ? '查看演示图片' : '查看依据图片') + '</a>';
        }
      } else if (claim.source) {
        sourceHtml = '<span>' + esc(catalogText(claim.source)) + '</span>';
      }
      return [
        '<div class="claim-row is-' + claimClass(claim.status) + '">',
        '<div class="claim-top"><div class="claim-text">',
        '<p class="claim-vi" lang="' + currentSite().locale + '">' + esc(catalogText(claim.claim, "卖点待核对")) + '</p>',
        claim.claimZh ? '<p class="claim-zh">' + esc(claim.claimZh) + '</p>' : '',
        '</div><span class="' + meta.cls + '">' + esc(meta.text) + '</span></div>',
        '<div class="claim-source">' + icon('link') + typeTag + sourceHtml + '</div>',
        '</div>',
      ].join('');
    }).join('') + '</div>';
  }
  return [
    '<section class="detail-section" id="detail-claims" tabindex="-1">',
    '<div class="section-head"><h3>' + icon('shield') + ' 卖点依据</h3><div class="head-tags">',
    '<span class="tag">' + claims.length + ' 条</span>',
    verified ? '<span class="tag tag-ok">已证实 ' + verified + '</span>' : '',
    unverified ? '<span class="tag tag-warn">待核实 ' + unverified + '</span>' : '',
    rejected ? '<span class="tag tag-danger">无依据 ' + rejected + '</span>' : '',
    '</div></div>',
    '<p class="section-note">只把有依据的卖点写进' + currentSite().languageName + '上架文案。</p>',
    body,
    '</section>',
  ].join('');
};

const qualityLabels = {
  pass: ['ok', '质检通过'], warn: ['warn', '需留意'], fail: ['danger', '未通过'], skipped: ['neutral', '未检查'],
} as const;

function qualityBadge(slot: MediaSlotView): string {
  const [tone, label] = qualityLabels[slot.quality.status];
  return `<span class="badge badge-${tone} quality-badge">${label}</span>`;
}

function renderGridEntry(grid: MediaSlotView): string {
  const url = safeLocalImageSrc(grid.url);
  if (!url) return '<p class="section-note">4 宫格总览图暂时无法查看，请逐张核对下方套图。</p>';
  return `<button type="button" class="grid-preview" data-action="preview-grid" data-focus-key="preview-grid">
    <img src="${esc(url)}" alt="" loading="lazy" referrerpolicy="no-referrer">
    <span class="grid-summary"><span class="quality-heading"><strong>${grid.label}</strong>${qualityBadge(grid)}</span>
      ${grid.stale ? '<span class="media-warning">总览图待更新，请以单张图片为准</span>' : ''}
      <span>${esc(grid.quality.message)}</span></span>
    <span class="grid-zoom">${icon('search')}放大查看</span></button>`;
}

export function renderGridPreview(): string {
  const grid = state.detail.data?.reviewGrid;
  const url = safeLocalImageSrc(grid?.url);
  return `<div class="modal-layer">
    <div class="modal-overlay" data-action="close-modal"></div>
    <section class="modal grid-viewer" role="dialog" aria-modal="true" aria-label="4 宫格总览图">
      <div class="modal-head"><h2>4 宫格总览图</h2>
        <button type="button" class="icon-btn" data-action="close-modal" data-focus-key="modal-close" aria-label="关闭总览图">${icon('x')}</button>
      </div>
      ${url ? `<img src="${esc(url)}" alt="主图、场景图、细节图和尺寸图" referrerpolicy="no-referrer">` : '<p>总览图暂时无法查看</p>'}
    </section></div>`;
}

const renderMediaSlot = (slot: MediaSlotView, allowRegeneration = false): string => {
  const meta = mediaStatusMeta(slot.status);
  const suite = slot.group === 'suite';
  const d = state.detail;
  const busy = suite && d.regenerating === slot.key;
  const disabled = d.loading || d.submitting || d.exporting || state.products.archiving || slot.status === 'pending';
  const label = esc(displayText(slot.label, '商品图'));
  const url = safeLocalImageSrc(slot.url);
  const thumbInner = url
    ? '<a class="media-link" href="' + esc(url) + '" target="_blank" rel="noopener noreferrer" title="查看大图">' +
      '<img src="' + esc(url) + '" alt="' + esc(displayText(slot.label, '商品图')) + '" loading="lazy" decoding="async" referrerpolicy="no-referrer"></a>'
    : '';
  const caption = slot.caption
    ? '<span lang="' + currentSite().locale + '">' + esc(catalogText(slot.caption)) + '</span>'
    : '<span class="is-muted">' + esc(slot.statusText) + '</span>';
  return [
    `<div class="media-slot is-${mediaClass(slot.status)}" data-slot="${esc(slot.key)}" aria-busy="${busy}">`,
    '<div class="media-thumb">',
    thumbInner,
    busy || slot.status === 'pending' ? '<span class="media-progress" aria-hidden="true"></span>' : '',
    slot.stale ? '<span class="media-status stale-badge">待更新</span>' :
    slot.status === 'done' || !slot.caption ? '' : '<span class="media-status ' + meta.cls + '">' + esc(meta.text) + '</span>',
    suite ? '' : '<span class="media-label">' + label + '</span>',
    '</div>',
    suite ? `<div class="quality-heading"><strong>${label}</strong>${qualityBadge(slot)}</div>
      <p class="quality-reason">${esc(slot.quality.message)}</p>` : '',
    !suite || slot.caption || slot.status !== 'done' ? '<div class="media-caption">' + caption + '</div>' : '',
    suite && allowRegeneration ? `<button type="button" class="btn btn-sm btn-ghost regenerate" data-action="regenerate-media"
      data-slot="${slot.key}" data-focus-key="regenerate-${slot.key}" aria-label="${label}，${busy ? '正在重新生成' : '重新生成此图'}" ${disabled ? 'disabled' : ''}>
      ${busy ? spinner('spinner-sm') + '正在重新生成' : icon('refresh') + '重新生成此图'}</button>` : '',
    '</div>',
  ].join('');
};

const renderMedia = (data: ProductDetailView): string => {
  const suite = data.media.filter((m) => m.group === 'suite');
  const variants = data.media.filter((m) => m.group === 'variant');
  const hasVariants = variants.some(m => m.url || m.stale);
  const extras = data.extraMedia;
  const blocked = regenerationBlocker(data);
  const staleCount = suite.filter(m => m.stale).length;
  return [
    '<section class="detail-section">',
    '<div class="section-head"><h3>' + icon('image') + ' ' + currentSite().languageName + '商品图</h3>' + (data.hasFallbackImage ? '<span class="badge badge-warn">含占位图</span>' : '') + '</div>',
    '<p class="section-note">审核前请逐张对照实物，核对外观、规格和图片文字。</p>',
    data.reviewGrid ? renderGridEntry(data.reviewGrid) : '',
    '<div class="media-subhead"><h4>详情套图（6 张）</h4><span>质检结果仅供参考，仍需逐张人工核对。</span></div>',
    staleCount ? `<p class="media-warning suite-warning">${icon('alert')}${staleCount} 张待更新，${suite[0]?.stale ? '商品资料已变化' : '主图已更新'}，请逐张核对或重新生成。</p>` : '',
    blocked ? `<p class="section-note">${blocked}</p>` : '',
    '<div class="media-grid suite">' + suite.map(slot => renderMediaSlot(slot, !blocked)).join('') + '</div>',
    hasVariants ? '<div class="media-subhead"><h4>备用主图（5 张）</h4></div><div class="media-grid variants">' + variants.map(slot => renderMediaSlot(slot)).join('') + '</div>' : '',
    extras.length > 0 ? '<div class="media-subhead"><h4>其他素材</h4><span class="tag tag-ghost">' + extras.length + ' 项</span></div><div class="media-grid">' + extras.map(slot => renderMediaSlot(slot)).join('') + '</div>' : '',
    '</section>',
  ].join('');
};

const feishuBadge = (synced: boolean | null): string => {
  if (synced === true) return '<span class="badge badge-ok">已发飞书</span>';
  if (synced === false) return '<span class="badge badge-warn">还没发飞书</span>';
  return '<span class="badge badge-neutral">飞书通知待查</span>';
};

const renderHero = (data: ProductDetailView) => {
  const name = catalogText(data.titleZh || data.titleVi, '未命名商品');
  const meta = verdict(data, advise(data, state.tier));
  return `<section class="decision-hero">${cover(data.imageUrl, name)}
    <div>
      <div class="head-tags"><span class="badge badge-${meta.tone}">${esc(meta.label)}</span>${data.dataEnvironment === 'sandbox' ? '<span class="badge badge-warn">演示数据</span>' : ''}${data.statusRaw === 'archived' ? '' : esc(data.statusText)}</div>
      <h2>${esc(name)}</h2>
      ${data.titleVi && data.titleVi !== name ? `<p lang="${currentSite().locale}">${esc(catalogText(data.titleVi))}</p>` : ''}
      <div>售价 ${fmtSiteMoney(data.price, data.currency)} · ${fmtCny(data.priceCny)}　拿货 ${fmtCny(data.primaryPriceCny)}</div>
    </div>
  </section>`;
};

const renderRisks = (data: ProductDetailView): string => {
  const e = data.evaluation;
  const quote = matchedQuote(data.quotes);
  const origin = quote?.shipFrom ? '从' + esc(catalogText(quote.shipFrom)) + '发货' : '发货地待核实';
  const lead = quote?.leadTime ? '，商家交期 ' + esc(catalogText(quote.leadTime)) : '';
  const advice = advise(data, state.tier);
  const meta = verdict(data, advice);
  const unmatched = data.missingDataReasons.includes('source_unmatched');
  const pending = !data.profitConfidence || data.profitConfidence === 'needs_data';
  const profit = pending ? '' : `<section class="profit-sheet">
    <div class="profit-figures ${(data.profitCny ?? 0) < 0 ? 'is-bad' : ''}">
      <div>预估净利润<b>${fmtCny(data.profitCny)}</b></div>
      <div>净利率<b>${fmtPct(data.profitMarginPct)}</b></div>
    </div>
    ${costBar(e)}
    ${tierPicker('drawer-tier')}
    <p class="advice">${esc(advice.reason)}</p>
    ${renderEvaluation(data)}
  </section>`;
  return (pending ? (advice.key === 'pending' ? `<div class="banner banner-warn">
    ${icon('alert')}<div><b>${esc(meta.label)} · 暂不判断盈亏</b><p>${esc(advice.reason)}</p>
    ${unmatched ? '<p>请比对主图和规格，确认同款前不计入成本。</p>' : ''}
    ${missingActions(data, true)}</div></div>` : `<p>${esc(advice.reason)}</p>`) : profit) +
    `<section class="risk-panel">
      <div>${icon('clock')}<p><b>48 小时打包、3 天内揽收</b>（以店铺要求为准）。${origin}${lead}，请核实现货和到仓时间。</p></div>
      <div>${icon('shield')}<p><b>专利与盗图</b>　图片预审不能排除外观专利和盗图风险，请人工复核。</p></div>
    </section>`;
};

const fallbackBanner = '<div class="banner banner-warn" role="alert"><div class="banner-icon">' + icon('alert') +
  '</div><div class="banner-body"><b>当前使用了占位图</b><p>图片可能与实物不符，上架前请换成真实商品图。</p></div></div>';

export const canEditQuote = (data: ProductDetailView) => productAllows(data, 'canEditQuote');

function manualQuote(data: ProductDetailView): string {
  const primary = data.quotes.some(q => q.isPrimary);
  const busy = state.detail.submitting || state.detail.exporting || state.detail.loading || state.products.archiving;
  return `<div class="manual-quote" ${busy ? 'inert' : ''}>
    <h4>补录 1688 报价</h4>
      <form class="work-form quote-editor" data-form="manual-quote" data-draft-key="quote-${esc(data.id)}">
        <label class="field full-row"><span class="field-label">1688 链接或编号（必填）</span>
          <input name="offer" id="quote-offer" placeholder="粘贴商品详情页链接或数字货号" required></label>
        <label class="field"><span class="field-label">供应商名称（必填）</span>
          <input name="supplierName" maxlength="200" id="quote-supplier" required placeholder="店铺或工厂名称"></label>
        <label class="field"><span class="field-label">商品规格</span>
          <input name="spec" id="quote-spec" placeholder="不填按标准款"></label>
        <label class="field"><span class="field-label">采购单价（¥）（必填）</span>
          <input type="number" name="unitPriceCny" id="quote-price" inputmode="decimal" min="0.01" step="0.01" required></label>
        <label class="field"><span class="field-label">国内运费（¥）</span>
          <input type="number" name="domesticShippingCny" id="quote-shipping" inputmode="decimal" min="0" step="0.01" placeholder="不填按 0 元"></label>
        <label class="field"><span class="field-label">重量（公斤）（必填）</span>
          <input type="number" name="declaredWeightKg" id="quote-weight" required inputmode="decimal" min="0.001" step="0.001" placeholder="例如 0.35"></label>
        <label class="field"><span class="field-label">起批量（件）</span>
          <input type="number" name="moq" id="quote-moq" inputmode="numeric" min="1" step="1" placeholder="至少 1 件"></label>
        <details class="full-row">
          <summary>货源名称和包装尺寸 ${icon('chevron-down')}</summary>
          <label class="field"><span class="field-label">1688 商品名称</span>
            <input name="title" id="quote-title" placeholder="填写供应商标注的名称"></label>
          <div class="parcel-fields">
            ${[['lengthCm','长'],['widthCm','宽'],['heightCm','高']].map(([name, label]) =>
              `<label class="field"><span class="field-label">${label}（厘米）</span>
                <input type="number" id="quote-${name}" name="${name}" inputmode="decimal" min="0.01" step="0.01"></label>`).join('')}
          </div>
        </details>
        <p class="field-hint full-row">请先核实同款和规格。更换主报价会清除原有利润单、卖点依据和套图，保存后请重新算利润。</p>
        <div class="work-actions full-row">
          <label class="work-check"><input type="checkbox" id="quote-primary" name="isPrimary" ${primary ? '' : 'checked'}>设为主选</label>
          <button type="submit" class="btn btn-primary">保存报价</button>
        </div>
      </form>
    <div class="work-actions">
      <span class="field-hint">${primary ? '使用当前主选货源和最新费率' : '请先补录并设为主选'}</span>
      <button class="btn btn-ghost btn-sm" type="button" data-action="evaluate-product" ${primary && !busy ? '' : 'disabled'}>${icon('refresh')}按主报价重算利润</button>
    </div>
  </div>`;
}

const jobLabels = new Map([
  ['queued', '等待预检'], ['pending', '等待预检'], ['running', '预检中'], ['processing', '预检中'],
  ['checking', '预检中'], ['succeeded', '模拟通过'], ['failed', '预检失败'], ['blocked', '已拦截'],
  ['cancelled', '已取消'], ['retrying', '等待重试'], ['retry_wait', '等待重试'],
]);

const publishLabels = new Map([
  ['queued', '排队等待上架'], ['leased', '准备上架'], ['running', '正在上架'], ['uncertain', '上架结果待确认'],
]);

function distributionLabel(row: Distribution): string {
  // A previous receipt can coexist with a newer publish job.
  const receipt = row.status === 'listed' ? (row.simulated ? '已模拟刊登' : '已上架')
    : row.status === 'exported' ? '已导出' : '';
  const job = publishLabels.get(row.jobStatus || row.status) ?? (row.inFlight ? '正在安排上架' : '');
  if (receipt && job) return receipt + '，' + job;
  if (job || receipt) return job || receipt;
  if (row.status === 'succeeded') return '已完成刊登';
  if (row.status === 'failed') return '上架失败';
  if (row.status === 'abandoned') return '已放弃';
  return '上架记录待核对';
}

function renderShopEvaluation(data: ProductDetailView, busy: boolean): string {
  const { shopEvaluation: result, shopError, targetId } = state.detail;
  if (!canOperate() || !targetId) return '';
  const retry = `<button type="button" class="btn btn-ghost btn-sm" data-action="${state.detail.error ? 'retry-detail' : 'retry-shop-evaluation'}" ${busy ? 'disabled' : ''}>重新核对</button>`;
  if (shopError) return `<div class="shop-warning" role="alert">店铺重算失败。${esc(shopError)} ${retry}</div>`;
  if (!result) return `<p class="field-hint" role="status">${spinner('spinner-sm')} 正在按店铺费率重算利润…</p>`;
  const tier = feeTierLabel(result.feeTier) || '所选店铺';
  const blocked = result.blockers.length > 0;
  return `<div class="shop-result" aria-live="polite">
    <h4>目标店铺重算 · ${tier}</h4>
    <div class="profit-figures ${result.profitCny === null ? 'is-muted' : result.profitCny < 0 ? 'is-bad' : ''}">
      <div>每件净利润<b>${fmtCny(result.profitCny)}</b></div>
      <div>净利率<b>${fmtPct(result.profitMarginPct)}</b></div>
    </div>
    <p class="field-hint">常规店基准　${fmtCny(data.profitCny)} · ${fmtPct(data.profitMarginPct)}</p>
    ${feeNotice(result)}
    ${result.warnings.map(text => `<p class="field-hint">${esc(text)}</p>`).join('')}
  </div>
  ${blocked ? retry : ''}`;
}

function renderBlockers(data: ProductDetailView): string {
  const issues = new Set(data.exportBlockers.map(b => b.message));
  for (const reason of state.detail.shopEvaluation?.blockers ?? []) issues.add(reason);
  if (!state.detail.confirmed) {
    for (const row of otherShops()) {
      issues.add('「' + shopName(row.shopAccountId, row.shopName) + '」' + distributionLabel(row) + '，请核对重复铺货风险。');
    }
  }
  return issues.size ? `<div class="shop-warning export-blockers" role="status"><strong>导出和刊登前请先解决</strong>
    <ul class="banner-list">${[...issues].map(text => `<li>${esc(text)}</li>`).join('')}</ul></div>` : '';
}

function renderShopWarning(data: ProductDetailView, busy: boolean): string {
  const { targetId, confirmed } = state.detail;
  const conflicts = otherShops();
  if (!targetId || !conflicts.length || !canOperate()) return '';
  const names = conflicts.map(row => shopName(row.shopAccountId, row.shopName)).join('、');
  if (canOverride()) return `<div class="shop-warning">
    <p>${icon('alert')}在本站多家店铺销售时，请更换主图和标题，以防重复铺货。</p>
    <label><input type="checkbox" data-input="cross-shop" data-focus-key="cross-shop" ${confirmed ? 'checked' : ''} ${busy ? 'disabled' : ''}>
      我已确认已更换主图和标题，了解重复铺货风险</label></div>`;
  const info = [
    '商品编号：' + (/^\d+$/.test(data.id) ? data.id : '待确认'),
    '商品名称：' + catalogText(data.titleZh || data.titleVi, '未命名商品'),
    '站点：' + currentSite().name,
    '目标店铺：' + shopName(targetId),
    '已有记录的店铺：' + names,
  ].join('\n');
  return `<div class="shop-warning">
    <p role="alert">${icon('alert')}该商品在本站其他店铺已有记录，跨店放行仅限管理员操作，请复制下方信息联系管理员处理</p>
    <p class="shop-conflict-info">${esc(info)}</p>
    <button type="button" class="btn btn-ghost btn-sm" data-action="copy-shop-conflict" data-focus-key="copy-shop-conflict">复制问题信息</button>
  </div>`;
}

function renderTarget(data: ProductDetailView): string {
  const d = state.detail;
  const { loading, error } = state.shops;
  const choices = activeShops();
  const selected = choices.find(shop => shop.id === d.targetId);
  const busy = d.exporting || d.submitting || d.loading;
  const records = data.shopDistributions;
  if (!canOperate() && !records.length) return '';
  return `<section class="detail-section shop-target" id="detail-target" tabindex="-1">
    <div class="section-head"><h3>${icon('shop')}${canOperate() ? '目标店铺' : '本站分发记录'}</h3>
      ${selected ? `<span class="badge badge-brand">${feeTierLabel(selected.listingTier)}</span>` : ''}</div>
    ${!canOperate() ? '' : loading ? '<p class="dim">正在读取本站店铺…</p>'
      : error ? `<p role="alert">${esc(error)} <button class="btn btn-ghost btn-sm" data-action="retry-shops">重试</button></p>`
      : !choices.length ? '<p>本站没有启用中的店铺。<button class="btn btn-ghost btn-sm" data-action="nav" data-page="shops">查看店铺</button></p>'
      : `<select aria-label="目标店铺" data-input="target-shop" data-focus-key="target-shop" ${d.submitting || d.loading ? 'disabled' : ''}>
        ${choices.length > 1 ? '<option value="">请选择目标店铺</option>' : ''}
        ${choices.map(shop => `<option value="${shop.id}" ${d.targetId === shop.id ? 'selected' : ''}>${esc(shopName(shop.id, shop.shopName))} · ${feeTierLabel(shop.listingTier)}</option>`).join('')}
        </select><p class="field-hint">导出上架包和模拟刊登都会使用这家店铺。</p>`}
    ${selected && !loading && !error ? renderShopEvaluation(data, busy) : ''}
    ${renderShopWarning(data, busy)}
    ${renderComplianceHints()}
    ${records.length ? `<ul class="shop-history">${records.map(row => `<li>
        <span>${esc(shopName(row.shopAccountId, row.shopName))}</span>
        ${row.listingTier ? `<span class="shop-type">${feeTierLabel(row.listingTier)}</span>` : ''}
        <b>${distributionLabel(row)}</b>
      </li>`).join('')}</ul>` : '<p class="field-hint">本站还没有导出或上架记录。</p>'}
  </section>`;
}

function renderShipping(data: ProductDetailView): string {
  const { check, jobs, submitting, loading, exporting } = state.detail;
  const tone = check?.feasible === 'pass' ? 'brand' : check?.feasible === 'warn' ? 'warn' : 'danger';
  const label = check?.feasible === 'pass' ? '通过' : check?.feasible === 'warn' ? '需注意' : '暂不建议';
  const allowed = canPublishProduct(data);
  const reasons = check?.reasons.map(reason => displayText(reason)).filter(Boolean) ?? [];
  const summary = check ? displayText(check.summary || '') : '';
  const hours = check?.estimatedDispatchHours;
  return `<section class="detail-section shipping-section">
    <div class="section-head"><h3>${icon('clock')}48 小时直邮时效预检</h3></div>
    ${check ? `<div class="dispatch dispatch-${tone}">
      <div><strong>${label}</strong>${hours != null ? `　预计 ${esc(hours)} 小时内发货` : ''}</div>
      ${summary && !reasons.includes(summary) ? `<p>${esc(summary)}</p>` : ''}
      ${reasons.map(reason => `<p>${esc(reason)}</p>`).join('')}
    </div>` : `<p class="dim">${check === null ? '暂时读不到时效，请刷新详情重试。' : '正在核对发货时效…'}</p>`}
    <div class="work-actions">
      <div><h4>模拟预检记录（未发真实店铺）</h4><p class="field-hint">未连接真实店铺，只检查能否上架</p></div>
      ${allowed ? `<button type="button" class="btn btn-ghost btn-sm" data-action="simulate-listing"
        ${!shopTarget() || submitting || loading || exporting || state.products.archiving ? 'disabled' : ''}>${icon('shield')}模拟刊登</button>` : ''}
    </div>
    ${jobs?.length ? `<ul class="job-list">${jobs.map(job => `<li>
      <span class="badge badge-${job.status === 'succeeded' ? 'brand' : ['blocked', 'failed'].includes(job.status) ? 'danger' : 'neutral'}">${jobLabels.get(job.status) ?? '等待确认'}</span>
      <time>${esc(fmtTime(job.createdAt))}</time>
      ${job.errorMessage ? `<p>${esc(displayText(job.errorMessage, '请核对商品资料和发货时效。'))}</p>` : ''}
    </li>`).join('')}</ul>`
      : `<p class="field-hint">${jobs === null ? '记录读取失败，请刷新详情重试。' : jobs ? '暂无模拟预检记录' : '正在读取预检记录…'}</p>`}
  </section>`;
}

const renderDetailBody = (data: ProductDetailView): string => {
  const e = data.evaluation;
  const pending = !data.profitConfidence || data.profitConfidence === 'needs_data';
  const precheck = precheckMessage(data);
  const version = digNum(data.raw, 'evaluation', 'version');
  const editable = canEditQuote(data);
  const banners: string[] = [];
  if (data.hasFallbackImage) banners.push(fallbackBanner);
  if (!pending && e.profitRisks.length) {
    banners.push('<div class="banner banner-warn"><div class="banner-icon">' + icon('alert') +
      '</div><div class="banner-body"><b>利润和退货提醒</b><ul class="banner-list">' +
      e.profitRisks.map(r => '<li>' + esc(r) + '</li>').join('') + '</ul></div></div>');
  }
  if (e.unverified) {
    const warnList = e.warnings.length > 0
      ? '<ul class="banner-list">' + e.warnings.map((w) => '<li>' + esc(w) + '</li>').join('') + '</ul>'
      : '<p>有还没核实的费率，或者重量是估算的，请人工确认后再导出上架包。</p>';
    banners.push('<div class="banner banner-warn" role="alert"><div class="banner-icon">' + icon('alert') + '</div><div class="banner-body"><b>这些地方还要核实</b>' + warnList + '</div></div>');
  }
  if (!data.exportBlockers.length && !pending && e.reasons.length > 0) {
    banners.push('<div class="banner banner-danger" role="alert"><div class="banner-icon">' + icon('x-circle') + '</div><div class="banner-body"><b>被拦下 / 需要留意的问题</b><ul class="banner-list">' + e.reasons.map((r) => '<li>' + esc(r) + '</li>').join('') + '</ul></div></div>');
  }
  const quotesBody = data.quotes.length > 0
    ? '<div class="quote-list">' + data.quotes.map(renderQuote).join('') + '</div>'
    : '<div class="empty-inline">暂无 1688 报价。' + (editable ? '可在上方补录已核实的同款货源。' : '') + '</div>';
  const recoSection = data.profitConfidence === 'decidable' && data.recommendation
    ? '<section class="detail-section reco-section"><div class="section-head"><h3>' + icon('sparkles') + ' ' + currentSite().name + '推荐理由</h3>' +
      (data.score !== null ? '<span class="tag">推荐分 ' + esc(fmtPct(data.score <= 1 ? data.score * 100 : data.score, 0)) + '</span>' : '') +
      '</div><p class="reco-text">' + esc(catalogText(data.recommendation)) + '</p></section>'
    : '';
  return [
    renderHero(data),
    precheck ? '<div class="banner banner-danger" role="alert">' + esc(precheck) + '</div>' : '',
    `<div id="detail-profit" tabindex="-1"><div class="section-head"><h3>选品预估 · 常规店基准</h3>${version !== null ? `<span class="tag">利润单 · 第 ${version} 版</span>` : ''}</div>${feeNotice(data)}`,
    renderRisks(data),
    '</div>',
    renderTarget(data),
    renderBlockers(data),
    renderShipping(data),
    banners.join(''),
    recoSection,
    '<section class="detail-section" id="detail-quotes" tabindex="-1">',
    '<div class="section-head"><h3>' + icon('factory') + ' 1688 货源比价</h3><span class="tag">' + data.quotes.length + ' 条报价</span></div>',
    editable ? manualQuote(data) : '',
    quotesBody, editable ? quoteTrial(data) : '',
    '</section>',

    renderClaims(data.claims),
    renderMedia(data),
    '<div class="detail-meta">' + feishuBadge(data.feishuSynced) + '<span class="mono">编号 ' + esc(/^\d+$/.test(data.id) ? data.id : '待确认') + '</span>' +
      (/^\d+$/.test(data.batchRef) ? '<span class="mono">批次 ' + esc(data.batchRef) + '</span>' : '') +
      (data.updatedAt ? '<span>更新 ' + esc(fmtTime(data.updatedAt, false)) + '</span>' : '') + '</div>',
  ].join('');
};

const reviewWarning = (evaluation: EvaluationView): string => {
  const text = evaluation.warnings.join(' ');
  const topics = [
    /费率|手续费|运费|抽成/.test(text) && '费率',
    /汇率/.test(text) && '汇率',
    /重量|包裹/.test(text) && '包裹重量',
    /卖点|依据/.test(text) && '卖点依据',
  ].filter(Boolean);
  return topics.length ? '请再核对' + topics.join('、') + '，确认后会把核对结果记在说明里。'
    : '有些数字还是估算值，请核实后再通过。';
};

const renderReviewForm = (): string => {
  const d = state.detail;
  const approve = d.reviewMode === 'approve';
  const disabled = d.submitting ? ' disabled' : '';
  const items = d.data ? reviewChecks(d.data) : [];
  const count = items.filter((_, i) => d.checked[i]).length;
  const checks = items.map((text, i) =>
    '<label class="risk-check"><input type="checkbox" required data-input="risk-check" data-index="' + i +
      '" data-focus-key="risk-' + i + '"' + (d.checked[i] ? ' checked' : '') + disabled + '><span>' + text + '</span></label>').join('');
  return [
    '<div class="modal-layer review-layer"><div class="modal-overlay" data-action="cancel-review"></div>',
    '<section class="modal" role="dialog" aria-modal="true" aria-labelledby="review-title" data-scroll-key="review-scroll">',
    '<div class="modal-head"><h2 id="review-title">' + (approve ? icon('shield') + ' 拍板前核对' : icon('x-circle') + ' 驳回该商品') + '</h2>',
    '<button type="button" class="icon-btn" data-action="cancel-review" aria-label="关闭核对框"' + disabled + '>' + icon('x') + '</button></div>',
    '<form class="modal-body review-form" data-form="review">',
    '<div class="review-product"><b>' + esc(catalogText(d.data?.titleZh || d.data?.titleVi || "", "未命名商品")) + '</b>' +
      (approve ? '<span class="num" aria-live="polite">已核对 ' + count + ' / ' + items.length + '</span>' : '') + '</div>',
    approve && d.data?.hasFallbackImage ? fallbackBanner : '',
    approve && d.data?.evaluation.unverified ? '<div class="check-note">' + icon('alert') + '<span>' + esc(reviewWarning(d.data.evaluation)) + '</span></div>' : '',
    approve ? '<div class="risk-checks">' + checks + '</div>' : '',
    '<div class="review-fields">',
    '<label class="field"><span class="field-label">确认人（可选）</span>',
    '<div class="input-wrap"><input type="text" data-input="reviewer" data-focus-key="reviewer" value="' + esc(d.reviewer) + '" placeholder="例如：运营小李"' + (d.submitting ? ' disabled' : '') + '></div></label>',
    '<label class="field"><span class="field-label">说明（可选）</span>',
    '<div class="input-wrap"><input type="text" data-input="review-note" data-focus-key="review-note" value="' + esc(d.note) + '" placeholder="' + (approve ? '确认备注' : '驳回原因') + '"' + (d.submitting ? ' disabled' : '') + '></div></label>',
    '</div>',
    '<div class="review-actions">',
    '<button type="submit" class="btn ' + (approve ? 'btn-primary' : 'btn-danger') + '"' + (d.submitting || (approve && (!d.data || !productAllows(d.data, 'canApproveMedia') || count < items.length)) ? ' disabled' : '') + '>' + (d.submitting ? spinner('spinner-sm') + ' 提交中…' : approve ? '确认拍板' : '确认驳回') + '</button>',
    '<button type="button" class="btn btn-ghost" data-action="cancel-review"' + (d.submitting ? ' disabled' : '') + '>取消</button>',
    '</div>',
    '</form></section></div>',
  ].join('');
};

const EXPORT_TIP = '下载打包文件（里面有商品信息表、利润核算单和全部图片，解压就能用）。';

const renderExportButton = (d: typeof state.detail, format: ExportFormat, label: string, cls: string): string => {
  const phase = d.download.format === format ? d.download.phase : 'idle';
  const disabled = d.loading || !canExportProduct(d.data) || d.exporting || d.submitting || !shopTarget();
  const active = phase === 'preparing' || phase === 'downloading';
  const text = active ? progressLabel[phase] : phase === 'failed' ? '重试' + label : label;
  return `<button type="button" class="${cls}" data-action="export-product" data-id="${esc(d.id)}"
    data-format="${format}" data-phase="${phase}" ${disabled ? 'disabled' : ''}>
    ${active ? spinner('spinner-sm') : icon('download')} ${text}</button>`;
};

const renderActionBar = (): string => {
  const d = state.detail;
  const data = d.data;
  const review = productAllows(data, 'canApproveMedia');
  const allowed = canExportProduct(data);
  if (!review && !allowed) return '';
  const selected = activeShops().find(shop => shop.id === d.targetId);
  const targetHint = !selected ? '请选择目标店铺' : d.shopError ? '店铺重算失败，请重试'
    : !d.shopEvaluation ? '正在按目标店铺重算…' : d.shopEvaluation.blockers.length ? '查看导出和刊登前需解决的问题'
    : !shopTarget() ? '请先核对目标店铺和重复铺货风险'
    : '目标店铺 · ' + shopName(selected.id, selected.shopName);
  const note = data?.exportBlockers[0]?.message || '请核对商品资料后再拍板。';
  const confirm = review ? `<button class="btn ${allowed ? 'btn-ghost' : 'btn-primary'}" data-action="review-mode" data-focus-key="review-approve" data-mode="approve" ${d.loading || d.exporting ? 'disabled' : ''}>${icon('check')}${allowed ? '再次核对' : '确认拍板'}</button>` : '';
  const progress = d.download.message || progressLabel[d.download.phase];
  return `<footer class="drawer-actions">
    <p class="drawer-export-hint ${d.download.phase === 'failed' ? 'is-warn' : ''}" role="status">${icon('info')}${progress ? esc(progress) + ' · ' : ''}${allowed ? `<button class="target-link" data-action="jump-section" data-section="target">${esc(targetHint)}</button>` : esc(note)}</p>
    <div class="drawer-action-row"${state.products.archiving || d.submitting ? ' inert' : ''}>
      ${review ? `<button class="btn btn-danger-ghost" data-action="review-mode" data-focus-key="review-reject" data-mode="reject" ${d.loading || d.exporting ? 'disabled' : ''}>驳回</button>` : ''}
      ${allowed ? `<details class="export-options" data-detail-key="export-${esc(d.id)}">
        <summary>更多${icon('chevron-down')}</summary>
        <div class="export-row">
          <p>${EXPORT_TIP}</p>
          ${confirm}
          ${renderExportButton(d, 'csv', '商品表格', 'btn btn-ghost')}
          ${renderExportButton(d, 'profit', '利润单', 'btn btn-ghost')}
          ${renderExportButton(d, 'json', '完整数据', 'btn btn-ghost')}
        </div>
      </details>` : ''}
      ${allowed ? renderExportButton(d, 'zip', '导出上架包', 'btn btn-primary') : confirm}
    </div></footer>`;
};

export const renderDetailDrawer = (): string => {
  const d = state.detail;
  if (!d.open) return '';
  const data = d.data;
  let body = '';
  if (d.loading && !data) {
    body = [
      '<div class="skeleton-card"><div class="skeleton-block"></div></div>',
      '<div class="skeleton-card"><div class="skeleton-row short"></div><div class="skeleton-block tall"></div></div>',
      '<div class="skeleton-card"><div class="skeleton-row short"></div><div class="skeleton-block tall"></div></div>',
    ].join('');
  } else if (d.error && !data) {
    body = '<div class="empty-card"><div class="empty-icon is-danger">' + icon('alert') + '</div><h2>商品详情读不出来</h2><p>' + esc(d.error) + '</p><div class="empty-actions"><button class="btn btn-primary" data-action="retry-detail">' + icon('refresh') + ' 重试</button></div></div>';
  } else if (data) {
    body = renderDetailBody(data);
  }
  return [
    '<div class="drawer-layer"' + (d.reviewMode || state.modal ? ' inert' : '') + '>',
    '<div class="drawer-overlay" data-action="close-drawer"></div>',
    '<aside class="drawer" role="dialog" aria-modal="true" aria-label="选品决策单">',
    '<div class="drawer-head">',
    '<div class="drawer-topline"><span class="drawer-kicker">' + icon('studio') + ' 选品决策单</span>',
    '<div class="drawer-head-actions">',
    data ? archiveButton(data, true) : '',
    '<button type="button" class="icon-btn" data-action="retry-detail" title="刷新详情" aria-label="刷新详情"' + (d.loading || d.submitting || d.exporting ? ' disabled' : '') + '>' + (d.loading ? spinner() : icon('refresh')) + '</button>',
    '<button type="button" class="icon-btn" data-action="close-drawer" data-focus-key="drawer-close" title="关闭" aria-label="关闭详情"' + (d.submitting ? ' disabled' : '') + '>' + icon('x') + '</button>',
    '</div></div>',
    d.error && data ? '<div class="error-inline">' + icon('alert') + '<span>' + esc(d.error) + '</span></div>' : '',
    '</div>',
    '<div class="drawer-scroll" data-scroll-key="drawer-scroll">' + body + '</div>',
    data && canOperate() ? renderActionBar() : '',
    '</aside>',
    '</div>',
    d.reviewMode && data && productAllows(data, 'canApproveMedia') ? renderReviewForm() : '',
  ].join('');
};
