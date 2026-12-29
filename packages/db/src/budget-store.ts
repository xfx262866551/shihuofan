import { budgetSql, type BudgetDatabase } from '@selection/core';

export type BudgetCounterStatus = 'reserved' | 'settled' | 'released' | 'blocked_budget';

export interface BudgetCounterView {
  counterKey: string;
  periodType: string;
  periodKey: string;
  currency: string;
  capCny: string;
  settledCny: string;
  reservedCny: string;
  uncertainSettledCny: string;
  updatedAt: string;
}

export type BudgetCounterList = BudgetCounterView[] & { items: BudgetCounterView[]; total: number };

export interface BudgetCounterRef {
  counterKey?: string;
  bucket?: string;
  periodType?: string;
  periodKey?: string;
  key?: string;
  idempotencyKey?: string;
  reservationKey?: string;
}

export interface BudgetCounterInput extends BudgetCounterRef {
  currency?: string;
  capCny?: string | number;
  amountCny?: string | number;
  maxCny?: string | number;
}

export interface SettleBudgetCounterInput extends BudgetCounterRef {
  reservedCny?: string | number;
  maxCny?: string | number;
  settledCny?: string | number;
  costCny?: string | number;
  costAmount?: string | number;
  amountCny?: string | number;
}

export type BudgetCounterAction =
  | (BudgetCounterInput & { type: 'reserve' })
  | (SettleBudgetCounterInput & { type: 'settle' })
  | (BudgetCounterInput & { type: 'uncertain_settle' | 'release' });

type Row = Record<string, unknown>;
interface CounterTx { query(text: string, params?: unknown[]): Promise<{ rows: Row[] }>; }
interface CounterDb extends CounterTx { transaction<T>(run: (tx: CounterTx) => Promise<T>): Promise<T>; }

function asCounterDb(target: unknown): CounterDb {
  const source = target && typeof target === 'object' && 'pg' in target
    ? (target as { pg: unknown }).pg : target;
  if (!source || typeof source !== 'object'
    || typeof (source as { query?: unknown }).query !== 'function'
    || typeof (source as { transaction?: unknown }).transaction !== 'function') {
    throw new TypeError('Budget counter target must support query() and transaction()');
  }
  return source as CounterDb;
}

export function budgetCounterKey(bucket: string, periodType: string, periodKey: string) {
  return bucket + ':' + periodType + ':' + periodKey;
}

function resolveCounterKey(ref: BudgetCounterRef & { counterKey?: string }): string {
  if (ref.counterKey && ref.counterKey.trim()) return ref.counterKey.trim();
  const bucket = ref.bucket?.trim();
  if (!bucket) throw new Error('缺少预算桶或计数器键');
  const periodType = ref.periodType?.trim() || 'day';
  const periodKey = ref.periodKey?.trim();
  if (!periodKey) throw new Error('缺少预算周期');
  return budgetCounterKey(bucket, periodType, periodKey);
}

function decimalText(value: unknown, name: string): string {
  let text: string;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) throw new Error(name + ' 须为非负数');
    text = String(value);
  } else {
    if (typeof value !== 'string') throw new Error(name + ' 须为非负数');
    text = value.trim();
  }
  const match = /^(\d{1,10})(?:\.(\d+))?$/.exec(text);
  if (!match) throw new Error(name + ' 须为非负数');
  if (match[2] && match[2].length > 4) throw new Error(name + ' 最多支持 4 位小数');
  return text;
}

function optionalDecimal(value: unknown, name: string): string | null {
  if (value === undefined || value === null || value === '') return null;
  return decimalText(value, name);
}

class CounterBlockedError extends Error {}

function reservationIdentity(input: BudgetCounterRef): string | null {
  const raw = input.key ?? input.idempotencyKey ?? input.reservationKey;
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') throw new Error('预占标识无效');
  const text = raw.trim();
  if (!text || text.length > 200 || text.includes('\0')) throw new Error('预占标识无效');
  return text;
}

