// Store: single mutable app state shared by renderers.

import type {
  AuthInfo, DataEnvironment, Distribution, Shop, Site, ShopTarget, ShopEvaluation,
  Member,
  BudgetPolicy,
  ExportPack,
  ListingStatus,
  Schedule,
  ShippingCheck,
  PublishJob,
  FeeDraft,
  FeeListingTier,
  FeeImportResult,
  FeeRuleFormDraft,
  FeeRuleView,
  FxRateView,
  HealthInfo,
  LedgerView,
  ModalState,
  PageKey,
  OnboardingView,
  ProductDetailView,
  ProductView,
  ProviderDraft,
  ProviderTestResult,
  ProviderView,
  RunView,
  ToastItem,
} from './types.js';

import { sequence } from './core/requests.js';
import { ExportState } from './domains/products/export-state.js';
import { fallbackSites, siteInfo } from './sites.js';
import { categoryMeta } from './format.js';
import { tierKeys, type Decision, type Tier } from './decision.js';

function savedChoice<T extends string>(key: string, choices: readonly T[], fallback: T): T {
  try {
    const value = window.localStorage.getItem('selection.web.' + key);
    return choices.find(choice => choice === value) ?? fallback;
  } catch { return fallback; }
}

export function setChoice(key: 'tier', value: string | undefined): void {
  state.tier = tierKeys.find(t => t === value) ?? state.tier;
  try { window.localStorage.setItem('selection.web.' + key, state[key]); } catch { /* Keep the in-memory choice. */ }
}

export const REVIEW_CHECKS = [
  '已确认 1688 发货地和现货，能赶上本站 48 小时打包、3 天内揽收',
  '已确认商品不带电，不含液体、磁铁或粉末，也不需要特殊资质',
  '已肉眼检查图片，未发现隐性外观专利或盗图问题',
  '已知悉标黄的估算费率和重量风险（如有）',
] as const;

export function reviewChecks(data: ProductDetailView): readonly string[] {
  const checks: string[] = [...REVIEW_CHECKS];
  if (data.quotes.some(q => q.provider !== '演示报价')) checks.push('已核对主选货源与商品同款，规格、起订量和实际到手价与试算一致');
  if (data.hasFallbackImage) checks.push('我已了解当前使用的是占位图，仍确认先通过审批');
  return checks;
}

export const rejectedStatuses = new Set(['rule_rejected', 'compliance_blocked', 'visual_duped', 'rejected']);

export const hasGrant = (key: keyof AuthInfo['capabilities']) => state.auth?.capabilities?.[key] === true;

export const productAllows = (product: ProductView | null | undefined, key: keyof ProductView['capabilities']) =>
  hasGrant(key) && product?.capabilities?.[key] === true;

export const canOverride = () => productAllows(state.detail.data, 'canOverrideCrossShop');
export function regenerationBlocker(product: ProductDetailView): string {
  if (product.statusRaw === 'archived') return '商品已归档，恢复后才能重新生成图片。';
  const role = state.auth?.user?.role;
  return (role === 'operator' || role === 'admin') && canOperate() ? '' : '仅运营或管理员可重新生成图片。';
}
export const canExportProduct = (p: ProductView | null) => productAllows(p, 'canExport');
export const canPublishProduct = (p: ProductView | null) => productAllows(p, 'canPublish');

export type ProductTab = 'all' | 'pass' | 'warn' | 'block' | 'duplicate' | 'sensitive';

export const PRODUCT_TABS: Array<{ key: ProductTab; label: string; hint: string }> = [
  { key: 'all', label: '全部', hint: '所有筛过的商品（不按结果区分）' },
  { key: 'pass', label: '算账通过', hint: '算账已通过，按所选档位查看试卖建议' },
  { key: 'warn', label: '待人工确认', hint: '有点拿不准：费率或重量还是估算值，要人工看一眼再卖' },
  { key: 'block', label: '算账未通过', hint: '会亏钱或售价过低' },
  { key: 'duplicate', label: '重复款', hint: '和已经有的商品太像（图片比对出来的同款）' },
  { key: 'sensitive', label: '违禁/敏感货', hint: '敏感货、品牌黑名单或者图片不合规，已经拦下' },
];

