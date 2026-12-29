import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import {
  DistributionError, FeeError, InvalidIdError, feeFields, importFees, listAuditLogs, listFees,
  parseSafePositiveId, recordAuditLog, saveFee, scrubAuditMetadata, scrubAuditUsername,
  type RecordAuditLogInput,
} from '@selection/db';
import { acquireLease, archiveProduct, archiveProductsBatch, archivedProductCount, clientConfig,
  ensureMediaBlobForAsset, listProducts, productDetail, providerView, refreshReviewGrid,
  regenerateMainImage, regenerateSlotImage, releaseLease, reviewProduct, runs, unarchiveProduct,
  type Database } from '@selection/db';
import { evaluateProduct, importSelections, LoopError, saveManualQuote } from '@selection/db';
import { check48hShippingFeasibility, exportInstructions, TikTokShopSEAAdapter, type ZipSink } from '@selection/adapters';
import {
  createAndRunSandboxPublishJob, rejectLivePublish, listPublishJobs,
  productShippingFeasibilityInput, PublishError,
} from '@selection/db';
import {
  AuthError, authenticateUser, changeOwnPassword, createSession, createUser, listUsers,
  resolveSession, revokeSessionByToken, setupFirstAdmin, updateUser, usersCount,
  type AuthUserView,
} from '@selection/db';
import { applyBudget, DEFAULT_SITE_CODE, IMAGE_CANVAS_SIZE, InvalidKeywordError, MissingMasterKey,
  OutboundUrlError, SEA_SITES, emptyKeywordSummary, getSiteConfig, imageClaims, isEnabledSite, isImageSlot,
  normalizeSelectionKeyword, parseOutboundUrl, safeZone, slotPrompt, type BudgetDatabase, type ClaimEvidence,
  type ComplianceCheck } from '@selection/core';
import {
  createShop, checkCrossShop, CrossShopError, getProductShopDistributions, getShopById, listShops,
  resolveDefaultShop, saveSiteFxRate, ShopError, updateShop, type ShopView,
} from '@selection/db';
import { GeneratedAssets, fetchPublicImage, rasterizeToSafePng, rasterizeTrustedMockSvg, registry, type ProviderTest } from '@selection/providers';
import {
  acquireSelectionGuard, checkRedisHealth, createSelectionQueueRuntime, createWorker, enqueueSelectionJobBestEffort,
  InvalidJob, MAX_PRODUCTS, manualPack, resolveQueueMode, validBudget,
} from '@selection/worker';
import { onboarding } from './onboarding.js';
import { evaluateShopBound, productEvidence, demoProduct, recordExport, refreshDemoFees, ShopBoundBlockedError } from '@selection/db';
import {
  claimSelectionJob, getSchedule, listExportReceipts, OpsError, rescheduleSelectionJob, saveSchedule,
  scheduleSiteCode, updateExportReceipt, markSelectionJobPublished, persistSelectionJob, workerHeartbeatStatus,
  type SelectionScheduleView,
} from '@selection/db';
import type { PipelineRunView } from '@selection/core';

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
export interface AuthCapabilities {
  canManageProviders: boolean;
  canManageUsers: boolean;
  canOverrideCrossShop: boolean;
  canExport: boolean;
  canPublish: boolean;
  canEditQuote: boolean;
  canApproveMedia: boolean;
  canArchive: boolean;
  canViewAuditLogs: boolean;
}

// Server-side RBAC projection. The browser must never infer these from role text.
export function capabilitiesForRole(role: string | null | undefined): AuthCapabilities {
  const admin = role === 'admin';
  const operator = role === 'operator';
  const canAct = admin || operator;
  return {
    canManageProviders: admin,
    canManageUsers: admin,
    canOverrideCrossShop: admin,
    canExport: canAct,
    canPublish: canAct,
    canEditQuote: canAct,
    canApproveMedia: canAct,
    canArchive: canAct,
    canViewAuditLogs: admin,
  };
}

export interface ProductAuthorityState {
  status?: string | null;
  dataEnvironment?: string | null;
  gateResult?: string | null;
  exportBlockers?: Array<{ code: string; message: string }>;
}

export interface ProductCapabilities {
  canExport: boolean;
  canPublish: boolean;
  canApproveMedia: boolean;
  canOverrideCrossShop: boolean;
  canEditQuote: boolean;
  canArchive: boolean;
}

const EDITABLE_QUOTE_STATUSES = ['discovered', 'sourced', 'rule_rejected', 'evaluated', 'ready'] as const;

// Product authority combines the server role with product state and export blockers.
export function productCapabilitiesFor(role: string | null | undefined, item: ProductAuthorityState): ProductCapabilities {
  const admin = role === 'admin';
  const operator = role === 'operator';
  const canAct = admin || operator;
  const status = item.status ?? '';
  const archived = status === 'archived';
  const sandbox = item.dataEnvironment === 'sandbox';
  const blockers = item.exportBlockers ?? [];
  const exportReady = canAct && !archived && !sandbox && status === 'approved'
    && item.gateResult !== 'block' && blockers.length === 0;
  return {
    canExport: exportReady,
    canPublish: exportReady,
    canApproveMedia: canAct && !archived && status !== 'rejected',
    canOverrideCrossShop: admin && !archived,
    canEditQuote: canAct && !archived && !sandbox
      && (EDITABLE_QUOTE_STATUSES as readonly string[]).includes(status),
    canArchive: canAct && !archived,
  };
}

export interface ApiAssets {
  read(filename: string): Promise<{ bytes: Buffer; type: string } | undefined>;
  saveNamed(filename: string, bytes: Buffer): Promise<string>;
}
export interface ApiOptions { authRequired?: boolean }
const COOKIE_NAME = 'selection_session';
const LOGIN_MAX_FAILURES = 10;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const CSRF_SECRET = process.env.CSRF_SECRET?.trim() || randomBytes(32).toString('hex');

export function isLoopbackHost(host: string) {
  const value = host.trim().toLowerCase();
  return value === '127.0.0.1' || value === 'localhost' || value === '::1' || value === '[::1]';
}

// 非回环或生产环境必须启用登录认证，AUTH_REQUIRED 为 false/0 或缺省时拒绝启动。
export function assertAuthFailClosed(host = process.env.HOST?.trim() || '127.0.0.1',
  options: ApiOptions = {}) {
  if (process.env.NODE_ENV !== 'production' && isLoopbackHost(host)) return;
  const value = process.env.AUTH_REQUIRED?.trim().toLowerCase();
  if (value === 'true' || value === '1' || options.authRequired === true) return;
  throw new Error('非本机部署或生产环境必须启用登录认证：请设置 AUTH_REQUIRED=true，或将 HOST 限制为 127.0.0.1');
}

function csrfTokenFor(token: string) {
  return createHmac('sha256', CSRF_SECRET).update(token).digest('hex');
}
function validCsrfToken(token: string, provided: string) {
  const expected = Buffer.from(csrfTokenFor(token), 'utf8');
  const actual = Buffer.from(provided, 'utf8');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function masterKeyWarning(masterKeyConfigured: boolean) {
  return masterKeyConfigured ? null : '未配置 APP_MASTER_KEY，凭证加密与写入已禁用';
}

export function embeddedWorkerEnabled(env: NodeJS.ProcessEnv = process.env) {
  const raw = env.RUN_EMBEDDED_WORKER?.trim().toLowerCase();
  return !(raw === 'false' || raw === '0');
}

function workerHeartbeatCheckActive(env: NodeJS.ProcessEnv = process.env) {
  const flag = env.WORKER_HEARTBEAT_CHECK?.trim().toLowerCase();
  return !embeddedWorkerEnabled(env) && flag !== 'false' && flag !== '0';
}

function withKeywordSummary(run: PipelineRunView): PipelineRunView {
  if (run.keywordSummary) return run;
  const keyword = typeof run.paramsSnapshot?.keyword === 'string' && run.paramsSnapshot.keyword ? run.paramsSnapshot.keyword : null;
  const count = run.summary?.fetched ?? 0;
  return { ...run, keywordSummary: {
    keyword, mode: keyword ? 'local_filter' : 'none', scannedCount: count, matchedCount: count, createdCount: count,
    note: keyword ? '本次运行未记录关键词明细' : '未填写关键词，按默认自动选品',
  } };
}
function queuedRunView(jobKey: string, params: { siteCode: string; maxProducts: number; dailyBudgetCny?: number; triggerMode: string; keyword?: string }): PipelineRunView {
  const now = new Date().toISOString();
  return {
    id: jobKey,
    siteCode: params.siteCode as PipelineRunView['siteCode'],
    status: 'running',
    startedAt: now,
    finishedAt: null,
    paramsSnapshot: {
      siteCode: params.siteCode as PipelineRunView['paramsSnapshot']['siteCode'],
      maxProducts: params.maxProducts,
      dailyBudgetCny: params.dailyBudgetCny ?? 0,
      triggerMode: params.triggerMode === 'sandbox' ? 'sandbox' : 'auto',
      ...(params.keyword ? { keyword: params.keyword } : {}),
    },
    keywordSummary: emptyKeywordSummary(params.keyword),
    summary: {
      fetched: 0, duplicates: 0, complianceBlocked: 0, sourced: 0, evaluated: 0, warned: 0, blocked: 0,
      ready: 0, mediaAssets: 0, feishuSynced: 0, budgetBlocked: 0,
      readyCount: 0, failedCount: 0, blockedCount: 0, runFailed: false, failedStep: null,
      failedStepLabel: null, failedItemCount: 0, missingDataCount: 0, rejectedCount: 0, outcome: 'empty',
    },
    steps: [],
    logs: [{ ts: now, level: 'info', step: 'signal', message: '选品任务已写入数据库队列，等待工作进程执行' }],
  };
}

function sessionUser(user: AuthUserView) {
  return { id: user.id, username: user.username, displayName: user.displayName,
    role: user.role, mustChangePassword: user.mustChangePassword };
}
function parseCookies(header: string | undefined) {
  const map = new Map<string, string>();
  if (!header) return map;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const key = part.slice(0, index).trim();
    if (!key) continue;
    const raw = part.slice(index + 1).trim();
    try { map.set(key, decodeURIComponent(raw)); } catch { map.set(key, raw); }
  }
  return map;
}
function sessionToken(req: IncomingMessage) {
  return parseCookies(req.headers.cookie).get(COOKIE_NAME) || undefined;
}
function cookieAttributes(req: IncomingMessage) {
  const proto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0]?.trim().toLowerCase();
  const secure = proto === 'https' || process.env.COOKIE_SECURE === 'true';
  return '; HttpOnly; SameSite=Lax; Path=/' + (secure ? '; Secure' : '');
}
function setSessionCookie(req: IncomingMessage, res: ServerResponse, token: string) {
  res.setHeader('Set-Cookie', COOKIE_NAME + '=' + token + cookieAttributes(req) + '; Max-Age=604800');
}
function clearSessionCookie(req: IncomingMessage) {
  return COOKIE_NAME + '=' + cookieAttributes(req) + '; Max-Age=0';
}
function isPrivateOrLoopbackAddress(address: string) {
  const raw = address.trim().toLowerCase();
  const ip = raw.startsWith('::ffff:') ? raw.slice(7) : raw;
  if (ip === '::1' || ip.startsWith('127.') || ip.startsWith('10.') || ip.startsWith('192.168.')) return true;
  const match = /^172\.(\d{1,3})\./.exec(ip);
  if (match) {
    const second = Number(match[1]);
    if (second >= 16 && second <= 31) return true;
  }
  return /^f[cd][0-9a-f]{2}:/.test(ip) || ip.startsWith('fe80:');
}
function forwardedIp(raw: string) {
  let value = raw.trim();
  if (!value) return '';
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    if (end > 0) value = value.slice(1, end);
  } else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(value)) {
    value = value.slice(0, value.lastIndexOf(':'));
  }
  return value;
}
function clientIp(req: IncomingMessage) {
  const remote = req.socket.remoteAddress ?? '';
  const flag = process.env.TRUST_PROXY?.trim().toLowerCase();
  const trusted = flag === 'true' || flag === '1'
    ? true : flag === 'false' || flag === '0' ? false : isPrivateOrLoopbackAddress(remote);
  if (trusted) {
    const forwarded = req.headers['x-forwarded-for'];
    const header = Array.isArray(forwarded) ? forwarded.join(',') : forwarded;
    if (typeof header === 'string' && header.trim()) {
      const entries = header.split(',').map(forwardedIp).filter(entry => entry && isIP(entry) !== 0);
      // Only the rightmost proxy-appended address is trustworthy; left entries are client-controlled.
      for (let index = entries.length - 1; index >= 0; index--) {
        if (!isPrivateOrLoopbackAddress(entries[index]!)) return entries[index]!;
      }
      if (entries.length) return entries[entries.length - 1]!;
    }
  }
  return remote || 'unknown';
}
function invalid(): never { throw new HttpError(400, '请求参数无效'); }
function missing(): never { throw new HttpError(404, '未找到资源'); }
function siteQuery(url: URL, fallback = DEFAULT_SITE_CODE) {
  const raw = url.searchParams.get('siteCode')?.trim();
  const code = raw || fallback;
  if (!isEnabledSite(code)) throw new HttpError(400, '站点无效或暂未启用');
  return code;
}
function optionalSiteQuery(url: URL) {
  const raw = url.searchParams.get('siteCode')?.trim();
  if (!raw) return undefined;
  if (!isEnabledSite(raw)) throw new HttpError(400, '站点无效或暂未启用');
  return raw;
}
function utcToday() {
  return new Date().toISOString().slice(0, 10);
}
function schedulePayload(schedule: SelectionScheduleView, queueMode: 'bullmq' | 'in_process') {
  return {
    siteCode: schedule.siteCode,
    enabled: schedule.enabled,
    cronExpr: schedule.cronExpr,
    timezone: schedule.timezone,
    maxProducts: schedule.maxProducts,
    dailyBudgetCny: schedule.dailyBudgetCny,
    triggerMode: schedule.triggerMode,
    queueMode,
    lastRunAt: schedule.lastRunAt,
    nextRunAt: schedule.nextRunAt,
    lastRunId: schedule.lastRunId,
    updatedBy: schedule.updatedBy,
    updatedAt: schedule.updatedAt,
  };
}
function record(val: unknown): val is Record<string, unknown> {
  return !!val && typeof val === 'object' && !Array.isArray(val);
}
async function body(req: IncomingMessage, allowed: string[], limit = 65536) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, '请求过大');
    chunks.push(chunk);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { invalid(); }
  if (!record(parsed) || Object.keys(parsed).some(k => !allowed.includes(k))) invalid();
  return parsed;
}

