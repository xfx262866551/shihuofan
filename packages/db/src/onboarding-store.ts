import type { Database } from './runtime.js';
import { FX_FRESHNESS_DAYS, getSiteConfig } from '@selection/core';

interface OnboardingCounts {
  tools: number;
  live_tools: number;
  live_accounts: number;
  fees: number;
  verified: number;
  has_commission: boolean;
  has_transaction_fee: boolean;
  shipping_ready: boolean;
  shipping_invalid: boolean;
  has_core_fees: boolean;
  completed_runs: number;
  products: number;
  approved: number;
  shop_bound: boolean;
  fx_fresh: boolean;
}

// Read one snapshot. Keep credentials, run logs and operator-entered text in the database.
export async function onboardingCounts({ pg, vault }: Database, siteCode = 'VN', listingTier = 'non_mall') {
  const site = getSiteConfig(siteCode);
  const { rows } = await pg.query<Omit<OnboardingCounts, 'has_core_fees'>>(`
    WITH tools AS (
      SELECT id, mode = 'live' AND (id = 'fx_auto' OR ($1 AND encrypted_secret IS NOT NULL)) AS live
      FROM provider_configs WHERE enabled AND id <> 'tiktok_vn_shop'
    ), accounts AS (
      SELECT count(*)::int AS tools, count(*) FILTER (WHERE live)::int AS live_tools,
        count(*) FILTER (WHERE live AND id <> 'fx_auto')::int AS live_accounts
      FROM tools
    ), active_rules AS (
      -- Same active rate cards as pipelineStore.rules for the requested site and tier.
      SELECT * FROM fee_rules WHERE platform = 'tiktok_shop' AND site_code = $2
        AND listing_tier = $3 AND category_scope = ''
        AND effective_from <= (now() AT TIME ZONE 'Asia/Shanghai')::date
        AND (effective_to IS NULL OR effective_to >= (now() AT TIME ZONE 'Asia/Shanghai')::date)
    ), fees AS (
      SELECT count(*)::int AS fees, count(*) FILTER (WHERE verified_status = 'verified')::int AS verified,
        (count(*) FILTER (WHERE rule_type = 'commission') > 0) AS has_commission,
        (count(*) FILTER (WHERE rule_type = 'transaction_fee') > 0) AS has_transaction_fee,
        (count(*) FILTER (WHERE rule_type = 'shipping_rate_card' AND currency = 'CNY'
          AND (fixed_amount IS NOT NULL OR rate IS NOT NULL
            OR coalesce(params->>'perKgCny', '') ~ '^[0-9]+([.][0-9]+)?$'
            OR coalesce(params->>'per_kg_cny', '') ~ '^[0-9]+([.][0-9]+)?$')
        ) > 0) AS shipping_ready,
        (count(*) FILTER (WHERE rule_type = 'shipping_rate_card' AND NOT (
          currency = 'CNY' AND (fixed_amount IS NOT NULL OR rate IS NOT NULL
            OR coalesce(params->>'perKgCny', '') ~ '^[0-9]+([.][0-9]+)?$'
            OR coalesce(params->>'per_kg_cny', '') ~ '^[0-9]+([.][0-9]+)?$')
        )) > 0) AS shipping_invalid
      FROM active_rules
    ), fx AS (
      SELECT EXISTS (
        SELECT 1 FROM fx_rates
        WHERE base_currency = $4 AND quote_currency = 'CNY'
          AND source IN ('manual','fx_auto')
          AND as_of BETWEEN (now() AT TIME ZONE 'UTC')::date - ${FX_FRESHNESS_DAYS}
            AND (now() AT TIME ZONE 'UTC')::date
      ) AS fx_fresh
    ), selection AS (
      SELECT count(*)::int AS completed_runs FROM outbox_events
      WHERE event_type = 'pipeline.finished' AND payload->>'siteCode' = $2 AND payload->>'status' = 'completed'
    ), pool AS (
      -- approved counts products approved for export, not files already downloaded.
      SELECT count(*)::int AS products, count(*) FILTER (WHERE status = 'approved')::int AS approved
      FROM products WHERE source_site_code = $2
    )
    SELECT accounts.*, fees.*, selection.*, pool.*, fx.*, EXISTS (
      SELECT 1 FROM shop_accounts WHERE platform = 'tiktok_shop' AND site_code = $2
        AND status = 'active' AND credentials_enc IS NOT NULL
        AND (token_expires_at IS NULL OR token_expires_at > now())
    ) AS shop_bound
    FROM accounts CROSS JOIN fees CROSS JOIN selection CROSS JOIN pool CROSS JOIN fx
  `, [vault.masterKeyConfigured, site.code, listingTier, site.currency]);
  const row = rows[0]!;
  return { ...row, has_core_fees: row.has_commission && row.has_transaction_fee && row.shipping_ready };
}
