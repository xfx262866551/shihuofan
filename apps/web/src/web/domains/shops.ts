import { sequence } from '../core/requests.js';
import { api } from '../api.js';
import { errMessage, toast, isCancelled, handleError } from '../core/feedback.js';
import { focusByKey, render } from '../core/shell.js';
import { fieldValue, setFormBusy } from '../shared/ui/forms.js';
import { siteInfo } from '../sites.js';
import { activeShops, canManageProviders, resetManualRun, state } from '../store.js';
import { refreshShopEvaluation } from './products/shop-evaluation.js';

export async function loadShops(forDetail = false): Promise<void> {
  const seq = ++sequence.shops;
  const shops = state.shops;
  const detail = state.detail;
  const productId = detail.id;
  shops.loading = true;
  shops.error = '';
  render();
  try {
    const { items } = await api.listShops(!forDetail);
    if (seq !== sequence.shops) return;
    shops.items = items.filter(item => item.siteCode === state.activeSite);
    if (forDetail && detail === state.detail && detail.open && detail.id === productId) {
      const choices = activeShops();
      if (!choices.some(shop => shop.id === detail.targetId)) {
        const next = choices.length === 1 ? choices[0]!.id : null;
        if (next !== detail.targetId) resetManualRun();
        detail.targetId = next;
        detail.confirmed = false;
      }
    }
  } catch (err) {
    if (seq !== sequence.shops || isCancelled(err)) return;
    shops.items = [];
    shops.error = '读取店铺失败，' + errMessage(err);
  } finally {
    if (seq === sequence.shops) {
      shops.loading = false;
      if (forDetail && detail === state.detail && !detail.loading && !detail.error) void refreshShopEvaluation();
      render();
    }
  }
}

export async function saveShop(form: HTMLFormElement): Promise<void> {
  const modal = state.modal;
  if (!canManageProviders() || modal?.kind !== 'shop' || form.inert || state.connection !== 'online') return;
  const fields = new FormData(form);
  const shopName = fieldValue(fields, 'shopName');
  const siteCode = modal.shop?.siteCode ?? fieldValue(fields, 'siteCode');
  const status = fieldValue(fields, 'status');
  const listingTier = fieldValue(fields, 'listingTier');
  const notes = fieldValue(fields, 'notes');
  const error = form.querySelector<HTMLElement>('[role="alert"]')!;
  const fail = (message: string) => {
    error.textContent = message;
    error.hidden = false;
    error.scrollIntoView({ block: 'nearest' });
  };
  if (!shopName) { focusByKey('shop-name'); return fail('请填写店铺名称。'); }
  if (!state.sites.some(site => site.code === siteCode)) return fail('请选择已启用的站点。');
  if (listingTier !== 'mall' && listingTier !== 'non_mall') return fail('请选择店铺类型。');
  if (status !== 'active' && status !== 'paused' && status !== 'revoked' &&
      !(status === 'pending' && modal.shop?.status === 'pending')) return fail('请选择店铺状态。');
  let created = false;
  setFormBusy(form, true);
  try {
    if (modal.shop) {
      await api.updateShop(modal.shop.id, siteCode, { shopName, listingTier, notes, ...(status === 'pending' ? {} : { status }) });
    } else {
      const { shop } = await api.createShop({ siteCode, shopName, listingTier, notes });
      if (state.modal !== modal) return;
      created = true;
      if (status !== 'active') await api.updateShop(shop.id, siteCode, { status });
    }
    if (state.modal !== modal) return;
    toast('success', siteInfo(siteCode).name + '店铺已保存');
  } catch (err) {
    if (state.modal !== modal) return;
    if (!created) return fail(errMessage(err));
    toast('error', siteInfo(siteCode).name + '店铺已创建，但仍为启用中，请编辑店铺重新设置状态。');
  } finally {
    setFormBusy(form, false);
  }
  state.modal = null;
  await loadShops();
  if (state.page === 'shops') focusByKey(modal.shop ? 'edit-' + modal.shop.id : 'add-shop');
}

export async function toggleShop(id: number): Promise<void> {
  const shops = state.shops;
  const shop = shops.items.find(item => item.id === id);
  if (!canManageProviders() || !shop || shops.loading || state.connection !== 'online') return;
  const status = shop.status === 'active' ? 'paused' : 'active';
  const seq = ++sequence.shops;
  shops.loading = true;
  render();
  try {
    const { shop: updated } = await api.updateShop(id, state.activeSite, { status });
    if (seq !== sequence.shops) return;
    shops.items = shops.items.map(item => item.id === id ? updated : item);
    toast('success', status === 'active' ? '店铺已启用' : '店铺已暂停');
  } catch (err) {
    if (seq === sequence.shops) handleError(err, '店铺状态未更新');
  } finally {
    if (seq === sequence.shops) {
      shops.loading = false;
      render({ focusKey: 'toggle-' + id });
    }
  }
}
