export class InvalidIdError extends Error {
  constructor(message = '编号无效', readonly status = 400, readonly code = 'invalid_id') {
    super(message);
    this.name = 'InvalidIdError';
  }
}

// Accepts only positive safe integers. Rejects fractions, zero, negatives, unsafe JS integers and non-numeric text.
export function parseSafePositiveId(raw: unknown, name = '编号'): number {
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw <= 0) throw new InvalidIdError(name + '无效');
    return raw;
  }
  if (typeof raw === 'bigint') {
    if (raw <= 0n || raw > BigInt(Number.MAX_SAFE_INTEGER)) throw new InvalidIdError(name + '无效');
    return Number(raw);
  }
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!/^[1-9]\d*$/.test(text)) throw new InvalidIdError(name + '无效');
    const value = Number(text);
    if (!Number.isSafeInteger(value) || value <= 0) throw new InvalidIdError(name + '无效');
    return value;
  }
  throw new InvalidIdError(name + '无效');
}

export function parseOptionalSafePositiveId(raw: unknown, name = '编号'): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  return parseSafePositiveId(raw, name);
}

export function isSafePositiveId(raw: unknown): boolean {
  try { parseSafePositiveId(raw); return true; } catch { return false; }
}
