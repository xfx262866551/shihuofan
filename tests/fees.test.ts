import { afterAll, beforeAll, expect, test } from 'vitest';
import { createApi } from '../apps/api/src/index.js';
import { evaluateProfit } from '../packages/core/src/index.js';
import { openDatabase, pipelineStore } from '../packages/db/src/index.js';
import { listenLoopback } from './support/listen.js';

let store: Awaited<ReturnType<typeof openDatabase>>;
let api: ReturnType<typeof createApi>;
let base: string;
beforeAll(async () => {
  store = await openDatabase('memory://');
  api = createApi(store);
  const port = await listenLoopback(api.server);
  base = 'http://127.0.0.1:' + port + '/api/fees';
}, 30000);
afterAll(async () => { await api?.close(); });
async function request(path = '', method = 'GET', body?: unknown, status = 200) {
  const res = await fetch(base + path, { method, body: JSON.stringify(body) });
  const data = await res.json();
  expect(res.status, JSON.stringify(data)).toBe(status);
  return data;
}

const rule = { platform: 'tiktok_shop', siteCode: 'TH', ruleType: 'commission', rate: '0.12',
  listingTier: 'non_mall', effectiveFrom: '2026-01-01', effectiveTo: '2026-12-31' };
test('新增、编辑、筛选和费率精度，拒绝日期与克重闭区间重叠', async () => {
  const { item } = await request('', 'POST', rule, 201);
  expect(item).toMatchObject({ verifiedStatus: 'unverified', rate: '0.120000' });
  const path = '/' + item.id;
  const update = { verifiedStatus: 'verified', rate: '0.130001', sourceNote: 'test' };
  expect((await request(path, 'PUT', update)).item).toMatchObject(update);
  const { items, fxRates } = await request('?platform=tiktok_shop&siteCode=TH');
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject(update);
  expect(fxRates[0]).toMatchObject({ rate: '0.0002800000', baseCurrency: 'VND' });
  expect((await request('?platform=manual_export&siteCode=TH')).items).toEqual([]);
  const overlap = await request('', 'POST', { ...rule, effectiveFrom: rule.effectiveTo }, 409);
  expect(overlap.error).toBe('有效日期或重量区间与现有规则重叠');
  const next = { ...rule, effectiveFrom: '2027-01-01', effectiveTo: null, weightBandMaxG: 500 };
  await request('', 'POST', next, 201);
  await request('', 'POST', { ...next, weightBandMinG: 500, weightBandMaxG: null }, 409);
  await request('', 'POST', { ...next, weightBandMinG: 501, weightBandMaxG: null }, 201);
  await request(path, 'PUT', { effectiveTo: null }, 409);
  await request('/99999', 'PUT', update, 404);
  for (const patch of [{ rate: 1.1 }, { rate: 0.0000001 }, { rate: null }, { effectiveFrom: '2026-02-29' },
    { verifiedStatus: 'ok' }, { fixedAmount: -1 }, { weightBandMaxG: 1, weightBandMinG: 2 }, { internal: 1 }]) {
    await request(path, 'PUT', patch, 400);
  }
  const freight = (await request('?siteCode=VN')).items.find((i: typeof rule) => i.ruleType === 'shipping_rate_card');
  await request('/' + freight.id, 'PUT', { fixedAmount: 5, verifiedStatus: 'verified' });
  expect(await pipelineStore(store).rules()).toContainEqual(expect.objectContaining({
    type: 'shipping_rate_card', verifiedStatus: 'verified', amountCny: '5.0000',
  }));
});

test('CSV 报告物理行号、异常引号、非法数字、列数和重叠，后续合法行照常导入', async () => {
  const header = 'platform,site_code,rule_type,category_scope,listing_tier,rate,fixed_amount,threshold_amount,currency,weight_band_min_g,weight_band_max_g,effective_from,effective_to,verified_status,source_note';
  const line = 'tiktok_shop,VN,fx_loss,,non_mall,0.02,,,,,,2026-01-01,,verified,';
  const csv = '\uFEFF' + [header, line + '"Một, ""hai""', 'ba"', line.replace('0.02', 'abc'), line,
    line + 'bad"quote', 'too,few', line.replace('VN','SG'), line + '"open'].join('\r\n');
  const data = await request('/import', 'POST', { csv, updatedBy: 'operator' });
  expect(data).toMatchObject({ imported: 2, skipped: 5 });
  expect(data.items[0]).toMatchObject({ sourceNote: 'Một, "hai"\nba', updatedBy: 'operator', rate: '0.020000' });
  expect(data.errors.map((e: {row: number}) => e.row)).toEqual([4,5,6,7,9]);
  expect(data.errors[1].message).toBe('已存在相同的费率规则，请直接修改原记录');
  expect(data.items[1].siteCode).toBe('SG');
  await request('/import', 'POST', { csv: 'wrong,header\n' + line }, 400);
});

