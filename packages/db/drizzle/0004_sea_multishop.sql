-- R12 multi-site / multi-shop migration (idempotent, runs after 0003 outside journal).
ALTER TABLE "shop_accounts" ADD COLUMN IF NOT EXISTS "listing_tier" text DEFAULT 'non_mall' NOT NULL;
ALTER TABLE "shop_accounts" ADD COLUMN IF NOT EXISTS "notes" text DEFAULT '' NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_shop_accounts_listing_tier') THEN
    ALTER TABLE "shop_accounts" ADD CONSTRAINT "ck_shop_accounts_listing_tier" CHECK ("listing_tier" IN ('non_mall','mall'));
  END IF;
END $$;

DO $$
BEGIN
  IF to_regclass('public.export_receipts') IS NOT NULL THEN
    ALTER TABLE "export_receipts" ADD COLUMN IF NOT EXISTS "shop_account_id" bigint;
    ALTER TABLE "export_receipts" ADD COLUMN IF NOT EXISTS "site_code" text DEFAULT 'VN' NOT NULL;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_export_receipts_shop_account') THEN
      ALTER TABLE "export_receipts" ADD CONSTRAINT "fk_export_receipts_shop_account" FOREIGN KEY ("shop_account_id") REFERENCES "shop_accounts"("id") ON DELETE SET NULL;
    END IF;
    CREATE INDEX IF NOT EXISTS "idx_export_receipts_site_shop" ON "export_receipts" ("site_code", "shop_account_id", "exported_at" DESC);
  END IF;
END $$;
