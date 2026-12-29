import type { Database } from './runtime.js';

export const LEASE_SLOT_CAPS: Readonly<Record<string, number>> = Object.freeze({
  compose: 1,
  publish: 1,
  selection: 2,
});
export const SELECTION_SLOT_CAP = 2;
export const DEFAULT_LEASE_TTL_MS = 5 * 60 * 1000;
export type FencingToken = number | string;

export interface AcquireLeaseInput {
  leaseKey: string;
  slotKind: string;
  siteCode?: string | null;
  ownerId: string;
  ttlMs?: number;
  metadata?: Record<string, unknown>;
  now?: Date;
}
export type AcquireLeaseResult =
  | { acquired: true; leaseKey: string; fencingToken: FencingToken; expiresAt: Date }
  | { acquired: false; reason: string };

export interface RenewLeaseInput {
  leaseKey: string;
  ownerId: string;
  fencingToken: number | string | bigint;
  ttlMs?: number;
  now?: Date;
}
export type RenewLeaseResult =
  | { renewed: true; fencingToken: FencingToken; expiresAt: Date }
  | { renewed: false; reason: string };

export interface ReleaseLeaseInput {
  leaseKey: string;
  ownerId: string;
  fencingToken: number | string | bigint;
}
export interface ReapLeasesInput { now?: Date }
export interface ReapedLeases { reaped: number; leaseKeys: string[] }

export interface LeaseManager {
  acquireLease(input: AcquireLeaseInput): Promise<AcquireLeaseResult>;
  renewLease(input: RenewLeaseInput): Promise<RenewLeaseResult>;
  releaseLease(input: ReleaseLeaseInput): Promise<{ released: boolean }>;
  reapExpiredLeases(input?: ReapLeasesInput): Promise<ReapedLeases>;
  listActiveLeases(now?: Date): Promise<{ leaseKey: string; slotKind: string; siteCode: string | null; ownerId: string; fencingToken: FencingToken; expiresAt: Date }[]>;
}

type Queryable = {
  query<R extends Record<string, unknown> = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: R[] }>;
};

function shortTransaction<T>(store: Database, run: (tx: Queryable) => Promise<T>): Promise<T> {
  const pg = store.pg as unknown as { transaction<R>(fn: (tx: Queryable) => Promise<R>): Promise<R> };
  return pg.transaction(run);
}

function asDate(value: unknown, fallback: Date) {
  if (value instanceof Date) return value;
  if (typeof value === 'string' || typeof value === 'number') {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return date;
  }
  return fallback;
}

function ttlOf(value: number | undefined) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : DEFAULT_LEASE_TTL_MS;
}

// Keep DB bigint fencing tokens exact; only expose a JS number while it is safe.
function tokenView(text: string): FencingToken {
  const value = BigInt(text);
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : text;
}

function tokenText(value: number | string | bigint): string | null {
  if (typeof value === 'bigint') return value > 0n ? value.toString() : null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isInteger(value) || value <= 0) return null;
    return BigInt(value).toString();
  }
  const text = value.trim();
  if (!/^\d+$/.test(text) || BigInt(text) <= 0n) return null;
  return text;
}