test('比例类规则仍限 0–1；运费表要求 CNY/non_mall，perKgCny 16 按 0.5kg=8 元计算', async () => {
  await request('', 'POST', { platform: 'tiktok_shop', siteCode: 'VN', ruleType: 'commission', rate: '1.2',
    listingTier: 'non_mall', effectiveFrom: '2026-05-01' }, 400);
  await request('', 'POST', { platform: 'tiktok_shop', siteCode: 'VN', ruleType: 'shipping_rate_card',
    currency: 'VND', fixedAmount: '30000', effectiveFrom: '2026-02-01', weightBandMinG: 1, weightBandMaxG: 1000 }, 400);
  await request('', 'POST', { platform: 'tiktok_shop', siteCode: 'VN', ruleType: 'shipping_rate_card',
    currency: 'CNY', perKgCny: '-1', effectiveFrom: '2026-02-01', weightBandMinG: 1, weightBandMaxG: 1000 }, 400);
  await store.pg.exec(`UPDATE fee_rules SET weight_band_max_g=0
    WHERE platform='tiktok_shop' AND site_code='VN' AND rule_type='shipping_rate_card'
      AND listing_tier='non_mall' AND weight_band_min_g IS NULL AND weight_band_max_g IS NULL`);
  const { item: freight } = await request('', 'POST', { platform: 'tiktok_shop', siteCode: 'VN',
    ruleType: 'shipping_rate_card', currency: 'CNY', perKgCny: '16', verifiedStatus: 'verified',
    effectiveFrom: '2026-02-01', weightBandMinG: 1, weightBandMaxG: 1000 }, 201);
  expect(freight).toMatchObject({ listingTier: 'non_mall', currency: 'CNY', fixedAmount: null,
    params: { perKgCny: '16' } });
  const { item: alias } = await request('', 'POST', { platform: 'tiktok_shop', siteCode: 'VN',
    ruleType: 'shipping_rate_card', currency: 'CNY', effectiveFrom: '2026-02-02', weightBandMinG: 2001,
    weightBandMaxG: 3000, params: { per_kg_cny: '18.5' } }, 201);
  expect(alias).toMatchObject({ listingTier: 'non_mall', params: { perKgCny: '18.5' } });
  const updated = (await request('/' + alias.id, 'PUT', { fixedAmount: '2', perKgCny: '19.5' })).item;
  expect(updated).toMatchObject({ fixedAmount: '2.0000', params: { perKgCny: '19.5' } });
  const kept = (await request('/' + alias.id, 'PUT', { fixedAmount: '3' })).item;
  expect(kept).toMatchObject({ fixedAmount: '3.0000', params: { perKgCny: '19.5' } });
  const rules = await pipelineStore(store).rules();
  const shipping = rules.find(rule => rule.id === String(freight.id));
  expect(shipping).toMatchObject({ type: 'shipping_rate_card', amountCny: null, perKgCny: '16' });
  const result = evaluateProfit({
    currency: 'VND', salePrice: '200000', fxToCny: '0.00028', fxStatus: 'verified',
    purchaseCny: '12.5', domesticShippingCny: '1.2',
    parcel: { weightSource: 'packed_measured', packedWeightKg: '0.5', lengthCm: '10', widthCm: '10', heightCm: '1', weightRounding: 'none' },
    rules: [
      { id: 'c', type: 'commission', rate: '0.14', verifiedStatus: 'verified' },
      { id: 't', type: 'transaction_fee', rate: '0.02', verifiedStatus: 'verified' },
      shipping!,
    ],
  });
  expect(result).toMatchObject({ chargeableWeightKg: '0.500', crossBorderShippingCny: '8.0000' });
});
