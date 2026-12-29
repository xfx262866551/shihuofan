// Page 4: 智能budget fuse & cost ledger.

import { esc, fmtCny, fmtTime, ledgerStatusMeta, clampNum, displayText } from './format.js';
import { icon, spinner } from './icons.js';
import { canManageProviders, state } from './store.js';

const ledgerLabel = (value: string, fallback: string): string => {
  const names: Record<string, string> = {
    selection: '选品任务', sourcing: '找货比价', signal: '找热卖商品', dedupe: '去掉重复款',
    compliance: '检查违禁品', fx: '查汇率', fx_profit: '查汇率并算利润', evidence_media: '整理卖点和图片',
    media: '处理图片', feishu: '飞书通知', feishu_sync: '发消息给飞书', feishu_webhook: '飞书通知',
    image_gen: '智能做图', image_matting: '智能抠图', vision_review: '图片检查',
    llm_primary: '智能写文案', embedding_image: '相似图片比对', copy_vi: '商品文案',
    main: '主图', scene: '场景图', detail: '细节图', dimensions: '尺寸图', usage: '使用图',
    package: '包装图', vision: '图片检查', embedding: '查找同款', matting: '抠图',
    default: '日常花销', image: '做图', copy: '写文案', llm: '文案工具',
  };
  if (/^main_\d+$/.test(value)) return '备用主图 ' + value.slice(5);
  return Object.hasOwn(names, value) ? names[value]! : displayText(value, fallback);
};

const renderLedgerTable = (): string => {
  const ledger = state.budget.ledger;
  if (ledger.length === 0) {
    return '<div class="empty-inline ledger-empty">' + icon('file') + ' 暂无费用记录。</div>';
  }
  const rows = ledger.map((row) => {
    const meta = ledgerStatusMeta(row.status);
    return [
      '<tr>',
      '<td data-label="时间" class="mono">' + esc(fmtTime(row.ts, true)) + '</td>',
      '<td data-label="使用服务"><div class="cell-stack"><b>' + esc(ledgerLabel(row.provider, '其他工具')) + '</b>' +
        (row.bucket ? '<span class="dim mono">' + esc(ledgerLabel(row.bucket, '其他任务')) + '</span>' : '') + '</div></td>',
      '<td data-label="用途"><div class="cell-stack"><span>' + esc(ledgerLabel(row.purpose, '其他用途')) + '</span>' +
        (row.note ? '<span class="dim">' + esc(ledgerLabel(row.note, '请查看运行记录')) + '</span>' : '') + '</div></td>',
      '<td data-label="金额（元）" class="amount-cell"><b class="num">' + esc(fmtCny(row.amountCny, 2)) + '</b></td>',
      '<td data-label="状态"><span class="' + meta.cls + '">' + esc(meta.text) + '</span></td>',
      '</tr>',
    ].join('');
  }).join('');
  return [
    '<div class="table-wrap">',
    '<table class="ledger-table">',
    '<thead><tr><th>时间</th><th>使用服务</th><th>用途</th><th class="th-amount">金额（元）</th><th>状态</th></tr></thead>',
    '<tbody>' + rows + '</tbody>',
    '</table>',
    '</div>',
  ].join('');
};

const renderBudgetHero = (): string => {
  const policy = state.budget.policy;
  const busy = state.budget.saving;
  if (!policy) {
    return '<section class="card empty-card"><div class="empty-icon">' + icon('wallet') + '</div><h2>还没读到花销设置</h2><p>请刷新重试，读取失败时会暂停扣费。</p><div class="empty-actions"><button class="btn btn-primary" data-action="refresh-budget">' + icon('refresh') + ' 重新读取</button></div></section>';
  }
  const limit = Math.max(0, policy.dailyLimitCny);
  const settled = Math.max(0, policy.settledCny);
  const reserved = Math.max(0, policy.reservedCny);
  const remaining = policy.remainingCny;
  const totalScale = Math.max(limit, settled + reserved, 0.0001);
  const settledPct = clampNum((settled / totalScale) * 100, 0, 100);
  const reservedPct = clampNum((reserved / totalScale) * 100, 0, 100 - settledPct);
  const usedPct = limit > 0 ? ((settled + reserved) / limit) * 100 : 0;
  const fuse = policy.fuseTripped;
  const depleted = !fuse && remaining <= 0;
  const limitDraft = state.budget.limitDraft;
  const statusBadge = fuse
    ? '<span class="badge badge-danger">' + icon('zap') + ' 扣费已暂停</span>'
    : depleted
      ? '<span class="badge badge-warn">今日预算已用完</span>'
      : '<span class="badge badge-ok">花销正常</span>';
  const banners: string[] = [];
  if (fuse) {
    banners.push('<div class="fuse-banner" role="alert"><div class="fuse-icon">' + icon('zap') + '</div><div><b>已暂停付费选品</b><p>演示选品仍可免费使用。要恢复付费选品，请调整今日预算上限，或等明天额度重置。</p></div></div>');
  } else if (depleted) {
    banners.push('<div class="banner banner-warn" role="alert"><div class="banner-icon">' + icon('alert') + '</div><div class="banner-body"><b>今日预算已用完</b><p>如需继续，请调整上限或等待明日重置。</p></div></div>');
  }
  const presets = [5, 10, 20, 50].map((value) => {
    const active = Number(limitDraft) === value;
    return '<button type="button" class="preset-chip' + (active ? ' is-active' : '') + '" data-action="budget-preset" data-value="' + value + '"' + (busy ? ' disabled' : '') + '>¥' + value + '</button>';
  }).join('');
  return [
    '<section class="card budget-hero' + (fuse ? ' is-fused' : '') + '">',
    '<div class="budget-hero-top">',
    '<div class="budget-title-wrap">',
    '<h2 class="budget-headline">今日可用 <b>' + fmtCny(remaining) + '</b></h2>',
    '<p class="card-sub">每天北京时间零点重置。服务开始时先冻结费用，成功后扣费，失败则退回。</p>',
    '</div>',
    '<div class="budget-status">' + statusBadge + '</div>',
    '</div>',
    banners.join(''),
    '<div class="budget-progress-wrap">',
    '<div class="budget-progress" role="img" aria-label="预算已用 ' + usedPct.toFixed(1) + '%">',
    '<span class="seg seg-settled" style="width:' + settledPct.toFixed(2) + '%"></span>',
    '<span class="seg seg-reserved" style="width:' + reservedPct.toFixed(2) + '%"></span>',
    '</div>',
    '<div class="budget-legend">',
    '<span><i class="dot dot-settled"></i>已扣费 ' + esc(fmtCny(settled, 2)) + '</span>',
    '<span><i class="dot dot-reserved"></i>已冻结 ' + esc(fmtCny(reserved, 2)) + '</span>',
    '<span><i class="dot dot-remaining"></i>预算上限 ' + esc(fmtCny(limit, 2)) + '</span>',
    '<span class="budget-used">已用比例 <b class="num">' + usedPct.toFixed(1) + '%</b></span>',
    '</div>',
    '</div>',
    canManageProviders() ? [
    '<form class="budget-editor" data-form="budget">',
    '<label class="field"><span class="field-label">今日预算上限（所有正式选品共用）</span>',
    '<div class="input-wrap has-prefix"><span class="input-prefix">¥</span><input type="number" min="0.01" step="0.01" inputmode="decimal" data-input="budget-limit" data-focus-key="budget-limit" value="' + esc(limitDraft) + '"' + (busy ? ' disabled' : '') + '><span class="input-suffix">元</span></div></label>',
    '<div class="preset-row"><span class="preset-label">快捷选择</span>' + presets + '</div>',
    '<button type="submit" class="btn btn-primary budget-save"' + (busy ? ' disabled' : '') + '>' + (busy ? spinner('spinner-sm') + ' 保存中…' : icon('check') + ' 保存上限') + '</button>',
    '</form>',
    ].join('') : '<p class="card-sub">每日预算上限由管理员调整。</p>',
    '</section>',
  ].join('');
};

