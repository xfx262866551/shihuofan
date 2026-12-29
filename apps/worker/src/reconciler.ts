import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import { TikTokShopSEAAdapter } from '@selection/adapters';
import {
  claimSelectionJob, createLeaseManager, listPendingSelectionJobs, listQueuedPublishJobs,
  markSelectionJobPublished, quarantineSelectionJob, rescheduleSelectionJob, upsertWorkerHeartbeat,
  runQueuedPublishJob, type Database, type PendingSelectionJob,
} from '@selection/db';
import { isEnabledSite, normalizeSelectionKeyword, type SiteCode } from '@selection/core';
import {
  DEFAULT_WORKER_HEARTBEAT_INTERVAL_MS, runWithSelectionLease, runWithSlotLease,
  type ScheduledSelectionJob, type SelectionRunner,
} from './queue.js';

export interface OutboxReconcilerDeps {
  store: Database;
  runner: SelectionRunner;
  workerId?: string;
  logger?: (message: string) => void;
  now?: () => Date;
  intervalMs?: number;
  heartbeatIntervalMs?: number;
  leaseTtlMs?: number;
  publishRunner?: (jobId: number) => Promise<void>;
  onHeartbeat?: () => void | Promise<void>;
}

export interface ReconcileReport {
  at: string;
  workerId: string;
  heartbeated: boolean;
  reapedLeases: number;
  pendingJobs: number;
  processedJobs: number;
  failedJobs: number;
  queuedPublishJobs: number;
}

function envInterval() {
  const raw = process.env.OUTBOX_RECONCILE_INTERVAL_MS?.trim();
  const value = raw ? Number(raw) : NaN;
  return Number.isFinite(value) && value >= 1000 ? Math.floor(value) : 10_000;
}

function envHeartbeatInterval() {
  const raw = process.env.WORKER_HEARTBEAT_INTERVAL_MS?.trim();
  const value = raw ? Number(raw) : NaN;
  return Number.isFinite(value) && value >= 1000 ? Math.floor(value) : DEFAULT_WORKER_HEARTBEAT_INTERVAL_MS;
}

function jobFromPending(item: PendingSelectionJob): ScheduledSelectionJob | null {
  const { payload } = item;
  if (!isEnabledSite(payload.siteCode)) return null;
  if (!Number.isInteger(payload.maxProducts) || payload.maxProducts < 1 || payload.maxProducts > 100) return null;
  if (payload.triggerMode !== 'auto' && payload.triggerMode !== 'sandbox') return null;
  let keyword: string | undefined;
  if (payload.keyword !== undefined && typeof payload.keyword !== 'string') return null;
  try { keyword = normalizeSelectionKeyword(payload.keyword); } catch { return null; }
  return {
    siteCode: payload.siteCode,
    maxProducts: payload.maxProducts,
    ...(payload.dailyBudgetCny !== undefined ? { dailyBudgetCny: payload.dailyBudgetCny } : {}),
    ...(keyword !== undefined ? { keyword } : {}),
    triggerMode: payload.triggerMode,
    requested: true,
    jobKey: payload.jobKey,
  } as ScheduledSelectionJob;
}

export class OutboxReconciler {
  private readonly store: Database;
  private readonly runner: SelectionRunner;
  private readonly workerId: string;
  private readonly logger: (message: string) => void;
  private readonly now: () => Date;
  private readonly intervalMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly leaseTtlMs?: number;
  private readonly publishRunner?: (jobId: number) => Promise<void>;
  private readonly onHeartbeat?: () => void | Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private stopped = false;
  private readonly inFlight = new Set<Promise<unknown>>();

  constructor(deps: OutboxReconcilerDeps) {
    this.store = deps.store;
    this.runner = deps.runner;
    this.workerId = deps.workerId?.trim() || (process.env.WORKER_ID?.trim() || 'worker') + '-' + hostname() + '-' + process.pid;
    this.logger = deps.logger ?? (message => console.warn('[reconciler] ' + message));
    this.now = deps.now ?? (() => new Date());
    this.intervalMs = deps.intervalMs && deps.intervalMs >= 1000 ? deps.intervalMs : envInterval();
    this.heartbeatIntervalMs = deps.heartbeatIntervalMs && deps.heartbeatIntervalMs >= 1000
      ? deps.heartbeatIntervalMs : envHeartbeatInterval();
    this.leaseTtlMs = deps.leaseTtlMs;
    this.publishRunner = deps.publishRunner;
    this.onHeartbeat = deps.onHeartbeat;
  }

  private async heartbeatOnce() {
    const now = this.now();
    await upsertWorkerHeartbeat(this.store, {
      workerId: this.workerId, role: 'worker', at: now,
      metadata: { pid: process.pid, host: hostname(), intervalMs: this.intervalMs },
    });
    if (this.onHeartbeat) await this.onHeartbeat();
  }

