import { expect, test } from 'vitest';
import { evaluateProfit, type FeeRule, type ProfitInput } from '../packages/core/src/index.js';

const rules: FeeRule[] = [
  { id: '1', type: 'commission', verifiedStatus: 'verified', rate: '0.14' },
  { id: '2', type: 'transaction_fee', verifiedStatus: 'verified', rate: '0.02' },
  { id: '3', type: 'shipping_rate_card', verifiedStatus: 'verified', amountCny: '18.40' },
];
const parcel = {
  weightSource: 'declared_x_buffer', declaredWeightKg: '0.18',
  lengthCm: '21', widthCm: '10', heightCm: '10',
} as const;
const evaluate = (overrides: Partial<ProfitInput> = {}) => evaluateProfit({
  currency: 'VND', salePrice: '200000', fxToCny: '0.0002800000', fxStatus: 'verified',
  purchaseCny: '12.50', domesticShippingCny: '1.20', parcel, rules, ...overrides,
});

test('PRD §3.3 算账与成本不退压测，30% 亏损只做风险提示不硬杀', () => {
  const result = evaluate({ rules: rules.map(r => ({ ...r, verifiedStatus: 'unverified' })) });
  expect(result).toMatchObject({
    revenueCny: '56.0000000000', landedCostCny: '41.0600', netProfitCny: '14.9400',
    netMarginRate: '0.266786', gateResult: 'warn', hardBlocked: false, businessTier: 'profit',
    blockingReasons: [], riskReasons: ['return_30_loss'],
    provisionalReasons: ['fee_rule_unverified:1', 'fee_rule_unverified:2', 'fee_rule_unverified:3'],
    hasUnverifiedRules: true,
    stressResults: [
      { percent: 10, netProfitCny: '9.3400' },
      { percent: 20, netProfitCny: '3.7400' },
      { percent: 30, netProfitCny: '-1.8600' },
    ],
    inputSnapshot: { parcel: { bufferFactor: '1.15', volumetricDivisor: 5000, weightRounding: 'ceil_100g' } },
  });
});

test.each([
  ['0.0002812345', '56.2469000000'],
  ['0.0002800001', '56.0000200000'],
  ['0.0002899999', '57.9999800000'],
])('VND 汇率保留十位小数 %s', (fxToCny, revenue) => {
  expect(evaluate({ fxToCny }).revenueCny).toBe(revenue);
});

test('折扣后计佣并允许第三币种固定费', () => {
  const result = evaluate({ merchantDiscount: '10000', rules: [...rules,
    { id: '4', type: 'fixed_fee_low_price', verifiedStatus: 'verified', amount: '0.35', fxToCny: '7.12' },
  ] });
  expect(result.revenueCny).toBe('53.2000000000');
  expect(result.fees[0]?.amountCny).toBe('7.4480');
  expect(result.fees[3]?.amountCny).toBe('2.4920');
});

test.each([
  ['none', '0.420'], ['ceil_100g', '0.500'], ['ceil_500g', '0.500'],
] as const)('体积重大于标重，%s', (weightRounding, chargeableWeightKg) => {
  expect(evaluate({ parcel: { ...parcel, weightRounding } })).toMatchObject({
    grossWeightKg: '0.207', volumetricWeightKg: '0.420', chargeableWeightKg,
  });
});

test('按自定义除数与标重缓冲后取大，进位计运费', () => {
  const result = evaluate({
    parcel: { ...parcel, volumetricDivisor: 6000, bufferFactor: '2.10' },
    rules: [...rules.slice(0, 2), { type: 'shipping_rate_card', id: '3', verifiedStatus: 'verified', amountCny: '1', perKgCny: '20' }],
  });
  expect(result).toMatchObject({ volumetricWeightKg: '0.350', grossWeightKg: '0.378', chargeableWeightKg: '0.400' });
  expect(result.fees[2]?.amountCny).toBe('9.0000');
});

test.each([['0.100', '0.500'], ['0.500', '0.500'], ['0.501', '0.600']])(
  '打包实重 %s 无缓冲，仍受体积重约束', (packedWeightKg, expected) => {
    expect(evaluate({ parcel: { ...parcel, weightSource: 'packed_measured', packedWeightKg } }).chargeableWeightKg).toBe(expected);
  });

test('低毛利本身只是经营档位提示，真亏损才硬拦截', () => {
  const result = evaluate({ purchaseCny: '30' });
  expect(result.gateResult).toBe('block');
  expect(result.blockingReasons).toEqual(['negative_profit']);
  expect(result.riskReasons).toEqual(expect.arrayContaining(['low_margin', 'return_30_loss']));
  expect(result.gateReasons).toContain('low_margin');
});

