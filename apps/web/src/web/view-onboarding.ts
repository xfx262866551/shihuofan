// Onboarding guide: setup checklist card, 4-step flow bar, next-step CTAs and glossary modal.

import type { GlossaryEntryView, OnboardingStepView, OnboardingView, PageKey } from './types.js';
import { esc, displayText } from './format.js';
import { icon } from './icons.js';
import { normalizeOnboarding } from './normalize.js';
import { currentSite, canOperate, canVisit, canManageProviders, state } from './store.js';

const COLLAPSE_KEY = 'selection.web.onboarding.collapsed';

// Built-in fallback dictionary (used when the backend glossary is empty or unreachable).
export const DEFAULT_GLOSSARY: GlossaryEntryView[] = [
  { term: '演示模式', plain: '用示例商品练手，销量和报价都是假的，不能当成真实行情。' },
  { term: '估算值', plain: '还没拿到准确数字时先拿来算账的数，下单前要再核对一遍。' },
  { term: '计费重量', plain: '快递算运费时用的重量：实际打包重和体积重，哪个大就按哪个算钱。' },
  { term: '卖点依据', plain: '能证明商品描述属实的图片或资料，比如用尺子量尺寸的照片。' },
  { term: '省钱停机', plain: '花销到了你设的上限，系统会自动停下来，不会继续乱花钱。' },
  { term: '上架包', plain: '把商品资料、图片和利润表打成一个压缩包，下载后照着上架就行。' },
];

export const readOnboardingPref = (): boolean | null => {
  try {
    const raw = window.localStorage.getItem(COLLAPSE_KEY);
    if (raw === '1') return true;
    if (raw === '0') return false;
    return null;
  } catch {
    return null;
  }
};

export const writeOnboardingPref = (collapsed: boolean): void => {
  try {
    window.localStorage.setItem(COLLAPSE_KEY, collapsed ? '1' : '0');
  } catch {
    /* 记不住收起状态也不影响使用 */
  }
};

// ---------------------------------------------------------------------------
// 4-step flow bar (shown on providers / fees / monitor / products)
// ---------------------------------------------------------------------------

const FLOW_STEPS: Array<{ num: string; label: string; page: PageKey }> = [
  { num: '1', label: '连接服务', page: 'providers' },
  { num: '2', label: '核对费率', page: 'fees' },
  { num: '3', label: '自动选品', page: 'monitor' },
  { num: '4', label: '拍板导出', page: 'products' },
];

const FLOW_PAGES: PageKey[] = ['providers', 'fees', 'monitor', 'products'];

export const renderFlowBar = (page: PageKey): string => {
  if (!FLOW_PAGES.includes(page)) return '';
  const steps = FLOW_STEPS.filter(step => canVisit(step.page));
  const items = steps.map((step, index) => {
    const current = step.page === page;
    return '<li class="flow-item">' +
      '<button type="button" class="flow-step' + (current ? ' is-current' : '') + '" data-action="nav" data-page="' + step.page + '"' +
      (current ? ' aria-current="step"' : '') + '>' +
      '<span class="flow-num">' + (index + 1) + '</span>' +
      '<span class="flow-label">' + esc(canOperate() ? step.label : step.page === 'products' ? '查看商品' : step.page === 'monitor' ? '选品记录' : '查看费率') + '</span>' +
      '</button></li>';
  }).join('');
  return '<nav class="flow-bar" aria-label="选品步骤">' +
    '<ol class="flow-steps">' + items + '</ol></nav>';
};

// ---------------------------------------------------------------------------
// Next-step hint banners / buttons
// ---------------------------------------------------------------------------

export const renderNextBanner = (label: string, page: PageKey): string =>
  !canVisit(page) ? '' :
  '<div class="next-hint" role="status">' +
  '<span class="next-hint-ic">' + icon('arrowRight') + '</span>' +
  '<button type="button" class="btn btn-primary btn-sm next-hint-btn" data-action="nav" data-page="' + page + '">' + esc(label) + '</button>' +
  '</div>';