const secretPattern = /bearer\s|sk-[\w-]+|\/hook\/|[?&](?:token|key)=|(?:^|[^\w])(?:(?:access[_-]?)?token|api[_-]?key)[\s:=_-]+[\w.-]+|eyJ[\w-]+\.[\w-]+\.[\w-]+/i;
function checkSecrets(value: unknown, depth = 0): void {
  if (depth > 8) invalid();
  if (typeof value === 'string' && secretPattern.test(value)) invalid();
  if (!record(value) && !Array.isArray(value)) return;
  for (const [key, v] of Object.entries(value)) {
    if (/secret|password|token|api.?key|authorization|cookie|credential|webhook|private.?key|^key$|__proto__|constructor/i.test(key)) invalid();
    if (secretPattern.test(key)) invalid();
    checkSecrets(v, depth + 1);
  }
}
async function configPatch(req: IncomingMessage, toggle: boolean, id: string) {
  const input = await body(req, toggle ? ['mode','enabled'] :
    ['enabled','mode','priority','baseUrl','model','apiKey','clearApiKey','extraConfig']);
  const { enabled, mode, priority, baseUrl, model, apiKey, clearApiKey, extraConfig } = input;
  if (enabled !== undefined && typeof enabled !== 'boolean') invalid();
  if (mode !== undefined && mode !== 'live' && mode !== 'mock') invalid();
  if (priority !== undefined && (typeof priority !== 'number' || !Number.isInteger(priority) || priority < 0 || priority > 2147483647)) invalid();
  if (model !== undefined && (typeof model !== 'string' || model.length > 256)) invalid();
  checkSecrets(model);
  if (clearApiKey !== undefined && typeof clearApiKey !== 'boolean') invalid();
  if (apiKey !== undefined && (typeof apiKey !== 'string' || apiKey.length > 16384)) invalid();
  if (baseUrl !== undefined) {
    if (typeof baseUrl !== 'string' || baseUrl.length > 2048) invalid();
    if (baseUrl) {
      const url = parseOutboundUrl(baseUrl);
      if (id === 'feishu_webhook' && /\/hook\/[^/]+/i.test(url.pathname)) {
        throw new HttpError(400, '请在 API Key 中填写飞书 webhook，地址中不能包含密钥');
      }
    }
  }
  if (extraConfig !== undefined) {
    if (!record(extraConfig)) invalid();
    checkSecrets(extraConfig);
    const { unitCostCny, brandBlacklist } = extraConfig;
    if (unitCostCny !== undefined && (!/^\d{1,8}(\.\d{1,6})?$/.test(String(unitCostCny)) || !(Number(unitCostCny) > 0))) invalid();
    if (brandBlacklist !== undefined && (!Array.isArray(brandBlacklist) || brandBlacklist.some(b => typeof b !== 'string'))) invalid();
  }
  if (apiKey?.trim() && [model, baseUrl, extraConfig].some(field => field != null &&
    (field === apiKey.trim() || apiKey.trim().length >= 6 && JSON.stringify(field).includes(apiKey.trim())))) invalid();
  return input as Parameters<Database['configure']>[1];
}