export interface AppState {
  activeSite: string;
  environment: DataEnvironment;
  sites: Site[];
  shops: { items: Shop[]; loading: boolean; error: string };
  auth: AuthInfo | null;
  users: { items: Member[]; loading: boolean; error: string };
  providerErrors: Record<string, string>;
  tier: Tier;
  page: PageKey;
  connection: 'checking' | 'online' | 'offline';
  health: HealthInfo | null;
  lastError: string;
  budget: {
    policy: BudgetPolicy | null;
    ledger: LedgerView[];
    loading: boolean;
    loaded: boolean;
    error: string;
    limitDraft: string;
    saving: boolean;
  };
  runs: {
    controller: AbortController;
    items: RunView[];
    loading: boolean;
    loaded: boolean;
    error: string;
    submitting: boolean;
  };
  activeRun: RunView | null;
  schedule: { data: Schedule | null; loading: boolean; saving: boolean; error: string };
  exports: { items: ExportPack[]; shopAccountId: number | null; status: ListingStatus | ''; loading: boolean; error: string };
  selectedRunId: string | null;
  pollingRunId: string | null;
  runForm: { keyword: string; maxProducts: string; dailyBudgetCny: string; triggerMode: 'auto' | 'sandbox' };
  products: {
    items: ProductView[];
    total: number;
    archivedCount: number;
    archiving: boolean;
    loading: boolean;
    refreshing: boolean;
    loaded: boolean;
    error: string;
  };
  filters: { q: string; tab: ProductTab; decision: Decision | 'all'; archived: boolean };
  detail: {
    targetId: number | null;
    shopEvaluation: ShopEvaluation | null;
    shopError: string;
    confirmed: boolean;
    conflicts: Distribution[];
    check?: ShippingCheck | null;
    jobs?: PublishJob[] | null;
    open: boolean;
    id: string | null;
    loading: boolean;
    error: string;
    data: ProductDetailView | null;
    reviewMode: 'approve' | 'reject' | null;
    regenerating: string | null;
    checked: boolean[];
    reviewer: string;
    note: string;
    submitting: boolean;
    readonly exporting: boolean;
    download: ExportState;
  };
  providers: {
    items: ProviderView[];
    masterKeyConfigured: boolean;
    loading: boolean;
    loaded: boolean;
    error: string;
    drafts: Record<string, ProviderDraft>;
    busy: Record<string, string>;
    tests: Record<string, ProviderTestResult>;
    nudgeRun: boolean;
  };
  fees: {
    listingTier: FeeListingTier;
    fxDraft: { rate: string; asOf: string };
    savingFx: boolean;
    items: FeeRuleView[];
    fxRates: FxRateView[];
    refreshingFx: boolean;
    loading: boolean;
    loaded: boolean;
    error: string;
    busy: Record<string, string>;
    editingId: number | null;
    drafts: Record<string, FeeDraft>;
    form: FeeRuleFormDraft;
    formSubmitting: boolean;
    formError: string;
    importCsv: string;
    importUpdatedBy: string;
    importSubmitting: boolean;
    importResult: FeeImportResult | null;
    importError: string;
    nudgeRun: boolean;
  };
  onboarding: {
    data: OnboardingView | null;
    loaded: boolean;
    sig: string;
    pref: boolean | null;
  };
  modal: ModalState;
  apiBaseDraft: string;
  apiBaseConfirmRemote: boolean;
  apiBaseError: string;
  toasts: ToastItem[];
}

const todayYmd = (): string => {
  const d = new Date();
  const m = d.getMonth() + 1;
  const day = d.getDate();
  return d.getFullYear() + '-' + (m < 10 ? '0' + m : String(m)) + '-' + (day < 10 ? '0' + day : String(day));
};

export const feeDraftFor = (fee: FeeRuleView): FeeDraft => ({
  rate: fee.rate ? String(Number((Number(fee.rate) * 100).toFixed(8))) : '',
  perKgCny: String(fee.params.perKgCny ?? fee.params.per_kg_cny ?? (fee.ruleType === 'shipping_rate_card' ? fee.rate : null) ?? ''),
  fixedAmount: fee.fixedAmount ?? '',
  sourceNote: fee.sourceNote ?? '',
});