export const renderNextCta = (label: string, page: PageKey): string =>
  !canVisit(page) ? '' :
  '<button type="button" class="btn btn-primary next-cta-btn" data-action="nav" data-page="' + page + '">' + esc(label) + '</button>';

// ---------------------------------------------------------------------------
// Checklist view model (backend data, or a local fallback when unavailable)
// ---------------------------------------------------------------------------

const ROUTE_PAGES: PageKey[] = ['monitor', 'products', 'providers', 'budget', 'fees'];

export const routeToPage = (route: string): PageKey => {
  const raw = route.replace(/^#\/?/, '').split(/[?/]/)[0]?.toLowerCase() ?? '';
  return ROUTE_PAGES.find((page) => page === raw) ?? 'monitor';
};

const localOnboarding = (): OnboardingView => {
  const providers = (Array.isArray(state.providers.items) ? state.providers.items : [])
    .filter(p => p && p.id !== 'tiktok_vn_shop');
  const live = providers.filter(p => p?.enabled === true && p.mode === 'live');
  const liveAccounts = live.filter(p => p.hasApiKey === true).length;
  const liveTools = live.length;
  const fees = (Array.isArray(state.fees.items) ? state.fees.items : [])
    .filter(f => f?.platform === 'tiktok_shop' && f.siteCode === state.activeSite &&
      f.listingTier === 'non_mall' && !f.categoryScope?.trim());
  const feesVerifiedCount = fees.filter((f) => f?.verifiedStatus === 'verified').length;
  const feesDone = fees.length > 0 && feesVerifiedCount === fees.length;
  const runs = Array.isArray(state.runs.items) ? state.runs.items : [];
  const products = Array.isArray(state.products.items) ? state.products.items : [];
  const completedRuns = runs.filter((r) => /^(done|completed?|success(ful)?|succeeded)$/i.test(r?.status)).length;
  const approved = products.filter((p) => p?.statusRaw === 'approved').length;
  const secure = state.providers.masterKeyConfigured === true;
  const steps: OnboardingStepView[] = [
    {
      key: 'security', order: 1, title: '确认加密保护', targetRoute: '#/providers',
      description: '先打开加密保护，才能安全保存外部工具的授权码。',
      status: secure ? 'done' : 'pending', progressText: secure ? '已开启安全加密' : '尚未开启安全加密',
      actionLabel: '查看设置', requiredNow: true,
    },
    {
      key: 'accounts', order: 2, title: '连接外部工具', targetRoute: '#/providers',
      description: '填好正式账号后，对应的工具就能用真实数据帮你选品。',
      status: liveAccounts > 0 ? 'done' : 'pending',
      progressText: '已填好 ' + liveAccounts + ' 个正式账号，' + liveTools + ' / ' + providers.length + ' 个工具使用正式模式',
      actionLabel: liveAccounts > 0 ? '查看账号' : '去填账号', requiredNow: true,
    },
    {
      key: 'fees', order: 3, title: '核实平台费率与运费', targetRoute: '#/fees',
      description: '核对' + currentSite().name + '的佣金、交易手续费和运费，才能算清卖一件能赚多少。',
      status: feesDone ? 'done' : 'pending',
      progressText: feesVerifiedCount + ' / ' + fees.length + ' 条已核实',
      actionLabel: feesDone ? '查看费率' : '去填费率', requiredNow: true,
    },
    {
      key: 'first_run', order: 4, title: '完成第一次自动选品', targetRoute: '#/monitor',
      description: '让系统找商品、比进货价、算利润，先用演示数据也能试一遍。',
      status: completedRuns > 0 ? 'done' : 'pending', progressText: '已完成 ' + completedRuns + ' 轮选品',
      actionLabel: completedRuns > 0 ? '查看选品结果' : '开始自动选品', requiredNow: true,
    },
    {
      key: 'review_export', order: 5, title: '确认首个可导出商品', targetRoute: '#/products',
      description: '核对利润、图片和卖点，确认合适后就能下载上架资料。',
      status: approved > 0 ? 'done' : 'pending', progressText: '已有 ' + products.length + ' 个商品，' + approved + ' 个已确认可导出',
      actionLabel: approved > 0 ? '去导出' : '去挑商品', requiredNow: true,
    },
    {
      key: 'shop_auth', order: 6, title: '绑定' + currentSite().name + '店铺（开店后再做）', targetRoute: '#/providers',
      description: '开店后再授权系统连接你的店铺，现在就可以选品和导出资料。',
      status: 'optional', progressText: '尚未绑定' + currentSite().name + '店铺',
      actionLabel: '等开店再绑', requiredNow: false,
    },
  ];
  const required = steps.filter((s) => s.requiredNow);
  const completedCount = required.filter((s) => s.status === 'done').length;
  const totalCount = required.length;
  const mode = providers.length === 0 || liveTools === 0 ? 'demo' : liveTools === providers.length ? 'live' : 'partial_live';
  return {
    completedCount,
    totalCount,
    percent: totalCount > 0 ? Math.round((completedCount * 100) / totalCount) : 0,
    mode,
    recommendedStepKey: required.find((s) => s.status !== 'done')?.key ?? null,
    steps,
    glossary: DEFAULT_GLOSSARY,
  };
};

export const onboardingView = (): OnboardingView | null => {
  // Rebuild counts from validated steps even for stale/malformed cached responses.
  if (state.onboarding.data) {
    const view = normalizeOnboarding(state.onboarding.data);
    if (view) return view;
  }
  if (!state.onboarding.loaded || state.connection === 'offline') return null;
  return localOnboarding();
};

const stepTag = (step: OnboardingStepView, recommended: boolean): string => {
  if (step.status === 'done') return '<span class="badge badge-ok">' + icon('check') + ' 已完成</span>';
  if (!step.requiredNow || step.status === 'optional') return '<span class="tag tag-ghost">开店后再做</span>';
  if (recommended) return '<span class="badge badge-brand">' + icon('sparkles') + ' 建议先做这步</span>';
  return '<span class="badge badge-neutral">待完成</span>';
};

const plain = (text: string): string => displayText(text.replace(/TikTok( Shop)?/gi,'短视频平台').replace(/\bAI\b/g,'智能工具'), '请查看详情').replaceAll('登录凭证', '授权码').replaceAll('已配置', '已填好').replaceAll('跑通', '完成');

const renderStep = (step: OnboardingStepView, view: OnboardingView): string => {
  const done = step.status === 'done';
  const optional = !step.requiredNow || step.status === 'optional';
  const recommended = step.requiredNow && !done && view.recommendedStepKey === step.key;
  const cls = 'onboard-step' + (done ? ' is-done' : '') + (recommended ? ' is-recommended' : '') + (optional ? ' is-optional' : '');
  const num = done ? icon('check') : esc(String(step.order));
  const btnCls = recommended ? 'btn btn-primary btn-sm' : 'btn btn-ghost btn-sm';
  return [
    '<li class="' + cls + '">',
    '<span class="onboard-step-num">' + num + '</span>',
    '<div class="onboard-step-body">',
    '<div class="onboard-step-top"><b>' + esc(plain(step.title)) + '</b>' + stepTag(step, recommended) + '</div>',
    step.description ? '<p class="onboard-step-desc">' + esc(plain(step.description)) + '</p>' : '',
    step.progressText ? '<p class="onboard-step-progress">' + icon('info') + '<span>' + esc(plain(step.progressText)) + '</span></p>' : '',
    '</div>',
    '<button type="button" class="' + btnCls + ' onboard-step-btn" data-action="nav" data-page="' + routeToPage(step.targetRoute) + '">' + esc(plain(step.actionLabel)) + '</button>',
    '</li>',
  ].join('');
};

export const renderOnboardingCard = (): string => {
  if (!canManageProviders()) return '';
  const view = onboardingView();
  if (!view || view.steps.length === 0) return '';
  const total = view.totalCount > 0 ? view.totalCount : view.steps.filter((s) => s.requiredNow).length;
  const completed = view.completedCount;
  const allDone = total > 0 && completed >= total;
  const collapsed = state.onboarding.pref ?? true;
  const next = view.steps.find(s => s.key === view.recommendedStepKey);
  const pct = Math.max(0, Math.min(100, view.percent));
  if (collapsed) {
    return `<section class="onboard-bar">
      ${icon('guide')}<b>新手引导</b><span>${completed} / ${total}</span>
      <div class="onboard-progress"><span style="width:${pct}%"></span></div>
      ${next ? `<button class="onboard-next" data-action="nav" data-page="${routeToPage(next.targetRoute)}">下一步，${esc(plain(next.title))}${icon('chevron-right')}</button>` : ''}
      <button class="onboard-toggle" data-action="toggle-onboarding" aria-expanded="false">展开清单 ${icon('chevron-down')}</button>
    </section>`;
  }
  const required = view.steps.filter((s) => s.requiredNow);
  const optional = view.steps.filter((s) => !s.requiredNow);
  const stepsHtml = required.map((s) => renderStep(s, view)).join('') + optional.map((s) => renderStep(s, view)).join('');
  return [
    '<section class="card onboard-card" aria-label="新手通关清单">',
    '<div class="onboard-head">',
    '<div class="onboard-head-main">',
    '<div class="onboard-kicker">' + icon('sparkles') + ' 新手引导</div>',
    '<h2>已完成 ' + completed + ' / ' + total + ' 步</h2>',
    '<div class="onboard-progress-row"><div class="onboard-progress"><span style="width:' + pct.toFixed(0) + '%"></span></div>' +
      '<span class="onboard-pct num">' + pct + '%</span></div>',
    allDone ? '<p class="onboard-done-line">' + icon('check-circle') + ' 必做步骤都做完了，绑定店铺等开店后再做。</p>' : '',
    '</div>',
    '<button type="button" class="btn btn-ghost btn-sm onboard-toggle" data-action="toggle-onboarding" aria-expanded="true">' + icon('chevron-down') + ' 收起</button>',
    '</div>',
    '<ol class="onboard-steps">' + stepsHtml + '</ol>',
    '</section>',
  ].join('');
};

// ---------------------------------------------------------------------------
// Glossary modal (选品词典)
// ---------------------------------------------------------------------------

export const glossaryEntries = (): GlossaryEntryView[] => {
  const fromApi = onboardingView()?.glossary ?? [];
  return fromApi.length > 0 ? fromApi : DEFAULT_GLOSSARY;
};

export const renderGlossaryModal = (): string => {
  const entries = glossaryEntries();
  const rows = entries.map((entry) =>
    '<div class="glossary-row"><dt>' + esc(plain(entry.term)) + '</dt><dd>' + esc(plain(entry.plain)) + '</dd></div>',
  ).join('');
  return [
    '<div class="modal-layer">',
    '<div class="modal-overlay" data-action="close-modal"></div>',
    '<div class="modal modal-glossary" role="dialog" aria-modal="true" aria-label="选品词典">',
    '<div class="modal-head"><h2>' + icon('info') + ' 选品词典</h2>',
    '<button type="button" class="icon-btn" data-action="close-modal" data-focus-key="modal-close" aria-label="关闭">' + icon('x') + '</button></div>',
    '<div class="modal-body">',
    '<p class="modal-desc">常用说法和核对方法。</p>',
    '<dl class="glossary-list">' + rows + '</dl>',
    '<div class="modal-actions"><button type="button" class="btn btn-primary" data-action="close-modal">知道了</button></div>',
    '</div>',
    '</div>',
    '</div>',
  ].join('');
};
