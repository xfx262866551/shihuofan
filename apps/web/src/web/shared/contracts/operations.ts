import { asArray, asNumber, asString, clampNum, dig, firstDefined, isRecord, parseTime, pick, pickArr, pickBool, pickNum, pickStr, runStatusKey, displayText, stepStatusKey, SUMMARY_ORDER } from '../../format.js';
import type { BudgetPolicy, KeywordSummary, LedgerView, LogView, OnboardingStepStatus, OnboardingStepView, OnboardingView, RunView, StepView } from '../../types.js';

// ---------------------------------------------------------------------------
// Pipeline runs
// ---------------------------------------------------------------------------

export const DEFAULT_STEPS: Array<{ key: string; label: string }> = [
  { key: 'signal', label: '1. 找热卖商品' },
  { key: 'dedupe', label: '2. 去掉重复款' },
  { key: 'compliance', label: '3. 拦违禁/敏感货' },
  { key: 'sourcing', label: '4. 去 1688 找同款比价' },
  { key: 'fx_profit', label: '5. 查汇率并算利润' },
  { key: 'evidence_media', label: '6. 整理卖点与做套图' },
  { key: 'feishu_sync', label: '7. 发消息给飞书' },
];

export const isRunActive = (status: string): boolean => {
  const key = runStatusKey(status);
  return key === 'running' || key === 'queued';
};

// Zero is meaningful. A missing or malformed count must not turn an old run into an empty one.
const runCount = (...values: unknown[]): number | null => {
  for (const value of values) {
    const n = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
    if (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0) return n;
  }
  return null;
};

function normalizeKeywordSummary(raw: unknown): KeywordSummary | null {
  if (!isRecord(raw)) return null;
  const { mode, keyword } = raw;
  if (mode !== 'none' && mode !== 'native' && mode !== 'local_filter') return null;
  const scannedCount = runCount(raw.scannedCount);
  const matchedCount = runCount(raw.matchedCount);
  const createdCount = runCount(raw.createdCount);
  const note = displayText(pickStr(raw, 'note'));
  if (!note || scannedCount === null || matchedCount === null || createdCount === null) return null;
  return { mode, keyword: typeof keyword === 'string' ? keyword.trim() || null : null,
    scannedCount, matchedCount, createdCount, note };
}

function runParams(raw: unknown): RunView['paramsSnapshot'] {
  if (!isRecord(raw)) return null;
  const { keyword, ...params } = raw;
  if (typeof keyword === 'string' && keyword.trim()) params.keyword = keyword.trim();
  return params;
}

