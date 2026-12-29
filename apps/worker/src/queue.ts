import { randomUUID } from 'node:crypto';
import { Queue, Worker, type Job } from 'bullmq';
import { Redis } from 'ioredis';
import { DEFAULT_SITE_CODE, isEnabledSite, normalizeSelectionKeyword, type EnabledSiteCode } from '@selection/core';
import {
  claimSelectionJobByKey, createLeaseManager, getSchedule, listSchedules, markSelectionJobPublished,
  nextCronRun, parseCronExpression, quarantineSelectionJob, recordScheduleRun, rescheduleSelectionJob,
  scheduleSiteCode, SELECTION_SLOT_CAP, type Database, type FencingToken, type LeaseManager,
  type SelectionScheduleView, type TriggerMode,
} from '@selection/db';

export type QueueMode = 'bullmq' | 'in_process';
export type ScheduledSelectionJob = {
  siteCode: EnabledSiteCode;
  maxProducts: number;
  dailyBudgetCny?: number;
  triggerMode: TriggerMode;
  // Manual keyword selection only; scheduled jobs never carry a keyword.
  keyword?: string;
  requested?: boolean;
  jobKey?: string;
  signal?: AbortSignal;
};

export const SELECTION_QUEUE_NAME = 'selection-scheduled';
export const SELECTION_WORKER_CONCURRENCY = SELECTION_SLOT_CAP;
export const SITE_SCHEDULE_STAGGER_MINUTES: Readonly<Record<EnabledSiteCode, number>> = Object.freeze({
  VN: 0, TH: 6, MY: 12, PH: 18, SG: 24,
});
export const DEFAULT_SELECTION_LEASE_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_SCHEDULE_SYNC_INTERVAL_MS = 15_000;
export const DEFAULT_WORKER_HEARTBEAT_INTERVAL_MS = 15_000;

export class LeaseLostError extends Error {
  readonly code = 'lease_lost';
  constructor(message = '工作租约已失效') {
    super(message);
    this.name = 'LeaseLostError';
  }
}

export function scheduleSchedulerId(siteCode: string) {
  return 'selection-schedule-' + scheduleSiteCode(siteCode).toLowerCase();
}
export const SCHEDULE_SCHEDULER_ID = scheduleSchedulerId(DEFAULT_SITE_CODE);

export function siteScheduleStaggerMinutes(siteCode: string) {
  return isEnabledSite(siteCode) ? SITE_SCHEDULE_STAGGER_MINUTES[siteCode] : 0;
}

// Deterministic per-site stagger so 5 SEA sites never fire on the same minute.
export function staggerCronExpression(expr: string, siteCode: string) {
  const trimmed = expr.trim();
  const offset = siteScheduleStaggerMinutes(siteCode);
  if (!offset) return trimmed;
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) return trimmed;
  const minutes = parseCronExpression(trimmed).minutes;
  const shifted = [...new Set(minutes.map(minute => (minute + offset) % 60))].sort((a, b) => a - b);
  return [shifted.join(','), ...parts.slice(1)].join(' ');
}

// D3: BullMQ does delivery and rate limiting only; attempts stay 1 and state lives in PostgreSQL.
export function buildSelectionJobOptions() {
  return {
    attempts: 1,
    removeOnComplete: { count: 200, age: 86400 },
    removeOnFail: { count: 200, age: 604800 },
  };
}

export function resolveQueueMode(input: { redisUrl?: string | null; disableBullmq?: boolean } = {}): QueueMode {
  const configuredUrl = input.redisUrl !== undefined ? input.redisUrl : process.env.REDIS_URL?.trim();
  const disabled = input.disableBullmq !== undefined ? input.disableBullmq : envFlag(process.env.DISABLE_BULLMQ);
  return configuredUrl?.trim() && !disabled ? 'bullmq' : 'in_process';
}

