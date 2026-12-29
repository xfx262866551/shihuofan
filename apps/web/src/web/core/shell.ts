import { checkApiBase, getApiBase } from '../api.js';
import { BRAND_NAME } from '../brand.js';
import { clampNum, esc, fmtCny } from '../format.js';
import { icon, spinner } from '../icons.js';
import { currentSite, hasGrant, canManageMembers, canOperate, canVisit, canManageProviders, workspaceReady, PAGE_TITLES, state } from '../store.js';
import type { ModalState, PageKey } from '../types.js';
import { accountArea, permissionCard, renderAccount, renderAuth, renderPassword, renderPasswordBlocked } from '../view-auth.js';
import { renderBudget } from '../view-budget.js';
import { renderDetailDrawer, renderGridPreview } from '../view-detail.js';
import { renderExports, renderReceipt } from '../view-exports.js';
import { renderFees } from '../view-fees.js';
import { renderMonitor } from '../view-monitor.js';
import { renderGlossaryModal } from '../view-onboarding.js';
import { renderProductImport, renderProducts } from '../view-products.js';
import { renderProviders } from '../view-providers.js';
import { renderShopDialog, renderShops } from '../view-shops.js';
import { renderMemberDialog, renderUsers } from '../view-users.js';
import { updateTrial } from '../domains/products/trial.js';
import { stopTransition, transition, type RenderOptions } from './motion.js';

// ---------------------------------------------------------------------------
// Render with UI state capture / restoration
// ---------------------------------------------------------------------------

interface UiSnapshot {
  focus: { attr: 'focusKey' | 'id'; value: string; start: number | null; end: number | null } | null;
  details: Record<string, boolean>;
  scrolls: Record<string, number>;
  windowY: number;
}

let lastPageRendered = '';
let drawerWasOpen = false;
let lastModalSig = '';
let modalOpener: UiSnapshot['focus'] = null;

function captureUi(): UiSnapshot {
  let focus: UiSnapshot['focus'] = null;
  const active = document.activeElement;
  if (active instanceof HTMLElement && active.dataset.focusKey) {
    focus = { attr: 'focusKey', value: active.dataset.focusKey, start: null, end: null };
  }
  if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement || active instanceof HTMLSelectElement) {
    const fk = active.dataset.focusKey ?? '';
    const key = fk || active.id;
    if (key) {
      focus = {
        attr: fk ? 'focusKey' : 'id',
        value: key,
        start: 'selectionStart' in active ? active.selectionStart : null,
        end: 'selectionEnd' in active ? active.selectionEnd : null,
      };
    }
  }
  const details: Record<string, boolean> = {};
  document.querySelectorAll<HTMLDetailsElement>('details[data-detail-key]').forEach((el) => {
    const key = el.dataset.detailKey;
    if (key) details[key] = el.open;
  });
  const scrolls: Record<string, number> = {};
  document.querySelectorAll<HTMLElement>('[data-scroll-key]').forEach((el) => {
    const key = el.dataset.scrollKey;
    if (key) scrolls[key] = el.scrollTop;
  });
  return { focus, details, scrolls, windowY: window.scrollY };
}

export function focusByKey(key: string): boolean {
  const candidates = document.querySelectorAll<HTMLElement>('[data-focus-key]');
  for (const el of candidates) {
    if (el.dataset.focusKey === key) {
      el.focus({ preventScroll: true });
      return true;
    }
  }
  return false;
}

