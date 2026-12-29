// Page 3: dynamic provider & secret configuration center.

import type { ProviderView } from './types.js';
import {
  categoryMeta, esc, fmtAgo, fmtDuration, displayText,
} from './format.js';
import { icon, spinner } from './icons.js';
import { canProbePaid, isProviderDirty, providerDraftFor, state } from './store.js';
import { renderNextBanner } from './view-onboarding.js';

const roles = [
  { title: '选品发现', symbol: 'radar', categories: ['selection'] },
  { title: '货源比价', symbol: 'factory', categories: ['sourcing'] },
  { title: '检查商品与制作图片', symbol: 'sparkles', categories: ['vision','llm','image','embedding','matting'] },
  { title: '汇率与通知', symbol: 'exchange', categories: ['fx','feishu','tiktok'] },
];

const renderSecurityBanner = (): string => {
  const ok = state.providers.masterKeyConfigured;
  return `<section class="banner ${ok ? 'banner-ok' : 'banner-warn'}">${icon('shield')}
    <div>${ok ? '授权码会加密保存，保存后不再显示。留空就能继续使用原来的授权码。' : '尚未开启加密保护，暂时无法保存授权码。请先使用演示模式。'}</div></section>`;
};

const renderTestStrip = (p: ProviderView): string => {
  const live = state.providers.tests[p.id];
  const status = live ? (live.ok ? 'ok' : 'error') : (p.lastTestStatus || 'untested');
  const latency = live ? live.latencyMs : p.lastTestLatencyMs;
  const message = live ? live.message : p.lastTestMessage;
  const testedAt = live ? new Date(live.at).toISOString() : p.lastTestedAt;
  let cls = 'test-strip is-untested';
  let label = '尚未测试';
  let ic = 'info';
  if (live?.budgetBlocked) { cls = 'test-strip is-warn'; label = '未执行'; ic = 'alert'; }
  else if (status === 'ok') { cls = 'test-strip is-ok'; label = '连接正常'; ic = 'check-circle'; }
  else if (status === 'error') { cls = 'test-strip is-error'; label = '连接失败'; ic = 'x-circle'; }
  return [
    '<div class="' + cls + '" role="status">',
    '<span class="test-icon">' + icon(ic) + '</span>',
    '<b class="test-label">' + (live ? (live.probeMode === 'paid' ? '付费实测' : '免费连通检查') + ' · ' : '') + label + '</b>',
    live?.probeMode === 'paid' && live.costCny !== null ? '<span class="test-cost">本次费用 ¥' + esc(live.costCny) + '</span>' : '',
    latency !== null && latency !== undefined ? '<span class="test-latency num">' + esc(fmtDuration(latency)) + '</span>' : '',
    testedAt ? '<span class="test-time">' + esc(fmtAgo(testedAt)) + '</span>' : '',
    message && message !== label ? '<span class="test-msg">' + esc(displayText(message, status === 'error' ? '请检查地址和授权码' : '')) + '</span>' : '',
    '</div>',
  ].join('');
};

