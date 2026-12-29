CREATE TABLE IF NOT EXISTS "provider_configs" (
	"id" text PRIMARY KEY NOT NULL,
	"category" text NOT NULL,
	"label" text NOT NULL,
	"protocol" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"mode" text DEFAULT 'mock' NOT NULL,
	"priority" integer DEFAULT 10 NOT NULL,
	"base_url" text DEFAULT '' NOT NULL,
	"model" text DEFAULT '' NOT NULL,
	"encrypted_secret" text,
	"secret_mask" text,
	"extra_config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"last_test_status" text,
	"last_test_latency_ms" integer,
	"last_test_message" text,
	"last_tested_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ck_provider_mode" CHECK (mode in ('mock','live')),
	CONSTRAINT "ck_provider_priority" CHECK (priority >= 0),
	CONSTRAINT "ck_provider_secret" CHECK ((encrypted_secret IS NULL) = (secret_mask IS NULL))
);
--> statement-breakpoint
INSERT INTO provider_configs (id, category, label, protocol, priority, base_url, model) VALUES
 ('selection_fastmoss','selection','FastMoss','fastmoss',10,'https://openapi.fastmoss.com/product/v1/rank/topSelling',''),
 ('selection_echotik','selection','EchoTik','echotik',20,'',''),
 ('sourcing_1688_official','sourcing','1688 官方 AK','1688_official_ak',10,'',''),
 ('sourcing_tmapi','sourcing','TMAPI','tmapi',20,'https://api.tmapi.top',''),
 ('sourcing_apify','sourcing','Apify','apify_image',30,'',''),
 ('llm_primary','llm','选品评分与越南语文案','openai-completions',10,'',''),
 ('vision_review','vision','视觉预审','openai-completions',10,'',''),
 ('embedding_image','embedding','图片向量','openai-embeddings',10,'',''),
 ('image_gen','image','商品套图与主图裂变','openai-images',10,'',''),
 ('image_matting','matting','商品抠图','matting',10,'',''),
 ('fx_auto','fx','VND → CNY','exchange-rate',10,'https://open.er-api.com/v6/latest/VND',''),
 ('feishu_webhook','feishu','飞书单向通知','feishu-webhook',10,'https://open.feishu.cn/open-apis/bot/v2/hook',''),
 ('tiktok_vn_shop','tiktok','TikTok Shop 越南','oauth',10,'','')
ON CONFLICT (id) DO NOTHING;
