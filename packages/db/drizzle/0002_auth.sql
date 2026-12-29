CREATE TABLE IF NOT EXISTS "users" (
  "id" serial PRIMARY KEY NOT NULL,
  "username" text NOT NULL,
  "display_name" text NOT NULL,
  "password_hash" text NOT NULL,
  "role" text NOT NULL,
  "enabled" boolean DEFAULT true NOT NULL,
  "must_change_password" boolean DEFAULT false NOT NULL,
  "created_by" integer,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "last_login_at" timestamp with time zone,
  CONSTRAINT "uq_users_username" UNIQUE("username"),
  CONSTRAINT "ck_users_username" CHECK (username ~ '^[a-z0-9_.-]{3,32}$'),
  CONSTRAINT "ck_users_role" CHECK (role IN ('admin','operator','viewer')),
  CONSTRAINT "fk_users_created_by" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE SET NULL
);
CREATE TABLE IF NOT EXISTS "user_sessions" (
  "id" serial PRIMARY KEY NOT NULL,
  "user_id" integer NOT NULL,
  "token_hash" text NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "revoked_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "ip_hint" text,
  CONSTRAINT "uq_user_sessions_token_hash" UNIQUE("token_hash"),
  CONSTRAINT "ck_user_sessions_token_hash" CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "fk_user_sessions_user_id" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS "idx_user_sessions_user" ON "user_sessions" ("user_id");