export const normalizeRun = (raw: unknown): RunView => {
  const root = isRecord(raw) ? raw : {};
  const obj = isRecord(root.run) ? root.run : root;
  const summary = isRecord(obj.summary) ? obj.summary : {};
  const legacy = { ...(isRecord(obj.metrics) ? obj.metrics : {}), ...(isRecord(obj.stats) ? obj.stats : {}) };
  const stats = { ...legacy, ...summary };
  const readyCount = runCount(summary.readyCount, obj.readyCount, legacy.readyCount, stats.ready, stats.passed, stats.passedGate);
  const failedItemCount = runCount(stats.failedItemCount, obj.failedItemCount, stats.failedCount, obj.failedCount, stats.failedProducts, stats.failed);
  const missingDataCount = runCount(stats.missingDataCount, obj.missingDataCount);
  const blockedCount = runCount(summary.blockedCount, obj.blockedCount, legacy.blockedCount, stats.blocked);
  const rejectedCount = runCount(stats.rejectedCount, obj.rejectedCount, blockedCount);
  const reported = [summary.outcome, obj.outcome, legacy.outcome].find(v =>
    v === 'failed' || v === 'needs_data' || v === 'empty' || v === 'partial' || v === 'ok');
  const status = asString(pick(obj, 'status', 'state'), reported ? 'completed' : 'queued');
  const runFailed = runStatusKey(status) === 'failed' || reported === 'failed' || stats.runFailed === true || obj.runFailed === true;
  const empty = readyCount === 0 || (readyCount === null && runCount(stats.fetched, stats.discovered) === 0);
  const partial = (failedItemCount ?? 0) > 0 || (runCount(stats.budgetBlocked, stats.budget_blocked) ?? 0) > 0;
  // Legacy failed runs may carry the default empty summary and zero item failures.
  const outcome = runFailed ? 'failed'
    : reported === 'needs_data' || (missingDataCount ?? 0) > 0 ? 'needs_data'
    : reported === 'empty' || (!reported && empty && !partial) ? 'empty'
    : reported === 'partial' || partial ? 'partial' : 'ok';
  const stepsRaw: unknown[] = pickArr(obj, 'steps');
  const steps: StepView[] = stepsRaw.filter(isRecord).map((step, index) => ({
    key: asString(pick(step, 'key', 'name', 'id'), 'step-' + (index + 1)),
    label: asString(pick(step, 'label', 'title', 'name', 'key'), '步骤 ' + (index + 1)),
    status: asString(pick(step, 'status', 'state'), 'pending'),
    count: asNumber(pick(step, 'count', 'total', 'processed', 'value')),
    message: asString(pick(step, 'message', 'detail', 'note', 'reason')),
    durationMs: asNumber(pick(step, 'durationMs', 'duration_ms', 'elapsedMs', 'elapsed_ms', 'duration')),
  }));
  const interrupted = steps.find(step => stepStatusKey(step.status) === 'failed');
  const logsRaw = pickArr(obj, 'logs', 'logLines', 'log_lines', 'events');
  const logs: LogView[] = logsRaw.map((entry) => {
    if (!isRecord(entry)) {
      return { ts: '', level: 'info', step: '', message: asString(entry) };
    }
    return {
      ts: asString(pick(entry, 'ts', 'time', 'timestamp', 'createdAt', 'created_at', 'at')),
      level: asString(pick(entry, 'level', 'severity'), 'info').toLowerCase(),
      step: asString(pick(entry, 'step', 'stepKey', 'step_key', 'stage')),
      message: asString(pick(entry, 'message', 'msg', 'text', 'line')),
    };
  }).filter((log) => log.message.length > 0).slice(-800);
  return {
    id: asString(pick(obj, 'id', 'runId', 'run_id'), 'run'),
    siteCode: asString(pick(obj, 'siteCode', 'site_code', 'site') ?? dig(obj, 'paramsSnapshot', 'siteCode'), 'VN'),
    status: runFailed ? 'failed' : status,
    startedAt: asString(pick(obj, 'startedAt', 'started_at', 'createdAt', 'created_at')),
    finishedAt: asString(pick(obj, 'finishedAt', 'finished_at', 'completedAt', 'completed_at')),
    paramsSnapshot: runParams(pick(obj, 'paramsSnapshot', 'params_snapshot', 'params')),
    keywordSummary: normalizeKeywordSummary(root.keywordSummary ?? obj.keywordSummary),
    summary: stats,
    outcome,
    runFailed,
    failedStep: pickStr(stats, 'failedStep') || pickStr(obj, 'failedStep') || interrupted?.key || logs.find(l => l.level === 'error')?.step || '',
    failedStepLabel: pickStr(stats, 'failedStepLabel') || pickStr(obj, 'failedStepLabel') || interrupted?.label || '',
    failedItemCount,
    missingDataCount,
    rejectedCount,
    duplicateCount: runCount(stats.duplicates, stats.duplicateCount, stats.deduped),
    complianceCount: runCount(stats.complianceBlocked, stats.complianceBlockedCount, stats.visionRejectedCount),
    lossCount: runCount(stats.confirmedLossCount, stats.lossCount, stats.confirmedLoss, stats.lossRejectedCount, stats.lossRejected),
    readyCount,
    failedCount: failedItemCount,
    blockedCount,
    steps,
    logs,
  };
};

export const normalizeRunList = (json: unknown): RunView[] => {
  const root = isRecord(json) ? json : {};
  const rawItems = Array.isArray(json) ? json : asArray(firstDefined(pick(root, 'items'), pick(root, 'runs')));
  const runs = rawItems.filter(isRecord).map(normalizeRun);
  const indexed = runs.map((run, index) => ({ run, index, ts: parseTime(run.startedAt) ?? -1 }));
  indexed.sort((a, b) => {
    if (a.ts !== b.ts) return b.ts - a.ts;
    return a.index - b.index;
  });
  return indexed.map((entry) => entry.run);
};