export function buildScheduleJobSpec(schedule: Pick<SelectionScheduleView,
  'cronExpr' | 'timezone' | 'maxProducts' | 'dailyBudgetCny' | 'triggerMode' | 'siteCode'>) {
  const siteCode = scheduleSiteCode(schedule.siteCode);
  return {
    schedulerId: scheduleSchedulerId(siteCode),
    repeat: {
      pattern: staggerCronExpression(schedule.cronExpr, siteCode),
      tz: schedule.timezone || 'Asia/Shanghai',
    },
    job: {
      name: 'selection-run',
      data: {
        siteCode,
        maxProducts: schedule.maxProducts,
        dailyBudgetCny: schedule.dailyBudgetCny,
        triggerMode: schedule.triggerMode,
      } as ScheduledSelectionJob,
      opts: buildSelectionJobOptions(),
    },
  };
}

export interface SelectionRunner {
  run(job: ScheduledSelectionJob): Promise<{ id: string }>;
}

export interface SelectionQueueDeps {
  store: Database;
  runner: SelectionRunner;
  redisUrl?: string | null;
  disableBullmq?: boolean;
  isBusy?: (siteCode: EnabledSiteCode) => boolean;
  logger?: (message: string) => void;
  now?: () => Date;
  leaseTtlMs?: number;
  ownerId?: string;
}

export interface ScheduleRunResult {
  skipped: boolean;
  runId?: string;
}

export function selectionLeaseKey(siteCode: string) {
  return 'selection:' + siteCode;
}

function envFlag(value: string | undefined) {
  return /^(1|true|yes|on)$/i.test(value?.trim() ?? '');
}

function envInterval(name: string, fallback: number) {
  const raw = process.env[name]?.trim();
  const value = raw ? Number(raw) : NaN;
  return Number.isFinite(value) && value >= 1000 ? Math.floor(value) : fallback;
}

function scheduleSignature(schedule: SelectionScheduleView) {
  return JSON.stringify([schedule.siteCode, schedule.enabled, schedule.cronExpr, schedule.timezone,
    schedule.maxProducts, schedule.dailyBudgetCny, schedule.triggerMode]);
}

function configuredLeaseTtl(explicit?: number) {
  if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit > 0) return Math.floor(explicit);
  const raw = process.env.SELECTION_LEASE_TTL_MS?.trim();
  const value = raw ? Number(raw) : NaN;
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : DEFAULT_SELECTION_LEASE_TTL_MS;
}

export interface SelectionLeaseHandle {
  leaseKey: string;
  ownerId: string;
  fencingToken: FencingToken;
  expiresAt: Date;
  signal: AbortSignal;
  lost(): boolean;
  assertHeld(): void;
  release(): Promise<void>;
}

export interface AcquireSlotLeaseInput {
  leaseKey: string;
  slotKind: string;
  siteCode?: string | null;
  ownerId?: string;
  ttlMs?: number;
  now?: Date;
  manager?: LeaseManager;
  metadata?: Record<string, unknown>;
}

