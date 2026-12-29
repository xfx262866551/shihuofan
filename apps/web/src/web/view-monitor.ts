// Page 1: automated selection pipeline monitor.

import type { RunView, StepView } from './types.js';
import {
  asString, esc, fmtCny, fmtClock, fmtDuration, fmtElapsed, fmtInt, fmtTime,
  isRecord, levelMeta, runStatusKey, runStatusMeta, stepStatusKey,
  stepStatusMeta, summaryLabel, displayText, plainToolText,
} from './format.js';
import { icon, spinner } from './icons.js';
import { DEFAULT_STEPS, isRunActive, normalizeRun, summaryEntriesOf } from './normalize.js';
import { currentSite, canOperate, canManageProviders, state } from './store.js';
import { renderNextCta, renderFlowBar, renderOnboardingCard } from './view-onboarding.js';

const PARAM_LABELS: Record<string, string> = {
  siteCode: '站点',
  keyword: '选品关键词',
  maxProducts: '选品数量',
  dailyBudgetCny: '本轮最多花费',
  dailyLimitCny: '今日预算上限',
  dailyCapCny: '今日预算上限',
  triggerMode: '选品方式',
  runId: '这次运行的编号',
  batchRef: '批次号',
  mode: '运行方式',
  source: '从哪里触发',
};

const plainLog = (text: string): string => plainToolText(text)
  .replace(/fx_auto/gi, '实时汇率').replace(/预算熔断/g, '预算已用完')
  .replaceAll('向量余弦去重', '去掉重复款').replaceAll('利润闸门', '利润检查')
  .replaceAll('越南选品信号', '找热卖商品').replaceAll('飞书单向同步', '通知飞书')
  .replace(/新增或续跑/g, '找到或继续处理')
  .replace(/vision_review/gi, '图片预审').replace(/VND/gi, '越南盾').replace(/CNY/gi, '人民币')
  .replace(/(?:selection_)?(?:echotik|fastmoss)/gi, '热卖榜单').replace(/apify/gi, '找货工具')
  .replace(/\bmain_[1-5]\b/g, '备用主图').replace(/\bmain\b/g, '主图')
  .replace(/\b(?:scene|detail|dimensions|usage|package)\b/g, '详情图')
  .replace(/\bVN\b/g, '越南').replace(/\bAI\b/g, '智能工具');
const stepName = (key: string, label = ''): string =>
  displayText(plainLog(label)).replace(/^\d+\.\s*/, '') ||
  DEFAULT_STEPS.find(s => s.key === key)?.label.replace(/^\d+\.\s*/, '') || displayText(plainLog(key), '选品处理');
const logMessage = (text: string): string => displayText(plainLog(text),
  /失败|错误|异常|HTTP|error|fail/i.test(text) ? '请检查服务设置和网络连接。' : '这一步没有详细说明。');
const levelName = (level: string): string => /error|fatal/.test(level) ? '错误' : /warn/.test(level) ? '提醒' : '记录';

const paramLabel = (key: string): string => PARAM_LABELS[key] ?? '其他设置';

const formatParamValue = (key: string, value: unknown): string => {
  if (key === 'keyword') return asString(value);
  if (key === 'siteCode') return currentSite().name;
  if (key === 'triggerMode' || key === 'mode') {
    const s = asString(value).toLowerCase();
    if (s === 'auto' || s === 'live') return '正式选品';
    if (s === 'sandbox' || s === 'mock') return '演示选品（免费）';
  }
  if (key === 'dailyBudgetCny' || key === 'dailyLimitCny' || key === 'dailyCapCny') {
    const num = typeof value === 'number' ? value : Number(asString(value));
    return Number.isFinite(num) ? fmtCny(num, 2) : '—';
  }
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (typeof value === 'number') return fmtInt(value);
  if (value === null || value === undefined) return '—';
  if (Array.isArray(value)) return value.length + ' 项';
  if (isRecord(value)) return Object.keys(value).length + ' 项';
  return displayText(plainLog(asString(value)), '—');
};

