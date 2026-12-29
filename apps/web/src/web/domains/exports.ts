import { sequence } from '../core/requests.js';
import { api } from '../api.js';
import { errMessage, noteSuccess, toast, isCancelled, handleError } from '../core/feedback.js';
import { render } from '../core/shell.js';
import { fieldValue, setFormBusy } from '../shared/ui/forms.js';
import { hasGrant, state } from '../store.js';
import { isListingStatus, listingLink } from '../view-exports.js';
import { loadOnboarding } from './onboarding.js';
import { setArchiveFilter, loadProducts } from './products/pool.js';

export async function loadExports(): Promise<void> {
  const list = state.exports;
  const seq = ++sequence.exports;
  list.loading = true;
  list.error = '';
  render();
  try {
    const { items } = await api.listExports(list.status, list.shopAccountId);
    if (seq === sequence.exports) list.items = items.filter(item =>
      (!item.siteCode || item.siteCode === state.activeSite) &&
      (!list.shopAccountId || item.shopAccountId === list.shopAccountId));
  } catch (err) {
    if (seq === sequence.exports && !isCancelled(err)) list.error = '读取上架包失败，' + errMessage(err);
  } finally {
    if (seq === sequence.exports && state.exports === list) {
      list.loading = false;
      render();
    }
  }
}

export async function readSelectionFile(input: HTMLInputElement): Promise<void> {
  const file = input.files?.[0];
  const form = input.form;
  if (!form || !file || !hasGrant('canEditQuote') || state.modal?.kind !== 'product-import') return;
  const target = form.querySelector<HTMLTextAreaElement>('textarea')!;
  if (!/\.csv$/i.test(file.name) || file.size > 1048576) {
    input.value = '';
    toast('error', '请选择不超过 1 兆的 .csv 文件');
    return;
  }
  setFormBusy(form, true);
  try {
    const text = await file.text();
    if (!form.isConnected) return;
    if (text.includes('\uFFFD')) {
      toast('error', '文件里有乱码，请打开表格，复制内容后直接粘贴导入。');
      return;
    }
    target.value = text;
    form.querySelector<HTMLElement>('[data-import-error]')!.hidden = true;
  } catch {
    if (form.isConnected) toast('error', '读取文件失败，请重新选择或直接粘贴。');
  } finally {
    input.value = '';
    setFormBusy(form, false);
  }
}

export async function submitWorkDialog(form: HTMLFormElement): Promise<void> {
  const modal = state.modal;
  if (form.inert || !modal || modal.kind !== form.dataset.form) return;
  if (modal.kind === 'product-import' && (!hasGrant('canEditQuote') || state.environment !== 'live')) return;
  if (modal.kind === 'receipt' && !hasGrant('canExport')) return;
  const fields = new FormData(form);
  setFormBusy(form, true);
  try {
    if (modal.kind === 'product-import') {
      const csv = fieldValue(fields, 'csv');
      if (!csv.includes('\n')) {
        toast('error', '请保留表头，并至少填写一行商品。');
        return;
      }
      if (new Blob([JSON.stringify({ csv, siteCode: state.activeSite })]).size > 1048576) {
        toast('error', '表格内容超过 1 兆，请拆成几份再导入。');
        return;
      }
      const { imported, skipped, duplicates, errors } = await api.importProducts(csv);
      if (state.modal !== modal) return;
      const summary = `已导入 ${imported} 款，跳过 ${skipped} 行` + (duplicates ? `，重复 ${duplicates} 款` : '');
      toast(imported ? 'success' : 'info', summary);
      if (skipped) {
        const hint = form.querySelector<HTMLElement>('[data-import-error]')!;
        hint.hidden = false;
        const rows = errors?.slice(0, 5).map(error => error.row).join('、');
        hint.textContent = summary + '。请核对' + (rows ? '第 ' + rows + ' 行' : '表格') + '的编号、名称、售价和图片链接后再导入。';
      } else state.modal = null;
      noteSuccess();
      setArchiveFilter(false);
      void loadProducts();
      void loadOnboarding();
    } else if (modal.kind === 'receipt') {
      const listingStatus = fieldValue(fields, 'listingStatus');
      const platformListingUrl = fieldValue(fields, 'platformListingUrl');
      if (!isListingStatus(listingStatus)) return;
      if (platformListingUrl && !listingLink(platformListingUrl)) {
        toast('error', '请填写以 https:// 开头且不含账号密码的商品链接。');
        return;
      }
      const { receipt } = await api.updateReceipt(modal.pack.id, {
        listingStatus, platformListingUrl,
        platformItemId: fieldValue(fields, 'platformItemId'), receiptNote: fieldValue(fields, 'receiptNote'),
      });
      if (state.modal !== modal) return;
      const list = state.exports;
      sequence.exports++;
      list.loading = false;
      list.items = list.items.map(pack => pack.id === modal.pack.id ? { ...pack, ...receipt } : pack)
        .filter(pack => !list.status || pack.listingStatus === list.status);
      state.modal = null;
      toast('success', '上架回执已保存');
      render();
    }
  } catch (err) {
    if (state.modal === modal) handleError(err, modal.kind === 'receipt' ? '回执未保存' : '导入失败，请核对表头和商品内容');
  } finally {
    setFormBusy(form, false);
  }
}
