// Page 2: selection pool grid with filters.

import type { ProductView } from './types.js';
import {
  esc, fmtCny, fmtInt, fmtPct, fmtSiteMoney, safeLocalImageSrc, feeNotice, asString, catalogText, archiveFilterLabel,
} from './format.js';
import { advise, decisions, precheckMessage, tiers, type Advice, type Decision } from './decision.js';
import { icon, spinner } from './icons.js';
import { currentSite, productAllows, hasGrant, canArchiveRejected, canOperate, canManageProviders, PRODUCT_TABS, state } from './store.js';
import type { ProductTab } from './store.js';

export const matchesTab = (product: ProductView, tab: ProductTab): boolean =>
  tab === 'all' || product.gate === tab;

const matchesQuery = (product: ProductView, q: string): boolean => {
  const needle = q.trim().toLowerCase();
  if (!needle) return true;
  const haystack = [
    product.titleVi, product.titleZh, product.id, product.batchRef, product.category,
    product.riskTags.join(' '), product.gateText,
  ].join(' ').toLowerCase();
  return needle.split(/\s+/).every((part) => haystack.includes(part));
};

const selectProducts = () => {
  const { q, tab, decision } = state.filters;
  const rows = state.products.items.filter(p => matchesTab(p, tab) && matchesQuery(p, q))
    .map(product => ({ product, advice: advise(product, state.tier) }));
  const counts = { all: rows.length, try: 0, watch: 0, pending: 0, skip: 0 };
  for (const row of rows) counts[row.advice.key]++;
  const visible = rows.filter(row => decision === 'all' || row.advice.key === decision)
    .sort((a, b) => decisions[a.advice.key].order - decisions[b.advice.key].order);
  return { visible, counts };
};

export const visibleProducts = (): ProductView[] => selectProducts().visible.map(row => row.product);

export const missingActions = (p: ProductView, inDrawer = false): string => {
  const reasons = p.missingDataReasons;
  const actions: string[] = [];
  const jump = (section: string, label: string) => '<button type="button" class="btn btn-ghost btn-sm" data-action="' +
    (inDrawer ? 'jump-section' : 'open-product') + '" data-section="' + section + '" data-id="' + esc(p.id) + '">' + label + '</button>';
  const fee = reasons.some(r => r.startsWith('fee_rule_missing'));
  if (fee || reasons.includes('missing_fx')) {
    actions.push('<button type="button" class="btn btn-ghost btn-sm" data-action="nav" data-page="fees">' +
      (fee ? (canManageProviders() ? '去补费用规则' : '查看费用规则') : '去查汇率') + '</button>');
  }
  if (reasons.includes('source_unmatched')) actions.push(jump('quotes', '核对候选报价'));
  if (reasons.includes('missing_evidence')) actions.push(jump('claims', '核对卖点依据'));
  if (!actions.length) actions.push(jump(inDrawer ? 'quotes' : '', inDrawer ? '核对货源资料' : '查看缺少的资料'));
  return actions.length ? '<div class="missing-actions">' + actions.join('') + '</div>' : '';
};

export function verdict(p: ProductView, advice: Advice) {
  if (p.statusRaw === 'archived') return { label: p.statusText, tone: 'neutral' };
  if (p.gate === 'sensitive' || p.gate === 'duplicate' || p.statusRaw === 'rejected' ||
      (advice.key !== 'pending' && p.gate === 'block' && advice.key !== 'skip')) {
    return { label: '已拦截', tone: p.gate === 'duplicate' ? 'neutral' : 'danger' };
  }
  return decisions[advice.key];
}

export function cover(url: string, title: string) {
  const src = safeLocalImageSrc(url);
  return `<div class="product-cover">
    ${src ? `<img class="cover-img" src="${esc(src)}" alt="${esc(title)}" loading="lazy" decoding="async" referrerpolicy="no-referrer">` : ''}</div>`;
}

export const tierPicker = (prefix: string) => `<div class="tier-row">
  <b>商品定位</b>
  <div class="choice-pills" role="group" aria-label="商品定位">
    ${(['traffic','profit','test'] as const).map(key => `<button type="button" data-action="set-tier" data-value="${key}" data-focus-key="${prefix}-${key}" aria-pressed="${state.tier === key}">${tiers[key].label}</button>`).join('')}
  </div>
  <span>净利率 ≥ ${tiers[state.tier].min}%</span>
</div>`;