test('单条未核实，亏损仍须 block', () => {
  const result = evaluate({ purchaseCny: '99', rules: rules.map(r => r.id === '1' ? { ...r, verifiedStatus: 'unverified' } : r) });
  expect(result.gateResult).toBe('block');
  expect(result.hardBlocked).toBe(true);
  expect(result.blockingReasons).toEqual(['negative_profit']);
  expect(result.riskReasons).toEqual(expect.arrayContaining(['low_margin', 'return_30_loss']));
  expect(result.provisionalReasons).toContain('fee_rule_unverified:1');
  expect(result.gateReasons).toContain('fee_rule_unverified:1');
});

test.each([
  ['14.50', '0.231071', 'test', ['low_margin', 'return_30_loss'], '7.3400', '1.7400'],
  ['18.48', '0.160000', 'test', ['low_margin', 'return_30_loss'], '3.3600', '-2.2400'],
  ['22.4', '0.090000', 'traffic', ['low_margin', 'return_30_loss'], '-0.5600', '-6.1600'],
])('23.1%/16%/9% 样本走经营档位与退货风险提示，不被硬杀（purchase %s）',
  (purchaseCny, netMarginRate, businessTier, riskReasons, profit10, profit20) => {
    const result = evaluate({ purchaseCny });
    expect(result).toMatchObject({ gateResult: 'warn', hardBlocked: false, blockingReasons: [],
      netMarginRate, businessTier, riskReasons });
    expect(result.businessReasons).toEqual(['low_margin']);
    expect(result.returnRiskReasons).toEqual(['return_30_loss']);
    expect(result.stressResults).toEqual([
      { percent: 10, netProfitCny: profit10 },
      { percent: 20, netProfitCny: profit20 },
      { percent: 30, netProfitCny: expect.stringMatching(/^-/) },
    ]);
  });

test('minMarginRate 可配置，只影响经营档位提示不触发硬拦截', () => {
  const relaxed = evaluate({ purchaseCny: '14.50', minMarginRate: '0.20' });
  expect(relaxed).toMatchObject({ gateResult: 'warn', blockingReasons: [], businessReasons: [],
    returnRiskReasons: ['return_30_loss'], riskReasons: ['return_30_loss'], netMarginRate: '0.231071' });
  const strict = evaluate({ purchaseCny: '14.50', minMarginRate: '0.30' });
  expect(strict).toMatchObject({ gateResult: 'warn', hardBlocked: false, blockingReasons: [] });
  expect(strict.businessReasons).toEqual(['low_margin']);
});

test('基准利润为零也按真实亏损硬拦截', () => {
  const result = evaluate({ purchaseCny: '27.44' });
  expect(result).toMatchObject({ gateResult: 'block', hardBlocked: true, netProfitCny: '0.0000',
    blockingReasons: ['negative_profit'], hardBlockReasons: ['negative_profit'] });
});

test('未知价卡不按免费处理', () => {
  expect(evaluate({ rules: rules.map(r => r.type === 'shipping_rate_card'
    ? { ...r, amountCny: null, verifiedStatus: 'unverified' } : r) })).toMatchObject({ gateResult: 'block', netProfitCny: null });
});

test('规则缺失', () => expect(evaluate({ rules: [] }).gateResult).toBe('block'));
test('试算汇率', () => expect(evaluate({ salePrice: '400000', fxStatus: 'unverified' }).gateResult).toBe('warn'));
test('高毛利', () => expect(evaluate({ salePrice: '400000' }).gateResult).toBe('pass'));
test('30% 压测亏损', () => expect(evaluate().gateReasons).toEqual(['return_30_loss']));
test('SKU 低价护栏', () => expect(evaluate({ salePrice: '400000', skuMinPrice: '400001' }).gateReasons).toEqual(['below_sku_min']));
test('精确等于 30% 时不拦截', () => {
  expect(evaluate({ purchaseCny: '10.64', minMarginRate: '0.30' })).toMatchObject({ gateResult: 'pass', netMarginRate: '0.300000' });
});
test('非法除数', () => expect(() => evaluate({ parcel: { ...parcel, volumetricDivisor: 0 } })).toThrow());
test('折后价为零', () => expect(() => evaluate({ merchantDiscount: '200000' })).toThrow());
test('拒绝超过 numeric 精度的汇率', () => expect(() => evaluate({ fxToCny: '0.00028000001' })).toThrow());
test('有估算标重且无硬拦截时仅预警', () => {
  expect(evaluate({ salePrice: '400000', estimatedParcel: true })).toMatchObject({
    gateResult: 'warn', provisionalReasons: ['estimated_parcel'], blockingReasons: [],
  });
});
