import { sequence } from '../core/requests.js';
import { api, ApiError } from '../api.js';
import { sleep, errMessage, handleNetworkFailure, noteSuccess, toast, isCancelled, handleError } from '../core/feedback.js';
import { render } from '../core/shell.js';
import { clampNum, runStatusKey } from '../format.js';
import { isRunActive, normalizeRunList } from '../normalize.js';
import { fieldValue, setFormBusy } from '../shared/ui/forms.js';
import { canManageProviders, canOperate, state } from '../store.js';
import type { RunView } from '../types.js';
import { mergeRunIntoState, runResult } from '../view-monitor.js';
import { loadBudget } from './budget.js';
import { loadOnboarding } from './onboarding.js';
import { loadProducts } from './products/pool.js';

export async function loadRuns(_manual = false): Promise<void> {
  if (state.runs.loading || state.runs.submitting) return;
  if (state.connection === 'offline') return;
  state.runs.loading = true;
  state.runs.error = '';
  render();
  // A post or poll can replace the active run while a history refresh is pending.
  const context = state.runs;
  const previous = state.activeRun;
  const current = () => context === state.runs && !context.submitting && previous === state.activeRun;
  try {
    const json = await api.listRuns();
    if (!current()) return;
    noteSuccess();
    const runs = normalizeRunList(json).filter(run => run.siteCode === state.activeSite);
    state.runs.items = runs;
    state.runs.loaded = true;
    if (state.activeRun) {
      const fresh = runs.find((r) => r.id === state.activeRun?.id);
      if (fresh) {
        state.activeRun = fresh;
        if (fresh.id === state.pollingRunId && !isRunActive(fresh.status)) finishPolling(fresh);
      }
    }
    const active = runs.find((r) => isRunActive(r.status));
    if (active) {
      state.activeRun = active;
      if (!state.selectedRunId) state.selectedRunId = active.id;
      ensurePolling(active.id);
    }
  } catch (err) {
    if (!current() || isCancelled(err)) return;
    state.runs.error = errMessage(err);
    handleNetworkFailure(err);
    if (state.runs.items.length > 0) toast('error', '刷新以前的运行记录失败：' + errMessage(err));
  } finally {
    if (context === state.runs) {
      state.runs.loading = false;
      render();
    }
  }
}

export async function loadSchedule(): Promise<void> {
  const schedule = state.schedule;
  if (schedule.loading || schedule.saving) return;
  schedule.loading = true;
  try {
    schedule.data = (await api.getSchedule()).schedule;
    schedule.error = '';
  } catch (err) {
    if (!isCancelled(err)) schedule.error = '暂时读不到定时设置';
  } finally {
    schedule.loading = false;
    if (schedule === state.schedule) render();
  }
}

export async function saveSchedule(form: HTMLFormElement): Promise<void> {
  const schedule = state.schedule;
  if (!canManageProviders() || schedule.loading || schedule.saving || !schedule.data) return;
  const fields = new FormData(form);
  const cronExpr = fieldValue(fields, 'frequency') || fieldValue(fields, 'cronExpr');
  if (cronExpr.split(/\s+/).length !== 5) {
    toast('error', '请按分钟、小时、日、月、星期填写五段时间。');
    return;
  }
  schedule.saving = true;
  setFormBusy(form, true);
  try {
    const saved = await api.saveSchedule({
      enabled: fields.has('enabled'), cronExpr,
      maxProducts: Number(fields.get('maxProducts')), dailyBudgetCny: Number(fields.get('dailyBudgetCny')),
      triggerMode: fields.get('triggerMode') === 'sandbox' ? 'sandbox' : 'auto',
    });
    if (schedule !== state.schedule) return;
    schedule.data = saved.schedule;
    const editor = form.closest('details');
    if (editor) editor.open = false;
    toast('success', saved.schedule.enabled ? '已保存并开启定时选品' : '已保存，定时选品未开启');
  } catch (err) {
    if (schedule === state.schedule) handleError(err, '定时设置未保存');
  } finally {
    schedule.saving = false;
    setFormBusy(form, false);
    if (schedule === state.schedule) render();
  }
}

// After a run finishes (even when POST /runs returns an already-completed run),
// refresh budget numbers + sidebar "今日 AI 预算" card and the product pool.
function refreshAfterRunFinished(): void {
  void loadBudget(true);
  void loadProducts(false);
  void loadOnboarding();
}

