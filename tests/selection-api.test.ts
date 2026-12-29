import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { get } from 'node:http';
import dns from 'node:dns/promises';
import { expect, test, vi } from 'vitest';
import { createApi } from '../apps/api/src/index.js';
import { listenLoopback } from './support/listen.js';
import { createWorker } from '../apps/worker/src/index.js';
import { openDatabase, pipelineStore, clientConfig, productDetail } from '../packages/db/src/index.js';
import { createVault, executePipeline, type PipelineRunView } from '../packages/core/src/index.js';
import { GeneratedAssets, registry } from '../packages/providers/src/index.js';

test('REST contracts, write-only keys, VN selection, review, manual export and daily budget', async () => {
  const store = await openDatabase('memory://', createVault(randomBytes(32).toString('hex')));
  const api = createApi(store);
  const port = await listenLoopback(api.server);
  const lookup = vi.spyOn(dns as { lookup: (host: string, options: { all: true }) => Promise<import('node:dns').LookupAddress[]> }, 'lookup').mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
  const secret = randomBytes(24).toString('hex');
  const request = async (path: string, method = 'GET', body?: unknown, status = 200) => {
    const res = await fetch('http://127.0.0.1:' + port + '/api' + path, {
      method, body: JSON.stringify(body), headers: { Origin: 'http://localhost:5173', 'Content-Type': 'application/json' },
    });
    const text = await res.text();
    expect(text).not.toContain(secret);
    expect(text).not.toMatch(/encryptedSecret|encrypted_secret/);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:5173');
    expect(res.status, method + ' ' + path + ' ' + text.slice(0, 100)).toBe(status);
    return text.startsWith('{') ? JSON.parse(text) : text;
  };
  try {
    expect(await request('/health')).toMatchObject({ ok: true, service: 'selection-api', site: 'VN', currency: 'VND', locale: 'vi' });
    await request('/providers','OPTIONS',undefined,204);
    const providers = await request('/providers');
    expect(providers.masterKeyConfigured).toBe(true);
    expect(providers.items).toHaveLength(13);
    const path = '/providers/llm_primary';
    for (const baseUrl of ['http://127.0.0.1:1/v1','https://localhost','https://192.168.0.1','https://[fc00::1]']) {
      await request(path, 'PUT', { baseUrl }, 400);
    }
    lookup.mockResolvedValueOnce([{ address: '10.0.0.1', family: 4 }]);
    await request(path, 'PUT', { baseUrl: 'https://internal.example.org' }, 400);
    const changed = await request(path, 'PUT', { apiKey: secret, model: 'test', baseUrl: 'https://api.example.org/v1',
      priority: 42, extraConfig: { timeoutMs: 100 } });
    expect(changed.item).toMatchObject({ hasApiKey: true, apiKeyMask: '••••' + secret.slice(-4), priority: 42 });
    const stored = async () => (await store.configs()).find(c => c.id === 'llm_primary')!;
    const cipher = (await stored()).encryptedSecret;
    expect(cipher).toBeTruthy();
    expect(JSON.stringify(await stored())).not.toContain(secret);
    await request(path, 'PUT', { apiKey: '' });
    await request(path, 'PUT', { model: 'new-model' });
    expect((await stored()).encryptedSecret).toBe(cipher);
    expect(clientConfig(await stored(), store.vault).secret()).toBe(secret);
    await request(path, 'PUT', { baseUrl: 'https://api.example.org:443/v2' });
    expect(clientConfig(await stored(), store.vault).secret()).toBe(secret);
    const swapped = await request(path, 'PUT', { baseUrl: 'https://other.example.org', apiKey: '' });
    expect(swapped.item).toMatchObject({ hasApiKey: false, apiKeyMask: null, lastTestMessage: '域名已变更，请重新填写密钥' });
    expect((await stored()).encryptedSecret).toBeNull();
    await request(path, 'PUT', { baseUrl: 'https://api.example.org/v1', apiKey: secret });
    expect(clientConfig(await stored(), store.vault).secret()).toBe(secret);
    await request(path, 'PUT', { clearApiKey: true });
    await request(path, 'PUT', { extraConfig: { headers: { Authorization: secret } } }, 400);
    await request(path, 'PUT', { mode: 'unknown' }, 400);
    await request(path, 'PUT', { baseUrl: 'https://example.org/?token=' + secret }, 400);
    expect((await request(path + '/test', 'POST')).test).toMatchObject({ ok: true, mode: 'mock' });
    expect((await request(path + '/toggle','POST',{ mode: 'live', enabled: true })).item.mode).toBe('live');
    expect((await request(path + '/test', 'POST')).test.ok).toBe(false);
    expect((await request('/providers')).items.find((i: {id: string}) => i.id === 'llm_primary').lastTestStatus).toBe('error');
    expect((await request('/providers/tiktok_vn_shop/test','POST')).test.message).toBe('需开店授权');
    await store.pg.exec("INSERT INTO provider_configs (id,category,label,protocol) VALUES ('orphan','ai','orphan','unknown')");
    await request('/providers/orphan/test','POST',{},404);
    await request('/providers/orphan','PUT',{},404);
    await request('/providers/nonexistent','PUT',{},404);
    await request('/pipeline/runs','POST',{ siteCode: 'US' },400);
    const tooMany = await request('/pipeline/runs','POST',{ siteCode: 'VN', maxProducts: 101 },400);
    expect(tooMany.error).toBe('每轮最多选 100 个商品');
    const run: PipelineRunView = (await request('/pipeline/runs','POST',{ siteCode: 'VN', triggerMode: 'sandbox' },201)).run;
    expect(run.status).toBe('completed');
    expect(run.summary).toMatchObject({ readyCount: 3, failedCount: 0, blockedCount: 4, outcome: 'ok' });
    expect(JSON.stringify(run.logs)).not.toMatch(/1688_official_ak|\(mock\)|mock_fallback/);
    expect(run.logs.some(l => l.message.includes('演示数据') || l.message.includes('1688 官方接口'))).toBe(true);
    expect(run.steps.map(s => s.key)).toEqual(['signal','dedupe','compliance','sourcing','fx_profit','evidence_media','feishu_sync']);
    expect(run.summary).toMatchObject({ fetched: 7, duplicates: 1, complianceBlocked: 3, sourced: 3, warned: 3, blocked: 0,
      ready: 3, mediaAssets: 33, feishuSynced: 3 });
    expect((await request('/pipeline/runs')).items[0]).toEqual(run);
    expect((await request('/pipeline/runs/' + run.id)).run).toEqual(run);
    const products = await request('/products');
    expect(products.total).toBe(7);
    expect(products.items.map((p: {titleZh: string}) => p.titleZh)).toEqual([
      '双层厨房置物架', '实用双层厨房收纳架', '锂电池充电宝', '布艺单肩包', '耐克运动水壶', '带标志的文具盒', '可折叠洗衣篮',
    ]);
    expect((await request('/products?status=visual_duped')).items[0].visualDupOf).toBeTruthy();
    const blocked = await request('/products?status=compliance_blocked');
    expect(blocked.items.flatMap((i: {riskFlags: string[]}) => i.riskFlags).sort())
      .toEqual(['brand_blacklist','sensitive_cargo','vision_rejected']);
    await request('/products/' + blocked.items[0].id + '/review','POST',{ action: 'approve' },409);
    expect((await request('/products?gate=block')).items).toEqual([]);
    const lowMargin = (await request('/products?q=VN-DEMO-4')).items[0];
    expect(lowMargin.gateResult).toBe('warn');
    expect(lowMargin.evaluation.netMarginRate).toBe('0.231173');
    expect(lowMargin.evaluation).toMatchObject({ hardBlocked: false, blockingReasons: [],
      businessTier: 'test', riskReasons: ['low_margin', 'return_30_loss'],
      businessReasons: ['low_margin'], returnRiskReasons: ['return_30_loss'] });
    const filtered = await request('/products?gate=warn&status=ready&q=' + encodeURIComponent('bếp'));
    expect(filtered.total).toBe(1);
    const product = '/products/' + filtered.items[0].id;
    const { item } = await request(product);
    expect(item.titleZh).toBe('双层厨房置物架');
    expect(item.quotes).toHaveLength(3);
    expect(item.quotes[0]).toMatchObject({ isPrimary: true, unitPriceCny: '12.80' });
    expect(item.evaluation).toMatchObject({ fxToCny: '0.0002812345', gateResult: 'warn', currency: 'VND', netProfitCny: expect.any(String), version: 1 });
    expect(filtered.items[0].evaluation).toEqual(item.evaluation);
    expect(item.evaluation).toMatchObject({ hasUnverifiedRules: true, unverifiedReasons: expect.any(Array),
      netMarginRate: expect.any(String), landedCostCny: expect.any(String), purchaseCny: '12.80',
      domesticShippingCny: '3.00', shippingCny: expect.any(String), commissionCny: expect.any(String),
      transactionFeeCny: expect.any(String), fxLossCny: expect.any(String), chargeableWeightKg: '0.500',
      stressResults: [10,20,30].map(percent => ({ percent, netProfitCny: expect.any(String) })) });
    expect(item.coverUrl).toBe('/api/mock-assets/vn-1.svg');
    expect(item.claimEvidence[0].evidence_url).toBe(item.coverUrl);
    const svg = await fetch('http://127.0.0.1:' + port + item.coverUrl);
    expect(svg.status).toBe(200);
    expect(svg.headers.get('content-type')).toContain('image/svg+xml');
    expect(await svg.text()).toContain('<svg');
    expect(item.evaluation.gateReasons).toContain('fx_unverified');
    expect((await store.pg.query("SELECT rate::text AS rate FROM fx_rates WHERE as_of=current_date AND source='mock'")).rows)
      .toEqual([{ rate: '0.0002812345' }]);
    expect(item.claimEvidence[0].status).toBe('supported');
    expect(item.mediaAssets.filter((a: {assetKind: string}) => a.assetKind === 'set_image')).toHaveLength(6);
    expect(item.mediaAssets.filter((a: {assetKind: string}) => a.assetKind === 'fission')).toHaveLength(5);
    for (const asset of item.mediaAssets) {
      expect(asset.status).toBe('ready');
      expect(asset.storageUrl).toMatch(/^\/api\/mock-assets\/[\w-]+\.svg$/);
      expect(asset.locale).toBe('vi');
      expect(asset.prompt).not.toContain(item.claimEvidence[1].claim);
    }
    expect(item.feishuSynced).toBe(true);
    for (const asset of item.mediaAssets) expect(await request(asset.storageUrl.slice(4))).toContain('<svg');
    await request('/mock-assets/vn-1-unsafe.svg', 'GET', undefined, 404);
    // Simulate an older PGlite file without the demo tariff or transaction fee.
    const oldInput = structuredClone(item.evaluation.inputSnapshot);
    oldInput.rules = oldInput.rules.filter((r: { type: string }) => r.type !== 'transaction_fee');
    const freight = oldInput.rules.find((r: { type: string }) => r.type === 'shipping_rate_card');
    freight.amountCny = null;
    delete freight.perKgCny;
    await store.pg.query("UPDATE profit_evaluations SET fee_breakdown=$1 WHERE product_id=$2",
      [JSON.stringify({ inputSnapshot: oldInput, gateResult: 'warn', netProfitCny: null }), item.id]);
    await store.pg.query("UPDATE products SET cover_url=$1 WHERE id=$2", ['https://sandbox.invalid/vn/1.webp', item.id]);
    const prior = (await request(product)).item;
    expect(prior.coverUrl).toBe(item.coverUrl);
    expect(prior.evaluation.netProfitCny).toBe(item.evaluation.netProfitCny);
    expect(prior.evaluation.hasUnverifiedRules).toBe(true);
    await request(product + '/export?format=zip','POST',undefined,409);
    await request(product + '/export','POST',undefined,409);
    await request(product + '/review','POST',{ action: 'approve' }, 409);
    expect((await request(product + '/review','POST',{ action: 'approve', reviewer: '', note: 'ok', confirmFallbackImage: true })).item)
      .toMatchObject({ status: 'approved', review: { reviewer: 'operator', confirmFallbackImage: true, fallbackImageConfirmed: true } });
    const methodNotAllowed = await fetch('http://127.0.0.1:' + port + '/api' + product + '/export?format=zip');
    expect(methodNotAllowed.status).toBe(405);
    expect(methodNotAllowed.headers.get('allow')).toBe('POST');
    expect(await methodNotAllowed.json()).toEqual({ error: 'method_not_allowed', message: '请使用 POST 发起上架包导出' });
    const pack = await request(product + '/export', 'POST');
    expect(JSON.parse(pack['manifest.json']).images).toHaveLength(11);
    expect(await request(product + '/export?format=csv', 'POST')).toContain(item.titleVi);
    expect(await request(product + '/export?format=profit', 'GET')).toContain('evaluation_id');
    expect(pack['profit-sheet.csv']).toContain('0.0002812345');
    const again = await request('/pipeline/runs','POST',{ triggerMode: 'sandbox' },201);
    expect(again.run.summary.fetched).toBe(0);
    expect((await request(product)).item.status).toBe('approved');
    expect((await request(product + '/review','POST',{ action: 'reject' })).item.status).toBe('rejected');
    await request(product + '/export','POST',undefined,409);
    const evidenceGap = (await request('/products?q=VN-DEMO-4')).items[0];
    await store.pg.exec(`UPDATE products SET status='evaluated', risk_flags=array_append(risk_flags,'missing_evidence') WHERE id=${evidenceGap.id}`);
    const missingEvidence = await request('/products/' + evidenceGap.id + '/review','POST',{ action: 'approve' },409);
    expect(missingEvidence.error).toContain('卖点依据');
    const budget = await request('/budget');
    expect(budget.dailyLimitCny).toBe(50);
    expect(budget.policy).toMatchObject({ dailyLimitCny: 50, effectiveDailyLimitCny: 50, defaultDailyLimitCny: 50 });
    expect(budget.policy.reservedCny).toBe(0);
    expect(budget.policy.settledCny).toBe(0);
    expect(budget.ledger).toEqual([]);
    expect((await request('/budget/policy','PUT',{ dailyLimitCny: 0 })).policy.fuseTripped).toBe(true);
    await request('/budget/policy','PUT',{ dailyLimitCny: -1 },400);
    expect((await request(path,'PUT',{ clearApiKey: true })).item.hasApiKey).toBe(false);
    expect((await stored()).encryptedSecret).toBeNull();
  } finally { lookup.mockRestore(); await api.close(); }
}, 30000);

