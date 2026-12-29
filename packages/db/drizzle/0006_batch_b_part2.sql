-- R16 Batch B part 2: short-transaction fenced DB lease slots and worker heartbeats.
CREATE SEQUENCE IF NOT EXISTS "job_leases_fencing_seq";

CREATE TABLE IF NOT EXISTS "job_leases" (
  "lease_key" text PRIMARY KEY NOT NULL,
  "slot_kind" text NOT NULL,
  "site_code" text,
  "owner_id" text NOT NULL,
  "fencing_token" bigint DEFAULT nextval('job_leases_fencing_seq') NOT NULL,
  "acquired_at" timestamp with time zone DEFAULT now() NOT NULL,
  "heartbeat_at" timestamp with time zone DEFAULT now() NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "metadata" jsonb DEFAULT '{}'::jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS "idx_job_leases_slot_expiry" ON "job_leases" ("slot_kind", "expires_at");
CREATE INDEX IF NOT EXISTS "idx_job_leases_site_expiry" ON "job_leases" ("slot_kind", "site_code", "expires_at");

CREATE TABLE IF NOT EXISTS "worker_heartbeats" (
  "worker_id" text PRIMARY KEY NOT NULL,
  "role" text DEFAULT 'worker' NOT NULL,
  "last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
  "metadata" jsonb DEFAULT '{}'::jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS "idx_worker_heartbeats_role_seen" ON "worker_heartbeats" ("role", "last_seen_at" DESC);
