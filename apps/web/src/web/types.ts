// Shared view-model types for the selection web console.

export interface Site {
  code: string;
  name: string;
  currency: string;
  currencyName: string;
  symbol: string;
  decimals: number;
  locale: string;
  languageName: string;
  complianceHints: string[];
  enabled: boolean;
}

export type ShopStatus = 'active' | 'paused' | 'revoked' | 'pending';
export interface Shop {
  id: number;
  siteCode: string;
  shopName: string | null;
  listingTier: 'non_mall' | 'mall';
  status: ShopStatus;
  notes: string;
  hasCredentials: boolean;
}
export type ShopFields = Pick<Shop, 'shopName' | 'listingTier' | 'notes'>;
export type FeeListingTier = 'all' | Shop['listingTier'];
export interface Distribution {
  shopAccountId: number;
  shopName: string;
  listingTier?: Shop['listingTier'];
  simulated?: boolean;
  inFlight?: boolean;
  jobStatus?: string;
  status: string;
}
export interface ShopTarget {
  shopAccountId: number;
  confirmCrossShop?: boolean;
}

export interface FeeInfo {
  feeTier?: string | null;
  feeVerified?: boolean | null;
  feeUnverified?: boolean;
  fee_unverified?: boolean;
  feeWarning?: string | null;
  feeWarnings?: string[];
}

export interface ShopEvaluation extends FeeInfo {
  shopId: number;
  profitCny: number | null;
  profitMarginPct: number | null;
  blockers: string[];
  warnings: string[];
}

export type GateKey = 'pass' | 'warn' | 'block' | 'duplicate' | 'sensitive' | 'unknown';

// POST /api/products/:id/export supports listing packs and the read-only profit sheet.
export type ExportFormat = 'zip' | 'csv' | 'profit' | 'json';

export interface HealthInfo {
  ok: boolean;
  service: string;
  site: string;
  currency: string;
  locale: string;
  mode: string;
  db: string;
  raw: unknown;
}

export type ProviderTestStatus = 'untested' | 'ok' | 'error' | string;

export interface ProviderView {
  billable: boolean | null;
  id: string;
  category: string;
  label: string;
  protocol: string;
  enabled: boolean;
  mode: 'mock' | 'live';
  priority: number;
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  apiKeyMask: string;
  extraConfig: unknown;
  lastTestStatus: ProviderTestStatus;
  lastTestLatencyMs: number | null;
  lastTestMessage: string;
  lastTestedAt: string;
  updatedAt: string;
}

export interface ProviderDraft {
  baseUrl: string;
  model: string;
  priority: string;
  apiKey: string;
}

export interface ProviderTestResult {
  budgetBlocked?: boolean;
  probeMode: 'non_billable' | 'paid';
  costCny: number | null;
  ok: boolean;
  mode: string;
  latencyMs: number | null;
  message: string;
  at: number;
}

export interface StepView {
  key: string;
  label: string;
  status: string;
  count: number | null;
  message: string;
  durationMs: number | null;
}

export interface LogView {
  ts: string;
  level: string;
  step: string;
  message: string;
}

export interface KeywordSummary {
  keyword: string | null;
  mode: 'none' | 'native' | 'local_filter';
  scannedCount: number;
  matchedCount: number;
  createdCount: number;
  note: string;
}

export interface RunView {
  id: string;
  siteCode: string;
  status: string;
  startedAt: string;
  finishedAt: string;
  paramsSnapshot: (Record<string, unknown> & { keyword?: string }) | null;
  keywordSummary: KeywordSummary | null;
  summary: unknown;
  outcome: 'failed' | 'needs_data' | 'empty' | 'partial' | 'ok';
  runFailed: boolean;
  failedStep: string;
  failedStepLabel: string;
  failedItemCount: number | null;
  missingDataCount: number | null;
  rejectedCount: number | null;
  duplicateCount: number | null;
  complianceCount: number | null;
  lossCount: number | null;
  readyCount: number | null;
  failedCount: number | null;
  blockedCount: number | null;
  steps: StepView[];
  logs: LogView[];
}

export type ProfitConfidence = 'decidable' | 'confirmed_loss' | 'needs_data';

export interface ProductCapabilities {
  canExport: boolean;
  canPublish: boolean;
  canApproveMedia: boolean;
  canOverrideCrossShop: boolean;
  canEditQuote: boolean;
  canArchive: boolean;
}

export interface AuthCapabilities extends ProductCapabilities {
  canManageProviders: boolean;
  canManageUsers: boolean;
  canViewAuditLogs: boolean;
}

export type DataEnvironment = 'live' | 'sandbox';
export interface ExportBlocker { code: string; message: string }

