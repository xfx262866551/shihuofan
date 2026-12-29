import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { openDatabase, listExportReceipts, seaFeeRules, seaShopSeeds, SEA_SEED_SITE_CODES } from '../src/index.js';

test('0004 迁移幂等：新字段、约束、索引与新站种子，不写新站汇率', async () => {
  const store = await openDatabase('memory://');
  try {
    const migration = readFileSync('packages/db/drizzle/0004_sea_multishop.sql', 'utf8');
    await store.pg.exec(migration);
    await store.pg.exec(migration);
    const shopColumns = (await store.pg.query<{ column_name: string }>(`SELECT column_name FROM information_schema.columns
      WHERE table_name = 'shop_accounts'`)).rows.map(row => row.column_name);
    expect(shopColumns).toEqual(expect.arrayContaining(['listing_tier', 'notes']));
    const receiptColumns = (await store.pg.query<{ column_name: string }>(`SELECT column_name FROM information_schema.columns
      WHERE table_name = 'export_receipts'`)).rows.map(row => row.column_name);
    expect(receiptColumns).toEqual(expect.arrayContaining(['shop_account_id', 'site_code']));
    const indexes = (await store.pg.query<{ indexname: string }>(`SELECT indexname FROM pg_indexes
      WHERE tablename = 'export_receipts'`)).rows.map(row => row.indexname);
    expect(indexes).toContain('idx_export_receipts_site_shop');
    const constraints = (await store.pg.query<{ conname: string }>(`SELECT conname FROM pg_constraint
      WHERE conname IN ('ck_shop_accounts_listing_tier', 'fk_export_receipts_shop_account')`)).rows.map(row => row.conname);
    expect(constraints).toEqual(expect.arrayContaining(['ck_shop_accounts_listing_tier', 'fk_export_receipts_shop_account']));
    await expect(store.pg.exec("UPDATE shop_accounts SET listing_tier = 'invalid' WHERE site_code = 'TH'"))
      .rejects.toThrow(/ck_shop_accounts_listing_tier/);

    expect(seaShopSeeds).toHaveLength(4);
    expect(seaFeeRules).toHaveLength(12);
    const shops = (await store.pg.query<{ site_code: string; shop_ref: string; listing_tier: string; platform: string }>(`
      SELECT site_code, shop_ref, listing_tier, platform FROM shop_accounts
      WHERE site_code IN ('TH','MY','PH','SG') ORDER BY site_code`)).rows;
    expect(shops).toEqual(SEA_SEED_SITE_CODES.slice().sort().map(code => ({
      site_code: code, shop_ref: 'manual-' + code.toLowerCase() + '-company',
      listing_tier: 'non_mall', platform: 'manual_export',
    })));
    const feeCounts = (await store.pg.query<{ site_code: string; count: number; verified: number }>(`
      SELECT site_code, count(*)::int AS count,
        count(*) FILTER (WHERE verified_status = 'unverified')::int AS verified
      FROM fee_rules WHERE site_code IN ('TH','MY','PH','SG') GROUP BY site_code ORDER BY site_code`)).rows;
    expect(feeCounts).toHaveLength(4);
    for (const row of feeCounts) { expect(row).toMatchObject({ count: 3, verified: 3 }); }
    const ruleTypes = (await store.pg.query<{ rule_type: string }>(`
      SELECT DISTINCT rule_type FROM fee_rules WHERE site_code = 'TH' ORDER BY rule_type`)).rows.map(row => row.rule_type);
    expect(ruleTypes).toEqual(['commission', 'shipping_rate_card', 'transaction_fee']);
    expect((await store.pg.query(`SELECT 1 FROM fx_rates WHERE base_currency IN ('THB','MYR','PHP','SGD')`)).rows).toEqual([]);
    expect((await store.pg.query(`SELECT base_currency FROM fx_rates ORDER BY base_currency`)).rows)
      .toEqual([{ base_currency: 'VND' }]);

    const product = await store.pg.query<{ id: number }>(`
      INSERT INTO products(source_provider, source_platform, source_site_code, source_product_id, title, currency)
      VALUES ('manual', 'tiktok_shop', 'TH', 'TH-1', 'สินค้าทดสอบ', 'THB') RETURNING id::int AS id`);
    const shop = await store.pg.query<{ id: string }>(`
      SELECT id::text AS id FROM shop_accounts WHERE shop_ref = 'manual-th-company'`);
    await store.pg.query(`INSERT INTO export_receipts(product_id, export_hash, shop_account_id, site_code)
      VALUES ($1, 'hash-th', $2, 'TH')`, [product.rows[0]!.id, shop.rows[0]!.id]);
    const receipts = await listExportReceipts(store, { siteCode: 'TH', shopAccountId: Number(shop.rows[0]!.id) });
    expect(receipts.total).toBe(1);
    expect(receipts.items[0]).toMatchObject({ siteCode: 'TH', shopAccountId: Number(shop.rows[0]!.id), productTitle: 'สินค้าทดสอบ' });
    expect((await listExportReceipts(store, { siteCode: 'VN' })).total).toBe(0);
  } finally { await store.close(); }
}, 30000);