function restoreUi(snap: UiSnapshot, options: RenderOptions): void {
  // Restore focus + caret
  if (snap.focus) {
    let target: HTMLElement | null = null;
    if (snap.focus.attr === 'id') target = document.getElementById(snap.focus.value);
    else {
      for (const el of document.querySelectorAll<HTMLElement>('[data-focus-key]')) {
        if (el.dataset.focusKey === snap.focus.value) { target = el; break; }
      }
    }
    if (target) {
      target.focus({ preventScroll: true });
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
        try {
          if (snap.focus.start !== null && snap.focus.end !== null) {
            target.setSelectionRange(snap.focus.start, snap.focus.end);
          }
        } catch { /* non-text input types */ }
      }
    }
  }
  // Restore <details> open state
  document.querySelectorAll<HTMLDetailsElement>('details[data-detail-key]').forEach((el) => {
    const key = el.dataset.detailKey;
    if (key && key in snap.details) el.open = snap.details[key] ?? false;
  });
  // Restore scroll containers + autoscroll logs
  document.querySelectorAll<HTMLElement>('[data-scroll-key]').forEach((el) => {
    const key = el.dataset.scrollKey;
    if (el.dataset.autoscroll === '1') {
      el.scrollTop = el.scrollHeight;
    } else if (key && key in snap.scrolls) {
      el.scrollTop = snap.scrolls[key] ?? 0;
    }
  });
  // Window scroll
  if (options.resetScroll) window.scrollTo(0, 0);
  else window.scrollTo(0, snap.windowY);
  // Explicit focus request (modal inputs)
  if (options.focusKey) focusByKey(options.focusKey);
}

// ---------------------------------------------------------------------------
// Shell fragments
// ---------------------------------------------------------------------------

export const NAV_ITEMS: Array<{ page: PageKey; icon: string; short: string }> = [
  { page: 'monitor', icon: 'radar', short: '今日选品' },
  { page: 'products', icon: 'gallery', short: '选品池' },
  { page: 'exports', icon: 'package', short: '导出与上架' },
  { page: 'shops', icon: 'shop', short: '店铺' },
  { page: 'fees', icon: 'tag', short: '费率' },
  { page: 'budget', icon: 'wallet', short: '预算' },
  { page: 'providers', icon: 'settings', short: '服务' },
  { page: 'users', icon: 'members', short: '成员' },
];

const brand = `<span class="brand-mark">${icon('studio')}</span><b>${esc(BRAND_NAME)}</b>`;

function siteSwitcher(position: 'rail' | 'head'): string {
  if (!state.sites.length) return '';
  const options = state.sites.map(site =>
    `<option value="${site.code}" ${site.code === state.activeSite ? 'selected' : ''}>${site.name}</option>`).join('');
  return `<label class="site-switch">${icon('exchange')}
    <select aria-label="切换站点" data-input="site" data-focus-key="site-${position}" ${state.connection === 'checking' ? 'disabled' : ''}>${options}</select>
    ${icon('chevron-down')}</label>`;
}

function siteBadge(): string {
  const status = state.connection === 'checking' ? '连接中' : state.connection === 'offline' ? '未连接'
    : state.health?.ok === false ? '连接异常'
    : state.runForm.triggerMode === 'sandbox' || /mock|sandbox|demo|dev/.test(state.health?.mode ?? '') ? '演示' : '正式';
  return `<button type="button" class="site" data-focus-key="site-settings" data-action="open-connection" aria-label="后台 · ${status}，连接设置">
    <i class="status-dot ${state.connection === 'online' && state.health?.ok ? 'online' : ''}"></i>
    后台 · ${status}${icon('chevron-down')}</button>`;
}

function sidebarHtml(): string {
  const links = NAV_ITEMS.filter(item => canVisit(item.page)).map(({page, icon: symbol}) =>
    (page === 'shops' ? '<div class="side-section-label">经营设置</div>' : '') +
    `<button type="button" class="side-link" data-action="nav" data-focus-key="side-${page}" data-page="${page}" ${state.page === page ? 'aria-current="page"' : ''}>
      ${icon(symbol)}${PAGE_TITLES[page]}</button>`).join('');
  const budget = state.budget.policy;
  const used = budget ? budget.settledCny + budget.reservedCny : 0;
  return `<aside class="sidebar">
    <div class="brand">${brand}</div>
    ${siteSwitcher('rail')}
    <nav aria-label="主导航">
      <div class="side-section-label">选品工作台</div>
      ${canManageProviders() ? `<button class="side-link" data-action="show-guide">${icon('guide')}新手引导</button>` : ''}
      ${links}
    </nav>
    <div class="side-foot">
      ${budget ? `<button class="side-budget" data-focus-key="side-budget" data-action="nav" data-page="budget">
        <span>${budget.fuseTripped ? '已暂停扣费' : '今日可用'}<b>${fmtCny(budget.remainingCny)}</b></span>
        <span class="mini-progress"><i style="width:${clampNum(100 * used / (budget.dailyLimitCny || 1), 0, 100)}%"></i></span>
        <small>已用及冻结 ${fmtCny(used)} / ${fmtCny(budget.dailyLimitCny)}</small>
      </button>` : ''}
      <button class="side-link" data-action="open-glossary" data-focus-key="side-glossary">${icon('info')}选品词典</button>
      ${siteBadge()}
      ${accountArea()}
    </div></aside>`;
}

