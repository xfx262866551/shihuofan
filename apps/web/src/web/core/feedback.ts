import { ApiError } from '../api.js';
import { esc, displayText } from '../format.js';
import { icon } from '../icons.js';
import { state } from '../store.js';
import type { ToastItem } from '../types.js';

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => window.setTimeout(resolve, ms));

export const errMessage = (err: unknown): string => {
  if (err instanceof ApiError) {
    if (err.code === 'last_manual_shop') return '本站至少要保留一家启用中的手工店铺，才能正常导出上架包。';
    if (err.code === 'shop_conflict') return '店铺信息重复，请刷新后再试。';
    if (err.code === 'invalid_shop') return displayText(err.message, '请核对店铺名称、类型和状态。');
    if (err.code === 'timeout') return '等了太久，请稍后重试。';
    if (err.status === 0) return '连不上后台，请检查连接地址和后台服务。';
    if (['read_failed', 'invalid_json', 'empty_body'].includes(err.code)) return '没能读到完整数据，请刷新后重试。';
    if (/ready\/approved/.test(err.message)) return '商品还不能确认，请核对利润、图片和卖点依据。';
  }
  const raw = err instanceof Error ? err.message : String(err);
  const message = displayText(raw, '').replace(/利润闸门/g, '利润检查');
  return !message || message === '请求没成功' ? '请刷新后重试。' : message;
};

export const handleNetworkFailure = (err: unknown): void => {
  if (err instanceof ApiError && err.status === 0) {
    state.connection = 'offline';
    state.lastError = errMessage(err);
  }
};

export const noteSuccess = (): void => {
  if (state.connection !== 'online') {
    state.connection = 'online';
    state.lastError = '';
  }
};

export const trimNum = (value: number): string => {
  if (!Number.isFinite(value)) return '';
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(2)));
};

// ---------------------------------------------------------------------------
// Toasts (rendered outside #app so animations do not replay on re-render)
// ---------------------------------------------------------------------------

let toastSeq = 1;

export function renderToasts(): void {
  const root = document.getElementById('toast-root');
  if (!root) return;
  root.innerHTML = state.toasts.map((t) => {
    const ic = t.kind === 'success' ? 'check-circle' : t.kind === 'error' ? 'x-circle' : 'info';
    return '<div class="toast is-' + t.kind + '" role="status">' +
      '<span class="toast-icon">' + icon(ic) + '</span>' +
      '<span class="toast-msg">' + esc(t.message) + '</span>' +
      '<button type="button" class="toast-close" data-action="toast-close" data-id="' + t.id + '" aria-label="关闭提示">' + icon('x') + '</button>' +
      '</div>';
  }).join('');
}

export function toast(kind: ToastItem['kind'], message: string): void {
  if (state.auth?.authRequired && !state.auth.user && message !== '登录状态已过期，请重新登录') return;
  const id = toastSeq++;
  state.toasts.push({ id, kind, message });
  if (state.toasts.length > 4) state.toasts.shift();
  renderToasts();
  window.setTimeout(() => {
    const idx = state.toasts.findIndex((t) => t.id === id);
    if (idx >= 0) {
      state.toasts.splice(idx, 1);
      renderToasts();
    }
  }, kind === 'error' ? 5600 : 3800);
}

export const isCancelled = (err: unknown) => err instanceof ApiError && (err.code === 'stale' || err.code === 'expired');

export function handleError(err: unknown, prefix: string): void {
  if (isCancelled(err)) return;
  handleNetworkFailure(err);
  const message = errMessage(err);
  toast('error', message ? prefix + '：' + message : prefix);
}
