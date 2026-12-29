import { decimal, positive } from './decimal.js';

export type BudgetStatus = 'reserved' | 'settled' | 'released';
export type BudgetResult = BudgetStatus | 'blocked_budget';

export interface BudgetTransaction {
  query(sql: string, params: string[]): Promise<{ rows: Record<string, unknown>[] }>;
}

// 同一连接 BEGIN (READ COMMITTED)，回调成功 COMMIT，异常 ROLLBACK。
// 锁与聚合分两条语句，等待锁后必须重新获取可见的台账快照。
export interface BudgetDatabase {
  transaction<T>(run: (tx: BudgetTransaction) => Promise<T>): Promise<T>;
}

export const budgetSql = {
  ensure: `INSERT INTO budget_policies (budget_bucket, currency, daily_limit)
    VALUES ($1, 'CNY', 0) ON CONFLICT (budget_bucket, currency) DO NOTHING`,
  lock: `SELECT id FROM budget_policies
    WHERE budget_bucket = $1 AND currency = 'CNY' FOR UPDATE`,
  reserve: `WITH policy AS (
      SELECT *, (statement_timestamp() AT TIME ZONE day_boundary_tz)::date AS today
      FROM budget_policies WHERE budget_bucket = $1 AND currency = 'CNY' AND enabled
    ), usage AS (
      SELECT sum(l.cost_cny) FILTER (WHERE l.budget_day = p.today) AS daily,
             sum(l.cost_cny) AS monthly
      FROM policy p JOIN api_cost_ledger l ON l.budget_bucket = p.budget_bucket
      WHERE l.status IN ('settled','reserved')
        AND l.budget_day >= date_trunc('month', p.today)
        AND l.budget_day < date_trunc('month', p.today) + interval '1 month'
    )
    INSERT INTO api_cost_ledger
      (budget_bucket, idempotency_key, provider, operation, cost_amount, cost_cny, budget_day, status)
    SELECT $1, $2, $3, $4, $5::numeric, $5::numeric, p.today, 'reserved'
    FROM policy p, usage u
    WHERE $5::numeric > 0 AND coalesce(u.daily, 0) + $5::numeric <= least(p.daily_limit, $6::numeric)
      AND (p.monthly_limit IS NULL OR coalesce(u.monthly, 0) + $5::numeric <= p.monthly_limit)
    ON CONFLICT (idempotency_key) DO NOTHING RETURNING status`,
  settle: `UPDATE api_cost_ledger SET status = 'settled', settled_at = now(),
      units = $3, currency = $4, cost_amount = $5, fx_to_cny = $6,
      cost_cny = round($5::numeric * $6::numeric, 6)
    WHERE budget_bucket = $1 AND idempotency_key = $2 AND status = 'reserved'
      AND round($5::numeric * $6::numeric, 6) <= cost_cny RETURNING status`,
  // 未决结算沿用 status='settled'（受既有 CHECK 约束保护），meta 标记 uncertainSettled，
  // 仍计入日/月上限且永远不会被过期回收为 released。
  uncertainSettle: `UPDATE api_cost_ledger SET status = 'settled', settled_at = now(),
      meta = meta || jsonb_build_object('uncertainSettled', true, 'reason', $3::text)
    WHERE budget_bucket = $1 AND idempotency_key = $2 AND status = 'reserved' RETURNING status`,
  expire: `UPDATE api_cost_ledger SET status='released',
      meta = meta || '{"releaseReason":"expired"}'::jsonb
    WHERE budget_bucket=$1 AND status='reserved'
      AND occurred_at < statement_timestamp() - $2::int * interval '1 second' RETURNING id`,
  release: `UPDATE api_cost_ledger SET status = 'released'
    WHERE budget_bucket = $1 AND idempotency_key = $2 AND status = 'reserved' RETURNING status`,
} as const;

// 供应商最长超时为 120 秒；在途预占需覆盖重试与人工核对窗口，30 分钟后才回收。
const reservationSeconds = 30 * 60;
export function releaseExpiredReservations(db: BudgetDatabase, bucket: string) {
  return db.transaction(async tx => {
    await tx.query(budgetSql.lock, [bucket]);
    return (await tx.query(budgetSql.expire, [bucket, String(reservationSeconds)])).rows.length;
  });
}

type Key = { bucket: string; key: string };
export type BudgetAction = Key & (
  | { type: 'reserve'; provider: string; operation: string; maxCny: string; dailyCapCny?: string }
  | { type: 'settle'; units: string; currency: string; costAmount: string; fxToCny: string }
  | { type: 'uncertain_settle'; reason?: string }
  | { type: 'release' }
);

// 预占为调用成本上界。重复请求、非法流转、超额结算均拒绝，保留原记录供核对。
// 仅新预占成功时才可调用付费 API，事务异常必须向上抛出。
export function applyBudget(db: BudgetDatabase, action: BudgetAction): Promise<BudgetResult> {
  return db.transaction(async tx => {
    const { bucket, key } = action;
    if (!bucket.trim() || !key.trim()) throw new Error('缺少预算桶或幂等键');
    const params = [bucket, key];
    if (action.type === 'reserve') {
      positive(action.maxCny, 6);
      if (action.dailyCapCny !== undefined) decimal(action.dailyCapCny, 4);
      params.push(action.provider, action.operation, action.maxCny, action.dailyCapCny ?? '9999999999.9999');
      await tx.query(budgetSql.ensure, [bucket]);
    } else if (action.type === 'settle') {
      positive(action.units, 4);
      decimal(action.costAmount, 6);
      positive(action.fxToCny);
      params.push(action.units, action.currency, action.costAmount, action.fxToCny);
    } else if (action.type === 'uncertain_settle') {
      params.push(action.reason ?? 'uncertain');
    }
    if (!(await tx.query(budgetSql.lock, [bucket])).rows.length) return 'blocked_budget';
    if (action.type === 'reserve') await tx.query(budgetSql.expire, [bucket, String(reservationSeconds)]);
    const statement = action.type === 'uncertain_settle' ? budgetSql.uncertainSettle : budgetSql[action.type];
    const [row] = (await tx.query(statement, params)).rows;
    const status = row?.status;
    return status === 'reserved' || status === 'settled' || status === 'released' ? status : 'blocked_budget';
  });
}
