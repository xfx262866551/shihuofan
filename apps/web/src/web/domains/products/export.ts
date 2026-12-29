import { api } from '../../api.js';
import { noteSuccess, errMessage } from '../../core/feedback.js';
import { render } from '../../core/shell.js';
import { canExportProduct, shopTarget, state } from '../../store.js';
import type { ExportFormat } from '../../types.js';
import { rememberDistribution, applyFeeWarning, handleShopBlock } from './detail.js';

const EXPORT_FORMATS: ExportFormat[] = ['zip', 'csv', 'profit', 'json'];

export const exportFormatOf = (value: string | undefined): ExportFormat => {
  const found = EXPORT_FORMATS.find((item) => item === value);
  return found ?? 'zip';
};

export async function exportCurrent(format: ExportFormat = 'zip'): Promise<void> {
  const d = state.detail;
  const target = shopTarget();
  const task = d.download;
  if (!target || !d.id || d.loading || d.submitting || d.reviewMode || state.products.archiving ||
      !canExportProduct(d.data) || !task.begin(format)) return;
  const current = () => d === state.detail && d.download === task;
  render();
  try {
    const { blob, filename, fees } = await api.exportProduct(d.id, target, format, () => {
      if (!current()) return;
      task.downloading();
      render();
    });
    if (!current()) return;
    noteSuccess();
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 5000);
    if (format !== 'profit') rememberDistribution(target.shopAccountId, false);
    task.finish(true, '已开始下载' + applyFeeWarning(fees));
  } catch (err) {
    if (!current()) return;
    task.finish(false, '下载失败，' + errMessage(err));
    handleShopBlock(err);
  } finally {
    if (current()) render();
  }
}
