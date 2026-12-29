import { advanceEpoch, sequence } from './requests.js';
import { api, getApiBase } from '../api.js';
import { loadBudget, saveBudget } from '../domains/budget.js';
import { loadExports, readSelectionFile, submitWorkDialog } from '../domains/exports.js';
import { loadFees, findFee, openFeeEdit, cancelFeeEdit, toggleFeeVerified, saveFeeEdit, submitFeeCreate, refreshFx, submitFeeImport, downloadFeeTemplate } from '../domains/fees.js';
import { loadUsers } from '../domains/members.js';
import { changeArchive } from '../domains/products/archive.js';
import { switchTargetShop, quoteRequired, updateProduct, jumpToSection, fetchDetail, openDetail, closeDetail, cancelReview, submitReview, regenerateMedia } from '../domains/products/detail.js';
import { exportFormatOf, exportCurrent } from '../domains/products/export.js';
import { switchEnvironment, searchTimer, setArchiveFilter, loadProducts, scheduleSearch } from '../domains/products/pool.js';
import { refreshShopEvaluation } from '../domains/products/shop-evaluation.js';
import { loadProviders, findProvider, toggleProvider, setProviderMode, saveProvider, testProvider, clearProviderKey } from '../domains/providers.js';
import { saveSchedule, submitRun } from '../domains/runs.js';
import { loadShops, saveShop, toggleShop } from '../domains/shops.js';
import { submitAccount } from '../domains/users.js';
import { updateTrial } from '../domains/products/trial.js';
import { clampNum } from '../format.js';
import { isRunActive } from '../normalize.js';
import { currentSite, isProviderDirty, feesBusy, canArchiveRejected, canManageMembers, canOperate, canProbePaid, canManageProviders, workspaceReady, hasGrant, canOverride, productAllows, feeDraftFor, PRODUCT_TABS, reviewChecks, resetManualRun, setChoice, state } from '../store.js';
import { isListingStatus } from '../view-exports.js';
import { writeOnboardingPref } from '../view-onboarding.js';
import { productSample } from '../view-products.js';
import { errMessage, renderToasts, toast, isCancelled, handleError } from './feedback.js';
import { onPageEnter, navigate, parseHashPage } from './router.js';
import { signedOut, reconnect, refreshCurrent, switchSite, saveConnection } from './session.js';
import { focusByKey, NAV_ITEMS, render } from './shell.js';

function findActionElement(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof Element)) return null;
  return target.closest<HTMLElement>('[data-action]');
}

