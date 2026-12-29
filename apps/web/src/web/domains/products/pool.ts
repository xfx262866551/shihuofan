import { advanceEpoch, sequence } from '../../core/requests.js';
import { api } from '../../api.js';
import { errMessage, handleNetworkFailure, noteSuccess, toast, isCancelled } from '../../core/feedback.js';
import { render } from '../../core/shell.js';
import { normalizeProductList } from '../../normalize.js';
import { freshDetail, resetManualRun, state } from '../../store.js';

export let searchTimer: number | null = null;

export async function switchEnvironment(next: string | undefined) {
  if ((next !== 'live' && next !== 'sandbox') || next === state.environment || state.page !== 'products') return;
  advanceEpoch('environment');
  resetManualRun();
  sequence.detail++;
  sequence.shops++;
  sequence.exports++;
  state.environment = next;
  state.detail = freshDetail();
  state.shops.loading = false;
  state.products = { ...state.products, archivedCount: 0, archiving: false };
  setArchiveFilter(false);
  render({ focusKey: 'env-' + next });
  await loadProducts();
}

export function setArchiveFilter(archived: boolean): void {
  if (searchTimer !== null) window.clearTimeout(searchTimer);
  sequence.pool++;
  state.filters = { archived, q: '', tab: 'all', decision: 'all' };
  // Never display rows from the previous list while switching or retrying.
  Object.assign(state.products, { items: [], total: 0, loaded: false, loading: false, refreshing: false, error: '' });
}

export async function loadProducts(manual = false): Promise<void> {
  if (state.connection === 'offline') {
    if (manual) toast('error', '连不上后台，读不到商品列表');
    return;
  }
  const seq = ++sequence.pool;
  const hadItems = state.products.loaded;
  if (!hadItems) state.products.loading = true;
  else state.products.refreshing = true;
  state.products.error = '';
  render();
  try {
    const q = state.filters.q.trim();
    const archived = state.filters.archived;
    const json = await api.listProducts(archived ? { q, status: 'archived' } : { q });
    if (seq !== sequence.pool) return;
    noteSuccess();
    const { items, total, archivedCount } = normalizeProductList(json);
    state.products.items = items.filter(p => p.siteCode === state.activeSite && p.dataEnvironment === state.environment && (p.statusRaw === 'archived') === archived);
    state.products.total = Math.max(total, state.products.items.length);
    state.products.archivedCount = archivedCount;
    state.products.loaded = true;
    state.products.error = '';
  } catch (err) {
    if (seq !== sequence.pool || isCancelled(err)) return;
    state.products.error = errMessage(err);
    handleNetworkFailure(err);
    if (hadItems) toast('error', '刷新商品列表失败：' + errMessage(err));
  } finally {
    if (seq === sequence.pool) {
      state.products.loading = false;
      state.products.refreshing = false;
      render();
    }
  }
}

export function scheduleSearch(): void {
  if (searchTimer !== null) window.clearTimeout(searchTimer);
  searchTimer = window.setTimeout(() => {
    searchTimer = null;
    void loadProducts(true);
  }, 320);
}
