import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import type { Database } from './runtime.js';
import { mediaBlobs } from './schema.js';

type Transaction = Parameters<Parameters<Database['db']['transaction']>[0]>[0];
type MediaTarget = Database | Transaction | { db: Database['db'] };
type MediaBlobRow = typeof mediaBlobs.$inferSelect;

export interface MediaBlobInput {
  sha256: string;
  mimeType: string;
  byteSize: number;
  width?: number | null;
  height?: number | null;
  storagePath: string;
}

export interface MediaBlobView {
  id: number;
  sha256: string;
  mimeType: string;
  byteSize: number;
  width: number | null;
  height: number | null;
  storagePath: string;
  createdAt: string;
}

export interface MediaAssetBlobInput {
  storageUrl?: string | null;
  storagePath?: string | null;
  fileSha256?: string | null;
  sha256?: string | null;
  generationToken?: string | null;
  mimeType?: string | null;
  byteSize?: number | null;
  width?: number | null;
  height?: number | null;
}

function resolveDb(target: MediaTarget): Database['db'] | Transaction {
  return 'db' in target ? target.db : target;
}

function view(row: MediaBlobRow): MediaBlobView {
  return {
    id: Number(row.id),
    sha256: row.sha256,
    mimeType: row.mimeType,
    byteSize: Number(row.byteSize),
    width: row.width === null || row.width === undefined ? null : Number(row.width),
    height: row.height === null || row.height === undefined ? null : Number(row.height),
    storagePath: row.storagePath,
    createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : new Date(row.createdAt).toISOString(),
  };
}

function optionalDimension(value: number | null | undefined, name: string): number | null {
  if (value === undefined || value === null) return null;
  if (!Number.isInteger(value) || value <= 0 || value > 100000) throw new Error(name + ' 无效');
  return value;
}

// Content-addressed media blob registry: identical bytes map to a single blob row.
export async function upsertMediaBlob(target: MediaTarget, input: MediaBlobInput): Promise<MediaBlobView> {
  if (!input || typeof input !== 'object') throw new Error('媒体文件参数无效');
  const sha256 = typeof input.sha256 === 'string' ? input.sha256.trim().toLowerCase() : '';
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error('sha256 须为 64 位十六进制');
  const mimeType = typeof input.mimeType === 'string' ? input.mimeType.trim() : '';
  if (!mimeType || mimeType.length > 128 || mimeType.includes('\0')) throw new Error('mimeType 无效');
  if (!Number.isSafeInteger(input.byteSize) || input.byteSize < 0) throw new Error('byteSize 无效');
  const storagePath = typeof input.storagePath === 'string' ? input.storagePath.trim() : '';
  if (!storagePath || storagePath.length > 1024 || storagePath.includes('\0')) throw new Error('storagePath 无效');
  const width = optionalDimension(input.width, 'width');
  const height = optionalDimension(input.height, 'height');
  const db = resolveDb(target);
  const [row] = await db.insert(mediaBlobs).values({
    sha256, mimeType, byteSize: input.byteSize, width, height, storagePath,
  }).onConflictDoUpdate({
    target: mediaBlobs.sha256,
    set: { mimeType, byteSize: input.byteSize, width, height, storagePath },
  }).returning();
  if (!row) throw new Error('写入媒体文件记录失败');
  return view(row);
}

export async function getMediaBlobBySha256(target: MediaTarget, sha256: string): Promise<MediaBlobView | null> {
  const normalized = typeof sha256 === 'string' ? sha256.trim().toLowerCase() : '';
  if (!/^[0-9a-f]{64}$/.test(normalized)) return null;
  const db = resolveDb(target);
  const [row] = await db.select().from(mediaBlobs).where(eq(mediaBlobs.sha256, normalized)).limit(1);
  return row ? view(row) : null;
}

const MIME_BY_EXTENSION: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', svg: 'image/svg+xml',
};

function mimeFromPath(path: string) {
  const clean = path.split('?')[0] ?? '';
  const extension = /\.([a-z0-9]+)$/i.exec(clean)?.[1]?.toLowerCase() ?? '';
  return MIME_BY_EXTENSION[extension] ?? 'application/octet-stream';
}

function mimeFromBytes(bytes: Buffer) {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'image/jpeg';
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

function assetsRoot() {
  return process.env.ASSETS_DIR?.trim() || fileURLToPath(new URL('../../../.tmp/generated-assets', import.meta.url));
}

async function readLocalAsset(storageUrl: string): Promise<{ bytes: Buffer; mimeType: string } | null> {
  const match = /^\/api\/assets\/([A-Za-z0-9][A-Za-z0-9._-]{0,80}\.(?:png|jpe?g|webp))$/.exec(storageUrl);
  if (!match) return null;
  try {
    const bytes = await readFile(join(assetsRoot(), match[1]!));
    return { bytes, mimeType: mimeFromBytes(bytes) ?? mimeFromPath(match[1]!) };
  } catch {
    return null;
  }
}

// Persist one content-addressed blob for a generated or ingested media asset.
// Identity comes from content bytes, an explicit sha256, or a caller-supplied immutable generation
// token combined with the storage path. A mutable storageUrl alone is never hashed: without any of
// these, regenerated images at the same path would collapse into one stale blob identity.
export async function ensureMediaBlobForAsset(target: MediaTarget, asset: MediaAssetBlobInput): Promise<MediaBlobView | null> {
  if (!asset || typeof asset !== 'object') return null;
  const storagePath = (asset.storageUrl ?? asset.storagePath ?? '').trim();
  if (!storagePath || storagePath.length > 1024 || storagePath.includes('\0')) return null;
  const explicit = String(asset.sha256 ?? asset.fileSha256 ?? '').trim().toLowerCase();
  const generationToken = typeof asset.generationToken === 'string' ? asset.generationToken.trim() : '';
  let sha256 = /^[0-9a-f]{64}$/.test(explicit) ? explicit : '';
  let mimeType = typeof asset.mimeType === 'string' && asset.mimeType.trim()
    ? asset.mimeType.trim() : mimeFromPath(storagePath);
  let byteSize = asset.byteSize !== null && asset.byteSize !== undefined
    && Number.isSafeInteger(asset.byteSize) && asset.byteSize >= 0 ? asset.byteSize : 0;
  if (!sha256 || byteSize === 0) {
    const local = await readLocalAsset(storagePath);
    if (local) {
      sha256 = createHash('sha256').update(local.bytes).digest('hex');
      mimeType = local.mimeType;
      byteSize = local.bytes.length;
    }
  }
  if (!sha256 && generationToken) {
    sha256 = createHash('sha256').update('generation:' + storagePath + '\0' + generationToken).digest('hex');
  }
  if (!sha256) return null;
  return upsertMediaBlob(target, {
    sha256, mimeType, byteSize,
    width: asset.width ?? null, height: asset.height ?? null, storagePath,
  });
}