function counterBucket(input: BudgetCounterRef, counterKey: string): string {
  const explicit = input.bucket?.trim();
  if (explicit) return explicit;
  const derived = counterKey.split(':')[0]?.trim();
  if (derived) return derived;
  throw new Error('缺少预算桶');
}

async function guardLedgerTransition(tx: CounterTx, bucket: string, key: string,
  kind: 'settle' | 'uncertain' | 'release', reason = 'uncertain'): Promise<boolean> {
  const result = kind === 'settle'
    ? await tx.query(
      `UPDATE api_cost_ledger SET status = 'settled', settled_at = now()
       WHERE budget_bucket = $1 AND idempotency_key = $2 AND status = 'reserved' RETURNING id`,
      [bucket, key])
    : kind === 'uncertain'
      ? await tx.query(
        `UPDATE api_cost_ledger SET status = 'settled', settled_at = now(),
           meta = meta || jsonb_build_object('uncertainSettled', true, 'reason', $3::text)
         WHERE budget_bucket = $1 AND idempotency_key = $2 AND status = 'reserved' RETURNING id`,
        [bucket, key, reason])
      : await tx.query(
        `UPDATE api_cost_ledger SET status = 'released'
         WHERE budget_bucket = $1 AND idempotency_key = $2 AND status = 'reserved' RETURNING id`,
        [bucket, key]);
  return result.rows.length > 0;
}

async function runCounterTransaction<T>(db: CounterDb, run: (tx: CounterTx) => Promise<T>,
  blockedResult: T): Promise<T> {
  try {
    return await db.transaction(run);
  } catch (error) {
    if (error instanceof CounterBlockedError) return blockedResult;
    throw error;
  }
}

function iso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  const parsed = value ? new Date(String(value)) : new Date(0);
  return Number.isNaN(parsed.getTime()) ? new Date(0).toISOString() : parsed.toISOString();
}

function rowView(row: Row | undefined): BudgetCounterView | null {
  if (!row) return null;
  return {
    counterKey: String(row.counter_key),
    periodType: String(row.period_type),
    periodKey: String(row.period_key),
    currency: String(row.currency),
    capCny: String(row.cap_cny),
    settledCny: String(row.settled_cny),
    reservedCny: String(row.reserved_cny),
    uncertainSettledCny: String(row.uncertain_settled_cny),
    updatedAt: iso(row.updated_at),
  };
}

export async function getBudgetCounter(target: unknown, ref: BudgetCounterRef): Promise<BudgetCounterView | null> {
  const db = asCounterDb(target);
  const key = resolveCounterKey(ref);
  const result = await db.query(
    'SELECT counter_key, period_type, period_key, currency, cap_cny::text AS cap_cny, settled_cny::text AS settled_cny, '
      + 'reserved_cny::text AS reserved_cny, uncertain_settled_cny::text AS uncertain_settled_cny, updated_at '
      + 'FROM budget_counters WHERE counter_key = $1', [key]);
  return rowView(result.rows[0]);
}

export async function listBudgetCounters(target: unknown, filters: {
  periodType?: string; periodKey?: string; prefix?: string; limit?: number;
} = {}): Promise<BudgetCounterList> {
  const db = asCounterDb(target);
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (filters.periodType) { params.push(filters.periodType); conditions.push('period_type = $' + params.length); }
  if (filters.periodKey) { params.push(filters.periodKey); conditions.push('period_key = $' + params.length); }
  if (filters.prefix) { params.push(filters.prefix + '%'); conditions.push('counter_key LIKE $' + params.length); }
  const limit = filters.limit ?? 200;
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('返回数量无效');
  params.push(limit);
  const where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : '';
  const result = await db.query(
    'SELECT counter_key, period_type, period_key, currency, cap_cny::text AS cap_cny, settled_cny::text AS settled_cny, '
      + 'reserved_cny::text AS reserved_cny, uncertain_settled_cny::text AS uncertain_settled_cny, updated_at '
      + 'FROM budget_counters' + where + ' ORDER BY counter_key LIMIT $' + params.length, params);
  const items = result.rows.map(row => rowView(row)!).filter(Boolean);
  const list = items as BudgetCounterList;
  Object.defineProperty(list, 'items', { value: items, enumerable: false, configurable: true });
  Object.defineProperty(list, 'total', { value: items.length, enumerable: false, configurable: true });
  return list;
}

