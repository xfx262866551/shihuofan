-- R16 Batch B outbox claims: expiring claims are separate from final completion.
ALTER TABLE "outbox_events" ADD COLUMN IF NOT EXISTS "claimed_by" text;
ALTER TABLE "outbox_events" ADD COLUMN IF NOT EXISTS "claimed_at" timestamp with time zone;
ALTER TABLE "outbox_events" ADD COLUMN IF NOT EXISTS "claim_expires_at" timestamp with time zone;
ALTER TABLE "outbox_events" ADD COLUMN IF NOT EXISTS "quarantined_at" timestamp with time zone;
CREATE INDEX IF NOT EXISTS "idx_outbox_claim_expiry" ON "outbox_events" ("claim_expires_at")
  WHERE published_at IS NULL AND quarantined_at IS NULL;
