CREATE TABLE IF NOT EXISTS "selection_schedules" (
  "id" serial PRIMARY KEY NOT NULL,
  "site_code" text DEFAULT 'VN' NOT NULL,
  "enabled" boolean DEFAULT false NOT NULL,
  "cron_expr" text DEFAULT '0 8 * * *' NOT NULL,
  "timezone" text DEFAULT 'Asia/Shanghai' NOT NULL,
  "max_products" integer DEFAULT 10 NOT NULL,
  "daily_budget_cny" numeric(12, 2) DEFAULT 10 NOT NULL,
  "trigger_mode" text DEFAULT 'auto' NOT NULL,
  "last_run_at" timestamp with time zone,
  "next_run_at" timestamp with time zone,
  "last_run_id" text,
  "updated_by" text,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "uq_selection_schedules_site" UNIQUE("site_code"),
  CONSTRAINT "ck_selection_schedules_trigger_mode" CHECK (trigger_mode IN ('auto','sandbox')),
  CONSTRAINT "ck_selection_schedules_max_products" CHECK (max_products BETWEEN 1 AND 100),
  CONSTRAINT "ck_selection_schedules_daily_budget" CHECK (daily_budget_cny >= 0.5 AND daily_budget_cny <= 500)
);
CREATE TABLE IF NOT EXISTS "export_receipts" (
  "id" serial PRIMARY KEY NOT NULL,
  "product_id" integer NOT NULL,
  "evaluation_id" integer,
  "evaluation_version" integer,
  "export_hash" text NOT NULL,
  "file_manifest" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "zip_size_bytes" integer DEFAULT 0 NOT NULL,
  "exported_by" text,
  "exported_at" timestamp with time zone DEFAULT now() NOT NULL,
  "listing_status" text DEFAULT 'exported' NOT NULL,
  "platform_listing_url" text,
  "platform_item_id" text,
  "receipt_note" text,
  "updated_by" text,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "fk_export_receipts_product" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE CASCADE,
  CONSTRAINT "fk_export_receipts_evaluation" FOREIGN KEY ("evaluation_id") REFERENCES "profit_evaluations"("id") ON DELETE SET NULL,
  CONSTRAINT "ck_export_receipts_listing_status" CHECK (listing_status IN ('exported','listed','failed','abandoned')),
  CONSTRAINT "ck_export_receipts_zip_size" CHECK (zip_size_bytes >= 0)
);
CREATE INDEX IF NOT EXISTS "idx_export_receipts_product" ON "export_receipts" ("product_id", "exported_at" DESC);
CREATE INDEX IF NOT EXISTS "idx_export_receipts_status" ON "export_receipts" ("listing_status", "exported_at" DESC);
