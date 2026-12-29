import { randomBytes } from 'node:crypto';
import dns from 'node:dns/promises';
import { expect, test, vi } from 'vitest';
import { createApi } from '../apps/api/src/index.js';
import { listenLoopback } from './support/listen.js';
import { createWorker } from '../apps/worker/src/index.js';
import { openDatabase, productDetail, saveFee, clientConfig, pipelineStore } from '../packages/db/src/index.js';
import { executePipeline } from '../packages/core/src/index.js';
import { EmbeddingProvider, ImageGenProvider, GeneratedAssets, composeWhiteBgAndOverlay, registry } from '../packages/providers/src/index.js';
import { SelectionProvider, SourcingProvider, SourcingProviders, sample, ProviderError } from '../packages/providers/src/index.js';

const config = (id: string, priority = 4) => ({ id, baseUrl: 'https://example.org', enabled: true,
  mode: 'live' as const, priority, model: '', extraConfig: { auth: 'bearer' }, secret: () => '' });
const real = { ...sample(), sourceProductId: '10001', coverUrl: 'https://example.org/1.jpg' };
test('越南榜单分批翻页，明确标注的 VND 不会按美元放大', async () => {
  const pages: number[] = [];
  class Echo extends SelectionProvider {
    protected async request(url: string) {
      const n = Number(new URL(url).searchParams.get('page_num'));
      pages.push(n);
      return Array.from({length: 10}, (_, i) => ({ id: n * 10 + i, title: 'p', price: 499, currency: 'VND' }));
    }
  }
  const found = await new Echo(config('selection_echotik')).call(23);
  expect(pages).toEqual([1,2,3]);
  expect(new Set(found.map(s => s.sourceProductId)).size).toBe(23);
  expect(found[0]?.price).toBe(499);
});
test('真实寻源保留两家报价且排除包装配件，超时不退回演示', async () => {
  let fail = false;
  class Source extends SourcingProvider {
    protected async request() {
      if (fail) throw new ProviderError('timeout');
      return ['包装盒单拍','厨房置物架','置物架'].map((title,i) => ({ title, supplierName: 's'+i, offerId: String(i+1), price: i+1 }));
    }
  }
  const offers = new SourcingProviders([new Source(config('sourcing_apify')),
    new SourcingProvider({...config('sourcing_tmapi',10), mode:'mock'})]);
  expect((await offers.call(real)).map(q=>q.offerId)).toEqual(['2','3']);
  fail = true;
  await expect(offers.call(real)).rejects.toMatchObject({ kind: 'timeout' });
});
test('新类目价卡使旧评估失效，重跑存新版本，过期汇率阻止出包且重复导出仅记一次', async () => {
  const db = await openDatabase('memory://');
  const api = createApi(db);
  try {
    const port=await listenLoopback(api.server);
    const base='http://127.0.0.1:'+port+'/api';
    const product=base+'/products/1';
    const approve=()=>fetch(product+'/review',{method:'POST',body:JSON.stringify({action:'approve',confirmFallbackImage:true})});
    const zip=()=>fetch(product+'/export?format=zip',{method:'POST'});
    const worker=createWorker(db);
    const run=()=>worker.run({triggerMode:'sandbox', maxProducts:1});
    await run();
    await saveFee(db,{ruleType:'commission',platform:'tiktok_shop',siteCode:'VN',categoryScope:sample().categoryPath,
      listingTier:'non_mall',rate:'0.30',effectiveFrom:'2026-01-01',verifiedStatus:'verified'});
    expect((await approve()).status).toBe(409);
    await run();
    const item=await productDetail(db,1n);
    expect(item?.evaluation).toMatchObject({version:2,commissionCny:'15.9460'});
    expect((await approve()).status).toBe(200);
    for (let n=0;n<2;n++) expect((await zip()).status).toBe(200);
    const inline = await fetch(product+'/export?format=zip&inline=1',{method:'POST',headers:{Origin:'http://127.0.0.1:5173'}});
    expect(inline.headers.has('content-disposition')).toBe(false);
    expect(inline.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:5173');
    expect(Buffer.from(await inline.arrayBuffer()).subarray(0,2).toString()).toBe('PK');
    expect((await db.pg.query("select count(*)::int as n from publish_jobs where status='succeeded'")).rows).toEqual([{n:1}]);
    await db.pg.query(`UPDATE fx_rates SET as_of=current_date-9
      WHERE id=(SELECT fx_rate_id FROM profit_evaluations WHERE id=$1)`, [item!.evaluation!.id]);
    expect((await zip()).status).toBe(409);
    const r=await fetch(base+'/pipeline/runs?async=1',{method:'POST',body:JSON.stringify({triggerMode:'sandbox',maxProducts:1})});
    expect(r.status).toBe(202);
    expect((await r.json()).run.status).toBe('running');
  } finally { await api.close(); }
}, 30000);

test('相同图片换链接仍去重，不同图片不误杀，生图请求带文件和正确的分隔符', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  let bytes: Buffer = png;
  class Photo extends EmbeddingProvider { protected async download() { return bytes; } }
  const photo = new Photo(config('embedding_image'));
  const vector = await photo.fingerprint(real);
  expect(await photo.fingerprint({...real,coverUrl:'https://example.org/elsewhere.png'})).toEqual(vector);
  bytes = await composeWhiteBgAndOverlay(png,{sellingPoint:'Kệ bếp'});
  expect(await photo.fingerprint(real)).not.toEqual(vector);
  const assets = new GeneratedAssets();
  vi.spyOn(assets,'save').mockResolvedValue('/api/assets/ok.png');
  const image = new ImageGenProvider({...config('image_gen'),secret:()=> randomBytes(24).toString('hex')},assets);
  vi.spyOn(dns as { lookup: (host:string, options:{all:true})=>Promise<import('node:dns').LookupAddress[]> },'lookup')
    .mockResolvedValue([{address:'8.8.8.8',family:4}]);
  const requests: Request[] = [];
  vi.spyOn(globalThis,'fetch').mockImplementation(async (url,init)=>{
    requests.push(new Request(url,init));
    return init?.method === 'GET' ? new Response(new Uint8Array(png)) : Response.json({data:[{b64_json:png.toString('base64')}]});
  });
  try {
    await image.edit({prompt:'fixture',cutout:real.coverUrl,slot:'main'});
    const upload = requests[1]!;
    expect(upload.url).toMatch(/\/images\/edits$/);
    expect(upload.headers.get('content-type')).toContain('multipart/form-data; boundary=');
    expect((await upload.formData()).get('image')).toBeInstanceOf(Blob);
  } finally { vi.restoreAllMocks(); }
});

