import { BRAND_NAME } from './brand.js';
import { asNumber, catalogText, esc, feeNotice, feeTierLabel, fmtCny, fmtPct, fmtTime, productImageSrc, safeHttpUrl } from './format.js';
import { icon, spinner } from './icons.js';
import { renderComplianceHints, shopName } from './view-shops.js';
import { hasGrant, currentSite, state } from './store.js';
import type { ExportPack, ListingStatus } from './types.js';
import { cover } from './view-products.js';

const statuses = {
  exported: ['待上架', 'warn'],
  listed: ['已上架', 'brand'],
  failed: ['上架失败', 'danger'],
  abandoned: ['已放弃', 'neutral'],
} as const;

export function isListingStatus(value: string): value is ListingStatus {
  return Object.hasOwn(statuses, value);
}

export function listingLink(value: string | null): string {
  const href = safeHttpUrl(value);
  if (!href.startsWith('https://')) return '';
  const url = new URL(href);
  return url.username || url.password ? '' : href;
}

function size(bytes: number) {
  if (bytes < 1024) return bytes + ' 字节';
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' 千字节';
  return (bytes / 1048576).toFixed(1) + ' 兆字节';
}

const productName = (pack: ExportPack) => catalogText(pack.productTitleZh || pack.productTitle, '未命名商品');

function shopPill(pack: ExportPack): string {
  const name = pack.shopAccountId ? shopName(pack.shopAccountId, pack.shopName) : '未指定店铺';
  const tier = feeTierLabel(pack.feeTier);
  return `<span class="shop-pill">${icon('shop')}${esc(name)}${tier ? ' · ' + tier : ''}</span>`;
}

function renderPack(pack: ExportPack): string {
  const [label, tone] = isListingStatus(pack.listingStatus) ? statuses[pack.listingStatus] : ['待核对', 'neutral'];
  const link = listingLink(pack.platformListingUrl);
  const profit = asNumber(pack.netProfitCny);
  const rate = asNumber(pack.netMarginRate);
  const name = productName(pack);
  return `<article class="card pack-row">
    <div class="pack-product">
      ${cover(productImageSrc(pack.productId, pack.sourceImageProxyUrl, pack.coverUrl), name)}
      <div><h3>${esc(name)}</h3>${shopPill(pack)}
        <p>${esc(pack.exportedBy || BRAND_NAME)} 于 ${esc(fmtTime(pack.exportedAt))} 导出</p>
        ${feeNotice(pack)}
      </div>
    </div>
    <div class="pack-profit">
      <span>${pack.evaluationVersion == null ? '利润待核对' : '利润单 · 第 ' + esc(pack.evaluationVersion) + ' 版'}</span>
      <b class="${profit !== null && profit < 0 ? 'text-danger' : profit ? 'text-profit' : ''}">${fmtCny(profit)} <small>净利率 ${fmtPct(rate === null ? null : rate * 100)}</small></b>
    </div>
    <div class="pack-files">
      <span>${icon('file')} ${esc(size(pack.zipSizeBytes))} · ${esc(pack.fileManifest.length)} 个文件</span>
      <small>文件识别码 ${esc(pack.exportHash.slice(0, 10))}</small>
    </div>
    <div class="pack-actions">
      <span class="badge badge-${tone}">${label}</span>
      ${hasGrant('canExport') ? `<button class="btn btn-ghost btn-sm" data-action="receipt" data-focus-key="receipt-${esc(pack.id)}" data-id="${esc(pack.id)}">${icon('edit')}回填上架回执</button>` : ''}
    </div>
    ${link || pack.platformItemId || pack.receiptNote ? `<div class="pack-receipt">
      ${link ? `<a href="${esc(link)}" target="_blank" rel="noopener noreferrer nofollow">查看上架商品 ${icon('external')}</a>` : ''}
      ${pack.platformItemId ? `<span>平台商品编号 ${esc(pack.platformItemId)}</span>` : ''}
      ${pack.receiptNote ? `<span>备注　${esc(pack.receiptNote)}</span>` : ''}
    </div>` : ''}
  </article>`;
}