export async function acquireSlotLeaseGuard(store: Database, input: AcquireSlotLeaseInput): Promise<
  { acquired: true; handle: SelectionLeaseHandle } | { acquired: false; reason: string }> {
  const manager = input.manager ?? createLeaseManager(store);
  const workerId = input.ownerId?.trim() || (input.slotKind === 'selection'
    ? 'worker:' + (process.env.WORKER_ID?.trim() || 'selection')
    : input.slotKind + '-worker');
  // Every execution gets a unique owner id; a retry can never overwrite an active lease.
  const ownerId = workerId + ':' + randomUUID();
  const ttlMs = configuredLeaseTtl(input.ttlMs);
  const leaseKey = input.leaseKey;
  const acquired = await manager.acquireLease({
    leaseKey, slotKind: input.slotKind, siteCode: input.siteCode ?? null, ownerId, ttlMs, now: input.now,
    metadata: { ...(input.metadata ?? {}), ownerId, pid: process.pid },
  });
  if (!acquired.acquired) return { acquired: false, reason: acquired.reason };
  let stopped = false;
  let leaseLost = false;
  let lossMessage = '工作租约已失效';
  let currentExpiresAt = acquired.expiresAt;
  const clockOffset = input.now ? Date.now() - input.now.getTime() : 0;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const markLost = (message: string) => {
    if (leaseLost) return;
    leaseLost = true;
    lossMessage = message;
    controller.abort(new LeaseLostError(message));
  };
  const scheduleRenew = () => {
    if (stopped || leaseLost) return;
    const delay = Math.max(1000, Math.floor(ttlMs / 3));
    timer = setTimeout(() => {
      void (async () => {
        try {
          const renewed = await manager.renewLease({
            leaseKey, ownerId, fencingToken: acquired.fencingToken, ttlMs,
          });
          if (!renewed.renewed) {
            markLost('租约续期失败，租约已丢失');
            return;
          }
          currentExpiresAt = renewed.expiresAt;
        } catch {
          // Fail closed: abort the execution and surface lease loss to callers.
          markLost('租约续期异常，租约已丢失');
          return;
        } finally {
          if (!stopped && !leaseLost) scheduleRenew();
        }
      })();
    }, delay);
    timer.unref?.();
  };
  scheduleRenew();
  let releasePromise: Promise<void> | undefined;
  const handle: SelectionLeaseHandle = {
    leaseKey, ownerId, fencingToken: acquired.fencingToken, expiresAt: acquired.expiresAt,
    signal: controller.signal,
    lost: () => leaseLost,
    assertHeld() {
      if (!leaseLost && Date.now() - clockOffset >= currentExpiresAt.getTime()) {
        markLost('租约已过期，执行已中止');
      }
      if (leaseLost) throw new LeaseLostError(lossMessage);
    },
    release() {
      if (!releasePromise) {
        stopped = true;
        if (timer) clearTimeout(timer);
        timer = undefined;
        releasePromise = manager.releaseLease({ leaseKey, ownerId, fencingToken: acquired.fencingToken })
          .then(() => undefined).catch(() => undefined);
      }
      return releasePromise;
    },
  };
  return { acquired: true, handle };
}

export async function acquireSelectionGuard(store: Database, input: {
  siteCode: string;
  ownerId?: string;
  ttlMs?: number;
  now?: Date;
  manager?: LeaseManager;
}): Promise<{ acquired: true; handle: SelectionLeaseHandle } | { acquired: false; reason: string }> {
  const siteCode = scheduleSiteCode(input.siteCode);
  return acquireSlotLeaseGuard(store, {
    leaseKey: selectionLeaseKey(siteCode), slotKind: 'selection', siteCode,
    ownerId: input.ownerId, ttlMs: input.ttlMs, now: input.now, manager: input.manager,
    metadata: { siteCode },
  });
}

export async function runWithSlotLease<T>(store: Database, input: AcquireSlotLeaseInput,
  fn: (handle: SelectionLeaseHandle) => Promise<T>): Promise<
  { acquired: true; value: T } | { acquired: false; reason: string }> {
  const guard = await acquireSlotLeaseGuard(store, input);
  if (!guard.acquired) return guard;
  try {
    return { acquired: true, value: await fn(guard.handle) };
  } finally {
    await guard.handle.release();
  }
}

export async function runWithSelectionLease<T>(store: Database, input: {
  siteCode: string; ownerId?: string; ttlMs?: number; now?: Date; manager?: LeaseManager;
}, fn: (handle: SelectionLeaseHandle) => Promise<T>): Promise<
  { acquired: true; value: T } | { acquired: false; reason: string }> {
  const siteCode = scheduleSiteCode(input.siteCode);
  return runWithSlotLease(store, {
    leaseKey: selectionLeaseKey(siteCode), slotKind: 'selection', siteCode,
    ownerId: input.ownerId, ttlMs: input.ttlMs, now: input.now, manager: input.manager,
    metadata: { siteCode },
  }, fn);
}

