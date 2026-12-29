import { ApiError, api } from '../api.js';
import { errMessage, handleNetworkFailure, noteSuccess, toast, isCancelled, handleError } from '../core/feedback.js';
import { render } from '../core/shell.js';
import { asBool, asString, isRecord, pick, pickNum, displayText } from '../format.js';
import { normalizeProvider, normalizeProviderList } from '../normalize.js';
import { canProbePaid, canManageProviders, state } from '../store.js';
import type { ProviderView } from '../types.js';
import { loadBudget } from './budget.js';
import { loadOnboarding } from './onboarding.js';

export async function loadProviders(manual = false): Promise<void> {
  if (!canManageProviders()) return;
  if (state.providers.loading) return;
  if (state.connection === 'offline') {
    if (manual) toast('error', '连不上后台，读不到服务设置');
    return;
  }
  if (manual) state.providers.nudgeRun = false;
  state.providers.loading = true;
  state.providers.error = '';
  render();
  try {
    const json = await api.listProviders();
    noteSuccess();
    const { items, masterKeyConfigured } = normalizeProviderList(json);
    state.providers.items = items;
    state.providers.masterKeyConfigured = masterKeyConfigured;
    state.providers.loaded = true;
    const valid = new Set(items.map((p) => p.id));
    for (const key of Object.keys(state.providers.drafts)) {
      if (!valid.has(key)) delete state.providers.drafts[key];
    }
    if (manual) {
      state.providers.drafts = {};
      state.providerErrors = {};
      state.providers.tests = {};
    }
  } catch (err) {
    if (isCancelled(err)) return;
    state.providers.error = errMessage(err);
    handleNetworkFailure(err);
    if (state.providers.items.length > 0) toast('error', '刷新服务设置失败：' + errMessage(err));
  } finally {
    state.providers.loading = false;
    render();
  }
}

export function findProvider(id: string): ProviderView | undefined {
  return state.providers.items.find((p) => p.id === id);
}

function replaceProvider(updated: ProviderView): void {
  const idx = state.providers.items.findIndex((p) => p.id === updated.id);
  if (idx >= 0) state.providers.items[idx] = updated;
  else state.providers.items.push(updated);
}

function resetProviderDraft(p: ProviderView): void {
  state.providers.drafts[p.id] = {
    baseUrl: p.baseUrl,
    model: p.model,
    priority: String(p.priority),
    apiKey: '',
  };
}

export async function toggleProvider(id: string): Promise<void> {
  const p = findProvider(id);
  if (!p || state.providers.busy[id]) return;
  state.providers.busy[id] = 'toggling';
  render();
  try {
    const json = await api.toggleProvider(id, { enabled: !p.enabled });
    noteSuccess();
    const itemRaw = isRecord(json) ? pick(json, 'item') : undefined;
    const updated = isRecord(itemRaw) ? normalizeProvider(itemRaw) : { ...p, enabled: !p.enabled };
    replaceProvider(updated);
    toast('success', updated.label + (updated.enabled ? ' 已启用' : ' 已停用'));
    void loadOnboarding();
  } catch (err) {
    handleError(err, '切换启用状态失败');
  } finally {
    delete state.providers.busy[id];
    render();
  }
}

export async function setProviderMode(id: string, mode: 'mock' | 'live'): Promise<void> {
  const p = findProvider(id);
  if (!p || state.providers.busy[id] || p.mode === mode) return;
  state.providers.busy[id] = 'toggling';
  render();
  try {
    const json = await api.toggleProvider(id, { mode });
    noteSuccess();
    const itemRaw = isRecord(json) ? pick(json, 'item') : undefined;
    const updated = isRecord(itemRaw) ? normalizeProvider(itemRaw) : { ...p, mode };
    replaceProvider(updated);
    delete state.providers.tests[id];
    toast('success', updated.label + ' 已切换为「' + (mode === 'live' ? '正式联网' : '演示模式') + '」');
    void loadOnboarding();
  } catch (err) {
    handleError(err, '切换联网方式失败');
  } finally {
    delete state.providers.busy[id];
    render();
  }
}

export async function saveProvider(id: string): Promise<void> {
  const p = findProvider(id);
  if (!p || state.providers.busy[id]) return;
  const draft = state.providers.drafts[id] ?? {
    baseUrl: p.baseUrl, model: p.model, priority: String(p.priority), apiKey: '',
  };
  const patch: Record<string, unknown> = {};
  const baseUrl = draft.baseUrl.trim();
  const model = draft.model.trim();
  if (baseUrl !== p.baseUrl) patch.baseUrl = baseUrl;
  if (model !== p.model) patch.model = model;
  const priorityNum = Number(draft.priority);
  if (!Number.isInteger(priorityNum) || priorityNum < 0 || priorityNum > 999) {
    toast('error', '“使用顺序”要填 0 到 999 的整数');
    return;
  }
  if (priorityNum !== p.priority) patch.priority = priorityNum;
  const key = draft.apiKey.trim();
  if (key) patch.apiKey = key;
  if (Object.keys(patch).length === 0) {
    toast('info', '没有需要保存的修改');
    return;
  }
  state.providers.busy[id] = 'saving';
  delete state.providerErrors[id];
  render();
  try {
    const json = await api.updateProvider(id, patch);
    noteSuccess();
    const itemRaw = isRecord(json) ? pick(json, 'item') : undefined;
    const updated = isRecord(itemRaw)
      ? normalizeProvider(itemRaw)
      : { ...p, baseUrl: baseUrl || p.baseUrl, model, priority: priorityNum, hasApiKey: p.hasApiKey || Boolean(key) };
    replaceProvider(updated);
    resetProviderDraft(updated);
    // Write-only key lifecycle: clear in-memory draft and the input immediately after save.
    const keyInput = Array.from(document.querySelectorAll<HTMLInputElement>('[data-input="provider-api-key"]')).find(el => el.dataset.providerId === id);
    if (keyInput) keyInput.value = '';
    delete state.providers.tests[id];
    toast('success', updated.label + ' 已保存（服务授权码已加密存好，之后不会再显示原文）');
    state.providers.nudgeRun = true;
    void loadOnboarding();
  } catch (err) {
    if (isCancelled(err)) return;
    if (!canManageProviders()) return;
    handleNetworkFailure(err);
    state.providerErrors[id] = errMessage(err);
    toast('error', state.providerErrors[id]);
  } finally {
    delete state.providers.busy[id];
    render();
  }
}