test('live 中文文案、图片落盘与失败释放、静态文件边界、ZIP 内容及 CRC', async () => {
  const store = await openDatabase('memory://', createVault(''));
  const dir = await mkdtemp(resolve('tests', '.asset-test-'));
  const assets = new GeneratedAssets(join(dir, 'generated-assets'));
  const api = createApi(store, assets);
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  await store.pg.exec("UPDATE provider_configs SET mode='live' WHERE id IN ('llm_primary','image_gen')");
  const rows = await store.configs();
  const configs = rows.map(row => {
    const config = clientConfig(row, store.vault);
    if (row.id === 'llm_primary') {
      return { ...config, mode: 'live' as const, baseUrl: 'https://api.example.org', secret: () => randomBytes(24).toString('hex') };
    }
    // Placeholder fallback is only permitted in explicit mock/sandbox mode (INV-L4A-2).
    if (row.id === 'image_gen') return { ...config, mode: 'mock' as const };
    return config;
  });
  const liveProviderConfigs = rows.map(row => {
    const config = clientConfig(row, store.vault);
    if (['llm_primary', 'image_gen'].includes(row.id)) {
      return { ...config, mode: 'live' as const, baseUrl: 'https://api.example.org', secret: () => randomBytes(24).toString('hex') };
    }
    return config;
  });
  const lookup = vi.spyOn(dns as { lookup: (host: string, options: { all: true }) => Promise<import('node:dns').LookupAddress[]> }, 'lookup')
    .mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
    const { services } = registry(configs, assets);
    // Drive the real live image provider while keeping registry fallback in explicit mock mode.
    services.image = registry(liveProviderConfigs, assets).services.image;
    services.fx = async () => ({ rate: '0.0002812345', source: 'fx_auto', verified: true });
  const upstream = vi.spyOn(globalThis, 'fetch');
  try {
    const copy = { titleVi: '=Kệ bếp', titleZh: '厨房双层收纳架', descriptionVi: 'Kệ bếp', recommendation: 'Thử nghiệm',
      score: 87, claimEvidence: [{ claim: 'Kệ bếp', evidence_type: 'source_image', evidence_url: 'https://example.org/demo.png', status: 'supported' }] };
    const llm = (value: unknown) => Response.json({ choices: [{ message: { content: JSON.stringify(value) } }] });
    upstream.mockResolvedValueOnce(llm({ ...copy, titleZh: undefined }));
    const signals = services.signals;
    services.signals = async limit => (await signals(limit)).map(item => ({ ...item, coverCandidates: ['https://example.org/demo.png'] }));
    const [signal] = await services.signals(1);
    const [quote] = await services.quotes(signal!);
    await expect(services.copy(signal!, quote!)).rejects.toMatchObject({ kind: 'invalid_response' });
    upstream.mockResolvedValueOnce(llm(copy))
      .mockResolvedValueOnce(Response.json({ data: [{ url: 'https://127.0.0.1/secret' }] }))
      .mockResolvedValueOnce(Response.json({ data: [{ url: 'https://img.example.org/large' }] }))
      .mockResolvedValueOnce(new Response(new Uint8Array(2 * 1024 * 1024 + 1)))
      .mockImplementation(async () => Response.json({ data: [{ b64_json: png }] }));
    const run = await executePipeline({ siteCode: 'VN', maxProducts: 1, dailyBudgetCny: 50, triggerMode: 'auto' },
      services, pipelineStore(store));
    expect(run.summary).toMatchObject({ ready: 1, mediaAssets: 11 });
    expect(upstream.mock.calls.some(([url]) => String(url).includes('127.0.0.1'))).toBe(false);
    expect(upstream.mock.calls[4]![1]).toMatchObject({ redirect: 'error', headers: { Accept: 'image/png, image/jpeg, image/webp' } });
    const ledger = await store.ledger();
    expect(ledger.filter(entry => entry.status === 'released')).toHaveLength(1);
    expect((await store.pg.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM api_cost_ledger WHERE status='settled' AND meta->>'uncertainSettled'='true'")).rows)
      .toEqual([{ n: 1 }]);
    expect((await store.pg.query<{ meta: Record<string, unknown> }>(
      "SELECT meta FROM api_cost_ledger WHERE status='settled' AND meta->>'uncertainSettled'='true'")).rows[0]?.meta)
      .toMatchObject({ uncertainSettled: true });
    expect((await store.policy()).reservedCny).toBe(0);
    upstream.mockRestore();
    const port = await listenLoopback(api.server);
    const base = 'http://127.0.0.1:' + port;
    const product = base + '/api/products/1';
    const { item } = await (await fetch(product)).json();
    expect(item.titleZh).toBe(copy.titleZh);
    expect((await (await fetch(base + '/api/products')).json()).items[0].titleZh).toBe(copy.titleZh);
    expect(item.riskFlags).toContain('image_fallback');
    expect(item.mediaAssets[0].storageUrl).toMatch(/^\/api\/mock-assets\//);
    const asset = await fetch(base + item.mediaAssets[2].storageUrl);
    expect(asset.status).toBe(200);
    expect(asset.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await asset.arrayBuffer())).toEqual(Buffer.from(png, 'base64'));
    await writeFile(join(dir, 'outside.png'), Buffer.from(png, 'base64'));
    for (const path of ['../health', '../outside.png', '..%2foutside.png', '..%5coutside.png', 'x.txt', 'a.svg:secret']) {
      const status = await new Promise<number | undefined>((resolve, reject) => {
        get({ host: '127.0.0.1', port, path: '/api/assets/' + path }, res => {
          res.resume();
          resolve(res.statusCode);
        }).on('error', reject);
      });
      expect(status).toBe(404);
    }
    const checkEvidence = async () => (await fetch(product + '/evidence')).json();
    expect(await checkEvidence()).toMatchObject({ passed: false, issues: ['image_fallback'] });
    const denied = await fetch(product + '/review', { method: 'POST', body: '{"action":"approve"}' });
    expect(denied.status).toBe(409);
    expect((await denied.json()).error).toBe('当前商品使用的是占位图，请先替换正式图片或勾选确认占位图风险后再审批');
    const approved = await fetch(product + '/review', { method: 'POST', body: '{"action":"approve","confirmFallbackImage":true}' });
    expect(approved.status).toBe(200);
    expect((await approved.json()).item.review).toMatchObject({ confirmFallbackImage: true, fallbackImageConfirmed: true });
    expect(await checkEvidence()).toMatchObject({ passed: true, issues: [] });
    const zip = await fetch(product + '/export?format=zip', { method: 'POST' });
    expect(zip.status).toBe(200);
    expect(zip.headers.get('content-type')).toBe('application/zip');
    expect(zip.headers.get('content-disposition')).toBe('attachment; filename="product-1-vn.zip"');
    const input = Buffer.from(await zip.arrayBuffer());
    expect(input.readUInt32LE(0)).toBe(0x04034b50);
    const result = spawnSync('python', ['-c', [
      'import io, sys, json, csv, zipfile, base64',
      'z = zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))',
      'assert z.testzip() is None',
      'm = json.loads(z.read("manifest.json"))',
      'assert set(z.namelist()) == {"manifest.json","listing.csv","profit-sheet.csv","profit-sheet.json","README.txt",*m["images"]}',
      'assert m["feeUnverified"] is True and m["fee_unverified"] is True and "费率待核实" in z.read("README.txt").decode("utf-8")',
      'assert csv.DictReader(io.StringIO(z.read("profit-sheet.csv").decode("utf-8"))).fieldnames[0] == "evaluation_id"',
      'assert json.loads(z.read("profit-sheet.json"))["gateResult"] == "warn"',
      'row = next(csv.DictReader(io.StringIO(z.read("listing.csv").decode("utf-8"))))',
      'assert row["title_local"].startswith(chr(39)+"=")',
      'assert [row["image_main"], *row["image_extra"].split("|")] == m["images"]',
      'assert len(m["images"]) == 11',
      'assert all(name.endswith(".png") for name in m["images"])',
      'assert all(z.read(name).startswith(b"\\x89PNG\\r\\n\\x1a\\n") for name in m["images"])',
      'assert all(b"<svg" not in z.read(name) for name in m["images"])',
      'assert all(z.read(name) == base64.b64decode(sys.argv[1]) for name in m["images"][2:])',
    ].join('\n'), png], { input });
    expect(result.status, result.stderr?.toString()).toBe(0);
  } finally {
    upstream.mockRestore();
    lookup.mockRestore();
    await api.close();
    await rm(dir, { recursive: true });
  }
}, 30000);

test('mock 服务不扣预算，演示失败不写台账，补证据后可续跑', async () => {
  const store = await openDatabase('memory://');
  try {
    const worker = createWorker(store);
    const limited = await worker.run({ dailyBudgetCny: 0.15, maxProducts: 1, triggerMode: 'sandbox' });
    expect(limited.summary).toMatchObject({ budgetBlocked: 0, ready: 1, mediaAssets: 11 });
    expect(await store.policy()).toMatchObject({ reservedCny: 0, settledCny: 0 });
    expect(await store.ledger()).toEqual([]);
    const { services, feishu } = registry((await store.configs()).map(row => clientConfig(row, store.vault)));
    const signals = await services.signals(7);
    services.signals = async () => [{ ...signals[3]!, price: 200000 }, signals[6]!];
    const copy = services.copy;
    services.copy = async (item, q) => {
      const c = await copy(item, q);
      if (item.sourceProductId === signals[3]!.sourceProductId) c.claimEvidence = [];
      return c;
    };
    services.image = async () => { throw new Error('provider fault'); };
    services.imageFallback = undefined;
    const run = await executePipeline({ siteCode: 'VN', maxProducts: 2, dailyBudgetCny: 50, triggerMode: 'sandbox' },
      services, pipelineStore(store));
    expect(run.summary.mediaAssets).toBe(0);
    expect((await productDetail(store, 2n))?.riskFlags).toContain('missing_evidence');
    expect(await store.ledger()).toEqual([]);
    expect((await store.policy()).reservedCny).toBe(0);
    expect(feishu.log).toHaveLength(1);
    const resumedServices = registry((await store.configs()).map(row => clientConfig(row, store.vault))).services;
    const allSignals = await resumedServices.signals(7);
    resumedServices.signals = async () => [allSignals[3]!, allSignals[6]!];
    const resumed = await executePipeline({ siteCode: 'VN', maxProducts: 2, dailyBudgetCny: 50, triggerMode: 'sandbox' },
      resumedServices, pipelineStore(store));
    expect(resumed.summary.ready).toBe(2);
    const finished = await productDetail(store, 2n);
    expect(finished?.mediaAssets).toHaveLength(11);
    expect(finished?.quotes).toHaveLength(3);
    expect(finished?.riskFlags).not.toContain('blocked_budget');
    const acrossBatches = await worker.run({ maxProducts: 2 });
    expect(acrossBatches.summary).toMatchObject({ fetched: 1, duplicates: 1, ready: 0 });
    expect((await productDetail(store, 4n))?.visualDupOf).toBe(1);
  } finally { await store.close(); }
}, 30000);
test('演示跑不调用预算清理，不回收正式预占，且每轮最多 100 个商品', async () => {
  const store = await openDatabase('memory://');
  try {
    await store.pg.query(`INSERT INTO api_cost_ledger
      (idempotency_key, budget_bucket, provider, operation, status, cost_cny, currency, budget_day, occurred_at)
      VALUES ('stale-sandbox', 'selection', 'fx_auto', 'fx', 'reserved', 1, 'CNY',
        (now() AT TIME ZONE 'Asia/Shanghai')::date, now() - interval '2 days')`);
    const worker = createWorker(store);
    const policy = vi.spyOn(store, 'policy');
    await expect(worker.run({ maxProducts: 101 })).rejects.toThrow('每轮最多选 100 个商品');
    const run = await worker.run({ maxProducts: 1, triggerMode: 'sandbox' });
    expect(run.summary).toMatchObject({ ready: 1, readyCount: 1, outcome: 'ok' });
    expect(policy).not.toHaveBeenCalled();
    expect((await store.ledger()).find(entry => entry.idempotencyKey === 'stale-sandbox')?.status).toBe('reserved');
  } finally { await store.close(); }
}, 30000);
test('未配置主密钥只能更新非敏感项，保存密钥返回 400', async () => {
  const store = await openDatabase('memory://', createVault(''));
  const api = createApi(store);
  try {
    const port = await listenLoopback(api.server);
    const url = 'http://127.0.0.1:' + port + '/api/providers/llm_primary';
    const put = (body: unknown) => fetch(url, { method: 'PUT', body: JSON.stringify(body) });
    expect((await put({ model: 'test', mode: 'mock' })).status).toBe(200);
    const rejected = await put({ apiKey: randomBytes(16).toString('hex') });
    expect(rejected.status).toBe(400);
    expect(await rejected.text()).toContain('请先设置 APP_MASTER_KEY 环境变量');
    expect((await store.configs()).find(c => c.id === 'llm_primary')?.encryptedSecret).toBeNull();
  } finally { await api.close(); }
}, 30000);
