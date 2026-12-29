import { existsSync, statfsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export const DEFAULT_MEDIA_MIN_FREE_MB = 512;

export class DiskWatermarkError extends Error {
  readonly code = 'disk_watermark_exceeded';
  constructor(message: string, readonly minFreeMb: number, readonly freeBytes: number) {
    super(message);
    this.name = 'DiskWatermarkError';
  }
}

export function mediaMinFreeMb(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.MEDIA_MIN_FREE_MB?.trim();
  if (!raw) return DEFAULT_MEDIA_MIN_FREE_MB;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_MEDIA_MIN_FREE_MB;
}

function existingAncestor(path: string) {
  let current = resolve(path);
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) return current;
    current = parent;
  }
  return current;
}

// Fail fast before libvips/PG write media when the data volume is close to full.
export function assertMediaDiskWatermark(directory = process.env.ASSETS_DIR?.trim() ||
  resolve('.tmp/generated-assets'), options: { minFreeMb?: number; statfsSync?: typeof statfsSync } = {}) {
  const minFreeMb = options.minFreeMb ?? mediaMinFreeMb();
  if (minFreeMb <= 0) return;
  const readStats = options.statfsSync ?? statfsSync;
  let stats: ReturnType<typeof statfsSync>;
  try {
    stats = readStats(existingAncestor(directory));
  } catch (error) {
    throw new DiskWatermarkError(
      '无法读取磁盘可用空间，已拒绝继续生成或合成图片：' + (error instanceof Error ? error.message : '未知错误'),
      minFreeMb, 0,
    );
  }
  const freeBytes = Number(stats.bavail) * Number(stats.bsize);
  if (!Number.isFinite(freeBytes)) {
    throw new DiskWatermarkError(
      '磁盘可用空间读数无效，已拒绝继续生成或合成图片', minFreeMb, 0,
    );
  }
  if (freeBytes < minFreeMb * 1024 * 1024) {
    throw new DiskWatermarkError(
      '磁盘可用空间低于 ' + minFreeMb + 'MB 安全水位，已拒绝继续生成或合成图片',
      minFreeMb, freeBytes,
    );
  }
}

export function isDiskWatermarkError(error: unknown): error is DiskWatermarkError {
  return !!error && typeof error === 'object'
    && (error as { code?: unknown }).code === 'disk_watermark_exceeded';
}