async function handleAction(action: string, el: HTMLElement, event: Event): Promise<void> {
  const ds = el.dataset;
  if (document.querySelector('.account-dialog [aria-busy],.work-dialog [aria-busy]') && ['close-modal', 'logout'].includes(action)) return;
  if (!canManageProviders() && /^(provider-|fee-|budget-|refresh-providers)/.test(action)) return;
  if (!canOperate() && action === 'set-run-mode') return;
  switch (action) {
    case 'logout':
      if (!state.auth?.user || !state.auth.authRequired) return;
      try {
        await api.logout();
        signedOut(false);
      } catch (err) {
        if (state.auth?.user && !isCancelled(err)) toast('error', errMessage(err));
      }
      break;
    case 'account':
    case 'password':
      if (!state.auth?.user || !state.auth.authRequired) return;
      state.modal = { kind: action };
      render();
      break;
    case 'refresh-users':
      await loadUsers();
      break;
    case 'member': {
      if (!canManageMembers()) return;
      const mode = ds.mode;
      if (mode === 'create') state.modal = { kind: 'member', mode };
      else if (mode === 'role' || mode === 'toggle' || mode === 'reset') {
        const id = Number(ds.id);
        if (!state.users.items.some(user => user.id === id)) return;
        state.modal = { kind: 'member', mode, id };
      }
      render();
      break;
    }
    case 'shop-create':
    case 'shop-edit': {
      if (!canManageProviders() || state.page !== 'shops' || state.shops.loading || state.connection !== 'online') return;
      const shop = state.shops.items.find(item => String(item.id) === ds.id);
      if (action === 'shop-edit' && !shop) return;
      state.modal = shop ? { kind: 'shop', shop } : { kind: 'shop' };
      render();
      break;
    }
    case 'shop-toggle':
      if (state.page === 'shops') await toggleShop(Number(ds.id));
      break;
    case 'settings':
      state.modal = { kind: 'settings' };
      render();
      break;
    case 'nav': {
      const page = NAV_ITEMS.find(item => item.page === ds.page)?.page;
      if (page) await navigate(page);
      break;
    }
    case 'open-connection':
      state.apiBaseDraft = getApiBase();
      state.apiBaseConfirmRemote = false;
      state.apiBaseError = '';
      state.modal = { kind: 'connection' };
      render();
      break;
    case 'open-glossary':
      state.modal = { kind: 'glossary' };
      render();
      break;
    case 'show-guide':
      state.onboarding.pref = false;
      writeOnboardingPref(false);
      await navigate('monitor');
      render();
      document.querySelector('.onboard-card')?.scrollIntoView({ block: 'start' });
      break;
    case 'toggle-onboarding': {
      const current = el.getAttribute('aria-expanded') === 'false';
      state.onboarding.pref = !current;
      writeOnboardingPref(!current);
      render();
      break;
    }
    case 'close-modal':
      if (state.connection === 'checking' && state.modal?.kind === 'connection') break;
      dismissModal();
      break;
    case 'api-preset':
      state.apiBaseDraft = ds.value ?? '';
      state.apiBaseConfirmRemote = false;
      state.apiBaseError = '';
      render({ focusKey: 'api-base' });
      break;
    case 'confirm-accept': {
      const modal = state.modal;
      if (!modal || modal.kind !== 'confirm') break;
      state.modal = null;
      if (modal.action === 'clear-key') await clearProviderKey(modal.providerId);
      else if (modal.action === 'paid-probe') await testProvider(modal.providerId, true);
      else if (modal.action === 'regenerate-main') await regenerateMedia('main', modal.productId);
      else if (modal.action === 'archive-rejected' && canArchiveRejected()) await changeArchive('rejected');
      else render();
      break;
    }
    case 'toast-close': {
      const id = Number(ds.id);
      const idx = state.toasts.findIndex((t) => t.id === id);
      if (idx >= 0) state.toasts.splice(idx, 1);
      renderToasts();
      break;
    }
    case 'reconnect':
      await reconnect(true);
      break;
    case 'refresh-current':
      await refreshCurrent();
      break;
    case 'refresh-monitor':
      await onPageEnter('monitor', true);
      break;
    case 'refresh-products':
      await loadProducts(true);
      break;
    case 'product-import':
      if (!hasGrant('canEditQuote') || state.environment !== 'live' || state.page !== 'products') return;
      state.modal = { kind: 'product-import' };
      render();
      break;
    case 'product-sample': {
      if (!hasGrant('canEditQuote') || state.modal?.kind !== 'product-import') return;
      const target = document.querySelector<HTMLTextAreaElement>('#selection-table');
      if (target) {
        target.value = productSample();
        target.form!.querySelector<HTMLElement>('[data-import-error]')!.hidden = true;
        target.focus();
      }
      break;
    }
    case 'filter-exports': {
      const status = ds.status;
      if (status === undefined || (status !== '' && !isListingStatus(status))) return;
      if (ds.reset && state.exports.shopAccountId !== null) {
        advanceEpoch('shop');
        resetManualRun();
        state.exports.shopAccountId = null;
      }
      state.exports.status = status;
      state.exports.items = [];
      await loadExports();
      break;
    }
    case 'receipt': {
      if (!hasGrant('canExport') || state.page !== 'exports') return;
      const pack = state.exports.items.find(item => String(item.id) === ds.id);
      if (!pack) return;
      state.modal = { kind: 'receipt', pack };
      render();
      break;
    }
    case 'evaluate-product':
    case 'simulate-listing':
      await updateProduct(action);
      break;
    case 'refresh-providers':
      await loadProviders(true);
      break;
    case 'refresh-budget':
      await loadBudget(true);
      break;
    case 'refresh-fees':
      await loadFees(true);
      break;
    case 'fee-toggle-verify':
      if (ds.id) await toggleFeeVerified(ds.id);
      break;
    case 'fee-edit':
      if (ds.id) openFeeEdit(ds.id);
      break;
    case 'fee-cancel-edit':
      cancelFeeEdit();
      break;
    case 'fee-save-edit':
      if (ds.id) await saveFeeEdit(ds.id);
      break;
    case 'fee-refresh-fx':
      await refreshFx();
      break;
    case 'fee-download-template':
      downloadFeeTemplate();
      break;
    case 'fee-import-clear':
      if (!state.fees.importSubmitting) {
        state.fees.importCsv = '';
        state.fees.importResult = null;
        state.fees.importError = '';
        render();
      }
      break;
    case 'clear-run-keyword':
      state.runForm.keyword = '';
      render({ focusKey: 'run-keyword' });
      break;
    case 'set-run-mode': {
      const mode = ds.mode === 'sandbox' ? 'sandbox' : 'auto';
      if (state.runs.submitting || (state.activeRun && isRunActive(state.activeRun.status))) break;
      if (state.runForm.triggerMode !== mode) state.runForm.keyword = '';
      state.runForm.triggerMode = mode;
      render();
      break;
    }
    case 'select-run':
      if (ds.runId) {
        state.selectedRunId = ds.runId;
        render();
        document.querySelector('.run-card')?.scrollIntoView({ block: 'nearest' });
      }
      break;
    case 'set-tier':
      setChoice('tier', ds.value);
      render({ focusKey: ds.focusKey });
      break;
    case 'switch-environment':
      await switchEnvironment(ds.env);
      break;
    case 'toggle-archive':
      if (state.connection === 'offline') {
        toast('error', '连不上后台，读不到商品列表');
        break;
      }
      setArchiveFilter(!state.filters.archived);
      void loadProducts(true);
      focusByKey('archive-filter');
      break;
    case 'archive-rejected':
      if (!canArchiveRejected() || state.products.archiving) break;
      state.modal = {
        kind: 'confirm', action: 'archive-rejected', title: '归档已拦截商品',
        message: '确认将本站全部已拦截/淘汰的商品归档隐藏？后台仍会记住去重，不会重复花钱。',
        confirmText: '确认归档', danger: false,
      };
      render();
      break;
    case 'archive-product':
    case 'unarchive-product':
      event.stopPropagation();
      if (ds.id) await changeArchive({ id: ds.id, archived: action === 'archive-product' });
      break;
    case 'set-decision': {
      const key = ds.decision;
      if (key === 'try' || key === 'watch' || key === 'pending' || key === 'skip' || key === 'all') {
        state.filters.decision = key;
        render();
        document.querySelector<HTMLElement>('.filter-tabs .filter-tab[aria-pressed="true"]')?.focus({ preventScroll: true });
      }
      break;
    }
    case 'clear-search':
      state.filters.q = '';
      if (searchTimer !== null) window.clearTimeout(searchTimer);
      render();
      await loadProducts(true);
      break;
    case 'reset-filters':
      state.filters.q = '';
      state.filters.tab = 'all';
      state.filters.decision = 'all';
      if (searchTimer !== null) window.clearTimeout(searchTimer);
      render();
      await loadProducts(true);
      break;
    case 'open-product':
      if (ds.id) openDetail(ds.id, ds.section);
      break;
    case 'jump-section':
      jumpToSection(ds.section);
      break;
    case 'close-drawer':
      if (!state.detail.submitting) closeDetail();
      break;
    case 'retry-shops':
      if (state.detail.open) await loadShops(true);
      break;
    case 'retry-shop-evaluation':
      if (!state.detail.submitting && !state.detail.exporting) {
        void refreshShopEvaluation();
        render();
      }
      break;
    case 'retry-detail':
      if (state.detail.id) await fetchDetail(state.detail.id);
      break;
    case 'regenerate-media':
      if (ds.slot) await regenerateMedia(ds.slot);
      break;
    case 'preview-grid':
      if (state.detail.data?.reviewGrid?.url && !state.modal && !state.detail.reviewMode) {
        state.modal = { kind: 'review-grid' };
        render();
      }
      break;
    case 'review-mode':
      if (!state.detail.data || state.detail.loading || state.detail.submitting || state.products.archiving || state.detail.exporting) break;
      if (!productAllows(state.detail.data, 'canApproveMedia')) break;
      state.detail.checked = [];
      state.detail.reviewMode = ds.mode === 'reject' ? 'reject' : 'approve';
      render();
      break;
    case 'cancel-review':
      cancelReview();
      break;
    case 'copy-shop-conflict': {
      const info = el.closest('.shop-warning')?.querySelector('.shop-conflict-info')?.textContent;
      if (!info || !canOperate() || canOverride()) return;
      try {
        await navigator.clipboard.writeText(info);
        toast('success', '问题信息已复制，请发给管理员。');
      } catch {
        toast('error', '复制失败，请手动选中上方信息复制。');
      }
      break;
    }
    case 'export-product':
      await exportCurrent(exportFormatOf(ds.format));
      break;
    case 'provider-toggle':
      if (ds.id) await toggleProvider(ds.id);
      break;
    case 'provider-mode':
      if (ds.id) await setProviderMode(ds.id, ds.mode === 'live' ? 'live' : 'mock');
      break;
    case 'provider-save':
      if (ds.id) await saveProvider(ds.id);
      break;
    case 'provider-test':
      if (ds.id) await testProvider(ds.id);
      break;
    case 'provider-paid-test': {
      const p = ds.id ? findProvider(ds.id) : undefined;
      if (!p || !canProbePaid(p) || state.providers.busy[p.id]) break;
      state.modal = {
        kind: 'confirm', action: 'paid-probe', providerId: p.id, title: '确认付费实测？',
        message: '将使用已保存的设置，实际使用一次「' + p.label + '」，费用从今日预算中扣除。只想检查能否连接，请取消后选择「检查连接」。',
        confirmText: '确认付费实测', danger: false,
      };
      render();
      break;
    }
    case 'provider-clear-key': {
      const p = ds.id ? findProvider(ds.id) : undefined;
      if (!p) break;
      state.modal = {
        kind: 'confirm',
        title: '清掉服务授权码',
        message: '将清掉「' + p.label + '」已保存的服务授权码，之后切到正式联网会连不上，需要重新填。',
        confirmText: '确认清掉',
        danger: true,
        action: 'clear-key',
        providerId: p.id,
      };
      render();
      break;
    }
    case 'provider-priority': {
      const p = ds.id ? findProvider(ds.id) : undefined;
      if (!p || state.providers.busy[p.id]) break;
      const draft = state.providers.drafts[p.id] ?? {
        baseUrl: p.baseUrl, model: p.model, priority: String(p.priority), apiKey: '',
      };
      state.providers.drafts[p.id] = draft;
      const current = Number(draft.priority);
      const base = Number.isFinite(current) ? current : p.priority;
      const delta = Number(ds.delta) || 0;
      draft.priority = String(clampNum(Math.round(base) + delta, 0, 999));
      render();
      break;
    }
    case 'budget-preset':
      state.budget.limitDraft = ds.value ?? '';
      render();
      break;
    default:
      break;
  }
  event.preventDefault();
}