const renderProviderCard = (p: ProviderView): string => {
  const draft = providerDraftFor(p);
  const busy = state.providers.busy[p.id] ?? '';
  const dirty = isProviderDirty(p, draft);
  const locked = busy !== '';
  const dis = locked ? ' disabled' : '';
  const idAttr = esc(p.id);
  const keyPlaceholder = p.hasApiKey ? '已保存，留空不更改' : '填写服务授权码';
  return [
    `<article class="card provider-card" data-provider="${idAttr}">
      <div class="provider-head">
        <div><h3>${esc(p.label)}</h3>
        <div class="provider-badges">
          <span class="badge ${p.mode === 'live' ? 'badge-brand' : 'badge-neutral'}">${p.mode === 'live' ? '正式' : '演示'}</span>
          <span>${p.hasApiKey ? '授权码已保存' : '未填授权码'}</span>
          <span>顺序 ${p.priority}</span>
        </div></div>`,
    '<button type="button" class="switch' + (p.enabled ? ' is-on' : '') + '" role="switch" aria-checked="' + (p.enabled ? 'true' : 'false') + '" data-action="provider-toggle" data-id="' + idAttr + '"' + dis + '>',
    '<span class="switch-track"><span class="switch-thumb"></span></span>',
    '<span class="switch-text">' + (busy === 'toggling' ? '切换中…' : p.enabled ? '已启用' : '已停用') + '</span>',
    '</button>',
    '</div><div class="provider-test">',
    renderTestStrip(p),
    '<div class="probe-actions">',
    '<button type="button" class="btn btn-ghost" data-action="provider-test" data-id="' + idAttr + '"' + dis + '>' + (busy === 'testing' ? spinner('spinner-sm') + ' 正在检查…' : icon('plug') + ' 检查连接') + '</button>',
    canProbePaid(p) ? `<button type="button" class="btn btn-sm btn-ghost" data-action="provider-paid-test" data-focus-key="paid-${idAttr}" data-id="${idAttr}"${dis}>${busy === 'paid-testing' ? spinner('spinner-sm') + ' 实测中…' : '付费实测'}</button>` : '',
    '</div>',
    '</div>',
    `<details data-detail-key="service-${idAttr}"><summary>连接设置${icon('chevron-down')}</summary>
    <div class="provider-form">
      <div class="segmented span-2" role="group" aria-label="联网方式">
        ${(['mock','live'] as const).map(mode => `<button type="button" class="seg-btn" aria-pressed="${mode === p.mode}" data-action="provider-mode" data-id="${idAttr}" data-mode="${mode}"${dis}>${mode === 'live' ? '正式联网' : '演示模式'}</button>`).join('')}
      </div>`,
    p.id === 'selection_echotik' ? '<span class="field-hint span-2">请填写商品列表网址。授权码由用户名和密码组成，中间用英文冒号隔开。</span>' : '',
    p.id === 'sourcing_apify' ? '<span class="field-hint span-2">请填写找货服务的运行网址和授权码，型号留空。</span>' : '',
    '<label class="field span-2"><span class="field-label">服务地址</span>',
    '<div class="input-wrap"><input type="url" spellcheck="false" data-input="provider-base-url" data-provider-id="' + idAttr + '" data-focus-key="pb-' + idAttr + '" value="' + esc(draft.baseUrl) + '" placeholder="请输入服务网址"' + dis + '></div></label>',
    '<label class="field"><span class="field-label">服务商提供的型号</span>',
    '<div class="input-wrap"><input type="text" spellcheck="false" data-input="provider-model" data-provider-id="' + idAttr + '" data-focus-key="pm-' + idAttr + '" value="' + esc(draft.model) + '" placeholder="按服务商说明填写"' + dis + '></div></label>',
    '<div class="field"><span class="field-label">使用顺序（数字越小越先用）</span>',
    '<div class="stepper">',
    '<button type="button" class="stepper-btn" data-action="provider-priority" data-id="' + idAttr + '" data-delta="-1" aria-label="数字减一（更先用）"' + dis + '>' + icon('minus') + '</button>',
    '<input type="number" min="0" max="999" step="1" inputmode="numeric" data-input="provider-priority" data-provider-id="' + idAttr + '" data-focus-key="pp-' + idAttr + '" value="' + esc(draft.priority) + '"' + dis + '>',
    '<button type="button" class="stepper-btn" data-action="provider-priority" data-id="' + idAttr + '" data-delta="1" aria-label="数字加一（更后用）"' + dis + '>' + icon('plus') + '</button>',
    '</div></div>',
    '<div class="field span-2"><span class="field-label">服务授权码（填后自动加密保存，不会再显示）</span>',
    '<div class="secret-row">',
    '<div class="input-wrap has-icon-left">' + icon('lock') + '<input type="password" autocomplete="new-password" autocapitalize="off" autocorrect="off" spellcheck="false" data-input="provider-api-key" data-provider-id="' + idAttr + '" data-focus-key="pk-' + idAttr + '" aria-label="服务授权码" placeholder="' + esc(keyPlaceholder) + '"' + dis + '></div>',
    p.hasApiKey ? '<button type="button" class="btn btn-danger-ghost btn-sm" data-action="provider-clear-key" data-focus-key="clear-' + idAttr + '" data-id="' + idAttr + '"' + dis + '>' + (busy === 'clearing' ? spinner('spinner-sm') + ' 正在清除…' : icon('trash') + ' 清掉授权码') + '</button>' : '',
    '</div>',
    '</div>',
    '</div>',
    state.providerErrors[p.id] ? '<p class="error-box" role="alert">' + esc(state.providerErrors[p.id]) + '</p>' : '',
    '<div class="provider-foot">',
    '<div class="provider-foot-left">',
    '<button type="button" class="btn ' + (dirty ? 'btn-primary' : 'btn-ghost') + '" data-action="provider-save" data-id="' + idAttr + '"' + dis + '>' + (busy === 'saving' ? spinner('spinner-sm') + ' 保存中…' : icon('check') + ' 保存') + '</button>',

    dirty ? '<span class="dirty-hint">' + icon('info') + ' 有未保存修改</span>' : '',
    '</div>',
    '<span class="provider-updated">' + (p.updatedAt ? '上次改于 ' + esc(fmtAgo(p.updatedAt)) : '') + '</span>',
    '</div>',
    '</details></article>',
  ].join('');
};

