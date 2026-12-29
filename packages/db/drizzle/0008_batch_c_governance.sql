-- R17 Batch C governance: audit ledger, distribution records, media blobs, budget counters, 64-bit ids.
-- Idempotent on both fresh PGlite databases and already-migrated PostgreSQL 16 databases.

CREATE TABLE IF NOT EXISTS "media_blobs" (
  "id" bigserial PRIMARY KEY NOT NULL,
  "sha256" text NOT NULL,
  "mime_type" text NOT NULL,
  "byte_size" integer NOT NULL,
  "width" integer,
  "height" integer,
  "storage_path" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "uq_media_blobs_sha256" UNIQUE("sha256")
);
CREATE INDEX IF NOT EXISTS "idx_media_blobs_created" ON "media_blobs" ("created_at" DESC);

ALTER TABLE "media_assets" ADD COLUMN IF NOT EXISTS "blob_id" bigint;
ALTER TABLE "media_assets" ADD COLUMN IF NOT EXISTS "evidence_version" integer DEFAULT 1 NOT NULL;
DO $$
BEGIN
  IF to_regclass('public.media_assets') IS NOT NULL AND to_regclass('public.media_blobs') IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_media_assets_blob'
       AND conrelid = 'public.media_assets'::regclass) THEN
    ALTER TABLE "media_assets" ADD CONSTRAINT "fk_media_assets_blob"
      FOREIGN KEY ("blob_id") REFERENCES "media_blobs"("id") ON DELETE SET NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_media_assets_evidence_version'
     AND conrelid = 'public.media_assets'::regclass) THEN
    ALTER TABLE "media_assets" ADD CONSTRAINT "ck_media_assets_evidence_version" CHECK ("evidence_version" >= 1);
  END IF;
END $$;

-- Regenerated media for the same product slot must not collapse on never-written nullable columns.
DROP INDEX IF EXISTS "uq_media_dedup";
CREATE UNIQUE INDEX IF NOT EXISTS "uq_media_dedup" ON "media_assets" USING btree (
  "product_id", COALESCE("sku_id", 0), COALESCE("site_code", ''), "asset_kind",
  COALESCE("slot", ''), "locale", COALESCE("file_sha256", ''),
  COALESCE("blob_id", 0), md5(COALESCE("storage_url", '')), md5(COALESCE("prompt", '')), "evidence_version"
);
CREATE INDEX IF NOT EXISTS "idx_media_asset_blob" ON "media_assets" ("blob_id") WHERE "blob_id" IS NOT NULL;

CREATE TABLE IF NOT EXISTS "audit_logs" (
  "id" bigserial PRIMARY KEY NOT NULL,
  "occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
  "actor_user_id" bigint,
  "actor_username" text,
  "actor_role" text,
  "action" text NOT NULL,
  "resource_type" text NOT NULL,
  "resource_id" text,
  "site_code" text,
  "outcome" text NOT NULL,
  "ip_address" text,
  "metadata" jsonb DEFAULT '{}'::jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS "idx_audit_logs_occurred" ON "audit_logs" ("occurred_at" DESC);
CREATE INDEX IF NOT EXISTS "idx_audit_logs_action_occurred" ON "audit_logs" ("action", "occurred_at" DESC);

CREATE TABLE IF NOT EXISTS "distribution_records" (
  "id" bigserial PRIMARY KEY NOT NULL,
  "product_id" bigint NOT NULL,
  "site_code" text NOT NULL,
  "shop_account_id" bigint NOT NULL,
  "channel_mode" text DEFAULT 'manual_export' NOT NULL,
  "data_environment" text DEFAULT 'live' NOT NULL,
  "status" text NOT NULL,
  "export_receipt_id" bigint,
  "publish_job_id" bigint,
  "override_by_user_id" bigint,
  "override_reason" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "ck_distribution_records_status" CHECK ("status" IN ('reserved','exported','published','released','uncertain_pending'))
);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_distribution_records_product'
     AND conrelid = 'public.distribution_records'::regclass) THEN
    ALTER TABLE "distribution_records" ADD CONSTRAINT "fk_distribution_records_product"
      FOREIGN KEY ("product_id") REFERENCES "products"("id");
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_distribution_records_shop'
     AND conrelid = 'public.distribution_records'::regclass) THEN
    ALTER TABLE "distribution_records" ADD CONSTRAINT "fk_distribution_records_shop"
      FOREIGN KEY ("shop_account_id") REFERENCES "shop_accounts"("id");
  END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "uq_distribution_active_shop_product"
  ON "distribution_records" ("shop_account_id", "product_id")
  WHERE "status" IN ('reserved','exported','published','uncertain_pending');
CREATE INDEX IF NOT EXISTS "idx_distribution_product_site"
  ON "distribution_records" ("product_id", "site_code", "status");

CREATE TABLE IF NOT EXISTS "budget_counters" (
  "counter_key" text PRIMARY KEY NOT NULL,
  "period_type" text NOT NULL,
  "period_key" text NOT NULL,
  "currency" text DEFAULT 'CNY' NOT NULL,
  "cap_cny" numeric(14, 4) NOT NULL,
  "settled_cny" numeric(14, 4) DEFAULT 0 NOT NULL,
  "reserved_cny" numeric(14, 4) DEFAULT 0 NOT NULL,
  "uncertain_settled_cny" numeric(14, 4) DEFAULT 0 NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "ck_budget_counters_nonneg" CHECK (settled_cny >= 0 AND reserved_cny >= 0 AND uncertain_settled_cny >= 0 AND cap_cny >= 0),
  CONSTRAINT "ck_budget_counters_cap" CHECK (settled_cny + reserved_cny + uncertain_settled_cny <= cap_cny)
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'export_receipts'
       AND column_name = 'product_id' AND data_type = 'integer') THEN
    ALTER TABLE "export_receipts" ALTER COLUMN "product_id" TYPE bigint;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'export_receipts'
       AND column_name = 'evaluation_id' AND data_type = 'integer') THEN
    ALTER TABLE "export_receipts" ALTER COLUMN "evaluation_id" TYPE bigint;
  END IF;
END $$;