export function createLeaseManager(store: Database): LeaseManager {
  return {
    async acquireLease(input) {
      const now = input.now ?? new Date();
      const ttlMs = ttlOf(input.ttlMs);
      const expiresAt = new Date(now.getTime() + ttlMs);
      const leaseKey = input.leaseKey.trim();
      if (!leaseKey || !input.ownerId.trim() || !input.slotKind.trim()) {
        return { acquired: false, reason: 'invalid_lease' };
      }
      return shortTransaction(store, async tx => {
        // Advisory xact lock covers only the slot check + row upsert; it is released on commit.
        await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", ['job_leases:slots']);
        const existing = await tx.query<{ owner_id: string; fencing_token: string; expires_at: Date }>(
          'SELECT owner_id, fencing_token::text AS fencing_token, expires_at FROM job_leases WHERE lease_key=$1 FOR UPDATE',
          [leaseKey]);
        const row = existing.rows[0];
        // An unexpired lease is held by someone (even a retry of the same owner); never overwrite it.
        if (row && asDate(row.expires_at, new Date(0)).getTime() > now.getTime()) {
          return { acquired: false, reason: 'lease_held' };
        }
        const slotKind = input.slotKind.trim();
        const siteCode = input.siteCode ?? null;
        if (slotKind === 'selection' && siteCode) {
          const busy = await tx.query(
            "SELECT 1 FROM job_leases WHERE slot_kind='selection' AND site_code=$1 AND lease_key<>$2 AND expires_at > $3 LIMIT 1",
            [siteCode, leaseKey, now]);
          if (busy.rows.length) return { acquired: false, reason: 'site_busy' };
        }
        const cap = LEASE_SLOT_CAPS[slotKind];
        if (cap !== undefined) {
          const active = await tx.query<{ n: number | string }>(
            'SELECT count(*)::int AS n FROM job_leases WHERE slot_kind=$1 AND lease_key<>$2 AND expires_at > $3',
            [slotKind, leaseKey, now]);
          if (Number(active.rows[0]?.n ?? 0) >= cap) return { acquired: false, reason: 'slot_cap_reached' };
        }
        const tokenRow = await tx.query<{ token: string }>("SELECT nextval('job_leases_fencing_seq')::text AS token");
        const fencingToken = tokenText(tokenRow.rows[0]?.token ?? '');
        if (!fencingToken) return { acquired: false, reason: 'fencing_token_unavailable' };
        await tx.query(
          `INSERT INTO job_leases (lease_key, slot_kind, site_code, owner_id, fencing_token, acquired_at, heartbeat_at, expires_at, metadata)
           VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8::jsonb)
           ON CONFLICT (lease_key) DO UPDATE SET slot_kind=EXCLUDED.slot_kind, site_code=EXCLUDED.site_code,
             owner_id=EXCLUDED.owner_id, fencing_token=EXCLUDED.fencing_token, acquired_at=EXCLUDED.acquired_at,
             heartbeat_at=EXCLUDED.heartbeat_at, expires_at=EXCLUDED.expires_at, metadata=EXCLUDED.metadata`,
          [leaseKey, slotKind, siteCode, input.ownerId, fencingToken, now, expiresAt, JSON.stringify(input.metadata ?? {})]);
        return { acquired: true, leaseKey, fencingToken: tokenView(fencingToken), expiresAt };
      });
    },
    async renewLease(input) {
      const now = input.now ?? new Date();
      const ttlMs = ttlOf(input.ttlMs);
      const expiresAt = new Date(now.getTime() + ttlMs);
      const fencingToken = tokenText(input.fencingToken);
      if (!fencingToken) return { renewed: false as const, reason: 'lease_lost' };
      return shortTransaction(store, async tx => {
        const updated = await tx.query<{ fencing_token: string; expires_at: Date }>(
          `UPDATE job_leases SET heartbeat_at=$4, expires_at=$5
           WHERE lease_key=$1 AND owner_id=$2 AND fencing_token=$3::bigint AND expires_at > $4
           RETURNING fencing_token::text AS fencing_token, expires_at`,
          [input.leaseKey, input.ownerId, fencingToken, now, expiresAt]);
        const row = updated.rows[0];
        if (!row) return { renewed: false as const, reason: 'lease_lost' };
        return { renewed: true as const, fencingToken: tokenView(row.fencing_token), expiresAt: asDate(row.expires_at, expiresAt) };
      });
    },
    async releaseLease(input) {
      const fencingToken = tokenText(input.fencingToken);
      if (!fencingToken) return { released: false };
      return shortTransaction(store, async tx => {
        const deleted = await tx.query<{ lease_key: string }>(
          'DELETE FROM job_leases WHERE lease_key=$1 AND owner_id=$2 AND fencing_token=$3::bigint RETURNING lease_key',
          [input.leaseKey, input.ownerId, fencingToken]);
        return { released: deleted.rows.length > 0 };
      });
    },
    async reapExpiredLeases(input = {}) {
      const now = input.now ?? new Date();
      return shortTransaction(store, async tx => {
        const deleted = await tx.query<{ lease_key: string }>(
          'DELETE FROM job_leases WHERE expires_at <= $1 RETURNING lease_key', [now]);
        const leaseKeys = deleted.rows.map(row => row.lease_key);
        return { reaped: leaseKeys.length, leaseKeys };
      });
    },
    async listActiveLeases(now = new Date()) {
      const result = await store.pg.query<{ lease_key: string; slot_kind: string; site_code: string | null; owner_id: string; fencing_token: string; expires_at: Date }>(
        'SELECT lease_key, slot_kind, site_code, owner_id, fencing_token::text AS fencing_token, expires_at FROM job_leases WHERE expires_at > $1 ORDER BY lease_key',
        [now]);
      return result.rows.map(row => ({
        leaseKey: row.lease_key, slotKind: row.slot_kind, siteCode: row.site_code ?? null,
        ownerId: row.owner_id, fencingToken: tokenView(row.fencing_token), expiresAt: asDate(row.expires_at, now),
      }));
    },
  };
}

export async function acquireLease(store: Database, input: AcquireLeaseInput) {
  return createLeaseManager(store).acquireLease(input);
}
export async function renewLease(store: Database, input: RenewLeaseInput) {
  return createLeaseManager(store).renewLease(input);
}
export async function releaseLease(store: Database, input: ReleaseLeaseInput) {
  return createLeaseManager(store).releaseLease(input);
}
export async function reapExpiredLeases(store: Database, input: ReapLeasesInput = {}) {
  return createLeaseManager(store).reapExpiredLeases(input);
}
