// REST API client aligned with the apps/api contract. Zero runtime dependencies.

import { trackRequest, cancelSessionRequests } from './core/requests.js';
import { asBool, asString, backendMessage, displayText, pick } from './format.js';
import type {
  AuthInfo, AuthCapabilities, ExportFormat, ExportPack, FeeInfo, FeeListingTier, ListingReceipt, ListingStatus, ManualQuote, Member,
  Shop, ShopFields, ShopTarget, Site, PublishJob, Role, Schedule, ScheduleInput, ShippingCheck, StudioUser,
} from './types.js';
import { canOverride, hasGrant, canManageMembers, canOperate, canManageProviders, state, workspaceReady } from './store.js';

declare global {
  interface Window { __API_BASE__?: unknown; }
}

const STORAGE_KEY = 'selection.web.apiBase';
const APPROVED_KEY = 'selection.web.apiBase.approved';

export class ApiError extends Error {
  status: number;
  code: string;
  payload: unknown;
  constructor(message: string, status = 0, code = 'error', payload?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.payload = payload;
  }
}

export interface ApiBaseCheck {
  ok: boolean;
  base: string;
  remote: boolean;
  reason: string;
}

export const normalizeApiBase = (input: string): string => {
  let base = input.trim().replace(/\/+$/, '');
  if (!base) return '/api';
  if (/^https?:\/\//i.test(base)) {
    try {
      const url = new URL(base);
      const path = url.pathname.replace(/\/+$/, '');
      base = url.origin + (path ? path : '/api');
    } catch { /* keep raw input */ }
  }
  return base;
};

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

// Whitelist: same-origin relative path (/api) or local loopback http/https.
// Non-local hosts are only accepted over HTTPS after an explicit user confirmation.
export const checkApiBase = (input: string): ApiBaseCheck => {
  const raw = (input ?? '').trim();
  if (!raw) return { ok: true, base: '/api', remote: false, reason: '' };
  if (raw.startsWith('/')) {
    if (raw.startsWith('//')) {
      return { ok: false, base: '', remote: false, reason: '请选择默认地址，或填入完整网址。' };
    }
    const base = normalizeApiBase(raw);
    if (/[\s"'<>\\]/.test(raw) || raw.includes('..')) {
      return { ok: false, base: '', remote: false, reason: '连接地址格式不对，请检查有没有空格或特殊符号。' };
    }
    return { ok: true, base, remote: false, reason: '' };
  }
  let url: URL;
  try { url = new URL(raw); } catch {
    return { ok: false, base: '', remote: false, reason: '连接地址格式不对，请使用下方的默认地址或本机地址。' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, base: '', remote: false, reason: '请填写完整的网站地址。' };
  }
  if (url.username || url.password) {
    return { ok: false, base: '', remote: false, reason: '连接地址里不要带用户名或密码。' };
  }
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const base = normalizeApiBase(raw);
  if (LOCAL_HOSTS.has(hostname)) {
    return { ok: true, base, remote: false, reason: '' };
  }
  if (url.protocol !== 'https:') {
    return { ok: false, base: '', remote: false, reason: '外部网址必须支持加密连接，请检查网址后勾选确认。' };
  }
  return { ok: true, base, remote: true, reason: '勾选确认后，选品资料和新填的服务授权码都会发到这个外部网址。' };
};

const approvedRemoteBase = (): string => {
  try { return window.localStorage.getItem(APPROVED_KEY) ?? ''; } catch { return ''; }
};

const acceptCandidate = (raw: string): string | null => {
  const check = checkApiBase(raw);
  if (!check.ok) return null;
  if (check.remote && approvedRemoteBase() !== check.base) return null;
  return check.base;
};

export const resolveInitialApiBase = (): string => {
  try {
    const fromQuery = new URLSearchParams(window.location.search).get('api');
    if (fromQuery && fromQuery.trim()) {
      const accepted = acceptCandidate(fromQuery);
      if (accepted) return accepted;
    }
  } catch { /* ignore */ }
  if (typeof window.__API_BASE__ === 'string' && window.__API_BASE__.trim()) {
    const accepted = acceptCandidate(window.__API_BASE__);
    if (accepted) return accepted;
  }
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (stored && stored.trim()) {
      const accepted = acceptCandidate(stored);
      if (accepted) return accepted;
    }
  } catch { /* storage blocked */ }
  return '/api';
};

let apiBase = resolveInitialApiBase();

export const getApiBase = (): string => apiBase;

