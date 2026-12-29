import { randomUUID } from 'node:crypto';
import type { Database } from './runtime.js';

export const SELECTION_REQUEST_EVENT = 'selection.requested';
export const DEFAULT_WORKER_HEARTBEAT_MAX_AGE_MS = 60_000;
export const DEFAULT_OUTBOX_CLAIM_TTL_MS = 5 * 60 * 1000;

export interface WorkerHeartbeatInput {
  workerId: string;
  role?: string;
  at?: Date;
  metadata?: Record<string, unknown>;
}
export interface WorkerHeartbeatView {
  workerId: string;
  role: string;
  lastSeenAt: string;
  metadata: Record<string, unknown>;
}

function iso(value: unknown): string | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value === 'string') {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  return null;
}

export async function upsertWorkerHeartbeat(store: Database, input: WorkerHeartbeatInput): Promise<WorkerHeartbeatView> {
  const at = input.at ?? new Date();
  const role = input.role?.trim() || 'worker';
  const metadata = input.metadata ?? {};
  const result = await store.pg.query<{ worker_id: string; role: string; last_seen_at: Date | string; metadata: unknown }>(
    `INSERT INTO worker_heartbeats (worker_id, role, last_seen_at, metadata)
     VALUES ($1,$2,$3,$4::jsonb)
     ON CONFLICT (worker_id) DO UPDATE SET role=EXCLUDED.role, last_seen_at=EXCLUDED.last_seen_at, metadata=EXCLUDED.metadata
     RETURNING worker_id, role, last_seen_at, metadata`,
    [input.workerId, role, at, JSON.stringify(metadata)]);
  const row = result.rows[0]!;
  return {
    workerId: row.worker_id,
    role: row.role,
    lastSeenAt: iso(row.last_seen_at) ?? at.toISOString(),
    metadata: row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)
      ? row.metadata as Record<string, unknown> : {},
  };
}

export async function latestWorkerHeartbeat(store: Database, role = 'worker'): Promise<WorkerHeartbeatView | null> {
  const result = await store.pg.query<{ worker_id: string; role: string; last_seen_at: Date | string; metadata: unknown }>(
    'SELECT worker_id, role, last_seen_at, metadata FROM worker_heartbeats WHERE role=$1 ORDER BY last_seen_at DESC LIMIT 1',
    [role]);
  const row = result.rows[0];
  if (!row) return null;
  return {
    workerId: row.worker_id,
    role: row.role,
    lastSeenAt: iso(row.last_seen_at) ?? new Date(0).toISOString(),
    metadata: row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)
      ? row.metadata as Record<string, unknown> : {},
  };
}

export async function workerHeartbeatStatus(store: Database, options: {
  role?: string; maxAgeMs?: number; now?: Date;
} = {}): Promise<{ ok: boolean; reason?: string; workerId?: string; lastSeenAt?: string; ageMs?: number }> {
  const role = options.role ?? 'worker';
  const now = options.now ?? new Date();
  const maxAgeMs = options.maxAgeMs && options.maxAgeMs > 0 ? options.maxAgeMs : DEFAULT_WORKER_HEARTBEAT_MAX_AGE_MS;
  const latest = await latestWorkerHeartbeat(store, role);
  if (!latest) return { ok: false, reason: 'no_worker_heartbeat' };
  const ageMs = now.getTime() - new Date(latest.lastSeenAt).getTime();
  if (!Number.isFinite(ageMs) || ageMs > maxAgeMs) {
    return { ok: false, reason: 'worker_heartbeat_stale', workerId: latest.workerId, lastSeenAt: latest.lastSeenAt, ageMs };
  }
  return { ok: true, workerId: latest.workerId, lastSeenAt: latest.lastSeenAt, ageMs: Math.max(0, ageMs) };
}

export interface SelectionJobPayload {
  jobKey: string;
  siteCode: string;
  maxProducts: number;
  dailyBudgetCny?: number;
  triggerMode: 'auto' | 'sandbox';
  keyword?: string;
  requestedBy?: string | null;
  requestedAt?: string;
}
export interface PendingSelectionJob {
  id: number;
  jobKey: string;
  payload: SelectionJobPayload;
  createdAt: string;
  claimedBy?: string;
}

