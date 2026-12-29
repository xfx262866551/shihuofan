import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sql } from 'drizzle-orm';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { vector } from '@electric-sql/pglite-pgvector';
import { Pool } from 'pg';
import { manualShop, vnFeeRules, vnFxRate } from './seed-vn.js';
import { seaFeeRules, seaShopSeeds } from './seed-sea.js';

export interface MigrationEntry {
  version: number;
  versionKey: string;
  file: string;
}

export const MIGRATION_ENTRIES: readonly MigrationEntry[] = [
  { version: 0, versionKey: '0000', file: '0000_phase_1a.sql' },
  { version: 1, versionKey: '0001', file: '0001_provider_configs.sql' },
  { version: 2, versionKey: '0002', file: '0002_auth.sql' },
  { version: 3, versionKey: '0003', file: '0003_r10_ops.sql' },
  { version: 4, versionKey: '0004', file: '0004_sea_multishop.sql' },
  { version: 5, versionKey: '0005', file: '0005_batch_b_part1.sql' },
  { version: 6, versionKey: '0006', file: '0006_batch_b_part2.sql' },
  { version: 7, versionKey: '0007', file: '0007_batch_b_outbox_claims.sql' },
  { version: 8, versionKey: '0008', file: '0008_batch_c_governance.sql' },
] as const;

// Expand-contract compatibility window: runtime may briefly lag behind or lead the newest schema by one step.
export const MIN_COMPAT_SCHEMA_VERSION = 7;
export const MAX_COMPAT_SCHEMA_VERSION = 8;
export const CURRENT_SCHEMA_VERSION = 8;

export class SchemaIncompatibleError extends Error {
  constructor(message: string, readonly appliedVersion: number | null) {
    super(message);
    this.name = 'SchemaIncompatibleError';
  }
}

export class MigrationChecksumError extends Error {
  constructor(versionKey: string) {
    super('Migration checksum changed after it was applied: ' + versionKey);
    this.name = 'MigrationChecksumError';
  }
}

export interface MigrationQueryResult<T = Record<string, unknown>> { rows: T[]; }
export interface MigrationTransaction {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<MigrationQueryResult<T>>;
  exec?(text: string): Promise<void>;
}
export interface MigrationRunner {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<MigrationQueryResult<T>>;
  transaction<T>(run: (tx: MigrationTransaction) => Promise<T>): Promise<T>;
}

const MIGRATION_LOCK_KEY = 'selection:schema_migrations';
const migrationsFolder = fileURLToPath(new URL('../drizzle', import.meta.url));

function rowsOf<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  if (result && typeof result === 'object' && 'rows' in result) {
    const rows = (result as { rows?: unknown }).rows;
    return Array.isArray(rows) ? rows as T[] : [];
  }
  return [];
}

export function migrationChecksum(file: string): string {
  return createHash('sha256').update(readFileSync(resolve(migrationsFolder, file))).digest('hex');
}

// Normalize PGlite / node-pg / runtime pg facades to a dedicated transactional runner.
export function asMigrationRunner(target: unknown): MigrationRunner {
  const source = target && typeof target === 'object' && 'pg' in target
    ? (target as { pg: unknown }).pg : target;
  if (!source || typeof source !== 'object'
    || typeof (source as { query?: unknown }).query !== 'function'
    || typeof (source as { transaction?: unknown }).transaction !== 'function') {
    throw new TypeError('Migration target must support query() and transaction()');
  }
  const pg = source as {
    query: (text: string, params?: unknown[]) => Promise<unknown>;
    transaction: <T>(run: (tx: MigrationTransaction) => Promise<T>) => Promise<T>;
  };
  return {
    query: async <T>(text: string, params: unknown[] = []) => ({ rows: rowsOf<T>(await pg.query(text, params)) }),
    transaction: async <T>(run: (tx: MigrationTransaction) => Promise<T>) => pg.transaction(async tx => {
      const query = async <R>(text: string, params: unknown[] = []) => ({
        rows: rowsOf<R>(await tx.query(text, params)),
      });
      const exec = typeof tx.exec === 'function'
        ? async (text: string) => { await tx.exec!(text); }
        : async (text: string) => {
          for (const statement of splitSqlStatements(text)) await tx.query(statement, []);
        };
      return run({ query, exec });
    }),
  };
}