export const setApiBase = (input: string, confirmRemote = false): string => {
  const check = checkApiBase(input);
  if (!check.ok) return apiBase;
  if (check.remote && !confirmRemote) return apiBase;
  apiBase = check.base;
  try {
    window.localStorage.setItem(STORAGE_KEY, check.base);
    if (check.remote) window.localStorage.setItem(APPROVED_KEY, check.base);
    else window.localStorage.removeItem(APPROVED_KEY);
  } catch { /* ignore */ }
  return apiBase;
};

export const apiUrl = (path: string, base = apiBase): string => {
  const cleanBase = base.replace(/\/+$/, '');
  const cleanPath = path.startsWith('/') ? path : '/' + path;
  return cleanBase + cleanPath;
};

interface RequestOptions {
  signal?: AbortSignal;
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  accept?: string;
  body?: unknown;
  timeoutMs?: number;
}

function requestFailure(err: unknown, signal: AbortSignal): ApiError {
  if (signal.reason?.name === 'TimeoutError') return new ApiError('等待时间过长，请稍后再试。', 0, 'timeout');
  if (signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
    return new ApiError('已取消本次操作。', 409, 'stale');
  }
  if (err instanceof ApiError) return err;
  return new ApiError('连接中断，请检查网络后重试。', 0, 'network');
}

function parseErrorPayload(payload: unknown, status: number): ApiError {
  const code = asString(pick(payload, 'code', 'error')) || 'http_' + status;
  if (code === 'csrf_invalid') return new ApiError('安全检查未通过，请刷新页面后重试。', status, code);
  const reason = backendMessage(typeof payload === 'string' ? { message: payload } : payload);
  const message = displayText(reason, status >= 500 ? '后台暂时无法处理，请稍后再试。' : '操作未完成，请核对填写的内容后重试。');
  return new ApiError(message, status, code, payload);
}

export { cancelSessionRequests, cancelSiteRequests } from './core/requests.js';

function scoped(path: string, siteCode = state.activeSite): string {
  return path + (path.includes('?') ? '&' : '?') + 'siteCode=' + encodeURIComponent(siteCode);
}

function mayWrite(path: string): boolean {
  if (path.startsWith('/users')) return canManageMembers();
  if (/^\/(providers|fees|budget|schedule|shops)/.test(path)) return canManageProviders();
  if (/^\/exports|\/export$/.test(path)) return hasGrant('canExport');
  if (path.startsWith('/publish-jobs')) return hasGrant('canPublish');
  if (/\/(?:un)?archive(?:-batch)?$/.test(path)) return hasGrant('canArchive');
  if (path.endsWith('/review')) return hasGrant('canApproveMedia');
  if (/\/(quotes|evaluate|import)$/.test(path)) return hasGrant('canEditQuote');
  return canOperate();
}

async function sendRequest<T>(path: string, options: RequestOptions, read: (response: Response) => Promise<T>): Promise<T> {
  const siteScoped = /^\/(products|pipeline|runs|fees|schedule|exports|shops|publish-jobs|onboarding)(?:[/?]|$)/.test(path);
  const url = apiUrl(siteScoped && !path.includes('siteCode=') ? scoped(path) : path);
  const method = options.method ?? 'GET';
  const session = state.auth;
  if (!path.startsWith('/auth/') && (!workspaceReady() ||
      (path.startsWith('/users') && !canManageMembers()) ||
      (path.startsWith('/providers') && !canManageProviders()) ||
      (path.startsWith('/audit-logs') && !hasGrant('canViewAuditLogs')) ||
      (method !== 'GET' && !mayWrite(path)))) {
    throw new ApiError('当前账号没有这项权限', 403);
  }
  const headers: Record<string, string> = { Accept: options.accept ?? 'application/json' };
  const credentialsForm = path === '/auth/login' || path === '/auth/setup';
  if (method !== 'GET' && !credentialsForm && session?.csrfToken) {
    headers['X-CSRF-Token'] = session.csrfToken;
  }
  let body: string | undefined;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  const { controller, current, release } = trackRequest(path, siteScoped);
  const checkSession = () => {
    if (!current() || session !== state.auth) throw new ApiError('本次请求已结束', 409, 'stale');
  };
  const { signal } = controller;
  const cancel = () => controller.abort();
  if (options.signal?.aborted) cancel();
  else options.signal?.addEventListener('abort', cancel, { once: true });
  // Keep the timeout and session guard through the entire body read, including downloads.
  const timer = window.setTimeout(() => controller.abort(new DOMException('', 'TimeoutError')), options.timeoutMs ?? 15000);
  try {
    const response = await fetch(url, { method, headers, body, credentials: 'same-origin', signal });
    checkSession();
    if (response.status === 401) {
      // End every other request before returning to the credential form.
      release();
      cancelSessionRequests();
      if (session) session.csrfToken = null;
      if (credentialsForm) {
        throw new ApiError('账号或密码未通过验证，请重新填写。', 401, 'credentials');
      }
      window.dispatchEvent(new Event('studio-session-expired'));
      throw new ApiError('登录状态已过期，请重新登录', 401, 'expired');
    }
    if (!response.ok) {
      const text = await response.text();
      checkSession();
      let payload: unknown = text;
      try { payload = JSON.parse(text); } catch { /* Filter plain text like any other error. */ }
      throw parseErrorPayload(payload, response.status);
    }
    const result = await read(response);
    checkSession();
    return result;
  } catch (err) {
    throw requestFailure(err, signal);
  } finally {
    options.signal?.removeEventListener('abort', cancel);
    release();
    window.clearTimeout(timer);
  }
}