export const renderProviders = (): string => {
  const { items, loading, error, loaded } = state.providers;
  const head = [
    '<section class="page-head">',
    '<div class="page-head-main">',
    '<h1>服务配置</h1>',
    '<p class="page-sub">保存设置后可免费检查连通情况。付费实测会扣除预算。</p>',
    '</div>',
    '<div class="page-head-actions">',
    '<span class="count-pill"><b class="num">' + items.length + '</b> 个工具</span>',
    '<button class="btn btn-ghost" data-action="refresh-providers"' + (loading ? ' disabled' : '') + '>' + (loading ? spinner('spinner-sm') : icon('refresh')) + ' 刷新</button>',
    '</div>',
    '</section>',
  ].join('');

  if (state.connection === 'offline' && items.length === 0) {
    return head + [
      '<section class="card empty-card">',
      '<div class="empty-icon">' + icon('wifi-off') + '</div>',
      '<h2>连不上后台服务，服务配置暂时看不了</h2>',
      '<p>请确认后台程序已经启动，或者改一下连接地址后重新连接。</p>',
      state.lastError ? '<div class="error-box">' + esc(state.lastError) + '</div>' : '',
      '<div class="empty-actions"><button class="btn btn-primary" data-action="reconnect">' + icon('refresh') + ' 重试连接</button>',
      '<button class="btn btn-ghost" data-action="open-connection">' + icon('settings') + ' 打开连接设置</button></div>',
      '</section>',
    ].join('');
  }

  let body = '';
  if (loading && items.length === 0 && !loaded) {
    body = '<div class="provider-list">' + Array.from({ length: 3 }).map(() =>
      '<div class="card skeleton-card"><div class="skeleton-row short"></div><div class="skeleton-row"></div><div class="skeleton-block"></div></div>',
    ).join('') + '</div>';
  } else if (error && items.length === 0) {
    body = '<section class="card empty-card"><div class="empty-icon is-danger">' + icon('alert') + '</div><h2>服务配置读不出来</h2><p>' + esc(error) + '</p><div class="empty-actions"><button class="btn btn-primary" data-action="refresh-providers">' + icon('refresh') + ' 重试</button></div></section>';
  } else if (items.length === 0) {
    body = '<section class="card empty-card"><div class="empty-icon">' + icon('plug') + '</div><h2>还没读到任何工具</h2><p>请稍后刷新，重新读取服务清单。</p><div class="empty-actions"><button class="btn btn-primary" data-action="refresh-providers">' + icon('refresh') + ' 刷新</button></div></section>';
  } else {
    const groups = roles.map((role, i) => {
      const list = items.filter(p => {
        const category = categoryMeta(p.category).key;
        const index = roles.findIndex(group => group.categories.includes(category));
        return (index < 0 ? roles.length - 1 : index) === i;
      });
      if (!list.length) return '';
      return `<section class="provider-group">
        <h2>${icon(role.symbol)}${role.title}<small>${list.length}</small></h2>
        <div class="provider-list">${list.map(renderProviderCard).join('')}</div>
      </section>`;
    }).join('');
    body = groups || '<section class="card empty-card"><div class="empty-icon">' + icon('plug') + '</div><h2>工具列表是空的</h2></section>';
  }
  const nudge = state.providers.nudgeRun ? renderNextBanner('前往今日选品', 'monitor') : '';
  return head + nudge + (loaded ? renderSecurityBanner() : '') + body;
};
