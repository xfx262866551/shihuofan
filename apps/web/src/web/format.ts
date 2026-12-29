// Formatting, defensive parsing and display metadata helpers.

import { isSafeAssetPath } from './shared/ui/images.js';
import { currencyInfo, siteInfo } from './sites.js';
import type { FeeInfo } from './types.js';

export const esc = (value: unknown): string =>
  String(value ?? '').replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&': return '&amp;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '&quot;';
      default: return '&#39;';
    }
  });
// Explicit aliases: escapeHtml for element text, escapeAttr for attribute values.
export const escapeHtml = esc;
export const escapeAttr = esc;

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// Product content may be Vietnamese. Internal status codes never belong in copy.
export function catalogText(value: string, fallback = ''): string {
  const clean = localizeCodes(plainToolText(value)).trim();
  return /_|\b(?:HTTP|sandbox|live|unknown|pending|undefined|null)\b|[{}]/i.test(clean) ? fallback : clean || fallback;
}

const has = (value: unknown): boolean => value !== undefined && value !== null;

export const firstDefined = (...values: unknown[]): unknown => {
  for (const value of values) {
    if (has(value)) return value;
  }
  return undefined;
};

export const pick = (source: unknown, ...keys: string[]): unknown => {
  if (!isRecord(source)) return undefined;
  for (const key of keys) {
    const value = source[key];
    if (has(value)) return value;
  }
  return undefined;
};

export const dig = (source: unknown, ...path: string[]): unknown => {
  let current: unknown = source;
  for (const key of path) {
    if (!isRecord(current)) return undefined;
    current = current[key];
  }
  return current;
};

export const asString = (value: unknown, fallback = ''): string => {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'string') return value;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : fallback;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map((item) => asString(item)).filter(Boolean).join(' / ');
  if (isRecord(value)) {
    const candidate = firstDefined(value.label, value.name, value.title, value.text, value.message, value.url, value.ref);
    if (candidate !== undefined) return asString(candidate);
    try { return JSON.stringify(value); } catch { return ''; }
  }
  return fallback;
};

export const asNumber = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const cleaned = value.replace(/[,，\s¥₫$]/g, '').replace(/%$/, '');
    if (!cleaned) return null;
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
};

export const asBool = (value: unknown): boolean | null => {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase();
    if (['true', '1', 'yes', 'on', 'ok'].includes(s)) return true;
    if (['false', '0', 'no', 'off'].includes(s)) return false;
  }
  return null;
};

export const asArray = (value: unknown): unknown[] => Array.isArray(value) ? value : [];

export const pickStr = (source: unknown, ...keys: string[]): string => asString(pick(source, ...keys));

export const pickNum = (source: unknown, ...keys: string[]): number | null => {
  for (const key of keys) {
    if (!isRecord(source)) break;
    const parsed = asNumber(source[key]);
    if (parsed !== null) return parsed;
  }
  return null;
};

export const pickBool = (source: unknown, ...keys: string[]): boolean | null => {
  for (const key of keys) {
    if (!isRecord(source)) break;
    const parsed = asBool(source[key]);
    if (parsed !== null) return parsed;
  }
  return null;
};

export const pickArr = (source: unknown, ...keys: string[]): unknown[] => {
  for (const key of keys) {
    if (!isRecord(source)) break;
    const value = source[key];
    if (Array.isArray(value)) return value;
    if (isRecord(value)) return Object.values(value);
  }
  return [];
};

export const digStr = (source: unknown, ...path: string[]): string => asString(dig(source, ...path));
export const digNum = (source: unknown, ...path: string[]): number | null => asNumber(dig(source, ...path));
export const digBool = (source: unknown, ...path: string[]): boolean | null => asBool(dig(source, ...path));

export const clampNum = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

export const toPercent = (value: number | null): number | null => {
  if (value === null) return null;
  if (Math.abs(value) <= 2) return value * 100;
  return value;
};

// Generated assets are served from /api/assets/<file>.(png|jpg|jpeg|webp|svg);
// the whitelist rejects traversal, query strings and unknown extensions.
export { isSafeAssetPath, productImageSrc, safeLocalImageSrc, safeUrl } from './shared/ui/images.js';

export function safeEvidenceUrl(value: unknown): string {
  const raw = asString(value).trim();
  if (isSafeAssetPath(raw)) return raw;
  if (!/^https:\/\/[^/]/i.test(raw) || /[\s\\]/.test(raw)) return '';
  return safeHttpUrl(raw);
}