  private startHeartbeat() {
    if (this.heartbeatTimer || this.stopped) return;
    const beat = () => {
      void this.heartbeatOnce().catch(error => {
        this.logger('写入工作进程心跳失败：' + (error instanceof Error ? error.message : '未知错误'));
      });
    };
    beat();
    this.heartbeatTimer = setInterval(beat, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  async runOnce(): Promise<ReconcileReport> {
    const now = this.now();
    await this.heartbeatOnce();
    const leases = createLeaseManager(this.store);
    const reaped = await leases.reapExpiredLeases({ now });
    const pending = await listPendingSelectionJobs(this.store, { now, limit: 10 });
    const queuedPublishJobs = await listQueuedPublishJobs(this.store, 20);
    let processedJobs = 0;
    let failedJobs = 0;
    for (const pendingJob of pending) {
      if (this.stopped) break;
      const claimed = await claimSelectionJob(this.store, pendingJob.id, this.now(), {
        ownerId: 'reconciler:' + this.workerId + ':' + randomExecutionId(),
        claimTtlMs: this.leaseTtlMs,
      });
      if (!claimed) continue;
      const job = jobFromPending(claimed);
      if (!job) {
        failedJobs++;
        await quarantineSelectionJob(this.store, claimed.id, this.now(), 'invalid_payload');
        this.logger('丢弃无效的排入选品任务 #' + claimed.id);
        continue;
      }
      try {
        const leased = await runWithSelectionLease(this.store, {
          siteCode: job.siteCode, ownerId: 'reconciler:' + this.workerId, ttlMs: this.leaseTtlMs, now: this.now(),
        }, async handle => {
          const run = await this.runner.run({ ...job, signal: handle.signal });
          handle.assertHeld();
          return typeof run?.id === 'string' ? run.id : '';
        });
        if (!leased.acquired) {
          await rescheduleSelectionJob(this.store, claimed.id, 'lease_busy:' + leased.reason, 5000,
            this.now(), claimed.claimedBy);
          this.logger('站点 ' + job.siteCode + ' 选品租约占用中，任务 #' + claimed.id + ' 延后重试');
          continue;
        }
        if (!await markSelectionJobPublished(this.store, claimed.id, this.now(), claimed.claimedBy)) {
          failedJobs++;
          this.logger('排入选品任务 #' + claimed.id + ' 完成时认领已失效');
          continue;
        }
        processedJobs++;
      } catch (error) {
        failedJobs++;
        const message = error instanceof Error ? error.message : 'unknown';
        await rescheduleSelectionJob(this.store, claimed.id, message, 30_000,
          this.now(), claimed.claimedBy).catch(() => undefined);
        this.logger('排入选品任务 #' + claimed.id + ' 执行失败：' + message);
      }
    }
    if (this.publishRunner) {
      for (const jobId of queuedPublishJobs) {
        if (this.stopped) break;
        try { await this.publishRunner(jobId); }
        catch (error) { this.logger('排入发布任务 #' + jobId + ' 执行失败：' + (error instanceof Error ? error.message : '未知错误')); }
      }
    }
    return {
      at: this.now().toISOString(),
      workerId: this.workerId,
      heartbeated: true,
      reapedLeases: reaped.reaped,
      pendingJobs: pending.length,
      processedJobs,
      failedJobs,
      queuedPublishJobs: queuedPublishJobs.length,
    };
  }

  start() {
    if (this.timer || this.stopped) return;
    this.startHeartbeat();
    const tick = () => {
      const task = this.runOnce().catch(error => {
        this.logger('周期对账失败：' + (error instanceof Error ? error.message : '未知错误'));
      });
      this.inFlight.add(task);
      void task.finally(() => {
        this.inFlight.delete(task);
        if (this.stopped || this.timer) return;
        this.timer = setTimeout(() => { this.timer = undefined; tick(); }, this.intervalMs);
        this.timer.unref?.();
      });
    };
    tick();
  }

  async stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
    await Promise.allSettled([...this.inFlight]);
  }
}

function randomExecutionId() {
  return randomUUID();
}

export function createOutboxReconciler(deps: OutboxReconcilerDeps) {
  return new OutboxReconciler(deps);
}

export function createPublishRunner(store: Database, options: {
  workerId?: string; leaseTtlMs?: number; logger?: (message: string) => void;
} = {}) {
  const workerId = options.workerId?.trim() || process.env.WORKER_ID?.trim() || 'worker';
  const logger = options.logger ?? (message => console.warn('[publish] ' + message));
  return async (jobId: number): Promise<void> => {
    const leased = await runWithSlotLease(store, {
      leaseKey: 'publish:job:' + jobId,
      slotKind: 'publish',
      ownerId: 'publish:' + workerId,
      ttlMs: options.leaseTtlMs,
    }, async handle => {
      handle.assertHeld();
      const result = await runQueuedPublishJob(store, jobId, {
        adapter: context => new TikTokShopSEAAdapter({
          mode: context.mode,
          siteCode: context.siteCode as SiteCode,
        }),
      });
      handle.assertHeld();
      return result;
    });
    if (!leased.acquired) {
      logger('发布槽位占用中，任务 #' + jobId + ' 保持排队等待重试');
      return;
    }
    if (!leased.value.processed) logger('发布任务 #' + jobId + ' 未被认领或已处理');
  };
}