test('生图编辑降级文生图时保留站点语言提示', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const assets = new GeneratedAssets();
  vi.spyOn(assets, 'save').mockResolvedValue('/api/assets/fallback-main.png');
  vi.spyOn(dns as { lookup: (host: string, options: { all: true }) => Promise<import('node:dns').LookupAddress[]> }, 'lookup')
    .mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
  const requests: Request[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    requests.push(new Request(url, init));
    if (String(url).endsWith('/v1/images/edits')) {
      return Response.json({ error: { message: 'Use /v1/images/generations' } }, { status: 400 });
    }
    if (init?.method === 'GET') return new Response(new Uint8Array(png));
    return Response.json({ data: [{ b64_json: png.toString('base64') }] });
  });
  try {
    const image = new ImageGenProvider({ ...config('image_gen'), secret: () => randomBytes(24).toString('hex') }, assets);
    const url = await image.edit({ prompt: 'fixture', cutout: real.coverUrl, slot: 'main', siteCode: 'TH' });
    expect(url).toBe('/api/assets/fallback-main.png');
    const generation = requests.find(request => request.url.endsWith('/v1/images/generations'));
    expect(generation).toBeTruthy();
    expect(JSON.parse(await generation!.clone().text())).toMatchObject({
      prompt: expect.stringContaining('Reference image (th):'),
    });
  } finally { vi.restoreAllMocks(); }
});

