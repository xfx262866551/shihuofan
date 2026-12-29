import { readFileSync } from 'node:fs';
import { migrationsFolder, testDatabase } from './database.js';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { expect, test } from 'vitest';
import { feeRules, fxRates, manualShop, shopAccounts, vnFeeRules, vnFxRate } from '../src/index.js';

test('Phase 1A 迁移可重跑，限制费率重叠和未通过的刊登', async () => {
  const { pg, db } = await testDatabase();
  try {
    const sql = readFileSync(migrationsFolder + '/0000_phase_1a.sql', 'utf8');
    expect(sql.match(/CREATE TABLE /g)).toHaveLength(16);
    expect(sql).not.toMatch(/on delete cascade/i);
    await migrate(db, { migrationsFolder });
    const next = readFileSync(migrationsFolder + '/0001_provider_configs.sql', 'utf8');
    expect(next).not.toMatch(/on delete cascade/i);
    await pg.exec(next);
    expect((await pg.query("SELECT tablename FROM pg_tables WHERE schemaname='public'")).rows).toHaveLength(17);
    expect((await pg.query("SELECT id FROM provider_configs WHERE mode='mock' AND encrypted_secret IS NULL")).rows).toHaveLength(13);
    await expect(pg.exec("UPDATE provider_configs SET mode='invalid'")).rejects.toThrow(/ck_provider_mode/);

    await db.insert(shopAccounts).values(manualShop);
    await db.insert(fxRates).values(vnFxRate);
    await db.insert(feeRules).values(vnFeeRules);
    await expect(pg.exec(`INSERT INTO fee_rules(platform, site_code, rule_type, listing_tier, effective_from)
      VALUES ('tiktok_shop','VN','commission','non_mall','2027-01-01')`)).rejects.toThrow(/ex_fee_rule_window/);
    await pg.exec(`
      INSERT INTO products(source_provider,source_platform,source_site_code,source_product_id,title)
      VALUES ('manual','tiktok_shop','VN','1','Đèn');
      INSERT INTO profit_evaluations(product_id,platform,site_code,sale_price,currency,fx_to_cny,gate_result)
      VALUES (1,'manual_export','VN',200000,'VND',0.0002812345,'block');
    `);
    await expect(pg.exec(`INSERT INTO platform_listings(shop_account_id,product_id,platform,site_code,evaluation_id)
      VALUES (1,1,'manual_export','VN',1)`)).rejects.toThrow(/blocked or mismatched/);
    expect((await pg.query('SELECT fx_to_cny::text AS rate FROM profit_evaluations')).rows)
      .toEqual([{ rate: '0.0002812345' }]);
    const media = "INSERT INTO media_assets(product_id,asset_kind,locale) VALUES (1,'source_image','vi')";
    await pg.exec(media);
    await expect(pg.exec(media)).rejects.toThrow(/uq_media_dedup/);
    await expect(pg.exec(`INSERT INTO publish_jobs(shop_account_id,adapter,job_type,idempotency_key,lease_expires_at)
      VALUES (1,'manual_export','publish','EXP-1',now())`)).rejects.toThrow(/ck_job_lease/);
  } finally {
    await pg.close();
  }
}, 30000);