export function archiveButton(p: ProductView, inDrawer = false): string {
  if (!productAllows(p, 'canArchive')) return '';
  const restore = p.statusRaw === 'archived';
  const label = restore ? (inDrawer ? '恢复显示' : '恢复') : (inDrawer ? '归档隐藏' : '归档');
  const disabled = state.products.archiving || (inDrawer && (state.detail.loading || state.detail.submitting || state.detail.exporting));
  return `<button type="button" class="btn btn-ghost btn-sm archive-button" data-action="${restore ? 'unarchive-product' : 'archive-product'}"
    data-id="${esc(p.id)}" ${disabled ? 'disabled' : ''}>${icon(restore ? 'restore' : 'archive')}${label}</button>`;
}

const renderCard = ({ product: p, advice }: { product: ProductView; advice: Advice }): string => {
  const meta = verdict(p, advice);
  const name = catalogText(p.titleZh || p.titleVi, '未命名商品');
  const precheck = precheckMessage(p);
  const pending = advice.key === 'pending';
  const archive = archiveButton(p);
  return `<article class="product-card card${archive ? ' has-archive' : ''}">
    ${cover(p.imageUrl, name)}
    <div class="product-main">
      <div class="product-tags"><span class="badge badge-${meta.tone}">${esc(meta.label)}</span>
        ${p.dataEnvironment === 'sandbox' ? '<span class="tag tag-warn">演示数据</span>' : ''}
        ${p.statusRaw === 'archived' ? '' : '<span>' + esc(p.statusText) + '</span>'}
        ${p.hasFallbackImage ? '<span class="tag tag-warn">占位图待换</span>' : ''}
      </div>
      <h3><button class="detail-link" data-focus-key="product-${esc(p.id)}" data-action="open-product" data-id="${esc(p.id)}" aria-label="查看商品详情：${esc(name)}">${esc(name)}</button></h3>
      <p class="product-foot"><span>售价 ${fmtSiteMoney(p.price, p.currency)}</span><span>拿货 ${fmtCny(p.primaryPriceCny)}</span><span>销量 ${fmtInt(p.sales)}</span></p>
      <p class="decision-reason ${precheck ? 'text-danger' : ''}">${esc(precheck || advice.reason)}</p>
      ${feeNotice(p)}
      ${p.exportBlockers.length ? `<span class="tag tag-warn">导出前待核对 ${p.exportBlockers.length} 项</span>`
        : productAllows(p, 'canExport') ? '<span class="tag tag-ok">可选店导出</span>' : ''}
      ${pending ? missingActions(p) : ''}
    </div>
    <div class="metrics-row ${pending || p.profitCny === null ? 'is-muted' : p.profitCny < 0 ? 'is-bad' : ''}">
      <div>预估净利润<b>${fmtCny(p.profitCny)}</b></div>
      <div>净利率<b>${fmtPct(p.profitMarginPct)}</b></div>
      ${archive}
    </div>${icon('chevron-right','row-arrow')}
  </article>`;
};

const renderFilters = (counts: Record<Decision | 'all', number>): string => {
  const searching = state.products.loading || state.products.refreshing;
  const { archivedCount, archiving } = state.products;
  const { archived } = state.filters;
  return [
    '<div class="filter-card">',
    '<div class="pool-toolbar">',
    tierPicker('tier'),
    '<div class="pool-archive-actions">',
    hasGrant('canEditQuote') && state.environment === 'live' && !archived ? `<button type="button" class="btn btn-ghost btn-sm" data-action="product-import" data-focus-key="product-import">${icon('upload')}导入选品表</button>` : '',
    canArchiveRejected() ? `<button type="button" class="btn btn-ghost btn-sm" data-action="archive-rejected" data-focus-key="archive-rejected" ${archiving ? 'disabled' : ''}>${icon('archive')}归档已拦截商品</button>` : '',
    archived ? '<button type="button" class="btn btn-ghost btn-sm" data-action="toggle-archive">返回选品池</button>' : '',
    `<button type="button" class="filter-tab archive-filter" data-action="toggle-archive" data-focus-key="archive-filter" aria-pressed="${archived}">${archiveFilterLabel(archivedCount)}</button>`,
    '</div></div>',
    '<div class="filter-tabs" role="group" aria-label="按选品建议筛选">',
    (['all', 'try', 'watch', 'pending', 'skip'] as const).map(key =>
      '<button type="button" class="filter-tab" aria-pressed="' + (state.filters.decision === key) + '" data-action="set-decision" data-decision="' + key + '">' +
      (key === 'all' ? '全部' : key === 'watch' ? '待复核' : decisions[key].label) +
      '<span class="tab-count num">' + counts[key] + '</span></button>').join(''),
    '</div>',
    '<div class="search-box">',
    '<span class="search-icon">' + icon('search') + '</span>',
    '<input type="search" class="search-input" data-input="search" data-focus-key="product-search" placeholder="搜索商品名称" value="' + esc(state.filters.q) + '" aria-label="搜索商品" autocomplete="off">',
    searching ? '<span class="search-busy">' + spinner('spinner-sm') + '</span>' : '',
    state.filters.q ? '<button type="button" class="search-clear" data-action="clear-search" aria-label="清除搜索">' + icon('x') + '</button>' : '',
    '</div>',
    '<label class="gate-wrap">' + icon('filter') + '<select class="gate-select" data-input="gate" aria-label="按利润和合规结果筛选">' +
      PRODUCT_TABS.map(tab => '<option value="' + tab.key + '"' + (state.filters.tab === tab.key ? ' selected' : '') + '>' +
        esc(tab.key === 'all' ? '全部结果' : tab.label) + '</option>').join('') + '</select></label>',
    '</div>',
  ].join('');
};

