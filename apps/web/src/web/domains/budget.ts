import { api } from '../api.js';
import { errMessage, handleNetworkFailure, noteSuccess, trimNum, toast, isCancelled, handleError } from '../core/feedback.js';
import { render } from '../core/shell.js';
import { fmtCny, isRecord } from '../format.js';
import { normalizeBudget, normalizeBudgetPolicy } from '../normalize.js';
import { state } from '../store.js';

function syncBudgetCap(cap: number): void {
  const previous = state.budget.policy?.dailyLimitCny;
  const runLimit = Number(state.runForm.dailyBudgetCny);
  if (previous === undefined || runLimit === previous || runLimit > cap) {
    state.runForm.dailyBudgetCny = trimNum(cap);
  }
  state.budget.limitDraft = trimNum(cap);
}

export async function loadBudget(manual = false): Promise<void> {
  if (state.budget.loading) return;
  if (state.connection === 'offline') {
    if (manual) toast('error', '连不上后台，读不到每日预算数据');
    return;
  }
  state.budget.loading = true;
  state.budget.error = '';
  render();
  try {
    const json = await api.getBudget();
    noteSuccess();
    const { policy, ledger } = normalizeBudget(json);
    if (policy) syncBudgetCap(policy.dailyLimitCny);
    state.budget.policy = policy;
    state.budget.ledger = ledger;
    state.budget.loaded = true;
  } catch (err) {
    if (isCancelled(err)) return;
    state.budget.error = errMessage(err);
    handleNetworkFailure(err);
    if (state.budget.policy) toast('error', '刷新每日预算失败：' + errMessage(err));
  } finally {
    state.budget.loading = false;
    render();
  }
}

export async function saveBudget(): Promise<void> {
  if (state.budget.saving) return;
  const value = Number(state.budget.limitDraft);
  if (!Number.isFinite(value) || value <= 0) {
    toast('error', '“今日预算上限”要填大于 0 的数字');
    return;
  }
  const rounded = Math.round(value * 100) / 100;
  state.budget.saving = true;
  render();
  try {
    const json = await api.updateBudgetPolicy(rounded);
    noteSuccess();
    const policyRaw = isRecord(json) && isRecord(json.policy) ? json.policy : json;
    const normalized = normalizeBudgetPolicy(policyRaw);
    const cap = normalized?.dailyLimitCny ?? rounded;
    syncBudgetCap(cap);
    if (normalized) {
      state.budget.policy = normalized;
    } else if (state.budget.policy) {
      state.budget.policy = { ...state.budget.policy, dailyLimitCny: rounded };
    }
    toast('success', '今日预算上限已改成 ' + fmtCny(cap, 2));
    state.budget.saving = false;
    render();
    void loadBudget(false);
  } catch (err) {
    state.budget.saving = false;
    handleError(err, '保存花销上限失败');
    render();
  }
}