// ---------------------------------------------------------------------------
// Budget & ledger
// ---------------------------------------------------------------------------

export const normalizeBudgetPolicy = (rawInput: unknown): BudgetPolicy | null => {
  if (!isRecord(rawInput)) return null;
  const raw = rawInput;
  const dailyLimitCny = pickNum(raw, 'dailyCapCny', 'daily_cap_cny', 'dailyLimitCny', 'daily_limit_cny', 'limitCny', 'limit_cny', 'dailyLimit');
  if (dailyLimitCny === null) return null;
  const reservedCny = pickNum(raw, 'reservedCny', 'reserved_cny', 'reserved') ?? 0;
  const settledCny = pickNum(raw, 'settledCny', 'settled_cny', 'settled', 'spentCny', 'spent_cny') ?? 0;
  const remainingRaw = pickNum(raw, 'remainingCny', 'remaining_cny', 'availableCny', 'available_cny', 'remaining');
  const remainingCny = remainingRaw ?? dailyLimitCny - reservedCny - settledCny;
  const fuseTripped = pickBool(raw, 'fuseTripped', 'fuse_tripped', 'fused', 'tripped') ?? false;
  return {
    bucket: asString(pick(raw, 'bucket', 'budgetBucket', 'budget_bucket', 'name'), 'default'),
    dailyLimitCny,
    currency: asString(pick(raw, 'currency'), 'CNY'),
    reservedCny: clampNum(reservedCny, 0, Number.MAX_SAFE_INTEGER),
    settledCny: clampNum(settledCny, 0, Number.MAX_SAFE_INTEGER),
    remainingCny,
    fuseTripped,
  };
};

const normalizeLedger = (list: unknown[]): LedgerView[] => {
  const rows: LedgerView[] = list.filter(isRecord).map((entry, index) => ({
    id: asString(pick(entry, 'id', 'ledgerId', 'ledger_id', 'entryId', 'entry_id'), 'row-' + index),
    ts: asString(pick(entry, 'ts', 'occurredAt', 'occurred_at', 'settledAt', 'settled_at', 'createdAt', 'created_at', 'time', 'timestamp', 'at', 'updatedAt', 'updated_at')),
    provider: asString(pick(entry, 'provider', 'providerId', 'provider_id', 'service', 'vendor', 'source')),
    bucket: asString(pick(entry, 'bucket', 'budgetBucket', 'budget_bucket', 'category')),
    purpose: asString(pick(entry, 'purpose', 'step', 'action', 'description', 'reason', 'label', 'item', 'operation')),
    amountCny: pickNum(entry, 'amountCny', 'amount_cny', 'amount', 'costCny', 'cost_cny', 'cny', 'deltaCny'),
    status: asString(pick(entry, 'status', 'state', 'entryStatus'), 'unknown').toLowerCase(),
    note: asString(pick(entry, 'note', 'remark', 'message', 'detail', 'error')),
  }));
  const indexed = rows.map((row, index) => ({ row, index, ts: parseTime(row.ts) ?? -1 }));
  indexed.sort((a, b) => {
    if (a.ts !== b.ts) return b.ts - a.ts;
    return a.index - b.index;
  });
  return indexed.map((entry) => entry.row);
};

export const normalizeBudget = (json: unknown): { policy: BudgetPolicy | null; ledger: LedgerView[] } => {
  const root = isRecord(json) ? json : {};
  const policyRaw = isRecord(root.policy) ? { ...root, ...root.policy } : root;
  const policy = normalizeBudgetPolicy(policyRaw);
  const ledgerRaw = firstDefined(pick(root, 'ledger'), pick(root, 'ledgerEntries', 'ledger_entries'), pick(root, 'entries'), pick(root, 'records'));
  const ledger = normalizeLedger(Array.isArray(json) ? json : asArray(ledgerRaw));
  return { policy, ledger };
};