export async function testProvider(id: string, paid = false): Promise<void> {
  const p = findProvider(id);
  if (!p || !canManageProviders() || (paid && !canProbePaid(p)) || state.providers.busy[id]) { render(); return; }
  state.providers.busy[id] = paid ? 'paid-testing' : 'testing';
  render();
  try {
    const json = await api.testProvider(id, paid);
    noteSuccess();
    const root = isRecord(json) ? json : {};
    const testRaw = isRecord(root.test) ? root.test : root;
    const itemRaw = pick(root, 'item');
    const ok = asBool(pick(testRaw, 'ok')) ?? false;
    const latency = pickNum(testRaw, 'latencyMs', 'latency_ms') ?? null;
    const mode = asString(pick(testRaw, 'mode'), p.mode);
    const probeMode = testRaw.probeMode === 'non_billable' ? 'non_billable'
      : testRaw.probeMode === 'paid' || testRaw.billable === true || paid ? 'paid' : 'non_billable';
    const costCny = pickNum(testRaw, 'costCny') ?? pickNum(root, 'costCny');
    const message = displayText(asString(pick(testRaw, 'message', 'error', 'detail')),
      ok ? '连接正常' : '请核对账号和连接地址后重试。');
    let updated: ProviderView = isRecord(itemRaw) ? normalizeProvider(itemRaw) : p;
    if (!isRecord(itemRaw)) {
      updated = {
        ...p,
        lastTestStatus: ok ? 'ok' : 'error',
        lastTestLatencyMs: latency,
        lastTestMessage: message,
        lastTestedAt: new Date().toISOString(),
      };
    }
    replaceProvider(updated);
    state.providers.tests[id] = { ok, mode, probeMode, costCny, latencyMs: latency, message, at: Date.now() };
    if (probeMode === 'paid') void loadBudget();
    if (ok) state.providers.nudgeRun = true;
    toast(ok ? 'success' : 'error', updated.label + (probeMode === 'paid' ? ' 付费实测' : ' 免费连通检查') +
      (ok ? '通过' : '失败') + (probeMode === 'paid' && costCny !== null ? ' · 本次费用 ¥' + costCny : ''));
  } catch (err) {
    if (isCancelled(err)) return;
    const latest = findProvider(id);
    // The display message can omit English error text. Check the original response too.
    const insufficient = paid && err instanceof ApiError && err.status === 409 &&
      [err.code, err.message, err.payload, pick(err.payload, 'message'), pick(err.payload, 'error')]
        .some(value => typeof value === 'string' && /budget|预算不足/i.test(value));
    const message = insufficient ? '预算不足，无法进行付费实测。' : errMessage(err);
    if (latest) {
      if (!insufficient) replaceProvider({
        ...latest,
        lastTestStatus: 'error',
        lastTestMessage: message,
        lastTestedAt: new Date().toISOString(),
      });
      state.providers.tests[id] = { ok: false, mode: latest.mode, probeMode: paid ? 'paid' : 'non_billable',
        budgetBlocked: insufficient, costCny: null, latencyMs: null, message, at: Date.now() };
    }
    if (insufficient) toast('error', message);
    else handleError(err, paid ? '付费实测未完成' : '免费连通检查失败');
  } finally {
    delete state.providers.busy[id];
    render();
  }
}

export async function clearProviderKey(id: string): Promise<void> {
  const p = findProvider(id);
  if (!p) return;
  state.providers.busy[id] = 'clearing';
  render();
  try {
    const json = await api.updateProvider(id, { clearApiKey: true });
    noteSuccess();
    const itemRaw = isRecord(json) ? pick(json, 'item') : undefined;
    const updated = isRecord(itemRaw) ? normalizeProvider(itemRaw) : { ...p, hasApiKey: false, apiKeyMask: '' };
    replaceProvider(updated);
    const draft = state.providers.drafts[id];
    if (draft) draft.apiKey = '';
    delete state.providers.tests[id];
    toast('success', '已清掉「' + updated.label + '」的服务授权码');
    void loadOnboarding();
  } catch (err) {
    handleError(err, '清掉服务授权码失败');
  } finally {
    delete state.providers.busy[id];
    render();
  }
}