export const displayedRun = (): RunView | null => {
  if (state.selectedRunId) {
    const found = state.runs.items.find((run) => run.id === state.selectedRunId);
    if (found) return found;
  }
  if (state.activeRun) {
    const fresh = state.runs.items.find((run) => run.id === state.activeRun?.id);
    if (fresh) return fresh;
    return state.activeRun;
  }
  return state.runs.items[0] ?? null;
};

const stepsOf = (run: RunView | null): StepView[] => {
  if (run && !isRunActive(run.status) && run.steps.length > 0) return run.steps;
  return DEFAULT_STEPS.map(step => run?.steps.find(s => s.key === step.key) ?? ({
    key: step.key,
    label: step.label,
    status: 'pending',
    count: null,
    message: '',
    durationMs: null,
  }));
};

const renderProgress = (run: RunView): string => {
  const steps = stepsOf(run);
  const queued = runStatusKey(run.status) === 'queued';
  const current = steps.findIndex(step => stepStatusKey(step.status) === 'running');
  const step = steps[current];
  const message = queued ? '正在排队，稍后开始选品' : !step ? '正在选品…'
    : step.key === 'evidence_media' ? '正在整理卖点、制作商品图' : stepName(step.key, step.label);
  const bars = steps.map(item => `<i class="is-${stepStatusKey(item.status)}"></i>`).join('');
  return `<div class="run-progress" role="status">
    <div><img src="./assets/sail-loading.webp" alt="" width="32" height="32" decoding="async" />${esc(message)}
      ${!queued && step ? `<b>第 ${current + 1} 步，共 ${steps.length} 步</b>` : ''}</div>
    <span class="run-track" aria-hidden="true">${bars}</span>
  </div>`;
};

const stepNode = (step: StepView, index: number): string => {
  const key = stepStatusKey(step.status);
  let inner = String(index + 1);
  if (key === 'done') inner = icon('check');
  else if (key === 'failed') inner = icon('x');
  else if (key === 'blocked') inner = icon('alert');
  else if (key === 'skipped') inner = icon('minus');
  else if (key === 'running') inner = spinner('spinner-sm');
  return '<div class="pipe-node">' + inner + '</div>';
};

const renderPipeline = (run: RunView | null): string => {
  const steps = stepsOf(run);
  const items = steps.map((step, index) => {
    const key = stepStatusKey(step.status);
    const meta = stepStatusMeta(step.status);
    const metaParts: string[] = [];
    if (step.count !== null) metaParts.push('<span class="pipe-chip">' + esc(fmtInt(step.count)) + ' 项</span>');
    if (step.durationMs !== null) metaParts.push('<span class="pipe-chip">' + esc(fmtDuration(step.durationMs)) + '</span>');
    const message = step.message || (key === 'pending' && run && isRunActive(run.status) ? '等待执行' : '');
    return [
      '<li class="pipe-step is-' + key + '">',
      stepNode(step, index),
      '<div class="pipe-body">',
      '<div class="pipe-top"><span class="pipe-name">' + esc(stepName(step.key, step.label)) + '</span>' +
        '<span class="' + meta.cls + '">' + esc(meta.text) + '</span></div>',
      message ? '<div class="pipe-msg">' + esc(logMessage(message)) + '</div>' : '',
      metaParts.length ? '<div class="pipe-meta">' + metaParts.join('') + '</div>' : '',
      '</div>',
      '</li>',
    ].join('');
  }).join('');
  return '<ol class="pipeline" aria-label="自动选品的 7 个步骤">' + items + '</ol>';
};

