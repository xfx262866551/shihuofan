// R14: optional manual selection keyword (manual selection only; scheduled runs never pass it).

export const MAX_KEYWORD_LENGTH = 100;
export const MAX_KEYWORD_SCAN_PAGES = 3;
export const MAX_KEYWORD_SCAN_CANDIDATES = 60;
export type KeywordMode = 'none' | 'native' | 'local_filter';

export class InvalidKeywordError extends Error {
  readonly code = 'invalid_keyword';
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = 'InvalidKeywordError';
  }
}

export interface KeywordSummary {
  keyword: string | null;
  mode: KeywordMode;
  scannedCount: number;
  matchedCount: number;
  createdCount: number;
  note: string;
}

// Only undefined or an ASCII-space-only string means automatic selection (undefined).
// null and all Unicode Cc control characters are invalid; control characters are rejected BEFORE
// trimming/blank detection so "\n" can never silently become automatic selection.
export function normalizeSelectionKeyword(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') throw new InvalidKeywordError('关键词格式无效，请输入文字');
  if (/[\u0000-\u001F\u007F-\u009F]/.test(raw)) throw new InvalidKeywordError('关键词不能包含控制字符');
  const nfc = raw.normalize('NFC');
  if (/^ *$/.test(nfc)) return undefined;
  const collapsed = nfc.replace(/\s+/g, ' ').trim();
  if (!collapsed) throw new InvalidKeywordError('关键词格式无效，请输入文字');
  if (Array.from(collapsed).length > MAX_KEYWORD_LENGTH) {
    throw new InvalidKeywordError('关键词不能超过 ' + MAX_KEYWORD_LENGTH + ' 个字符');
  }
  return collapsed;
}

export function normalizeKeywordComparable(value: string) {
  return value.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim();
}

export interface KeywordMatchFields {
  title?: string | null;
  titleZh?: string | null;
  category?: string | null;
  categoryPath?: string | null;
  tags?: readonly unknown[] | null;
}

// Case-insensitive NFC match over title/titleZh/category/tags; multi-token input is an AND match.
export function matchesSelectionKeyword(keyword: string, fields: KeywordMatchFields): boolean {
  const needle = normalizeKeywordComparable(keyword);
  const tokens = needle.split(' ').filter(Boolean);
  if (!tokens.length) return false;
  const tags = Array.isArray(fields.tags) ? fields.tags.filter((tag): tag is string => typeof tag === 'string') : [];
  const haystacks = [fields.title, fields.titleZh, fields.category, fields.categoryPath, ...tags]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .map(normalizeKeywordComparable);
  if (!haystacks.length) return false;
  if (haystacks.some(value => value.includes(needle))) return true;
  return tokens.every(token => haystacks.some(value => value.includes(token)));
}

export function keywordSummaryNote(mode: KeywordMode, keyword: string | null, scannedCount: number, matchedCount: number) {
  if (!keyword || mode === 'none') return '未填写关键词，按默认自动选品';
  if (matchedCount === 0) return '本次没有找到匹配商品';
  if (mode === 'native') return '已按关键词搜索，匹配 ' + matchedCount + ' 个商品';
  return '仅在本次获取的 ' + scannedCount + ' 个商品中筛选出 ' + matchedCount + ' 个匹配商品';
}

export function emptyKeywordSummary(keyword?: string): KeywordSummary {
  const value = keyword ?? null;
  return {
    keyword: value,
    mode: value ? 'local_filter' : 'none',
    scannedCount: 0,
    matchedCount: 0,
    createdCount: 0,
    note: value ? '关键词选品任务已排队，等待工作进程执行' : '选品任务已排队，等待工作进程执行',
  };
}