export const createFeeFormDraft = (siteCode = state.activeSite): FeeRuleFormDraft => ({
  platform: 'tiktok_shop',
  siteCode,
  ruleType: 'commission',
  categoryScope: '',
  listingTier: 'non_mall',
  perKgCny: '',
  rate: '',
  fixedAmount: '',
  thresholdAmount: '',
  currency: siteInfo(siteCode).currency,
  weightBandMinG: '',
  weightBandMaxG: '',
  effectiveFrom: todayYmd(),
  effectiveTo: '',
  verifiedStatus: 'unverified',
  sourceNote: '',
  updatedBy: '',
});

export const freshDetail = (id: string | null = null): AppState['detail'] => ({
  targetId: null, confirmed: false, conflicts: [],
  shopEvaluation: null, shopError: '',
  open: !!id, id, loading: !!id, error: '', data: null,
  reviewMode: null, checked: [], reviewer: '', note: '', submitting: false, regenerating: null, download: new ExportState(),
  get exporting() { return this.download.busy; },
});

const initialState = (activeSite = savedChoice('activeSite', fallbackSites.map(site => site.code), 'VN')): AppState => ({
  activeSite, environment: 'live', sites: fallbackSites,
  shops: { items: [], loading: false, error: '' },
  auth: null,
  users: { items: [], loading: false, error: '' },
  providerErrors: {},
  tier: savedChoice('tier', tierKeys, 'profit'),
  page: 'monitor',
  connection: 'checking',
  health: null,
  lastError: '',
  budget: { policy: null, ledger: [], loading: false, loaded: false, error: '', limitDraft: '', saving: false },
  runs: { controller: new AbortController(), items: [], loading: false, loaded: false, error: '', submitting: false },
  activeRun: null,
  schedule: { data: null, loading: false, saving: false, error: '' },
  exports: { shopAccountId: null, items: [], status: '', loading: false, error: '' },
  selectedRunId: null,
  pollingRunId: null,
  runForm: { keyword: '', maxProducts: '30', dailyBudgetCny: '50', triggerMode: 'auto' },
  products: { items: [], total: 0, archivedCount: 0, archiving: false, loading: false, refreshing: false, loaded: false, error: '' },
  filters: { q: '', tab: 'all', decision: 'all', archived: false },
  detail: freshDetail(),
  providers: { items: [], masterKeyConfigured: false, loading: false, loaded: false, error: '', drafts: {}, busy: {}, tests: {}, nudgeRun: false },
  fees: {
    listingTier: 'all', fxDraft: { rate: '', asOf: '' }, savingFx: false,
    items: [], fxRates: [], refreshingFx: false, loading: false, loaded: false, error: '',
    busy: {}, editingId: null, drafts: {}, form: createFeeFormDraft(activeSite),
    formSubmitting: false, formError: '',
    importCsv: '', importUpdatedBy: '', importSubmitting: false, importResult: null, importError: '',
    nudgeRun: false,
  },
  onboarding: { data: null, loaded: false, sig: '', pref: null },
  modal: null,
  apiBaseDraft: '',
  apiBaseConfirmRemote: false,
  apiBaseError: '',
  toasts: [],
});

export const state = initialState();

// Keep site history, but discard in-flight results and the draft from the previous context.
export function resetManualRun(): void {
  state.runForm.keyword = '';
  sequence.poll++;
  state.pollingRunId = null;
  state.runs.controller.abort();
  state.runs = { ...state.runs, controller: new AbortController(), loading: false, submitting: false, error: '' };
}

export const currentSite = () => state.sites.find(site => site.code === state.activeSite) ?? siteInfo(state.activeSite);
export const feesBusy = () => state.connection !== 'online' || state.fees.loading ||
  state.fees.savingFx || state.fees.refreshingFx || state.fees.formSubmitting ||
  state.fees.importSubmitting || Object.keys(state.fees.busy).length > 0;

export function resetSite(code: string): void {
  const next = initialState(code);
  const { shops, products, fees, schedule, exports, detail, filters, runs, runForm, onboarding } = next;
  onboarding.pref = state.onboarding.pref;
  if (state.budget.policy) runForm.dailyBudgetCny = String(state.budget.policy.dailyLimitCny);
  Object.assign(state, {
    activeSite: code, environment: next.environment, shops, products, fees, schedule, exports, detail, filters, runs, runForm, onboarding,
    activeRun: null, selectedRunId: null, pollingRunId: null, modal: null, toasts: [],
  });
  try { window.localStorage.setItem('selection.web.activeSite', code); } catch { /* Storage unavailable. */ }
}