const renderSummaryChips = (run: RunView | null): string => {
  if (!run) return '';
  let entries = summaryEntriesOf(run.summary);
  if (isRecord(run.paramsSnapshot) && run.paramsSnapshot.triggerMode === 'sandbox') {
    entries = entries.filter(entry => entry.label !== '已发飞书');
  }
  if (entries.length === 0) {
    entries = run.steps.filter((s) => s.count !== null).slice(0, 8).map((s) => ({
      label: summaryLabel(s.key) !== s.key ? summaryLabel(s.key) : stepName(s.key, s.label),
      value: fmtInt(s.count),
    }));
  }
  if (entries.length === 0) return '';
  return '<div class="summary-chips">' + entries.map((entry) =>
    '<div class="summary-chip"><span>' + esc(entry.label) + '</span><b class="num">' + esc(entry.value) + '</b></div>',
  ).join('') + '</div>';
};

const renderParams = (snapshot: unknown): string => {
  if (!isRecord(snapshot) || Object.keys(snapshot).length === 0) {
    if (snapshot === null || snapshot === undefined || snapshot === '') {
      return '<div class="empty-inline">这轮没有保存选品设置</div>';
    }
    return '<div class="empty-inline">' + esc(displayText(asString(snapshot), '设置未记录')) + '</div>';
  }
  const sandbox = snapshot.triggerMode === 'sandbox' || snapshot.mode === 'sandbox';
  const rows = Object.entries(snapshot).filter(([key, v]) => Object.hasOwn(PARAM_LABELS, key) && v !== null && v !== undefined).map(([key, value]) =>
    '<div class="kv"><span>' + esc(paramLabel(key)) + '</span><b class="num">' + esc(formatParamValue(key, sandbox && key === 'dailyBudgetCny' ? 0 : value)) + '</b></div>',
  ).join('');
  return '<div class="kv-grid">' + (rows || '<div class="empty-inline">这轮没有保存选品设置</div>') + '</div>';
};

const renderLogs = (run: RunView | null): string => {
  if (!run || run.logs.length === 0) {
    return '<div class="log-empty">' + icon('file') + '<span>' + (run ? '这轮还没有记录' : '开始跑以后，这里会实时滚动显示每一步') + '</span></div>';
  }
  const logs = run.logs.slice(-300);
  const autoScroll = isRunActive(run.status) && state.page === 'monitor' ? '1' : '0';
  const rows = logs.map((log) => {
    const step = log.step ? '<span class="log-step">' + esc(stepName(log.step)) + '</span>' : '';
    return '<div class="log-row ' + levelMeta(log.level) + '">' +
      '<span class="log-time">' + esc(fmtClock(log.ts) || '--:--:--') + '</span>' +
      '<span class="log-level">' + levelName(log.level) + '</span>' +
      step +
      '<span class="log-msg">' + esc(logMessage(log.message)) + '</span>' +
      '</div>';
  }).join('');
  return '<div class="log-panel" data-scroll-key="run-logs" data-autoscroll="' + autoScroll + '">' + rows + '</div>';
};

const runKeyword = (run: RunView) => run.keywordSummary?.keyword ?? run.paramsSnapshot?.keyword;

function renderKeywordSummary(run: RunView, noteInTitle = false): string {
  const summary = run.keywordSummary;
  const keyword = runKeyword(run);
  const term = keyword ? '<span class="run-term">' + icon('search') + esc(keyword) + '</span>' : '';
  // A queued run can still have zero counters. Wait for the result before announcing no matches.
  if (!summary) return term;
  if (summary.mode === 'none') return '<p>' + esc(summary.note) + '</p>';
  if (runStatusKey(run.status) !== 'done' && !summary.matchedCount) return term;
  const counts = ['获取 ' + fmtInt(summary.scannedCount), '匹配 ' + fmtInt(summary.matchedCount),
    '新增 ' + fmtInt(summary.createdCount)].join(' 款 · ') + ' 款';
  const note = noteInTitle ? '' : '<p>' + esc(summary.note) + '</p>';
  return term + note + '<p class="keyword-counts">' + counts + '</p>';
}

