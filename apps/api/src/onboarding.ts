import { getSiteConfig } from '@selection/core';
import { onboardingCounts, type Database } from '@selection/db';

interface Step {
  key: 'security' | 'accounts' | 'fees' | 'first_run' | 'review_export' | 'shop_auth';
  title: string;
  description: string;
  status: 'done' | 'pending' | 'optional';
  progressText: string;
  actionLabel: string;
  targetRoute: '#/providers' | '#/fees' | '#/monitor' | '#/products' | '#/budget';
}

const glossary = [
  { term: '演示模式', plain: '用示例商品练习选品，销量和报价不能当作真实行情。' },
  { term: '估算值', plain: '还没拿到准确数字时先用来算账的数，下单前要再核对。' },
  { term: '平台佣金', plain: '每卖出一件商品，平台按一定比例收取的钱。' },
  { term: '计费重量', plain: '快递算运费时用的重量，包裹越占地方，计费重量可能越大。' },
  { term: '卖点依据', plain: '能证明商品描述属实的图片或资料，比如用尺子量尺寸的照片。' },
  { term: '省钱停机', plain: '预算不够时，系统会暂停需要花钱的操作，避免超支。' },
  { term: '导出上架包', plain: '把商品资料、图片和利润表打包下载，之后还要自己到店铺上架。' },
];

export async function onboarding(store: Database, siteCode = 'VN') {
  const site = getSiteConfig(siteCode);
  const shortName = site.name.replace(/站$/, '');
  const c = await onboardingCounts(store, site.code);
  const secure = store.vault.masterKeyConfigured;
  // Mode describes enabled tools. The public exchange-rate service needs no account.
  const mode = !c.live_tools ? 'demo' : c.live_tools === c.tools ? 'live' : 'partial_live';
  const feesDone = c.has_core_fees && c.fees === c.verified;
  const missingFees: string[] = [];
  if (!c.has_commission) missingFees.push('平台佣金');
  if (!c.has_transaction_fee) missingFees.push('交易手续费');
  if (!c.shipping_ready) {
    missingFees.push(c.shipping_invalid ? '跨境运费表（须为 CNY 且填写固定运费或每公斤单价）' : '跨境运费表');
  }
  const checklist: Step[] = [
    {
      key: 'security', title: '确认加密保护', targetRoute: '#/providers',
      description: '先打开加密保护，才能安全保存外部工具的登录凭证。',
      status: secure ? 'done' : 'pending', progressText: secure ? '已开启安全加密' : '尚未开启安全加密',
      actionLabel: '查看设置',
    },
    {
      key: 'accounts', title: '连接外部工具', targetRoute: '#/providers',
      description: '填好正式账号后，对应的工具就能用真实数据帮你选品。',
      status: c.live_accounts ? 'done' : 'pending',
      progressText: `已配置 ${c.live_accounts} 个正式账号，${c.live_tools} / ${c.tools} 个工具使用正式模式`,
      actionLabel: c.live_accounts ? '查看账号' : '去填账号',
    },
    {
      key: 'fees', title: '核实平台费率与运费', targetRoute: '#/fees',
      description: '核对' + site.name + '的佣金、交易手续费和运费，才能算清卖一件能赚多少。',
      status: feesDone ? 'done' : 'pending',
      progressText: `${c.verified} / ${c.fees} 条已核实` + (missingFees.length ? '，还缺' + missingFees.join('、') : ''),
      actionLabel: feesDone ? '查看费率' : '去填费率',
    },
    {
      key: 'first_run', title: '跑通第一次自动选品', targetRoute: '#/monitor',
      description: '让系统找商品、比进货价、算利润，先用演示数据也能试一遍。',
      status: c.completed_runs ? 'done' : 'pending', progressText: `已完成 ${c.completed_runs} 轮选品`,
      actionLabel: c.completed_runs ? '查看选品结果' : '开始自动选品',
    },
    {
      key: 'review_export', title: '确认首个可导出商品', targetRoute: '#/products',
      description: '核对利润、图片和卖点，确认合适后自行下载上架资料；审批通过不等于已经导出。',
      status: c.approved ? 'done' : 'pending', progressText: `已有 ${c.products} 个商品，${c.approved} 个已审批通过（可导出）`,
      actionLabel: c.approved ? '去导出' : '去挑商品',
    },
    {
      key: 'shop_auth', title: c.shop_bound ? '绑定' + shortName + '店铺' : '绑定' + shortName + '店铺（开店后再做）', targetRoute: '#/providers',
      description: '开店后再授权系统连接你的店铺，现在就可以选品和导出资料。',
      status: c.shop_bound ? 'done' : 'optional', progressText: c.shop_bound ? '已绑定' + shortName + '店铺' : '尚未绑定' + shortName + '店铺',
      actionLabel: c.shop_bound ? '查看设置' : '等开店再绑',
    },
  ];
  const steps = checklist.map((step, index) => ({ ...step, order: index + 1, requiredNow: step.key !== 'shop_auth' }));
  const required = steps.filter(step => step.requiredNow);
  const completedCount = required.filter(step => step.status === 'done').length;
  const totalCount = required.length;
  return {
    completedCount, totalCount, percent: Math.round(completedCount * 100 / totalCount), mode,
    recommendedStepKey: required.find(step => step.status !== 'done')?.key ?? null,
    steps, glossary,
  };
}
