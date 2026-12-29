import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createApi } from '../apps/api/src/index.js';
import { openDatabase } from '../packages/db/src/index.js';
import { listenLoopback } from './support/listen.js';

let store: Awaited<ReturnType<typeof openDatabase>>;
let api: ReturnType<typeof createApi>;
let base: string;
beforeAll(async () => {
  store = await openDatabase('memory://');
  vi.stubEnv('WEB_ORIGIN', 'https://console.example.org');
  api = createApi(store);
  const port = await listenLoopback(api.server);
  base = 'http://127.0.0.1:' + port + '/api';
}, 30000);
afterAll(async () => { vi.unstubAllEnvs(); await api?.close(); });

test('CORS 仅接受三个开发地址及显式来源', async () => {
  for (const origin of ['http://localhost:8080','http://127.0.0.1:5174','null','https://console.example.org.evil']) {
    const res = await fetch(base + '/health', { method: 'OPTIONS', headers: { origin } });
    expect(res.status).toBe(403);
    expect(res.headers.has('access-control-allow-origin')).toBe(false);
  }
  for (const origin of ['http://localhost:5173','http://127.0.0.1:5173','http://[::1]:5173','https://console.example.org']) {
    const res = await fetch(base + '/health', { headers: { origin } });
    expect(res.headers.get('access-control-allow-origin')).toBe(origin);
  }
});

test('live 渠道并发测试冷却，mock 不限，异常模式拒绝', async () => {
  const probe = (id: string) => fetch(base + '/providers/' + id + '/test', { method: 'POST' });
  await store.configure('llm_primary', { mode: 'live', enabled: true });
  const results = await Promise.all([probe('llm_primary'), probe('llm_primary')]);
  expect(results.map(r => r.status).sort()).toEqual([200,429]);
  const limited = results.find(r => r.status === 429)!;
  expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
  expect(await limited.text()).toContain('秒');
  await store.configure('vision_review', { mode: 'live' });
  expect((await probe('vision_review')).status).toBe(200);
  await store.configure('llm_primary', { mode: 'mock' });
  for (let i = 0; i < 2; i++) expect((await probe('llm_primary')).status).toBe(200);
  const configs = store.configs;
  const broken = await configs();
  Object.assign(broken.find(c => c.id === 'llm_primary')!, { mode: 'invalid' });
  const spy = vi.spyOn(store, 'configs').mockResolvedValueOnce(broken);
  try { expect((await probe('llm_primary')).status).toBe(400); }
  finally { spy.mockRestore(); }
});

test('model 与嵌套配置共用密钥检测，独立于 API Key', async () => {
  for (const value of ['sk-' + 'x'.repeat(20), 'Bearer demo', 'token=example', 'token-example123']) {
    for (const body of [{ model: value }, { model: value, apiKey: 'other' }, { extraConfig: { options: [value] } }]) {
      const res = await fetch(base + '/providers/embedding_image', { method: 'PUT', body: JSON.stringify(body) });
      expect(res.status).toBe(400);
      expect(await res.text()).not.toContain(value);
    }
  }
});

test('列表和详情不展开私有指标、评估或输入快照的未知字段', async () => {
  const res = await fetch(base + '/pipeline/runs', { method: 'POST', body: JSON.stringify({ siteCode: 'VN', triggerMode: 'sandbox' }) });
  expect(res.status).toBe(201);
  await store.pg.exec(`
    UPDATE products SET metrics = metrics || '{"id":"private-field","internal":"private-field"}'::jsonb;
    UPDATE profit_evaluations SET fee_breakdown = jsonb_set(
      fee_breakdown || '{"debug":"private-field"}'::jsonb, '{inputSnapshot,parcel,raw}', '"private-field"');
  `);
  for (const path of ['/products','/products/1']) {
    const response = await fetch(base + path);
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(JSON.stringify(data)).not.toContain('private-field');
    const first = data.item ?? data.items[0];
    expect(first).not.toHaveProperty('inputSnapshot');
    expect(first.evaluation.netProfitCny).toBe(first.netProfitCny);
  }
}, 30000);

test('配置定位独立于工作目录，显式文件必须存在且不能穿越链接', async () => {
  const dir = await mkdtemp(resolve('tests', '.env-case-'));
  try {
    const file = join(dir, 'fixture');
    await writeFile(file, 'EXAMPLE=');
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(dir);
    const { defaultEnvFile, checkedEnvFile } = await import('../apps/api/src/env-file.js').finally(() => cwd.mockRestore());
    expect(defaultEnvFile).toBe(join(import.meta.dirname, '..', '.env'));
    vi.stubEnv('ENV_FILE', file);
    expect(checkedEnvFile()).toBe(file);
    expect(checkedEnvFile(file)).toBe(file);
    expect(() => checkedEnvFile(file + '.absent')).toThrow();
    expect(() => checkedEnvFile(dir)).toThrow();
    await symlink(file, file + '.link', process.platform === 'win32' ? 'junction' : 'file');
    expect(() => checkedEnvFile(file + '.link')).toThrow();
    await symlink(dir, join(dir, 'alias'), 'junction');
    expect(() => checkedEnvFile(join(dir, 'alias','fixture'))).toThrow();
  } finally { await rm(dir, { recursive: true, force: true }); }
});