// Split SQL only when the driver lacks multi-statement exec; handles quotes, comments and dollar bodies.
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let start = 0;
  let i = 0;
  const push = (end: number) => {
    const text = sql.slice(start, end).trim();
    if (text && !/^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*$/.test(text)) statements.push(text);
  };
  while (i < sql.length) {
    const c = sql[i]!;
    const next = sql[i + 1];
    if (c === '-' && next === '-') {
      const lineEnd = sql.indexOf('\n', i + 2);
      i = lineEnd < 0 ? sql.length : lineEnd + 1;
      continue;
    }
    if (c === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2);
      i = end < 0 ? sql.length : end + 2;
      continue;
    }
    if (c === "'") {
      i++;
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") { i += 2; continue; }
          i++; break;
        }
        if (sql[i] === '\\') i++;
        i++;
      }
      continue;
    }
    if (c === '"') {
      i++;
      while (i < sql.length) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') { i += 2; continue; }
          i++; break;
        }
        i++;
      }
      continue;
    }
    if (c === '$') {
      const match = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (match) {
        const tag = match[0];
        const end = sql.indexOf(tag, i + tag.length);
        i = end < 0 ? sql.length : end + tag.length;
        continue;
      }
    }
    if (c === ';') {
      push(i);
      start = i + 1;
    }
    i++;
  }
  push(sql.length);
  return statements;
}

async function execMigrationSql(tx: MigrationTransaction, sql: string) {
  if (typeof tx.exec === 'function') {
    await tx.exec(sql);
    return;
  }
  for (const statement of splitSqlStatements(sql)) await tx.query(statement, []);
}

