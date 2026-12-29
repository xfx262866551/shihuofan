// Synthetic T51B responses. No requests reach the upstream service.
(() => {
  const capabilities = {
    canManageProviders: true, canManageUsers: false, canViewAuditLogs: false,
    canEditQuote: true, canExport: true, canApproveMedia: true, canPublish: true,
    canOverrideCrossShop: false, canArchive: true,
  };
  const session = { user: {id: 1, displayName: '小林', username: '林', role: 'operator', mustChangePassword: false},
    capabilities, csrfToken: 'fixture' };
  const product = (id, siteCode = 'VN') => ({
    id, siteCode, titleZh: ['','陶瓷茶杯','棉麻收纳袋','演示水壶'][id],
    price: 199000, status: id === 2 ? 'approved' : 'ready', profitConfidence: 'decidable',
    evaluation: { netProfitCny: 12, netMarginPct: 30, gate: 'pass', revenueCny: 40 },
    dataEnvironment: id === 3 ? 'sandbox' : 'live', evidenceVersion: 2,
    capabilities: {canArchive: id !== 1, canExport: id === 2, canPublish: id === 2,
      canEditQuote: id === 1, canApproveMedia: id === 1, canOverrideCrossShop: false},
    sourceImageUrl: 'https://untrusted.invalid/cover.jpg',
    sourceImageProxyUrl: 'http://untrusted.invalid/proxy.jpg',
    exportBlockers: id === 1 ? [{code:'media_stale',message:'media_stale'}, {code:'not_approved',message:'未拍板'}]
      : id === 3 ? [{code:'sandbox_environment',message:'sandbox_environment'}] : [],
  });
  const json = obj => Response.json(obj);
  const delay = ms => new Promise(res => setTimeout(res, ms));
  const pending = new Set();
  const fixture = window.fixture = { requests: [], aborts: [], probes: [], formats: [], phases: [], unexpected: [], pending,
    regenerations: [], version: 2 };
  const slots = ['main','scene','detail','dimensions','usage','package'];
  const qa = (status, message, source = 'vision_review_batch') => [{
    code: 'generated_image_qa', status, message, source, checkedAt: new Date().toISOString(),
  }];
  const checks = [
    qa('pass', '商品外观与实物一致'), [],
    qa('warn', '文字靠近边缘，请核对是否完整'), qa('fail', '尺寸标注与商品规格不符'),
    qa('skipped', '视觉质检调用失败（invalid_response），已记录待人工复核'), qa('pass', '包装文字清晰'),
  ];
  const grid = { id: 7, slot: 'review_grid', assetKind: 'stitched_review', status: 'ready', reviewStatus: 'needs_review',
    storageUrl: '/assets/studio-empty-desk.webp', stale: false, evidenceVersion: 2, complianceChecks: qa('warn', '拼图文字需人工复核') };
  const images = slots.map((slot, i) => ({
    slot, id: i+1, assetKind: 'set_image', status: i===1 ? 'generating' : 'ready', reviewStatus: 'needs_review',
    stale: i===2, evidenceVersion: i===2 ? 1 : 2, complianceChecks: checks[i],
    storageUrl: i===1 ? null : '/assets/studio-empty-desk.webp',
  }));
  // Pause only the selected response until Edge has inspected its loading state.
  if (new URL(location.href).searchParams.get('fixture') === 'boot') fixture.pause = '/auth/me';
  new MutationObserver(() => {
    const phase = document.querySelector('[data-format=zip]')?.dataset.phase;
    if (phase && phase !== fixture.phases.at(-1)) fixture.phases.push(phase);
  }).observe(document, {subtree: true, childList: true});
  window.fetch = async (url, options = {}) => {
    const {pathname, searchParams: q} = new URL(url,location.href);
    const path = pathname.slice(4);
    fixture.requests.push(url);
    const site = q.get('siteCode');
    const body = JSON.parse(options.body || '{}');
    const regenerate = /^\/products\/1\/media\/([a-z]+)\/regenerate$/.exec(path);
    if (regenerate) fixture.regenerations.push([regenerate[1], options.method, options.body, site, options.headers['X-CSRF-Token']]);
    if (fixture.expire === path) return new Response('', {status:401});
    if (fixture.pause === path) {
      fixture.pause = null;
      await new Promise(resolve => { fixture.resume = resolve; });
      fixture.resume = null;
    }
    if (fixture.hold === path) {
      fixture.hold = null;
      pending.add(path);
      options.signal.addEventListener('abort', () => {
        fixture.aborts.push(path);
        pending.delete(path);
      }, {once:true});
      // Simulate a late completion even after cancellation.
      await delay(650);
    }
    if (path === '/auth/me') {
      const mode = new URL(location.href).searchParams.get('fixture');
      fixture.setup = mode === 'setup';
      if (mode === 'existing') return json({authRequired:true,initialized:true,...session,
        user:{...session.user,role:'admin'},capabilities:{...capabilities,canManageProviders:false,canManageUsers:true}});
      return json({authRequired:true,initialized:!fixture.setup,user:null});
    }
    if (path === '/auth/login' || path === '/auth/setup') {
      return json({...session, capabilities: fixture.restricted ? {...capabilities,canManageProviders:false} : capabilities,
        user:{...session.user, role:fixture.role || session.user.role, mustChangePassword:!!fixture.setup}});
    }
    if (path === '/auth/password') return json({...session, capabilities:{...capabilities,canManageProviders:false,canManageUsers:true}});
    if (path === '/health') return json({ok:true,mode:'live'});
    if (path === '/sites') return json({sites:['VN','TH'].map(code => ({code,enabled:true}))});
    if (path === '/budget') return json({policy:{dailyLimitCny:50,settledCny:1,reservedCny:0,remainingCny:49}});
    if (path === '/onboarding') return json({});
    if (path === '/schedule') return json({schedule: {enabled:false, cronExpr:'0 8 * * *', maxProducts:30, dailyBudgetCny:50}});
    if (path === '/pipeline/runs' && options.method === 'POST') {
      fixture.run = {id:'sample', siteCode:body.siteCode, status:'queued', startedAt:new Date().toISOString()};
      return json({run:fixture.run});
    }
    if (path === '/pipeline/runs/sample') {
      const keys = ['signal','dedupe','compliance','sourcing','fx_profit','evidence_media','feishu_sync'];
      const steps = keys.map((key, i) => ({ key, status:fixture.finished || i < 5 ? 'done' : i === 5 ? 'running' : 'pending' }));
      return json({run:{...fixture.run, status:fixture.finished ? 'completed' : 'running', steps}});
    }
    if (['/pipeline/runs','/publish-jobs','/users','/exports'].includes(path)) return json({items:[]});
    if (path === '/products') {
      const items = (q.get('env') === 'sandbox' ? [3] : [1,2]).map(id => product(id,site));
      return json({items, total:items.length, archivedCount:0});
    }
    if (path === '/shops') return json({items:[1,2].map(id => ({id,shopName:id===1?'青瓷店':'靛蓝店',siteCode:site,status:'active',listingTier:'non_mall'}))});
    if (regenerate && slots.includes(regenerate[1])) {
      if (fixture.mediaError) {
        const [status, message] = fixture.mediaError;
        fixture.mediaError = null;
        return Response.json({error:status===403?'forbidden':message, message},{status});
      }
      const slot = regenerate[1];
      if (slot === 'main') {
        fixture.version++;
        // The old main stays in the response, before the new one.
        for (const image of images) image.stale = true;
        Object.assign(grid, {evidenceVersion:fixture.version, storageUrl:'/assets/sail-empty.webp', complianceChecks:[]});
      } else {
        images.splice(images.findIndex(image => image.slot === slot), 1);
      }
      const mediaAsset = { slot, id: 8 + fixture.regenerations.length, assetKind:'set_image', stale:false,
        status:'ready', reviewStatus:'needs_review', evidenceVersion:fixture.version, storageUrl:'/assets/sail-voyage.webp',
        complianceChecks:qa('pass',slot==='main'?'主图主体清晰':'文字完整清晰','vision_review_single') };
      images.push(mediaAsset);
      return json({productId:1, slot, evidenceVersion:fixture.version, mediaAsset,
        staleSlots: images.filter(i => i.stale && i.slot !== 'main').map(i => i.slot)});
    }
    if (/^\/products\/\d+$/.test(path)) {
      const id = Number(path.split('/')[2]);
      const {exportBlockers, evidenceVersion, dataEnvironment, capabilities: grants, ...item} = product(id,site);
      if (fixture.failDetail) {
        fixture.failDetail = false;
        return Response.json({message:'暂时无法读取详情'}, {status:503});
      }
      const mediaAssets = ['main','scene','detail','dimensions','usage','package'].map((slot,i) => ({
        slot,id:i+1,status:'ready',reviewStatus:'approved',stale:id===1 && i===2,evidenceVersion:1,
        storageUrl:['http://untrusted.invalid/a.png','https://untrusted.invalid/b.jpg','data:image/svg+xml,<svg/>','//untrusted.invalid/a','./assets/studio-empty-desk.webp','/assets/studio-login-hero.webp'][i],
      }));
      if (id === 1) {
        if (fixture.archived) item.status = 'archived';
        return json({item:{...item,mediaAssets:[grid,...images],quotes:[],shopDistributions:[]},
          exportBlockers,evidenceVersion:fixture.version,dataEnvironment,capabilities:grants});
      }
      return json({item:{...item,mediaAssets,quotes:[],shopDistributions:[]},exportBlockers,evidenceVersion,dataEnvironment,capabilities:grants});
    }
    if (path.endsWith('/shipping-check')) return json({check:{feasible:'pass',reasons:[]}});
    if (path.endsWith('/shop-evaluation')) {
      const shopId = Number(q.get('shopId'));
      return json({productId:Number(path.split('/')[2]),shopId,shopBound:true,netProfitCny:shopId*8,
        blockers:shopId===1 ? [{code:'fee_rule_missing',message:'请核对本店运费'}] : []});
    }
    if (path.endsWith('/export')) {
      options.signal.addEventListener('abort', () => fixture.aborts.push(path), {once:true});
      fixture.formats.push(body.format);
      await delay(220);
      if (fixture.fail) { fixture.fail = false; return new Response('invalid'); }
      const type = {zip:'application/zip',csv:'text/csv',json:'application/json'}[body.format];
      const data = body.format === 'json' ? '{"listing.csv":"商品","profit-sheet.csv":"利润"}' : '商品';
      return new Response(new ReadableStream({async start(c) {
        await delay(250);
        c.enqueue(new TextEncoder().encode(data));
        c.close();
      }}),{headers:{'Content-Type':type}});
    }
    if (path === '/providers') return json({masterKeyConfigured:true,items:[{id:'image_gen',category:'image',mode:'live',enabled:true,billable:true,hasApiKey:true}]});
    if (path.endsWith('/test')) {
      fixture.probes.push(body);
      return json({test:{ok:true,message:'已连通',probeMode:body.confirmPaidProbe?'paid':'non_billable',costCny:body.confirmPaidProbe?0.1:0}});
    }
    fixture.unexpected.push(path);
    return json({});
  };
})();
