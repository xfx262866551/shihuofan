import dns from 'node:dns/promises';
import https from 'node:https';
import { request, createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test, expect, vi } from 'vitest';
import { listenLoopback } from './support/listen.js';
import { backendMessage, operatorText, safeUrl } from '../apps/web/src/web/format.js';
import { normalizeClaims, normalizeProductDetail } from '../apps/web/src/web/normalize.js';
import { state } from '../apps/web/src/web/store.js';
import { renderDetailDrawer } from '../apps/web/src/web/view-detail.js';
import { productCapabilitiesFor } from '../apps/api/src/server.js';
import { createVault, maskSecret, OutboundUrlError, parseOutboundUrl, pinnedDispatcher, readBoundedBody, validateOutboundUrl } from '../packages/core/src/index.js';
import { EmbeddingProvider, FeishuWebhookProvider, FxProvider, GeneratedAssets, ImageGenProvider, MattingProvider,
  OpenAICompatLLMProvider, SelectionProvider, SelectionProviders, SourcingProvider, SourcingProviders,
  composeGridCollage, composeWhiteBgAndOverlay, ProviderError, sample, type ProviderConfig } from '../packages/providers/src/index.js';

test('卖点链接只允许 HTTPS 或安全的本地图片路径', () => {
  expect(safeUrl('//evil.example/p.png')).toBe('');
  const urls = ['//evil.example/x', 'http://example.org/a', 'data:image/svg+xml,x', 'blob:x',
    '/api/users', '/api/assets/../x.png', '/api/assets/a.png', '/api/mock-assets/vn-1.svg', 'https://example.org/a'];
  expect(normalizeClaims({ claimEvidence: urls.map(evidence_url => ({ claim: '卖点', evidence_url })) })
    .map(item => item.sourceUrl)).toEqual(['','','','','','', ...urls.slice(6)]);
});

test('保留中文错误与时效摘要，隐藏机器码', () => {
  for (const message of ['请填写供应商名称', '请使用 HTTPS 导入 1688 CSV', 'TikTok Shop 售价用 VND，成本用 CNY', '满足东南亚 48 小时直邮时效']) {
    expect(backendMessage({ error: message })).toBe(message);
    expect(operatorText(message)).toBe(message);
  }
  expect(backendMessage({ error: 'invalid_url' })).toBe('');
  expect(operatorText('失败 invalid_url')).toBe('');
});

test('可编辑状态显示四个必填报价字段和重算入口，其余状态隐藏', () => {
  const { auth, detail } = state;
  try {
    state.auth = { authRequired: true, initialized: true,
      capabilities: { canManageProviders: false, canManageUsers: false, canOverrideCrossShop: false,
        canExport: true, canPublish: true, canEditQuote: true, canApproveMedia: true,
        canArchive: true, canViewAuditLogs: false },
      user: { id: 1, role: 'operator', displayName: '店员', username: 'test', mustChangePassword: false } };
    const allowed = ['discovered','sourced','rule_rejected','evaluated','ready'];
    for (const status of [...allowed,'approved','rejected','compliance_blocked','visual_duped','archived']) {
      state.detail = { ...detail, open: true, data: normalizeProductDetail({
        id: 1, title: '商品', status,
        capabilities: productCapabilitiesFor('operator', {
          status, dataEnvironment: 'live', gateResult: 'pass', exportBlockers: [],
        }),
      }) };
      const html = renderDetailDrawer();
      expect(html.includes('data-action="evaluate-product"')).toBe(allowed.includes(status));
      expect(html.includes('data-form="manual-quote"')).toBe(allowed.includes(status));
      if (!allowed.includes(status)) continue;
      const visible = html.split('data-form="manual-quote"')[1]!.split('<details')[0]!;
      for (const field of ['offer','supplierName','unitPriceCny','declaredWeightKg']) {
        expect(visible).toMatch(new RegExp('name="' + field + '"[^>]*required'));
      }
    }
  } finally { state.auth = auth; state.detail = detail; }
});

test('AES-256-GCM uses fresh IVs, authenticates provider identity and rejects tampering', () => {
  expect(() => createVault('').encrypt('secret', 'llm')).toThrow('请先设置 APP_MASTER_KEY 环境变量');
  const raw = randomBytes(32).toString('base64');
  const vault = createVault(raw);
  const key = randomBytes(24).toString('hex');
  const encrypted = vault.encrypt(key, 'llm');
  expect(vault.masterKeyConfigured).toBe(true);
  expect(createVault('').masterKeyConfigured).toBe(false);
  expect(createVault(raw).decrypt(encrypted, 'llm')).toBe(key);
  expect(vault.encrypt(key, 'llm')).not.toBe(encrypted);
  expect(() => vault.decrypt(encrypted, 'other')).toThrow();
  expect(() => vault.decrypt(encrypted + 'AA', 'llm')).toThrow();
  expect(() => createVault('').decrypt(encrypted, 'llm')).toThrow();
  expect(() => createVault('short')).toThrow();
  expect(maskSecret(key)).toBe('••••' + key.slice(-4));
  expect(maskSecret('abc')).not.toContain('abc');
});