export const runResult = (run: RunView) => {
  const status = runStatusKey(run.status);
  if (status === 'failed' || run.runFailed || run.outcome === 'failed') {
    const step = stepName(run.failedStep, run.failedStepLabel);
    return { tone: 'danger', badge: '任务失败', title: '本轮任务失败：在「' + step + '」步骤中断',
      advice: canManageProviders() ? '请检查服务设置和网络连接，再重新选品。' : '请联系管理员检查服务和网络连接。', showProducts: false };
  }
  if (status !== 'done') return null;
  const summary = run.keywordSummary;
  if (summary && summary.mode !== 'none' && summary.matchedCount === 0) {
    return { tone: 'neutral', badge: '没有匹配商品', title: summary.note, emptySearch: true,
      advice: '可以换个关键词，或留空再试。', showProducts: false };
  }
  if (run.outcome === 'needs_data') {
    return { tone: 'warn', badge: '待补资料', title: '已找到商品，部分资料待补',
      advice: '请到选品池查看缺什么，补齐后再算利润。', showProducts: true };
  }
  if (run.outcome === 'empty' || (run.outcome === 'ok' && !run.readyCount && (run.rejectedCount ?? 0) > 0)) {
    return { tone: 'neutral', badge: '暂无可用商品', title: '本轮没有新增可用商品',
      advice: '可在下方查看筛选记录。', showProducts: false };
  }
  if (run.outcome === 'partial') {
    return { tone: 'warn', badge: '部分完成', title: '部分商品未处理完',
      advice: '请查看下方记录，核对没处理完的原因。', showProducts: true };
  }
  return { tone: 'ok', badge: '已完成', title: '本轮完成', advice: '去选品池核对利润、图片和卖点。', showProducts: true };
};

const renderResult = (run: RunView): string => {
  const result = runResult(run);
  const keyword = renderKeywordSummary(run, result?.emptySearch);
  if (!result) return keyword ? '<div class="run-keyword-progress">' + keyword + '</div>' : '';
  const count = (label: string, n: number | null) => label + (n === null ? '数量未记录' : ' ' + fmtInt(n) + ' 款');
  const counts = result.tone === 'danger' || result.emptySearch ? []
    : run.outcome === 'needs_data' ? [count('缺资料', run.missingDataCount)]
    : result.tone === 'neutral' ? [count('重复', run.duplicateCount), count('预审未通过', run.complianceCount),
        run.lossCount === null && run.rejectedCount !== null ? count('共淘汰', run.rejectedCount) + '（亏损数量未单列）' : count('确认亏损', run.lossCount)]
    : [count('可用', run.readyCount), count('失败', run.failedItemCount), count('淘汰', run.rejectedCount)];
  return '<div class="banner run-result banner-' + result.tone + '" role="' + (result.tone === 'danger' ? 'alert' : 'status') + '">' +
    '<div class="banner-icon">' + icon(result.tone === 'ok' ? 'check-circle' : result.tone === 'neutral' ? 'info' : 'alert') + '</div>' +
    '<div class="banner-body"><b>' + esc(result.title) + '</b>' + keyword +
    '<p>' + (counts.length ? counts.join('，') + '。' : '') + result.advice + '</p></div>' +
    (result.tone === 'danger' ? renderNextCta('检查服务配置', 'providers') : '') +
    (run.outcome === 'needs_data' && !result.emptySearch ? renderNextCta(canManageProviders() ? '去补费用规则' : '查看费用规则', 'fees') : '') +
    (result.showProducts ? renderNextCta('去选品池', 'products') : '') + '</div>';
};

const runBadge = (run: RunView) => {
  const result = runResult(run);
  return result ? { cls: 'badge badge-' + result.tone, text: result.badge } : runStatusMeta(run.status);
};