export const activeShops = () => state.shops.items.filter(shop => shop.siteCode === state.activeSite && shop.status === 'active');

export function otherShops(): Distribution[] {
  const { data, targetId, conflicts } = state.detail;
  if (!targetId) return [];
  const history = (data?.shopDistributions ?? []).filter(row =>
    row.inFlight || ['listed', 'exported', 'queued', 'leased', 'running', 'uncertain'].includes(row.status));
  const records = [...history, ...conflicts].filter(row => row.shopAccountId !== targetId);
  return [...new Map(records.map(row => [row.shopAccountId, row])).values()];
}

export function shopTarget(): ShopTarget | null {
  const { targetId, confirmed, data, shopEvaluation, shopError } = state.detail;
  if (shopError || !shopEvaluation || shopEvaluation.shopId !== targetId || shopEvaluation.blockers.length) return null;
  if (state.shops.loading || state.shops.error || data?.siteCode !== state.activeSite ||
      !targetId || !activeShops().some(shop => shop.id === targetId)) return null;
  if (!otherShops().length) return { shopAccountId: targetId };
  return canOverride() && confirmed ? { shopAccountId: targetId, confirmCrossShop: true } : null;
}

export function resetWorkspace(): void {
  Object.assign(state, initialState(), { page: state.page, onboarding: { data: null, loaded: false, sig: '', pref: state.onboarding.pref } });
}
export const canManageProviders = () => hasGrant('canManageProviders');
const paidProbeCategories = new Set(['selection', 'sourcing', 'llm', 'vision', 'image', 'embedding', 'matting', 'fx', 'feishu']);
export const canProbePaid = (p: ProviderView) => canManageProviders() && p.mode === 'live' && p.id !== 'tiktok_vn_shop' &&
  (p.billable ?? paidProbeCategories.has(categoryMeta(p.category).key));
// Only for shared workspace actions without a dedicated grant.
export const canOperate = () => hasGrant('canEditQuote') || hasGrant('canApproveMedia') ||
  hasGrant('canExport') || hasGrant('canPublish') || hasGrant('canArchive');
export const canArchiveRejected = () => hasGrant('canArchive') && !state.filters.archived &&
  state.products.items.some(p => p.capabilities.canArchive && rejectedStatuses.has(p.statusRaw));
export const canManageMembers = () => hasGrant('canManageUsers');
export const canVisit = (page: PageKey) => page === 'users' ? canManageMembers() : page !== 'providers' || canManageProviders();
export const workspaceReady = () => state.auth?.authRequired === false || !!(state.auth?.user && !state.auth.user.mustChangePassword);

export const providerDraftFor = (provider: ProviderView): ProviderDraft => {
  const existing = state.providers.drafts[provider.id];
  if (existing) return existing;
  const fresh: ProviderDraft = {
    baseUrl: provider.baseUrl,
    model: provider.model,
    priority: String(provider.priority),
    apiKey: '',
  };
  state.providers.drafts[provider.id] = fresh;
  return fresh;
};

export const isProviderDirty = (provider: ProviderView, draft: ProviderDraft): boolean => {
  if (draft.baseUrl.trim() !== provider.baseUrl) return true;
  if (draft.model.trim() !== provider.model) return true;
  if (draft.priority.trim() !== String(provider.priority)) return true;
  if (draft.apiKey.trim().length > 0) return true;
  return false;
};

export const PAGE_TITLES: Record<PageKey, string> = {
  monitor: '今日选品',
  products: '选品池',
  exports: '导出与上架',
  shops: '店铺管理',
  providers: '服务配置',
  users: '成员与权限',
  budget: '每日预算',
  fees: '费率与运费',
};

export const PAGE_EYEBROWS: Record<PageKey, string> = {
  get monitor() { return '今日选品 · ' + currentSite().name; },
  get products() { return '选品池 · ' + currentSite().name; },
  get exports() { return '导出与上架 · ' + currentSite().name; },
  get shops() { return '店铺管理 · ' + currentSite().name; },
  providers: '服务配置 · 授权码安全',
  users: '成员与权限 · 团队账号',
  budget: '每日预算 · 花超了自动停',
  fees: '费率与运费 · 汇率与是否核实',
};