function topbarHtml(): string {
  return `<header class="mobile-head">
    <button class="brand" data-focus-key="mobile-home" aria-label="${esc(BRAND_NAME)}，今日选品" data-action="nav" data-page="monitor">${brand}</button>
    ${siteSwitcher('head')}
    ${accountArea(true) || siteBadge()}
    <button class="icon-btn" data-action="open-glossary" data-focus-key="head-glossary" aria-label="选品词典">${icon('info')}</button>
  </header>`;
}

function bottomNavHtml(): string {
  const items = NAV_ITEMS.slice(0, 3).map((item) => {
    const active = state.page === item.page;
    return '<button type="button" class="bottom-link' + (active ? ' is-active' : '') + '" data-action="nav" data-focus-key="bottom-' + item.page + '" data-page="' + item.page + '">' +
      '<span class="bottom-ic">' + icon(item.icon) + '</span><span class="bottom-label">' + esc(item.short) + '</span></button>';
  }).join('');
  const settings = '<button class="bottom-link' + (NAV_ITEMS.slice(3).some(item => item.page === state.page) ? ' is-active' : '') +
    '" data-action="settings" data-focus-key="mobile-settings" aria-haspopup="dialog"><span class="bottom-ic">' +
    icon('settings') + '</span><span class="bottom-label">经营设置</span></button>';
  return '<nav class="bottom-nav"' + (state.detail.open || state.modal ? ' inert' : '') + ' aria-label="移动端导航">' + items + settings + '</nav>';
}

function connectionBannerHtml(): string {
  if (state.connection !== 'offline') return '';
  return [
    '<div class="conn-banner" role="alert">',
    '<div class="conn-icon">' + icon('wifi-off') + '</div>',
    '<div class="conn-body"><b>连不上后台服务</b>',
    '<p>请检查连接地址，确认选品服务已启动。</p></div>',
    '<div class="conn-actions">',
    '<button type="button" class="btn btn-primary btn-sm" data-action="reconnect">' + icon('refresh') + ' 重试连接</button>',
    '<button type="button" class="btn btn-ghost btn-sm" data-action="open-connection">' + icon('settings') + ' 改连接地址</button>',
    '</div>',
    '</div>',
  ].join('');
}

function connectionDraftHint(): string {
  const draft = state.apiBaseDraft.trim() || '/api';
  const check = checkApiBase(draft);
  const parts: string[] = [];
  if (!check.ok) {
    parts.push('<div class="error-box">' + esc(check.reason || '连接地址填得不对') + '</div>');
  } else if (check.remote) {
    let host = check.base;
    try { host = new URL(check.base).host; } catch { host = check.base; }
    parts.push(
      '<label class="confirm-line"><input type="checkbox" data-input="api-confirm"' + (state.apiBaseConfirmRemote ? ' checked' : '') + '>' +
      '<span>我确认改用外部网址 <code>' + esc(host) + '</code>：选品资料和新填的服务授权码都会发到这个地址。</span></label>',
    );
  }
  if (state.apiBaseError && state.apiBaseError !== check.reason) {
    parts.push('<div class="error-box">' + esc(state.apiBaseError) + '</div>');
  }
  return parts.join('');
}