test('live HTTP, fallback chain, structured errors, timeout, disabled and sandbox are isolated', async () => {
  const dir = await mkdtemp(resolve('tests', '.provider-images-'));
  const assets = new GeneratedAssets(dir);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const seen: string[] = [];
  const secret = randomBytes(24).toString('hex');
  const server = createServer(async (req, res) => {
    const path = req.url!.split('?')[0]!;
    seen.push(path);
    let body = '';
    for await (const chunk of req) body += chunk;
    const data = body ? JSON.parse(body) : {};
    const json = (value: unknown) => res.end(JSON.stringify(value));
    if (path === '/redirect') {
      res.writeHead(302, { location: '/fx' });
      return res.end();
    }
    if (path === '/timeout') return;
    if (path === '/main.png') {
      expect(req.headers.authorization).toBeUndefined();
      return res.end(png);
    }
    if (path === '/fx') return json({ base_code: 'VND', rates: { CNY: 0.0002812738 } });
    if (path.startsWith('/hook/')) return json({ code: data.msg_type === 'text' ? 0 : 1 });
    if (path.includes('tmapi') || path.includes('/1688/search')) {
      res.statusCode = req.headers.apikey === secret ? 429 : 403;
      return json({ secret });
    }
    if (req.headers.authorization !== 'Bearer ' + secret) { res.statusCode = 403; return json({ secret }); }
    if (path === '/echo') return json({ items: [sample()] });
    if (path === '/apify') return json([5, 3, 7, 1].map(i => ({ supplierName: 'Shop' + i, offerId: String(i), price: i })));
    if (path === '/v1/chat/completions') return json({ choices: [{ message: { content: '{"safe":true}' } }] });
    if (path === '/v1/embeddings') return json({ data: [{ embedding: Array(768).fill(0.25) }] });
    if (path === '/v1/images/generations') return json({ data: [{ url: 'https://example.org/main.png' }] });
    if (path === '/matting') return json({ url: 'https://example.org/cutout.png' });
    res.statusCode = 503;
    json({ error: secret });
  });
  const port = await listenLoopback(server);
  const base = 'https://api.example.org';
  const lookup = vi.spyOn(dns as { lookup: (host: string, options: { all: true }) => Promise<import('node:dns').LookupAddress[]> }, 'lookup').mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
  // Only the test transport reaches the loopback fixture. Production URL checks remain active.
  const transport = vi.spyOn(https, 'request').mockImplementation(((options: https.RequestOptions, cb: (res: import('node:http').IncomingMessage) => void) => {
    expect(options.servername).toBe(options.path === '/main.png' ? 'example.org' : 'api.example.org');
    expect(options.hostname).toBe('8.8.8.8');
    return request({ method: options.method, headers: options.headers, path: options.path,
      hostname: '127.0.0.1', port }, cb);
  }) as typeof https.request);
  const config = (id: string, path: string, priority = 1): ProviderConfig => ({
    id, mode: 'live', enabled: true, priority, model: 'sandbox', baseUrl: base + path, extraConfig: {}, secret: () => secret,
  });
  try {
    const first = new SelectionProvider(config('selection_fastmoss', '/fast'));
    const second = new SelectionProvider(config('selection_echotik', '/echo', 2));
    expect((await new SelectionProviders([second, first]).call(1))[0]?.sourceProvider).toBe('selection_echotik');
    const official = new SourcingProvider(config('sourcing_1688_official', '/official'));
    const tmapi = new SourcingProvider(config('sourcing_tmapi', '', 2));
    const apify = new SourcingProvider(config('sourcing_apify', '/apify', 3));
    const chain = new SourcingProviders([apify, tmapi, official]);
    const quotes = await chain.call(sample());
    expect(seen).toEqual(['/fast','/echo','/1688/search/items','/apify']);
    expect(quotes.map(q => q.unitPriceCny)).toEqual(['1.00','3.00','5.00']);
    expect(quotes[0]).toMatchObject({ provider: 'apify_image', isPrimary: true });
    expect(await tmapi.test()).toMatchObject({ ok: true, probeMode: 'non_billable', billable: false });
    expect((await tmapi.test({ confirmPaidProbe: true })).message).toBe('连接失败：请求过于频繁，请稍后重试');
    expect(JSON.stringify(await official.test())).not.toContain(secret);
    official.config.enabled = false;
    tmapi.config.mode = 'mock';
    const previous = seen.length;
    expect((await chain.call(sample()))[0]?.provider).toBe('tmapi');
    expect(seen.length).toBe(previous);
    await expect(new FxProvider(config('fx_auto', '/redirect')).call()).rejects.toMatchObject({ kind: 'network' });
    expect(seen.at(-1)).toBe('/redirect');
    const timeout = new FxProvider({ ...config('fx_auto', '/timeout'), extraConfig: { timeoutMs: 30 } });
    expect((await timeout.test()).message).toBe('连接失败：请求超时');
    await expect(timeout.withFallback()).rejects.toMatchObject({ kind: 'timeout' });
    expect(await new FxProvider({ ...config('fx_auto', '/timeout'), mode: 'mock' }).withFallback({ currency: 'VND' }))
      .toMatchObject({ source: 'mock', verified: false });
    expect((await new FxProvider(config('fx_auto', '/fx')).call()).rate).toBe('0.0002812738');
    expect(await new OpenAICompatLLMProvider(config('vision_review','/v1')).call({ item: { ...sample(), coverUrl: 'https://example.org/main.png' } })).toBe(true);
    expect(await new EmbeddingProvider(config('embedding_image','')).call(sample())).toHaveLength(768);
    const cutout = await new MattingProvider(config('image_matting','/matting')).call(sample());
    const url = await new ImageGenProvider(config('image_gen',''), assets).call({ prompt: 'vi', cutout, slot: 'main' });
    expect(url).toMatch(/^\/api\/assets\/[\w-]+-main.png$/);
    expect((await assets.read(url.split('/').at(-1)!))?.bytes).toEqual(png);
    expect(await new FeishuWebhookProvider(config('feishu_webhook','/hook')).call('VN')).toBe(true);
  } finally {
    lookup.mockRestore();
    transport.mockRestore();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, { recursive: true });
  }
});
async function withTrustedOrigins<T>(value: string | undefined, run: () => Promise<T>): Promise<T> {
  const previous = process.env.TRUSTED_PROVIDER_ORIGINS;
  if (value === undefined) delete process.env.TRUSTED_PROVIDER_ORIGINS;
  else process.env.TRUSTED_PROVIDER_ORIGINS = value;
  try { return await run(); } finally {
    if (previous === undefined) delete process.env.TRUSTED_PROVIDER_ORIGINS;
    else process.env.TRUSTED_PROVIDER_ORIGINS = previous;
  }
}

const liveConfig: ProviderConfig = {
  id: 'fx_auto', mode: 'live', enabled: true, priority: 1, model: '', extraConfig: {},
  baseUrl: 'https://api.example.org', secret: () => '',
};

