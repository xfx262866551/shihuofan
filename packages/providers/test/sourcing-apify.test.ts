import dns from 'node:dns/promises';
import { afterEach, expect, test, vi } from 'vitest';
import { sample, SourcingProvider } from '../src/commerce.js';
import { ProviderError } from '../src/client.js';

const actor = 'https://api.apify.com/v2/acts/pro100chok~1688-scraper/run-sync-get-dataset-items';
const generic = 'https://api.apify.com/v2/acts/example/run-sync-get-dataset-items';
const flat = [1, 2, 3].map(id => ({ offerId: id, supplierName: 'Shop ' + id, price: id }));

function fixture(data: unknown, baseUrl = actor, extraConfig = {}, id = 'sourcing_apify') {
  type LookupAll = (host: string, options: { all: true }) => Promise<import('node:dns').LookupAddress[]>;
  vi.spyOn(dns as { lookup: LookupAll }, 'lookup').mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
  const fetch = vi.fn(async (_url: URL, _init: RequestInit) => Response.json(data));
  vi.stubGlobal('fetch', fetch);
  const client = new SourcingProvider({
    id, baseUrl, extraConfig, priority: 1, mode: 'live', enabled: true, model: '', secret: () => 'fixture-only',
  });
  const request = (i = 0) => fetch.mock.calls[i]![1];
  return { client, request, body: (i = 0) => JSON.parse(String(request(i).body)) };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('probe and live use the Chinese keyword for the relative sample cover', async () => {
  const { client, request, body } = fixture(flat);
  const item = sample();
  expect(await client.test()).toMatchObject({ ok: true, probeMode: 'non_billable', billable: false });
  expect(fetch).toHaveBeenCalledTimes(0);
  expect(await client.test({ confirmPaidProbe: true })).toMatchObject({ ok: true, probeMode: 'paid', billable: true });
  expect(request()).toMatchObject({ method: 'POST', headers: { Authorization: 'Bearer fixture-only' } });
  expect(body()).toEqual({ scrapeType: 'auto', inputs: ['双层厨房置物架'], maxItems: 10, maxItemsPerQuery: 10 });
  await client.call(item);
  expect(body(1)).toEqual({ scrapeType: 'auto', inputs: [item.titleZh], maxItems: 20, maxItemsPerQuery: 20 });
});

test.each(['https://localhost/image', 'https://127.0.0.1/image', 'http://img.example.org/a.jpg', 'https://192.168.1.1/a'])(
  'falls back to the original title for %s', async coverUrl => {
    const { client, body } = fixture(flat);
    const item = { ...sample(), titleZh: '', coverUrl };
    await client.call(item);
    expect(body()).toMatchObject({ scrapeType: 'auto', inputs: [item.title] });
  });

test.each([
  { url: actor, config: {} },
  { url: actor.replace('pro100chok~', 'PRO100CHOK/'), config: {} },
  { url: generic, config: { format: 'pro100chok' } },
])('uses image search for public HTTPS covers with $url', async ({ url, config }) => {
  const { client, body } = fixture(flat, url, config);
  const coverUrl = 'https://images.example.org/photo.png?size=400';
  await client.call({ ...sample(), coverUrl });
  expect(body()).toEqual({ scrapeType: 'image_search', inputs: [coverUrl], maxItems: 20, maxItemsPerQuery: 20 });
});

test('ranks product and image rows, preserves parcel data and trusts only 1688 detail links', async () => {
  const offerUrl = 'https://detail.1688.com/offer/12345.html?from=search';
  const parcel = { domesticShippingCny: '3.00', declaredWeightKg: '1', lengthCm: '30', widthCm: '20', heightCm: '10' };
  const { client } = fixture([
    { ...flat[0], type: 'review' }, { ...flat[1], type: 'supplier' },
    { type: 'product', supplier: { companyName: 'A' }, price: 10.5, offerUrl },
    { type: 'image_match', supplier: { name: 'B' }, item_id: 45, priceRanges: [{ price: ' ¥ 11.005 ' }],
      offerUrl: 'https://detail.1688.com.example.org/offer/45.html', ...parcel },
    { type: 'product', supplier: { shopName: 'C' }, id: '67', priceMin: ' 12 CNY ', min_price: 1 },
  ]);
  expect(await client.call(sample())).toMatchObject([
    { supplierName: 'A', offerId: '12345', unitPriceCny: '10.50', detailUrl: offerUrl, estimatedParcel: true,
      declaredWeightKg: '0.35', domesticShippingCny: '3.00', isPrimary: true },
    { supplierName: 'B', offerId: '45', unitPriceCny: '11.01', detailUrl: 'https://detail.1688.com/offer/45.html',
      estimatedParcel: false, ...parcel },
    { supplierName: 'C', offerId: '67', unitPriceCny: '12.00' },
  ]);
});

test('generic Apify keeps its flat request and supports wrapped legacy rows', async () => {
  const { client, body } = fixture({ data: { items: [
    flat[0], { companyName: 'B', item_id: '2', min_price: '2.10' },
    { shop_info: { shop_name: 'C' }, id: 3, unitPriceCny: '3.00' },
  ] } }, generic);
  const item = sample();
  const quotes = await client.call(item);
  expect(body()).toEqual({ imageUrl: item.coverUrl, keyword: item.title, maxItems: 20 });
  expect(quotes.map(q => q.unitPriceCny)).toEqual(['1.00', '2.10', '3.00']);
});

test.each([
  { data: [] }, { data: { unrelated: true } }, { data: flat.map(r => ({ ...r, type: 'review' })) },
  { data: flat.map(r => ({ ...r, offerId: 1 })) }, { data: flat.map(r => ({ ...r, supplierName: 'same' })) },
  { data: [...flat.slice(0, 2), ...[0, -1, '0.001', 'Infinity', '10000000000', '9999999999.999', '1-3', true]
    .map(price => ({ ...flat[2], price }))] },
])('rejects empty, unrelated or insufficient distinct offers (%#)', async ({ data }) => {
  const { client } = fixture(data);
  const result = client.call(sample());
  await expect(result).rejects.toBeInstanceOf(ProviderError);
  await expect(result).rejects.toMatchObject({ kind: 'invalid_response' });
  expect(await client.test({ confirmPaidProbe: true })).toMatchObject({ ok: false, message: '连接失败：返回数据格式异常' });
});

test.each([
  { id: 'sourcing_apify', config: {}, ms: 90_000 },
  { id: 'sourcing_apify', config: { timeoutMs: 60_000 }, ms: 60_000 },
  { id: 'sourcing_tmapi', config: {}, ms: 45_000 },
])('uses $ms ms for $id', async ({ id, config, ms }) => {
  const { client } = fixture(flat, generic, config, id);
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  await client.call(sample());
  expect(timeout).toHaveBeenCalledWith(ms);
});