export async function persistSelectionJob(store: Database, input: {
  siteCode: string; maxProducts: number; dailyBudgetCny?: number;
  triggerMode: 'auto' | 'sandbox'; keyword?: string; requestedBy?: string | null;
}): Promise<PendingSelectionJob> {
  const jobKey = randomUUID();
  const createdAt = new Date().toISOString();
  const payload: SelectionJobPayload = { ...input, jobKey, requestedAt: createdAt };
  const result = await store.pg.query<{ id: string }>(
    `INSERT INTO outbox_events (aggregate_type, aggregate_id, event_type, payload, dedupe_key, available_at, created_at)
     VALUES ('selection', 0, $1, $2::jsonb, $3, now(), now()) RETURNING id::text AS id`,
    [SELECTION_REQUEST_EVENT, JSON.stringify(payload), jobKey]);
  return { id: Number(result.rows[0]!.id), jobKey, payload, createdAt };
}

function parsePayload(value: unknown): SelectionJobPayload | null {
  let data = value;
  if (typeof value === 'string') {
    try { data = JSON.parse(value); } catch { return null; }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const payload = data as Record<string, unknown>;
  if (typeof payload.jobKey !== 'string' || typeof payload.siteCode !== 'string') return null;
  if (typeof payload.maxProducts !== 'number' || (payload.triggerMode !== 'auto' && payload.triggerMode !== 'sandbox')) return null;
  if (payload.keyword !== undefined && typeof payload.keyword !== 'string') return null;
  return payload as unknown as SelectionJobPayload;
}

export async function listPendingSelectionJobs(store: Database, options: { now?: Date; limit?: number } = {}): Promise<PendingSelectionJob[]> {
  const now = options.now ?? new Date();
  const limit = Math.min(Math.max(options.limit ?? 20, 1), 100);
  const jobs: PendingSelectionJob[] = [];
  let cursor = '0';
  const batch = Math.max(limit * 4, 50);
  while (jobs.length < limit) {
    const result = await store.pg.query<{ id: string; dedupe_key: string; payload: unknown; created_at: Date | string }>(
      `SELECT id::text AS id, dedupe_key, payload, created_at FROM outbox_events
       WHERE event_type=$1 AND published_at IS NULL AND quarantined_at IS NULL
         AND available_at <= $2 AND (claim_expires_at IS NULL OR claim_expires_at <= $2)
         AND id > $3::bigint
       ORDER BY id LIMIT $4`,
      [SELECTION_REQUEST_EVENT, now, cursor, batch]);
    if (!result.rows.length) break;
    for (const row of result.rows) {
      cursor = row.id;
      const payload = parsePayload(row.payload);
      if (!payload) {
        // Quarantine poison rows so they cannot consume the batch and starve valid jobs.
        await quarantineSelectionJob(store, Number(row.id), now, 'malformed_payload');
        continue;
      }
      jobs.push({ id: Number(row.id), jobKey: row.dedupe_key, payload, createdAt: iso(row.created_at) ?? now.toISOString() });
      if (jobs.length >= limit) break;
    }
    if (result.rows.length < batch) break;
  }
  return jobs;
}

function claimOwnerOf(value?: string) {
  return value?.trim() || 'outbox:' + randomUUID();
}

function claimTtlOf(value?: number) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value) : DEFAULT_OUTBOX_CLAIM_TTL_MS;
}

function claimedJob(row: { id: string; dedupe_key: string; payload: unknown; created_at: Date | string },
  now: Date, claimOwner: string): PendingSelectionJob | null {
  const payload = parsePayload(row.payload);
  if (!payload) return null;
  return {
    id: Number(row.id), jobKey: row.dedupe_key, payload,
    createdAt: iso(row.created_at) ?? now.toISOString(), claimedBy: claimOwner,
  };
}

export async function claimSelectionJob(store: Database, id: number, now = new Date(),
  options: { ownerId?: string; claimTtlMs?: number } = {}): Promise<PendingSelectionJob | null> {
  const ownerId = claimOwnerOf(options.ownerId);
  const claimExpiresAt = new Date(now.getTime() + claimTtlOf(options.claimTtlMs));
  const result = await store.pg.query<{ id: string; dedupe_key: string; payload: unknown; created_at: Date | string }>(
    `UPDATE outbox_events SET claimed_by=$3, claimed_at=$2, claim_expires_at=$4
     WHERE id=$1 AND event_type=$5 AND published_at IS NULL AND quarantined_at IS NULL
       AND available_at <= $2 AND (claim_expires_at IS NULL OR claim_expires_at <= $2)
     RETURNING id::text AS id, dedupe_key, payload, created_at`,
    [id, now, ownerId, claimExpiresAt, SELECTION_REQUEST_EVENT]);
  const row = result.rows[0];
  if (!row) return null;
  const job = claimedJob(row, now, ownerId);
  if (!job) {
    await quarantineSelectionJob(store, Number(row.id), now, 'malformed_payload');
    return null;
  }
  return job;
}