function echoTikFixture(onFinish: (cleanup: () => void) => void) {
  const password = randomBytes(12).toString('hex') + ':"';
  const raw = '店铺:' + password;
  const encoded = Buffer.from(raw, 'utf8').toString('base64');
  const client = new SelectionProvider({ ...liveConfig, id: 'selection_echotik', secret: () => raw,
    baseUrl: 'https://open.echotik.live/api/v3/echotik/products' });
  const lookup = vi.spyOn(dns as { lookup: (host: string, options: { all: true }) => Promise<import('node:dns').LookupAddress[]> }, 'lookup')
    .mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error());
  onFinish(() => { fetch.mockRestore(); lookup.mockRestore(); });
  return { client, fetch, raw, password, encoded, lookup };
}

test('EchoTik 自动使用 Basic，兼容前缀、显式鉴权和越南商品价格', async ({ onTestFinished }) => {
  const { client, fetch, raw, encoded } = echoTikFixture(onTestFinished);
  const data = [
    { product_id: 42, product_name: 'Kệ', cover_url: 'https://example.org/a', sale_price: '189.000 ₫', sold_count: '12', region: 'VN', currency: 'VND' },
    { id: '43', product_title: 'Túi', main_img: 'https://example.org/b', real_price: 'VND 129,000.00', total_sales: 9 },
    { id: '44', title: 'Bút', cover: 'https://example.org/c', min_price: 9999.6, sales: 3 },
    { id: '45', title: 'Ly', cover: 'https://example.org/d', price: 12000 },
  ];
  fetch.mockImplementation(async () => Response.json({ data: { list: data } }));
  const items = await client.call(4);
  const headers = () => new Headers(fetch.mock.calls.at(-1)?.[1]?.headers);
  expect(headers().get('authorization') === 'Basic ' + encoded).toBe(true);
  expect(headers().has('apikey')).toBe(false);
  expect(new URL(String(fetch.mock.calls[0]![0])).searchParams.get('region')).toBe('VN');
  expect(items.map(i => [i.sourceProductId, i.title, i.coverUrl, i.price, i.unitsSold])).toEqual([
    ['42', 'Kệ', 'https://example.org/a', 189000, 12], ['43', 'Túi', 'https://example.org/b', 129000, 9],
    ['44', 'Bút', 'https://example.org/c', 10000, 3], ['45', 'Ly', 'https://example.org/d', 12000, 0],
  ]);
  client.config.secret = () => 'Basic ' + raw;
  await client.call(1);
  expect(headers().get('authorization') === 'Basic ' + encoded).toBe(true);
  const token = randomBytes(8).toString('hex') + ':' + randomBytes(8).toString('hex');
  client.config.secret = () => token;
  client.config.extraConfig.auth = 'bearer';
  await client.call(1);
  expect(headers().get('authorization') === 'Bearer ' + token).toBe(true);
  client.config.extraConfig.auth = 'apikey';
  await client.call(1);
  expect(headers().get('apikey') === token && !headers().has('authorization')).toBe(true);
});

test('EchoTik 拦截凭据回显，连接测试仅返回安全提示', async ({ onTestFinished }) => {
  const { client, fetch, raw, password, encoded } = echoTikFixture(onTestFinished);
  for (const value of [raw, password, encoded]) {
    fetch.mockImplementation(async () => Response.json({ data: [sample()], error: { message: 'echo ' + value } }));
    const blocked = await client.call(1).then(() => false, e => e instanceof ProviderError &&
      e.kind === 'invalid_response' && !e.message.includes(value));
    expect(blocked).toBe(true);
    const result = await client.test({ confirmPaidProbe: true });
    expect(!result.ok && !result.message.includes(value)).toBe(true);
    fetch.mockResolvedValueOnce(Response.json({ error: value }, { status: 401 }));
    expect((await client.test({ confirmPaidProbe: true })).message === '连接失败：密钥或授权无效').toBe(true);
    fetch.mockRejectedValueOnce(new ProviderError('upstream', value));
    expect(await client.call(1).then(() => false, e => e instanceof ProviderError && e.message === 'upstream')).toBe(true);
  }
  for (const data of [[], { unexpected: [] }]) {
    fetch.mockResolvedValueOnce(Response.json({ data }));
    expect(await client.test({ confirmPaidProbe: true })).toMatchObject({ ok: false, message: 'EchoTik 返回为空或接口路径不匹配，请核对商品列表路径' });
  }
  client.config.extraConfig.auth = 'basic';
  client.config.secret = () => randomBytes(8).toString('hex');
  const calls = fetch.mock.calls.length;
  expect((await client.test({ confirmPaidProbe: true })).message === 'EchoTik 密钥格式应为 username:password').toBe(true);
  expect(fetch.mock.calls.length).toBe(calls);
});

test('EchoTik 解析 JSON 数组封面、USD 价格，且 BAAI/bge-m3 1024 维归一化到 768 维', async ({ onTestFinished }) => {
  const { client, fetch } = echoTikFixture(onTestFinished);
  const coverArr = JSON.stringify([
    { url: 'https://echosell-images.tos-ap-southeast-1.volces.com/p_2.jpeg', index: 2 },
    { url: 'https://echosell-images.tos-ap-southeast-1.volces.com/p_0.jpeg', index: 0 },
  ]);
  fetch.mockResolvedValueOnce(Response.json({ data: { list: [
    { product_id: 101, product_name: 'Necklace', cover_url: coverArr, sale_price: '1.20', currency: 'USD', total_sale_cnt: 5, region: 'VN' },
    { product_id: 102, product_name: 'Lip gloss', cover_url: '[]', sale_price: '$1.50', total_sale_cnt: 12, region: 'VN' },
    { product_id: 103, product_name: 'Screwdriver', cover_url: '[]', price: 4, total_sale_cnt: 0, region: 'VN' },
  ] } }));
  const items = await client.call(3);
  expect(items.map(i => [i.coverUrl, i.price, i.unitsSold])).toEqual([
    ['https://echosell-images.tos-ap-southeast-1.volces.com/p_0.jpeg', 30480, 5],
    ['', 38100, 12],
    ['', 101600, 0],
  ]);

  const { EmbeddingProvider } = await import('../packages/providers/src/ai.js');
  const vec1024 = Array.from({ length: 1024 }, (_, i) => Math.sin(i + 1));
  fetch.mockResolvedValueOnce(Response.json({ data: [{ embedding: vec1024 }] }));
  const emb = new EmbeddingProvider({
    ...liveConfig, id: 'embedding_image', baseUrl: 'https://api.siliconflow.cn/v1', model: 'BAAI/bge-m3',
    secret: () => randomBytes(24).toString('hex'),
  });
  const out = await emb.call(items[1]!);
  const body = JSON.parse(String(fetch.mock.calls.at(-1)?.[1]?.body));
  expect(body.dimensions).toBeUndefined();
  expect(body.input).toBe('Lip gloss');
  expect(out).toHaveLength(768);
  expect(out.every(Number.isFinite)).toBe(true);
  expect(Math.hypot(...out)).toBeCloseTo(1, 5);
});