function mockImage(path: string) {
  const asset = path.match(/^\/api\/mock-assets\/vn-([0-7])(?:-(main(?:_[1-5])?|scene|detail|dimensions|usage|package))?\.svg$/);
  if (!asset) return;
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 320">
          <rect width="320" height="320" fill="#eef6f4"/>
          <path d="M80 95l80-40 80 40v96l-80 40-80-40z" fill="#439787"/>
          <path d="M80 95l80 40 80-40M160 135v96M120 75l80 40v32" stroke="#eef6f4" stroke-width="6" fill="none"/>
          <text x="160" y="275" text-anchor="middle" font-family="sans-serif" font-size="18" fill="#174b43">VN ${asset[1]} · ${asset[2] ?? 'DEMO'}</text>
        </svg>`);
}


export function createApi(store: Database, assets: ApiAssets = new GeneratedAssets(),
  options: ApiOptions = {}) {
  assertAuthFailClosed(process.env.HOST?.trim() || '127.0.0.1', options);
  const origins = new Set(['http://localhost:5173', 'http://127.0.0.1:5173', 'http://[::1]:5173']);
  const configured = process.env.WEB_ORIGIN?.trim();
  if (configured && /^https?:\/\//i.test(configured) && URL.canParse(configured)) {
    const url = new URL(configured);
    if (url.pathname === '/' && !url.username && !url.password && !url.search && !url.hash) origins.add(url.origin);
  }
  // Docker 内部服务名（例如 web 代理的 api:3001）可通过 API_ALLOWED_HOSTS 显式放行，默认仍只允许本机。
  const extraHosts = new Set((process.env.API_ALLOWED_HOSTS ?? '').split(',')
    .map(item => item.trim().toLowerCase()).filter(Boolean));
  const localHost = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
  const nextProbe = new Map<string, number>();
  const optionsAuthRequired = options.authRequired === true;
  const loginAttempts = new Map<string, { failures: number; since: number }>();
  const envAuthRequired = () => {
    const value = process.env.AUTH_REQUIRED?.trim().toLowerCase();
    return value === 'true' || value === '1';
  };
  async function writeAudit(entry: Omit<RecordAuditLogInput, 'metadata'> & { metadata?: Record<string, unknown> | null }) {
    try {
      await recordAuditLog(store, { ...entry, metadata: scrubAuditMetadata(entry.metadata) });
    } catch {
      console.warn('[audit] 写入审计日志失败');
    }
  }
  function actorOf(user: { id: number; username: string; role: string } | null | undefined) {
    return { actorUserId: user?.id ?? null, actorUsername: user?.username ?? null, actorRole: user?.role ?? null };
  }
  function loginRate(key: string, now: number) {
    const existing = loginAttempts.get(key);
    if (!existing) return { failures: 0, since: now };
    if (now - existing.since >= LOGIN_WINDOW_MS) {
      loginAttempts.delete(key);
      return { failures: 0, since: now };
    }
    return existing;
  }
  async function readImage(path: string) {
    const mock = mockImage(path);
    if (mock) return { bytes: mock, type: 'image/svg+xml; charset=utf-8', extension: 'svg', trustedSvg: true };
    if (!path.startsWith('/api/assets/')) return;
    const file = await assets.read(path.slice('/api/assets/'.length)).catch(() => undefined);
    if (file) return { ...file, extension: path.slice(path.lastIndexOf('.') + 1) };
  }
  const sourceImageCache = new Map<string, { source: string; filename: string }>();
  async function sourceImageFor(item: NonNullable<Awaited<ReturnType<typeof productDetail>>>) {
    const cover = item.coverUrl?.trim() ?? '';
    if (!cover) return undefined;
    const source = item.id + '|' + cover;
    const cached = sourceImageCache.get(String(item.id));
    if (cached && cached.source === source) {
      const file = await assets.read(cached.filename).catch(() => undefined);
      if (file) return { bytes: file.bytes, type: file.type };
    }
    let png: Buffer | undefined;
    if (cover.startsWith('/api/mock-assets/')) {
      const svg = mockImage(cover);
      if (svg) png = await rasterizeTrustedMockSvg(svg).catch(() => undefined);
    } else if (cover.startsWith('/api/assets/')) {
      const file = await assets.read(cover.slice('/api/assets/'.length)).catch(() => undefined);
      if (file) png = await rasterizeToSafePng(file.bytes).catch(() => undefined);
    } else if (/^https:\/\//i.test(cover)) {
      const bytes = await fetchPublicImage(cover).catch(() => undefined);
      if (bytes) png = await rasterizeToSafePng(bytes).catch(() => undefined);
    }
    if (!png) return undefined;
    const filename = 'source-' + String(item.id).replace(/[^0-9a-zA-Z_-]/g, '') + '.png';
    const saved = await assets.saveNamed(filename, png).catch(() => undefined);
    if (saved) sourceImageCache.set(String(item.id), { source, filename });
    return { bytes: png, type: 'image/png' };
  }
  const worker = createWorker(store);
  const embeddedWorker = embeddedWorkerEnabled();
  const activeRuns = new Map<string, PipelineRunView>();
  const manualSites = new Set<string>();
  let failed: PipelineRunView | undefined;
  const embeddedQueue = embeddedWorker ? createSelectionQueueRuntime({
    store, runner: worker,
    isBusy: site => manualSites.has(site),
    logger: message => console.warn('[schedule] ' + message),
  }) : undefined;
  if (embeddedQueue) void embeddedQueue.initialize();
  const queue = embeddedQueue ?? {
    queueMode: resolveQueueMode(),
    async syncSchedule(_schedule: SelectionScheduleView) { /* managed by independent worker */ },
    async close() { /* no embedded queue */ },
  };
  async function history(id?: string) {
    const saved = await runs(store,id);
    const extra = [...activeRuns.values(), failed].filter((r): r is PipelineRunView =>
      !!r && (!id || r.id === id) && !saved.some(s => s.id === r.id));
    return [...extra,...saved].map(withKeywordSummary).sort((a,b)=>b.startedAt.localeCompare(a.startedAt));
  }
  const probeCosts: Record<string, string> = {
    llm_primary: '0.05', vision_review: '0.03', embedding_image: '0.01', image_matting: '0.05',
    image_gen: '0.10', selection_fastmoss: '0.01', selection_echotik: '0.01',
    sourcing_1688_official: '0.05', sourcing_tmapi: '0.05', sourcing_apify: '0.10',
    fx_auto: '0.001', feishu_webhook: '0.001', tiktok_vn_shop: '0.001',
  };
  function probeCost(row: Awaited<ReturnType<Database['configs']>>[number]) {
    const raw = row.extraConfig && typeof row.extraConfig === 'object' && !Array.isArray(row.extraConfig)
      ? (row.extraConfig as Record<string, unknown>).unitCostCny : undefined;
    const candidate = typeof raw === 'string' || typeof raw === 'number' ? String(raw) : probeCosts[row.id] ?? '0.01';
    return /^\d{1,10}(?:\.\d{1,6})?$/.test(candidate) && Number(candidate) > 0 ? candidate : '0.01';
  }
  const archivedConflict = () => { throw new HttpError(409, '已归档商品请先恢复后再审批'); };
  function mediaCost(rows: Awaited<ReturnType<Database['configs']>>, id: string) {
    const row = rows.find(r => r.id === id);
    if (row) return probeCost(row);
    return id === 'image_gen' ? '0.10' : id === 'vision_review' ? '0.03' : '0.01';
  }
  // Reserve -> settle / release template for single-image regenerate (image_gen 0.10 + vision_review 0.03).
  // 429/validation/config/auth are definite non-billable and released; timeout/upstream/network stay conservatively settled.
  async function billedMediaCall<T>(provider: string, operation: string, costCny: string, live: boolean,
    work: () => Promise<T>): Promise<{ result: T; ledgerKey: string | null }> {
    if (!live) return { result: await work(), ledgerKey: null };
    const budget = store.pg as unknown as BudgetDatabase;
    const key = 'media-regenerate:' + provider + ':' + operation + ':' + randomUUID();
    const reserved = await applyBudget(budget, { type: 'reserve', bucket: 'selection', key,
      provider, operation, maxCny: costCny });
    if (reserved !== 'reserved') throw new HttpError(409, '预算不足，无法重新生成图片，请调整日预算或稍后再试');
    let result: T;
    try {
      result = await work();
    } catch (error) {
      const kind = error instanceof Error && 'kind' in error
        ? String((error as { kind?: unknown }).kind ?? '') : '';
      if (['rate_limit', 'validation', 'config', 'auth', 'disabled'].includes(kind)) {
        await applyBudget(budget, { type: 'release', bucket: 'selection', key }).catch(() => undefined);
      } else {
        await applyBudget(budget, { type: 'uncertain_settle', bucket: 'selection', key,
          reason: kind || 'unknown' }).catch(() => undefined);
      }
      throw error;
    }
    try {
      const settled = await applyBudget(budget, { type: 'settle', bucket: 'selection', key, units: '1',
        currency: 'CNY', costAmount: costCny, fxToCny: '1' });
      if (settled !== 'settled') throw new Error('settle_failed');
    } catch {
      await applyBudget(budget, { type: 'uncertain_settle', bucket: 'selection', key, reason: 'settle_failed' })
        .catch(() => undefined);
      throw new HttpError(500, '预算结算异常，请核对费用台账');
    }
    return { result, ledgerKey: key };
  }
  async function ledgerIdFor(key: string | null) {
    if (!key) return null;
    const rows = (await store.pg.query<{ id: string }>(
      "SELECT id::text AS id FROM api_cost_ledger WHERE idempotency_key=$1 AND status='settled'", [key])).rows;
    return rows[0] ? BigInt(rows[0].id) : null;
  }
  async function regenerateProductMedia(rawId: string, rawSlot: string, actor: AuthUserView | null, ip: string) {
    const id = BigInt(parseSafePositiveId(rawId, '商品编号'));
    if (!isImageSlot(rawSlot)) {
      throw new HttpError(400, '图片槽位无效，仅支持 main/scene/detail/dimensions/usage/package');
    }
    const slot = rawSlot;
    const initial = await productDetail(store, id) ?? missing();
    if (initial.status === 'archived') archivedConflict();
    const leaseKey = 'media:' + id.toString() + ':' + slot;
    const ownerId = 'api-media:' + (actor?.username ?? 'anonymous') + ':' + randomUUID();
    const lease = await acquireLease(store, { leaseKey, slotKind: 'media_regenerate', ownerId,
      metadata: { productId: Number(id), slot } });
    if (!lease.acquired) throw new HttpError(409, '该图位正在重新生成中，请稍候再试');
    const fencingToken = lease.fencingToken;
    try {
      const item = await productDetail(store, id) ?? missing();
      if (item.status === 'archived') archivedConflict();
      const claimEvidence = (Array.isArray(item.claimEvidence) ? item.claimEvidence : []) as ClaimEvidence[];
      const claims = imageClaims(claimEvidence);
      let promptCore: string;
      try {
        promptCore = slotPrompt(slot, { claims, locale: item.locale });
      } catch {
        throw new HttpError(409, '缺少可验证卖点，无法重新生成图片，请先补齐卖点依据');
      }
      const zone = safeZone(slot);
      const prompt = promptCore + ' • 安全区 ' + IMAGE_CANVAS_SIZE + 'px：上' + zone.top + ' 下' + zone.bottom
        + ' 左' + zone.left + ' 右' + zone.right;
      const rows = await store.configs();
      const imageRow = rows.find(row => row.id === 'image_gen');
      const visionRow = rows.find(row => row.id === 'vision_review');
      if (!imageRow) throw new HttpError(409, '未配置图片生成服务');
      const imageLive = imageRow.enabled && imageRow.mode === 'live';
      const visionLive = !!visionRow?.enabled && visionRow.mode === 'live';
      const generatedAssets = typeof (assets as Partial<GeneratedAssets>).save === 'function'
        ? assets as GeneratedAssets : new GeneratedAssets();
      const configRows = rows.map(row => clientConfig(row, store.vault));
      const base = registry(configRows, generatedAssets);
      const localAsset = (url: string | null | undefined) => !!url
        && /^\/api\/assets\/[A-Za-z0-9][A-Za-z0-9._-]{0,80}\.(png|jpe?g|webp)$/.test(url);
      const activeMains = item.mediaAssets
        .filter(asset => asset.assetKind === 'set_image' && asset.slot === 'main' && asset.storageUrl)
        .sort((a, b) => b.id - a.id);
      const latestMain = activeMains[0];
      let referenceUrl: string | null = null;
      let chained = false;
      let referenceReason: string | null = null;
      if (slot === 'main') {
        referenceUrl = typeof item.coverUrl === 'string' && item.coverUrl.trim() ? item.coverUrl.trim() : null;
        if (!referenceUrl) referenceReason = 'missing_source_image';
      } else if (localAsset(latestMain?.storageUrl)) {
        referenceUrl = latestMain!.storageUrl!;
        chained = true;
      } else {
        referenceReason = latestMain ? 'main_not_local' : 'missing_main_image';
        referenceUrl = typeof item.coverUrl === 'string' && item.coverUrl.trim() ? item.coverUrl.trim() : null;
      }
      if (!referenceUrl) throw new HttpError(409, '缺少可用的参考图，无法重新生成图片');
      const imageCost = mediaCost(rows, 'image_gen');
      let generated: string;
      let imageLedgerKey: string | null = null;
      try {
        const billed = await billedMediaCall('image_gen', 'media_regenerate_' + slot, imageCost, imageLive, () => {
          if (imageLive) {
            const formal = registry(configRows, generatedAssets, true).services;
            return formal.image(prompt, referenceUrl!, slot, item.siteCode);
          }
          return base.services.image(prompt, referenceUrl!, slot, item.siteCode);
        });
        generated = billed.result;
        imageLedgerKey = billed.ledgerKey;
      } catch (error) {
        if (error instanceof HttpError) throw error;
        const kind = error instanceof Error && 'kind' in error
          ? String((error as { kind?: unknown }).kind ?? '') : '';
        if (kind === 'rate_limit') throw new HttpError(429, '图片生成服务繁忙（429），请稍后重试');
        if (['config', 'auth', 'validation', 'disabled'].includes(kind)) {
          throw new HttpError(409, '图片生成请求未被接受，请检查参考图或服务商配置');
        }
        throw new HttpError(502, '图片生成结果不确定，费用预占已保留待核对，请稍后确认图片是否可用');
      }
      if (slot === 'main') {
        try {
          const point = Array.from((claims[0] ?? item.titleVi ?? item.title ?? '').normalize('NFC').trim())
            .slice(0, 48).join('');
          const composed = await base.services.composeMedia?.(generated, {
            sellingPoint: point || undefined, locale: item.locale,
          });
          if (composed) generated = composed;
        } catch { /* keep the raw generated main image */ }
      }
      const checkedAt = new Date().toISOString();
      const visionCost = mediaCost(rows, 'vision_review');
      let qaLedgerKey: string | null = null;
      let qaExecuted = false;
      let complianceChecks: ComplianceCheck[] = [];
      try {
        if (!base.services.generatedImageQa) throw new Error('qa_unavailable');
        const billed = await billedMediaCall('vision_review', 'media_qa_single_' + slot, visionCost, visionLive, () =>
          base.services.generatedImageQa!([{ slot, storageUrl: generated }], { source: 'vision_review_single' }));
        qaExecuted = true;
        qaLedgerKey = billed.ledgerKey;
        const checks = billed.result.slots?.[slot];
        complianceChecks = checks?.length ? checks : [{ code: 'generated_image_qa', status: 'skipped',
          message: billed.result.reason ?? '视觉质检未返回该图位结论，请人工复核',
          source: 'vision_review_single', checkedAt }];
      } catch (error) {
        const message = error instanceof HttpError ? error.message : '生成图视觉质检失败，请人工复核';
        complianceChecks = [{ code: 'generated_image_qa', status: 'skipped', message,
          source: 'vision_review_single', checkedAt }];
      }
      const blob = await ensureMediaBlobForAsset(store, {
        storageUrl: generated,
        generationToken: ['media_regenerate', slot, item.locale, prompt, generated, randomUUID()].join('|'),
      }).catch(() => null);
      const imageLedgerId = await ledgerIdFor(imageLedgerKey);
      const persisted = slot === 'main'
        ? await regenerateMainImage(store, id, { storageUrl: generated, prompt, locale: item.locale,
          claimEvidence, complianceChecks, blobId: blob ? BigInt(blob.id) : null,
          costLedgerId: imageLedgerId, costAmount: imageLive ? imageCost : '0' })
        : await regenerateSlotImage(store, id, { slot, storageUrl: generated, prompt, locale: item.locale,
          claimEvidence, complianceChecks, blobId: blob ? BigInt(blob.id) : null,
          costLedgerId: imageLedgerId, costAmount: imageLive ? imageCost : '0' });
      let reviewGrid: { updated: boolean; storageUrl: string | null; assetId?: number; reason?: string } =
        { updated: false, storageUrl: null };
      if (['main', 'scene', 'detail', 'dimensions'].includes(slot) && base.services.composeGrid) {
        try {
          const fresh = await productDetail(store, id);
          const bySlot = new Map((fresh?.mediaAssets ?? [])
            .filter(asset => asset.assetKind === 'set_image' && asset.slot && asset.storageUrl)
            .map(asset => [asset.slot!, asset]));
          const tiles = ['main', 'scene', 'detail', 'dimensions']
            .map(name => bySlot.get(name)?.storageUrl)
            .filter((url): url is string => !!url);
          if (tiles.length === 4) {
            const gridUrl = await base.services.composeGrid(tiles);
            if (gridUrl) {
              const gridBlob = await ensureMediaBlobForAsset(store, {
                storageUrl: gridUrl, generationToken: 'media_regenerate_grid|' + gridUrl + '|' + prompt,
              }).catch(() => null);
              const savedGrid = await refreshReviewGrid(store, id, { storageUrl: gridUrl,
                prompt: promptCore + ' • 4-grid review', locale: item.locale, claimEvidence,
                blobId: gridBlob ? BigInt(gridBlob.id) : null });
              reviewGrid = { updated: true, storageUrl: gridUrl, assetId: savedGrid.assetId };
            } else {
              reviewGrid = { updated: false, storageUrl: null, reason: 'grid_not_composed' };
            }
          } else {
            reviewGrid = { updated: false, storageUrl: null, reason: 'missing_tiles' };
          }
        } catch {
          reviewGrid = { updated: false, storageUrl: null, reason: 'grid_refresh_failed' };
        }
      }
      const saved = await productDetail(store, id);
      const mediaAsset = saved?.mediaAssets.find(asset => asset.id === persisted.assetId) ?? null;
      const freshSlots = new Set((saved?.mediaAssets ?? [])
        .filter(asset => !asset.stale && asset.slot && asset.assetKind !== 'stitched_review')
        .map(asset => asset.slot!));
      const staleSlots = [...new Set((saved?.mediaAssets ?? [])
        .filter(asset => asset.stale && asset.slot && asset.slot !== slot
          && !freshSlots.has(asset.slot) && asset.assetKind !== 'stitched_review')
        .map(asset => asset.slot!))];
      const result = {
        productId: Number(id), slot, evidenceVersion: saved?.evidenceVersion ?? persisted.evidenceVersion,
        mediaAsset, staleSlots,
        reference: { slot: slot === 'main' ? 'source_image' : chained ? 'main' : 'source_image',
          storageUrl: referenceUrl, chained, fallbackReason: chained ? null : referenceReason },
        qa: { executed: qaExecuted, source: 'vision_review_single', skipped: !qaExecuted
          || complianceChecks.some(check => check.status === 'skipped'), checks: complianceChecks },
        reviewGrid,
        costCny: { imageGen: imageLive ? imageCost : '0', visionReview: visionLive ? visionCost : '0' },
        ledgerKeys: { imageGen: imageLedgerKey, visionReview: qaLedgerKey },
      };
      await writeAudit({ action: 'media.regenerate', resourceType: 'product', resourceId: String(id),
        siteCode: saved?.siteCode ?? item.siteCode, outcome: 'success', ...actorOf(actor), ipAddress: ip,
        metadata: { productId: Number(id), slot, evidenceVersion: result.evidenceVersion, chained,
          costCny: result.costCny, reviewGridUpdated: reviewGrid.updated } });
      return result;
    } finally {
      await releaseLease(store, { leaseKey, ownerId, fencingToken }).catch(() => undefined);
    }
  }
  async function paidProviderTest(id: string, row: Awaited<ReturnType<Database['configs']>>[number],
    client: { test(options?: { confirmPaidProbe?: boolean }): Promise<ProviderTest> }) {
    const budget = store.pg as unknown as BudgetDatabase;
    const cost = probeCost(row);
    const key = 'provider-test:' + id + ':' + randomUUID();
    const reserved = await applyBudget(budget, {
      type: 'reserve', bucket: 'selection', key, provider: id, operation: 'provider_probe', maxCny: cost,
    });
    if (reserved !== 'reserved') throw new HttpError(409, '预算不足，无法执行付费探活');
    let test: ProviderTest;
    try {
      test = await client.test({ confirmPaidProbe: true });
    } catch (error) {
      await applyBudget(budget, { type: 'uncertain_settle', bucket: 'selection', key, reason: 'probe_exception' })
        .catch(() => undefined);
      throw error;
    }
    try {
      if (test.ok) {
        const settled = await applyBudget(budget, {
          type: 'settle', bucket: 'selection', key, units: '1', currency: 'CNY', costAmount: cost, fxToCny: '1',
        });
        if (settled !== 'settled') {
          await applyBudget(budget, { type: 'uncertain_settle', bucket: 'selection', key, reason: 'settle_failed' })
            .catch(() => undefined);
        }
      } else if (['disabled', 'config', 'auth', 'rate_limit', 'validation'].includes(test.failureKind ?? '')) {
        await applyBudget(budget, { type: 'release', bucket: 'selection', key }).catch(() => undefined);
      } else {
        await applyBudget(budget, { type: 'uncertain_settle', bucket: 'selection', key,
          reason: test.failureKind ?? 'uncertain' }).catch(() => undefined);
      }
    } catch {
      await applyBudget(budget, { type: 'uncertain_settle', bucket: 'selection', key, reason: 'settle_failed' })
        .catch(() => undefined);
    }
    return { ...test, ledgerKey: key, costCny: cost };
  }
  async function createPublishJob(rawProductId: unknown, input: Record<string, unknown>,
    actor: { username: string; role: string } | null, authActiveNow: boolean) {
    const productId = parseSafePositiveId(rawProductId, '商品编号');
    const mode = input.mode === undefined ? 'sandbox' : input.mode;
    if (mode !== 'sandbox' && mode !== 'live') invalid();
    if (input.confirmCrossShop !== undefined && typeof input.confirmCrossShop !== 'boolean') invalid();
    const confirmCrossShop = input.confirmCrossShop === true;
    if (authActiveNow && confirmCrossShop && actor?.role !== 'admin') {
      throw new AuthError(403, 'forbidden', '跨店铺防撞确认仅限管理员操作');
    }
    const productRows = (await store.pg.query<{ source_site_code: string }>(
      'SELECT source_site_code FROM products WHERE id = $1', [productId])).rows;
    const productSite = productRows[0]?.source_site_code;
    if (input.siteCode !== undefined) {
      if (typeof input.siteCode !== 'string' || !isEnabledSite(input.siteCode.trim())) invalid();
    }
    const siteCode = typeof input.siteCode === 'string' && input.siteCode.trim()
      ? input.siteCode.trim() : (productSite ?? DEFAULT_SITE_CODE);
    if (!isEnabledSite(siteCode)) throw new HttpError(400, '站点无效或暂未启用');
    if (productSite && productSite !== siteCode) {
      throw new HttpError(400, '所选站点与商品所属站点不一致');
    }
    if (mode === 'live') await rejectLivePublish(store, siteCode);
    let requestedShopId: number | undefined;
    let requestedShop: ShopView | undefined;
    if (input.shopAccountId !== undefined && input.shopAccountId !== null) {
      const shopId = parseSafePositiveId(input.shopAccountId, '店铺编号');
      const shop = await getShopById(store, shopId);
      if (!shop) throw new HttpError(400, '所选店铺不存在，请刷新后重试');
      if (shop.status !== 'active') throw new HttpError(400, '所选店铺已停用，请先启用后再发布');
      if (shop.siteCode !== siteCode) throw new HttpError(400, '所选店铺与商品所属站点不一致，请选择本站店铺');
      requestedShopId = shop.id;
      requestedShop = shop;
    }
    const detail = await productDetail(store, BigInt(productId));
    if (!detail) throw new PublishError('未找到商品', 409);
    if (detail.status === 'archived') throw new PublishError('已归档商品请先恢复后再发布', 409);
    if (detail.status !== 'approved' && detail.status !== 'ready') {
      throw new PublishError('商品尚未审核通过，请先完成审核后再发布', 409);
    }
    if (!demoProduct(detail) && detail.dataEnvironment !== 'live') {
      throw new ShopError('演示或沙箱数据不能发布正式内容', 409, 'sandbox_environment');
    }
    const fallbackShop: ShopView = {
      id: 0, siteCode, platform: 'tiktok_shop', shopRef: 'tiktok-' + siteCode.toLowerCase() + '-sandbox',
      shopName: getSiteConfig(siteCode).name + '模拟店铺', listingTier: 'non_mall',
      currency: getSiteConfig(siteCode).currency, status: 'active', notes: '', hasCredentials: false,
      tokenExpiresAt: null, createdAt: null, updatedAt: null,
    };
    const shop = requestedShop ?? await resolveDefaultShop(store, siteCode, 'tiktok_shop') ?? fallbackShop;
    if (shop.siteCode !== siteCode || shop.siteCode !== detail.siteCode) {
      throw new HttpError(400, '所选店铺与商品所属站点不一致，请选择本站店铺');
    }
    const bound = await evaluateShopBound(store, detail, shop, { requireApproved: true });
    if (!bound.passed) {
      throw new ShopBoundBlockedError(422, bound.blockers[0]?.message ?? '目标店铺利润、汇率或证据未通过校验',
        bound.blockers, bound);
    }
    if (!demoProduct(detail)) {
      const blockers = detail.exportBlockers ?? [];
      if (blockers.length) {
        throw new ShopError(blockers[0]!.message || '商品存在导出阻断项', 409, blockers[0]!.code || 'export_blocked');
      }
    }
    const shopBoundInfo = { feeTier: bound.feeTier, feeUnverified: bound.feeUnverified,
      fee_unverified: bound.fee_unverified, feeWarning: bound.feeWarning,
      passed: bound.passed, fxVerified: bound.fxVerified, fxAsOf: bound.fxAsOf };
    const adapter = new TikTokShopSEAAdapter({ mode, siteCode, allowEmptyImages: true });
    const result = await createAndRunSandboxPublishJob(store, {
      productId, siteCode, mode, triggeredBy: actor?.username ?? 'system', adapter,
      shopAccountId: requestedShopId, confirmCrossShop,
      ...(authActiveNow ? { actorRole: actor?.role } : {}),
    });
    return { result, status: result.idempotentReused ? 200 : 201, shopBound: shopBoundInfo };
  }
  async function auditPublish(published: {
    result: {
      job: { id: number; siteCode: string; productId: number | null; mode: string; dataEnvironment: 'live' | 'sandbox'; status: string };
      idempotentReused: boolean;
    };
  }, input: Record<string, unknown>, actor: AuthUserView | null, ip: string) {
    const job = published.result.job;
    await writeAudit({ action: 'publish.create', resourceType: 'publish_job', resourceId: String(job.id),
      siteCode: job.siteCode, outcome: 'success', ...actorOf(actor), ipAddress: ip,
      metadata: { productId: job.productId, siteCode: job.siteCode, mode: job.mode,
        dataEnvironment: job.dataEnvironment, confirmCrossShop: input.confirmCrossShop === true,
        idempotentReused: published.result.idempotentReused } });
    if (published.result.idempotentReused) {
      await writeAudit({ action: 'publish.reconcile', resourceType: 'publish_job', resourceId: String(job.id),
        siteCode: job.siteCode, outcome: 'success', ...actorOf(actor), ipAddress: ip,
        metadata: { productId: job.productId, status: job.status, idempotentReused: true } });
    }
  }
  async function readiness() {
    const checks: Record<string, unknown> = {};
    let ok = true;
    const pgStart = Date.now();
    try {
      await store.pg.query('SELECT 1 AS ok');
      checks.postgres = { ok: true, latencyMs: Date.now() - pgStart };
    } catch {
      checks.postgres = { ok: false, error: 'postgres_unavailable' };
      ok = false;
    }
    const redisUrl = process.env.REDIS_URL?.trim();
    if (redisUrl) {
      const timeoutRaw = Number(process.env.REDIS_HEALTH_TIMEOUT_MS);
      const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw >= 100 ? Math.floor(timeoutRaw) : 1500;
      const redis = await checkRedisHealth(redisUrl, timeoutMs);
      if (redis.ok) checks.redis = { ok: true, latencyMs: redis.latencyMs };
      else {
        checks.redis = { ok: false, error: redis.message ?? 'redis_unavailable' };
        ok = false;
      }
    } else {
      checks.redis = { ok: true, skipped: true };
    }
    if (workerHeartbeatCheckActive()) {
      const rawAge = Number(process.env.WORKER_HEARTBEAT_MAX_AGE_MS);
      const maxAgeMs = Number.isFinite(rawAge) && rawAge > 0 ? rawAge : undefined;
      try {
        const heartbeat = await workerHeartbeatStatus(store, { maxAgeMs });
        if (heartbeat.ok) {
          checks.worker = { ok: true, workerId: heartbeat.workerId, ageMs: heartbeat.ageMs };
        } else {
          checks.worker = {
            ok: false, error: heartbeat.reason,
            ...(heartbeat.lastSeenAt ? { lastSeenAt: heartbeat.lastSeenAt, ageMs: heartbeat.ageMs } : {}),
          };
          ok = false;
        }
      } catch {
        checks.worker = { ok: false, error: 'heartbeat_check_failed' };
        ok = false;
      }
    } else {
      checks.worker = { ok: true, skipped: true, embedded: embeddedWorkerEnabled() };
    }
    return { ok, status: ok ? 'ready' : 'degraded', service: 'selection-api', checks };
  }
  const server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Vary', 'Origin');
    const send = (data: unknown, status = 200) => {
      res.statusCode = status;
      res.end(JSON.stringify(data));
    };
    try {
      const { origin, host } = req.headers;
      if (!host || !(localHost.test(host) || extraHosts.has(host.toLowerCase()))) throw new HttpError(403, '仅限本机');
      if (origin !== undefined) {
        if (!origins.has(origin)) throw new HttpError(403, '来源不允许');
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-CSRF-Token');
        res.setHeader('Access-Control-Allow-Methods', 'GET, PUT, POST, PATCH, DELETE, OPTIONS');
      }
      const method = req.method;
      if (method === 'OPTIONS') return send(null, 204);
      const url = new URL(req.url ?? '/', 'http://localhost');
      const path = url.pathname;
      if (req.url?.startsWith('/api/assets/') && req.url.split('?')[0] !== path) missing();
      if (path === '/api/health/live' && method === 'GET') {
        return send({ ok: true, status: 'live', service: 'selection-api' });
      }
      if (path === '/api/health/ready' && method === 'GET') {
        const result = await readiness();
        return send(result, result.ok ? 200 : 503);
      }
      if (path === '/api/health' && method === 'GET') {
        const live = (await store.configs()).some(r => r.enabled && r.mode === 'live');
        return send({ ok: true, service: 'selection-api', site: 'VN', currency: 'VND', locale: 'vi',
          supportedSites: ['VN', 'TH', 'MY', 'PH', 'SG'],
          mode: live ? 'live' : 'mock', db: store.backend });
      }
      const userCount = await usersCount(store);
      const initialized = userCount > 0;
      const authActive = optionsAuthRequired || envAuthRequired() || initialized;
      const token = sessionToken(req);
      const session = token ? await resolveSession(store, token) : null;
      const current = session?.user ?? null;
      const mutating = method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';
      const csrfExempt = path === '/api/auth/login' || path === '/api/auth/setup';
      if (authActive && current && token && mutating && !csrfExempt) {
        const header = req.headers['x-csrf-token'];
        const provided = Array.isArray(header) ? header[0] : header;
        if (!provided || !validCsrfToken(token, provided)) {
          return send({ error: 'csrf_invalid', message: '安全校验未通过，请刷新页面后重试' }, 403);
        }
      }
      if (path === '/api/auth/me' && method === 'GET') {
        return send({ authRequired: authActive, initialized, user: current ? sessionUser(current) : null,
          capabilities: capabilitiesForRole(current?.role),
          csrfToken: current && token ? csrfTokenFor(token) : null });
      }
      if (path === '/api/auth/setup' && method === 'POST') {
        const input = await body(req, ['username', 'displayName', 'password']);
        const created = await setupFirstAdmin(store, input, clientIp(req));
        setSessionCookie(req, res, created.token);
        return send({ user: sessionUser(created.user), capabilities: capabilitiesForRole(created.user.role),
          csrfToken: csrfTokenFor(created.token) }, 201);
      }
      if (path === '/api/auth/login' && method === 'POST') {
        const input = await body(req, ['username', 'password']);
        const ip = clientIp(req);
        const attemptedUsername = typeof input.username === 'string'
          ? input.username.trim().toLowerCase().slice(0, 128) || null : null;
        const auditUsername = scrubAuditUsername(attemptedUsername);
        const key = ip + '|' + String(input.username ?? '').trim().toLowerCase();
        const now = Date.now();
        const state = loginRate(key, now);
        if (state.failures >= LOGIN_MAX_FAILURES) {
          await writeAudit({ action: 'auth.login', resourceType: 'auth', resourceId: auditUsername,
            outcome: 'failure', actorUsername: auditUsername,
            metadata: { reason: 'too_many_attempts' }, ipAddress: ip });
          throw new AuthError(429, 'too_many_attempts', '登录失败次数过多，请 15 分钟后再试');
        }
        let user: AuthUserView;
        try {
          user = await authenticateUser(store, input.username, input.password);
        } catch (e) {
          if (e instanceof AuthError && (e.status === 401 || e.status === 403)) {
            loginAttempts.set(key, { failures: state.failures + 1, since: state.since });
          }
          await writeAudit({ action: 'auth.login', resourceType: 'auth', resourceId: auditUsername,
            outcome: 'failure', actorUsername: auditUsername,
            metadata: { reason: e instanceof AuthError ? e.code : 'login_failed',
              status: e instanceof AuthError ? e.status : 500 }, ipAddress: ip });
          throw e;
        }
        loginAttempts.delete(key);
        const created = await createSession(store, user.id, ip);
        setSessionCookie(req, res, created.token);
        await writeAudit({ action: 'auth.login', resourceType: 'auth', resourceId: String(user.id),
          outcome: 'success', ...actorOf(user), metadata: { username: user.username }, ipAddress: ip });
        return send({ user: sessionUser(user), capabilities: capabilitiesForRole(user.role),
          csrfToken: csrfTokenFor(created.token) });
      }
      if (path === '/api/auth/logout' && method === 'POST') {
        await body(req, []);
        if (token) await revokeSessionByToken(store, token);
        res.setHeader('Set-Cookie', clearSessionCookie(req));
        return send({ ok: true });
      }
      if (path === '/api/auth/password' && method === 'POST') {
        if (!current) throw new AuthError(401, 'unauthorized', '请先登录工作室账号');
        if (current.role === 'viewer') throw new AuthError(403, 'forbidden', '只读账号不允许自行修改密码，请联系管理员处理');
        const input = await body(req, ['currentPassword', 'newPassword']);
        const ip = clientIp(req);
        let updated: AuthUserView;
        try {
          updated = await changeOwnPassword(store, current.id, input.currentPassword, input.newPassword);
        } catch (e) {
          await writeAudit({ action: 'auth.password_change', resourceType: 'user', resourceId: String(current.id),
            outcome: 'failure', ...actorOf(current),
            metadata: { reason: e instanceof AuthError ? e.code : 'password_change_failed' }, ipAddress: ip });
          throw e;
        }
        const created = await createSession(store, updated.id, clientIp(req));
        setSessionCookie(req, res, created.token);
        await writeAudit({ action: 'auth.password_change', resourceType: 'user', resourceId: String(updated.id),
          outcome: 'success', ...actorOf(updated), metadata: { sessionRotated: true }, ipAddress: ip });
        return send({ user: sessionUser(updated), capabilities: capabilitiesForRole(updated.role),
          csrfToken: csrfTokenFor(created.token) });
      }
      if (path === '/api/audit-logs' && method === 'GET') {
        if (!current) throw new AuthError(401, 'unauthorized', '请先登录工作室账号');
        if (current.role !== 'admin') throw new AuthError(403, 'forbidden', '仅管理员可查看审计日志');
        const rawLimit = url.searchParams.get('limit');
        let limit = 100;
        if (rawLimit !== null && rawLimit.trim() !== '') {
          if (!/^\d{1,3}$/.test(rawLimit.trim())) invalid();
          limit = Number(rawLimit.trim());
          if (limit < 1 || limit > 500) invalid();
        }
        const rawOffset = url.searchParams.get('offset');
        let offset = 0;
        if (rawOffset !== null && rawOffset.trim() !== '') {
          if (!/^\d{1,9}$/.test(rawOffset.trim())) invalid();
          offset = Number(rawOffset.trim());
          if (!Number.isSafeInteger(offset)) invalid();
        }
        const action = url.searchParams.get('action')?.trim() || undefined;
        if (action && action.length > 128) invalid();
        const rows = await listAuditLogs(store, { action, limit, offset });
        return send({ items: rows, total: rows.total, limit, offset });
      }
      if (authActive && !current) throw new AuthError(401, 'unauthorized', '请先登录工作室账号');
      const sourceImageRoute = path.match(/^\/api\/products\/(\d{1,18})\/source-image$/);
      if (sourceImageRoute && method === 'GET') {
        const item = await productDetail(store, BigInt(parseSafePositiveId(sourceImageRoute[1], '商品编号'))) ?? missing();
        const image = await sourceImageFor(item);
        if (!image) missing();
        res.setHeader('Content-Type', image.type);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
        res.setHeader('Cache-Control', 'private, no-store');
        return res.end(image.bytes);
      }
      if (method === 'GET' && (path.startsWith('/api/assets/') || path.startsWith('/api/mock-assets/'))) {
        const image = await readImage(path) ?? missing();
        res.setHeader('Content-Type', image.type);
        res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
        res.setHeader('X-Content-Type-Options', 'nosniff');
        return res.end(image.bytes);
      }
      if (path === '/api/users' || path.startsWith('/api/users/')) {
        if (!current) throw new AuthError(401, 'unauthorized', '请先登录工作室账号');
        if (current.role !== 'admin') throw new AuthError(403, 'forbidden', '仅管理员可操作此功能');
        if (path === '/api/users' && method === 'GET') return send({ items: await listUsers(store) });
        if (path === '/api/users' && method === 'POST') {
          const input = await body(req, ['username', 'displayName', 'password', 'role', 'mustChangePassword']);
          const user = await createUser(store, input, current.id);
          await writeAudit({ action: 'user.create', resourceType: 'user', resourceId: String(user.id),
            outcome: 'success', ...actorOf(current), ipAddress: clientIp(req),
            metadata: { username: user.username, role: user.role, mustChangePassword: user.mustChangePassword } });
          return send({ user }, 201);
        }
        const target = path.match(/^\/api\/users\/(\d{1,18})$/);
        if (target && method === 'PATCH') {
          const userId = parseSafePositiveId(target[1], '用户编号');
          const input = await body(req, ['displayName', 'role', 'enabled', 'mustChangePassword', 'password']);
          const user = await updateUser(store, userId, input);
          await writeAudit({ action: 'user.update', resourceType: 'user', resourceId: String(user.id),
            outcome: 'success', ...actorOf(current), ipAddress: clientIp(req),
            metadata: { fields: Object.keys(input).filter(key => key !== 'password').sort(),
              passwordChanged: input.password !== undefined, role: user.role, enabled: user.enabled,
              mustChangePassword: user.mustChangePassword } });
          return send({ user });
        }
        missing();
      }
      if (authActive) {
        const isProviders = path === '/api/providers' || path.startsWith('/api/providers/');
        const isShopsWrite = (path === '/api/shops' || /^\/api\/shops\/\d{1,18}$/.test(path))
          && method !== 'GET' && method !== 'HEAD';
        if (isShopsWrite && current!.role !== 'admin') {
          throw new AuthError(403, 'forbidden', '仅管理员可管理店铺配置');
        }
        const isScheduleWrite = path === '/api/schedule' && method !== 'GET' && method !== 'HEAD';
        if (isScheduleWrite && current!.role !== 'admin') {
          throw new AuthError(403, 'forbidden', '仅管理员可修改定时选品配置');
        }
        const isFeesWrite = (path === '/api/fees' || path.startsWith('/api/fees/'))
          && method !== 'GET' && method !== 'HEAD';
        const isBudgetWrite = path === '/api/budget/policy' && method !== 'GET' && method !== 'HEAD';
        if ((isProviders || isFeesWrite || isBudgetWrite) && current!.role !== 'admin') {
          throw new AuthError(403, 'forbidden', '仅管理员可配置服务与权限');
        }
        const isExport = /^\/api\/products\/\d+\/export$/.test(path);
        const isWrite = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
        if ((isWrite || isExport) && current!.role === 'viewer') {
          throw new AuthError(403, 'forbidden', '当前只读账号无权执行此操作');
        }
      }
      if (path === '/api/sites' && method === 'GET') {
        return send({ defaultSite: DEFAULT_SITE_CODE, sites: Object.values(SEA_SITES) });
      }
      if (path === '/api/shops' && method === 'GET') {
        const includeInactive = ['true', '1'].includes((url.searchParams.get('includeInactive') ?? '').trim().toLowerCase());
        const siteCode = optionalSiteQuery(url);
        const items = await listShops(store, { siteCode, includeInactive });
        return send({ items, total: items.length });
      }
      if (path === '/api/shops' && method === 'POST') {
        const input = await body(req, ['siteCode', 'shopName', 'listingTier', 'shopRef', 'platform', 'notes']);
        const shop = await createShop(store, input);
        return send({ shop, item: shop }, 201);
      }
      const shopRoute = path.match(/^\/api\/shops\/(\d{1,18})$/);
      if (shopRoute && method === 'PATCH') {
        const shopId = parseSafePositiveId(shopRoute[1], '店铺编号');
        const input = await body(req, ['shopName', 'listingTier', 'status', 'notes']);
        const shop = await updateShop(store, shopId, input);
        return send({ shop, item: shop });
      }
      if (path === '/api/onboarding' && method === 'GET') {
        const siteCode = siteQuery(url);
        const data = await onboarding(store, siteCode);
        if (authActive && current && current.role !== 'admin') {
          return send({ ...data, steps: data.steps.map(step => step.targetRoute === '#/providers'
            ? { ...step, targetRoute: '#/monitor' as const, actionLabel: '查看进度' }
            : step) });
        }
        return send(data);
      }
      if (path === '/api/schedule' && method === 'GET') {
        const siteCode = scheduleSiteCode(url.searchParams.get('siteCode')?.trim() ?? DEFAULT_SITE_CODE);
        return send({ schedule: schedulePayload(await getSchedule(store, siteCode), queue.queueMode) });
      }
      if (path === '/api/schedule' && method === 'PUT') {
        const input = await body(req, ['enabled', 'cronExpr', 'maxProducts', 'dailyBudgetCny', 'triggerMode', 'siteCode']);
        const rawParam = url.searchParams.get('siteCode')?.trim();
        if (input.siteCode !== undefined && typeof input.siteCode !== 'string') invalid();
        const bodySite = input.siteCode === undefined ? undefined : scheduleSiteCode(input.siteCode.trim());
        const siteCode = scheduleSiteCode(rawParam ?? bodySite ?? DEFAULT_SITE_CODE);
        if (bodySite && bodySite !== siteCode) throw new HttpError(400, '两处填写的站点不一致');
        const scheduleInput = { ...input };
        delete scheduleInput.siteCode;
        const saved = await saveSchedule(store, scheduleInput, current?.username ?? null, siteCode);
        try {
          await queue.syncSchedule(saved);
        } catch {
          console.warn('[schedule] 队列调度同步失败，配置已保存到数据库');
        }
        return send({ schedule: schedulePayload(saved, queue.queueMode) });
      }
      if (path === '/api/fees' && method === 'GET') {
        const { searchParams } = url;
        const rawSite = searchParams.get('siteCode')?.trim() || undefined;
        if (rawSite && !isEnabledSite(rawSite)) throw new HttpError(400, '站点无效或暂未启用');
        const rawTier = searchParams.get('listingTier')?.trim();
        if (rawTier && !['all', 'non_mall', 'mall'].includes(rawTier)) {
          throw new HttpError(400, '店铺类型筛选无效');
        }
        return send(await listFees(store, searchParams.get('platform')?.trim(), rawSite, rawTier || undefined));
      }
      if (path === '/api/fees' && method === 'POST') {
        return send({ item: await saveFee(store, await body(req, feeFields)) }, 201);
      }
      const fee = path.match(/^\/api\/fees\/(\d{1,18})$/);
      if (fee && (method === 'PUT' || method === 'PATCH')) {
        const feeId = BigInt(parseSafePositiveId(fee[1], '费率编号'));
        const item = await saveFee(store, await body(req, feeFields), feeId);
        if (item.verifiedStatus === 'verified') await refreshDemoFees(store);
        return send({ item });
      }
      if (path === '/api/fees/import' && method === 'POST') {
        const { csv, updatedBy } = await body(req, ['csv','updatedBy'], 1024 * 1024);
        return send(await importFees(store, csv, updatedBy));
      }
      if (path === '/api/fees/fx' && method === 'POST') {
        const input = await body(req, ['siteCode', 'rate', 'asOf']);
        let bodySite: string | undefined;
        if (input.siteCode !== undefined) {
          if (typeof input.siteCode !== 'string') invalid();
          bodySite = input.siteCode.trim();
          if (!isEnabledSite(bodySite)) throw new HttpError(400, '站点无效或暂未启用');
        }
        const querySite = url.searchParams.get('siteCode')?.trim() || '';
        if (querySite && !isEnabledSite(querySite)) throw new HttpError(400, '站点无效或暂未启用');
        if (bodySite && querySite && bodySite !== querySite) throw new HttpError(400, '两处填写的站点不一致');
        const siteCode = bodySite || querySite || DEFAULT_SITE_CODE;
        if (typeof input.rate !== 'string' && typeof input.rate !== 'number') invalid();
        const rateText = typeof input.rate === 'number' ? String(input.rate) : input.rate.trim();
        if (!/^\d{1,10}(?:\.\d{1,10})?$/.test(rateText) || !Number.isFinite(Number(rateText))
          || !(Number(rateText) > 0)) invalid();
        if (input.asOf !== undefined && typeof input.asOf !== 'string') invalid();
        const asOf = input.asOf === undefined ? utcToday() : input.asOf.trim();
        const saved = await saveSiteFxRate(store, siteCode, {
          rate: rateText, source: 'manual', asOf, quoteCurrency: 'CNY',
        });
        if (!saved) throw new HttpError(500, '保存汇率失败');
        return send({ ok: true, siteCode, fxRate: {
          baseCurrency: saved.baseCurrency, quoteCurrency: saved.quoteCurrency, rate: saved.rate,
          source: saved.source, asOf: saved.asOf, verified: true,
        } }, 201);
      }
      if (path === '/api/fees/fx/refresh' && method === 'POST') {
        const input = await body(req, ['siteCode']);
        let bodySite: string | undefined;
        if (input.siteCode !== undefined) {
          if (typeof input.siteCode !== 'string') invalid();
          bodySite = input.siteCode.trim();
          if (!isEnabledSite(bodySite)) throw new HttpError(400, '站点无效或暂未启用');
        }
        const querySite = url.searchParams.get('siteCode')?.trim() || '';
        if (querySite && !isEnabledSite(querySite)) throw new HttpError(400, '站点无效或暂未启用');
        if (bodySite && querySite && bodySite !== querySite) throw new HttpError(400, '两处填写的站点不一致');
        const code = bodySite || querySite || DEFAULT_SITE_CODE;
        if (!isEnabledSite(code)) throw new HttpError(400, '站点无效或暂未启用');
        const site = { code, name: SEA_SITES[code].name };
        const rows = await store.configs();
        const fxConfig = rows.find(r => r.id === 'fx_auto');
        if (!fxConfig || !fxConfig.enabled || fxConfig.mode !== 'live') {
          throw new HttpError(409, site.name + '汇率需启用实时汇率工具后才能刷新，请先配置或手动维护汇率');
        }
        const fx = registry(rows.map(c => clientConfig(c, store.vault))).clients.find(p => p.config.id === 'fx_auto');
        if (!fx) missing();
        let result: { rate: string; source: string; verified: boolean };
        try {
          result = await (fx.call as (input: { siteCode: string }) => Promise<{ rate: string; source: string; verified: boolean }>)({ siteCode: code });
        } catch {
          throw new HttpError(502, '实时汇率抓取失败，请稍后重试');
        }
        if (!result?.verified || result.source !== 'fx_auto') {
          throw new HttpError(409, '实时汇率服务未返回已核实汇率，请稍后重试');
        }
        const saved = await saveSiteFxRate(store, code, { rate: result.rate, source: 'fx_auto' });
        return send({ item: saved, siteCode: code });
      }
      if (path === '/api/providers' && method === 'GET') {
        return send({ items: (await store.configs()).map(providerView), masterKeyConfigured: store.vault.masterKeyConfigured });
      }
      const provider = path.match(/^\/api\/providers\/([\w-]+)(?:\/(test|toggle))?$/);
      if (provider) {
        const [, id, op] = provider;
        const rows = await store.configs();
        const row = rows.find(r => r.id === id) ?? missing();
        const client = registry(rows.map(c => clientConfig(c, store.vault))).clients.find(p => p.config.id === id) ?? missing();
        if (method === 'POST' && op === 'test') {
          if (row.mode !== 'live' && row.mode !== 'mock') invalid();
          const input = await body(req, ['confirmPaidProbe']);
          if (input.confirmPaidProbe !== undefined && typeof input.confirmPaidProbe !== 'boolean') invalid();
          const confirmPaidProbe = input.confirmPaidProbe === true;
          if (row.mode === 'live') {
            const now = performance.now();
            const seconds = Math.ceil(((nextProbe.get(row.id) ?? 0) - now) / 1000);
            if (seconds > 0) {
              res.setHeader('Retry-After', seconds);
              throw new HttpError(429, '渠道测试冷却中，请在 ' + seconds + ' 秒后重试');
            }
            nextProbe.set(row.id, now + 10_000);
          }
          const paid = confirmPaidProbe && row.mode === 'live';
          let test: ProviderTest;
          try {
            test = paid ? await paidProviderTest(row.id, row, client) : await client.test();
          } catch (error) {
            if (paid) {
              await writeAudit({ action: 'provider.test_paid', resourceType: 'provider', resourceId: row.id,
                outcome: 'failure', ...actorOf(current), ipAddress: clientIp(req),
                metadata: { reason: error instanceof Error ? error.name : 'probe_error', costCny: probeCost(row) } });
            }
            throw error;
          }
          if (paid) {
            await writeAudit({ action: 'provider.test_paid', resourceType: 'provider', resourceId: row.id,
              outcome: test.ok ? 'success' : 'failure', ...actorOf(current), ipAddress: clientIp(req),
              metadata: { ok: test.ok, failureKind: test.failureKind ?? null, costCny: probeCost(row),
                billable: test.billable } });
          }
          const item = await store.tested(row, test);
          if (!item) throw new HttpError(409, '配置已变更，请重试');
          return send({ item, test });
        }
        if ((method === 'PUT' && !op) || (method === 'POST' && op === 'toggle')) {
          const patch = await configPatch(req, !!op, row.id);
          if (patch.apiKey?.trim() && !patch.clearApiKey && !store.vault.masterKeyConfigured) throw new MissingMasterKey();
          if (op && !Object.keys(patch).length) patch.enabled = !row.enabled;
          const item = await store.configure(row.id, patch);
          await writeAudit({ action: 'provider.update', resourceType: 'provider', resourceId: row.id,
            outcome: 'success', ...actorOf(current), ipAddress: clientIp(req),
            metadata: { fields: Object.keys(patch).filter(key => key !== 'apiKey').sort(),
              mode: item?.mode ?? null, enabled: item?.enabled ?? null, priority: item?.priority ?? null,
              keyProvided: Boolean(patch.apiKey?.trim()), keyCleared: patch.clearApiKey === true } });
          return send({ item });
        }
      }
      if (path === '/api/pipeline/runs' || path === '/api/runs' || path === '/api/selection/runs' || path === '/api/selection/run') {
        if (method === 'GET') {
          if (path === '/api/selection/run') missing();
          return send({ items: await history() });
        }
        if (method === 'POST' && path !== '/api/selection/runs') {
          const params = await body(req, ['siteCode','maxProducts','dailyBudgetCny','triggerMode','keyword']);
          const keyword = normalizeSelectionKeyword(params.keyword);
          const siteCode = params.siteCode === undefined ? DEFAULT_SITE_CODE : params.siteCode;
          if (typeof siteCode !== 'string' || !isEnabledSite(siteCode)) {
            throw new HttpError(400, '站点无效或暂未启用');
          }
          if (params.maxProducts !== undefined
            && (typeof params.maxProducts !== 'number' || !Number.isInteger(params.maxProducts) || params.maxProducts < 1)) {
            throw new InvalidJob();
          }
          const requestedMax = params.maxProducts === undefined ? 10 : params.maxProducts;
          if (requestedMax > MAX_PRODUCTS) {
            throw new HttpError(400, '每轮最多选 100 个商品');
          }
          const triggerMode = params.triggerMode === undefined ? 'auto' : params.triggerMode;
          if (triggerMode !== 'auto' && triggerMode !== 'sandbox') throw new InvalidJob();
          if (params.dailyBudgetCny !== undefined && !validBudget(params.dailyBudgetCny)) throw new InvalidJob();
          const dailyBudgetCny = params.dailyBudgetCny === undefined ? undefined : Number(params.dailyBudgetCny);
          if (!embeddedWorkerEnabled()) {
            const job = await persistSelectionJob(store, {
              siteCode, maxProducts: requestedMax,
              ...(dailyBudgetCny !== undefined ? { dailyBudgetCny } : {}),
              ...(keyword !== undefined ? { keyword } : {}),
              triggerMode, requestedBy: current?.username ?? null,
            });
            const redisUrl = process.env.REDIS_URL?.trim() || null;
            // BullMQ delivery is optional; DISABLE_BULLMQ must consistently keep the DB outbox pending for the reconciler.
            if (resolveQueueMode() === 'bullmq' && redisUrl) {
              const enqueued = await enqueueSelectionJobBestEffort(redisUrl, {
                siteCode: siteCode as Parameters<typeof enqueueSelectionJobBestEffort>[1]['siteCode'],
                maxProducts: requestedMax,
                ...(dailyBudgetCny !== undefined ? { dailyBudgetCny } : {}),
                ...(keyword !== undefined ? { keyword } : {}),
                triggerMode, requested: true, jobKey: job.jobKey,
              } as Parameters<typeof enqueueSelectionJobBestEffort>[1]);
              if (!enqueued.enqueued) {
                console.warn('[schedule] BullMQ 入队失败，保留数据库待处理任务');
              }
            }
            const queuedRun = queuedRunView(job.jobKey, { siteCode, maxProducts: requestedMax, dailyBudgetCny, triggerMode, keyword });
            return send({
              run: queuedRun, keywordSummary: queuedRun.keywordSummary,
              queued: true, jobKey: job.jobKey,
            }, 202);
          }
          if (manualSites.has(siteCode)) throw new HttpError(409,'上一轮仍在运行，请查看选品进度');
          const guard = await acquireSelectionGuard(store, {
            siteCode, ownerId: 'api:' + (current?.username ?? 'anonymous') + ':' + randomUUID(),
          });
          if (!guard.acquired) throw new HttpError(409,'上一轮仍在运行，请查看选品进度');
          manualSites.add(siteCode);
          let embeddedOutbox: { id: number; claimOwner: string } | undefined;
          if (url.searchParams.get('async') === '1') {
            try {
              const queued = await persistSelectionJob(store, {
                siteCode, maxProducts: requestedMax,
                ...(dailyBudgetCny !== undefined ? { dailyBudgetCny } : {}),
                ...(keyword !== undefined ? { keyword } : {}),
                triggerMode, requestedBy: current?.username ?? null,
              });
              const claimed = await claimSelectionJob(store, queued.id, new Date(), {
                ownerId: 'api-embedded:' + (current?.username ?? 'anonymous') + ':' + randomUUID(),
              });
              if (!claimed?.claimedBy) throw new HttpError(409, '选品任务认领失败，请重试');
              embeddedOutbox = { id: queued.id, claimOwner: claimed.claimedBy };
            } catch (error) {
              manualSites.delete(siteCode);
              await guard.handle.release();
              throw error;
            }
          }
          let started!: (run: PipelineRunView) => void;
          const first = new Promise<PipelineRunView>(resolve => { started = resolve; });
          const task = worker.run({
            siteCode, maxProducts: requestedMax,
            ...(dailyBudgetCny !== undefined ? { dailyBudgetCny } : {}),
            triggerMode, ...(keyword !== undefined ? { keyword } : {}),
          }, run => {
            activeRuns.set(siteCode, structuredClone(run));
            started(activeRuns.get(siteCode)!);
          }).then(async run => {
            guard.handle.assertHeld();
            if (embeddedOutbox) {
              const marked = await markSelectionJobPublished(store, embeddedOutbox.id, new Date(), embeddedOutbox.claimOwner)
                .catch(() => false);
              if (!marked) {
                await rescheduleSelectionJob(store, embeddedOutbox.id, 'completion_claim_lost', 30_000,
                  new Date(), embeddedOutbox.claimOwner).catch(() => undefined);
              }
            }
            return run;
          }).catch(async error => {
            if (embeddedOutbox) {
              await rescheduleSelectionJob(store, embeddedOutbox.id,
                error instanceof Error ? error.message : 'unknown', 30_000,
                new Date(), embeddedOutbox.claimOwner).catch(() => undefined);
            }
            throw error;
          }).finally(async () => {
            activeRuns.delete(siteCode);
            manualSites.delete(siteCode);
            await guard.handle.release();
          });
          if (url.searchParams.get('async') !== '1') {
            const result = await task;
            return send({ run: result, keywordSummary: result.keywordSummary }, 201);
          }
          const initial = await Promise.race([first,task]);
          void task.catch(() => {
            failed = { ...initial, status:'failed', finishedAt:new Date().toISOString(),
              logs:[{ts:new Date().toISOString(),step:'signal',level:'error',message:'保存选品结果失败，请检查数据库后重试'}] };
          });
          return send({ run: initial, keywordSummary: initial.keywordSummary }, 202);
        }
      }
      const run = path.match(/^\/(?:api\/pipeline\/runs|api\/runs|api\/selection\/runs)\/([\w-]+)$/);
      if (run && method === 'GET') return send({ run: (await history(run[1]))[0] ?? missing() });
      if (path === '/api/products' && method === 'GET') {
        const filter = (key: string) => url.searchParams.get(key)?.trim() || undefined;
        const includeArchived = !['false', '0'].includes(filter('includeArchived')?.toLowerCase() ?? '');
        const siteCode = siteQuery(url);
        const rawEnv = filter('env')?.toLowerCase();
        if (rawEnv && rawEnv !== 'live' && rawEnv !== 'sandbox') throw new HttpError(400, '数据环境筛选无效');
        const rows = await listProducts(store, { status: filter('status'), gate: filter('gate'), q: filter('q'),
          includeArchived, siteCode, env: rawEnv });
        const items = rows.map(item => ({ ...item,
          capabilities: productCapabilitiesFor(current?.role, item) }));
        const archivedCount = await archivedProductCount(store, siteCode, rawEnv);
        return send({ items, total: items.length, archivedCount });
      }
      if (path === '/api/products/import' && method === 'POST') {
        const input = await body(req, ['csv','sourceProvider','siteCode'], 1024 * 1024);
        if (input.siteCode !== undefined && typeof input.siteCode !== 'string') invalid();
        const querySite = url.searchParams.get('siteCode')?.trim() || '';
        if (querySite && !isEnabledSite(querySite)) throw new HttpError(400, '站点无效或暂未启用');
        let bodySite: string | undefined;
        if (input.siteCode !== undefined) {
          bodySite = input.siteCode.trim();
          if (!isEnabledSite(bodySite)) throw new HttpError(400, '站点无效或暂未启用');
        }
        if (bodySite && querySite && bodySite !== querySite) throw new HttpError(400, '两处填写的站点不一致');
        const siteCode = bodySite || querySite || DEFAULT_SITE_CODE;
        return send(await importSelections(store, input.csv, input.sourceProvider, checkSecrets, siteCode));
      }
      if (path === '/api/products/archive-batch' && method === 'POST') {
        const input = await body(req, ['ids','filter']);
        if (Array.isArray(input.ids)) {
          for (const rawId of input.ids) parseSafePositiveId(rawId, '商品编号');
        }
        return send(await archiveProductsBatch(store, input));
      }
      const shippingCheckRoute = path.match(/^\/api\/products\/(\d{1,18})\/shipping-check$/);
      if (shippingCheckRoute && method === 'GET') {
        const id = BigInt(parseSafePositiveId(shippingCheckRoute[1], '商品编号'));
        const input = await productShippingFeasibilityInput(store, id);
        if (!input) missing();
        return send({ check: check48hShippingFeasibility(input) });
      }
      if (path === '/api/publish-jobs' && method === 'GET') {
        const rawProductId = url.searchParams.get('productId')?.trim();
        let productId: number | undefined;
        if (rawProductId) {
          productId = parseSafePositiveId(rawProductId, '商品编号');
        }
        const status = url.searchParams.get('status')?.trim() || undefined;
        const siteCode = optionalSiteQuery(url);
        const rawLimit = url.searchParams.get('limit')?.trim();
        let limit: number | undefined;
        if (rawLimit) {
          if (!/^\d{1,3}$/.test(rawLimit) || Number(rawLimit) <= 0) invalid();
          limit = Number(rawLimit);
        }
        return send(await listPublishJobs(store, { productId, status, siteCode, limit }));
      }
      if (path === '/api/publish-jobs' && method === 'POST') {
        const input = await body(req, ['productId', 'mode', 'siteCode', 'shopAccountId', 'confirmCrossShop']);
        const published = await createPublishJob(input.productId, input, current, authActive);
        await auditPublish(published, input, current, clientIp(req));
        return send({ ...published.result, ...(published.shopBound ?? {}) }, published.status);
      }
      const productPublishRoute = path.match(/^\/api\/products\/(\d{1,18})\/publish$/);
      if (productPublishRoute && method === 'POST') {
        const productId = parseSafePositiveId(productPublishRoute[1], '商品编号');
        const input = await body(req, ['mode', 'siteCode', 'shopAccountId', 'confirmCrossShop']);
        const published = await createPublishJob(productId, input, current, authActive);
        await auditPublish(published, input, current, clientIp(req));
        return send({ ...published.result, ...(published.shopBound ?? {}) }, published.status);
      }
      const shopEvaluationRoute = path.match(/^\/api\/products\/(\d{1,18})\/shop-evaluation$/);
      if (shopEvaluationRoute && method === 'GET') {
        const id = BigInt(parseSafePositiveId(shopEvaluationRoute[1], '商品编号'));
        const item = await productDetail(store, id) ?? missing();
        const rawShopId = url.searchParams.get('shopId')?.trim();
        let shop;
        if (rawShopId) {
          shop = await getShopById(store, parseSafePositiveId(rawShopId, '店铺编号'));
          if (!shop) throw new HttpError(400, '所选店铺不存在，请刷新后重试');
        } else {
          shop = await resolveDefaultShop(store, item.siteCode, 'manual_export');
          if (!shop) throw new HttpError(400, '未找到可用的默认店铺，请先在店铺管理中启用店铺');
        }
        if (shop.status !== 'active') throw new HttpError(400, '所选店铺已停用，请先启用后再查看');
        if (shop.siteCode !== item.siteCode) throw new HttpError(400, '所选店铺与商品所属站点不一致，请选择本站店铺');
        const bound = await evaluateShopBound(store, item, shop, { requireApproved: true });
        const shopBound = {
          shopId: bound.shopId, shopName: bound.shopName, shopFeeTier: bound.shopFeeTier, feeTier: bound.feeTier,
          netMargin: bound.netMargin, netProfit: bound.netProfit,
          netMarginRate: bound.netMarginRate, netProfitCny: bound.netProfitCny,
          passed: bound.passed, feeVerified: bound.feeVerified, feeUnverified: bound.feeUnverified,
          fee_unverified: bound.fee_unverified, feeWarning: bound.feeWarning,
          fxVerified: bound.fxVerified, fxAsOf: bound.fxAsOf, gateResult: bound.gateResult,
          gateReasons: bound.gateReasons, blockers: bound.blockers, warnings: bound.warnings,
          provisional: false, legacy: bound.legacy,
        };
        return send({
          productId: item.id,
          shop: { id: shop.id, shopName: shop.shopName, listingTier: shop.listingTier,
            shopFeeTier: shop.listingTier, siteCode: shop.siteCode, platform: shop.platform },
          ...shopBound,
          provisional: bound.provisionalEvaluation,
          provisionalEvaluation: bound.provisionalEvaluation,
          shopBound,
        });
      }
      const mediaRegenerateRoute = path.match(/^\/api\/products\/(\d{1,18})\/media\/([A-Za-z0-9_-]+)\/regenerate$/);
      if (mediaRegenerateRoute) {
        if (method !== 'POST') {
          res.setHeader('Allow', 'POST');
          throw new HttpError(405, '请使用 POST 重新生成图片');
        }
        await body(req, []);
        if (authActive && (!current || !['operator', 'admin'].includes(current.role))) {
          throw new AuthError(current ? 403 : 401, current ? 'forbidden' : 'unauthorized',
            current ? '仅运营或管理员可重新生成图片' : '请先登录工作室账号');
        }
        return send(await regenerateProductMedia(mediaRegenerateRoute[1]!, mediaRegenerateRoute[2]!, current, clientIp(req)));
      }
      const product = path.match(/^\/api\/products\/(\d{1,18})(?:\/(review|export|quotes|evaluate|evidence|archive|unarchive))?$/);
      if (product) {
        const id = BigInt(parseSafePositiveId(product[1], '商品编号'));
        const op = product[2];
        const item = await productDetail(store, id) ?? missing();
        const demo = demoProduct(item);
        const checkCurrent = async (confirmFallback = false, allowFreshFx = false) => {
          const { issues: rawIssues } = await productEvidence(store, item, confirmFallback);
          const issues = allowFreshFx ? rawIssues.filter(reason => reason !== 'expired_fx') : rawIssues;
          if (issues.includes('image_fallback') && !confirmFallback)
            throw new HttpError(409, '当前商品使用的是占位图，请先替换正式图片或勾选确认占位图风险后再审批');
          if (issues.includes('demo_quote') || issues.includes('image_fallback'))
            throw new HttpError(409,'含演示报价、汇率或占位图，请重新正式选品');
          if (issues.includes('expired_fx')) throw new HttpError(409,'汇率缺失或已超过 7 天，请重新选品');
          if (issues.includes('rules_changed')) throw new HttpError(409,'费率已变更，请重新选品并核对最新利润');
          if (issues.includes('compliance_blocked')) throw new HttpError(409,'商品未通过图片或合规检查，请重新选品');
          if (issues.includes('source_unmatched') || issues.includes('quote_changed'))
            throw new HttpError(409,'请核对同款与主报价后重新算账');
          if (issues.includes('profit_not_passed')) throw new HttpError(409,'请先补齐资料并重新算账');
          if (issues.length) throw new HttpError(409,'缺少卖点依据或完整套图，请重新选品');
        };
        if (!op && method === 'GET') {
          const capabilities = productCapabilitiesFor(current?.role, item);
          return send({
            item: { ...item, shopDistributions: await getProductShopDistributions(store, item.id), capabilities },
            capabilities, exportBlockers: item.exportBlockers ?? [],
            evidenceVersion: item.evidenceVersion ?? 1, dataEnvironment: item.dataEnvironment,
          });
        }
        if (op === 'archive' && method === 'POST') {
          const { reason } = await body(req, ['reason']);
          if (reason !== undefined && (typeof reason !== 'string' || reason.length > 4000)) invalid();
          const saved = await archiveProduct(store, id, typeof reason === 'string' ? reason : undefined);
          if (!saved) missing();
          return send({ product: saved });
        }
        if (op === 'unarchive' && method === 'POST') {
          await body(req, []);
          const saved = await unarchiveProduct(store, id);
          if (!saved) missing();
          return send({ product: saved });
        }
        if (op === 'quotes' && method === 'POST') {
          const input = await body(req, ['offerId','detailUrl','supplierName','title','spec','unitPriceCny',
            'domesticShippingCny','declaredWeightKg','lengthCm','widthCm','heightCm','moq','isPrimary']);
          checkSecrets(input);
          const quoteCapabilities = productCapabilitiesFor(authActive ? current?.role : 'admin', item);
          if (!quoteCapabilities.canEditQuote) {
            if (item.status === 'archived') archivedConflict();
            if (item.dataEnvironment === 'sandbox') {
              throw new HttpError(409, '演示或沙箱数据不能编辑正式报价');
            }
            throw new HttpError(409, '当前商品状态不支持编辑报价');
          }
          await saveManualQuote(store, id, input);
          return send({ item: await productDetail(store, id) }, 201);
        }
        if (op === 'evaluate' && method === 'POST') {
          await body(req, []);
          if (item.status === 'archived') archivedConflict();
          const evaluated = await evaluateProduct(store, id);
          if (!evaluated) missing();
          return send({ item: evaluated });
        }
        if (op === 'evidence' && method === 'GET') {
          return send(await productEvidence(store, item));
        }
        if (op === 'review' && method === 'POST') {
          const { action, reviewer = 'operator', note = '', confirmFallbackImage, confirmQuote } =
            await body(req, ['action','reviewer','note','confirmFallbackImage','confirmQuote']);
          if ((action !== 'approve' && action !== 'reject') || typeof reviewer !== 'string'
            || typeof note !== 'string' || note.length > 2000
            || (confirmQuote !== undefined && typeof confirmQuote !== 'boolean')
            || (confirmFallbackImage !== undefined && typeof confirmFallbackImage !== 'boolean')) invalid();
          if (item.status === 'archived') archivedConflict();
          if (action === 'approve') {
            if (item.gateResult === 'block') {
              throw new HttpError(409, '利润闸门拦截：这款商品算下来不赚钱或缺少必需费用，请先补齐费率或调整报价');
            }
            if (!['ready', 'approved'].includes(item.status)) {
              throw new HttpError(409, item.riskFlags.includes('missing_evidence')
                ? '这款商品还缺可核实的卖点依据或图片，请先补齐后再审批'
                : '商品还没生成完整套图和卖点依据，请等自动选品流程跑完后再审批');
            }
            await checkCurrent(confirmFallbackImage === true);
            if (!demo && confirmQuote !== true) throw new HttpError(409,'请核对同款、规格、起订量和实际到手价');
          }
          if (!await reviewProduct(store, id, action, reviewer.trim() || 'operator', note,
            { confirmFallbackImage: action === 'approve' && confirmFallbackImage === true,
              expectedBatch:item.batchRef, expectedEvaluationId:item.evaluation?.id, confirmQuote:!demo && confirmQuote === true })) {
            throw new HttpError(409, '商品状态或利润已变化，请刷新后重新核对');
          }
          return send({ item: await productDetail(store, id) });
        }
        if (op === 'export' && (method === 'GET' || method === 'POST')) {
          const bodyInput = method === 'POST'
            ? await body(req, ['format', 'shopAccountId', 'confirmCrossShop']) : {};
          const rawFormat = bodyInput.format !== undefined ? bodyInput.format : url.searchParams.get('format') ?? undefined;
          if (rawFormat !== undefined && typeof rawFormat !== 'string') invalid();
          const format = typeof rawFormat === 'string' ? rawFormat.trim() || undefined : undefined;
          if (method === 'GET' && format !== 'profit') {
            res.setHeader('Allow', 'POST');
            return send({ error: 'method_not_allowed', message: '请使用 POST 发起上架包导出' }, 405);
          }
          if (bodyInput.shopAccountId !== undefined && bodyInput.shopAccountId !== null
            && typeof bodyInput.shopAccountId !== 'number' && typeof bodyInput.shopAccountId !== 'string') invalid();
          if (bodyInput.confirmCrossShop !== undefined && typeof bodyInput.confirmCrossShop !== 'boolean') invalid();
          if (item.gateResult === 'block') throw new HttpError(409, '利润闸门拦截');
          if (item.status !== 'approved') throw new HttpError(409, '请先完成审核');
          const rawShopId = bodyInput.shopAccountId !== undefined && bodyInput.shopAccountId !== null
            ? String(bodyInput.shopAccountId).trim() : url.searchParams.get('shopAccountId')?.trim();
          let targetShop;
          if (rawShopId) {
            const shop = await getShopById(store, parseSafePositiveId(rawShopId, '店铺编号'));
            if (!shop) throw new HttpError(400, '所选店铺不存在，请刷新后重试');
            if (shop.status !== 'active') throw new HttpError(400, '所选店铺已停用，请先启用后再导出');
            if (shop.siteCode !== item.siteCode) throw new HttpError(400, '所选店铺与商品所属站点不一致，请选择本站店铺');
            targetShop = shop;
          }
          const confirmCrossShop = bodyInput.confirmCrossShop !== undefined
            ? bodyInput.confirmCrossShop === true : url.searchParams.get('confirmCrossShop') === 'true';
          if (format !== 'profit' && authActive && confirmCrossShop && current?.role !== 'admin') {
            throw new AuthError(403, 'forbidden', '跨店铺防撞确认仅限管理员操作');
          }
          targetShop ??= await resolveDefaultShop(store, item.siteCode, 'manual_export');
          if (!targetShop) throw new HttpError(409, '未找到可用的默认手工店铺，请先在店铺管理中启用店铺');
          if (format !== 'profit' && !demo && item.dataEnvironment !== 'live') {
            throw new ShopError('演示或沙箱数据不能导出正式内容', 409, 'sandbox_environment');
          }
          const auditCrossShopOverride = async (formatName: string) => {
            if (!confirmCrossShop) return;
            await writeAudit({ action: 'export.cross_shop_override', resourceType: 'product',
              resourceId: String(item.id), siteCode: item.siteCode, outcome: 'success',
              ...actorOf(current), ipAddress: clientIp(req),
              metadata: { productId: item.id, siteCode: item.siteCode, shopAccountId: targetShop.id,
                format: formatName } });
          };
          let shopBound: Awaited<ReturnType<typeof evaluateShopBound>> | undefined;
          if (format !== 'profit') {
            shopBound = await evaluateShopBound(store, item, targetShop, { requireApproved: true });
            if (!shopBound.passed) {
              throw new ShopBoundBlockedError(422,
                shopBound.blockers[0]?.message ?? '目标店铺利润、汇率或证据未通过校验',
                shopBound.blockers, shopBound);
            }
          }
          await checkCurrent(false, shopBound?.fxVerified === true);
          if (format !== 'profit' && !demo) {
            const blockers = item.exportBlockers ?? [];
            if (blockers.length) {
              throw new ShopError(blockers[0]!.message || '商品存在导出阻断项', 409, blockers[0]!.code || 'export_blocked');
            }
          }
          if (!demo && !item.review?.confirmQuote) throw new HttpError(409,'请重新审批并确认货源规格和到手价');
          const pack = manualPack(item, format !== 'profit' && shopBound ? {
            profit: shopBound.evaluation ?? undefined,
            feeUnverified: shopBound.feeUnverified, feeTier: shopBound.feeTier,
          } : undefined);
          if (!pack) throw new HttpError(409, '请先完成审核');
          if (item.mediaAssets.some(a => a.reviewStatus !== 'reviewed')) throw new HttpError(409,'请先复核全部图片');
          const feeUnverified = shopBound?.feeUnverified ?? item.evaluation?.feeUnverified ?? false;
          const feeTier = shopBound?.feeTier ?? item.evaluation?.feeTier ?? 'non_mall';
          res.setHeader('X-Fee-Unverified', String(feeUnverified));
          res.setHeader('X-Fee-Tier', feeTier);
          res.setHeader('X-Fee-Verified', String(!feeUnverified));
          if (format === 'zip') {
            const siteInfo = getSiteConfig(item.siteCode || 'VN');
            const instructions = demo && siteInfo.code === 'VN' ? undefined : exportInstructions(siteInfo.code);
            const loadImage = async (path: string) => {
              const image = await readImage(path);
              if (!image) throw new HttpError(409, '上架图片不可用，请检查后再导出');
              return image;
            };
            // Build one measured temp archive, then stream that exact file: no second image read and no whole-ZIP RAM buffer.
            const tempDir = await mkdtemp(join(tmpdir(), 'selection-export-'));
            const tempFile = join(tempDir, 'export.zip');
            let fileHandle: Awaited<ReturnType<typeof open>> | undefined;
            try {
              fileHandle = await open(tempFile, 'wx');
              const digest = createHash('sha256');
              let archiveBytes = 0;
              const fileSink: ZipSink = {
                async write(chunk) {
                  if (!chunk.length) return;
                  digest.update(chunk);
                  archiveBytes += chunk.length;
                  let offset = 0;
                  while (offset < chunk.length) {
                    const { bytesWritten } = await fileHandle!.write(chunk, offset, chunk.length - offset);
                    if (!bytesWritten) throw new Error('export_write_failed');
                    offset += bytesWritten;
                  }
                },
              };
              const measured = await pack.writeZip(fileSink, loadImage, instructions);
              await fileHandle.close();
              fileHandle = undefined;
              if (!await recordExport(store, item, {
                exportHash: digest.digest('hex'),
                fileManifest: measured.entries,
                zipSizeBytes: archiveBytes,
              }, {
                siteCode: item.siteCode,
                shopAccountId: targetShop.id,
                confirmCrossShop,
                 feeUnverified, feeTier,
                 dataEnvironment: item.dataEnvironment,
                 receipt: { exportedBy: current?.username ?? null },
                 overrideByUserId: confirmCrossShop ? current?.id ?? null : null,
                 overrideReason: confirmCrossShop ? 'cross_shop_confirmed' : null,
                 ...(authActive ? { actorRole: current?.role } : {}),
               })) throw new HttpError(409,'商品状态已变化，请刷新后重试');
              await auditCrossShopOverride('zip');
              res.statusCode = 200;
              res.setHeader('Content-Type', 'application/zip');
              res.setHeader('Content-Length', String(archiveBytes));
              // The web console saves a Blob itself. Leave attachment handling to direct downloads.
              if (url.searchParams.get('inline') !== '1')
                res.setHeader('Content-Disposition', `attachment; filename="product-${id}-${(item.siteCode || 'VN').toLowerCase()}.zip"`);
              await pipeline(createReadStream(tempFile), res);
              return;
            } finally {
              if (fileHandle) await fileHandle.close().catch(() => undefined);
              await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
            }
          }
          if (format === 'profit') {
            res.setHeader('Content-Type', 'text/csv; charset=utf-8');
            res.setHeader('Content-Disposition', 'attachment; filename="profit-sheet.csv"');
            return res.end(pack['profit-sheet.csv']);
          }
          if (demo) await checkCrossShop(store, item.id, item.siteCode, targetShop.id, confirmCrossShop,
            authActive ? current?.role : undefined);
          else if (!await recordExport(store, item, (() => {
            const payloadBytes = Buffer.from(format === 'csv' ? pack['listing.csv'] : JSON.stringify(pack));
            const payloadHash = createHash('sha256').update(payloadBytes).digest('hex');
            return {
              exportHash: payloadHash,
              fileManifest: [{ path: format === 'csv' ? 'listing.csv' : 'export.json',
                bytes: payloadBytes.length, sha256: payloadHash }],
              zipSizeBytes: payloadBytes.length,
            };
          })(), {
            siteCode: item.siteCode,
            shopAccountId: targetShop.id,
            confirmCrossShop,
            feeUnverified, feeTier,
            dataEnvironment: item.dataEnvironment,
            receipt: { exportedBy: current?.username ?? null },
            overrideByUserId: confirmCrossShop ? current?.id ?? null : null,
            overrideReason: confirmCrossShop ? 'cross_shop_confirmed' : null,
            ...(authActive ? { actorRole: current?.role } : {}),
          })) throw new HttpError(409, '商品状态已变化，请刷新后重试');
          await auditCrossShopOverride(format === 'csv' ? 'csv' : 'json');
          if (format === 'csv') {
            res.setHeader('Content-Type', 'text/csv; charset=utf-8');
            res.setHeader('Content-Disposition', 'attachment; filename="listing.csv"');
            return res.end(pack['listing.csv']);
          }
          return send(pack);
        }
      }
      if (path === '/api/budget' && method === 'GET') {
        const policy = await store.policy();
        return send({ policy, dailyLimitCny: policy.effectiveDailyLimitCny, ledger: await store.ledger() });
      }
      if (path === '/api/budget/policy' && method === 'PUT') {
        const { dailyLimitCny } = await body(req, ['dailyLimitCny']);
        if (!validBudget(dailyLimitCny)) invalid();
        const before = await store.policy().catch(() => null);
        const policy = await worker.setLimit(dailyLimitCny);
        await writeAudit({ action: 'budget.cap_update', resourceType: 'budget_policy',
          resourceId: policy.bucket, outcome: 'success', ...actorOf(current), ipAddress: clientIp(req),
          metadata: { previousDailyLimitCny: before?.dailyLimitCny ?? null, dailyLimitCny: policy.dailyLimitCny } });
        return send({ policy });
      }
      if (path === '/api/exports' && method === 'GET') {
        const status = url.searchParams.get('status')?.trim() || undefined;
        const siteCode = optionalSiteQuery(url);
        const rawShopId = url.searchParams.get('shopAccountId')?.trim();
        let shopAccountId: number | undefined;
        if (rawShopId) {
          shopAccountId = parseSafePositiveId(rawShopId, '店铺编号');
        }
        const rawProductId = url.searchParams.get('productId')?.trim();
        let productId: number | undefined;
        if (rawProductId) {
          productId = parseSafePositiveId(rawProductId, '商品编号');
        }
        return send(await listExportReceipts(store, { status, productId, siteCode, shopAccountId }));
      }
      const receipt = path.match(/^\/api\/exports\/(\d{1,18})\/receipt$/);
      if (receipt && method === 'PATCH') {
        const receiptId = parseSafePositiveId(receipt[1], '回执编号');
        const input = await body(req, ['listingStatus', 'platformListingUrl', 'platformItemId', 'receiptNote']);
        return send({ receipt: await updateExportReceipt(store, receiptId, input, current?.username ?? null) });
      }
      missing();
    } catch (e) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (e instanceof ShopBoundBlockedError) {
        return send({ error: 'shop_bound_blocked', message: e.message, blockers: e.blockers,
          feeTier: e.result.feeTier, feeUnverified: e.result.feeUnverified, fee_unverified: e.result.feeUnverified,
          fxVerified: e.result.fxVerified, fxAsOf: e.result.fxAsOf }, e.status);
      }
      if (e instanceof OutboundUrlError) return send({ error: 'invalid_url', message: e.message }, 400);
      if (e instanceof InvalidKeywordError) return send({ error: 'invalid_keyword', message: e.message }, 400);
      if (e instanceof MissingMasterKey) return send({ error: e.message }, 400);
      if (e instanceof AuthError) return send({ error: e.code, message: e.message }, e.status);
      if (e instanceof InvalidIdError) return send({ error: e.code, message: e.message }, e.status);
      if (e instanceof DistributionError) return send({ error: e.code, message: e.message }, e.status);
      if (e instanceof InvalidJob) return send({ error: e.message || '选品参数无效' }, 400);
      if (e instanceof OpsError) return send({ error: 'invalid_request', message: e.message }, e.status);
      if (e instanceof CrossShopError) return send({ error: e.code, message: e.message, conflicts: e.conflicts }, e.status);
      if (e instanceof ShopError) return send({ error: e.code, message: e.message }, e.status);
      if (e instanceof PublishError) {
        return send(e.code ? { error: e.code, message: e.message }
          : { error: e.message, message: e.message }, e.status);
      }
      if (e instanceof HttpError || e instanceof FeeError || e instanceof LoopError) {
        return send({ error: e.message, message: e.message }, e.status);
      }
      console.error('[api-500]', req.method, e);
      send({ error: '服务暂时不可用' }, 500);
    }
  });
  return {
    server,
    async close() {
      if (server.listening) await new Promise<void>((resolve, reject) =>
        server.close(err => err ? reject(err) : resolve()));
      await queue.close();
      await worker.drain();
      await store.close();
    },
  };
}

export function createSelectionServer(
  storeOrOptions: Database | (ApiOptions & { store: Database; assets?: ApiAssets }),
  options: ApiOptions & { assets?: ApiAssets } = {},
) {
  const fromOptions = typeof (storeOrOptions as { store?: unknown }).store === 'object'
    && (storeOrOptions as { store?: unknown }).store !== null;
  const store = (fromOptions ? (storeOrOptions as { store: Database }).store : storeOrOptions) as Database;
  const opts = fromOptions ? storeOrOptions as ApiOptions & { assets?: ApiAssets } : options;
  return createApi(store, opts.assets ?? new GeneratedAssets(), { authRequired: opts.authRequired === true });
}