export async function ensureBudgetCounter(target: unknown, input: BudgetCounterInput): Promise<BudgetCounterView> {
  const db = asCounterDb(target);
  const key = resolveCounterKey(input);
  const periodType = input.periodType?.trim() || 'day';
  const periodKey = input.periodKey?.trim() || key.split(':').slice(-1)[0] || '';
  const capCny = decimalText(input.capCny ?? '0', 'capCny');
  const currency = (input.currency?.trim() || 'CNY').toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error('currency 无效');
  const result = await db.query(
    `INSERT INTO budget_counters (counter_key, period_type, period_key, currency, cap_cny, updated_at)
     VALUES ($1, $2, $3, $4, $5::numeric, now())
     ON CONFLICT (counter_key) DO UPDATE SET
       currency = EXCLUDED.currency,
       cap_cny = GREATEST(EXCLUDED.cap_cny, budget_counters.settled_cny + budget_counters.reserved_cny + budget_counters.uncertain_settled_cny),
       updated_at = now()
     RETURNING counter_key, period_type, period_key, currency, cap_cny::text AS cap_cny, settled_cny::text AS settled_cny,
       reserved_cny::text AS reserved_cny, uncertain_settled_cny::text AS uncertain_settled_cny, updated_at`,
    [key, periodType, periodKey, currency, capCny]);
  return rowView(result.rows[0])!;
}

