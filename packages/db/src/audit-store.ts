import { and, desc, eq, gte, lte, sql } from 'drizzle-orm';
import type { Database } from './runtime.js';
import { auditLogs } from './schema.js';
import { parseOptionalSafePositiveId } from './ids.js';

type Transaction = Parameters<Parameters<Database['db']['transaction']>[0]>[0];
type AuditTarget = Database | Transaction | { db: Database['db'] };
type AuditRow = typeof auditLogs.$inferSelect;

export interface AuditLogView {
  id: number;
  occurredAt: string;
  actorUserId: number | null;
  actorUsername: string | null;
  actorRole: string | null;
  action: string;
  resourceType: string;
  resourceId: string | null;
  siteCode: string | null;
  outcome: string;
  ipAddress: string | null;
  metadata: Record<string, unknown>;
}

export interface RecordAuditLogInput {
  actorUserId?: number | bigint | string | null;
  actorUsername?: string | null;
  actorRole?: string | null;
  action: string;
  resourceType: string;
  resourceId?: string | number | bigint | null;
  siteCode?: string | null;
  outcome: string;
  ipAddress?: string | null;
  metadata?: Record<string, unknown> | null;
  occurredAt?: Date | string | null;
}

export interface ListAuditLogsFilters {
  action?: string;
  resourceType?: string;
  resourceId?: string | number | bigint;
  siteCode?: string;
  actorUserId?: number | bigint | string;
  actorUsername?: string;
  outcome?: string;
  from?: Date | string;
  to?: Date | string;
  limit?: number;
  offset?: number;
}

export type AuditLogList = AuditLogView[] & { items: AuditLogView[]; total: number };

function resolveDb(target: AuditTarget): Database['db'] | Transaction {
  return 'db' in target ? target.db : target;
}

function iso(value: Date | string | null | undefined): string {
  if (value instanceof Date) return value.toISOString();
  const parsed = value ? new Date(value) : new Date();
  return Number.isNaN(parsed.getTime()) ? new Date(0).toISOString() : parsed.toISOString();
}

function textField(value: unknown, name: string, max: number, required = false): string | null {
  if (value === undefined || value === null || value === '') {
    if (required) throw new Error(name + ' 不能为空');
    return null;
  }
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'bigint') {
    throw new Error(name + ' 格式无效');
  }
  const text = String(value).trim();
  if (!text) {
    if (required) throw new Error(name + ' 不能为空');
    return null;
  }
  if (text.length > max || text.includes('\0')) throw new Error(name + ' 格式无效或过长');
  return text;
}

function metadataOf(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('metadata 须为对象');
  return scrubAuditMetadata(value as Record<string, unknown>);
}

const SENSITIVE_AUDIT_KEY = /secret|password|passwd|pwd|token|api[_-]?key|authorization|cookie|credential|private[_-]?key|webhook|session|dsn/i;
const USERNAME_AUDIT_KEY = /^(?:actor_?)?(?:username|user_name)$/i;
const SENSITIVE_AUDIT_VALUE = [
  /\b(?:password|passwd|pwd|secret|token|api[_-]?key|authorization|cookie|credential|private[_-]?key|session)\b\s*[:=]\s*[^\s,;"']+/gi,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi,
  /([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+(?::[^/\s@]*)?@/gi,
];

export function scrubAuditText(value: string, max = 500): string {
  let text = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  text = text.replace(SENSITIVE_AUDIT_VALUE[0]!, match => {
    const separator = match.search(/[:=]/);
    return separator > 0 ? match.slice(0, separator) + '=[REDACTED]' : '[REDACTED]';
  });
  text = text.replace(SENSITIVE_AUDIT_VALUE[1]!, match => match.split(/\s+/)[0] + ' [REDACTED]');
  text = text.replace(SENSITIVE_AUDIT_VALUE[2]!, '$1[REDACTED]@');
  return text.slice(0, max);
}

export function scrubAuditUsername(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (!text) return null;
  if (text === '***' || text === '[REDACTED]' || /^.{2}\*{3}.$/.test(text)) return text;
  if (text.length > 128 || SENSITIVE_AUDIT_VALUE.some(pattern => {
    pattern.lastIndex = 0;
    return pattern.test(text);
  })) return '[REDACTED]';
  if (text.length <= 2) return '***';
  return text.slice(0, 2) + '***' + text.slice(-1);
}

export function scrubAuditMetadata(value: unknown, depth = 0): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || depth > 4) return {};
  const out: Record<string, unknown> = {};
  let count = 0;
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (count >= 100) break;
    if (SENSITIVE_AUDIT_KEY.test(key)) continue;
    if (USERNAME_AUDIT_KEY.test(key)) {
      const masked = scrubAuditUsername(typeof item === 'string' ? item : item === null ? null : String(item));
      if (masked !== null) { out[key] = masked; count++; }
      continue;
    }
    if (typeof item === 'string') {
      out[key] = scrubAuditText(item, 500); count++;
    } else if (typeof item === 'number' || typeof item === 'boolean' || item === null) {
      out[key] = item; count++;
    } else if (Array.isArray(item)) {
      out[key] = item.slice(0, 100).map(entry => {
        if (typeof entry === 'string') return scrubAuditText(entry, 500);
        if (entry === null || typeof entry === 'number' || typeof entry === 'boolean') return entry;
        if (entry && typeof entry === 'object' && !Array.isArray(entry)) return scrubAuditMetadata(entry, depth + 1);
        return null;
      });
      count++;
    } else if (typeof item === 'object') {
      out[key] = scrubAuditMetadata(item, depth + 1); count++;
    }
  }
  return out;
}