export async function claimSelectionJobByKey(store: Database, jobKey: string,
  options: { ownerId?: string; claimTtlMs?: number; now?: Date } = {}): Promise<PendingSelectionJob | null> {
  const now = options.now ?? new Date();
  const key = jobKey.trim();
  if (!key) return null;
  const ownerId = claimOwnerOf(options.ownerId);
  const claimExpiresAt = new Date(now.getTime() + claimTtlOf(options.claimTtlMs));
  const result = await store.pg.query<{ id: string; dedupe_key: string; payload: unknown; created_at: Date | string }>(
    `UPDATE outbox_events SET claimed_by=$3, claimed_at=$2, claim_expires_at=$4
     WHERE dedupe_key=$1 AND event_type=$5 AND published_at IS NULL AND quarantined_at IS NULL
       AND available_at <= $2 AND (claim_expires_at IS NULL OR claim_expires_at <= $2)
     RETURNING id::text AS id, dedupe_key, payload, created_at`,
    [key, now, ownerId, claimExpiresAt, SELECTION_REQUEST_EVENT]);
  const row = result.rows[0];
  if (!row) return null;
  const job = claimedJob(row, now, ownerId);
  if (!job) {
    await quarantineSelectionJob(store, Number(row.id), now, 'malformed_payload');
    return null;
  }
  return job;
}

export async function markSelectionJobPublished(store: Database, id: number, now = new Date(), claimOwner?: string) {
  const result = await store.pg.query<{ id: string }>(
    `UPDATE outbox_events SET published_at=$2, claimed_by=NULL, claimed_at=NULL, claim_expires_at=NULL
     WHERE id=$1 AND published_at IS NULL AND quarantined_at IS NULL
       AND ($3::text IS NULL OR claimed_by=$3)
       AND (claim_expires_at IS NULL OR claim_expires_at > $2)
     RETURNING id::text AS id`, [id, now, claimOwner ?? null]);
  return result.rows.length > 0;
}

export async function rescheduleSelectionJob(store: Database, id: number, error: string, delayMs = 60_000,
  now = new Date(), claimOwner?: string) {
  const availableAt = new Date(now.getTime() + Math.max(1000, delayMs));
  await store.pg.query(
    `UPDATE outbox_events SET published_at=NULL, claimed_by=NULL, claimed_at=NULL, claim_expires_at=NULL,
       available_at=$3,
       payload = CASE WHEN jsonb_typeof(payload)='object'
         THEN payload || jsonb_build_object('lastError', $2::text) ELSE payload END
     WHERE id=$1 AND event_type=$4 AND published_at IS NULL AND quarantined_at IS NULL
       AND ($5::text IS NULL OR claimed_by=$5)`,
    [id, error.slice(0, 500), availableAt, SELECTION_REQUEST_EVENT, claimOwner ?? null]);
}

export async function quarantineSelectionJob(store: Database, id: number, now = new Date(), reason = 'malformed_payload') {
  const result = await store.pg.query<{ id: string }>(
    `UPDATE outbox_events SET quarantined_at=$2, claimed_by=NULL, claimed_at=NULL, claim_expires_at=NULL,
       payload = CASE WHEN jsonb_typeof(payload)='object'
         THEN payload || jsonb_build_object('quarantineReason', $3::text) ELSE payload END
     WHERE id=$1 AND published_at IS NULL AND quarantined_at IS NULL
     RETURNING id::text AS id`, [id, now, reason.slice(0, 200)]);
  return result.rows.length > 0;
}

export async function listQueuedPublishJobs(store: Database, limit = 20): Promise<number[]> {
  const result = await store.pg.query<{ id: string }>(
    "SELECT id::text AS id FROM publish_jobs WHERE status='queued' ORDER BY id LIMIT $1", [Math.min(Math.max(limit, 1), 100)]);
  return result.rows.map(row => Number(row.id));
}