function modalHtml(): string {
  const m: ModalState = state.modal;
  if (!m) return '';
  if (m.kind === 'review-grid') return renderGridPreview();
  if (m.kind === 'shop') return canManageProviders() ? renderShopDialog(m.shop) : '';
  if (m.kind === 'settings') return `<div class="modal-layer">
    <div class="modal-overlay" data-action="close-modal"></div>
    <section class="modal modal-sm" role="dialog" aria-modal="true" aria-label="经营设置">
      <div class="modal-head"><h2>经营设置</h2><button class="icon-btn" data-action="close-modal" data-focus-key="modal-close" aria-label="关闭">${icon('x')}</button></div>
      <nav class="modal-body mobile-settings">${NAV_ITEMS.slice(3).filter(item => canVisit(item.page)).map(item =>
        `<button class="btn btn-ghost" data-action="nav" data-focus-key="settings-${item.page}" data-page="${item.page}" ${item.page === state.page ? 'aria-current="page"' : ''}>
          ${icon(item.icon)}${PAGE_TITLES[item.page]}</button>`).join('')}</nav>
    </section></div>`;
  if (m.kind === 'product-import') return hasGrant('canEditQuote') ? renderProductImport() : '';
  if (m.kind === 'receipt') return hasGrant('canExport') ? renderReceipt(m.pack) : '';
  if (m.kind === 'member') return renderMemberDialog(m);
  if (m.kind === 'password') return renderPassword();
  if (m.kind === 'account') return renderAccount();
  if (m.kind === 'glossary') return renderGlossaryModal();
  if (m.kind === 'connection') {
    const busy = state.connection === 'checking';
    const currentLabel = state.connection === 'online' ? '已连接' : state.connection === 'offline' ? '未连接' : '检测中…';
    const currentCls = state.connection === 'online' ? 'text-ok' : state.connection === 'offline' ? 'text-danger' : 'text-muted';
    return [
      '<div class="modal-layer">',
      '<div class="modal-overlay" data-action="close-modal"></div>',
      '<div class="modal" role="dialog" aria-modal="true" aria-label="连接设置">',
      '<div class="modal-head"><h2>' + icon('server') + ' 连接设置（一般不用改）</h2>',
      '<button type="button" class="icon-btn" data-action="close-modal" data-focus-key="modal-close" aria-label="关闭">' + icon('x') + '</button></div>',
      '<form class="modal-body" data-form="connection">',
      '<p class="modal-desc">通常使用默认地址即可。连接其他电脑时，请填写可信的加密网址并勾选确认。设置仅保存在本机。</p>',
      '<label class="field"><span class="field-label">连接地址</span>',
      '<div class="input-wrap has-icon-left">' + icon('link') + '<input type="text" spellcheck="false" autocomplete="offline" data-input="api-base" data-focus-key="api-base" value="' + esc(state.apiBaseDraft) + '" placeholder="使用默认地址或填写完整网址"' + (busy ? ' disabled' : '') + '></div></label>',
      '<div class="quick-row">',
      '<button type="button" class="preset-chip" data-action="api-preset" data-value="/api"' + (busy ? ' disabled' : '') + '>默认地址</button>',
      '<button type="button" class="preset-chip" data-action="api-preset" data-value="http://127.0.0.1:3001/api"' + (busy ? ' disabled' : '') + '>本机地址</button>',
      '</div>',
      connectionDraftHint(),
      '<div class="conn-current"><span>当前连接</span><b class="' + currentCls + '">' + currentLabel + '</b><code class="mono">' + esc(getApiBase()) + '</code></div>',
      state.lastError ? '<div class="error-box">' + esc(state.lastError) + '</div>' : '',
      '<div class="modal-actions">',
      '<button type="submit" class="btn btn-primary"' + (busy ? ' disabled' : '') + '>' + (busy ? spinner('spinner-sm') + ' 连接中…' : icon('check') + ' 保存并重连') + '</button>',
      '<button type="button" class="btn btn-ghost" data-action="close-modal"' + (busy ? ' disabled' : '') + '>取消</button>',
      '</div>',
      '</form>',
      '</div>',
      '</div>',
    ].join('');
  }
  return [
    '<div class="modal-layer">',
    '<div class="modal-overlay" data-action="close-modal"></div>',
    '<div class="modal modal-sm" role="alertdialog" aria-modal="true" aria-label="' + esc(m.title) + '">',
    '<div class="modal-head"><h2>' + icon('alert') + ' ' + esc(m.title) + '</h2>',
    '<button type="button" class="icon-btn" data-action="close-modal" data-focus-key="modal-close" aria-label="关闭">' + icon('x') + '</button></div>',
    '<div class="modal-body">',
    '<p class="modal-desc">' + esc(m.message) + '</p>',
    '<div class="modal-actions">',
    '<button type="button" class="btn ' + (m.danger ? 'btn-danger' : 'btn-primary') + '" data-action="confirm-accept" data-focus-key="modal-confirm">' + esc(m.confirmText) + '</button>',
    '<button type="button" class="btn btn-ghost" data-action="close-modal" data-focus-key="modal-cancel">取消</button>',
    '</div>',
    '</div>',
    '</div>',
    '</div>',
  ].join('');
}