test('纯经济重算保留已审套图并保持可导出', async () => {
  const db = await openDatabase('memory://');
  const api = createApi(db);
  try {
    const port = await listenLoopback(api.server);
    const base = 'http://127.0.0.1:' + port + '/api';
    const worker = createWorker(db);
    const approve = () => fetch(base + '/products/1/review', {
      method: 'POST', body: JSON.stringify({ action: 'approve', confirmFallbackImage: true }),
    });
    await worker.run({ triggerMode: 'sandbox', maxProducts: 1 });
    expect((await approve()).status).toBe(200);
    const reviewed = async () => (await db.pg.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM media_assets WHERE product_id=1 AND status='reviewed'")).rows[0]!.n;
    const before = await reviewed();
    expect(before).toBeGreaterThan(0);
    await saveFee(db, { ruleType: 'commission', platform: 'tiktok_shop', siteCode: 'VN',
      categoryScope: sample().categoryPath, listingTier: 'non_mall', rate: '0.16',
      effectiveFrom: '2026-01-01', verifiedStatus: 'verified' });
    await worker.run({ triggerMode: 'sandbox', maxProducts: 1 });
    expect(await reviewed()).toBe(before);
    const item = await productDetail(db, 1n);
    expect(item?.mediaAssets.every(asset => asset.reviewStatus === 'reviewed')).toBe(true);
    expect((await approve()).status).toBe(200);
    const zip = await fetch(base + '/products/1/export?format=zip', { method: 'POST' });
    expect(zip.status).toBe(200);
  } finally { await api.close(); }
}, 30000);

test('正式流程按轮限制费用，跨轮累计日账，六张图逐一记账，重新审批须确认真实报价', async () => {
  const db = await openDatabase('memory://');
  const api = createApi(db);
  try {
    await db.pg.exec(`UPDATE fee_rules SET fixed_amount=5 WHERE rule_type='shipping_rate_card';
      UPDATE provider_configs SET mode='live', enabled=true WHERE id in ('image_gen','vision_review','llm_primary')`);
    const services = registry((await db.configs()).map(r=>clientConfig(r,db.vault,true))).services;
    const offer = (await services.quotes(sample()))[0]!;
    services.formal = true;
    services.embeddingModel = 'pixels:128:v1';
    services.dayLimitCny = 50;
    services.live.fx = services.live.sourcing = true;
    services.fx = async () => ({rate:'0.00028',verified:true,source:'fixture'});
    services.quotes = async () => [{...offer,provider:'apify_image',sandbox:false}];
    services.image = async (_,__,slot) => '/api/assets/fixture-'+slot+'.png';
    services.composeMedia = undefined;
    for (const id of [1,2]) {
      services.signals = async () => [{ ...real,sourceProductId:String(id) }];
      services.fingerprint = async () => Array.from({length:768},(_,i)=>i===id?1:0);
      const run = await executePipeline({siteCode:'VN',triggerMode:'auto',maxProducts:1,dailyBudgetCny:0.71},
        services,pipelineStore(db));
      expect(run.summary).toMatchObject({ready:1,mediaAssets:6,budgetBlocked:0,feishuSynced:0});
    }
    expect((await db.policy()).settledCny).toBeCloseTo(1.42);
    // 六张图逐一记账（每品 6 条 image_gen 台账），另有每品 1 条批量 vision_review/media_qa 台账（+2 条）。
    expect((await db.pg.query('select count(distinct cost_ledger_id)::int n from media_assets')).rows).toEqual([{n:12}]);
    expect((await db.pg.query("select count(*)::int n from api_cost_ledger where status='settled'")).rows).toEqual([{n:18}]);
    expect((await db.pg.query("select count(*)::int n, min(cost_cny::float8) min_cost, max(cost_cny::float8) max_cost from api_cost_ledger where provider='vision_review' and operation='media_qa' and status='settled'")).rows)
      .toEqual([{n:2, min_cost:0.03, max_cost:0.03}]);
    const port=await listenLoopback(api.server);
    const approve=(confirmQuote:boolean)=>fetch('http://127.0.0.1:'+port+'/api/products/1/review',
      {method:'POST',body:JSON.stringify({action:'approve',confirmQuote})});
    expect((await approve(false)).status).toBe(409);
    expect((await approve(true)).status).toBe(200);
    expect((await productDetail(db,1n))?.review?.confirmQuote).toBe(true);
  } finally { await api.close(); }
},30000);