test('EchoTik 非 0 业务码给出明确错误，单条坏数据只跳过该行而不是整页失败', async ({ onTestFinished }) => {
  const { client, fetch, raw, password, encoded } = echoTikFixture(onTestFinished);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  const original = 'https://p16-oec-va.ibyteimg.com/tos/1729415235673098968.jpeg';
  const blocked = 'https://echosell-images.tos-ap-southeast-1.volces.com/product-cover/a.webp';
  fetch.mockResolvedValueOnce(Response.json({ code: 0, message: 'success', requestId: 'r1', data: [
    { product_id: '1729415235673098968', product_name: 'Quạt', cover_url: blocked, original_cover_url: original, min_price: 2.13, total_sale_cnt: 5, region: 'VN' },
    { product_id: '1729415235673098969', product_name: 'Giá 0', cover_url: blocked, min_price: 0, total_sale_cnt: 5, region: 'VN' },
    { product_id: '1729415235673098970', product_name: 'Khác vùng', cover_url: blocked, min_price: 1.5, total_sale_cnt: 1, region: 'US' },
    { product_id: '1729415235673098971', product_name: 'Kệ', cover_url: '[]', min_price: 189000, total_sale_cnt: 0, region: 'VN' },
  ] }));
  const items = await client.call(4);
  expect(items.map(i => [i.sourceProductId, i.title, i.coverUrl, i.price, i.unitsSold])).toEqual([
    ['1729415235673098968', 'Quạt', original, 54102, 5],
    ['1729415235673098971', 'Kệ', '', 189000, 0],
  ]);
  expect(items[0]?.coverCandidates).toEqual([blocked]);
  expect(warn).toHaveBeenCalledWith('[selection-skip]', 'selection_echotik', 2);
  const logged = JSON.stringify(warn.mock.calls);
  expect(logged).not.toContain(raw);
  expect(logged).not.toContain(password);
  expect(logged).not.toContain(encoded);
  fetch.mockResolvedValueOnce(Response.json({ code: 10001, message: 'token invalid', data: [] }));
  await expect(client.call(1)).rejects.toMatchObject({ kind: 'upstream' });
  fetch.mockResolvedValueOnce(Response.json({ code: 401, message: 'unauthorized', data: [] }));
  await expect(client.call(1)).rejects.toMatchObject({ kind: 'auth' });
  fetch.mockResolvedValueOnce(Response.json({ code: 401, message: 'unauthorized', data: [] }));
  expect((await client.test({ confirmPaidProbe: true })).message).toBe('连接失败：密钥或授权无效');
  const onlyBad = { code: 0, message: 'success', data: [
    { product_id: '1', product_name: 'Không giá', min_price: 0, total_sale_cnt: 0, region: 'VN' },
  ] };
  fetch.mockResolvedValueOnce(Response.json(onlyBad));
  await expect(client.call(1)).rejects.toMatchObject({ kind: 'invalid_response' });
  fetch.mockResolvedValueOnce(Response.json(onlyBad));
  expect((await client.test({ confirmPaidProbe: true })).message).toBe('EchoTik 返回为空或接口路径不匹配，请核对商品列表路径');
});

test('fx_auto 免密钥双向解析、十位舍入和异常回退', async () => {
  const lookup = vi.spyOn(dns as { lookup: (host: string, options: { all: true }) => Promise<import('node:dns').LookupAddress[]> }, 'lookup')
    .mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
  const fetch = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ result: 'success', base_code: 'CNY', rates: { VND: 3589.41 } }))
    .mockResolvedValueOnce(Response.json({ base: 'VND', rates: { CNY: '0.00028123456' } }))
    .mockImplementation(async () => Response.json({ base_code: 'CNY', rates: { VND: 0 } }));
  const secret = vi.fn(() => '');
  try {
    const fx = new FxProvider({ ...liveConfig, baseUrl: '', secret });
    expect(await fx.call()).toEqual({ rate: '0.0002785973', source: 'fx_auto', verified: true });
    expect(String(fetch.mock.calls[0]![0])).toBe('https://open.er-api.com/v6/latest/CNY');
    expect(fetch.mock.calls[0]![1]?.headers).toEqual({ Accept: 'application/json' });
    expect((await fx.call()).rate).toBe('0.0002812346');
    expect((await fx.test()).message).toBe('连接失败：返回数据格式异常');
    await expect(fx.withFallback()).rejects.toMatchObject({ kind: 'invalid_response' });
    expect(await new FxProvider({ ...liveConfig, mode: 'mock' }).withFallback())
      .toMatchObject({ verified: false, source: 'mock' });
    expect(secret).not.toHaveBeenCalled();
  } finally { fetch.mockRestore(); lookup.mockRestore(); }
});