const renderSkeletonGrid = (): string =>
  '<div class="product-grid">' + Array.from({ length: 6 }).map(() =>
    '<div class="product-card skeleton-card"><div class="skeleton-cover"></div><div class="product-body"><div class="skeleton-row"></div><div class="skeleton-row short"></div><div class="skeleton-row"></div></div></div>',
  ).join('') + '</div>';

export const productSample = () => {
  const site = currentSite();
  const price = site.decimals ? '129.90' : '129000';
  return `商品编号,商品名称,售价（${site.currencyName}）,销量,类目,主图链接,品牌,货物类型\n10001,棉麻收纳袋,${price},320,家居收纳,,,`;
};

export function renderProductImport(): string {
  return `<div class="modal-layer">
    <div class="modal-overlay" data-action="close-modal"></div>
    <section class="modal work-dialog" role="dialog" aria-modal="true" aria-labelledby="import-title">
      <div class="modal-head"><h2 id="import-title">${icon('upload')}导入选品表</h2>
        <button class="icon-btn" aria-label="关闭" data-action="close-modal">${icon('x')}</button></div>
      <form class="modal-body work-form" data-form="product-import">
        <label class="field"><span class="field-label">选择表格（.csv）</span>
          <input type="file" accept=".csv,text/csv" data-input="product-file"></label>
        <div class="section-head"><label class="field-label" for="selection-table">或直接粘贴表格内容</label>
          <button type="button" class="btn btn-ghost btn-sm" data-action="product-sample">${icon('file')}填入示例行</button></div>
        <textarea name="csv" id="selection-table" rows="7" required spellcheck="false" placeholder="保留第一行表头，每行一款商品，用英文逗号分隔。"></textarea>
        <p class="modal-desc">商品编号要唯一，名称和售价必填。售价用${currentSite().currencyName}，${currentSite().decimals ? '最多两位小数' : '只填整数'}，销量填件数。其余列可留空。每次最多 1000 款，文件不超过 1 兆。</p>
        <p class="error-box" data-import-error role="alert" hidden></p>
        <div class="modal-actions"><button type="button" class="btn btn-ghost" data-action="close-modal">取消</button>
          <button type="submit" class="btn btn-primary">导入选品池</button></div>
      </form>
    </section></div>`;
}

