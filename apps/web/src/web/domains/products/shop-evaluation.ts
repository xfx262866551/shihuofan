import { api } from '../../api.js';
import { errMessage, isCancelled } from '../../core/feedback.js';
import { render } from '../../core/shell.js';
import { normalizeShopEvaluation } from '../../normalize.js';
import { activeShops, canOperate, state } from '../../store.js';

let shopRequest: AbortController | undefined;

export function cancelShopEvaluation(): void {
  shopRequest?.abort();
}

export async function refreshShopEvaluation(): Promise<void> {
  cancelShopEvaluation();
  const d = state.detail;
  const { id, targetId } = d;
  const site = state.activeSite;
  d.shopEvaluation = null;
  d.shopError = '';
  d.confirmed = false;
  if (!canOperate() || !id || !targetId || !d.data || d.loading || state.shops.loading ||
      !activeShops().some(shop => shop.id === targetId)) return;
  const request = new AbortController();
  shopRequest = request;
  const current = () => request === shopRequest && !request.signal.aborted && d === state.detail &&
    d.id === id && d.targetId === targetId && site === state.activeSite;
  try {
    const raw = await api.getShopEvaluation(id, targetId, request.signal);
    if (!current()) return;
    d.shopEvaluation = normalizeShopEvaluation(raw, id, targetId, site);
  } catch (err) {
    if (!current() || isCancelled(err)) return;
    d.shopError = errMessage(err);
  } finally {
    if (shopRequest === request) shopRequest = undefined;
  }
  render();
}