function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  return sendRequest(path, options, async response => {
    const text = await response.text();
    if (!text) {
      if (response.status === 204 || response.status === 205 || path === '/auth/logout') return {} as T;
      throw new ApiError('没有收到数据，请刷新后重试。', response.status, 'empty_body');
    }
    try { return JSON.parse(text) as T; } catch {
      throw new ApiError('无法读取返回的内容，请刷新后重试。', response.status, 'invalid_json');
    }
  });
}

const enc = encodeURIComponent;

function downloadName(disposition: string, mime: string, id: string, format: ExportFormat): string {
  const encoded = /(?:^|;)\s*filename\*\s*=\s*UTF-8'[^']*'([^;]+)/i.exec(disposition)?.[1];
  const plain = /(?:^|;)\s*filename\s*=\s*(?:"([^"]+)"|([^;]+))/i.exec(disposition);
  let name = plain?.[1] ?? plain?.[2] ?? '';
  if (encoded) {
    try { name = decodeURIComponent(encoded.trim()); } catch { /* Use the plain filename. */ }
  }
  name = name.split(/[\\/]/).pop()!.replace(/[<>:"|?*\x00-\x1f]/g, '').trim().replace(/[. ]+$/, '');
  const extension = mime === 'application/zip' ? '.zip' : mime === 'text/csv' ? '.csv' : mime === 'application/json' ? '.json' : '';
  const label = mime === 'application/zip' ? '商品上架包' : mime === 'text/csv' && format === 'profit' ? '商品利润表' : '商品上架资料';
  const fallback = label + (/^\d+$/.test(id) ? '-' + id : '');
  if (!extension) return name && !/\.zip$/i.test(name) ? name : fallback;
  if (name.toLowerCase().endsWith(extension)) return name;
  return (name.replace(/\.[^.]+$/, '') || fallback) + extension;
}

type SessionResult = { capabilities: AuthCapabilities; user: StudioUser; csrfToken: string };

function listingTarget(target: ShopTarget): ShopTarget {
  return canOverride() && target.confirmCrossShop === true
    ? { shopAccountId: target.shopAccountId, confirmCrossShop: true }
    : { shopAccountId: target.shopAccountId };
}

const exportTypes: Record<ExportFormat, string> = {
  zip: 'application/zip', csv: 'text/csv', profit: 'text/csv', json: 'application/json',
};

export const api = {
  me: () => request<AuthInfo>('/auth/me'),
  setup: (body: { username: string; displayName: string; password: string }) =>
    request<SessionResult>('/auth/setup', { method: 'POST', body }),
  login: (body: { username: string; password: string }) =>
    request<SessionResult>('/auth/login', { method: 'POST', body }),
  async logout(): Promise<void> {
    cancelSessionRequests();
    const session = state.auth;
    await request<void>('/auth/logout', { method: 'POST' });
    if (session) session.csrfToken = null;
  },
  changePassword: (body: { currentPassword: string; newPassword: string }) =>
    request<SessionResult>('/auth/password', { method: 'POST', body }),
  listUsers: () => request<{ items: Member[] }>('/users'),
  createUser: (body: { username: string; displayName: string; password: string; role: Role; mustChangePassword: boolean }) =>
    request<{ user: Member }>('/users', { method: 'POST', body }),
  updateUser: (id: number, body: Partial<Pick<Member, 'role' | 'enabled' | 'mustChangePassword'>> & { password?: string }) =>
    request<{ user: Member }>('/users/' + id, { method: 'PATCH', body }),
  health(): Promise<unknown> {
    return request('/health', { timeoutMs: 8000 });
  },
  sites: () => request<{ sites: Site[] }>('/sites', { timeoutMs: 8000 }),
  listShops: (includeInactive: boolean) =>
    request<{ items: Shop[] }>('/shops?includeInactive=' + includeInactive),
  createShop: (body: ShopFields & { siteCode: string }) =>
    request<{ shop: Shop }>(scoped('/shops', body.siteCode), { method: 'POST', body }),
  updateShop: (id: number, site: string, body: Partial<ShopFields & { status: Shop['status'] }>) =>
    request<{ shop: Shop }>(scoped('/shops/' + id, site), { method: 'PATCH', body }),
  refreshFx: () => request('/fees/fx/refresh', { method: 'POST', body: { siteCode: state.activeSite } }),
  saveManualFxRate: (siteCode: string, rate: string | number, asOf?: string) =>
    request(scoped('/fees/fx', siteCode), { method: 'POST', body: { siteCode, rate, asOf } }),
  // Optional onboarding checklist; callers must degrade gracefully when unavailable.
  getOnboarding(): Promise<unknown> {
    return request('/onboarding', { timeoutMs: 8000 });
  },
  listProviders(): Promise<unknown> {
    return request('/providers');
  },
  updateProvider(id: string, patch: Record<string, unknown>): Promise<unknown> {
    return request('/providers/' + enc(id), { method: 'PUT', body: patch });
  },
  toggleProvider(id: string, body: Record<string, unknown>): Promise<unknown> {
    return request('/providers/' + enc(id) + '/toggle', { method: 'POST', body });
  },
  testProvider(id: string, confirmPaidProbe = false): Promise<unknown> {
    // Leave time for the server's 120 s probe and budget settlement before a retry.
    const timeoutMs = confirmPaidProbe || id === 'sourcing_apify' || id === 'image_gen' ? 125_000 : 60_000;
    const body = confirmPaidProbe ? { confirmPaidProbe: true } : {};
    return request('/providers/' + enc(id) + '/test', { method: 'POST', body, timeoutMs });
  },
  listRuns(): Promise<unknown> {
    return request('/pipeline/runs', { signal: state.runs.controller.signal });
  },
  createRun(params: {
    siteCode: string; maxProducts: number; dailyBudgetCny?: number; triggerMode: 'auto' | 'sandbox'; keyword?: string;
  }): Promise<unknown> {
    const { keyword, ...body } = params;
    const term = keyword?.trim();
    return request('/pipeline/runs?async=1', {
      method: 'POST', body: term ? { ...body, keyword: term } : body, signal: state.runs.controller.signal,
    });
  },
  getRun(runId: string): Promise<unknown> {
    return request('/pipeline/runs/' + enc(runId), { signal: state.runs.controller.signal });
  },
  listProducts(params: { status?: string; gate?: string; q?: string } = {}): Promise<unknown> {
    const search = new URLSearchParams({ env: state.environment });
    if (params.status) search.set('status', params.status);
    if (params.status !== 'archived') search.set('includeArchived', 'false');
    if (params.gate) search.set('gate', params.gate);
    if (params.q) search.set('q', params.q);
    const qs = search.toString();
    return request('/products' + (qs ? '?' + qs : ''));
  },
  getProduct(id: string): Promise<unknown> {
    return request('/products/' + enc(id));
  },
  regenerateProductMedia(id: string, slot: string): Promise<unknown> {
    return request('/products/' + enc(id) + '/media/' + enc(slot) + '/regenerate', {
      method: 'POST', body: {}, timeoutMs: 300_000,
    });
  },
  getShopEvaluation(id: string, shopId: number, signal: AbortSignal): Promise<unknown> {
    return request('/products/' + enc(id) + '/shop-evaluation?shopId=' + enc(String(shopId)), { signal });
  },
  importProducts: (csv: string) =>
    request<{ imported: number; skipped: number; duplicates?: number; errors?: { row: number }[] }>(
      '/products/import', { method: 'POST', body: { csv, siteCode: state.activeSite }, timeoutMs: 60000 }),
  addQuote: (id: string, body: ManualQuote) =>
    request<{ item: unknown }>('/products/' + enc(id) + '/quotes', { method: 'POST', body }),
  evaluateProduct: (id: string) =>
    request<{ item: unknown }>('/products/' + enc(id) + '/evaluate', { method: 'POST', body: {} }),
  getSchedule: () => request<{ schedule: Schedule }>('/schedule'),
  saveSchedule: (body: ScheduleInput) =>
    request<{ schedule: Schedule }>('/schedule', { method: 'PUT', body: { ...body, siteCode: state.activeSite } }),
  listExports: (status: ListingStatus | '', shopAccountId: number | null) => {
    const query = new URLSearchParams({ siteCode: state.activeSite });
    if (status) query.set('status', status);
    if (shopAccountId) query.set('shopAccountId', String(shopAccountId));
    return request<{ items: ExportPack[]; total: number }>('/exports?' + query);
  },
  updateReceipt: (id: number, body: ListingReceipt) =>
    request<{ receipt: ExportPack }>('/exports/' + enc(String(id)) + '/receipt', { method: 'PATCH', body }),
  shippingCheck: (id: string) => request<{ check: ShippingCheck }>('/products/' + enc(id) + '/shipping-check'),
  listPublishJobs: (id: string) =>
    request<{ items: PublishJob[] }>('/publish-jobs?productId=' + enc(id)),
  simulateListing: (productId: string, target: ShopTarget) =>
    request<FeeInfo & { job: PublishJob; shippingCheck: ShippingCheck; idempotentReused: boolean }>(
      '/publish-jobs', { method: 'POST', body: { productId: Number.isSafeInteger(Number(productId)) ? Number(productId) : productId, mode: 'sandbox', siteCode: state.activeSite, ...listingTarget(target) } }),
  setProductArchived(id: string, archived: boolean) {
    return request<{ product: { status: string } }>('/products/' + enc(id) + (archived ? '/archive' : '/unarchive'), { method: 'POST' });
  },
  archiveRejected(ids: number[]) {
    return request<{ archived: number; ids: number[] }>('/products/archive-batch', { method: 'POST', body: { ids } });
  },
  reviewProduct(id: string, body: Record<string, unknown>): Promise<unknown> {
    return request('/products/' + enc(id) + '/review', { method: 'POST', body });
  },
  getBudget(): Promise<unknown> {
    return request('/budget');
  },
  updateBudgetPolicy(dailyLimitCny: number): Promise<unknown> {
    return request('/budget/policy', { method: 'PUT', body: { dailyLimitCny } });
  },
  listFees(listingTier: FeeListingTier = 'all'): Promise<unknown> {
    return request(scoped('/fees') + '&listingTier=' + enc(listingTier));
  },
  // POST /api/fees -> 201 { item: FeeRuleView }
  createFee(body: Record<string, unknown>): Promise<unknown> {
    return request('/fees', { method: 'POST', body });
  },
  // PUT /api/fees/:id -> { item: FeeRuleView }
  updateFee(id: string | number, body: Record<string, unknown>): Promise<unknown> {
    return request('/fees/' + enc(String(id)), { method: 'PUT', body: { ...body, siteCode: state.activeSite } });
  },
  // POST /api/fees/import ({ csv, updatedBy? }) -> { imported, skipped, errors, items }
  importFees(csv: string, updatedBy?: string): Promise<unknown> {
    const body: Record<string, unknown> = { csv };
    if (updatedBy && updatedBy.trim()) body.updatedBy = updatedBy.trim();
    return request('/fees/import', { method: 'POST', body, timeoutMs: 60000 });
  },
  exportProduct(id: string, target: ShopTarget, format: ExportFormat = 'zip', onDownload?: () => void) {
    const accept = exportTypes[format];
    const sheet = format === 'profit';
    const query = sheet ? '?format=profit&shopAccountId=' + target.shopAccountId : '';
    return sendRequest('/products/' + enc(id) + '/export' + query, {
      method: sheet ? 'GET' : 'POST', body: sheet ? undefined : { format, ...listingTarget(target) }, accept, timeoutMs: 60000,
    }, async response => {
      const contentType = (response.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
      const invalid = new ApiError('没有收到所选格式的文件，请刷新后重试。', response.status, 'invalid_export');
      if (response.status !== 200 || contentType !== accept) throw invalid;
      onDownload?.();
      const blob = await response.blob();
      if (!blob.size) throw invalid;
      if (format === 'json') {
        // A JSON acknowledgement isn't a ManualExportAdapter pack.
        const text = await blob.text();
        let pack: unknown;
        try { pack = JSON.parse(text); } catch { throw invalid; }
        if (typeof pick(pack, 'listing.csv') !== 'string' || typeof pick(pack, 'profit-sheet.csv') !== 'string') throw invalid;
      }
      const filename = downloadName(response.headers.get('content-disposition') ?? '', contentType, id, format);
      const fees: FeeInfo = {
        feeTier: response.headers.get('X-Fee-Tier'),
        feeVerified: asBool(response.headers.get('X-Fee-Verified')),
        feeUnverified: asBool(response.headers.get('X-Fee-Unverified')) === true,
      };
      return { blob, filename, contentType, fees };
    });
  },
};