function syncProviderDirtyUi(id: string): void {
  const p = findProvider(id);
  if (!p) return;
  const draft = state.providers.drafts[id];
  if (!draft) return;
  const dirty = isProviderDirty(p, draft);
  const cards = document.querySelectorAll<HTMLElement>('[data-provider]');
  for (const card of cards) {
    if (card.dataset.provider !== id) continue;
    const btn = card.querySelector<HTMLButtonElement>('[data-action="provider-save"]');
    if (btn) {
      btn.classList.toggle('btn-primary', dirty);
      btn.classList.toggle('btn-ghost', !dirty);
    }
    break;
  }
}

function onInput(event: Event): void {
  const target = event.target;
  if (target instanceof HTMLInputElement && target.form?.dataset.form === 'manual-quote') target.setCustomValidity('');
  if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement)) return;
  if (target.form?.matches('[data-form="schedule"],[data-form="manual-quote"],.work-dialog form,[data-form="review"]')) {
    target.form.dataset.dirty = 'true';
  }
  const field = target.dataset.input ?? '';
  const id = target.dataset.providerId ?? '';
  switch (field) {
    case 'frequency': {
      const custom = target.form?.querySelector<HTMLInputElement>('[name="cronExpr"]');
      if (custom) {
        custom.disabled = !!target.value;
        custom.closest('label')!.hidden = custom.disabled;
      }
      break;
    }
    case 'trial-source':
      if (target instanceof HTMLSelectElement) updateTrial(target);
      break;
    case 'trial-cost':
      updateTrial();
      break;
    case 'gate': {
      const tab = PRODUCT_TABS.find(item => item.key === target.value);
      if (tab) {
        state.filters.tab = tab.key;
        render();
        document.querySelector<HTMLElement>('.gate-select')?.focus({ preventScroll: true });
      }
      break;
    }
    case 'risk-check': {
      const i = Number(target.dataset.index);
      if (state.detail.reviewMode === 'approve' && !state.detail.submitting && target instanceof HTMLInputElement &&
          state.detail.data && reviewChecks(state.detail.data)[i]) {
        state.detail.checked[i] = target.checked;
        render();
      }
      break;
    }
    case 'run-keyword':
      state.runForm.keyword = target.value;
      break;
    case 'run-max-products':
      state.runForm.maxProducts = target.value;
      break;
    case 'run-daily-budget':
      state.runForm.dailyBudgetCny = target.value;
      break;
    case 'search':
      state.filters.q = target.value;
      scheduleSearch();
      break;
    case 'reviewer':
      state.detail.reviewer = target.value;
      break;
    case 'review-note':
      state.detail.note = target.value;
      break;
    case 'provider-base-url':
    case 'provider-model':
    case 'provider-priority':
    case 'provider-api-key': {
      const p = id ? findProvider(id) : undefined;
      if (!p) break;
      const draft = state.providers.drafts[id] ?? {
        baseUrl: p.baseUrl, model: p.model, priority: String(p.priority), apiKey: '',
      };
      state.providers.drafts[id] = draft;
      if (field === 'provider-base-url') draft.baseUrl = target.value;
      else if (field === 'provider-model') draft.model = target.value;
      else if (field === 'provider-priority') draft.priority = target.value;
      else draft.apiKey = target.value;
      syncProviderDirtyUi(id);
      break;
    }
    case 'budget-limit':
      state.budget.limitDraft = target.value;
      break;
    case 'fx-rate':
      state.fees.fxDraft.rate = target.value;
      break;
    case 'fx-date':
      state.fees.fxDraft.asOf = target.value;
      break;
    case 'fee-form': {
      const field = target.dataset.field;
      if (field && field in state.fees.form) {
        const wasShipping = state.fees.form.ruleType === 'shipping_rate_card';
        state.fees.form[field as keyof typeof state.fees.form] = target.value;
        if (field === 'ruleType') {
          if (target.value === 'shipping_rate_card') {
            state.fees.form.currency = 'CNY';
            state.fees.form.listingTier = 'non_mall';
          }
          else if (wasShipping) state.fees.form.currency = currentSite().currency;
          state.fees.formError = '';
          render();
        }
      }
      break;
    }
    case 'fee-draft': {
      const field = target.dataset.field;
      const feeId = target.dataset.feeId ?? '';
      if (!field || !feeId) break;
      const fee = findFee(feeId);
      if (!fee) break;
      const draft = state.fees.drafts[feeId] ?? feeDraftFor(fee);
      state.fees.drafts[feeId] = draft;
      if (field === 'rate') draft.rate = target.value;
      else if (field === 'perKgCny') draft.perKgCny = target.value;
      else if (field === 'fixedAmount') draft.fixedAmount = target.value;
      else if (field === 'sourceNote') draft.sourceNote = target.value;
      break;
    }
    case 'fee-import-csv':
      state.fees.importCsv = target.value;
      break;
    case 'fee-import-updated-by':
      state.fees.importUpdatedBy = target.value;
      break;
    case 'api-base':
      state.apiBaseDraft = target.value;
      state.apiBaseConfirmRemote = false;
      state.apiBaseError = '';
      break;
    case 'api-confirm': {
      const input = target as HTMLInputElement;
      state.apiBaseConfirmRemote = input.checked === true;
      if (input.checked) state.apiBaseError = '';
      break;
    }
    default:
      break;
  }
}