export const renderProducts = (): string => {
  const { items, loading, error, loaded, total } = state.products;
  const { visible, counts } = selectProducts();
  const head = [
    '<section class="page-head">',
    '<div class="page-head-main">',
    '<h1>选品池</h1>',
    state.filters.archived ? '<p class="page-sub">这些商品已从选品池隐藏，后续选品仍会跳过重复款。</p>' :
      '<p class="page-sub">' + currentSite().name + ' · 售价以' + currentSite().currencyName + '显示。按商品定位筛选，点开决策单核对货源和利润。</p>',
    '</div>',
    '<div class="page-head-actions">',
    '<span class="count-pill"><b class="num">' + esc(fmtInt(total || items.length)) + '</b> 个商品</span>',
    '<button class="btn btn-ghost" data-action="refresh-products"' + (loading || state.products.refreshing ? ' disabled' : '') + '>' + (loading || state.products.refreshing ? spinner('spinner-sm') : icon('refresh')) + ' 刷新</button>',
    '</div>',
    '</section>',
    `<div class="environment-row">
      <div class="choice-pills" role="group" aria-label="商品数据">
        ${(['live', 'sandbox'] as const).map(env => `<button type="button" data-action="switch-environment"
          data-env="${env}" data-focus-key="env-${env}" aria-pressed="${state.environment === env}">${env === 'live' ? '正式数据' : '演示数据'}</button>`).join('')}
      </div>
      ${state.environment === 'sandbox' ? '<span class="badge badge-warn" role="status">仅供演示，不能正式上架</span>' : ''}
    </div>`,
  ].join('');

  if (state.connection === 'offline' && items.length === 0) {
    return head + [
      '<section class="card empty-card">',
      '<div class="empty-icon">' + icon('wifi-off') + '</div>',
      '<h2>连不上后台服务，暂时看不到商品</h2>',
      '<p>请确认后台程序已经启动，或者改一下连接地址后重新连接。</p>',
      state.lastError ? '<div class="error-box">' + esc(state.lastError) + '</div>' : '',
      '<div class="empty-actions"><button class="btn btn-primary" data-action="reconnect">' + icon('refresh') + ' 重试连接</button>',
      '<button class="btn btn-ghost" data-action="open-connection">' + icon('settings') + ' 打开连接设置</button></div>',
      '</section>',
    ].join('');
  }

  let body = '';
  if (loading && items.length === 0 && !loaded) {
    body = renderSkeletonGrid();
  } else if (error && items.length === 0) {
    body = '<section class="card empty-card"><div class="empty-icon is-danger">' + icon('alert') + '</div><h2>商品列表读不出来</h2><p>' + esc(error) + '</p><div class="empty-actions"><button class="btn btn-primary" data-action="refresh-products">' + icon('refresh') + ' 重试</button></div></section>';
  } else if (items.length === 0 && !state.filters.q.trim() && state.filters.archived) {
    body = '<section class="card empty-card"><div class="empty-icon">' + icon('archive') + '</div><h2>还没有已归档的商品</h2></section>';
  } else if (items.length === 0 && !state.filters.q.trim() && state.products.archivedCount > 0) {
    body = '<section class="card empty-card empty-card-illustrated"><img class="empty-art" src="./assets/sail-empty.webp" alt="" aria-hidden="true" loading="lazy" decoding="async" /><h2>选品池暂时是空的</h2><p>点「已归档」可以查看隐藏的商品。</p></section>';
  } else if (items.length === 0 && !state.filters.q.trim()) {
    body = '<section class="card empty-card empty-card-illustrated"><img class="empty-art" src="./assets/sail-empty.webp" alt="" aria-hidden="true" loading="lazy" decoding="async" /><h2>这里还没有商品</h2>' +
      (canOperate() ? '<p>到「今日选品」开始第一轮，候选商品会出现在这里。</p><div class="empty-actions"><button class="btn btn-primary" data-action="nav" data-page="monitor">' + icon('play') + ' 去自动选品</button></div>' : '<p>同事完成选品后，候选商品会出现在这里。</p>') + '</section>';
  } else if (visible.length === 0) {
    const hasFilter = state.filters.q.trim() !== '' || state.filters.tab !== 'all' || state.filters.decision !== 'all';
    body = '<section class="card empty-card"><div class="empty-icon">' + icon('search') + '</div><h2>没有符合条件的商品</h2><p>' + (hasFilter ? '尝试更换筛选标签或清空搜索关键词。' : '暂无候选商品。') + '</p><div class="empty-actions">' + (hasFilter ? '<button class="btn btn-primary" data-action="reset-filters">' + icon('refresh') + ' 清除筛选</button>' : '') + '</div></section>';
  } else {
    body = '<div class="product-grid">' + visible.map(renderCard).join('') + '</div>';
  }

  const footerNote = items.length > 0
    ? '<p class="list-foot">当前显示 ' + visible.length + ' / ' + items.length + ' 个商品' + (asString(state.filters.q) ? ' · 搜索「' + esc(state.filters.q) + '」' : '') + '</p>'
    : '';
  return head + renderFilters(counts) + body + footerNote;
};