export interface ProductView extends FeeInfo {
  capabilities: ProductCapabilities;
  exportBlockers: ExportBlocker[];
  dataEnvironment: DataEnvironment;
  evidenceVersion: number | null;
  provisional: boolean;
  quotes: QuoteView[];
  profitConfidence: ProfitConfidence | null; // Older records screened out before sourcing have no profit assessment.
  missingDataReasons: string[];
  visionRejectReason: string;
  id: string;
  titleVi: string;
  titleZh: string;
  siteCode: string;
  currency: string;
  price: number | null;
  priceVnd: number | null;
  priceCny: number | null;
  sales: number | null;
  profitCny: number | null;
  profitMarginPct: number | null;
  primaryPriceCny: number | null;
  gate: GateKey;
  gateText: string;
  hasFallbackImage: boolean;
  statusRaw: string;
  statusText: string;
  riskTags: string[];
  imageUrl: string;
  batchRef: string;
  category: string;
  updatedAt: string;
  raw: unknown;
}

export interface QuoteView {
  title: string;
  imageUrl: string;
  matchStatus: 'match' | 'uncertain' | 'mismatch';
  matchReason: string;
  shippingRisk: boolean;
  id: string;
  provider: string;
  offerId: string;
  supplier: string;
  priceCny: number | null;
  moq: number | null;
  shipFrom: string;
  domesticShippingCny: number | null;
  lengthCm: number | null;
  widthCm: number | null;
  heightCm: number | null;
  estimatedParcel: boolean;
  detailUrl: string;
  detailUrlBlocked: boolean;
  isPrimary: boolean;
  actualWeightG: number | null;
  declaredWeightG: number | null;
  billedWeightG: number | null;
  buffer: number | null;
  leadTime: string;
  matchScore: number | null;
  note: string;
}

export interface ScenarioView {
  ratePct: number;
  profitCny: number | null;
  profitMarginPct: number | null;
  verdict: 'pass' | 'warn' | 'block' | 'unknown';
  verdictText: string;
  note: string;
}

export type EvidenceKey = 'verified' | 'unverified' | 'rejected' | 'unknown';

export interface ClaimView {
  claim: string;
  claimZh: string;
  status: EvidenceKey;
  statusText: string;
  source: string;
  sourceUrl: string;
  evidenceType: string;
}

export interface MediaQuality {
  status: 'pass' | 'warn' | 'fail' | 'skipped';
  message: string;
}

export interface MediaSlotView {
  quality: MediaQuality;
  stale: boolean;
  evidenceVersion: number | null;
  key: string;
  group: 'suite' | 'variant' | 'extra';
  label: string;
  viNote: string;
  url: string;
  status: 'done' | 'pending' | 'error' | 'skipped' | 'missing';
  statusText: string;
  caption: string;
}

export interface EvaluationView {
  gate: GateKey;
  hardReasons: string[];
  profitRisks: string[];
  feesVerified: boolean;
  fxRate: number | null;
  salePriceVnd: number | null;
  salePriceCny: number | null;
  purchaseCostCny: number | null;
  shippingCny: number | null;
  commissionCny: number | null;
  paymentFeeCny: number | null;
  otherCostCny: number | null;
  totalCostCny: number | null;
  profitCny: number | null;
  profitMarginPct: number | null;
  returnRatePct: number | null;
  weightActualG: number | null;
  weightVolumetricG: number | null;
  weightDeclaredG: number | null;
  weightBuffer: number | null;
  weightBilledG: number | null;
  weightFinalG: number | null;
  weightFormula: string;
  scenarios: ScenarioView[];
  warnings: string[];
  reasons: string[];
  unverified: boolean;
}

export interface ProductDetailView extends ProductView {
  shopDistributions: Distribution[];
  evaluation: EvaluationView;
  claims: ClaimView[];
  media: MediaSlotView[];
  extraMedia: MediaSlotView[];
  reviewGrid: MediaSlotView | null;
  feishuSynced: boolean | null;
  recommendation: string;
  descriptionVi: string;
  score: number | null;
}

export interface BudgetPolicy {
  bucket: string;
  dailyLimitCny: number;
  currency: string;
  reservedCny: number;
  settledCny: number;
  remainingCny: number;
  fuseTripped: boolean;
}

export interface LedgerView {
  id: string;
  ts: string;
  provider: string;
  bucket: string;
  purpose: string;
  amountCny: number | null;
  status: string;
  note: string;
}

// Fee rule & FX rate view models aligned with GET /api/fees.
export interface FeeRuleView {
  id: number;
  params: Record<string, unknown>;
  platform: string;
  siteCode: string;
  ruleType: string;
  categoryScope: string;
  listingTier: string;
  rate: string | null;
  fixedAmount: string | null;
  thresholdAmount: string | null;
  currency: string | null;
  weightBandMinG: number | null;
  weightBandMaxG: number | null;
  calcBasis: string | null;
  verifiedStatus: string;
  verifiedSource: string | null;
  effectiveFrom: string;
  effectiveTo: string | null;
  sourceNote: string | null;
  updatedBy: string | null;
  updatedAt: string;
}

export interface FxRateView {
  id: number;
  baseCurrency: string;
  quoteCurrency: string;
  rate: string;
  source: string;
  asOf: string;
  fetchedAt: string;
}

export interface FeeImportError {
  row: number;
  message: string;
}