export const renderBudget = (): string => {
  const { loading, error, loaded, policy } = state.budget;
  const ledger = state.budget.ledger;
  const counts = { reserved: 0, settled: 0, released: 0, other: 0 };
  for (const row of ledger) {
    const s = row.status.toLowerCase();
    if (/reserv|hold|lock|pending/.test(s)) counts.reserved += 1;
    else if (/settl|success|done|charge|paid/.test(s)) counts.settled += 1;
    else if (/releas|refund|cancel|void/.test(s)) counts.released += 1;
    else counts.other += 1;
  }
  const head = [
    '<section class="page-head">',
    '<div class="page-head-main">',
    '<h1>每日预算</h1>',
    '<p class="page-sub">设定智能服务每日花费上限，已扣费和冻结金额达到上限时自动暂停。</p>',
    '</div>',
    '<div class="page-head-actions">',
    '<button class="btn btn-ghost" data-action="refresh-budget"' + (loading ? ' disabled' : '') + '>' + (loading ? spinner('spinner-sm') : icon('refresh')) + ' 刷新</button>',
    '</div>',
    '</section>',
  ].join('');

  if (state.connection === 'offline' && !policy) {
    return head + [
      '<section class="card empty-card">',
      '<div class="empty-icon">' + icon('wifi-off') + '</div>',
      '<h2>连不上后台服务，花销暂时看不了</h2>',
      '<p>请确认选品服务已经启动。</p>',
      state.lastError ? '<div class="error-box">' + esc(state.lastError) + '</div>' : '',
      '<div class="empty-actions"><button class="btn btn-primary" data-action="reconnect">' + icon('refresh') + ' 重试连接</button>',
      '<button class="btn btn-ghost" data-action="open-connection">' + icon('settings') + ' 打开连接设置</button></div>',
      '</section>',
    ].join('');
  }
  if (loading && !loaded && !policy) {
    return head + [
      '<div class="skeleton-card"><div class="skeleton-row short"></div><div class="skeleton-grid">' + Array.from({ length: 4 }).map(() => '<div class="skeleton-block"></div>').join('') + '</div><div class="skeleton-block tall"></div></div>',
      '<div class="skeleton-card"><div class="skeleton-row short"></div><div class="skeleton-block tall"></div></div>',
    ].join('');
  }
  if (error && !policy) {
    return head + '<section class="card empty-card"><div class="empty-icon is-danger">' + icon('alert') + '</div><h2>花销数据读不出来</h2><p>' + esc(error) + '</p><div class="empty-actions"><button class="btn btn-primary" data-action="refresh-budget">' + icon('refresh') + ' 重试</button></div></section>';
  }
  const ledgerHead = [
    '<div class="card-head">',
    '<div><h3>费用明细</h3><p class="card-sub">共 ' + ledger.length + ' 条 · 已冻结 ' + counts.reserved + ' · 已扣费 ' + counts.settled + ' · 已退回 ' + counts.released + (counts.other ? ' · 其他 ' + counts.other : '') + '</p></div>',

    '</div>',
    error ? '<div class="error-inline">' + icon('alert') + '<span>' + esc(error) + '</span></div>' : '',
    renderLedgerTable(),
  ].join('');
  return head + renderBudgetHero() + '<section class="card ledger-card">' + ledgerHead + '</section>';
};