const renderRunDetail = (run: RunView | null): string => {
  if (!run) {
    return [
      '<section class="card run-card run-card-empty">',
      '<div class="run-card-head">',
      '<div class="run-title-wrap"><div class="run-title"><span class="run-dot is-idle"></span>等待开始</div>',
      '<p class="run-sub">开始后可在这里查看进度。</p></div>',
      '</div>',
      renderPipeline(null),
      '</section>',
    ].join('');
  }
  const statusMeta = runBadge(run);
  const running = isRunActive(run.status);
  const activeLabel = running ? '本轮进度' : '选品结果';
  const started = fmtTime(run.startedAt, true);
  const elapsed = fmtElapsed(run.startedAt, run.finishedAt || undefined);
  const finished = run.finishedAt ? fmtTime(run.finishedAt, true) : '';
  return [
    '<section class="card run-card">',
    '<div class="run-card-head">',
    '<div class="run-title-wrap">',
    '<div class="run-title">' + activeLabel +
      '<span class="' + statusMeta.cls + '">' + esc(statusMeta.text) + '</span></div>',
    '<div class="run-meta">',
    '<span>' + icon('clock') + ' 开始 ' + esc(started) + '</span>',
    '<span>' + icon('activity') + ' 耗时 ' + esc(elapsed) + '</span>',
    finished ? '<span>' + icon('check-circle') + ' 结束 ' + esc(finished) + '</span>' : '',
    '</div>',
    '</div>',
    '</div>',
    running && (!canOperate() || state.activeRun?.id !== run.id) ? renderProgress(run) : '',
    renderResult(run),
    renderSummaryChips(run),
    `<details data-detail-key="steps-${esc(run.id)}" ${running || run.runFailed ? 'open' : ''}><summary>${icon('layers')}选品过程${icon('chevron-down')}</summary>${renderPipeline(run)}</details>`,
    `<details data-detail-key="params-${esc(run.id)}"><summary>${icon('settings')}本轮设置${icon('chevron-down')}</summary>${renderParams(run.paramsSnapshot)}</details>`,
    `<details data-detail-key="logs-${esc(run.id)}"><summary>${icon('file')}执行记录 · ${run.logs.length} 条${icon('chevron-down')}</summary>${renderLogs(run)}</details>`,
    '</section>',
  ].join('');
};

const renderHistory = (): string => {
  const { items, loading, error, loaded } = state.runs;
  const current = displayedRun();
  let body = '';
  if (loading && items.length === 0) {
    body = '<div class="skeleton-list">' + Array.from({ length: 3 }).map(() => '<div class="skeleton-row"></div>').join('') + '</div>';
  } else if (error && items.length === 0) {
    body = '<div class="error-inline">' + icon('alert') + '<div><b>以前的运行记录读不出来</b><p>' + esc(error) + '</p></div><button class="btn btn-ghost btn-sm" data-action="refresh-monitor">重试</button></div>';
  } else if (items.length === 0) {
    body = '<div class="empty-inline">' + (loaded ? '完成首次选品后，可在这里回看每一轮。' : '正在读取以前的运行记录…') + '</div>';
  } else {
    body = '<div class="run-list">' + items.map((run) => {
      const meta = runBadge(run);
      const selected = current && current.id === run.id;
      const keyword = runKeyword(run);
      const counts = summaryEntriesOf(run.summary).slice(0, 4);
      const chips = counts.length > 0
        ? counts.map((c) => '<span class="mini-stat">' + esc(c.label) + ' <b>' + esc(c.value) + '</b></span>').join('')
        : run.steps.filter((s) => s.count !== null).slice(0, 4).map((s) => '<span class="mini-stat">' + esc(stepName(s.key, s.label)) + ' <b>' + esc(fmtInt(s.count)) + '</b></span>').join('');
      return [
        '<button type="button" class="run-row' + (selected ? ' is-selected' : '') + '" data-action="select-run" data-run-id="' + esc(run.id) + '">',
        '<span class="run-row-status"><span class="' + meta.cls + '">' + esc(meta.text) + '</span></span>',
        '<span class="run-row-main"><b>' + esc(fmtTime(run.startedAt, false)) + '</b>',
        keyword ? '<span class="run-row-keyword">' + esc(keyword) + '</span>' : '',
        '<span class="run-row-meta">耗时 ' + esc(fmtElapsed(run.startedAt, run.finishedAt || undefined)) + '</span></span>',
        '<span class="run-row-stats">' + chips + '</span>',
        '<span class="run-row-arrow">' + icon('chevron-right') + '</span>',
        '</button>',
      ].join('');
    }).join('') + '</div>';
  }
  return [
    '<section class="card history-card">',
    '<div class="card-head">',
    '<h3>选品记录</h3><span class="dim">' + items.length + ' 轮</span>',
    '</div>',
    body,
    '</section>',
  ].join('');
};

