import { advanceEpoch, sequence } from './requests.js';
import { loadBudget } from '../domains/budget.js';
import { loadExports } from '../domains/exports.js';
import { loadFees } from '../domains/fees.js';
import { loadOnboarding } from '../domains/onboarding.js';
import { cancelShopEvaluation } from '../domains/products/shop-evaluation.js';
import { setArchiveFilter, loadProducts } from '../domains/products/pool.js';
import { loadProviders } from '../domains/providers.js';
import { loadRuns, loadSchedule } from '../domains/runs.js';
import { loadShops } from '../domains/shops.js';
import { loadUsers } from '../domains/members.js';
import { freshDetail, canVisit, workspaceReady, state } from '../store.js';
import type { PageKey } from '../types.js';
import { NAV_ITEMS, render } from './shell.js';

export async function onPageEnter(page: PageKey, manual = false): Promise<void> {
  if (!workspaceReady() || !state.sites.length || !canVisit(page) || state.connection === 'checking') return;
  if (state.connection === 'offline') { render(); return; }
  if (page === 'monitor') await Promise.all([loadRuns(manual), loadBudget(manual), loadSchedule()]);
  else if (page === 'products') await loadProducts(manual);
  else if (page === 'exports') await Promise.all([loadExports(), loadShops()]);
  else if (page === 'shops') await loadShops();
  else if (page === 'providers') await loadProviders(manual);
  else if (page === 'users') await loadUsers();
  else if (page === 'budget') await loadBudget(manual);
  else if (page === 'fees') await loadFees(manual);
}

export async function navigate(page: PageKey, fromHash = false): Promise<void> {
  if (!workspaceReady()) return;
  if (state.page === page && !state.detail.open && state.modal === null) {
    await onPageEnter(page, false);
    return;
  }
  if (page !== 'products' && state.filters.archived) setArchiveFilter(false);
  state.page = page;
  state.modal = null;
  if (state.detail.open) advanceEpoch('product');
  cancelShopEvaluation();
  sequence.detail += 1;
  state.detail = freshDetail();
  if (!fromHash) {
    try { window.history.replaceState(null, '', '#/' + page); } catch { /* ignore */ }
  }
  render({ resetScroll: true });
  if (state.connection === 'online') await onPageEnter(page, false);
  else render();
  void loadOnboarding();
}

export function parseHashPage(): PageKey | null {
  const raw = window.location.hash.replace(/^#\/?/, '').split(/[?/]/)[0]?.toLowerCase() ?? '';
  return NAV_ITEMS.find(item => item.page === raw)?.page ?? null;
}