test('DoH 仅为纯 CGNAT 解析显式开启，拒绝异常或混合私网结果，固定公网 IP 与 TLS 主机名', async () => {
  const lookup = vi.spyOn(dns as { lookup: (host: string, options: { all: true }) => Promise<import('node:dns').LookupAddress[]> }, 'lookup')
    .mockResolvedValue([{ address: '100.64.0.1', family: 4 }]);
  const fx = new FxProvider(liveConfig);
  const realFetch = globalThis.fetch;
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error());
  const server = createServer((_req, res) => res.end(JSON.stringify({ base_code: 'VND', rates: { CNY: 0.00028 } })));
  const port = await listenLoopback(server);
  const connections: https.RequestOptions[] = [];
  const transport = vi.spyOn(https, 'request').mockImplementation(((options: https.RequestOptions, cb: (res: import('node:http').IncomingMessage) => void) => {
    connections.push(options);
    return request({ hostname: '127.0.0.1', port }, cb);
  }) as typeof https.request);
  try {
    vi.stubEnv('OUTBOUND_DOH_FALLBACK', undefined);
    await expect(fx.call()).rejects.toMatchObject({ kind: 'config' });
    vi.stubEnv('OUTBOUND_DOH_FALLBACK', 'true');
    lookup.mockResolvedValueOnce([{ address: '100.64.0.1', family: 4 }, { address: '127.0.0.1', family: 4 }]);
    await expect(fx.call()).rejects.toMatchObject({ kind: 'config' });
    expect(fetch).not.toHaveBeenCalled();
    const publicA = { type: 1, data: '8.8.4.4' };
    for (const data of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '100.127.255.255', '192.0.2.1', '::1', 'bad']) {
      fetch.mockResolvedValueOnce(Response.json({ Status: 0, Answer: [publicA, { type: 1, data }] }));
      await expect(fx.call()).rejects.toMatchObject({ kind: 'config' });
    }
    for (const bad of [{ Status: 2, Answer: [publicA] }, { Status: 0, Answer: [] }, { Status: 0, TC: true, Answer: [publicA] }]) {
      fetch.mockResolvedValueOnce(Response.json(bad));
      await expect(fx.call()).rejects.toMatchObject({ kind: 'config' });
    }
    expect(connections).toHaveLength(0);
    expect(String(fetch.mock.calls[0]![0])).toBe('https://cloudflare-dns.com/dns-query?name=api.example.org&type=A');
    expect(fetch.mock.calls[0]![1]?.redirect).toBe('error');
    fetch.mockResolvedValueOnce(Response.json({ Status: 0, Answer: [publicA] })).mockImplementationOnce(realFetch);
    expect((await fx.call()).rate).toBe('0.0002800000');
    expect(connections).toMatchObject([{ hostname: '8.8.4.4', port: 443, servername: 'api.example.org', headers: { host: 'api.example.org' } }]);
  } finally {
    vi.unstubAllEnvs();
    transport.mockRestore();
    fetch.mockRestore();
    lookup.mockRestore();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
test('缺 appKey 的 1688 请求在读取凭证前失败', async () => {
  const secret = vi.fn(() => JSON.stringify({ accessToken: randomBytes(12).toString('hex'), appSecret: randomBytes(12).toString('hex') }));
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error());
  try {
    const official = new SourcingProvider({ ...liveConfig, id: 'sourcing_1688_official', secret });
    await expect(official.call(sample())).rejects.toMatchObject({ kind: 'config', message: '缺少 1688 appKey' });
    expect((await official.test()).ok).toBe(false);
    expect(secret).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  } finally { fetch.mockRestore(); }
});
test('SSRF 对 live 和 test 拒绝 IP、非标准端口和混合 DNS 答案', async () => {
  const lookup = vi.spyOn(dns as { lookup: (host: string, options: { all: true }) => Promise<import('node:dns').LookupAddress[]> }, 'lookup');
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error());
  try {
    for (const baseUrl of ['http://example.org', 'https://localhost', 'https://x.localhost',
      'https://127.1', 'https://[::1]', 'https://8.8.8.8', 'https://example.org:8443', 'https://user@example.org']) {
      await expect(new FxProvider({ ...liveConfig, baseUrl }).call()).rejects.toMatchObject({ kind: 'config' });
    }
    expect(lookup).not.toHaveBeenCalled();
    for (const address of ['127.5.4.3','10.1.2.3','172.31.1.1','192.168.1.1','169.254.169.254',
      '100.64.0.1','192.0.2.1','198.18.0.1','224.1.2.3','::1','::ffff:127.0.0.1','fc00::1','fe80::1','2001:db8::1']) {
      lookup.mockResolvedValue([{ address: '8.8.8.8', family: 4 }, { address, family: address.includes(':') ? 6 : 4 }]);
      const fx = new FxProvider(liveConfig);
      await expect(fx.call()).rejects.toMatchObject({ kind: 'config' });
      expect((await fx.test()).message).toBe('连接失败：地址或配置无效');
    }
    expect(fetch).not.toHaveBeenCalled();
  } finally { fetch.mockRestore(); lookup.mockRestore(); }
});
test('流式限制实际字节数，超限取消读取，即使 Content-Length 偏小', async () => {
  const lookup = vi.spyOn(dns as { lookup: (host: string, options: { all: true }) => Promise<import('node:dns').LookupAddress[]> }, 'lookup').mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
  const cancel = vi.fn();
  let count = 0;
  const response = new Response(new ReadableStream({
    pull(c) { if (++count > 5) c.close(); else c.enqueue(new Uint8Array(1024 * 1024)); }, cancel,
  }), { headers: { 'Content-Length': '1' } });
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response);
  try {
    await expect(new FxProvider(liveConfig).call()).rejects.toMatchObject({ kind: 'invalid_response' });
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0]?.[1]?.redirect).toBe('error');
  } finally { fetch.mockRestore(); lookup.mockRestore(); }
});

test('白底标注与 2×2 拼图能生成 PNG，坏输入给出中文错误', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const composed = await composeWhiteBgAndOverlay(png, { sellingPoint: 'Kệ bếp', dimensions: '22×14×8 cm' });
  expect(composed.subarray(0, 8)).toEqual(Buffer.from('89504e470d0a1a0a', 'hex'));
  expect(composed.length).toBeGreaterThan(png.length);
  const grid = await composeGridCollage([png, png, png, png]);
  expect(grid.subarray(0, 8)).toEqual(Buffer.from('89504e470d0a1a0a', 'hex'));
  await expect(composeWhiteBgAndOverlay(Buffer.from('not-an-image'))).rejects.toThrow('请输入 PNG、JPEG 或 WebP 图片');
  await expect(composeGridCollage([png, png, png])).rejects.toThrow('2×2 拼图需要四张图片');
});