export function renderExports(): string {
  const { items, loading, status, error, shopAccountId } = state.exports;
  const filtered = status || shopAccountId;
  const filters = [['', ['全部']], ...Object.entries(statuses)] as const;
  const busy = loading || state.connection === 'checking';
  return `<section class="page-head">
    <div><h1>导出与上架</h1><p class="page-sub">${currentSite().name} · 按上架包核对导出时的利润和手动上架结果。</p></div>
    <div class="page-head-actions"><span class="count-pill">${items.length} 个上架包</span>
      <button class="btn btn-ghost" data-action="refresh-current" ${busy ? 'disabled' : ''}>${busy ? spinner() : icon('refresh')}刷新</button>
    </div>
  </section>
  ${renderComplianceHints()}
  <div class="pack-toolbar">
  <div class="pack-filters" role="group" aria-label="按上架状态筛选">
    ${filters.map(([value, [label]]) => `<button class="filter-tab" data-action="filter-exports" data-status="${value}"
      aria-pressed="${status === value}">${label}</button>`).join('')}
  </div>
  <select class="shop-filter" data-input="export-shop" data-focus-key="export-shop" aria-label="按店铺筛选">
    <option value="">全部店铺</option>
    ${state.shops.items.map(shop => `<option value="${shop.id}" ${shop.id === shopAccountId ? 'selected' : ''}>${esc(shopName(shop.id, shop.shopName))}</option>`).join('')}
  </select></div>
  ${state.shops.error ? `<p class="error-inline" role="alert">${esc(state.shops.error)}</p>` : ''}
  ${error ? `<div class="error-inline">${icon('alert')}${esc(error)}<button class="btn btn-ghost" data-action="refresh-current">重试</button></div>` : ''}
  ${items.length ? `<div class="pack-list">${items.map(renderPack).join('')}</div>`
    : busy ? '<div class="skeleton-card"><div class="skeleton-block"></div></div>'
    : error || state.connection === 'offline' ? ''
    : `<section class="card empty-card empty-card-illustrated"><img class="empty-art" src="./assets/sail-empty.webp" alt="" aria-hidden="true" loading="lazy" decoding="async" />
      <h2>${filtered ? '没有符合条件的上架包' : '还没有导出记录'}</h2>
      <p>${filtered ? '换个店铺或上架状态看看。' : '在选品池导出上架包后，这里会留下记录。'}</p>
      <div class="empty-actions">${filtered ? '<button class="btn btn-ghost" data-action="filter-exports" data-status="" data-reset="true">查看全部</button>'
        : '<button class="btn btn-primary" data-action="nav" data-page="products">进入选品池</button>'}</div></section>`}`;
}

export function renderReceipt(pack: ExportPack): string {
  return `<div class="modal-layer">
    <div class="modal-overlay" data-action="close-modal"></div>
    <section class="modal work-dialog" role="dialog" aria-modal="true" aria-labelledby="receipt-title">
      <div class="modal-head"><h2 id="receipt-title">${icon('edit')}回填上架回执</h2>
        <button class="icon-btn" aria-label="关闭" data-action="close-modal">${icon('x')}</button></div>
      <form class="modal-body work-form" data-form="receipt">
        <p>${shopPill(pack)} ${esc(productName(pack))} <span class="dim">· ${esc(fmtTime(pack.exportedAt))} 导出</span></p>
        ${feeNotice(pack)}
        <label class="field"><span class="field-label">上架状态</span>
          <select name="listingStatus" required>${Object.entries(statuses).map(([value, [label]]) =>
            `<option value="${value}" ${pack.listingStatus === value ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
        <label class="field"><span class="field-label">商品链接</span>
          <input type="url" name="platformListingUrl" maxlength="500" placeholder="https://…" value="${esc(pack.platformListingUrl ?? '')}"></label>
        <label class="field"><span class="field-label">平台商品编号</span>
          <input name="platformItemId" maxlength="128" value="${esc(pack.platformItemId ?? '')}"></label>
        <label class="field"><span class="field-label">备注</span>
          <textarea rows="3" name="receiptNote" maxlength="300" placeholder="可记录失败原因或后续安排">${esc(pack.receiptNote ?? '')}</textarea></label>
        <div class="modal-actions"><button type="button" class="btn btn-ghost" data-action="close-modal">取消</button>
          <button class="btn btn-primary" type="submit">保存回执</button></div>
      </form>
    </section></div>`;
}
