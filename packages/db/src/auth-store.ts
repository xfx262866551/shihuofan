import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { Database } from './runtime.js';

export type UserRole = 'admin' | 'operator' | 'viewer';
export const USER_ROLES: readonly UserRole[] = ['admin', 'operator', 'viewer'];

export interface AuthUserView {
  id: number;
  username: string;
  displayName: string;
  role: UserRole;
  enabled: boolean;
  mustChangePassword: boolean;
  lastLoginAt: string | null;
  createdAt: string;
}

export class AuthError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = 'AuthError';
  }
}

interface UserRow {
  id: number;
  username: string;
  display_name: string;
  role: string;
  enabled: boolean;
  must_change_password: boolean;
  last_login_at: Date | string | null;
  created_at: Date | string;
}

const USERNAME_PATTERN = /^[a-z0-9_.-]{3,32}$/;
const PASSWORD_MIN = 8;
const PASSWORD_MAX = 128;
const SCRYPT_KEY_LENGTH = 64;
const SALT_BYTES = 16;
const TOKEN_BYTES = 32;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ROLE_RANK: Record<UserRole, number> = { admin: 3, operator: 2, viewer: 1 };
const USER_COLUMNS = 'id, username, display_name, role, enabled, must_change_password, last_login_at, created_at';

export function normalizeUsername(value: unknown) {
  if (typeof value !== 'string') throw new AuthError(400, 'validation', '请填写用户名');
  const username = value.trim().toLowerCase();
  if (!USERNAME_PATTERN.test(username)) {
    throw new AuthError(400, 'validation', '用户名需为 3 到 32 位小写字母、数字或 _ . -');
  }
  return username;
}

export function validatePassword(value: unknown) {
  if (typeof value !== 'string' || value.length < PASSWORD_MIN || value.length > PASSWORD_MAX) {
    throw new AuthError(400, 'validation', '密码长度需为 8 到 128 位');
  }
  return value;
}

export function normalizeDisplayName(value: unknown) {
  if (typeof value !== 'string') throw new AuthError(400, 'validation', '请填写显示名称');
  const displayName = value.trim();
  if (!displayName || displayName.length > 64) {
    throw new AuthError(400, 'validation', '显示名称需为 1 到 64 个字符');
  }
  return displayName;
}

export function normalizeRole(value: unknown): UserRole {
  if (value === 'admin' || value === 'operator' || value === 'viewer') return value;
  throw new AuthError(400, 'validation', '角色只能选择管理员、操作员或只读账号');
}

// scrypt$<salt_b64>$<hash_b64>; verification uses constant-time comparison.
export function hashPassword(password: string) {
  validatePassword(password);
  const salt = randomBytes(SALT_BYTES);
  const hash = scryptSync(password, salt, SCRYPT_KEY_LENGTH);
  return 'scrypt$' + salt.toString('base64') + '$' + hash.toString('base64');
}