export async function checkRedisHealth(redisUrl: string, timeoutMs = 1500) {
  const start = Date.now();
  let client: Redis | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    client = new Redis(redisUrl, {
      lazyConnect: true, connectTimeout: timeoutMs, maxRetriesPerRequest: 1,
      enableOfflineQueue: false, retryStrategy: () => null,
    });
    client.on('error', () => undefined);
    const ping = client.connect().then(() => client!.ping());
    const timed = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error('redis_timeout')), timeoutMs);
      timeout.unref?.();
    });
    await Promise.race([ping, timed]);
    return { ok: true, latencyMs: Date.now() - start };
  } catch {
    return { ok: false, latencyMs: Date.now() - start, message: 'redis_unavailable' };
  } finally {
    if (timeout) clearTimeout(timeout);
    try { client?.disconnect(); } catch { /* ignore */ }
  }
}

export async function enqueueSelectionJobBestEffort(
  redisUrl: string | null | undefined, job: ScheduledSelectionJob & { jobKey: string },
): Promise<{ enqueued: boolean; jobId?: string; reason?: string }> {
  if (resolveQueueMode({ redisUrl }) !== 'bullmq') {
    return { enqueued: false, reason: redisUrl?.trim() ? 'bullmq_disabled' : 'redis_not_configured' };
  }
  if (!redisUrl?.trim()) return { enqueued: false, reason: 'redis_not_configured' };
  const connection = {
    url: redisUrl.trim(), maxRetriesPerRequest: 1, connectTimeout: 1500,
    enableReadyCheck: false, retryStrategy: () => null,
  };
  const queue = new Queue<ScheduledSelectionJob>(SELECTION_QUEUE_NAME, { connection });
  queue.on('error', () => undefined);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const add = queue.add('selection-requested', { ...job, requested: true }, {
      ...buildSelectionJobOptions(), jobId: job.jobKey,
    });
    const timed = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error('redis_timeout')), 2000);
      timeout.unref?.();
    });
    const created = await Promise.race([add, timed]);
    return { enqueued: true, jobId: String(created.id) };
  } catch {
    return { enqueued: false, reason: 'redis_unavailable' };
  } finally {
    if (timeout) clearTimeout(timeout);
    await queue.close().catch(() => undefined);
  }
}

const recoveryDelays = [1000, 5000, 30000];

export class SelectionQueueRuntime {
  readonly queueMode: QueueMode;
  private readonly store: Database;
  private readonly runner: SelectionRunner;
  private readonly isBusy?: SelectionQueueDeps['isBusy'];
  private readonly logger: (message: string) => void;
  private readonly now: () => Date;
  private readonly redisUrl: string | null;
  private readonly ownerId: string;
  private readonly leaseTtlMs?: number;
  private readonly scheduleSyncIntervalMs: number;
  private queue?: Queue<ScheduledSelectionJob>;
  private bullWorker?: Worker<ScheduledSelectionJob, ScheduleRunResult>;
  private readonly runningSites = new Set<EnabledSiteCode>();
  private readonly inFlight = new Set<Promise<unknown>>();
  private closed = false;
  private closePromise?: Promise<void>;
  private initPromise?: Promise<void>;
  private timers = new Map<EnabledSiteCode, ReturnType<typeof setTimeout>>();
  private nextDueAt = new Map<EnabledSiteCode, number>();
  private recoveryAttempt = 0;
  private recoveryTimer?: ReturnType<typeof setTimeout>;
  private scheduleSyncTimer?: ReturnType<typeof setInterval>;
  private scheduleSyncRunning = false;
  private readonly syncedSchedules = new Map<string, string>();

