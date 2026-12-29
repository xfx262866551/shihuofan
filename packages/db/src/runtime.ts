import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { vector } from '@electric-sql/pglite-pgvector';
import { drizzle } from 'drizzle-orm/pglite';
import { Pool } from 'pg';
import { drizzle as drizzleNodePg } from 'drizzle-orm/node-postgres';
import { and, eq, sql } from 'drizzle-orm';
import { budgetBucket, createVault, maskSecret, validateOutboundUrl, releaseExpiredReservations, type Vault } from '@selection/core';
import { budgetPolicies, providerConfigs } from './schema.js';
import { assertSchemaCompatible, ensureBaselineSeed, runMigrations } from './migrate.js';

export type ConfigRow = typeof providerConfigs.$inferSelect;
export const DEFAULT_DAILY_BUDGET_CNY = 50;
export function providerView(row: ConfigRow) {
  const { id, category, label, protocol, enabled, mode, priority, baseUrl, model, secretMask,
    extraConfig, lastTestStatus, lastTestLatencyMs, lastTestMessage, lastTestedAt, updatedAt } = row;
  const billable = mode === 'live' && id !== 'tiktok_vn_shop';
  return { id, category, label, protocol, enabled, mode, priority, baseUrl, model,
    hasApiKey: !!row.encryptedSecret, apiKeyMask: secretMask, extraConfig, lastTestStatus,
    lastTestLatencyMs, lastTestMessage, lastTestedAt, updatedAt, billable };
}
export type ProviderConfigView = ReturnType<typeof providerView>;

// A saved credential must never be replayed to another host after a URL-only edit.
function secretContext(id: string, baseUrl: string) {
  return id + ':' + (baseUrl ? new URL(baseUrl).origin : '');
}

export function clientConfig(row: ConfigRow, vault: Vault, sandbox = false) {
  return {
    ...providerView(row), mode: sandbox ? 'mock' as const : row.mode,
    secret: () => !sandbox && row.encryptedSecret
      ? vault.decrypt(row.encryptedSecret, secretContext(row.id, row.baseUrl)) : '',
  };
}

// Node `pg` facade exposing the PGlite surface the stores already use: query/exec/transaction/close.
// A transaction pins one pooled connection (BEGIN ... COMMIT/ROLLBACK), matching the PGlite contract.
function nodePgClient(pool: Pool) {
  const client = {
    query: async <T = Record<string, unknown>>(text: string, params: unknown[] = []) =>
      ({ rows: (await pool.query(text, params as never[])).rows as T[] }),
    exec: async (text: string) => { await pool.query(text); },
    transaction: async <T>(run: (tx: {
      query: (text: string, params: string[]) => Promise<{ rows: Record<string, unknown>[] }>;
      exec: (text: string) => Promise<void>;
    }) => Promise<T>) => {
      const conn = await pool.connect();
      try {
        await conn.query('BEGIN');
        const result = await run({
          query: (text, params) => conn.query(text, params),
          exec: async text => { await conn.query(text); },
        });
        await conn.query('COMMIT');
        return result;
      } catch (e) {
        await conn.query('ROLLBACK').catch(() => undefined);
        throw e;
      } finally {
        conn.release();
      }
    },
    close: () => pool.end(),
  };
  return client as unknown as PGlite;
}

export interface OpenDatabaseOptions {
  existingSnapshot?: boolean;
  autoMigrate?: boolean;
}