// Atomic in-row conditional check: the CHECK constraints remain the last line of defense.
export async function reserveBudgetCounter(target: unknown, input: BudgetCounterInput): Promise<BudgetCounterStatus> {
  const db = asCounterDb(target);
  const key = resolveCounterKey(input);
  const amount = decimalText(input.amountCny ?? input.maxCny, 'amountCny');
  const capRaw = optionalDecimal(input.capCny, 'capCny');
  const reservationKey = reservationIdentity(input);
  return runCounterTransaction(db, async tx => {
    if (capRaw === null && input.bucket) {
      const policyRows = (await tx.query(
        `SELECT daily_limit::text AS daily_limit, monthly_limit::text AS monthly_limit
         FROM budget_policies WHERE budget_bucket = $1 AND currency = 'CNY'`, [input.bucket])).rows;
      const policy = policyRows[0];
      if (policy) {
        const periodType = (input.periodType?.trim() || 'day') === 'month' && policy.monthly_limit
          ? String(policy.monthly_limit) : String(policy.daily_limit);
        const periodKey = input.periodKey?.trim() || key.split(':').slice(-1)[0] || '';
        const currency = (input.currency?.trim() || 'CNY').toUpperCase();
        await tx.query(
          `INSERT INTO budget_counters (counter_key, period_type, period_key, currency, cap_cny, updated_at)
           VALUES ($1, $2, $3, $4, $5::numeric, now())
           ON CONFLICT (counter_key) DO NOTHING`,
          [key, input.periodType?.trim() || 'day', periodKey, currency, periodType]);
      }
    }
    if (capRaw !== null) {
      const periodType = input.periodType?.trim() || 'day';
      const periodKey = input.periodKey?.trim() || key.split(':').slice(-1)[0] || '';
      const currency = (input.currency?.trim() || 'CNY').toUpperCase();
      if (!/^[A-Z]{3}$/.test(currency)) throw new Error('currency 无效');
      const capped = await tx.query(
        `INSERT INTO budget_counters (counter_key, period_type, period_key, currency, cap_cny, updated_at)
         VALUES ($1, $2, $3, $4, $5::numeric, now())
         ON CONFLICT (counter_key) DO UPDATE SET
           cap_cny = EXCLUDED.cap_cny,
           updated_at = now()
         WHERE budget_counters.settled_cny + budget_counters.reserved_cny + budget_counters.uncertain_settled_cny <= EXCLUDED.cap_cny
         RETURNING counter_key`,
        [key, periodType, periodKey, currency, capRaw]);
      if (capped.rows.length === 0) return 'blocked_budget';
    }
    const updated = await tx.query(
      `UPDATE budget_counters
       SET reserved_cny = reserved_cny + $2::numeric, updated_at = now()
       WHERE counter_key = $1
         AND $2::numeric >= 0
         AND settled_cny + reserved_cny + uncertain_settled_cny + $2::numeric <= cap_cny
       RETURNING counter_key`,
      [key, amount]);
    if (updated.rows.length === 0) return 'blocked_budget';
    if (reservationKey) {
      const bucket = counterBucket(input, key);
      const ledger = await tx.query(
        `INSERT INTO api_cost_ledger (budget_bucket, idempotency_key, provider, operation,
           cost_amount, cost_cny, budget_day, status)
         VALUES ($1, $2, 'budget_counter', 'reserve', $3::numeric, $3::numeric,
           (now() AT TIME ZONE 'Asia/Shanghai')::date, 'reserved')
         ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
        [bucket, reservationKey, amount]);
      if (ledger.rows.length === 0) throw new CounterBlockedError();
    }
    return 'reserved';
  }, 'blocked_budget');
}

export async function settleBudgetCounter(target: unknown, input: SettleBudgetCounterInput): Promise<BudgetCounterStatus> {
  const db = asCounterDb(target);
  const key = resolveCounterKey(input);
  const reservationKey = reservationIdentity(input);
  if (!reservationKey) throw new Error('缺少预占标识');
  const reserved = decimalText(
    input.reservedCny ?? input.maxCny ?? input.amountCny ?? input.settledCny ?? input.costCny ?? input.costAmount,
    'reservedCny');
  const settled = decimalText(
    input.settledCny ?? input.costCny ?? input.costAmount ?? input.amountCny ?? reserved, 'settledCny');
  const bucket = counterBucket(input, key);
  return runCounterTransaction(db, async tx => {
    if (!await guardLedgerTransition(tx, bucket, reservationKey, 'settle')) return 'blocked_budget';
    const result = await tx.query(
      `UPDATE budget_counters
       SET reserved_cny = reserved_cny - $2::numeric,
           settled_cny = settled_cny + $3::numeric,
           updated_at = now()
       WHERE counter_key = $1
         AND $2::numeric >= 0 AND $3::numeric >= 0 AND $3::numeric <= $2::numeric
         AND reserved_cny >= $2::numeric
         AND settled_cny + (reserved_cny - $2::numeric) + uncertain_settled_cny + $3::numeric <= cap_cny
       RETURNING counter_key`,
      [key, reserved, settled]);
    if (result.rows.length === 0) throw new CounterBlockedError();
    return 'settled';
  }, 'blocked_budget');
}

export async function uncertainSettleBudgetCounter(target: unknown,
  input: BudgetCounterInput & { reason?: string }): Promise<BudgetCounterStatus> {
  const db = asCounterDb(target);
  const key = resolveCounterKey(input);
  const reservationKey = reservationIdentity(input);
  if (!reservationKey) throw new Error('缺少预占标识');
  const amount = decimalText(input.amountCny ?? input.maxCny, 'amountCny');
  const bucket = counterBucket(input, key);
  const reason = typeof input.reason === 'string' && input.reason.trim()
    ? input.reason.trim().slice(0, 200) : 'uncertain';
  return runCounterTransaction(db, async tx => {
    if (!await guardLedgerTransition(tx, bucket, reservationKey, 'uncertain', reason)) return 'blocked_budget';
    const result = await tx.query(
      `UPDATE budget_counters
       SET reserved_cny = reserved_cny - $2::numeric,
           uncertain_settled_cny = uncertain_settled_cny + $2::numeric,
           updated_at = now()
       WHERE counter_key = $1
         AND $2::numeric >= 0 AND reserved_cny >= $2::numeric
         AND settled_cny + (reserved_cny - $2::numeric) + uncertain_settled_cny + $2::numeric <= cap_cny
       RETURNING counter_key`,
      [key, amount]);
    if (result.rows.length === 0) throw new CounterBlockedError();
    return 'settled';
  }, 'blocked_budget');
}

export async function releaseBudgetCounter(target: unknown, input: BudgetCounterInput): Promise<BudgetCounterStatus> {
  const db = asCounterDb(target);
  const key = resolveCounterKey(input);
  const reservationKey = reservationIdentity(input);
  if (!reservationKey) throw new Error('缺少预占标识');
  const amount = decimalText(input.amountCny ?? input.maxCny, 'amountCny');
  const bucket = counterBucket(input, key);
  return runCounterTransaction(db, async tx => {
    if (!await guardLedgerTransition(tx, bucket, reservationKey, 'release')) return 'blocked_budget';
    const result = await tx.query(
      `UPDATE budget_counters
       SET reserved_cny = reserved_cny - $2::numeric, updated_at = now()
       WHERE counter_key = $1 AND $2::numeric >= 0 AND reserved_cny >= $2::numeric
       RETURNING counter_key`,
      [key, amount]);
    if (result.rows.length === 0) throw new CounterBlockedError();
    return 'released';
  }, 'blocked_budget');
}

export function applyBudgetCounter(target: unknown, action: BudgetCounterAction): Promise<BudgetCounterStatus> {
  if (action.type === 'reserve') return reserveBudgetCounter(target, action);
  if (action.type === 'settle') return settleBudgetCounter(target, action);
  if (action.type === 'uncertain_settle') return uncertainSettleBudgetCounter(target, action);
  if (action.type === 'release') return releaseBudgetCounter(target, action);
  return Promise.reject(new Error('未知预算计数器动作'));
}

export const reserveBudget = reserveBudgetCounter;
export const settleBudget = settleBudgetCounter;
export const uncertainSettleBudget = uncertainSettleBudgetCounter;
export const releaseBudget = releaseBudgetCounter;

// Recompute the counter projection for one bucket from the authoritative cost ledger.
export async function syncBudgetCountersFromLedger(tx: CounterTx, bucket: string,
  dailyCapCny?: string | null): Promise<void> {
  const policyRows = (await tx.query(
    `SELECT day_boundary_tz, daily_limit::text AS daily_limit, monthly_limit::text AS monthly_limit
     FROM budget_policies WHERE budget_bucket = $1 AND currency = 'CNY'`, [bucket])).rows;
  const policy = policyRows[0];
  if (!policy) return;
  const timezone = String(policy.day_boundary_tz || 'Asia/Shanghai');
  const clockRows = (await tx.query(
    `SELECT (statement_timestamp() AT TIME ZONE $1)::date::text AS today,
       date_trunc('month', (statement_timestamp() AT TIME ZONE $1)::date)::date::text AS month_start`,
    [timezone])).rows;
  const clock = clockRows[0];
  if (!clock) return;
  const dayKey = String(clock.today);
  const monthKey = String(clock.month_start);
  const usage = (await tx.query(
    `SELECT
       coalesce(sum(cost_cny) FILTER (WHERE status = 'reserved' AND budget_day = $2::date), 0)::text AS reserved_day,
       coalesce(sum(cost_cny) FILTER (WHERE status = 'settled' AND budget_day = $2::date
         AND coalesce((meta->>'uncertainSettled')::boolean, false) = false), 0)::text AS settled_day,
       coalesce(sum(cost_cny) FILTER (WHERE status = 'settled' AND budget_day = $2::date
         AND coalesce((meta->>'uncertainSettled')::boolean, false) = true), 0)::text AS uncertain_day,
       coalesce(sum(cost_cny) FILTER (WHERE status = 'reserved'
         AND budget_day >= $3::date AND budget_day < ($3::date + interval '1 month')::date), 0)::text AS reserved_month,
       coalesce(sum(cost_cny) FILTER (WHERE status = 'settled'
         AND budget_day >= $3::date AND budget_day < ($3::date + interval '1 month')::date
         AND coalesce((meta->>'uncertainSettled')::boolean, false) = false), 0)::text AS settled_month,
       coalesce(sum(cost_cny) FILTER (WHERE status = 'settled'
         AND budget_day >= $3::date AND budget_day < ($3::date + interval '1 month')::date
         AND coalesce((meta->>'uncertainSettled')::boolean, false) = true), 0)::text AS uncertain_month
     FROM api_cost_ledger WHERE budget_bucket = $1`, [bucket, dayKey, monthKey])).rows[0];
  if (!usage) return;
  const upsert = async (periodType: string, periodKey: string, capValue: string,
    settled: string, reserved: string, uncertain: string) => {
    const counterKey = budgetCounterKey(bucket, periodType, periodKey);
    await tx.query(
      `INSERT INTO budget_counters
         (counter_key, period_type, period_key, currency, cap_cny, settled_cny, reserved_cny, uncertain_settled_cny, updated_at)
       VALUES ($1, $2, $3, 'CNY', GREATEST($4::numeric, $5::numeric + $6::numeric + $7::numeric),
         $5::numeric, $6::numeric, $7::numeric, now())
       ON CONFLICT (counter_key) DO UPDATE SET
         cap_cny = GREATEST(EXCLUDED.cap_cny, EXCLUDED.settled_cny + EXCLUDED.reserved_cny + EXCLUDED.uncertain_settled_cny),
         settled_cny = EXCLUDED.settled_cny,
         reserved_cny = EXCLUDED.reserved_cny,
         uncertain_settled_cny = EXCLUDED.uncertain_settled_cny,
         updated_at = now()`,
      [counterKey, periodType, periodKey, capValue, settled, reserved, uncertain]);
  };
  const limit = Number(policy.daily_limit);
  const override = dailyCapCny !== undefined && dailyCapCny !== null && String(dailyCapCny).trim() !== ''
    ? Number(dailyCapCny) : null;
  const dayCap = override !== null && Number.isFinite(override) && override < limit
    ? String(dailyCapCny) : String(policy.daily_limit);
  await upsert('day', dayKey, dayCap, String(usage.settled_day), String(usage.reserved_day), String(usage.uncertain_day));
  if (policy.monthly_limit !== null && policy.monthly_limit !== undefined) {
    await upsert('month', monthKey, String(policy.monthly_limit), String(usage.settled_month),
      String(usage.reserved_month), String(usage.uncertain_month));
  }
}

const COUNTER_STATEMENTS = new Set<string>([
  budgetSql.lock, budgetSql.reserve, budgetSql.settle, budgetSql.uncertainSettle, budgetSql.release, budgetSql.expire,
]);

// Transparent BudgetDatabase wrapper: preserves exact core ledger behavior and keeps budget_counters in sync.
export function withBudgetCounters(base: BudgetDatabase): BudgetDatabase {
  return {
    transaction: async <R>(run: (tx: Parameters<Parameters<BudgetDatabase['transaction']>[0]>[0]) => Promise<R>): Promise<R> => {
      return base.transaction(async tx => {
        let bucket: string | null = null;
        let reserveCap: string | null = null;
        const proxy = {
          query: async (statement: string, params: string[] = []) => {
            if (COUNTER_STATEMENTS.has(statement) && typeof params[0] === 'string') bucket = params[0];
            if (statement === budgetSql.reserve && typeof params[5] === 'string' && params[5] !== '9999999999.9999') {
              reserveCap = params[5];
            }
            return tx.query(statement, params);
          },
        };
        const result = await run(proxy);
        const effectiveBucket = bucket as string | null;
        const changed = (typeof result === 'string' && ['reserved', 'settled', 'released', 'blocked_budget'].includes(result))
          || (typeof result === 'number' && result > 0);
        if (effectiveBucket && changed) {
          await syncBudgetCountersFromLedger(tx as unknown as CounterTx, effectiveBucket, reserveCap);
        }
        return result;
      });
    },
  };
}