// ---------------------------------------------------------------------------
// Polling
// ---------------------------------------------------------------------------


function ensurePolling(runId: string): void {
  if (state.pollingRunId === runId) return;
  state.pollingRunId = runId;
  const generation = ++sequence.poll;
  void pollLoop(runId, generation);
}

function notifyRunFinished(run: RunView): void {
  const result = runResult(run);
  if (result) {
    const summary = run.keywordSummary;
    const title = result.tone === 'ok' && summary && summary.mode !== 'none' ? summary.note : result.title;
    toast(run.runFailed ? 'error' : result.tone === 'ok' ? 'success' : 'info', title + '。' + result.advice);
  } else if (runStatusKey(run.status) === 'cancelled') toast('info', '本轮选品已取消。');
  else toast('error', '本轮选品没能完成，请查看运行记录后重试。');
}

function finishPolling(run: RunView): void {
  state.pollingRunId = null;
  notifyRunFinished(run);
  refreshAfterRunFinished();
}

async function pollLoop(runId: string, generation: number): Promise<void> {
  let failures = 0;
  while (generation === sequence.poll && state.pollingRunId === runId) {
    await sleep(900);
    if (generation !== sequence.poll || state.pollingRunId !== runId) return;
    const context = state.runs;
    const previous = state.activeRun;
    try {
      const json = await api.getRun(runId);
      if (generation !== sequence.poll || state.pollingRunId !== runId) return;
      if (context !== state.runs || previous !== state.activeRun) continue;
      noteSuccess();
      const run = mergeRunIntoState(json);
      failures = 0;
      if (!isRunActive(run.status)) {
        finishPolling(run);
        render();
        return;
      }
      render();
    } catch (err) {
      if (generation !== sequence.poll || state.pollingRunId !== runId) return;
      if (context !== state.runs || previous !== state.activeRun || isCancelled(err)) continue;
      failures += 1;
      handleNetworkFailure(err);
      if (failures >= 5) {
        state.pollingRunId = null;
        toast('error', '查看运行进度失败：' + errMessage(err));
        render();
        return;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

export async function submitRun(): Promise<void> {
  if (!canOperate() || state.runs.submitting) return;
  if (state.activeRun && isRunActive(state.activeRun.status)) {
    toast('info', '请等待本轮选品结束。');
    return;
  }
  const maxProducts = clampNum(Number(state.runForm.maxProducts), 1, 100);
  if (state.runForm.maxProducts) state.runForm.maxProducts = String(maxProducts);
  const dailyBudget = Number(state.runForm.dailyBudgetCny);
  if (!state.runForm.maxProducts || !Number.isInteger(maxProducts) || maxProducts < 1 || maxProducts > 100) {
    toast('error', '“选品数量”要填 1 到 100 之间的整数');
    return;
  }
  const sandbox = state.runForm.triggerMode === 'sandbox';
  if (!sandbox && (!Number.isFinite(dailyBudget) || dailyBudget <= 0)) {
    toast('error', '“本轮预算”要填大于 0 的数字');
    return;
  }
  state.runs.submitting = true;
  render();
  const context = state.runs;
  try {
    const json = await api.createRun({
      siteCode: state.activeSite,
      maxProducts,
      ...(sandbox ? {} : { dailyBudgetCny: Math.round(dailyBudget * 100) / 100 }),
      triggerMode: state.runForm.triggerMode,
      keyword: state.runForm.keyword,
    });
    if (context !== state.runs) return;
    noteSuccess();
    const run = mergeRunIntoState(json);
    state.activeRun = run;
    state.selectedRunId = run.id;
    state.runs.loaded = true;
    if (isRunActive(run.status)) {
      toast('success', '已开始选品，可在下方查看进度。');
      ensurePolling(run.id);
    } else {
      finishPolling(run);
    }
  } catch (err) {
    if (context !== state.runs) return;
    if (err instanceof ApiError && err.status === 400 && err.code === 'invalid_keyword') {
      toast('error', errMessage(err));
    } else handleError(err, '启动选品失败');
  } finally {
    if (context === state.runs) {
      state.runs.submitting = false;
      render();
    }
  }
}