// External links (e.g. 1688 offer pages) must be absolute http/https only.
export const safeHttpUrl = (value: unknown): string => {
  const raw = asString(value).trim();
  if (!raw) return '';
  if (!/^https?:\/\//i.test(raw)) return '';
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    if (!url.hostname) return '';
    return url.toString();
  } catch {
    return '';
  }
};

const intFormatter = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 0 });
const vndFormatter = new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 0 });
const decFormatter = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export const fmtInt = (value: number | null | undefined): string => {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  try { return intFormatter.format(value); } catch { return String(Math.round(value)); }
};

export const fmtSiteMoney = (amount: number | null | undefined, currency: string): string => {
  const site = currencyInfo(currency);
  if (!site || amount == null || !Number.isFinite(amount)) return '—';
  return site.decimals === 0 ? vndFormatter.format(amount) + ' ' + site.symbol : site.symbol + decFormatter.format(amount);
};

export const fmtVnd = (value: number | null | undefined) => fmtSiteMoney(value, 'VND');

export const fmtCny = (value: number | null | undefined, digits = 2): string => {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  if (abs >= 10000) return '¥' + fmtInt(value);
  if (digits === 0) return '¥' + fmtInt(value);
  try {
    return '¥' + value.toLocaleString('zh-CN', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  } catch { return '¥' + value.toFixed(digits); }
};

export const fmtNum = (value: number | null | undefined, digits = 2): string => {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  if (digits === 0) return fmtInt(value);
  try { return decFormatter.format(value); } catch { return value.toFixed(digits); }
};

export const fmtPct = (value: number | null | undefined, digits = 1, signed = false): string => {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const sign = signed && value > 0 ? '+' : '';
  return sign + value.toFixed(digits) + '%';
};

export const marginClass = (pct: number | null | undefined): string => {
  if (pct === null || pct === undefined || !Number.isFinite(pct)) return 'is-muted';
  if (pct >= 15) return 'is-good';
  if (pct >= 8) return 'is-ok';
  if (pct >= 0) return 'is-warn';
  return 'is-bad';
};

export const fmtWeight = (grams: number | null | undefined): string => {
  if (grams === null || grams === undefined || !Number.isFinite(grams)) return '—';
  if (grams >= 1000) return (grams / 1000).toFixed(2) + ' 公斤';
  return Math.round(grams) + ' 克';
};

export const fmtFx = (rate: number | null | undefined): string => {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return '—';
  return rate.toFixed(6);
};

export const fmtDuration = (ms: number | null | undefined): string => {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return Math.max(0, Math.round(ms)) + ' 毫秒';
  if (ms < 60000) return (ms / 1000).toFixed(1) + ' 秒';
  const minutes = Math.floor(ms / 60000);
  const seconds = Math.round((ms % 60000) / 1000);
  return minutes + ' 分 ' + seconds + ' 秒';
};

export const parseTime = (value: unknown): number | null => {
  const raw = asString(value);
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
};

const pad2 = (n: number): string => (n < 10 ? '0' + n : String(n));

export const fmtTime = (value: unknown, withSeconds = true): string => {
  const raw = asString(value);
  if (!raw) return '—';
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return '—';
  const d = new Date(ms);
  const base = pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  return withSeconds ? base + ':' + pad2(d.getSeconds()) : base;
}

export const fmtClock = (value: unknown): string => {
  const raw = asString(value);
  if (!raw) return '';
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
};

export const fmtElapsed = (startIso: unknown, endIso?: unknown): string => {
  const start = parseTime(startIso);
  if (start === null) return '—';
  const end = endIso ? parseTime(endIso) : Date.now();
  if (end === null) return '—';
  return fmtDuration(Math.max(0, end - start));
};

export const fmtAgo = (value: unknown): string => {
  const ms = parseTime(value);
  if (ms === null) return '—';
  const diff = Date.now() - ms;
  if (diff < 0) return fmtTime(value, false);
  if (diff < 60000) return '刚刚';
  if (diff < 3600000) return Math.floor(diff / 60000) + ' 分钟前';
  if (diff < 86400000) return Math.floor(diff / 3600000) + ' 小时前';
  return fmtTime(value, false);
}

export const fmtJson = (value: unknown): string => {
  if (value === undefined) return '';
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
};

export const fmtSummaryValue = (value: unknown): string => {
  if (typeof value === 'number') return fmtInt(value);
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (value === null || value === undefined) return '—';
  if (Array.isArray(value)) return value.map((item) => fmtSummaryValue(item)).join(' / ');
  if (isRecord(value)) return Object.entries(value).map(([k, v]) => k + ': ' + fmtSummaryValue(v)).join(' · ');
  return asString(value);
};

// ---------------------------------------------------------------------------
// Display metadata maps
// ---------------------------------------------------------------------------

export interface BadgeMeta { text: string; cls: string; dot?: boolean; }

export const gateMeta = (gate: string): BadgeMeta => {
  switch (gate) {
    case 'pass': return { text: '算账通过', cls: 'badge badge-ok', dot: true };
    case 'warn': return { text: '待人工确认', cls: 'badge badge-warn', dot: true };
    case 'block': return { text: '算账未通过', cls: 'badge badge-danger', dot: true };
    case 'duplicate': return { text: '重复款', cls: 'badge badge-violet', dot: true };
    case 'sensitive': return { text: '违禁/敏感货已拦', cls: 'badge badge-danger', dot: true };
    default: return { text: '待评估', cls: 'badge badge-neutral', dot: true };
  }
};

export const stepStatusKey = (status: string): 'pending' | 'running' | 'done' | 'failed' | 'skipped' | 'blocked' | 'warn' => {
  const s = status.toLowerCase();
  if (/run|active|progress|doing/.test(s)) return 'running';
  if (/fail|error/.test(s)) return 'failed';
  if (/skip|ignore|omitted/.test(s)) return 'skipped';
  if (/warn/.test(s)) return 'warn';
  if (/block|stop|abort|reject/.test(s)) return 'blocked';
  if (/^(done|completed?|success(ful)?|succeed(ed)?|ok|finish(ed)?|pass(ed)?|ready)$/.test(s)) return 'done';
  return 'pending';
};

export const stepStatusMeta = (status: string): BadgeMeta => {
  switch (stepStatusKey(status)) {
    case 'running': return { text: '进行中', cls: 'badge badge-info', dot: true };
    case 'done': return { text: '完成', cls: 'badge badge-ok', dot: true };
    case 'failed': return { text: '失败', cls: 'badge badge-danger', dot: true };
    case 'skipped': return { text: '跳过', cls: 'badge badge-neutral', dot: true };
    case 'blocked': return { text: '受阻', cls: 'badge badge-warn', dot: true };
    case 'warn': return { text: '有告警', cls: 'badge badge-warn', dot: true };
    default: return { text: '待执行', cls: 'badge badge-neutral', dot: true };
  }
};

export const runStatusKey = (status: string): 'queued' | 'running' | 'done' | 'failed' | 'blocked' | 'cancelled' => {
  const s = status.toLowerCase();
  if (/queue|pending|waiting|scheduled/.test(s)) return 'queued';
  if (/run|active|progress|doing/.test(s)) return 'running';
  if (/cancel|abort/.test(s)) return 'cancelled';
  if (/block/.test(s)) return 'blocked';
  if (/fail|error/.test(s)) return 'failed';
  if (/^(done|completed?|success(ful)?|succeed(ed)?|finish(ed)?|ok|pass(ed)?|ready)$/.test(s)) return 'done';
  return 'queued';
};

export const runStatusMeta = (status: string): BadgeMeta => {
  switch (runStatusKey(status)) {
    case 'running': return { text: '运行中', cls: 'badge badge-info', dot: true };
    case 'done': return { text: '已完成', cls: 'badge badge-ok', dot: true };
    case 'failed': return { text: '失败', cls: 'badge badge-danger', dot: true };
    case 'blocked': return { text: '已受阻', cls: 'badge badge-warn', dot: true };
    case 'cancelled': return { text: '已取消', cls: 'badge badge-neutral', dot: true };
    default: return { text: '排队中', cls: 'badge badge-neutral', dot: true };
  }
};

export const evidenceMeta = (status: string): BadgeMeta => {
  switch (status) {
    case 'verified': return { text: '已证实', cls: 'badge badge-ok', dot: true };
    case 'unverified': return { text: '待核实', cls: 'badge badge-warn', dot: true };
    case 'rejected': return { text: '无依据', cls: 'badge badge-danger', dot: true };
    default: return { text: '未知', cls: 'badge badge-neutral', dot: true };
  }
};

export const ledgerStatusMeta = (status: string): BadgeMeta => {
  const s = status.toLowerCase();
  if (/reserv|hold|lock|pending/.test(s)) return { text: '已冻结', cls: 'badge badge-warn', dot: true };
  if (/settl|success|done|charge|paid/.test(s)) return { text: '已扣费', cls: 'badge badge-ok', dot: true };
  if (/releas|refund|cancel|void/.test(s)) return { text: '已退回', cls: 'badge badge-neutral', dot: true };
  return { text: '待确认', cls: 'badge badge-neutral', dot: true };
};

export const levelMeta = (level: string): string => {
  const s = level.toLowerCase();
  if (/error|fatal|crit/.test(s)) return 'log-level-error';
  if (/warn/.test(s)) return 'log-level-warn';
  if (/debug|trace/.test(s)) return 'log-level-debug';
  return 'log-level-info';
};

export const mediaStatusMeta = (status: string): BadgeMeta => {
  switch (status) {
    case 'done': return { text: '已生成', cls: 'badge badge-ok', dot: true };
    case 'pending': return { text: '生成中', cls: 'badge badge-info', dot: true };
    case 'error': return { text: '生成失败', cls: 'badge badge-danger', dot: true };
    case 'skipped': return { text: '已跳过', cls: 'badge badge-neutral', dot: true };
    default: return { text: '待生成', cls: 'badge badge-neutral', dot: true };
  }
};

export interface CategoryMeta { key: string; label: string; icon: string; desc: string; }

export const PROVIDER_CATEGORIES: CategoryMeta[] = [
  { key: 'selection', label: '找热卖品的工具', icon: 'radar', desc: '帮你抓各平台的热卖榜单，找出值得卖的东西' },
  { key: 'sourcing', label: '1688 找货源工具', icon: 'factory', desc: '去 1688 找同款、比价格，挑出最便宜的一家' },
  { key: 'llm', label: '撰写当地语言文案', icon: 'sparkles', desc: '自动写当地语言的标题、卖点和推荐理由' },
  { key: 'vision', label: '检查图片是否违规', icon: 'eye', desc: '先看一眼图片和内容，有敏感或违规的拦下来' },
  { key: 'embedding', label: '按图去重的工具', icon: 'layers', desc: '拿图片做比对，找出和已有商品太像的重复款' },
  { key: 'image', label: '制作商品套图', icon: 'image', desc: '参考商品原图制作 6 张当地语言的详情图' },
  { key: 'matting', label: '自动抠图工具', icon: 'package', desc: '把商品从背景里抠出来，换成白底' },
  { key: 'fx', label: '查最新汇率的工具', icon: 'exchange', desc: '查各站货币换人民币的最新汇率' },
  { key: 'feishu', label: '飞书消息提醒', icon: 'send', desc: '把选好的商品和花超预算的提醒发到飞书群' },
  { key: 'tiktok', label: 'TikTok 越南店铺（开店后再填）', icon: 'shop', desc: '开店后用来把商品直接上架到店铺' },
];

const CATEGORY_ALIASES: Record<string, string> = {
  media: 'embedding',
  notify: 'feishu',
  platform: 'tiktok',
  vision_review: 'vision',
  embedding_image: 'embedding',
  image_gen: 'image',
  image_matting: 'matting',
  feishu_webhook: 'feishu',
  tiktok_vn_shop: 'tiktok',
};

export const categoryMeta = (key: string): CategoryMeta => {
  const norm = key.toLowerCase();
  const mapped = CATEGORY_ALIASES[norm] ?? norm;
  const found = PROVIDER_CATEGORIES.find((c) => c.key === mapped);
  if (found) return found;
  return { key: mapped || 'unclassified', label: '其他工具', icon: 'layers', desc: '后台加进来的自定义工具' };
};

export const SUMMARY_LABELS: Record<string, string> = {
  scanned: '找到候选',
  fetched: '找到候选',
  discovered: '找到候选',
  incoming: '找到候选',
  signals: '有效线索',
  candidates: '候选商品',
  processed: '已处理',
  total: '总计',
  deduped: '去掉重复款',
  duplicates: '去掉重复款',
  complianceBlocked: '违禁拦掉',
  compliance_blocked: '违禁拦掉',
  sensitiveBlocked: '违禁拦掉',
  sensitive: '违禁拦掉',
  sourced: '已查到货源',
  quotes: '报价数',
  evaluated: '算完利润',
  warned: '需人工确认',
  warn: '需人工确认',
  warnings: '需人工确认',
  passed: '算账通过',
  passedGate: '算账通过',
  blocked: '算账未通过',
  budgetBlocked: '超预算跳过',
  budget_blocked: '超预算跳过',
  ready: '待审批',
  mediaAssets: '生成图片数',
  mediaGenerated: '生成图片数',
  images: '生成图片数',
  exported: '导出包',
  feishuSynced: '已发飞书',
  synced: '已发飞书',
  executed: '已跑步骤',
  failed: '失败步骤',
  errors: '错误数',
  durationMs: '耗时',
  signal: '1. 找热卖商品',
  dedupe: '2. 去掉重复款',
  compliance: '3. 拦违禁/敏感货',
  sourcing: '4. 去 1688 找同款比价',
  fx_profit: '5. 查汇率并算利润',
  evidence_media: '6. 整理卖点与做套图',
  feishu_sync: '7. 发消息给飞书',
};

export const summaryLabel = (key: string): string => SUMMARY_LABELS[key] ?? key;

// Fixed order + Chinese labels for the pipeline run summary, with alias tolerance.
export const SUMMARY_ORDER: Array<{ keys: string[]; label: string }> = [
  { keys: ['fetched', 'discovered', 'scanned', 'incoming'], label: '找到候选' },
  { keys: ['duplicates', 'deduped', 'duplicate'], label: '去掉重复款' },
  { keys: ['complianceBlocked', 'compliance_blocked', 'sensitiveBlocked', 'sensitive'], label: '预审未通过' },
  { keys: ['sourced'], label: '已查到货源' },
  { keys: ['evaluated'], label: '算完利润' },
  { keys: ['warned', 'warn', 'warnings'], label: '需人工确认' },
  { keys: ['blocked'], label: '算账未通过或缺资料' },
  { keys: ['ready', 'passed', 'passedGate'], label: '通过初筛' },
  { keys: ['mediaAssets', 'mediaGenerated', 'images'], label: '生成图片数' },
  { keys: ['budgetBlocked', 'budget_blocked'], label: '超预算跳过' },
  { keys: ['feishuSynced', 'synced'], label: '已发飞书' },
];

export const productStatusLabel = (status: string): string => {
  const s = status.trim().toLowerCase();
  switch (s) {
    case 'discovered': return '已发现';
    case 'visual_duped': return '重复款';
    case 'compliance_blocked': return '违禁/敏感货已拦';
    case 'sourced': return '已找到货源';
    case 'evaluated': return '已算完利润';
    case 'ready': return '待人工确认';
    case 'rule_rejected': return '算账未通过';
    case 'approved': return '人工已确认';
    case 'rejected': return '已驳回';
    case 'archived': return '已归档';
    default: return '状态待确认';
  }
};

export const archiveFilterLabel = (count: number): string =>
  productStatusLabel('archived') + (count > 0 ? ' (' + fmtInt(count) + ')' : '');

export const RISK_TAG_LABELS: Record<string, string> = {
  visual_duplicate: '重复款',
  image_unchecked: '主图未去重',
  verify_quote: '需核对同款和到手价',
  source_unmatched: '货源未确认同款',
  legacy_duplicate: '旧去重结果待复核',
  demo_quote: '正式商品混入演示数据',
  duplicate: '重复款',
  image_fallback: '使用了占位图',
  prohibited: '违禁货',
  restricted: '需特殊资质',
  shipping_delay: '发货时效待核实',
  sensitive: '违禁/敏感货',
  sensitive_cargo: '违禁/敏感货',
  brand_blacklist: '品牌黑名单',
  vision_rejected: '图片不合规',
  estimated_parcel: '包裹尺寸是估算的',
  blocked_budget: '超预算跳过',
  missing_evidence: '缺少卖点证据',
  dedupe_failed: '去掉重复款没做成',
  compliance_failed: '查违规没做成',
  sourcing_failed: '1688 找货没做成',
  fx_profit_failed: '算利润没做成',
  evidence_media_failed: '做套图没做成',
  feishu_sync_failed: '发飞书没做成',
  unverified: '估算值（待核实）',
  warn: '估算值（待核实）',
  warning: '估算值（待核实）',
};

export const riskTagLabel = (tag: string): string => {
  const s = tag.trim();
  if (!s) return '';
  const lower = s.toLowerCase();
  if (RISK_TAG_LABELS[lower]) return RISK_TAG_LABELS[lower];
  if (isProfitRisk(lower) || isHardReason(lower)) return gateReasonText(lower);
  if (lower.endsWith('_failed')) return '有一步没做成';
  if (/[\u4e00-\u9fa5]/.test(s)) return displayText(s.length > 42 ? s.slice(0, 40) + '…' : s, '其他风险');
  return '其他风险';
};

const FEE_TYPE_LABELS: Record<string, string> = {
  commission: '平台抽成',
  transaction_fee: '支付手续费',
  shipping_rate_card: '跨境运费',
  fixed_fee_low_price: '低价固定费',
  fx_loss: '汇损',
};

const feeName = (id: string): string => {
  if (/^\d+$/.test(id)) return '第 ' + id + ' 条费率';
  if (id === 'demo-transaction') return '演示支付手续费';
  return Object.hasOwn(FEE_TYPE_LABELS, id) ? FEE_TYPE_LABELS[id]! : '这项费率';
};

export const isHardReason = (code: string): boolean =>
  /^(fee_rule_missing|loss_at_base|negative_profit|below_sku_min_price|below_sku_min|missing_fx)(:|$)/i.test(code);

export const isProfitRisk = (code: string): boolean => /^(low_margin|return_(10|20|30)_loss)(:|$)/i.test(code);

export const localizeCodes = (text: string) => text
  .replace(/\b(?:VND|THB|MYR|PHP|SGD)\b/g, code => currencyInfo(code)!.currencyName)
  .replace(/\b(?:VN|TH|MY|PH|SG)\b/g, code => siteInfo(code).name)
  .replace(/\bCNY\b/g, '人民币');

export const plainToolText = (text: string): string => text
  .replace(/image_fallback/gi, '临时占位图').replace(/needs_data/gi, '需补数据')
  .replace(/non_mall/gi, '常规店').replace(/\bmall\b/gi, '品牌店').replace(/perKgCny/g, '每公斤运费')
  .replace(/1688_official_ak|sourcing_1688_official/gi, '1688 官方找货')
  .replace(/(?:1688_|sourcing_)?tmapi/gi, '1688 第三方找货')
  .replace(/selection_apify/gi, '热卖商品采集工具')
  .replace(/(?:sourcing_)?apify(?:_image|_keyword)?/gi, 'Apify 找货')
  .replace(/selection_fastmoss/gi, '热卖榜单工具（FastMoss）')
  .replace(/selection_echotik/gi, '热卖榜单工具（EchoTik）')
  .replace(/mock_fallback/gi, '备用演示汇率')
  .replace(/[(（]\s*mock\s*[)）]/gi, '（演示数据）')
  .replace(/\bmock\b/gi, '演示数据');

export const plainServiceText = (text: string, fallback: string): string => {
  const message = plainToolText(text)
    .replace(/[（(]\s*(?:系统返回\s*)?(?:HTTP\s*)?[1-5]\d{2}\s*[)）]/gi, '')
    .replace(/(?:系统返回\s*(?:HTTP\s*)?|HTTP[\s_:：-]*)[1-5]\d{2}\b/gi, '')
    .trim();
  return /[\u4e00-\u9fff]/.test(message) && !/\b[a-z0-9]+_[a-z0-9_]+\b/i.test(message) ? message : fallback;
};

const operatorTerms = /\b(?:TikTok|Shop|1688|VND|CNY|HTTPS|CSV)\b/g;

// Preserve human-readable validation messages, including service names and HTTPS.
export function backendMessage(payload: unknown): string {
  if (!isRecord(payload)) return '';
  const message = (typeof payload.message === 'string' && payload.message.trim())
    || (typeof payload.error === 'string' && payload.error.trim()) || '';
  const filtered = localizeCodes(message).replace(operatorTerms, '');
  if (!/[\u3400-\u9fff]/u.test(message) ||
      /[\r\n_{}<>]|(?:\bat\s+\S+|\b\w*(?:Error|Exception)\b|https?:\/\/|[a-z]+[A-Z][a-z]+|\bHTTP\s*\d{3}\b)/.test(filtered) ||
      /\b[A-Z]{3,}\b/.test(filtered.replace(/\b(?:HTTP|URL|IP|DNS|AI|API)\b/g, ''))) return '';
  return message;
}

// Never expose provider codes, field names or status numbers as operator guidance.
export const operatorText = (raw: string, fallback = ''): string => {
  const text = plainServiceText(raw, '').replace(/\s+/g, ' ').trim();
  return !text || /[a-zA-Z_]|数据库|数据表|字段名|主键|外键|堆栈|(?:状态码|错误码|返回)\s*[：:]?\s*\d{3}/.test(text.replace(operatorTerms, '')) ? fallback : text;
};

export const displayText = (raw: string, fallback = '') => operatorText(localizeCodes(raw), fallback);

export function feeTierLabel(tier: string | null | undefined): string {
  if (tier === 'mall') return '品牌店';
  if (tier === 'non_mall') return '常规店';
  return '';
}

export function feeNotice(info: FeeInfo): string {
  if (!info.feeUnverified && !info.fee_unverified) return '';
  const notes = [info.feeWarning, ...asArray(info.feeWarnings)].map(note => displayText(asString(note))).filter(Boolean);
  const text = [...new Set(notes)].join(' · ') || '请先核对店铺费率，实际利润可能有变化。';
  return '<div class="fee-notice"><span class="badge badge-warn">费率待核实</span><span>' + esc(text) + '</span></div>';
}

export const missingDataLabel = (reason: string): string => {
  const [key, id] = reason.toLowerCase().split(':');
  switch (key) {
    case 'source_unmatched': return '货源未确认同款';
    case 'fee_rule_missing': return '缺' + (id ? feeName(id) : '跨境运费');
    case 'missing_fx': return '缺最新汇率';
    case 'missing_evidence': return '缺卖点依据';
    default: return displayText(reason, '还缺算利润的资料');
  }
};

export const gateReasonText = (raw: string): string => {
  const s = raw.trim();
  const lower = s.toLowerCase();
  if (!s) return '';
  if (lower === 'fx_unverified') return '汇率还是估算值（还没核实）';
  if (lower === 'estimated_parcel') return '包裹尺寸/重量是估算的（还没实测）';
  const code = lower.split(':')[0]!;
  if (code === 'negative_profit' || code === 'loss_at_base') return '按当前售价和成本，每卖一件都会亏钱';
  if (code === 'missing_fx') return '缺少汇率，暂时算不出利润';
  if (code === 'low_margin') return '净利率低于默认标准（25%），可切换到测款或引流款查看';
  if (isProfitRisk(code)) return '退货率达到 ' + code.split('_')[1] + '% 时会亏钱';
  if (code === 'below_sku_min' || code === 'below_sku_min_price') return '售价低于平台最低上架价';
  if (RISK_TAG_LABELS[code]) return RISK_TAG_LABELS[code];
  const id = lower.split(':')[1]?.trim() ?? '';
  if (lower.startsWith('fee_rule_unverified')) return feeName(id) + '还没核实';
  if (lower.startsWith('fee_rule_missing')) return id ? '还没填' + feeName(id) : '还没填齐必需的费率';
  if (lower === 'demo-transaction') return feeName(lower);
  return displayText(s, '还有一项风险需要核对');
};

// Claim evidence source types shown as small tags (raw code kept only in `title`).
const EVIDENCE_TYPE_LABELS: Record<string, string> = {
  source_image: '原图依据',
  cutout: '抠图素材',
  stitched_review: '拼图核对',
  set_image: '套图',
  fission: '备用主图',
  video: '视频',
  supplier_url: '1688 页面依据',
  spec: '参数依据',
};

export const evidenceTypeLabel = (type: string): string => {
  const s = type.trim();
  if (!s) return '';
  const known = EVIDENCE_TYPE_LABELS[s.toLowerCase()];
  if (known) return known;
  if (/[\u4e00-\u9fa5]/.test(s)) return displayText(s, '其他依据');
  return '其他依据';
};

export const providerCategoryOrder = (key: string): number => {
  const idx = PROVIDER_CATEGORIES.findIndex((c) => c.key === key.toLowerCase());
  return idx === -1 ? PROVIDER_CATEGORIES.length : idx;
};

export const nextTick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