export interface FeeImportResult {
  imported: number;
  skipped: number;
  errors: FeeImportError[];
  items: FeeRuleView[];
}

export interface FeeDraft {
  rate: string;
  perKgCny: string;
  fixedAmount: string;
  sourceNote: string;
}

export interface FeeRuleFormDraft {
  platform: string;
  perKgCny: string;
  siteCode: string;
  ruleType: string;
  categoryScope: string;
  listingTier: string;
  rate: string;
  fixedAmount: string;
  thresholdAmount: string;
  currency: string;
  weightBandMinG: string;
  weightBandMaxG: string;
  effectiveFrom: string;
  effectiveTo: string;
  verifiedStatus: string;
  sourceNote: string;
  updatedBy: string;
}

export interface ToastItem {
  id: number;
  kind: 'success' | 'error' | 'info';
  message: string;
}

export type ConfirmModal = {
  kind: 'confirm';
  title: string;
  message: string;
  confirmText: string;
  danger: boolean;
} & ({ action: 'clear-key' | 'paid-probe'; providerId: string } | { action: 'archive-rejected' }
  | { action: 'regenerate-main'; productId: string });

export interface ConnectionModal {
  kind: 'connection';
}

export interface GlossaryModal {
  kind: 'glossary';
}

export type Role = 'admin' | 'operator' | 'viewer';
export interface StudioUser {
  id: number;
  username: string;
  displayName: string;
  role: Role;
  mustChangePassword: boolean;
}
export interface Member extends StudioUser {
  enabled: boolean;
  lastLoginAt: string | null;
  createdAt: string;
}
export interface AuthInfo {
  capabilities: AuthCapabilities;
  authRequired: boolean;
  initialized: boolean;
  user: StudioUser | null;
  csrfToken?: string | null;
}
export type MemberDialog = { kind: 'member'; mode: 'create' | 'role' | 'reset' | 'toggle'; id?: number };
export interface ScheduleInput {
  enabled: boolean;
  cronExpr: string;
  maxProducts: number;
  dailyBudgetCny: number;
  triggerMode: 'auto' | 'sandbox';
}

export interface Schedule extends ScheduleInput {
  timezone: string;
  queueMode: 'bullmq' | 'in_process';
  lastRunAt: string | null;
  nextRunAt: string | null;
}

export type ListingStatus = 'exported' | 'listed' | 'failed' | 'abandoned';
export interface ListingReceipt {
  listingStatus: ListingStatus;
  platformListingUrl: string | null;
  platformItemId: string | null;
  receiptNote: string | null;
}

export interface ExportPack extends ListingReceipt, FeeInfo {
  sourceImageProxyUrl?: string | null;
  siteCode?: string;
  shopAccountId?: number | null;
  shopName?: string | null;
  id: number;
  productId: number;
  productTitle: string;
  productTitleZh: string | null;
  coverUrl: string | null;
  evaluationVersion: number | null;
  netProfitCny: string | number | null;
  netMarginRate: string | number | null;
  exportHash: string;
  fileManifest: { path: string }[];
  zipSizeBytes: number;
  exportedBy: string | null;
  exportedAt: string;
}

export interface ShippingCheck {
  feasible: 'pass' | 'warn' | 'block';
  estimatedDispatchHours: number | null;
  reasons: string[];
  summary: string;
}

export interface PublishJob {
  id: number;
  productId: number;
  status: string;
  mode: 'sandbox' | 'live';
  errorMessage: string | null;
  createdAt: string;
}

export interface ManualQuote {
  offerId?: string;
  detailUrl?: string;
  supplierName?: string;
  title?: string;
  spec?: string;
  lengthCm?: number;
  widthCm?: number;
  heightCm?: number;
  unitPriceCny: number;
  domesticShippingCny?: number;
  declaredWeightKg?: number;
  moq?: number;
  isPrimary: boolean;
}

export type ModalState = ConfirmModal | ConnectionModal | GlossaryModal | MemberDialog | { kind: 'account' } | { kind: 'password' }
  | { kind: 'shop'; shop?: Shop } | { kind: 'settings' } | { kind: 'review-grid' }
  | { kind: 'product-import' } | { kind: 'receipt'; pack: ExportPack } | null;

export type PageKey = 'monitor' | 'products' | 'exports' | 'shops' | 'providers' | 'budget' | 'fees' | 'users';

// Onboarding checklist from GET /api/onboarding (defensively normalized).
export type OnboardingStepStatus = 'done' | 'pending' | 'optional';

export interface OnboardingStepView {
  key: string;
  order: number;
  title: string;
  description: string;
  status: OnboardingStepStatus;
  progressText: string;
  actionLabel: string;
  targetRoute: string;
  requiredNow: boolean;
}

export interface GlossaryEntryView {
  term: string;
  plain: string;
}

export interface OnboardingView {
  completedCount: number;
  totalCount: number;
  percent: number;
  mode: string;
  recommendedStepKey: string | null;
  steps: OnboardingStepView[];
  glossary: GlossaryEntryView[];
}
