import type { Metadata } from 'sharp';

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_IMAGE_PIXELS = 25_000_000;
export type RasterFormat = 'png' | 'jpeg' | 'webp';

const rasterMimes: Record<RasterFormat, string> = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp' };
export function rasterMime(format: RasterFormat) { return rasterMimes[format]; }

// Loaded lazily so API/health boot never eagerly imports the native libvips binding.
async function loadSharp() {
  return (await import('sharp')).default;
}

export function looksLikeSvg(bytes: Buffer) {
  const head = bytes.subarray(0, Math.min(bytes.length, 4096)).toString('utf8')
    .replace(/^\uFEFF/, '').trimStart().toLowerCase();
  return head.startsWith('<svg') || ((head.startsWith('<?xml') || head.startsWith('<!doctype svg')) && head.includes('<svg'));
}

export function rasterFormat(bytes: Buffer): RasterFormat {
  if (!Buffer.isBuffer(bytes) || bytes.length < 12) throw new Error('图片内容无效');
  if (looksLikeSvg(bytes)) throw new Error('不支持 SVG 图片');
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'png';
  if (bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'jpeg';
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  throw new Error('仅支持安全的 PNG、JPEG 或 WebP 图片');
}

export async function inspectRaster(bytes: Buffer) {
  if (!Buffer.isBuffer(bytes) || bytes.length > MAX_IMAGE_BYTES) throw new Error('图片超过 10MB 上限');
  const format = rasterFormat(bytes);
  const sharp = await loadSharp();
  let meta: Metadata;
  try {
    meta = await sharp(bytes, { limitInputPixels: MAX_IMAGE_PIXELS, animated: false, failOn: 'error' }).metadata();
  } catch {
    throw new Error('图片无法安全解码或像素超过上限');
  }
  if (meta.format === 'svg' || !['png', 'jpeg', 'webp'].includes(meta.format ?? '')) throw new Error('仅支持栅格图片');
  if (!meta.width || !meta.height || meta.width * meta.height > MAX_IMAGE_PIXELS) throw new Error('图片像素超过 2500 万上限');
  if ((format === 'png' && meta.format !== 'png') || (format === 'jpeg' && meta.format !== 'jpeg')
    || (format === 'webp' && meta.format !== 'webp')) throw new Error('图片格式与文件头不一致');
  return { format, width: meta.width, height: meta.height };
}

// Re-encode untrusted source images to a clean 8-bit PNG without metadata or animation.
export async function rasterizeToSafePng(bytes: Buffer) {
  await inspectRaster(bytes);
  const sharp = await loadSharp();
  try {
    return await sharp(bytes, { limitInputPixels: MAX_IMAGE_PIXELS, animated: false, failOn: 'error' })
      .rotate().flatten({ background: '#ffffff' }).png().toBuffer();
  } catch {
    throw new Error('图片转码失败');
  }
}

// Only the built-in mock SVG illustrations use this path; external SVG is always rejected.
export async function rasterizeTrustedMockSvg(svg: Buffer) {
  if (!Buffer.isBuffer(svg) || svg.length > 256 * 1024) throw new Error('演示图无效');
  const text = svg.toString('utf8');
  if (!/^\s*<svg\b/i.test(text) || /<script\b/i.test(text) || /\son[a-z]+\s*=/i.test(text)
    || /(?:xlink:)?href\s*=\s*['\"]\s*(?:https?:|javascript:|data:)/i.test(text)) throw new Error('演示图不安全');
  const sharp = await loadSharp();
  try {
    return await sharp(svg, { limitInputPixels: MAX_IMAGE_PIXELS, animated: false }).png().toBuffer();
  } catch {
    throw new Error('演示图转码失败');
  }
}
