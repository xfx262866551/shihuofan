import { expect, test } from 'vitest';
import { createWorker } from '../apps/worker/src/index.js';
import { openDatabase, productDetail, regenerateMainImage } from '../packages/db/src/index.js';

test('主图重生成只让其它图位 stale，主图保持最新且仍为 needs_review', async () => {
  const db = await openDatabase('memory://');
  try {
    const worker = createWorker(db);
    await worker.run({ triggerMode: 'sandbox', maxProducts: 1 });
    const before = await productDetail(db, 1n);
    expect(before?.evidenceVersion).toBe(1);
    expect(before!.mediaAssets.filter(asset => asset.slot === 'main')).toHaveLength(1);
    expect(before!.mediaAssets.every(asset => asset.stale === false)).toBe(true);

    const result = await regenerateMainImage(db, 1n, {
      storageUrl: '/api/assets/regenerated-main.png',
      prompt: 'Ảnh sản phẩm (vi) • Ảnh chính • hero shot on a clean white background',
    });
    expect(result).toMatchObject({ productId: 1, evidenceVersion: 2 });

    const after = await productDetail(db, 1n);
    expect(after?.evidenceVersion).toBe(2);
    const fresh = after!.mediaAssets.filter(asset => !asset.stale);
    expect(fresh.map(asset => asset.id)).toEqual([result.assetId]);
    expect(fresh[0]).toMatchObject({ slot: 'main', evidenceVersion: 2, reviewStatus: 'needs_review',
      assetKind: 'set_image' });
    const stale = after!.mediaAssets.filter(asset => asset.id !== result.assetId);
    expect(stale.length).toBeGreaterThan(0);
    expect(stale.every(asset => asset.stale && asset.evidenceVersion === 1)).toBe(true);
    expect(after!.exportBlockers.map(blocker => blocker.code)).toContain('media_stale');

    // 新资产只能是 needs_review，绝不写 auto_passed。
    expect((await db.pg.query<{ n: number }>("select count(*)::int n from media_assets where status='auto_passed'")).rows)
      .toEqual([{ n: 0 }]);
    expect((await db.pg.query<{ n: number }>("select count(*)::int n from media_assets where product_id=1 and slot='main'"))
      .rows).toEqual([{ n: 2 }]);
    // 商品 metrics.evidenceVersion 同步为 N+1=2。
    expect((await db.pg.query<{ v: string }>("select metrics->>'evidenceVersion' v from products where id=1")).rows)
      .toEqual([{ v: '2' }]);

    // 第二次重生成继续升到 3，旧主图随之 stale。
    const second = await regenerateMainImage(db, 1n, { storageUrl: '/api/assets/regenerated-main-2.png', prompt: 'main v3' });
    expect(second.evidenceVersion).toBe(3);
    const third = await productDetail(db, 1n);
    expect(third!.mediaAssets.filter(asset => !asset.stale).map(asset => asset.id)).toEqual([second.assetId]);
    expect(third!.mediaAssets.filter(asset => asset.slot === 'main' && asset.stale)).toHaveLength(2);

    // 已归档商品拒绝重生成；缺参数直接报错。
    await db.pg.exec("update products set status='archived' where id=1");
    await expect(regenerateMainImage(db, 1n, { storageUrl: '/api/assets/x.png', prompt: 'main' })).rejects.toThrow();
    await expect(regenerateMainImage(db, 999n, { storageUrl: '/api/assets/x.png', prompt: 'main' })).rejects.toThrow();
    await expect(regenerateMainImage(db, 1n, { storageUrl: ' ', prompt: '' })).rejects.toThrow();
  } finally {
    await db.close();
  }
}, 30000);