export const summaryEntriesOf = (summary: unknown): Array<{ label: string; value: string }> => {
  if (!isRecord(summary)) return [];
  const out: Array<{ label: string; value: string }> = [];
  for (const spec of SUMMARY_ORDER) {
    let found: unknown;
    let hasKey = false;
    for (const key of spec.keys) {
      if (summary[key] !== undefined && summary[key] !== null) {
        found = summary[key];
        hasKey = true;
        break;
      }
    }
    if (!hasKey) continue;
    if (typeof found === 'object' && !Array.isArray(found)) continue;
    let display = '';
    if (typeof found === 'number') {
      display = Number.isFinite(found) ? String(found) : '';
    } else if (typeof found === 'boolean') display = found ? '是' : '否';
    else if (Array.isArray(found)) display = found.length + ' 项';
    else display = /^\d+$/.test(asString(found)) ? asString(found) : displayText(asString(found));
    if (!display) continue;
    out.push({ label: spec.label, value: display });
  }
  return out;
};

// ---------------------------------------------------------------------------
// Onboarding checklist (GET /api/onboarding) — defensive, never throws.
// ---------------------------------------------------------------------------

const onboardingStatus = (value: unknown): OnboardingStepStatus => {
  const s = asString(value).toLowerCase();
  if (s === 'done') return 'done';
  if (s === 'optional') return 'optional';
  return 'pending';
};

export const normalizeOnboarding = (raw: unknown): OnboardingView | null => {
  if (!isRecord(raw)) return null;
  const root = isRecord(pick(raw, 'onboarding')) ? pick(raw, 'onboarding') as Record<string, unknown> : raw;
  const stepsRaw = asArray(pick(root, 'steps')).filter(isRecord)
    .filter(step => typeof step.key === 'string' && step.key.trim() !== '');
  if (stepsRaw.length === 0) return null;
  const steps: OnboardingStepView[] = stepsRaw.map((stepRaw, index) => {
    const key = pickStr(stepRaw, 'key') || 'step-' + (index + 1);
    const orderRaw = stepRaw.order;
    const requiredRaw = pick(stepRaw, 'requiredNow', 'required_now');
    return {
      key,
      order: typeof orderRaw === 'number' && Number.isSafeInteger(orderRaw) && orderRaw > 0 ? orderRaw : index + 1,
      title: pickStr(stepRaw, 'title') || '第 ' + (index + 1) + ' 步',
      description: pickStr(stepRaw, 'description'),
      status: onboardingStatus(pick(stepRaw, 'status')),
      progressText: pickStr(stepRaw, 'progressText', 'progress_text'),
      actionLabel: pickStr(stepRaw, 'actionLabel', 'action_label') || '去看看',
      targetRoute: pickStr(stepRaw, 'targetRoute', 'target_route') || '#/monitor',
      requiredNow: typeof requiredRaw === 'boolean' ? requiredRaw : key !== 'shop_auth' && stepRaw.status !== 'optional',
    };
  }).sort((a, b) => a.order - b.order);
  const required = steps.filter((step) => step.requiredNow);
  // Never use untrusted counters in HTML or style attributes. Steps are authoritative.
  const totalCount = required.length;
  const completedCount = required.filter((step) => step.status === 'done').length;
  const percent = totalCount ? Math.round(completedCount * 100 / totalCount) : 0;
  const recRaw = pick(root, 'recommendedStepKey', 'recommended_step_key');
  const recKey = typeof recRaw === 'string' && recRaw.trim() ? recRaw.trim() : null;
  const recommendedStepKey = required.find((step) => step.key === recKey && step.status !== 'done')?.key ?? (required.find((step) => step.status !== 'done')?.key ?? null);
  const glossary = asArray(pick(root, 'glossary')).filter(isRecord)
    .filter(entry => typeof entry.term === 'string' && typeof (entry.plain ?? entry.description) === 'string').map((entry) => ({
    term: pickStr(entry, 'term'),
    plain: pickStr(entry, 'plain', 'description'),
  })).filter((entry) => entry.term !== '' && entry.plain !== '');
  return {
    completedCount,
    totalCount,
    percent,
    mode: pickStr(root, 'mode') || 'demo',
    recommendedStepKey,
    steps,
    glossary,
  };
};