test('EchoTik 封面优先取可抓取的原图，并保留 volces 403 直链作为候选', async ({ onTestFinished }) => {
  const { client, fetch } = echoTikFixture(onTestFinished);
  const blocked = 'https://echosell-images.tos-ap-southeast-1.volces.com/product-cover/64/1729382427999406219_0.webp';
  const original = 'https://p16-oec-va.ibyteimg.com/tos-maliva-i-o3syd03w52-us/1729382427999406219~tplv-resize.jpeg';
  fetch.mockResolvedValueOnce(Response.json({ data: { list: [
    { product_id: 201, product_name: 'Áo', cover_url: JSON.stringify([{ url: blocked, index: 0 }]), original_cover_url: original, sale_price: 1, currency: 'USD', total_sale_cnt: 5, region: 'VN' },
    { product_id: 202, product_name: 'Chè', cover_url: blocked, sale_price: 1, currency: 'USD', total_sale_cnt: 5, region: 'VN' },
  ] } }));
  const items = await client.call(2);
  expect(items[0]?.coverUrl).toBe(original);
  expect(items[0]?.coverCandidates).toEqual([blocked]);
  expect(items[1]?.coverUrl).toBe(blocked);
  expect(items[1]?.coverCandidates).toBeUndefined();
});

test('封面 403 时去重指纹与视觉预审回退候选，全部失败才降级为纯文本', async () => {
  const lookup = vi.spyOn(dns as { lookup: (host: string, options: { all: true }) => Promise<import('node:dns').LookupAddress[]> }, 'lookup')
    .mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const blocked = 'https://echosell-images.tos-ap-southeast-1.volces.com/product-cover/64/1729382427999406219_0.webp';
  const cdn = 'https://p16-oec-va.ibyteimg.com/tos/1729382427999406219.jpeg';
  const fetch = vi.spyOn(globalThis, 'fetch');
  try {
    const embedding = new EmbeddingProvider({ ...liveConfig, id: 'embedding_image', baseUrl: 'https://api.siliconflow.cn', secret: () => randomBytes(24).toString('hex') });
    fetch.mockResolvedValueOnce(Response.json({ Code: 'AccessDenied', Message: 'Access Denied' }, { status: 403 }))
      .mockResolvedValueOnce(new Response(png, { status: 200, headers: { 'content-type': 'image/png' } }));
    const signal = { ...sample(), coverUrl: blocked, coverCandidates: [cdn] };
    const vector = await embedding.fingerprint(signal);
    expect(signal.coverUrl).toBe(cdn);
    expect(fetch.mock.calls.map(call => String(call[0]))).toEqual([blocked, cdn]);
    expect(vector).toHaveLength(768);
    expect(vector.every(v => v === 1 || v === -1)).toBe(true);
    fetch.mockResolvedValueOnce(Response.json({ Code: 'AccessDenied', Message: 'Access Denied' }, { status: 403 }));
    await expect(embedding.fingerprint({ ...sample(), coverUrl: blocked })).rejects.toMatchObject({ kind: 'auth' });

    const vision = new OpenAICompatLLMProvider({ ...liveConfig, id: 'vision_review', model: 'vision', baseUrl: 'https://api.example.org', secret: () => randomBytes(24).toString('hex') });
    fetch.mockClear();
    fetch.mockResolvedValueOnce(Response.json({ error: 'image unavailable' }, { status: 400 }))
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: '{"safe":true}' } }] }));
    expect(await vision.call({ item: { ...sample(), coverUrl: blocked, coverCandidates: [cdn] } })).toBe(true);
    const retried = fetch.mock.calls.map(call => JSON.parse(String(call[1]?.body)) as { messages: { content: unknown }[] });
    expect(retried.map(body => (body.messages[0]!.content as { image_url?: { url: string } }[])[1]?.image_url?.url)).toEqual([blocked, cdn]);

    fetch.mockClear();
    fetch.mockResolvedValueOnce(Response.json({ error: 'image unavailable' }, { status: 400 }))
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: '{"safe":false,"reason":"疑似品牌标识"}' } }] }));
    expect(await vision.call({ item: { ...sample(), coverUrl: blocked } })).toBe(false);
    expect(vision.rejectReason).toBe('疑似品牌标识');
    const fallback = fetch.mock.calls.map(call => JSON.parse(String(call[1]?.body)) as { messages: { content: unknown }[] });
    expect(Array.isArray(fallback[0]!.messages[0]!.content)).toBe(true);
    expect(fallback[1]!.messages[0]!.content).toBeTypeOf('string');
    expect(String(fallback[1]!.messages[0]!.content)).not.toContain('image_url');
  } finally { fetch.mockRestore(); lookup.mockRestore(); }
});

test('封面仅保留合法公网地址，解析嵌套格式并按完整主机名排序', async ({ onTestFinished }) => {
  const { client, fetch } = echoTikFixture(onTestFinished);
  const tos = 'https://echosell-images.tos-cn.volces.com/a';
  const other = 'https://echosell-images.tos-cn.volces.com.example.org/a';
  const cdn = 'https://example.org/c';
  fetch.mockResolvedValueOnce(Response.json({ data: [{ product_id: 1, title: '杯子', price: 10000,
    coverUrl: 'javascript:void(0)', cover_url: tos, main_img: 'https://127.0.0.1/a',
    original_cover_url: JSON.stringify(cdn), image: 'http://localhost/x',
    cover_images: JSON.stringify([{ url: cdn }, { src: other }, 'https://user@example.org/a', 'data:text/plain,abc']) }] }));
  expect((await client.call(1))[0]).toMatchObject({ coverUrl: cdn, coverCandidates: [other, tos] });
});

test('纯文字安全结论不能通过看图审核，文案缺图不能生成', async ({ onTestFinished }) => {
  const { fetch } = echoTikFixture(onTestFinished);
  const provider = new OpenAICompatLLMProvider({ ...liveConfig, id: 'vision_review', secret: () => randomBytes(24).toString('hex') });
  fetch.mockResolvedValueOnce(new Response(null, { status: 400 }))
    .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: '{"safe":true}' } }] }));
  expect(await provider.call({ item: { ...sample(), coverUrl: 'https://example.org/a' } })).toBe(false);
  expect(provider.rejectReason).toContain('人工');
  const quote = (await new SourcingProvider({ ...liveConfig, mode: 'mock', id: 'sourcing_tmapi' }).call(sample()))[0]!;
  await expect(provider.call({ item: sample(), quote })).rejects.toMatchObject({ kind: 'validation' });
  expect(fetch).toHaveBeenCalledTimes(2);
});

