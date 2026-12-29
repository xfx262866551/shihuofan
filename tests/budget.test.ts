import { expect, test } from 'vitest';
import { testDatabase } from '../packages/db/test/database.js';
import { applyBudget, type BudgetAction } from '../packages/core/src/index.js';

test('50 个并发请求，日上限 10 元，幂等预占、释放与原币结算', async () => {
  const { pg } = await testDatabase();
  try {
    await pg.exec("INSERT INTO budget_policies (budget_bucket,daily_limit) VALUES ('media',10)");
    const run = (action: BudgetAction) => applyBudget(pg, action);
    const reserve = (key: string, maxCny = '1', bucket = 'media') => run({
      type: 'reserve', provider: 'image_gen', operation: 'set_image', bucket, key, maxCny,
    });
    const results = await Promise.all(Array.from({ length: 50 }, (_, i) => reserve(String(i))));
    expect(results.filter(r => r === 'reserved')).toHaveLength(10);
    expect(results.filter(r => r === 'blocked_budget')).toHaveLength(40);
    const [a, b] = results.flatMap((r, i) => r === 'reserved' ? [String(i)] : []);
    if (!a || !b) throw new Error('缺少已预占记录');
    const release = (key: string) => run({ type: 'release', bucket: 'media', key });
    const settle = (costAmount: string) => run({
      type: 'settle', bucket: 'media', key: b, units: '1', currency: 'VND', costAmount, fxToCny: '0.0002801234',
    });
    expect(await release(a)).toBe('released');
    expect(await reserve(a)).toBe('blocked_budget');
    expect(await settle('4000')).toBe('blocked_budget');
    expect(await settle('2000')).toBe('settled');
    expect(await release(b)).toBe('blocked_budget');
    expect(await settle('1000')).toBe('blocked_budget');
    expect(await reserve('too-much', '1.439754')).toBe('blocked_budget');
    expect(await reserve('exact', '1.439753')).toBe('reserved');
    expect((await pg.query("SELECT sum(cost_cny)::text AS spent FROM api_cost_ledger WHERE status <> 'released'")).rows)
      .toEqual([{ spent: '10.000000' }]);
    expect(await reserve('unknown', '1', 'new')).toBe('blocked_budget');
    await pg.exec("UPDATE budget_policies SET daily_limit = 100, monthly_limit = 10 WHERE budget_bucket='media'");
    expect(await reserve('monthly')).toBe('blocked_budget');
  } finally {
    await pg.close();
  }
}, 30000);
