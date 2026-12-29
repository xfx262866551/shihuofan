import { authCapabilities } from '../shared/contracts/capabilities.js';
import { sequence } from './requests.js';
import { cancelSessionRequests, cancelSiteRequests, api, checkApiBase, getApiBase, setApiBase } from '../api.js';
import { loadBudget } from '../domains/budget.js';
import { loadOnboarding } from '../domains/onboarding.js';
import { cancelShopEvaluation } from '../domains/products/shop-evaluation.js';
import { searchTimer } from '../domains/products/pool.js';
import { loadRuns, loadSchedule } from '../domains/runs.js';
import { normalizeHealth } from '../normalize.js';
import { enabledSites } from '../sites.js';
import { resetSite, resetWorkspace, workspaceReady, createFeeFormDraft, feeDraftFor, state } from '../store.js';
import type { AuthInfo } from '../types.js';
import { errMessage, renderToasts, toast, isCancelled } from './feedback.js';
import { onPageEnter, parseHashPage } from './router.js';
import { render } from './shell.js';

function invalidateSite(): void {
  cancelShopEvaluation();
  sequence.site++;
  cancelSiteRequests();
  sequence.checks++;
  sequence.exports++;
  sequence.shops++;
  sequence.poll++;
  sequence.pool++;
  sequence.onboarding++;
  sequence.detail++;
  if (searchTimer !== null) window.clearTimeout(searchTimer);
}

export function clearSession(): void {
  cancelSessionRequests();
  if (state.auth) state.auth.csrfToken = null;
  invalidateSite();
  resetWorkspace();
  renderToasts();
}

export function signedOut(expired: boolean): void {
  clearSession();
  state.auth = { authRequired: true, initialized: true, user: null, capabilities: authCapabilities() };
  state.page = 'monitor';
  window.history.replaceState(null, '', '#/monitor');
  render();
  if (expired) toast('error', '登录状态已过期，请重新登录');
}

export async function refreshCurrent(): Promise<void> {
  if (state.connection === 'offline' || state.connection === 'checking') {
    if (state.connection === 'offline') await reconnect(true);
    return;
  }
  await onPageEnter(state.page, true);
  void loadOnboarding();
}

export async function reconnect(manual: boolean): Promise<void> {
  clearSession();
  render();
  try {
    const auth = await api.me();
    if (typeof auth.authRequired !== 'boolean') throw new Error('无法确认登录状态，请重试。');
    if (auth.authRequired && new URL(getApiBase(), location.href).origin !== location.origin) {
      throw new Error('请在连接设置中选择默认地址后登录。');
    }
    await enterSession(auth, manual);
  } catch (err) {
    if (isCancelled(err)) return;
    state.connection = 'offline';
    state.lastError = errMessage(err);
    render();
  }
}

export async function enterSession(auth: AuthInfo, manual = false): Promise<void> {
  auth.capabilities = authCapabilities(auth.capabilities);
  state.auth = auth;
  state.page = parseHashPage() ?? 'monitor';
  if (!workspaceReady()) { render(); return; }
  state.connection = 'checking';
  state.lastError = '';
  render();
  try {
    const [health, catalog] = await Promise.allSettled([api.health(), api.sites()]);
    if (state.auth !== auth) return;
    // A failed fetch keeps the last known catalog. A successful empty list disables every site.
    if (catalog.status === 'fulfilled' && Array.isArray(catalog.value?.sites)) {
      state.sites = enabledSites(catalog.value.sites);
    }
    const sites = state.sites;
    if (sites.length) resetSite(sites.find(site => site.code === state.activeSite)?.code ?? sites[0]!.code);
    if (health.status === 'rejected') throw health.reason;
    state.health = normalizeHealth(health.value);
  } catch (err) {
    if (state.auth !== auth || isCancelled(err)) return;
    state.connection = 'offline';
    state.health = null;
    state.lastError = errMessage(err);
    render();
    if (manual) toast('error', '还是连不上后台：请检查连接地址，或确认后台程序已经启动');
    return;
  }
  state.connection = 'online';
  state.lastError = '';
  render();
  if (!state.sites.length) return;
  if (manual) toast('success', '已连接选品服务');
  await loadSite();
}

export async function switchSite(nextSite: string): Promise<void> {
  if (state.connection === 'checking' || !workspaceReady()) return;
  const code = state.sites.find(site => site.code === nextSite)?.code;
  if (!code || code === state.activeSite) return;
  const fees = state.fees;
  const dirty = document.querySelector('form[data-dirty]') || fees.importCsv || fees.importUpdatedBy || fees.fxDraft.rate || fees.fxDraft.asOf ||
    JSON.stringify(fees.form) !== JSON.stringify(createFeeFormDraft()) ||
    fees.items.some(fee => fees.drafts[fee.id] && JSON.stringify(fees.drafts[fee.id]) !== JSON.stringify(feeDraftFor(fee))) ||
    state.runForm.keyword.trim() !== '' || state.runForm.maxProducts !== '30' || state.runForm.triggerMode !== 'auto' ||
    Number(state.runForm.dailyBudgetCny) !== (state.budget.policy?.dailyLimitCny ?? 50);
  if (dirty && !window.confirm('还有未保存的内容。切换站点会清空本站草稿，确定切换吗？')) {
    document.querySelectorAll<HTMLSelectElement>('[data-input="site"]').forEach(el => { el.value = state.activeSite; });
    return;
  }
  invalidateSite();
  resetSite(code);
  renderToasts();
  render({ resetScroll: true });
  if (state.connection === 'online') await loadSite(true);
}

async function loadSite(switching = false): Promise<void> {
  const tasks: Array<Promise<void>> = [loadRuns()];
  if (!switching && state.page !== 'budget') tasks.push(loadBudget());
  if (state.page === 'monitor') tasks.push(loadSchedule());
  else if (!switching || !['budget', 'providers', 'users'].includes(state.page)) tasks.push(onPageEnter(state.page));
  tasks.push(loadOnboarding());
  await Promise.all(tasks);
}

export async function saveConnection(): Promise<void> {
  if (state.connection === 'checking') return;
  const next = state.apiBaseDraft.trim() || '/api';
  const check = checkApiBase(next);
  if (!check.ok) {
    state.apiBaseError = check.reason || '这个连接地址不被允许，请使用默认地址或本机地址';
    toast('error', state.apiBaseError);
    render();
    return;
  }
  if (check.remote && !state.apiBaseConfirmRemote) {
    state.apiBaseError = '这是外部网址，请先勾选下面的确认框再保存。';
    toast('error', state.apiBaseError);
    render();
    return;
  }
  const applied = setApiBase(check.base, check.remote);
  if (applied !== check.base) {
    state.apiBaseError = '这个连接地址没被接受，继续用原来的地址。';
    toast('error', state.apiBaseError);
    render();
    return;
  }
  await reconnect(true);
}