export async function openDatabase(location = process.env.DATABASE_URL || process.env.PGLITE_DIR ||
  fileURLToPath(new URL('../../../.tmp/selection-vn', import.meta.url)), vault = createVault(),
  options: OpenDatabaseOptions = {}) {
  // postgres:// uses the node `pg` driver; anything else keeps the PGlite file/memory default.
  // The connection string only ever comes from the caller or DATABASE_URL, never from source.
  const remote = /^postgres(ql)?:/i.test(location);
  const memory = location === 'memory://' || location === ':memory:';
  const dataDir = memory || remote ? undefined : location.startsWith('file:') ? fileURLToPath(location) : resolve(location);
  const pool = remote ? new Pool({ connectionString: location, max: 10 }) : null;
  const pg = pool ? nodePgClient(pool) : new PGlite({ dataDir, extensions: { vector, btree_gist } });
  const nodeDb = pool ? drizzleNodePg(pool) : null;
  const db = nodeDb ? nodeDb as unknown as ReturnType<typeof drizzle> : drizzle(pg);
  const disconnect = () => (pool ? pool.end() : pg.close());
  const backend: 'postgres' | 'pglite-memory' | 'pglite-file' = remote ? 'postgres' : memory ? 'pglite-memory' : 'pglite-file';
  const envAuto = process.env.DB_AUTO_MIGRATE;
  const autoMigrate = options.autoMigrate ?? (envAuto === 'false'
    ? false
    : remote && process.env.NODE_ENV === 'production' && envAuto !== 'true'
      ? false
      : true);
  try {
    if (!options.existingSnapshot && autoMigrate) {
      await runMigrations(pg);
      await assertSchemaCompatible(pg);
      await ensureBaselineSeed(pg);
    } else if (!autoMigrate || !options.existingSnapshot) {
      // Never bypass the compatibility gate when auto-migration is disabled, including snapshots.
      await assertSchemaCompatible(pg);
    }
  } catch (e) {
    await disconnect();
    throw e;
  }
  const configs = () => db.select().from(providerConfigs)
    .orderBy(providerConfigs.category, providerConfigs.priority, providerConfigs.id);
  type Patch = Partial<Pick<ConfigRow, 'mode' | 'priority' | 'enabled' | 'baseUrl' | 'model' | 'extraConfig'>> &
    { apiKey?: string; clearApiKey?: boolean };
  async function configure(id: string, patch: Patch) {
    const { apiKey, clearApiKey, ...fields } = patch;
    if (fields.baseUrl) await validateOutboundUrl(fields.baseUrl);
    return db.transaction(async tx => {
      const [existing] = await tx.select().from(providerConfigs).where(eq(providerConfigs.id, id)).for('update');
      if (!existing) return;
      const context = secretContext(id, fields.baseUrl ?? existing.baseUrl);
      const changed = context !== secretContext(id, existing.baseUrl);
      const key = clearApiKey ? '' : apiKey?.trim();
      const secret = key ? { encryptedSecret: vault.encrypt(key, context), secretMask: maskSecret(key) }
        : clearApiKey || changed ? { encryptedSecret: null, secretMask: null } : {};
      const lastTestMessage = changed && !key && existing.encryptedSecret ? '域名已变更，请重新填写密钥' : null;
      const [updated] = await tx.update(providerConfigs).set({ ...fields, ...secret, updatedAt: new Date(),
        lastTestedAt: null, lastTestLatencyMs: null, lastTestMessage, lastTestStatus: null })
        .where(eq(providerConfigs.id, id)).returning();
      return updated && providerView(updated);
    });
  }
  async function tested(config: ConfigRow, test: { ok: boolean; message: string; latencyMs: number }) {
    const [updated] = await db.update(providerConfigs).set({ lastTestedAt: new Date(), lastTestMessage: test.message,
      lastTestStatus: test.ok ? 'ok' : 'error', lastTestLatencyMs: test.latencyMs })
      .where(and(eq(providerConfigs.id, config.id), sql`date_trunc('milliseconds', updated_at) = ${config.updatedAt.toISOString()}::timestamptz`))
      .returning();
    return updated && providerView(updated);
  }
  const condition = and(eq(budgetPolicies.budgetBucket, budgetBucket), eq(budgetPolicies.currency, 'CNY'));
  async function policy(dailyCapCny?: number) {
    await releaseExpiredReservations(pg, budgetBucket);
    const [p] = (await pg.query<{ daily: string; reserved: string; settled: string; remaining: string; enabled: boolean }>(`
      WITH policy AS (
        SELECT *, (now() AT TIME ZONE day_boundary_tz)::date AS today
        FROM budget_policies WHERE budget_bucket=$1 AND currency='CNY'
      ), usage AS (
        SELECT p.daily_limit, p.monthly_limit, p.enabled,
          coalesce(sum(l.cost_cny) FILTER (WHERE l.status='reserved' AND l.budget_day=p.today),0) AS reserved,
          coalesce(sum(l.cost_cny) FILTER (WHERE l.status='settled' AND l.budget_day=p.today),0) AS settled,
          coalesce(sum(l.cost_cny),0) AS monthly
        FROM policy p LEFT JOIN api_cost_ledger l ON l.budget_bucket=p.budget_bucket
          AND l.status IN ('reserved','settled')
          AND l.budget_day >= date_trunc('month',p.today)
          AND l.budget_day < date_trunc('month',p.today) + interval '1 month'
        GROUP BY p.daily_limit, p.monthly_limit, p.enabled
      )
      SELECT daily_limit::text AS daily, enabled, reserved::text, settled::text,
        greatest(0, least(least(daily_limit, $2::numeric) - reserved - settled, monthly_limit - monthly))::text AS remaining
      FROM usage`, [budgetBucket, dailyCapCny ?? null])).rows;
    if (!p) throw new Error('缺少预算策略');
    const dailyLimitCny = Number(p.daily);
    const effectiveDailyLimitCny = Math.min(dailyLimitCny, dailyCapCny ?? dailyLimitCny);
    return { bucket: budgetBucket, currency: 'CNY', dailyLimitCny, effectiveDailyLimitCny,
      defaultDailyLimitCny: DEFAULT_DAILY_BUDGET_CNY, reservedCny: Number(p.reserved),
      settledCny: Number(p.settled), remainingCny: p.enabled ? Number(p.remaining) : 0, fuseTripped: !p.enabled || Number(p.remaining) === 0 };
  }
  async function setLimit(limit: number) {
    await db.update(budgetPolicies).set({ dailyLimit: String(limit), updatedAt: new Date() }).where(condition);
    return policy();
  }
  type LedgerEntry = {
    id: string; provider: string; operation: string; status: 'reserved' | 'settled' | 'released';
    costCny: number; currency: string; budgetDay: string; occurredAt: Date; settledAt: Date | null; idempotencyKey: string;
  };
  const ledger = async () => (await pg.query<LedgerEntry>(`SELECT id::text, provider, operation, status, cost_cny::float8 AS "costCny",
    currency, budget_day::text AS "budgetDay", occurred_at AS "occurredAt", settled_at AS "settledAt",
    idempotency_key AS "idempotencyKey" FROM api_cost_ledger WHERE budget_bucket=$1 ORDER BY id DESC LIMIT 500`,
  [budgetBucket])).rows;
  return { pg, db, vault, memory, backend, configs, configure, tested, policy, setLimit, ledger, close: disconnect };
}
export type Database = Awaited<ReturnType<typeof openDatabase>>;
