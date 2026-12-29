CREATE EXTENSION IF NOT EXISTS vector;
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS btree_gist;
--> statement-breakpoint
CREATE TABLE "api_cost_ledger" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"idempotency_key" text NOT NULL,
	"budget_bucket" text DEFAULT 'default' NOT NULL,
	"provider" text NOT NULL,
	"operation" text NOT NULL,
	"product_id" bigint,
	"shop_account_id" bigint,
	"units" numeric(14, 4) DEFAULT '1' NOT NULL,
	"unit_cost" numeric(20, 10) DEFAULT '0' NOT NULL,
	"cost_amount" numeric(14, 6) DEFAULT '0' NOT NULL,
	"currency" text DEFAULT 'CNY' NOT NULL,
	"fx_to_cny" numeric(20, 10) DEFAULT '1' NOT NULL,
	"cost_cny" numeric(14, 6) DEFAULT '0' NOT NULL,
	"status" text DEFAULT 'reserved' NOT NULL,
	"budget_day" date DEFAULT ((now() AT TIME ZONE 'Asia/Shanghai')::date) NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "api_cost_ledger_idempotency_key_unique" UNIQUE("idempotency_key"),
	CONSTRAINT "ck_api_cost_ledger_units" CHECK (units > 0),
	CONSTRAINT "ck_api_cost_ledger_unit_cost" CHECK (unit_cost >= 0),
	CONSTRAINT "ck_api_cost_ledger_cost_amount" CHECK (cost_amount >= 0),
	CONSTRAINT "ck_api_cost_ledger_currency" CHECK (currency ~ '^[A-Z]{3}$'),
	CONSTRAINT "ck_api_cost_ledger_fx_to_cny" CHECK (fx_to_cny > 0),
	CONSTRAINT "ck_api_cost_ledger_cost_cny" CHECK (cost_cny >= 0),
	CONSTRAINT "ck_api_cost_ledger_status" CHECK (status IN ('reserved','settled','released')),
	CONSTRAINT "ck_cost_settled" CHECK (status <> 'settled' OR settled_at IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "budget_policies" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"budget_bucket" text NOT NULL,
	"currency" text DEFAULT 'CNY' NOT NULL,
	"day_boundary_tz" text DEFAULT 'Asia/Shanghai' NOT NULL,
	"daily_limit" numeric(14, 4) NOT NULL,
	"monthly_limit" numeric(14, 4),
	"hard_stop" boolean DEFAULT true NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_budget_bucket" UNIQUE("budget_bucket","currency"),
	CONSTRAINT "ck_budget_policies_currency" CHECK (currency ~ '^[A-Z]{3}$'),
	CONSTRAINT "ck_budget_policies_daily_limit" CHECK (daily_limit >= 0),
	CONSTRAINT "ck_budget_policies_monthly_limit" CHECK (monthly_limit IS NULL OR monthly_limit >= 0)
);
--> statement-breakpoint
CREATE TABLE "fee_rules" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"platform" text NOT NULL,
	"site_code" text NOT NULL,
	"rule_type" text NOT NULL,
	"category_scope" text DEFAULT '' NOT NULL,
	"listing_tier" text DEFAULT '' NOT NULL,
	"rate" numeric(9, 6),
	"fixed_amount" numeric(14, 4),
	"threshold_amount" numeric(14, 2),
	"currency" text,
	"weight_band_min_g" integer,
	"weight_band_max_g" integer,
	"calc_basis" text,
	"params" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"verified_status" text DEFAULT 'unverified' NOT NULL,
	"verified_source" text,
	"effective_from" date NOT NULL,
	"effective_to" date,
	"source_note" text,
	"updated_by" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ck_fee_rules_rule_type" CHECK (rule_type IN ('commission','transaction_fee','fixed_fee_low_price','free_shipping_threshold','min_listing_price','shipping_rate_card','fx_loss','other')),
	CONSTRAINT "ck_fee_rules_rate" CHECK (rate IS NULL OR (rate >= 0 AND rate <= 1)),
	CONSTRAINT "ck_fee_rules_fixed_amount" CHECK (fixed_amount IS NULL OR fixed_amount >= 0),
	CONSTRAINT "ck_fee_rules_threshold_amount" CHECK (threshold_amount IS NULL OR threshold_amount >= 0),
	CONSTRAINT "ck_fee_rules_currency" CHECK (currency IS NULL OR currency ~ '^[A-Z]{3}$'),
	CONSTRAINT "ck_fee_rules_weight_band_min_g" CHECK (weight_band_min_g IS NULL OR weight_band_min_g >= 0),
	CONSTRAINT "ck_fee_rules_weight_band_max_g" CHECK (weight_band_max_g IS NULL OR weight_band_max_g >= 0),
	CONSTRAINT "ck_fee_rules_verified_status" CHECK (verified_status IN ('verified','unverified')),
	CONSTRAINT "ck_fee_window" CHECK (effective_to IS NULL OR effective_to >= effective_from),
	CONSTRAINT "ck_fee_band" CHECK (weight_band_max_g IS NULL OR weight_band_min_g IS NULL OR weight_band_max_g >= weight_band_min_g)
);
--> statement-breakpoint
CREATE TABLE "fx_rates" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"base_currency" text NOT NULL,
	"quote_currency" text NOT NULL,
	"rate" numeric(20, 10) NOT NULL,
	"source" text DEFAULT 'manual' NOT NULL,
	"as_of" date NOT NULL,
	"fetched_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_fx_pair_day" UNIQUE("base_currency","quote_currency","as_of"),
	CONSTRAINT "ck_fx_rates_base_currency" CHECK (base_currency ~ '^[A-Z]{3}$'),
	CONSTRAINT "ck_fx_rates_quote_currency" CHECK (quote_currency ~ '^[A-Z]{3}$'),
	CONSTRAINT "ck_fx_rates_rate" CHECK (rate > 0),
	CONSTRAINT "ck_fx_pair" CHECK (base_currency <> quote_currency)
);
--> statement-breakpoint
CREATE TABLE "global_products" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"product_id" bigint NOT NULL,
	"platform" text NOT NULL,
	"global_item_id" text NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_global_item" UNIQUE("platform","global_item_id"),
	CONSTRAINT "ck_global_products_status" CHECK (status IN ('draft','created','published','failed','paused','archived'))
);
--> statement-breakpoint
CREATE TABLE "listing_skus" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"listing_id" bigint NOT NULL,
	"product_sku_id" bigint NOT NULL,
	"seller_sku" text NOT NULL,
	"platform_sku_id" text,
	"price" numeric(14, 2) NOT NULL,
	"currency" text NOT NULL,
	"stock" integer DEFAULT 0 NOT NULL,
	"last_synced_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_listing_sku" UNIQUE("listing_id","seller_sku"),
	CONSTRAINT "ck_listing_skus_price" CHECK (price > 0),
	CONSTRAINT "ck_listing_skus_currency" CHECK (currency ~ '^[A-Z]{3}$'),
	CONSTRAINT "ck_listing_skus_stock" CHECK (stock >= 0)
);
--> statement-breakpoint
CREATE TABLE "media_assets" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"product_id" bigint NOT NULL,
	"sku_id" bigint,
	"site_code" text,
	"asset_kind" text NOT NULL,
	"slot" text,
	"locale" text DEFAULT 'en' NOT NULL,
	"currency" text,
	"claim_evidence" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"generation_mode" text,
	"provider" text,
	"model" text,
	"prompt" text,
	"storage_url" text,
	"file_sha256" char(64),
	"platform_media_uri" text,
	"compliance_checks" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"reviewed_by" text,
	"reviewed_at" timestamp with time zone,
	"cost_ledger_id" bigint,
	"cost_amount" numeric(14, 6) DEFAULT '0' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ck_media_assets_asset_kind" CHECK (asset_kind IN ('source_image','cutout','stitched_review','set_image','fission','video')),
	CONSTRAINT "ck_media_assets_locale" CHECK (locale ~ '^[a-z]{2,3}(-[A-Z]{2})?$'),
	CONSTRAINT "ck_media_assets_currency" CHECK (currency IS NULL OR currency ~ '^[A-Z]{3}$'),
	CONSTRAINT "ck_media_assets_generation_mode" CHECK (generation_mode IN ('cloud_gen','cloud_matting','cpu_matting','programmatic','upload')),
	CONSTRAINT "ck_media_assets_status" CHECK (status IN ('queued','generated','auto_passed','needs_review','reviewed','rejected','archived')),
	CONSTRAINT "ck_media_assets_cost_amount" CHECK (cost_amount >= 0),
	CONSTRAINT "ck_media_reviewed" CHECK (status <> 'reviewed' OR (reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "outbox_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"aggregate_type" text NOT NULL,
	"aggregate_id" bigint NOT NULL,
	"event_type" text NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"dedupe_key" text,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outbox_events_dedupe_key_unique" UNIQUE("dedupe_key")
);
--> statement-breakpoint
CREATE TABLE "platform_listings" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"shop_account_id" bigint NOT NULL,
	"global_product_id" bigint,
	"product_id" bigint NOT NULL,
	"platform" text NOT NULL,
	"site_code" text NOT NULL,
	"evaluation_id" bigint NOT NULL,
	"locale" text,
	"title" text,
	"title_variants" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"description" text,
	"category_id" text,
	"attributes" jsonb,
	"price" numeric(14, 2),
	"currency" text,
	"remote_site_item_id" text,
	"platform_status" text DEFAULT 'draft' NOT NULL,
	"last_error" jsonb,
	"listed_at" timestamp with time zone,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_listing_slot" UNIQUE("shop_account_id","platform","site_code","product_id"),
	CONSTRAINT "ck_platform_listings_price" CHECK (price IS NULL OR price > 0),
	CONSTRAINT "ck_platform_listings_currency" CHECK (currency IS NULL OR currency ~ '^[A-Z]{3}$'),
	CONSTRAINT "ck_platform_listings_platform_status" CHECK (platform_status IN ('draft','exported','listed','paused','rejected','archived'))
);
--> statement-breakpoint
CREATE TABLE "product_skus" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"product_id" bigint NOT NULL,
	"sku_code" text NOT NULL,
	"spec_attrs" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"spec_signature" text NOT NULL,
	"declared_weight_kg" numeric(10, 3),
	"packed_weight_kg" numeric(10, 3),
	"length_cm" numeric(8, 2),
	"width_cm" numeric(8, 2),
	"height_cm" numeric(8, 2),
	"image_url" text,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_sku_code" UNIQUE("product_id","sku_code"),
	CONSTRAINT "ck_product_skus_declared_weight_kg" CHECK (declared_weight_kg IS NULL OR declared_weight_kg > 0),
	CONSTRAINT "ck_product_skus_packed_weight_kg" CHECK (packed_weight_kg IS NULL OR packed_weight_kg > 0),
	CONSTRAINT "ck_product_skus_length_cm" CHECK (length_cm IS NULL OR length_cm > 0),
	CONSTRAINT "ck_product_skus_width_cm" CHECK (width_cm IS NULL OR width_cm > 0),
	CONSTRAINT "ck_product_skus_height_cm" CHECK (height_cm IS NULL OR height_cm > 0),
	CONSTRAINT "ck_product_skus_status" CHECK (status IN ('active','archived'))
);
--> statement-breakpoint
CREATE TABLE "products" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"batch_ref" text,
	"source_provider" text NOT NULL,
	"source_platform" text NOT NULL,
	"source_site_code" text NOT NULL,
	"source_product_id" text NOT NULL,
	"title" text NOT NULL,
	"cover_url" text,
	"category_path" text,
	"currency" text,
	"price" numeric(14, 2),
	"units_sold" integer,
	"gmv" numeric(16, 2),
	"metrics" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"image_embedding" vector(768),
	"embedding_model" text,
	"visual_dup_of" bigint,
	"cargo_type" text DEFAULT 'general' NOT NULL,
	"cert_required" boolean DEFAULT false NOT NULL,
	"manual_override" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'discovered' NOT NULL,
	"risk_flags" text[] DEFAULT '{}' NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_product_source" UNIQUE("source_provider","source_platform","source_site_code","source_product_id"),
	CONSTRAINT "ck_products_currency" CHECK (currency IS NULL OR currency ~ '^[A-Z]{3}$'),
	CONSTRAINT "ck_products_price" CHECK (price IS NULL OR price > 0),
	CONSTRAINT "ck_products_units_sold" CHECK (units_sold IS NULL OR units_sold >= 0),
	CONSTRAINT "ck_products_gmv" CHECK (gmv IS NULL OR gmv >= 0),
	CONSTRAINT "ck_products_cargo_type" CHECK (cargo_type IN ('general','battery','liquid','magnetic','powder','restricted')),
	CONSTRAINT "ck_products_status" CHECK (status IN ('discovered','rule_rejected','visual_duped','compliance_blocked','sourcing','sourced','evaluated','approved','rejected','imaging','ready','archived'))
);
--> statement-breakpoint
CREATE TABLE "profit_evaluation_rules" (
	"evaluation_id" bigint NOT NULL,
	"fee_rule_id" bigint NOT NULL,
	"applied_amount" numeric(14, 4),
	CONSTRAINT "profit_evaluation_rules_evaluation_id_fee_rule_id_pk" PRIMARY KEY("evaluation_id","fee_rule_id")
);
--> statement-breakpoint
CREATE TABLE "profit_evaluations" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"product_id" bigint NOT NULL,
	"sku_id" bigint,
	"quote_id" bigint,
	"platform" text NOT NULL,
	"site_code" text NOT NULL,
	"order_channel" text DEFAULT 'self_operated' NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"sale_price" numeric(14, 2) NOT NULL,
	"merchant_discount" numeric(14, 2) DEFAULT '0' NOT NULL,
	"currency" text NOT NULL,
	"fx_rate_id" bigint,
	"fx_to_cny" numeric(20, 10) NOT NULL,
	"gross_weight_kg" numeric(10, 3),
	"length_cm" numeric(8, 2),
	"width_cm" numeric(8, 2),
	"height_cm" numeric(8, 2),
	"volumetric_divisor" integer DEFAULT 5000 NOT NULL,
	"weight_rounding" text DEFAULT 'ceil_100g' NOT NULL,
	"volumetric_weight_kg" numeric(10, 3),
	"chargeable_weight_kg" numeric(10, 3),
	"landed_cost_cny" numeric(14, 4),
	"fee_breakdown" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"net_profit_cny" numeric(14, 4),
	"net_margin_rate" numeric(8, 6),
	"breakeven_price" numeric(14, 2),
	"breakeven_roi" numeric(10, 3),
	"stress_results" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"sku_min_price" numeric(14, 2),
	"gate_result" text NOT NULL,
	"gate_reasons" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"input_snapshot" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"evaluated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ck_eval_version_line" UNIQUE NULLS NOT DISTINCT("product_id","sku_id","platform","site_code","order_channel","version"),
	CONSTRAINT "ck_profit_evaluations_order_channel" CHECK (order_channel IN ('self_operated','creator')),
	CONSTRAINT "ck_profit_evaluations_version" CHECK (version >= 1),
	CONSTRAINT "ck_profit_evaluations_sale_price" CHECK (sale_price > 0),
	CONSTRAINT "ck_profit_evaluations_merchant_discount" CHECK (merchant_discount >= 0),
	CONSTRAINT "ck_profit_evaluations_currency" CHECK (currency ~ '^[A-Z]{3}$'),
	CONSTRAINT "ck_profit_evaluations_fx_to_cny" CHECK (fx_to_cny > 0),
	CONSTRAINT "ck_profit_evaluations_gross_weight_kg" CHECK (gross_weight_kg IS NULL OR gross_weight_kg > 0),
	CONSTRAINT "ck_profit_evaluations_volumetric_divisor" CHECK (volumetric_divisor > 0),
	CONSTRAINT "ck_profit_evaluations_weight_rounding" CHECK (weight_rounding IN ('none','ceil_100g','ceil_500g')),
	CONSTRAINT "ck_profit_evaluations_volumetric_weight_kg" CHECK (volumetric_weight_kg IS NULL OR volumetric_weight_kg > 0),
	CONSTRAINT "ck_profit_evaluations_chargeable_weight_kg" CHECK (chargeable_weight_kg IS NULL OR chargeable_weight_kg > 0),
	CONSTRAINT "ck_profit_evaluations_landed_cost_cny" CHECK (landed_cost_cny IS NULL OR landed_cost_cny >= 0),
	CONSTRAINT "ck_profit_evaluations_gate_result" CHECK (gate_result IN ('pass','warn','block'))
);
--> statement-breakpoint
CREATE TABLE "publish_jobs" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"shop_account_id" bigint NOT NULL,
	"listing_id" bigint,
	"adapter" text NOT NULL,
	"job_type" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"request_payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"response_payload" jsonb,
	"status" text DEFAULT 'queued' NOT NULL,
	"attempt" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 3 NOT NULL,
	"next_retry_at" timestamp with time zone,
	"locked_by" text,
	"locked_at" timestamp with time zone,
	"lease_expires_at" timestamp with time zone,
	"remote_check_required" boolean DEFAULT false NOT NULL,
	"remote_check_after" timestamp with time zone,
	"error_class" text,
	"last_error" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "publish_jobs_idempotency_key_unique" UNIQUE("idempotency_key"),
	CONSTRAINT "ck_publish_jobs_job_type" CHECK (job_type IN ('publish','sync_price_stock','update','pause')),
	CONSTRAINT "ck_publish_jobs_status" CHECK (status IN ('queued','leased','running','succeeded','failed','dead','blocked_budget','needs_reconcile','cancelled')),
	CONSTRAINT "ck_publish_jobs_attempt" CHECK (attempt >= 0),
	CONSTRAINT "ck_publish_jobs_max_attempts" CHECK (max_attempts >= 1),
	CONSTRAINT "ck_publish_jobs_error_class" CHECK (error_class IS NULL OR error_class IN ('auth','rate_limit','validation','business_conflict','platform_5xx','network','unknown')),
	CONSTRAINT "ck_job_lease" CHECK (lease_expires_at IS NULL OR locked_at IS NOT NULL),
	CONSTRAINT "ck_job_attempt" CHECK (attempt <= max_attempts)
);
--> statement-breakpoint
CREATE TABLE "shop_accounts" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"tenant_key" text DEFAULT 'default' NOT NULL,
	"platform" text NOT NULL,
	"auth_account_ref" text,
	"site_code" text DEFAULT 'NA' NOT NULL,
	"shop_ref" text NOT NULL,
	"shop_name" text,
	"currency" text DEFAULT 'CNY' NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"credentials_enc" "bytea",
	"token_expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_shop_identity" UNIQUE("platform","shop_ref","site_code"),
	CONSTRAINT "ck_shop_accounts_platform" CHECK (platform IN ('manual_export','tiktok_shop','mercadolibre')),
	CONSTRAINT "ck_shop_accounts_currency" CHECK (currency ~ '^[A-Z]{3}$'),
	CONSTRAINT "ck_shop_accounts_status" CHECK (status IN ('pending','active','paused','revoked')),
	CONSTRAINT "ck_shop_site" CHECK (platform <> 'tiktok_shop' OR site_code IN ('TH','VN','MY','PH','SG'))
);
--> statement-breakpoint
CREATE TABLE "supplier_quotes" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"product_id" bigint NOT NULL,
	"sku_id" bigint,
	"spec_signature" text DEFAULT '' NOT NULL,
	"provider" text NOT NULL,
	"offer_id" text NOT NULL,
	"detail_url" text,
	"supplier_name" text,
	"rank_in_product" smallint,
	"is_primary" boolean DEFAULT false NOT NULL,
	"dropship_ok" boolean DEFAULT false NOT NULL,
	"similarity_score" numeric(6, 4),
	"unit_price_cny" numeric(12, 2) NOT NULL,
	"price_ranges" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"moq" integer,
	"sold_count" integer,
	"ship_from" text,
	"declared_weight_kg" numeric(10, 3),
	"packed_weight_kg" numeric(10, 3),
	"weight_source" text DEFAULT 'declared_x_buffer' NOT NULL,
	"package_length_cm" numeric(8, 2),
	"package_width_cm" numeric(8, 2),
	"package_height_cm" numeric(8, 2),
	"raw_payload" jsonb,
	"fetched_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"archived_at" timestamp with time zone,
	CONSTRAINT "uq_quote_offer" UNIQUE("product_id","offer_id","spec_signature"),
	CONSTRAINT "uq_quote_rank" UNIQUE("product_id","rank_in_product"),
	CONSTRAINT "ck_supplier_quotes_provider" CHECK (provider IN ('1688_official_ak','tmapi','apify_image','apify_keyword','manual','csv_import')),
	CONSTRAINT "ck_supplier_quotes_rank_in_product" CHECK (rank_in_product BETWEEN 1 AND 3),
	CONSTRAINT "ck_supplier_quotes_similarity_score" CHECK (similarity_score IS NULL OR (similarity_score >= 0 AND similarity_score <= 1)),
	CONSTRAINT "ck_supplier_quotes_unit_price_cny" CHECK (unit_price_cny > 0),
	CONSTRAINT "ck_supplier_quotes_moq" CHECK (moq IS NULL OR moq > 0),
	CONSTRAINT "ck_supplier_quotes_sold_count" CHECK (sold_count IS NULL OR sold_count >= 0),
	CONSTRAINT "ck_supplier_quotes_declared_weight_kg" CHECK (declared_weight_kg IS NULL OR declared_weight_kg > 0),
	CONSTRAINT "ck_supplier_quotes_packed_weight_kg" CHECK (packed_weight_kg IS NULL OR packed_weight_kg > 0),
	CONSTRAINT "ck_supplier_quotes_weight_source" CHECK (weight_source IN ('declared_x_buffer','packed_measured')),
	CONSTRAINT "ck_supplier_quotes_package_length_cm" CHECK (package_length_cm IS NULL OR package_length_cm > 0),
	CONSTRAINT "ck_supplier_quotes_package_width_cm" CHECK (package_width_cm IS NULL OR package_width_cm > 0),
	CONSTRAINT "ck_supplier_quotes_package_height_cm" CHECK (package_height_cm IS NULL OR package_height_cm > 0),
	CONSTRAINT "ck_quote_measured" CHECK (weight_source <> 'packed_measured' OR packed_weight_kg IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "api_cost_ledger" ADD CONSTRAINT "api_cost_ledger_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "api_cost_ledger" ADD CONSTRAINT "api_cost_ledger_shop_account_id_shop_accounts_id_fk" FOREIGN KEY ("shop_account_id") REFERENCES "public"."shop_accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "global_products" ADD CONSTRAINT "global_products_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "listing_skus" ADD CONSTRAINT "listing_skus_listing_id_platform_listings_id_fk" FOREIGN KEY ("listing_id") REFERENCES "public"."platform_listings"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "listing_skus" ADD CONSTRAINT "listing_skus_product_sku_id_product_skus_id_fk" FOREIGN KEY ("product_sku_id") REFERENCES "public"."product_skus"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_assets" ADD CONSTRAINT "media_assets_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_assets" ADD CONSTRAINT "media_assets_sku_id_product_skus_id_fk" FOREIGN KEY ("sku_id") REFERENCES "public"."product_skus"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_assets" ADD CONSTRAINT "media_assets_cost_ledger_id_api_cost_ledger_id_fk" FOREIGN KEY ("cost_ledger_id") REFERENCES "public"."api_cost_ledger"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_listings" ADD CONSTRAINT "platform_listings_shop_account_id_shop_accounts_id_fk" FOREIGN KEY ("shop_account_id") REFERENCES "public"."shop_accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_listings" ADD CONSTRAINT "platform_listings_global_product_id_global_products_id_fk" FOREIGN KEY ("global_product_id") REFERENCES "public"."global_products"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_listings" ADD CONSTRAINT "platform_listings_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_listings" ADD CONSTRAINT "platform_listings_evaluation_id_profit_evaluations_id_fk" FOREIGN KEY ("evaluation_id") REFERENCES "public"."profit_evaluations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_skus" ADD CONSTRAINT "product_skus_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_visual_dup_of_products_id_fk" FOREIGN KEY ("visual_dup_of") REFERENCES "public"."products"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "profit_evaluation_rules" ADD CONSTRAINT "profit_evaluation_rules_evaluation_id_profit_evaluations_id_fk" FOREIGN KEY ("evaluation_id") REFERENCES "public"."profit_evaluations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "profit_evaluation_rules" ADD CONSTRAINT "profit_evaluation_rules_fee_rule_id_fee_rules_id_fk" FOREIGN KEY ("fee_rule_id") REFERENCES "public"."fee_rules"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "profit_evaluations" ADD CONSTRAINT "profit_evaluations_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "profit_evaluations" ADD CONSTRAINT "profit_evaluations_sku_id_product_skus_id_fk" FOREIGN KEY ("sku_id") REFERENCES "public"."product_skus"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "profit_evaluations" ADD CONSTRAINT "profit_evaluations_quote_id_supplier_quotes_id_fk" FOREIGN KEY ("quote_id") REFERENCES "public"."supplier_quotes"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "profit_evaluations" ADD CONSTRAINT "profit_evaluations_fx_rate_id_fx_rates_id_fk" FOREIGN KEY ("fx_rate_id") REFERENCES "public"."fx_rates"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "publish_jobs" ADD CONSTRAINT "publish_jobs_shop_account_id_shop_accounts_id_fk" FOREIGN KEY ("shop_account_id") REFERENCES "public"."shop_accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "publish_jobs" ADD CONSTRAINT "publish_jobs_listing_id_platform_listings_id_fk" FOREIGN KEY ("listing_id") REFERENCES "public"."platform_listings"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_quotes" ADD CONSTRAINT "supplier_quotes_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_quotes" ADD CONSTRAINT "supplier_quotes_sku_id_product_skus_id_fk" FOREIGN KEY ("sku_id") REFERENCES "public"."product_skus"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_cost_day" ON "api_cost_ledger" USING btree ("budget_bucket","budget_day","status");--> statement-breakpoint
CREATE INDEX "idx_cost_reserved" ON "api_cost_ledger" USING btree ("budget_bucket","budget_day") WHERE status = 'reserved';--> statement-breakpoint
CREATE UNIQUE INDEX "uq_fee_rule_slot" ON "fee_rules" USING btree ("platform","site_code","rule_type","category_scope","listing_tier",COALESCE(weight_band_min_g, -1),"effective_from");--> statement-breakpoint
CREATE INDEX "idx_fee_rules_lookup" ON "fee_rules" USING btree ("platform","site_code","rule_type","effective_from" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "uq_platform_sku" ON "listing_skus" USING btree ("platform_sku_id") WHERE platform_sku_id IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_media_dedup" ON "media_assets" USING btree ("product_id",COALESCE(sku_id, 0),COALESCE(site_code, ''),"asset_kind",COALESCE(slot, ''),"locale",COALESCE(file_sha256, ''));--> statement-breakpoint
CREATE INDEX "idx_media_pending" ON "media_assets" USING btree ("status","updated_at") WHERE status IN ('queued','needs_review');--> statement-breakpoint
CREATE INDEX "idx_outbox_pending" ON "outbox_events" USING btree ("available_at") WHERE published_at IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_listing_remote_item" ON "platform_listings" USING btree ("platform","site_code","remote_site_item_id") WHERE remote_site_item_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_listing_product" ON "platform_listings" USING btree ("product_id","platform","site_code");--> statement-breakpoint
CREATE INDEX "idx_sku_spec" ON "product_skus" USING btree ("product_id","spec_signature");--> statement-breakpoint
CREATE INDEX "idx_products_status" ON "products" USING btree ("status","updated_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "idx_products_embedding" ON "products" USING hnsw ("image_embedding" vector_cosine_ops);--> statement-breakpoint
CREATE INDEX "idx_publish_jobs_queue" ON "publish_jobs" USING btree ("status","next_retry_at") WHERE status IN ('queued','failed','needs_reconcile');--> statement-breakpoint
CREATE INDEX "idx_publish_jobs_lease" ON "publish_jobs" USING btree ("lease_expires_at") WHERE status IN ('leased','running');--> statement-breakpoint
CREATE INDEX "idx_publish_jobs_remote_check" ON "publish_jobs" USING btree ("remote_check_after") WHERE remote_check_required;--> statement-breakpoint
CREATE INDEX "idx_shop_active" ON "shop_accounts" USING btree ("platform","site_code") WHERE status = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "uq_supplier_primary" ON "supplier_quotes" USING btree ("product_id") WHERE is_primary AND archived_at IS NULL;
--> statement-breakpoint
ALTER TABLE fee_rules ADD CONSTRAINT ex_fee_rule_window
  EXCLUDE USING gist (platform WITH =, site_code WITH =, rule_type WITH =,
    category_scope WITH =, listing_tier WITH =,
    int8range(weight_band_min_g, weight_band_max_g, '[]') WITH &&,
    daterange(effective_from, effective_to, '[]') WITH &&);
--> statement-breakpoint
CREATE FUNCTION assert_listing_evaluation() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM profit_evaluations e
    WHERE e.id = NEW.evaluation_id
      AND e.gate_result <> 'block'
      AND e.product_id = NEW.product_id
      AND e.platform = NEW.platform
      AND e.site_code = NEW.site_code
  ) THEN
    RAISE EXCEPTION 'evaluation % is missing, blocked or mismatched (product % platform % site %)',
      NEW.evaluation_id, NEW.product_id, NEW.platform, NEW.site_code;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER trg_listing_evaluation
  BEFORE INSERT OR UPDATE OF evaluation_id, product_id, platform, site_code
  ON platform_listings
  FOR EACH ROW EXECUTE FUNCTION assert_listing_evaluation();