export function auditLogView(row: AuditRow): AuditLogView {
  return {
    id: Number(row.id),
    occurredAt: iso(row.occurredAt),
    actorUserId: row.actorUserId === null || row.actorUserId === undefined ? null : Number(row.actorUserId),
    actorUsername: scrubAuditUsername(row.actorUsername ?? null),
    actorRole: row.actorRole ?? null,
    action: row.action,
    resourceType: row.resourceType,
    resourceId: row.resourceId === null || row.resourceId === undefined ? null
      : scrubAuditText(String(row.resourceId), 128),
    siteCode: row.siteCode ?? null,
    outcome: row.outcome,
    ipAddress: row.ipAddress ?? null,
    metadata: row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)
      ? scrubAuditMetadata(row.metadata as Record<string, unknown>) : {},
  };
}

export async function recordAuditLog(target: AuditTarget, input: RecordAuditLogInput): Promise<AuditLogView> {
  if (!input || typeof input !== 'object') throw new Error('审计日志参数无效');
  const action = textField(input.action, 'action', 128, true)!;
  const resourceType = textField(input.resourceType, 'resourceType', 128, true)!;
  const outcome = textField(input.outcome, 'outcome', 64, true)!;
  const actorUserIdNumber = parseOptionalSafePositiveId(input.actorUserId, '操作人编号');
  const resourceId = textField(input.resourceId, 'resourceId', 128);
  const occurredAt = input.occurredAt === undefined || input.occurredAt === null
    ? new Date() : new Date(input.occurredAt);
  if (Number.isNaN(occurredAt.getTime())) throw new Error('occurredAt 格式无效');
  const db = resolveDb(target);
  const [row] = await db.insert(auditLogs).values({
    occurredAt,
    actorUserId: actorUserIdNumber === null ? null : BigInt(actorUserIdNumber),
    actorUsername: scrubAuditUsername(textField(input.actorUsername, 'actorUsername', 128)),
    actorRole: textField(input.actorRole, 'actorRole', 64),
    action,
    resourceType,
    resourceId: resourceId === null ? null : scrubAuditText(resourceId, 128),
    siteCode: textField(input.siteCode, 'siteCode', 32),
    outcome,
    ipAddress: textField(input.ipAddress, 'ipAddress', 128),
    metadata: metadataOf(input.metadata),
  }).returning();
  if (!row) throw new Error('写入审计日志失败');
  return auditLogView(row);
}

export async function listAuditLogs(target: AuditTarget, filters: ListAuditLogsFilters = {}): Promise<AuditLogList> {
  const db = resolveDb(target);
  const conditions = [];
  if (filters.action) conditions.push(eq(auditLogs.action, filters.action.trim()));
  if (filters.resourceType) conditions.push(eq(auditLogs.resourceType, filters.resourceType.trim()));
  if (filters.resourceId !== undefined && filters.resourceId !== null && String(filters.resourceId).trim() !== '') {
    conditions.push(eq(auditLogs.resourceId, String(filters.resourceId).trim()));
  }
  if (filters.siteCode) conditions.push(eq(auditLogs.siteCode, filters.siteCode.trim()));
  if (filters.actorUsername) {
    const actor = scrubAuditUsername(filters.actorUsername);
    if (actor) conditions.push(eq(auditLogs.actorUsername, actor));
  }
  if (filters.outcome) conditions.push(eq(auditLogs.outcome, filters.outcome.trim()));
  if (filters.actorUserId !== undefined && filters.actorUserId !== null) {
    conditions.push(eq(auditLogs.actorUserId, BigInt(parseOptionalSafePositiveId(filters.actorUserId, '操作人编号')!)));
  }
  if (filters.from) {
    const from = new Date(filters.from);
    if (Number.isNaN(from.getTime())) throw new Error('from 时间无效');
    conditions.push(gte(auditLogs.occurredAt, from));
  }
  if (filters.to) {
    const to = new Date(filters.to);
    if (Number.isNaN(to.getTime())) throw new Error('to 时间无效');
    conditions.push(lte(auditLogs.occurredAt, to));
  }
  const limit = filters.limit ?? 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error('返回数量必须在 1 到 500 之间');
  const offset = filters.offset ?? 0;
  if (!Number.isInteger(offset) || offset < 0) throw new Error('偏移量无效');
  const where = conditions.length ? and(...conditions) : undefined;
  const rows = await db.select().from(auditLogs).where(where)
    .orderBy(desc(auditLogs.occurredAt), desc(auditLogs.id)).limit(limit).offset(offset);
  const totalRows = await db.select({ count: sql<number>`count(*)::int` }).from(auditLogs).where(where);
  const items = rows.map(auditLogView);
  const list = items as AuditLogList;
  Object.defineProperty(list, 'items', { value: items, enumerable: false, configurable: true });
  Object.defineProperty(list, 'total', { value: Number(totalRows[0]?.count ?? items.length), enumerable: false, configurable: true });
  return list;
}