const renderConsole = (): string => {
  const active = state.activeRun;
  const running = active !== null && isRunActive(active.status);
  const submitting = state.runs.submitting;
  const disabled = submitting || running;
  const budget = state.budget.policy;
  const budgetHint = budget
    ? '<span class="console-budget">今日预算上限 ' + esc(fmtCny(budget.dailyLimitCny, 2)) + ' · 今日余额 <b class="num">' + esc(fmtCny(budget.remainingCny, 2)) + '</b>' + (budget.fuseTripped ? ' · <span class="text-danger">正式选品已暂停</span>' : '') + '</span>'
    : '';
  const mode = state.runForm.triggerMode;
  const submitLabel = submitting
    ? spinner('spinner-sm') + ' 启动中…'
    : running
      ? spinner('spinner-sm') + ' 选品中…'
      : icon('play') + ' 开始选品';
  return [
    `<form class="card run-console" data-form="run">
      <div class="console-head"><h2>开启新一轮选品</h2>${budgetHint}</div>
      <div class="console-keyword">
        <label class="field-label" for="run-keyword">选品关键词（选填）</label>
        <div class="input-wrap has-icon-left">${icon('search')}
          <input id="run-keyword" type="text" maxlength="100" autocomplete="off" placeholder="例如：厨房置物架"
            aria-describedby="run-keyword-hint" data-input="run-keyword" data-focus-key="run-keyword"
            value="${esc(state.runForm.keyword)}" ${disabled ? 'disabled' : ''}>
          <button type="button" class="icon-btn" aria-label="清空选品关键词" data-action="clear-run-keyword"
            ${disabled ? 'disabled' : ''}>${icon('x')}</button>
        </div>
        <span class="field-hint" id="run-keyword-hint">留空自动选品，填写后只查找相关商品</span>
      </div>
      <div class="console-grid">
        <div class="field"><span class="field-label">选品方式</span>
          <div class="segmented" role="group" aria-label="选品方式">
            ${(['auto','sandbox'] as const).map(key => `<button type="button" class="seg-btn" aria-pressed="${mode === key}" data-action="set-run-mode" data-mode="${key}" ${disabled ? 'disabled' : ''}>${key === 'auto' ? '正式选品' : '免费演示'}</button>`).join('')}
          </div>
        </div>
        <label class="field"><span class="field-label">选品数量 · 1–100</span>
          <div class="input-wrap"><input type="number" min="1" max="100" step="1" inputmode="numeric" data-input="run-max-products" data-focus-key="run-max" value="${esc(state.runForm.maxProducts)}" ${disabled ? 'disabled' : ''}>款</div></label>
        <label class="field"><span class="field-label">本轮预算</span>
          <div class="input-wrap">¥<input type="number" min="0.01" step="0.01" inputmode="decimal" data-input="run-daily-budget" data-focus-key="run-budget" value="${mode === 'sandbox' ? '0' : esc(state.runForm.dailyBudgetCny)}" ${disabled || mode === 'sandbox' ? 'disabled' : ''}>元</div></label>
        <button type="submit" class="btn btn-primary btn-lg" ${disabled ? 'disabled aria-busy="true"' : ''}>${submitLabel}</button>
      </div>
      ${running ? renderProgress(active) : ''}
      <p class="field-hint">${icon('info')} ${mode === 'sandbox' ? '只用示例商品，不连接外部服务，也不扣预算。' : '联网选品可能收费，智能服务花费不超过今日余额。'}</p>
    </form>`,
  ].join('');
};

