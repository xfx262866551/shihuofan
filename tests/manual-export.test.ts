import { expect, test } from 'vitest';
import { evaluateProfit } from '../packages/core/src/index.js';
import {
  ManualExportAdapter, type AdapterContext, type ListingDraft, type PlatformAdapter,
} from '../packages/adapters/src/index.js';

const ctx: AdapterContext = {
  shopAccountId: 1, idempotencyKey: 'EXP-2026-12-27-0001', siteCodes: ['VN'], now: new Date('2026-12-27'),
};
const draft: ListingDraft = {
  productId: 8, evaluationId: 10, siteCode: 'VN', locale: 'vi', title: 'Đèn, "LED"', description: 'A\nB',
  categoryId: 'lamp', attributes: { z: 'trắng', a: { b: 1, a: 2 } },
  weightKg: 0.5, lengthCm: 10, widthCm: 10, heightCm: 10,
  skus: ['B', 'A'].map(skuCode => ({
    skuCode, specSignature: 'white|10cm', price: 200000, currency: 'VND', stock: 4,
    imagePaths: ['images/VN-main.jpg', 'images/VN-detail.jpg'],
  })),
};
const profit = evaluateProfit({
  currency: 'VND', salePrice: '200000', fxToCny: '0.00028', fxStatus: 'unverified',
  purchaseCny: '12.50', domesticShippingCny: '1.20',
  parcel: { weightSource: 'packed_measured', packedWeightKg: '0.5', lengthCm: '10', widthCm: '10', heightCm: '10' },
  rules: [
    { type: 'commission', id: '1', rate: '0.14', verifiedStatus: 'unverified' },
    { type: 'transaction_fee', id: '2', rate: '0.02', verifiedStatus: 'unverified' },
    { type: 'shipping_rate_card', id: '3', amountCny: '16.40', verifiedStatus: 'unverified' },
  ],
});
const evaluation = { productId: 8, evaluationId: 10, siteCode: 'VN', profit } as const;
const manual = new ManualExportAdapter(evaluation, () => [
  { ruleId: 1, ruleType: 'commission', currency: 'CNY', amountCny: 7.84, verifiedStatus: 'unverified' },
]);
const adapter: PlatformAdapter = manual;

test('附录 B 离店契约与 Phase 2 可选方法', async () => {
  expect(adapter.capabilities()).toMatchObject({
    platform: 'manual_export', contractVersion: 2, authMode: 'none', supportsApiPublish: false,
    supportsOrderPull: false, requiredSiteScopes: ['VN'],
  });
  expect(adapter.pullOrders).toBeUndefined();
  expect(adapter.lookupByIdempotency).toBeUndefined();
  expect(await adapter.authorize('', ctx)).toMatchObject({ expiresAt: null, scopes: ['VN'] });
  expect(await adapter.uploadImage(ctx, { mediaAssetId: 1, filePath: 'a.jpg', mime: 'image/jpeg', sha256: 'a'.repeat(64) }))
    .toEqual({ mediaAssetId: 1, platformMediaUri: null, provisional: true });
  expect(await adapter.queryRequiredAttributes(ctx, 'lamp')).toMatchObject({ provisional: true });
  expect(await adapter.calcPlatformFees(ctx, { ...draft, price: 200000, currency: 'VND', orderChannel: 'self_operated' }))
    .toMatchObject({ totalFeeCny: 7.84, warnings: ['fee_rule_unverified:1'] });
});

test('VN 上架包可重复导出，SKU 和属性输入顺序不改变文件字节', async () => {
  const pack = manual.exportPack(draft);
  const again = manual.exportPack({ ...draft, attributes: { a: { a: 2, b: 1 }, z: 'trắng' }, skus: [...draft.skus].reverse() });
  expect(again).toEqual(pack);
  expect(JSON.parse(pack['manifest.json'])).toMatchObject({
    siteCode: 'VN', locale: 'vi', currency: 'VND', evaluationId: 10, gateResult: 'warn',
    files: ['listing.csv', 'profit-sheet.csv'],
  });
  expect(pack['listing.csv']).toContain('VN,8,A,white|10cm,"Đèn, ""LED""","A\nB",lamp,200000,VND,4');
  expect(pack['profit-sheet.csv']).toContain('10,8,VND,200000,0.00028,56.0000000000,39.0600,16.9400,0.302500,warn');
  expect((await manual.publishProduct(ctx, draft))[0]?.data?.pack).toEqual(pack);
});

test('分站独立返回，失败不可重试', async () => {
  const results = await adapter.publishProduct({ ...ctx, siteCodes: ['TH', 'VN'] }, draft);
  expect(results).toMatchObject([
    { siteCode: 'TH', ok: false, error: { class: 'validation', retryable: false } },
    { siteCode: 'VN', ok: true },
  ]);
});

test('拦截 block、错配评估、错币种及非法尺寸', async () => {
  const blocked = new ManualExportAdapter({ ...evaluation, profit: { ...profit, gateResult: 'block' } });
  expect((await blocked.publishProduct(ctx, draft))[0]?.ok).toBe(false);
  for (const patch of [
    { evaluationId: 11 }, { locale: 'en' }, { lengthCm: 0 },
    { skus: draft.skus.map(s => ({ ...s, currency: 'USD' })) },
    { skus: draft.skus.map(s => ({ ...s, price: 190000 })) },
  ]) {
    expect((await adapter.publishProduct(ctx, { ...draft, ...patch }))[0]?.ok).toBe(false);
  }
});
test.each(['=', '+', '-', '@', '\t', '\r'])('CSV 公式前缀 %j 在引号转义前加单引号', prefix => {
  const listing = manual.exportPack({ ...draft, title: prefix + 'a,"b"' })['listing.csv'];
  expect(listing).toContain(`,"'${prefix}a,""b""",`);
});
test('过期 warn 携带硬拦截原因时拒绝导出', async () => {
  const unsafe = new ManualExportAdapter({ ...evaluation, profit: { ...profit, blockingReasons: ['low_margin'] } });
  expect((await unsafe.publishProduct(ctx, draft))[0]?.ok).toBe(false);
});