function onSubmit(event: Event): void {
  const form = event.target;
  if (!(form instanceof HTMLFormElement)) return;
  event.preventDefault();
  const kind = form.dataset.form ?? '';
  if (['login', 'setup', 'password', 'member'].includes(kind)) {
    void submitAccount(form, kind);
    return;
  }
  if (kind !== 'connection' && !workspaceReady()) return;
  if (!canManageProviders() && (kind === 'budget' || kind.startsWith('fee-'))) return;
  if (kind === 'shop' && canManageProviders()) void saveShop(form);
  else if (kind === 'schedule' && canManageProviders()) void saveSchedule(form);
  else if (kind === 'manual-quote') void updateProduct('manual-quote', form);
  else if (kind === 'product-import' || kind === 'receipt') void submitWorkDialog(form);
  else if (kind === 'run' && canOperate()) void submitRun();
  else if (kind === 'review') void submitReview();
  else if (kind === 'budget') void saveBudget();
  else if (kind === 'connection') void saveConnection();
  else if (kind === 'fee-fx') void refreshFx(form);
  else if (kind === 'fee-create') void submitFeeCreate();
  else if (kind === 'fee-import') void submitFeeImport();
}

function dismissModal(): void {
  const modal = state.modal;
  const focusKey = modal?.kind === 'shop' ? (modal.shop ? 'edit-' + modal.shop.id : 'add-shop')
    : modal?.kind === 'settings' ? 'mobile-settings'
    : modal?.kind === 'receipt' ? 'receipt-' + modal.pack.id : '';
  state.modal = null;
  render({ focusKey });
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Enter' && event.target instanceof HTMLInputElement && event.target.dataset.input === 'run-max-products') {
    event.preventDefault();
    if (canOperate()) void submitRun();
    return;
  }
  if (event.key === 'Escape') {
    if (document.querySelector('.account-dialog [aria-busy],.work-dialog [aria-busy]')) return;
    if (state.modal) {
      if (state.connection === 'checking' && state.modal.kind === 'connection') return;
      dismissModal();
    } else if (state.detail.reviewMode) {
      cancelReview();
    } else if (state.detail.open && !state.detail.submitting) {
      closeDetail();
    }
    return;
  }
  const target = event.target;
  if (target instanceof HTMLInputElement && target.dataset.input === 'search' && event.key === 'Enter') {
    event.preventDefault();
    if (searchTimer !== null) window.clearTimeout(searchTimer);
    void loadProducts(true);
    return;
  }
}