// A small ink drawing of the sea route, kept local with the rest of the shell.
export const harbour = `<svg class="harbour" aria-hidden="true" viewBox="0 0 240 84" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
  <circle cx="158" cy="36" r="29" fill="#d6e8df" stroke="none"/>
  <g opacity=".45">
    <path d="M3 64h232M10 69h43m13 0h68m26 0h40m-94 5h41m45 0h25M20 64V35h6v29m-6-29 12-18h5l20 18H26m2 0 9-18m14 18v9m-3 1 3 3 3-3M9 35h11L9 30zm0-5 23-13M180 64V52h12v12m1 0V42h15v22m0-12h9v12m4-4v-9"/>
    <path d="M95 21q4-2 7 1 3-5 8-5m-38 9q5-1 7 2 3-4 7-4M181 31q4-2 7 2 3-5 8-5"/>
  </g>
  <path fill="#fffefa" d="M57 53V39h5v-8h16v8h5v14Zm9-22v-8m-3 3h6m-8 13h18M65 35h3m4 0h3"/>
  <path fill="#97beb0" d="M89 52V42h19v10m3 0V42h19v10m3 0V42h19v10"/>
  <path fill="#fffefa" d="M100 42V32h19v10m3 0V32h19v10"/>
  <path stroke-width="1" d="M95 45v5m4-5v5m4-5v5m14-5v5m4-5v5m4-5v5m14-5v5m4-5v5m4-5v5M106 35v5m4-5v5m4-5v5m14-5v5m4-5v5m4-5v5"/>
  <path fill="#397f76" d="m48 52 11 12h95l17-16h-13l-5 4Z"/><path stroke="#fffefa" d="M63 58h37m48-1h5"/>
</svg>`;

const presets = [
  ['0 8 * * *', '每天 08:00'],
  ['0 9,21 * * *', '每天 09:00 与 21:00'],
  ['30 8 * * 1-5', '工作日 08:30'],
] as const;

const scheduleClock = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function scheduleTime(time: string | null, fallback: string): string {
  return time && Number.isFinite(Date.parse(time)) ? scheduleClock.format(new Date(time)) : fallback;
}

function renderSchedule(): string {
  const { data, error, saving } = state.schedule;
  const title = `<h3>${icon('clock')}定时自动选品</h3>`;
  if (!data || error) return `<section class="card schedule-card"><div class="section-head">${title}
    ${error ? `<span class="text-danger">${esc(error)}</span><button class="btn btn-ghost btn-sm" data-action="refresh-monitor">重试</button>`
      : '<span class="dim">正在读取定时设置…</span>'}</div></section>`;
  const preset = presets.find(([rule]) => data.cronExpr === rule);
  const demo = data.triggerMode === 'sandbox';
  return `<section class="card schedule-card">
    <div class="schedule-summary">
      <div>
        <div class="section-head">${title}
          <span class="badge badge-${data.enabled ? 'brand' : 'neutral'}">${data.enabled ? '已开启' : '未开启'}</span>
        </div>
        <p>${preset ? preset[1] : '自定义时间'}（北京时间） · ${demo ? '演示模式' : '正式自动选品'}
          · 每轮 ${esc(data.maxProducts)} 款 · 每日预算 ${fmtCny(Number(data.dailyBudgetCny))}</p>
      </div>
      <dl class="schedule-times">
        <div><dt>下次选品</dt><dd>${data.enabled ? scheduleTime(data.nextRunAt, '待安排') : '未安排'}</dd></div>
        <div><dt>上次选品</dt><dd>${scheduleTime(data.lastRunAt, '还没运行')}</dd></div>
      </dl>
    </div>
    ${canManageProviders() ? `<details data-detail-key="schedule">
      <summary>${icon('edit')}编辑定时设置 ${icon('chevron-down')}</summary>
      <form class="work-form schedule-editor" data-form="schedule" data-draft-key="schedule-${state.activeSite}">
        <label class="field"><span class="field-label">选品频率（北京时间）</span>
          <select name="frequency" id="schedule-frequency" data-input="frequency">
            ${presets.map(([rule, label]) => `<option value="${rule}" ${rule === data.cronExpr ? 'selected' : ''}>${label}</option>`).join('')}
            <option value="" ${preset ? '' : 'selected'}>自定义时间规则</option>
          </select>
        </label>
        <label class="field"><span class="field-label">选品方式</span><select id="schedule-mode" name="triggerMode">
          <option value="auto" ${demo ? '' : 'selected'}>正式自动选品</option>
          <option value="sandbox" ${demo ? 'selected' : ''}>演示模式</option>
        </select></label>
        <label class="field"><span class="field-label">每轮款数（1–100）</span>
          <input type="number" name="maxProducts" id="schedule-max" min="1" max="100" step="1" required value="${esc(data.maxProducts)}"></label>
        <label class="field"><span class="field-label">每日预算（元）</span>
          <input type="number" name="dailyBudgetCny" id="schedule-budget" min="0.5" max="500" step="0.01" required value="${esc(data.dailyBudgetCny)}"></label>
        <label class="field full-row custom-time" ${preset ? 'hidden' : ''}><span class="field-label">自定义时间规则</span>
          <input id="schedule-rule" name="cronExpr" required ${preset ? 'disabled' : ''} value="${esc(data.cronExpr)}">
          <span class="field-hint">用空格隔开分钟、小时、日、月、星期，星号表示每次都选。例如 30 8 * * 1-5 表示周一到周五早上八点半。</span></label>
        <div class="full-row work-actions">
          <label class="work-check"><input type="checkbox" role="switch" id="schedule-enabled" name="enabled" ${data.enabled ? 'checked' : ''}>开启定时选品</label>
          <span class="field-hint">正式选品可能产生费用，演示模式不扣费。</span>
          <button class="btn btn-primary" type="submit" ${saving ? 'disabled' : ''}>保存定时设置</button>
        </div>
      </form>
    </details>` : ''}
  </section>`;
}

