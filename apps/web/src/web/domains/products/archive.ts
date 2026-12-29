import { api } from '../../api.js';
import { handleError, noteSuccess, toast } from '../../core/feedback.js';
import { render } from '../../core/shell.js';
import { normalizeProductList } from '../../normalize.js';
import { hasGrant, productAllows, rejectedStatuses, state } from '../../store.js';
import { fetchDetail } from './detail.js';
import { loadProducts } from './pool.js';

export async function changeArchive(target: { id: string; archived: boolean } | 'rejected'): Promise<void> {
  const pool = state.products;
  if (!hasGrant('canArchive') || pool.archiving || state.detail.submitting || state.detail.exporting) return;
  if (target !== 'rejected') {
    const item = state.detail.id === target.id ? state.detail.data : pool.items.find(p => p.id === target.id);
    if (!productAllows(item, 'canArchive')) return;
  }
  const archived = target === 'rejected' || target.archived;
  pool.archiving = true;
  render();
  try {
    let ids: Set<string>;
    let count: number;
    if (target === 'rejected') {
      // The server's rejected filter is global. Resolve this site's IDs first.
      const page = normalizeProductList(await api.listProducts());
      if (pool !== state.products) return;
      const targets = page.items.filter(item => item.siteCode === state.activeSite && item.dataEnvironment === state.environment && item.capabilities.canArchive && rejectedStatuses.has(item.statusRaw));
      const result = { ids: [] as number[], archived: 0 };
      for (let offset = 0; offset < targets.length; offset += 200) {
        const batch = await api.archiveRejected(targets.slice(offset, offset + 200).map(item => Number(item.id)));
        if (pool !== state.products) return;
        result.ids.push(...batch.ids);
        result.archived += batch.archived;
      }
      ids = new Set(result.ids.map(String));
      count = result.archived;
    } else {
      await api.setProductArchived(target.id, archived);
      ids = new Set([target.id]);
      count = 1;
    }
    if (state.products !== pool) return;
    noteSuccess();
    // Apply confirmed changes immediately, then reconcile totals with the current query.
    if (state.filters.archived !== archived) {
      const before = pool.items.length;
      pool.items = pool.items.filter(p => !ids.has(p.id));
      pool.total = Math.max(0, pool.total - (before - pool.items.length));
    }
    pool.archivedCount = Math.max(0, pool.archivedCount + (archived ? count : -count));
    const d = state.detail;
    if (d.open && d.id && ids.has(d.id)) {
      d.data = null;
      void fetchDetail(d.id);
    }
    toast('success', target === 'rejected' ? `已归档 ${count} 款商品` :
      archived ? '已归档隐藏，后续选品仍会记住去重' : '已恢复到选品池');
  } catch (err) {
    if (state.products === pool) {
      pool.archiving = false;
      handleError(err, archived ? '归档失败' : '恢复失败');
      render();
    }
    return;
  }
  pool.archiving = false;
  void loadProducts();
}