test('图片地址解析到内网时不转给视觉模型，回退后只认实际使用的图片证据', async ({ onTestFinished }) => {
  const { fetch, lookup } = echoTikFixture(onTestFinished);
  lookup.mockResolvedValueOnce([{ address: '10.0.0.1', family: 4 }]);
  const provider = new OpenAICompatLLMProvider({ ...liveConfig, id: 'llm_primary', secret: () => randomBytes(24).toString('hex') });
  const quote = (await new SourcingProvider({ ...liveConfig, mode: 'mock', id: 'sourcing_tmapi' }).call(sample()))[0]!;
  const cdn = 'https://example.org/good';
  const item = { ...sample(), coverUrl: 'https://private.example.org/a', coverCandidates: [cdn] };
  const content = JSON.stringify({ titleVi: 'Cốc', titleZh: '水杯', descriptionVi: 'Cốc', score: 50, recommendation: 'ok',
    claimEvidence: [{ claim: '水杯', evidence_type: 'source_image', evidence_url: cdn, status: 'supported' }] });
  fetch.mockResolvedValueOnce(Response.json({ choices: [{ message: { content } }] }));
  expect(await provider.call({ item, quote })).toMatchObject({ claimEvidence: [{ status: 'supported' }] });
  expect(fetch).toHaveBeenCalledOnce();
  expect(String(fetch.mock.calls[0]![1]?.body)).not.toContain('private.example.org');
});
test('文生图模型拒绝 /images/edits 时改用 /images/generations，鉴权失败不重试', async ({ onTestFinished }) => {
  const { fetch } = echoTikFixture(onTestFinished);
  const dir = await mkdtemp(resolve('tests', '.provider-images-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const assets = new GeneratedAssets(dir);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const path = (url: unknown) => new URL(String(url)).pathname;
  fetch.mockImplementation(async (url: unknown) => {
    const p = path(url);
    if (p.endsWith('.png') && !p.startsWith('/v1/')) return new Response(new Uint8Array(png));
    if (p === '/v1/images/edits') return Response.json({ error: { code: 'invalid_request', type: 'AgnesAI_error',
      message: 'Model agnes-image-2.5-flash is an image model. Use /v1/images/generations.' } }, { status: 400 });
    if (p === '/v1/images/generations') return Response.json({ data: [{ url: 'https://cdn.example.org/out.png' }] });
    throw new Error('unexpected ' + p);
  });
  const provider = new ImageGenProvider({ ...liveConfig, id: 'image_gen', model: 'agnes-image-2.5-flash',
    baseUrl: 'https://apihub.agnes-ai.com/v1', secret: () => randomBytes(24).toString('hex') }, assets);
  const cutout = 'https://p16-oec-va.ibyteimg.com/cover.png';
  const url = await provider.edit({ prompt: 'Ảnh sản phẩm', cutout, slot: 'main' });
  expect(url).toMatch(/^\/api\/assets\/[\w-]+-main\.png$/);
  expect(fetch.mock.calls.map(call => path(call[0]))).toEqual(['/cover.png', '/v1/images/edits', '/v1/images/generations', '/out.png']);
  const generated = JSON.parse(String(fetch.mock.calls[2]![1]?.body)) as { model: string; prompt: string; n: number; size: string };
  expect(generated).toMatchObject({ model: 'agnes-image-2.5-flash', n: 1, size: '1024x1024' });
  expect(generated.prompt).toContain(cutout);
  fetch.mockReset();
  fetch.mockImplementation(async (value: unknown) => path(value).endsWith('cover2.png')
    ? new Response(new Uint8Array(png)) : new Response(null, { status: 401 }));
  await expect(provider.edit({ prompt: 'Ảnh sản phẩm', cutout: 'https://p16-oec-va.ibyteimg.com/cover2.png', slot: 'scene' }))
    .rejects.toMatchObject({ kind: 'auth' });
  expect(fetch.mock.calls.map(call => path(call[0]))).toEqual(['/cover2.png', '/v1/images/edits']);
});

test('生图只在 429 时自动重试，最多 2 次尝试；500 与 validation 不重试', async ({ onTestFinished }) => {
  const { fetch } = echoTikFixture(onTestFinished);
  const dir = await mkdtemp(resolve('tests', '.provider-images-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const assets = new GeneratedAssets(dir);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const path = (url: unknown) => new URL(String(url)).pathname;
  const requested = () => fetch.mock.calls.map(call => path(call[0]));
  const provider = new ImageGenProvider({ ...liveConfig, id: 'image_gen', model: 'agnes-image-2.5-flash',
    baseUrl: 'https://apihub.agnes-ai.com/v1', secret: () => randomBytes(24).toString('hex') }, assets, { delayMs: 0 });
  const cover = (n: number) => 'https://p16-oec-va.ibyteimg.com/cover' + n + '.png';

  // 首次 429、第二次成功：整条链共 2 次生图请求。
  let edits = 0;
  fetch.mockImplementation(async (url: unknown) => {
    const p = path(url);
    if (p.endsWith('.png') && !p.startsWith('/v1/')) return new Response(new Uint8Array(png));
    if (p === '/v1/images/edits') {
      edits += 1;
      return edits === 1 ? new Response('{}', { status: 429 }) : Response.json({ data: [{ url: 'https://cdn.example.org/out.png' }] });
    }
    if (p === '/out.png') return new Response(new Uint8Array(png));
    throw new Error('unexpected ' + p);
  });
  const url = await provider.edit({ prompt: 'Ảnh sản phẩm', cutout: cover(1), slot: 'main' });
  expect(url).toMatch(/^\/api\/assets\/[\w-]+-main\.png$/);
  expect(edits).toBe(2);
  expect(requested()).toEqual(['/cover1.png', '/v1/images/edits', '/v1/images/edits', '/out.png']);

  // 连续 429 用尽 2 次尝试后失败。
  fetch.mockReset();
  fetch.mockImplementation(async (url: unknown) => {
    const p = path(url);
    if (p.endsWith('.png') && !p.startsWith('/v1/')) return new Response(new Uint8Array(png));
    return new Response('{}', { status: 429 });
  });
  await expect(provider.edit({ prompt: 'Ảnh sản phẩm', cutout: cover(2), slot: 'scene' }))
    .rejects.toMatchObject({ kind: 'rate_limit' });
  expect(requested()).toEqual(['/cover2.png', '/v1/images/edits', '/v1/images/edits']);

  // 500 上游异常不重试。
  fetch.mockReset();
  fetch.mockImplementation(async (url: unknown) => {
    const p = path(url);
    if (p.endsWith('.png') && !p.startsWith('/v1/')) return new Response(new Uint8Array(png));
    return new Response('{}', { status: 500 });
  });
  await expect(provider.edit({ prompt: 'Ảnh sản phẩm', cutout: cover(3), slot: 'detail' }))
    .rejects.toMatchObject({ kind: 'upstream' });
  expect(requested()).toEqual(['/cover3.png', '/v1/images/edits']);

  // validation 回退文生图计入同一 2 次上限：edits 400 + generations 429 共 2 次请求后失败。
  fetch.mockReset();
  fetch.mockImplementation(async (url: unknown) => {
    const p = path(url);
    if (p.endsWith('.png') && !p.startsWith('/v1/')) return new Response(new Uint8Array(png));
    if (p === '/v1/images/edits') return Response.json({ error: { message: 'Use /v1/images/generations' } }, { status: 400 });
    if (p === '/v1/images/generations') return new Response('{}', { status: 429 });
    throw new Error('unexpected ' + p);
  });
  await expect(provider.edit({ prompt: 'Ảnh sản phẩm', cutout: cover(4), slot: 'usage' }))
    .rejects.toMatchObject({ kind: 'rate_limit' });
  expect(requested()).toEqual(['/cover4.png', '/v1/images/edits', '/v1/images/generations']);
});

test('TRUSTED_PROVIDER_ORIGINS 默认拒绝 http 自建地址，放行后仅匹配精确来源', async () => {
  const selfHosted = 'http://198.51.100.10:8080/v1';
  await withTrustedOrigins(undefined, async () => {
    expect(() => parseOutboundUrl(selfHosted)).toThrow(OutboundUrlError);
    await expect(validateOutboundUrl(selfHosted, true)).rejects.toBeInstanceOf(OutboundUrlError);
  });
  await withTrustedOrigins('http://198.51.100.10:8080', async () => {
    expect(parseOutboundUrl(selfHosted).href).toBe(selfHosted);
    for (const raw of ['http://198.51.100.10:9090/v1', 'https://198.51.100.10:8080/v1',
      'http://198.51.100.11:8080/v1', 'http://169.254.169.254/latest', 'http://example.org/v1', 'https://api.example.org:8443/v1']) {
      expect(() => parseOutboundUrl(raw)).toThrow(OutboundUrlError);
    }
    expect(() => parseOutboundUrl('http://198.51.100.10:8080/v1?a=1')).toThrow(OutboundUrlError);
    expect(parseOutboundUrl('http://198.51.100.10:8080/v1?a=1', true).search).toBe('?a=1');
    expect(() => parseOutboundUrl('http://user:pass@198.51.100.10:8080/v1')).toThrow(OutboundUrlError);
    expect(parseOutboundUrl('https://api.example.org').href).toBe('https://api.example.org/');
    // 非根路径、凭据、查询串或元数据地址的白名单条目一律忽略
    await withTrustedOrigins('http://198.51.100.10:8080/v1,http://u:p@198.51.100.10:8080,http://169.254.169.254,http://198.51.100.10:9090?x=1,ftp://198.51.100.10:8080', async () => {
      expect(() => parseOutboundUrl(selfHosted)).toThrow(OutboundUrlError);
      expect(() => parseOutboundUrl('http://169.254.169.254/latest')).toThrow(OutboundUrlError);
    });
  });
});

test('TRUSTED_PROVIDER_ORIGINS 放行来源可直连抓取，元数据与内网解析仍受控', async () => {
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/v1/echo')) return res.end(JSON.stringify({ ok: true, host: req.headers.host }));
    res.statusCode = 404;
    res.end('{}');
  });
  const port = await listenLoopback(server);
  const origin = 'http://127.0.0.1:' + port;
  const lookup = vi.spyOn(dns as { lookup: (host: string, options: { all: true }) => Promise<import('node:dns').LookupAddress[]> }, 'lookup')
    .mockResolvedValue([{ address: '172.18.0.5', family: 4 }]);
  try {
    await withTrustedOrigins(undefined, async () => {
      await expect(validateOutboundUrl(origin + '/v1/echo', true)).rejects.toBeInstanceOf(OutboundUrlError);
    });
    await withTrustedOrigins(origin + ',http://169.254.169.254,http://local.proxy:8080', async () => {
      const target = await validateOutboundUrl(origin + '/v1/echo', true);
      expect(target.address).toBe('127.0.0.1');
      expect(lookup).not.toHaveBeenCalled();
      const res = await fetch(target.url, { redirect: 'error', dispatcher: pinnedDispatcher(target.url, target.address) } as RequestInit & { dispatcher: unknown });
      expect(res.status).toBe(200);
      expect(JSON.parse((await readBoundedBody(res)).toString('utf8')))
        .toEqual({ ok: true, host: '127.0.0.1:' + port });
      await expect(validateOutboundUrl('http://127.0.0.1:' + (port + 1) + '/v1/echo', true))
        .rejects.toBeInstanceOf(OutboundUrlError);
      await expect(validateOutboundUrl('https://127.0.0.1:' + port + '/v1/echo', true))
        .rejects.toBeInstanceOf(OutboundUrlError);
      await expect(validateOutboundUrl('http://169.254.169.254/latest', true)).rejects.toBeInstanceOf(OutboundUrlError);
      expect((await validateOutboundUrl('http://local.proxy:8080/v1', true)).address).toBe('172.18.0.5');
      lookup.mockResolvedValueOnce([{ address: '169.254.169.254', family: 4 }]);
      await expect(validateOutboundUrl('http://local.proxy:8080/v1', true)).rejects.toBeInstanceOf(OutboundUrlError);
      lookup.mockResolvedValueOnce([{ address: '172.18.0.5', family: 4 }]);
      await expect(validateOutboundUrl('https://private.example.org/v1', true)).rejects.toBeInstanceOf(OutboundUrlError);
    });
  } finally {
    lookup.mockRestore();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