export function bindEvents(): void {
  document.addEventListener('error', event => {
    const image = event.target;
    if (!(image instanceof HTMLImageElement)) return;
    if (image.matches('.cover-img')) image.remove();
    else image.closest('.media-link')?.remove();
  }, true);
  window.addEventListener('studio-session-expired', () => signedOut(true));
  document.addEventListener('click', (event) => {
    const el = findActionElement(event.target);
    if (!el) return;
    const action = el.dataset.action ?? '';
    if (!action) return;
    void handleAction(action, el, event);
  });
  document.addEventListener('invalid', event => {
    const el = event.target;
    if (el instanceof HTMLInputElement && el.form?.dataset.form === 'manual-quote' && el.validity.valueMissing) {
      el.setCustomValidity(quoteRequired[el.name] ?? '');
    }
  }, true);
  document.addEventListener('input', onInput);
  document.addEventListener('focusout', event => {
    const input = event.target;
    if (input instanceof HTMLInputElement && input.dataset.input === 'run-max-products' && input.value) {
      state.runForm.maxProducts = input.value = String(clampNum(Number(input.value), 1, 100));
    }
  });
  document.addEventListener('change', (event) => {
    const target = event.target;
    if (target instanceof HTMLSelectElement && target.dataset.input === 'target-shop') {
      switchTargetShop(Number(target.value) || null);
      return;
    }
    if (target instanceof HTMLInputElement && target.dataset.input === 'cross-shop') {
      state.detail.confirmed = canOverride() && target.checked;
      render({ focusKey: 'cross-shop' });
      return;
    }
    if (target instanceof HTMLSelectElement && target.dataset.input === 'fee-tier') {
      const tier = target.value;
      if (feesBusy() || state.fees.editingId !== null || (tier !== 'all' && tier !== 'non_mall' && tier !== 'mall')) return;
      state.fees.listingTier = tier;
      state.fees.items = [];
      state.fees.loaded = false;
      void loadFees();
      return;
    }
    if (target instanceof HTMLSelectElement && target.dataset.input === 'export-shop') {
      advanceEpoch('shop');
      resetManualRun();
      state.exports.shopAccountId = Number(target.value) || null;
      state.exports.items = [];
      void loadExports();
      return;
    }
    if (target instanceof HTMLSelectElement && target.dataset.input === 'site') {
      void switchSite(target.value);
      return;
    }
    if (target instanceof HTMLInputElement && target.dataset.input === 'product-file') {
      void readSelectionFile(target);
    }
    if (target instanceof HTMLInputElement && target.type === 'checkbox' && target.dataset.input === 'api-confirm') {
      state.apiBaseConfirmRemote = target.checked === true;
      if (target.checked) state.apiBaseError = '';
    }
    if (target instanceof HTMLInputElement && target.dataset.input === 'fee-import-file') {
      const file = target.files && target.files[0];
      if (!file) return;
      if (file.size > 1024 * 1024) {
        state.fees.importError = '表格文件超过 1 兆，请拆分后重试';
        toast('error', state.fees.importError);
        render();
        return;
      }
      const generation = sequence.site;
      void file.text().then((text) => {
        if (generation !== sequence.site) return;
        state.fees.importCsv = text;
        state.fees.importError = '';
        state.fees.importResult = null;
        toast('info', '已读取文件：' + file.name);
        render();
      }).catch((err: unknown) => {
        if (generation === sequence.site) handleError(err, '读取表格失败');
      });
    }
  });
  document.addEventListener('submit', onSubmit);
  document.addEventListener('keydown', onKeydown);
  window.addEventListener('hashchange', () => {
    const page = parseHashPage();
    if (page && page !== state.page) void navigate(page, true);
  });
}