export function verifyPassword(password: string, stored: string) {
  if (typeof password !== 'string' || typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const salt = Buffer.from(parts[1] ?? '', 'base64');
  const expected = Buffer.from(parts[2] ?? '', 'base64');
  if (salt.length !== SALT_BYTES || expected.length !== SCRYPT_KEY_LENGTH) return false;
  const actual = scryptSync(password, salt, SCRYPT_KEY_LENGTH);
  return timingSafeEqual(actual, expected);
}

export function hashSessionToken(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

function newSessionToken() {
  return randomBytes(TOKEN_BYTES).toString('base64url');
}

function iso(value: Date | string | null | undefined) {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function toView(row: UserRow): AuthUserView {
  return {
    id: Number(row.id),
    username: row.username,
    displayName: row.display_name,
    role: row.role as UserRole,
    enabled: row.enabled,
    mustChangePassword: row.must_change_password,
    lastLoginAt: iso(row.last_login_at),
    createdAt: iso(row.created_at) ?? new Date().toISOString(),
  };
}

function isUniqueViolation(error: unknown) {
  const code = (error as { code?: string } | null)?.code;
  const message = error instanceof Error ? error.message : '';
  return code === '23505' || /duplicate key|unique constraint/i.test(message);
}

export async function usersCount({ pg }: Database) {
  const { rows } = await pg.query<{ n: number }>('SELECT count(*)::int AS n FROM users');
  return rows[0]?.n ?? 0;
}

export async function listUsers(store: Database) {
  const { rows } = await store.pg.query<UserRow>(
    `SELECT ${USER_COLUMNS} FROM users ORDER BY id`);
  return rows.map(row => toView(row));
}

export async function setupFirstAdmin(
  store: Database,
  input: { username?: unknown; displayName?: unknown; password?: unknown },
  ipHint?: string | null,
) {
  const username = input.username === undefined || input.username === null
    ? 'admin' : normalizeUsername(input.username);
  const displayName = input.displayName === undefined || input.displayName === null
    ? '管理员' : normalizeDisplayName(input.displayName);
  const passwordHash = hashPassword(validatePassword(input.password));
  const token = newSessionToken();
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  try {
    return await store.pg.transaction(async tx => {
      const check = await tx.query<{ n: number }>('SELECT count(*)::int AS n FROM users');
      if ((check.rows[0]?.n ?? 0) > 0) {
        throw new AuthError(409, 'already_initialized', '工作室已完成初始化，请直接登录');
      }
      const inserted = await tx.query<UserRow>(
        `INSERT INTO users (username, display_name, password_hash, role, enabled, must_change_password)
         VALUES ($1, $2, $3, 'admin', true, false) RETURNING ${USER_COLUMNS}`,
        [username, displayName, passwordHash]);
      const user = toView(inserted.rows[0]!);
      await tx.query(
        'INSERT INTO user_sessions (user_id, token_hash, expires_at, ip_hint) VALUES ($1, $2, $3, $4)',
        [user.id, hashSessionToken(token), expiresAt.toISOString(), ipHint ?? null]);
      return { user, token };
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new AuthError(409, 'already_initialized', '工作室已完成初始化，请直接登录');
    }
    throw error;
  }
}

export async function createSession(store: Database, userId: number, ipHint?: string | null) {
  const token = newSessionToken();
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  await store.pg.query(
    'INSERT INTO user_sessions (user_id, token_hash, expires_at, ip_hint) VALUES ($1, $2, $3, $4)',
    [userId, hashSessionToken(token), expiresAt.toISOString(), ipHint ?? null]);
  return { token, expiresAt };
}

export async function resolveSession(store: Database, token: string | undefined | null) {
  if (!token || typeof token !== 'string' || token.length < 20 || token.length > 200) return null;
  const { rows } = await store.pg.query<UserRow & { session_id: number }>(
    `SELECT s.id AS session_id, ${USER_COLUMNS.split(', ').map(c => 'u.' + c).join(', ')}
     FROM user_sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now() AND u.enabled = true`,
    [hashSessionToken(token)]);
  const row = rows[0];
  if (!row) return null;
  return { user: toView(row), sessionId: Number(row.session_id) };
}

export async function revokeSessionByToken(store: Database, token: string | undefined | null) {
  if (!token) return;
  await store.pg.query(
    'UPDATE user_sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL',
    [hashSessionToken(token)]);
}

export async function revokeAllSessions(store: Database, userId: number) {
  await store.pg.query(
    'UPDATE user_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL',
    [userId]);
}

export async function authenticateUser(store: Database, usernameInput: unknown, passwordInput: unknown) {
  if (typeof usernameInput !== 'string' || typeof passwordInput !== 'string') {
    throw new AuthError(400, 'validation', '请填写用户名和密码');
  }
  const username = usernameInput.trim().toLowerCase();
  const { rows } = await store.pg.query<UserRow & { password_hash: string }>(
    `SELECT ${USER_COLUMNS}, password_hash FROM users WHERE username = $1`, [username]);
  const row = rows[0];
  // Run scrypt even for unknown usernames so timing does not reveal account existence.
  const stored = row?.password_hash
    ?? 'scrypt$' + Buffer.alloc(SALT_BYTES).toString('base64') + '$' + Buffer.alloc(SCRYPT_KEY_LENGTH).toString('base64');
  const ok = verifyPassword(passwordInput, stored);
  if (!row || !ok) throw new AuthError(401, 'invalid_credentials', '用户名或密码不正确');
  if (!row.enabled) throw new AuthError(403, 'account_disabled', '账号已被停用，请联系管理员');
  const updated = await store.pg.query<UserRow>(
    `UPDATE users SET last_login_at = now(), updated_at = now() WHERE id = $1 RETURNING ${USER_COLUMNS}`,
    [Number(row.id)]);
  return toView(updated.rows[0]!);
}

export async function createUser(
  store: Database,
  input: { username?: unknown; displayName?: unknown; password?: unknown; role?: unknown; mustChangePassword?: unknown },
  createdBy?: number | null,
) {
  const username = normalizeUsername(input.username);
  const displayName = normalizeDisplayName(input.displayName);
  const passwordHash = hashPassword(validatePassword(input.password));
  const role = normalizeRole(input.role);
  if (input.mustChangePassword !== undefined && typeof input.mustChangePassword !== 'boolean') {
    throw new AuthError(400, 'validation', '强制改密选项无效');
  }
  const mustChange = input.mustChangePassword === true;
  try {
    const { rows } = await store.pg.query<UserRow>(
      `INSERT INTO users (username, display_name, password_hash, role, enabled, must_change_password, created_by)
       VALUES ($1, $2, $3, $4, true, $5, $6) RETURNING ${USER_COLUMNS}`,
      [username, displayName, passwordHash, role, mustChange, createdBy ?? null]);
    return toView(rows[0]!);
  } catch (error) {
    if (isUniqueViolation(error)) throw new AuthError(409, 'username_exists', '用户名已存在，请换一个');
    throw error;
  }
}

export async function updateUser(
  store: Database,
  id: number,
  patch: { displayName?: unknown; role?: unknown; enabled?: unknown; mustChangePassword?: unknown; password?: unknown },
) {
  if (!Number.isInteger(id) || id <= 0) throw new AuthError(404, 'not_found', '未找到该账号');
  const displayName = patch.displayName === undefined ? undefined : normalizeDisplayName(patch.displayName);
  const role = patch.role === undefined ? undefined : normalizeRole(patch.role);
  if (patch.enabled !== undefined && typeof patch.enabled !== 'boolean') {
    throw new AuthError(400, 'validation', '启用状态无效');
  }
  if (patch.mustChangePassword !== undefined && typeof patch.mustChangePassword !== 'boolean') {
    throw new AuthError(400, 'validation', '强制改密选项无效');
  }
  const passwordHash = patch.password === undefined ? undefined
    : hashPassword(validatePassword(patch.password));
  return store.pg.transaction(async tx => {
    const existing = await tx.query<UserRow>(
      `SELECT ${USER_COLUMNS} FROM users WHERE id = $1 FOR UPDATE`, [id]);
    const row = existing.rows[0];
    if (!row) throw new AuthError(404, 'not_found', '未找到该账号');
    const currentRole = row.role as UserRole;
    const nextRole = role ?? currentRole;
    const nextEnabled = patch.enabled === undefined ? row.enabled : patch.enabled;
    const nextDisplayName = displayName ?? row.display_name;
    const nextMustChange = patch.mustChangePassword === undefined ? row.must_change_password : patch.mustChangePassword;
    if (currentRole === 'admin' && row.enabled && (nextRole !== 'admin' || !nextEnabled)) {
      const others = await tx.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM users WHERE role = 'admin' AND enabled AND id <> $1", [id]);
      if ((others.rows[0]?.n ?? 0) === 0) {
        throw new AuthError(400, 'last_admin', '至少需要保留一个启用中的管理员账号');
      }
    }
    const updated = await tx.query<UserRow>(
      `UPDATE users SET display_name = $2, role = $3, enabled = $4, must_change_password = $5,
         password_hash = COALESCE($6::text, password_hash), updated_at = now()
       WHERE id = $1 RETURNING ${USER_COLUMNS}`,
      [id, nextDisplayName, nextRole, nextEnabled, nextMustChange, passwordHash ?? null]);
    const demoted = ROLE_RANK[nextRole] < ROLE_RANK[currentRole];
    if (!nextEnabled || passwordHash !== undefined || demoted) {
      await tx.query(
        'UPDATE user_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [id]);
    }
    return toView(updated.rows[0]!);
  });
}

export async function changeOwnPassword(
  store: Database,
  userId: number,
  currentPassword: unknown,
  newPassword: unknown,
) {
  if (typeof currentPassword !== 'string' || typeof newPassword !== 'string') {
    throw new AuthError(400, 'validation', '请填写当前密码和新密码');
  }
  const passwordHash = hashPassword(validatePassword(newPassword));
  const found = await store.pg.query<{ id: number; password_hash: string }>(
    'SELECT id, password_hash FROM users WHERE id = $1', [userId]);
  const row = found.rows[0];
  if (!row) throw new AuthError(404, 'not_found', '未找到该账号');
  if (!verifyPassword(currentPassword, row.password_hash)) {
    throw new AuthError(400, 'invalid_password', '当前密码不正确');
  }
  const updated = await store.pg.query<UserRow>(
    `UPDATE users SET password_hash = $2, must_change_password = false, updated_at = now()
     WHERE id = $1 RETURNING ${USER_COLUMNS}`,
    [userId, passwordHash]);
  await revokeAllSessions(store, userId);
  return toView(updated.rows[0]!);
}

// Idempotent: only creates the first admin when the users table is empty and ADMIN_PASSWORD is set.
export async function bootstrapAdminFromEnv(store: Database) {
  const rawPassword = process.env.ADMIN_PASSWORD;
  if (!rawPassword) return null;
  const username = normalizeUsername(process.env.ADMIN_USERNAME?.trim() || 'admin');
  const displayName = normalizeDisplayName(process.env.ADMIN_DISPLAY_NAME?.trim() || '管理员');
  const passwordHash = hashPassword(validatePassword(rawPassword));
  return store.pg.transaction(async tx => {
    const check = await tx.query<{ n: number }>('SELECT count(*)::int AS n FROM users');
    if ((check.rows[0]?.n ?? 0) > 0) return null;
    const inserted = await tx.query<UserRow>(
      `INSERT INTO users (username, display_name, password_hash, role, enabled, must_change_password)
       VALUES ($1, $2, $3, 'admin', true, false) ON CONFLICT (username) DO NOTHING RETURNING ${USER_COLUMNS}`,
      [username, displayName, passwordHash]);
    return inserted.rows[0] ? toView(inserted.rows[0]) : null;
  });
}