  constructor(deps: SelectionQueueDeps) {
    this.store = deps.store;
    this.runner = deps.runner;
    this.isBusy = deps.isBusy;
    this.logger = deps.logger ?? (message => console.warn('[schedule] ' + message));
    this.now = deps.now ?? (() => new Date());
    this.redisUrl = deps.redisUrl !== undefined ? deps.redisUrl?.trim() || null : process.env.REDIS_URL?.trim() || null;
    const disabled = deps.disableBullmq !== undefined
      ? deps.disableBullmq : envFlag(process.env.DISABLE_BULLMQ);
    this.queueMode = resolveQueueMode({ redisUrl: this.redisUrl, disableBullmq: disabled });
    this.ownerId = deps.ownerId?.trim() || 'worker:' + (process.env.WORKER_ID?.trim() || 'queue') + ':' + randomUUID();
    this.leaseTtlMs = deps.leaseTtlMs;
    this.scheduleSyncIntervalMs = envInterval('SCHEDULE_SYNC_INTERVAL_MS', DEFAULT_SCHEDULE_SYNC_INTERVAL_MS);
  }

  initialize(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.doInitialize().catch(error => {
        this.initPromise = undefined;
        this.scheduleRecovery();
        this.logger('初始化定时选品失败：' + (error instanceof Error ? error.message : '未知错误'));
      });
    }
    return this.initPromise;
  }

  private scheduleRecovery() {
    const delay = recoveryDelays[this.recoveryAttempt];
    if (this.closed || this.recoveryTimer || delay === undefined) return;
    this.recoveryAttempt++;
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = undefined;
      void this.initialize();
    }, delay);
    this.recoveryTimer.unref?.();
  }

  private async doInitialize() {
    if (this.closed) return;
    await getSchedule(this.store, DEFAULT_SITE_CODE, this.now());
    if (this.closed) return;
    const schedules = await listSchedules(this.store, this.now());
    for (const schedule of schedules) {
      if (this.closed) return;
      if (!isEnabledSite(schedule.siteCode)) {
        this.logger('跳过无效或暂未启用站点的定时配置');
        continue;
      }
      await this.syncSchedule(schedule);
    }
    this.startScheduleSync();
    clearTimeout(this.recoveryTimer);
    this.recoveryTimer = undefined;
    this.recoveryAttempt = 0;
  }

  async syncSchedule(schedule: SelectionScheduleView): Promise<void> {
    const siteCode = scheduleSiteCode(schedule.siteCode);
    if (this.closed) return;
    if (this.queueMode === 'bullmq') {
      const queue = this.ensureBull();
      const schedulerId = scheduleSchedulerId(siteCode);
      if (!schedule.enabled) {
        await queue.removeJobScheduler(schedulerId);
        this.syncedSchedules.set(siteCode, scheduleSignature(schedule));
        return;
      }
      const spec = buildScheduleJobSpec(schedule);
      await queue.upsertJobScheduler(spec.schedulerId, spec.repeat, {
        name: spec.job.name,
        data: spec.job.data,
        opts: spec.job.opts,
      });
      this.syncedSchedules.set(siteCode, scheduleSignature(schedule));
      return;
    }
    this.armInProcess(schedule, siteCode);
    this.syncedSchedules.set(siteCode, scheduleSignature(schedule));
  }

  private startScheduleSync() {
    if (this.closed || this.scheduleSyncTimer) return;
    this.scheduleSyncTimer = setInterval(() => {
      if (this.scheduleSyncRunning) return;
      this.scheduleSyncRunning = true;
      void this.syncPersistedSchedules()
        .catch(error => this.logger('同步定时配置失败：' + (error instanceof Error ? error.message : '未知错误')))
        .finally(() => { this.scheduleSyncRunning = false; });
    }, this.scheduleSyncIntervalMs);
    this.scheduleSyncTimer.unref?.();
  }

  // Split workers do not share memory with the API; poll site_schedules so edits activate here.
  async syncPersistedSchedules(): Promise<void> {
    if (this.closed) return;
    const schedules = await listSchedules(this.store, this.now());
    for (const schedule of schedules) {
      if (this.closed) return;
      if (!isEnabledSite(schedule.siteCode)) continue;
      const signature = scheduleSignature(schedule);
      if (this.syncedSchedules.get(schedule.siteCode) === signature) continue;
      await this.syncSchedule(schedule);
    }
  }

  private ensureBull() {
    if (this.queue) return this.queue;
    if (!this.redisUrl) throw new Error('缺少 Redis 连接地址');
    const connection = { url: this.redisUrl, maxRetriesPerRequest: null };
    const queue = new Queue<ScheduledSelectionJob>(SELECTION_QUEUE_NAME, { connection });
    const worker = new Worker<ScheduledSelectionJob, ScheduleRunResult>(
      SELECTION_QUEUE_NAME,
      job => this.processBullJob(job),
      {
        connection,
        concurrency: SELECTION_WORKER_CONCURRENCY,
        removeOnComplete: buildSelectionJobOptions().removeOnComplete,
        removeOnFail: buildSelectionJobOptions().removeOnFail,
      },
    );
    queue.on('error', error => this.logger('选品队列连接异常：' + error.message));
    worker.on('error', error => this.logger('选品队列工作线程异常：' + error.message));
    worker.on('failed', (job, error) => {
      this.logger('选品队列任务失败：' + (job?.id ?? 'unknown') + ' ' + error.message);
    });
    this.queue = queue;
    this.bullWorker = worker;
    return queue;
  }

  private async processBullJob(job: Job<ScheduledSelectionJob, ScheduleRunResult>) {
    if (this.closed) return { skipped: true };
    if (job.data?.requested || job.data?.jobKey) return this.runRequested('queue', job.data);
    const siteCode = scheduleSiteCode(job.data?.siteCode);
    return this.runScheduled('queue', siteCode);
  }

  private async track<T>(task: Promise<T>): Promise<T> {
    this.inFlight.add(task);
    try { return await task; } finally { this.inFlight.delete(task); }
  }

  async runScheduled(source: 'timer' | 'queue' | 'manual' = 'manual',
    siteCode: EnabledSiteCode = DEFAULT_SITE_CODE): Promise<ScheduleRunResult> {
    scheduleSiteCode(siteCode);
    if (this.closed) return { skipped: true };
    if (this.runningSites.has(siteCode) || this.isBusy?.(siteCode)) {
      this.logger('本站已有选品任务运行中，跳过本次定时触发');
      return { skipped: true };
    }
    this.runningSites.add(siteCode);
    try {
      const leased = await this.track(runWithSelectionLease(this.store, {
        siteCode, ownerId: this.ownerId, ttlMs: this.leaseTtlMs,
      }, handle => this.executeScheduled(source, siteCode, handle)));
      if (!leased.acquired) {
        this.logger('本站已有选品任务运行中，跳过本次定时触发');
        return { skipped: true };
      }
      return leased.value;
    } catch (error) {
      this.logger('定时选品执行失败：' + (error instanceof Error ? error.message : '未知错误'));
      if (source === 'queue') throw error;
      return { skipped: false };
    } finally {
      this.runningSites.delete(siteCode);
    }
  }

  async runRequested(source: 'queue' | 'manual' = 'queue', job: ScheduledSelectionJob): Promise<ScheduleRunResult> {
    if (this.closed) return { skipped: true };
    if (source === 'queue') {
      const jobKey = job.jobKey?.trim();
      if (!jobKey) return { skipped: true };
      const claimed = await claimSelectionJobByKey(this.store, jobKey, {
        ownerId: 'bullmq:' + this.ownerId,
        claimTtlMs: configuredLeaseTtl(this.leaseTtlMs),
        now: this.now(),
      });
      if (!claimed) return { skipped: true };
      const payload = claimed.payload;
      if (!isEnabledSite(payload.siteCode) || !Number.isInteger(payload.maxProducts)
        || payload.maxProducts < 1 || payload.maxProducts > 100
        || (payload.triggerMode !== 'auto' && payload.triggerMode !== 'sandbox')) {
        await quarantineSelectionJob(this.store, claimed.id, this.now(), 'invalid_payload');
        this.logger('隔离无效的排队选品任务 #' + claimed.id);
        return { skipped: true };
      }
      let keyword: string | undefined;
      try { keyword = normalizeSelectionKeyword(payload.keyword); } catch {
        await quarantineSelectionJob(this.store, claimed.id, this.now(), 'invalid_keyword');
        this.logger('隔离无效关键字的排队选品任务 #' + claimed.id);
        return { skipped: true };
      }
      const siteCode = scheduleSiteCode(payload.siteCode);
      const claimedJob: ScheduledSelectionJob = {
        siteCode, maxProducts: payload.maxProducts,
        ...(payload.dailyBudgetCny !== undefined ? { dailyBudgetCny: payload.dailyBudgetCny } : {}),
        ...(keyword !== undefined ? { keyword } : {}),
        triggerMode: payload.triggerMode, requested: true, jobKey: payload.jobKey,
      };
      if (this.closed) {
        await rescheduleSelectionJob(this.store, claimed.id, 'worker_closing', 5000, this.now(), claimed.claimedBy)
          .catch(() => undefined);
        return { skipped: true };
      }
      try {
        const leased = await this.track(runWithSelectionLease(this.store, {
          siteCode, ownerId: this.ownerId, ttlMs: this.leaseTtlMs,
        }, async handle => {
          const run = await this.runner.run({ ...claimedJob, signal: handle.signal });
          handle.assertHeld();
          return typeof run?.id === 'string' ? run.id : '';
        }));
        if (!leased.acquired) {
          this.logger('本站已有选品任务运行中，排队任务 #' + claimed.id + ' 延后重试');
          await rescheduleSelectionJob(this.store, claimed.id, 'lease_busy:' + leased.reason, 5000,
            this.now(), claimed.claimedBy);
          return { skipped: true };
        }
        const marked = await markSelectionJobPublished(this.store, claimed.id, this.now(), claimed.claimedBy);
        if (!marked) this.logger('排入选品任务 #' + claimed.id + ' 完成时认领已失效');
        return { skipped: false, runId: leased.value };
      } catch (error) {
        const message = error instanceof Error ? error.message : '未知错误';
        this.logger('排队选品执行失败：' + message);
        await rescheduleSelectionJob(this.store, claimed.id, message, 30_000,
          this.now(), claimed.claimedBy).catch(() => undefined);
        throw error;
      }
    }
    const siteCode = scheduleSiteCode(job.siteCode);
    if (this.closed) return { skipped: true };
    let keyword: string | undefined;
    try { keyword = normalizeSelectionKeyword(job.keyword); } catch {
      this.logger('丢弃关键字格式无效的排队选品任务');
      return { skipped: true };
    }
    try {
      const leased = await this.track(runWithSelectionLease(this.store, {
        siteCode, ownerId: this.ownerId, ttlMs: this.leaseTtlMs,
      }, async handle => {
        const run = await this.runner.run({
          siteCode, maxProducts: job.maxProducts, dailyBudgetCny: job.dailyBudgetCny, triggerMode: job.triggerMode,
          ...(keyword !== undefined ? { keyword } : {}),
          jobKey: job.jobKey, signal: handle.signal,
        });
        handle.assertHeld();
        return typeof run?.id === 'string' ? run.id : '';
      }));
      if (!leased.acquired) {
        this.logger('本站已有选品任务运行中，跳过本次排队任务');
        return { skipped: true };
      }
      return { skipped: false, runId: leased.value };
    } catch (error) {
      this.logger('排队选品执行失败：' + (error instanceof Error ? error.message : '未知错误'));
      return { skipped: false };
    }
  }

  private async executeScheduled(source: 'timer' | 'queue' | 'manual', siteCode: EnabledSiteCode,
    handle: SelectionLeaseHandle): Promise<ScheduleRunResult> {
    const schedule = await getSchedule(this.store, siteCode, this.now());
    if (this.closed || this.isBusy?.(siteCode) || (source !== 'manual' && !schedule.enabled)) return { skipped: true };
    const { maxProducts, dailyBudgetCny, triggerMode } = schedule;
    const run = await this.runner.run({ siteCode, maxProducts, dailyBudgetCny, triggerMode, signal: handle.signal });
    handle.assertHeld();
    const runId = typeof run?.id === 'string' ? run.id : '';
    await recordScheduleRun(this.store, runId, this.now(), siteCode);
    return { skipped: false, runId };
  }

  private armInProcess(schedule: SelectionScheduleView, siteCode: EnabledSiteCode) {
    const existing = this.timers.get(siteCode);
    if (existing) {
      clearTimeout(existing);
      this.timers.delete(siteCode);
    }
    this.nextDueAt.delete(siteCode);
    if (this.closed || this.queueMode !== 'in_process' || !schedule.enabled) return;
    const next = nextCronRun(staggerCronExpression(schedule.cronExpr, siteCode), this.now(), schedule.timezone);
    const delay = Math.max(1000, next.getTime() - this.now().getTime());
    this.nextDueAt.set(siteCode, next.getTime());
    const timer = setTimeout(() => {
      this.timers.delete(siteCode);
      void this.track(this.tickInProcess(siteCode));
    }, Math.min(delay, 2_147_000_000));
    timer.unref?.();
    this.timers.set(siteCode, timer);
  }

  private async tickInProcess(siteCode: EnabledSiteCode = DEFAULT_SITE_CODE) {
    scheduleSiteCode(siteCode);
    if (this.closed) return;
    if (this.now().getTime() >= (this.nextDueAt.get(siteCode) ?? 0) - 1000) await this.runScheduled('timer', siteCode);
    await this.refreshSite(siteCode);
  }

  private async refreshSite(siteCode: EnabledSiteCode, attempt = 0) {
    if (this.closed) return;
    try {
      const saved = await getSchedule(this.store, siteCode, this.now());
      await this.syncSchedule(saved);
    } catch (error) {
      // Retry just the refresh, never the run or another site's timer.
      this.logger('刷新定时选品失败：' + (error instanceof Error ? error.message : '未知错误'));
      const delay = recoveryDelays[attempt];
      if (this.closed || delay === undefined) return;
      clearTimeout(this.timers.get(siteCode));
      const timer = setTimeout(() => {
        this.timers.delete(siteCode);
        void this.track(this.refreshSite(siteCode, attempt + 1));
      }, delay);
      timer.unref?.();
      this.timers.set(siteCode, timer);
    }
  }

  close(): Promise<void> {
    if (!this.closePromise) this.closePromise = this.doClose();
    return this.closePromise;
  }

  private async doClose() {
    this.closed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.nextDueAt.clear();
    clearTimeout(this.recoveryTimer);
    if (this.scheduleSyncTimer) clearInterval(this.scheduleSyncTimer);
    this.scheduleSyncTimer = undefined;
    const worker = this.bullWorker;
    this.bullWorker = undefined;
    if (worker) await worker.pause(true).catch(() => undefined);
    if (this.initPromise || this.inFlight.size) {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled([this.initPromise, ...this.inFlight]),
        new Promise<void>(resolve => { timeout = setTimeout(resolve, 2000); }),
      ]);
      clearTimeout(timeout);
    }
    if (worker) await worker.close().catch(() => undefined);
    const queue = this.queue;
    this.queue = undefined;
    if (queue) await queue.close().catch(() => undefined);
  }
}

export function createSelectionQueueRuntime(deps: SelectionQueueDeps) {
  return new SelectionQueueRuntime(deps);
}
