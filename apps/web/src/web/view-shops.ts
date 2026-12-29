import { catalogText, displayText, esc } from './format.js';
import { siteInfo } from './sites.js';
import { icon, spinner } from './icons.js';
import { currentSite, canManageProviders, state } from './store.js';
import type { Shop, ShopStatus } from './types.js';

const statusNames: Record<ShopStatus, string> = {
  active: '启用中', paused: '已暂停', revoked: '已停用', pending: '待启用',
};
export const tierName = (tier: Shop['listingTier']) => tier === 'mall' ? '品牌旗舰店' : '普通店';
export function shopName(id: number, name?: string | null): string {
  const label = state.shops.items.find(shop => shop.id === id)?.shopName || name || '';
  const fallback = '店铺 ' + id;
  return /^(manual|tiktok)-[a-z]{2}-/i.test(label) ? fallback : catalogText(label, fallback);
}

export function renderComplianceHints(): string {
  const site = currentSite();
  const hints = site.complianceHints.map(hint => displayText(hint
    .replace(/\s*FDA\s*认证类目需提前备案/g, '食品药品监管部门要求认证的商品需提前备案')
    .replace(/清真与\s*NPRA\s*化妆品备案/g, '清真认证和化妆品备案')
    .replace(/\s*HSA\s*与安全标识/g, '卫生科学局的规定和安全标识')
    .replace(/\bFDA\b/g, '食品药品监管部门')
    .replace(/\bNPRA\b/g, '药品监管部门')
    .replace(/\bHSA\b/g, '卫生科学局')
    .replace(/特货通道/g, '特殊货物运输通道'))).filter(Boolean);
  const lines = hints.length ? hints : siteInfo(site.code).complianceHints;
  return `<aside class="site-compliance"><strong>${icon('shield')}本站合规提醒</strong>
    <span>${lines.map(esc).join(' · ')}</span></aside>`;
}

function renderShop(shop: Shop, disabled: boolean): string {
  const active = shop.status === 'active';
  const toggle = active ? '暂停' : '启用';
  const name = esc(shopName(shop.id, shop.shopName));
  return `<article class="card shop-card">
    <div class="shop-title"><span class="shop-icon">${icon('shop')}</span>
      <div><h2>${name}</h2><span class="shop-type">${tierName(shop.listingTier)}</span></div>
      <span class="badge badge-${active ? 'brand' : shop.status === 'paused' ? 'warn' : 'neutral'}">${statusNames[shop.status] ?? '待核对'}</span>
    </div>
    <p class="shop-auth">${icon(shop.hasCredentials ? 'shield' : 'lock')}${shop.hasCredentials ? '已绑定授权' : '未绑定正式授权'}</p>
    ${shop.notes ? `<p class="shop-notes">${esc(shop.notes)}</p>` : ''}
    ${canManageProviders() ? `<div class="shop-actions">
      <button class="btn btn-ghost btn-sm" data-action="shop-toggle" data-id="${shop.id}" aria-label="${toggle}${name}" data-focus-key="toggle-${shop.id}" ${disabled ? 'disabled' : ''}>${toggle}</button>
      <button class="btn btn-ghost btn-sm" data-action="shop-edit" data-id="${shop.id}" aria-label="编辑${name}" data-focus-key="edit-${shop.id}" ${disabled ? 'disabled' : ''}>${icon('edit')}编辑</button>
    </div>` : ''}
  </article>`;
}

export function renderShops(): string {
  const { items, loading, error } = state.shops;
  const busy = loading || state.connection === 'checking';
  const disabled = busy || state.connection !== 'online';
  return `<section class="page-head">
    <div><h1>店铺管理</h1><p class="page-sub">${currentSite().name} · 本站店铺共用选品池，导出或模拟刊登时可选择启用中的店铺。</p></div>
    <div class="page-head-actions">
      <button class="btn btn-ghost" data-action="refresh-current" ${busy ? 'disabled' : ''}>${busy ? spinner() : icon('refresh')}刷新</button>
      ${canManageProviders() ? `<button class="btn btn-primary" data-action="shop-create" data-focus-key="add-shop" ${disabled ? 'disabled' : ''}>${icon('plus')}新增店铺</button>` : ''}
    </div></section>
    ${error && items.length ? `<p class="error-inline" role="alert">${esc(error)}</p>` : ''}
    ${items.length ? `<div class="shop-grid">${items.map(shop => renderShop(shop, disabled)).join('')}</div>`
      : busy ? '<div class="skeleton-card"><div class="skeleton-block"></div></div>'
      : error || state.connection === 'offline' ? `<section class="card empty-card">
        <div class="empty-icon">${icon('wifi-off')}</div><h2>暂时读不到店铺列表</h2>
        <p>${esc(error || '连接失败，请检查网络后重试。')}</p>
        <div class="empty-actions"><button class="btn btn-primary" data-action="refresh-current">${icon('refresh')}重试连接</button></div></section>`
      : `<section class="card empty-card empty-card-illustrated">
        <img class="empty-art" src="./assets/sail-empty.webp" alt="">
        <h2>本站还没有店铺</h2><p>${canManageProviders() ? '点上方「新增店铺」开始设置。' : '请联系管理员添加店铺。'}</p></section>`}`;
}

export function renderShopDialog(shop?: Shop): string {
  const status = shop?.status ?? 'active';
  return `<div class="modal-layer">
    <div class="modal-overlay" data-action="close-modal"></div>
    <section class="modal work-dialog" role="dialog" aria-modal="true" aria-labelledby="shop-title">
      <div class="modal-head"><h2 id="shop-title">${icon('shop')}${shop ? '编辑店铺' : '新增店铺'}</h2>
        <button class="icon-btn" aria-label="关闭" data-action="close-modal">${icon('x')}</button></div>
      <form class="modal-body work-form" data-form="shop" novalidate>
        <label class="field"><span class="field-label">店铺名称</span>
          <input name="shopName" data-focus-key="shop-name" required maxlength="60" value="${esc(shop?.shopName)}" placeholder="填写方便识别的店名"></label>
        <label class="field"><span class="field-label">所属站点</span>
          <select name="siteCode" ${shop ? 'disabled' : ''}>${state.sites.map(site =>
            `<option value="${site.code}" ${site.code === (shop?.siteCode ?? state.activeSite) ? 'selected' : ''}>${site.name}</option>`).join('')}</select></label>
        <label class="field"><span class="field-label">店铺类型</span>
          <select name="listingTier"><option value="non_mall">普通店</option>
            <option value="mall" ${shop?.listingTier === 'mall' ? 'selected' : ''}>品牌旗舰店</option></select></label>
        <label class="field"><span class="field-label">状态</span>
          <select name="status">${Object.entries(statusNames).filter(([key]) => key !== 'pending' || status === key).map(([key, label]) =>
            `<option value="${key}" ${key === status ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
        <label class="field"><span class="field-label">备注</span>
          <textarea rows="3" name="notes" maxlength="1000" placeholder="可填写主营品类或分工">${esc(shop?.notes)}</textarea></label>
        <p class="error-box" role="alert" hidden></p>
        <div class="modal-actions"><button class="btn btn-ghost" type="button" data-action="close-modal">取消</button>
          <button class="btn btn-primary" type="submit">保存店铺</button></div>
      </form>
    </section></div>`;
}