async function ensureLedger(tx: MigrationTransaction) {
  await tx.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version text PRIMARY KEY,
    checksum text NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`);
}

async function baselineSatisfied(tx: MigrationTransaction, version: number): Promise<boolean> {
  const queries: Record<number, string> = {
    0: "SELECT to_regclass('public.products') IS NOT NULL AND to_regclass('public.shop_accounts') IS NOT NULL AS ok",
    1: "SELECT to_regclass('public.provider_configs') IS NOT NULL AS ok",
    2: "SELECT to_regclass('public.users') IS NOT NULL AND to_regclass('public.user_sessions') IS NOT NULL AS ok",
    3: "SELECT to_regclass('public.selection_schedules') IS NOT NULL AND to_regclass('public.export_receipts') IS NOT NULL AS ok",
    4: `SELECT
      EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='shop_accounts' AND column_name='listing_tier')
      AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='export_receipts' AND column_name='shop_account_id')
      AND EXISTS (SELECT 1 FROM pg_constraint WHERE conname='ck_shop_accounts_listing_tier') AS ok`,
    5: `SELECT
      EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='export_receipts' AND column_name='fee_unverified')
      AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='publish_jobs' AND column_name='status')
      AND EXISTS (SELECT 1 FROM pg_constraint WHERE conname='ck_publish_jobs_status'
        AND conrelid='public.publish_jobs'::regclass AND pg_get_constraintdef(oid) LIKE '%uncertain%') AS ok`,
    6: "SELECT to_regclass('public.job_leases') IS NOT NULL AND to_regclass('public.worker_heartbeats') IS NOT NULL AND to_regclass('public.job_leases_fencing_seq') IS NOT NULL AS ok",
    7: `SELECT
      EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='outbox_events' AND column_name='claimed_by')
      AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='outbox_events' AND column_name='quarantined_at')
      AND to_regclass('public.idx_outbox_claim_expiry') IS NOT NULL AS ok`,
    8: `SELECT
      to_regclass('public.audit_logs') IS NOT NULL
      AND to_regclass('public.distribution_records') IS NOT NULL
      AND to_regclass('public.media_blobs') IS NOT NULL
      AND to_regclass('public.budget_counters') IS NOT NULL
      AND to_regclass('public.uq_distribution_active_shop_product') IS NOT NULL
      AND EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_budget_counters_cap'
        AND conrelid = to_regclass('public.budget_counters'))
      AND EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_budget_counters_nonneg'
        AND conrelid = to_regclass('public.budget_counters'))
      AND to_regclass('public.uq_media_dedup') IS NOT NULL
      AND EXISTS (SELECT 1 FROM pg_class c
        WHERE c.oid = to_regclass('public.uq_media_dedup')
          AND pg_get_indexdef(c.oid) ILIKE '%md5(%')
      AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='media_assets' AND column_name='blob_id')
      AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='media_assets' AND column_name='evidence_version')
      AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='export_receipts' AND column_name='product_id' AND data_type='bigint')
      AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='export_receipts' AND column_name='evaluation_id' AND data_type='bigint') AS ok`,
  };
  const query = queries[version];
  if (!query) return false;
  const result = await tx.query<{ ok: boolean }>(query);
  const row = result.rows[0];
  return row?.ok === true;
}

export interface MigrationResult {
  applied: string[];
  adopted: string[];
  alreadyApplied: string[];
  currentVersion: number;
}

async function migrateWithRunner(runner: MigrationRunner): Promise<MigrationResult> {
  return runner.transaction(async tx => {
    // Serialize concurrent api/worker boots on one database-level advisory lock.
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [MIGRATION_LOCK_KEY]);
    await ensureLedger(tx);
    const appliedRows = (await tx.query<{ version: string; checksum: string | null }>(
      'SELECT version, checksum FROM schema_migrations ORDER BY version')).rows;
    const applied = new Map(appliedRows.map(row => [row.version, row.checksum]));
    const result: MigrationResult = { applied: [], adopted: [], alreadyApplied: [], currentVersion: 0 };
    const ordered = [...MIGRATION_ENTRIES].sort((a, b) => a.version - b.version);
    for (const entry of ordered) {
      const checksum = migrationChecksum(entry.file);
      if (applied.has(entry.versionKey)) {
        const recorded = applied.get(entry.versionKey);
        if (recorded && recorded !== checksum) throw new MigrationChecksumError(entry.versionKey);
        result.alreadyApplied.push(entry.versionKey);
        continue;
      }
      if (await baselineSatisfied(tx, entry.version)) {
        await tx.query('INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2) ON CONFLICT (version) DO NOTHING',
          [entry.versionKey, checksum]);
        result.adopted.push(entry.versionKey);
        continue;
      }
      const sql = readFileSync(resolve(migrationsFolder, entry.file), 'utf8');
      await execMigrationSql(tx, sql);
      await tx.query('INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2) ON CONFLICT (version) DO NOTHING',
        [entry.versionKey, checksum]);
      result.applied.push(entry.versionKey);
    }
    const finalRows = (await tx.query<{ version: string }>('SELECT version FROM schema_migrations')).rows;
    result.currentVersion = finalRows.reduce((max, row) => {
      const value = /^\d+$/.test(row.version) ? Number(row.version) : 0;
      return value > max ? value : max;
    }, 0);
    return result;
  });
}

export async function runMigrations(target: unknown): Promise<MigrationResult> {
  return migrateWithRunner(asMigrationRunner(target));
}
export const migrateDatabase = runMigrations;
export const migrate = runMigrations;

// Fresh Docker/PostgreSQL stacks run the migrator CLI with DB_AUTO_MIGRATE=false, so baseline
// seed rows must be written here as well as from openDatabase()'s auto-migrate path.
export async function ensureBaselineSeed(target: unknown): Promise<void> {
  const runner = asMigrationRunner(target);
  await runner.transaction(async tx => {
    for (const rawShop of [manualShop, ...seaShopSeeds]) {
      const shop = rawShop as Record<string, unknown>;
      await tx.query(
        `INSERT INTO shop_accounts (platform, site_code, currency, shop_ref, shop_name, listing_tier, notes, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING`,
        [shop.platform, shop.siteCode, shop.currency, shop.shopRef, shop.shopName ?? null,
          shop.listingTier ?? 'non_mall', shop.notes ?? '', shop.status ?? 'active']);
    }
    for (const rawRule of [...vnFeeRules, ...seaFeeRules]) {
      const rule = rawRule as Record<string, unknown>;
      await tx.query(
        `INSERT INTO fee_rules (platform, site_code, listing_tier, rule_type, rate, fixed_amount,
           currency, calc_basis, verified_status, effective_from, effective_to, source_note, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::date, $11::date, $12, $13)
         ON CONFLICT DO NOTHING`,
        [rule.platform, rule.siteCode, rule.listingTier ?? '', rule.ruleType,
          rule.rate ?? null, rule.fixedAmount ?? null, rule.currency ?? null,
          rule.calcBasis ?? null, rule.verifiedStatus ?? 'unverified', rule.effectiveFrom,
          rule.effectiveTo ?? null, rule.sourceNote ?? null, rule.updatedBy ?? null]);
    }
    const fxCount = await tx.query<{ count: number | string }>('SELECT count(*)::int AS count FROM fx_rates');
    if (Number(fxCount.rows[0]?.count ?? 0) === 0) {
      await tx.query(
        `INSERT INTO fx_rates (base_currency, quote_currency, rate, as_of, source)
         VALUES ($1, $2, $3, $4::date, $5) ON CONFLICT DO NOTHING`,
        [vnFxRate.baseCurrency, vnFxRate.quoteCurrency, vnFxRate.rate, vnFxRate.asOf, vnFxRate.source]);
    }
    await tx.query(
      `INSERT INTO budget_policies (budget_bucket, currency, daily_limit)
       VALUES ('selection', 'CNY', $1::numeric) ON CONFLICT DO NOTHING`, ['50']);
  });
}

async function schemaVersions(target: unknown): Promise<string[]> {
  const source = target && typeof target === 'object' && 'pg' in target
    ? (target as { pg: unknown }).pg : target;
  if (!source || typeof source !== 'object') throw new SchemaIncompatibleError('Database handle is missing', null);
  const maybeQuery = (source as { query?: unknown }).query;
  if (typeof maybeQuery === 'function') {
    try {
      const rows = rowsOf<{ version: string }>(await (maybeQuery as
        (text: string, params?: unknown[]) => Promise<unknown>).call(source,
        'SELECT version FROM schema_migrations ORDER BY version'));
      return rows.map(row => String(row.version));
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === '42P01' || /schema_migrations.*does not exist/i.test(String((error as Error)?.message))) {
        throw new SchemaIncompatibleError('schema_migrations ledger is missing', null);
      }
      throw error;
    }
  }
  const maybeExecute = (source as { execute?: unknown }).execute;
  if (typeof maybeExecute === 'function') {
    try {
      const result = await (maybeExecute as (query: unknown) => Promise<unknown>).call(source,
        sql`SELECT version FROM schema_migrations ORDER BY version`);
      return rowsOf<{ version: string }>(result).map(row => String(row.version));
    } catch {
      throw new SchemaIncompatibleError('schema_migrations ledger is missing', null);
    }
  }
  throw new SchemaIncompatibleError('Database handle cannot query schema_migrations', null);
}

export async function assertSchemaCompatible(target: unknown): Promise<{ version: number; min: number; max: number }> {
  const versions = await schemaVersions(target);
  if (versions.length === 0) {
    throw new SchemaIncompatibleError('No applied schema migrations found', null);
  }
  const numbers: number[] = [];
  for (const version of versions) {
    if (!/^\d{4}$/.test(version)) {
      throw new SchemaIncompatibleError('Malformed applied schema version: ' + version, null);
    }
    const value = Number(version);
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new SchemaIncompatibleError('Malformed applied schema version: ' + version, null);
    }
    numbers.push(value);
  }
  numbers.sort((a, b) => a - b);
  if (new Set(numbers).size !== numbers.length) {
    throw new SchemaIncompatibleError('Duplicate applied schema versions found', null);
  }
  const version = numbers[numbers.length - 1]!;
  if (version < MIN_COMPAT_SCHEMA_VERSION || version > MAX_COMPAT_SCHEMA_VERSION) {
    throw new SchemaIncompatibleError(
      'Incompatible schema version ' + version + '; supported range is '
      + MIN_COMPAT_SCHEMA_VERSION + '..' + MAX_COMPAT_SCHEMA_VERSION,
      version,
    );
  }
  if (!numbers.every((value, index) => value === index)) {
    throw new SchemaIncompatibleError(
      'Incompatible schema version ' + version + '; applied migrations must be contiguous from 0000',
      version,
    );
  }
  if (numbers.length === 0) {
    throw new SchemaIncompatibleError('No applied schema migrations found', null);
  }
  return { version, min: MIN_COMPAT_SCHEMA_VERSION, max: MAX_COMPAT_SCHEMA_VERSION };
}

export interface CliOptions { location?: string; }

function cliLocation() {
  return process.argv[2] || process.env.DATABASE_URL || process.env.PGLITE_DIR
    || fileURLToPath(new URL('../../../.tmp/selection-vn', import.meta.url));
}

async function runCli() {
  const location = cliLocation();
  const remote = /^postgres(ql)?:/i.test(location);
  if (remote) {
    const pool = new Pool({ connectionString: location, max: 1 });
    const client = await pool.connect();
    try {
      const runner: MigrationRunner = {
        query: async (text, params = []) => ({ rows: rowsOf(await client.query(text, params as never[])) }),
        transaction: async run => {
          await client.query('BEGIN');
          try {
            const result = await run({
              query: async (text, params = []) => ({ rows: rowsOf(await client.query(text, params as never[])) }),
              exec: async text => { await client.query(text); },
            });
            await client.query('COMMIT');
            return result;
          } catch (error) {
            await client.query('ROLLBACK').catch(() => undefined);
            throw error;
          }
        },
      };
      const result = await migrateWithRunner(runner);
      const compatibility = await assertSchemaCompatible({ query: (text: string, params?: unknown[]) => client.query(text, params as never[]) });
      await ensureBaselineSeed(runner);
      console.log(JSON.stringify({ applied: result.applied, adopted: result.adopted, currentVersion: result.currentVersion, compatible: compatibility.version }));
    } finally {
      client.release();
      await pool.end();
    }
    return;
  }
  const memoryLike = location === 'memory://' || location === ':memory:';
  const dataDir = memoryLike ? undefined : location.startsWith('file:') ? fileURLToPath(location) : resolve(location);
  const pg = new PGlite({ dataDir, extensions: { vector, btree_gist } });
  try {
    const result = await migrateWithRunner(asMigrationRunner(pg));
    const compatibility = await assertSchemaCompatible(pg);
    await ensureBaselineSeed(pg);
    console.log(JSON.stringify({ applied: result.applied, adopted: result.adopted, currentVersion: result.currentVersion, compatible: compatibility.version }));
  } finally {
    await pg.close();
  }
}

const invoked = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : '';
if (invoked && import.meta.url.toLowerCase() === invoked.toLowerCase()) {
  runCli().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