function pageLoading(): boolean {
  if (state.connection === 'checking') return true;
  if (state.connection !== 'online' || !canVisit(state.page)) return false;
  switch (state.page) {
    case 'monitor': return state.runs.loading || state.schedule.loading || state.budget.loading;
    case 'products': return state.products.loading || state.products.refreshing;
    case 'exports': return state.exports.loading || state.shops.loading;
    default: return state[state.page].loading;
  }
}

function pageHtml(): string {
  if (!state.sites.length) {
    return '<section class="card empty-card"><h2>暂无可用站点</h2><p>请联系管理员启用站点后重试。</p>' +
      '<div class="empty-actions"><button class="btn btn-primary" data-action="reconnect">重新读取站点</button></div></section>';
  }
  if (!canVisit(state.page)) return permissionCard();
  switch (state.page) {
    case 'shops': return renderShops();
    case 'users': return renderUsers();
    case 'products': return renderProducts();
    case 'exports': return renderExports();
    case 'providers': return renderProviders();
    case 'budget': return renderBudget();
    case 'fees': return renderFees();
    default: return renderMonitor();
  }
}

let renderedDialog: ModalState = null;
function modalSignature(): string {
  return state.detail.reviewMode ?? (state.modal ? state.modal.kind + (state.modal.kind === 'confirm' ? state.modal.title : '') : '');
}

export function render(options: RenderOptions = {}): void {
  const app = document.getElementById('app');
  if (!app) return;
  // Keep the original animation running through session and site discovery.
  if (state.connection === 'checking' && (!state.auth || workspaceReady()) && app.querySelector('.boot-screen')) return;
  const forced = state.auth?.authRequired && state.auth.user?.mustChangePassword;
  // Leave credential forms in the DOM while polling. Never serialize password values.
  if (state.modal && state.modal === renderedDialog && app.querySelector('.account-dialog,.work-dialog')) return;
  if (!workspaceReady()) {
    stopTransition();
    lastPageRendered = '';
    drawerWasOpen = false;
    modalOpener = null;
    renderedDialog = state.modal;
    document.body.classList.remove('has-drawer');
    document.body.classList.toggle('has-modal', !!state.modal || !!forced);
    lastModalSig = '';
    if (forced) {
      if (app.querySelector('.forced-password')) return;
      const blocked = state.auth?.user?.role === 'viewer';
      document.title = '修改密码 · ' + BRAND_NAME;
      app.innerHTML = blocked ? renderPasswordBlocked() : renderPassword(true);
      app.querySelector('.account-dialog')?.classList.add('forced-password');
      if (!blocked) app.querySelector<HTMLInputElement>('input')?.focus();
    } else if (!state.auth?.authRequired || !app.querySelector('.auth-form')) {
      app.innerHTML = renderAuth() + modalHtml();
      if (state.modal?.kind === 'connection') focusByKey('api-base');
    }
    return;
  }
  const login = !lastPageRendered && !!app.querySelector('.auth-form,.forced-password');
  const change = !lastPageRendered ? (login ? 'login' : undefined)
    : lastPageRendered !== state.page ? 'route'
    : drawerWasOpen !== state.detail.open ? 'drawer'
    : lastModalSig !== modalSignature() ? 'modal' : undefined;
  transition(change, options, next => paintWorkspace(app, next, login));
}