export const renderMonitor = (): string => {
  const active = state.activeRun;
  const running = active !== null && isRunActive(active.status);
  const head = `<section class="hero-banner">
    <img class="hero-banner-bg" src="./assets/studio-banner-ambient.webp" alt="" aria-hidden="true" decoding="async" />
    <div class="hero-banner-body">
      <div class="hero-copy">
        <span class="hero-eyebrow"><i class="hero-dot${running ? ' is-live' : ''}"></i>${currentSite().name} · ${running ? '正在自动选品' : '选品工作台'}</span>
        <h1>今日选品</h1>
        <p class="hero-sub">从${currentSite().name}热卖榜找商品，自动比价、估算利润并准备上架资料。</p>
      </div>
      <div class="hero-actions">
        <button class="icon-btn hero-icon-btn" data-action="refresh-monitor" aria-label="刷新选品记录" ${state.runs.loading ? 'disabled' : ''}>${state.runs.loading ? spinner() : icon('refresh')}</button>
        <button class="btn hero-btn" data-action="nav" data-page="products">进入选品池 ${icon('arrowRight')}</button>
      </div>
    </div>
  </section>`;
  if (state.connection === 'offline') return head;
  if (state.connection === 'checking' && !state.runs.loaded) return head + '<div class="skeleton-card"><div class="skeleton-block tall"></div></div>';
  const run = displayedRun();
  return head + '<section class="card guide">' + renderFlowBar(state.page) + renderOnboardingCard() + '</section>' +
    (canOperate() ? renderConsole() : '') + renderSchedule() + '<div class="monitor-grid">' + renderRunDetail(run) + renderHistory() + '</div>';
};

export const mergeRunIntoState = (runRaw: unknown): RunView => {
  const run = normalizeRun(runRaw);
  if (run.siteCode !== state.activeSite) throw new Error('这条选品记录不属于当前站点，请刷新后重试。');
  const idx = state.runs.items.findIndex((item) => item.id === run.id);
  if (idx >= 0) state.runs.items[idx] = run;
  else state.runs.items.unshift(run);
  if (state.activeRun && state.activeRun.id === run.id) state.activeRun = run;
  return run;
};

