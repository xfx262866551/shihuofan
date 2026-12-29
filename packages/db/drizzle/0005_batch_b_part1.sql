-- Batch B part 1: keep null-safe fee stamps on export receipts and allow uncertain publish jobs.
DO $$
BEGIN
  IF to_regclass('public.export_receipts') IS NOT NULL THEN
    ALTER TABLE "export_receipts" ADD COLUMN IF NOT EXISTS "fee_unverified" boolean DEFAULT false NOT NULL;
    ALTER TABLE "export_receipts" ADD COLUMN IF NOT EXISTS "fee_tier" text DEFAULT 'non_mall' NOT NULL;
    ALTER TABLE "export_receipts" ADD COLUMN IF NOT EXISTS "fee_warning" text;
  END IF;
  IF to_regclass('public.publish_jobs') IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_publish_jobs_status'
      AND conrelid = 'public.publish_jobs'::regclass
      AND pg_get_constraintdef(oid) NOT LIKE '%uncertain%') THEN
      ALTER TABLE "publish_jobs" DROP CONSTRAINT "ck_publish_jobs_status";
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_publish_jobs_status') THEN
      ALTER TABLE "publish_jobs" ADD CONSTRAINT "ck_publish_jobs_status" CHECK (status IN ('queued','leased','running','uncertain','succeeded','failed','dead','blocked_budget','needs_reconcile','cancelled'));
    END IF;
  END IF;
END $$;