function paintWorkspace(app: HTMLElement, options: RenderOptions, login: boolean): void {
  const snap = captureUi();
  renderedDialog = state.modal;
  // Keep in-progress edits through polling, including incomplete numeric values.
  const drafts = Array.from(app.querySelectorAll<HTMLFormElement>('details[open] form[data-draft-key], form[data-form="manual-quote"]'));
  const trialValues = Array.from(document.querySelectorAll<HTMLInputElement | HTMLSelectElement>('.quote-trial input,.quote-trial select'), input => input.value);
  const drawerJustOpened = state.detail.open && !drawerWasOpen;
  drawerWasOpen = state.detail.open;
  const modalSig = modalSignature();
  const modalJustOpened = Boolean(modalSig) && modalSig !== lastModalSig;
  if (modalSig && !lastModalSig) modalOpener = snap.focus;
  if (!modalSig && lastModalSig) {
    snap.focus = modalOpener;
    modalOpener = null;
  }
  lastModalSig = modalSig;
  const pageChanged = login || (!!lastPageRendered && lastPageRendered !== state.page);
  lastPageRendered = state.page;
  
  app.innerHTML = [
    '<div class="app-shell"' + (state.detail.open || state.modal ? ' inert' : '') + '>',
    sidebarHtml(),
    '<div class="main-wrap">',
    topbarHtml(),
    '<main class="content" id="main" tabindex="-1" data-focus-key="main" aria-busy="' + pageLoading() + '">',
    connectionBannerHtml(),
    !canOperate() && !canManageProviders() && !canManageMembers() ? '<span class="role-pill readonly-badge">' + icon('lock') + '只读账号</span>' : '',
    '<div class="page" data-page="' + state.page + '">' + pageHtml() + '</div>',
    '</main>',
    '</div>',
    '</div>',
    bottomNavHtml(),
    renderDetailDrawer(),
    modalHtml(),
  ].join('');
  document.body.classList.toggle('has-drawer', state.detail.open);
  document.body.classList.toggle('has-modal', state.modal !== null || !!state.detail.reviewMode);
  document.title = PAGE_TITLES[state.page] + (state.sites.length ? ' · ' + currentSite().name : '') + ' · ' + BRAND_NAME;
  for (const form of app.querySelectorAll<HTMLFormElement>('form[data-draft-key]')) {
    const draft = drafts.find(previous => previous.dataset.draftKey === form.dataset.draftKey);
    if (draft) form.replaceWith(draft);
  }
  // Never serialize an unsaved password into HTML during polling.
  document.querySelectorAll<HTMLInputElement>('[data-input="provider-api-key"]').forEach(input => {
    input.value = state.providers.drafts[input.dataset.providerId ?? '']?.apiKey ?? '';
  });
  if (trialValues.length && !drawerJustOpened) {
    document.querySelectorAll<HTMLInputElement | HTMLSelectElement>('.quote-trial input,.quote-trial select').forEach((input,i) => {
      input.value = trialValues[i] ?? '';
    });
    updateTrial();
  }
  restoreUi(snap, options);
  if (pageChanged && document.activeElement === document.body) {
    focusByKey('main');
  }
  if (drawerJustOpened) {
    const closeBtn = document.querySelector<HTMLElement>('.drawer [data-action="close-drawer"]');
    closeBtn?.focus({ preventScroll: true });
  }
  if (state.detail.reviewMode && !document.activeElement?.closest('.review-layer')) {
    focusByKey(state.detail.reviewMode === 'approve' ? 'risk-0' : 'reviewer');
  }
  if (modalJustOpened) {
    const layer = document.querySelector('.modal-layer');
    if (layer?.querySelector('.account-dialog')) layer.querySelector<HTMLElement>('input:not([type=radio]),input:checked,button[type=submit],.account-actions button')?.focus({ preventScroll: true });
    else if (state.modal?.kind === 'shop') focusByKey('shop-name');
    else if (state.modal?.kind === 'settings') layer?.querySelector<HTMLElement>('[data-page]')?.focus();
    else if (layer?.querySelector('.work-dialog')) layer.querySelector<HTMLElement>('select, textarea')?.focus({ preventScroll: true });
    else if (state.modal?.kind === 'connection') focusByKey('api-base');
    else if (state.modal?.kind === 'glossary') document.querySelector<HTMLElement>('.modal [data-action="close-modal"]')?.focus({ preventScroll: true });
    else if (state.modal?.kind === 'review-grid') focusByKey('modal-close');
    else if (state.modal?.kind === 'confirm' && (state.modal.action === 'paid-probe' || state.modal.action === 'regenerate-main')) {
      document.querySelector<HTMLElement>('.modal-actions [data-action="close-modal"]')?.focus({ preventScroll: true });
    } else focusByKey('modal-confirm');
  }
  options.afterRender?.();
}
