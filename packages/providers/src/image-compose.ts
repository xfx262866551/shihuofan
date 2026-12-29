import { IMAGE_CANVAS_SIZE, safeZone, type SafeZone } from '@selection/core';
import { assertMediaDiskWatermark } from './disk.js';
import { fontStack } from './fonts.js';

const side = IMAGE_CANVAS_SIZE;
const white = '#ffffff';
const minFontSize = 12;
const maxSellingPointLength = 48;
const maxDimensionsLength = 24;
const sellingPointBox = { width: 752, height: 92 };
const dimensionsBox = { width: 352, height: 64 };
const productTall = 544;
const productFull = 752;

async function loadSharp() {
  return (await import('sharp')).default;
}
async function canvas() {
  const sharp = await loadSharp();
  return sharp({ create: { width: side, height: side, channels: 3, background: white } });
}

export async function photo(input: Buffer, width: number, height: number, fit: 'contain' | 'cover') {
  if (!Buffer.isBuffer(input) || input.length < 12 || !(input.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
    || input.readUInt16BE(0) === 0xffd8
    || (input.toString('latin1', 0, 4) === 'RIFF' && input.toString('latin1', 8, 12) === 'WEBP'))) {
    throw new Error('请输入 PNG、JPEG 或 WebP 图片');
  }
  const sharp = await loadSharp();
  return sharp(input, { limitInputPixels: 25_000_000 }).rotate().flatten({ background: white })
    .resize(width, height, { fit, background: white }).png().toBuffer();
}

const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };

function validated(text: string, maxLength: number) {
  const value = text.normalize('NFC').trim();
  const length = Array.from(value).length;
  if (!length || length > maxLength || /[\p{Cc}\p{Cs}\uFFFE\uFFFF]/u.test(value))
    throw new Error('标注须为单行短句，最多 ' + maxLength + ' 个字符');
  return { value, length };
}

export interface OverlayBox { left: number; top: number; width: number; height: number; fontSize: number }
export interface OverlayLayout {
  zone: SafeZone;
  product: OverlayBox;
  sellingPoint?: OverlayBox;
  dimensions?: OverlayBox;
}

function fontSizeFor(length: number, width: number, height: number) {
  return Math.min(Math.floor(height * 0.46), Math.floor((width - 32) / length));
}

// 文字位置一律从安全区推导：安全区变窄时先收缩标注条，缩到最小字号仍放不下就报错。
export function overlayLayout(slot: string, { sellingPoint, dimensions }: Pick<VietnameseOverlay, 'sellingPoint' | 'dimensions'> = {}): OverlayLayout {
  const zone = safeZone(slot);
  const innerWidth = side - zone.left - zone.right;
  const innerHeight = side - zone.top - zone.bottom;
  if (innerWidth < 64 || innerHeight < 64) throw new Error('安全区过小，无法排布主图文字：' + slot);
  let top = zone.top;
  let bottom = side - zone.bottom;
  const layout: OverlayLayout = { zone, product: { left: 0, top: 0, width: 0, height: 0, fontSize: 0 } };
  if (dimensions) {
    const { length } = validated(dimensions, maxDimensionsLength);
    const width = Math.min(dimensionsBox.width, innerWidth);
    const height = Math.min(dimensionsBox.height, innerHeight);
    const fontSize = fontSizeFor(length, width, height);
    if (fontSize < minFontSize) throw new Error('尺寸标注超出安全区，请缩短后重试');
    layout.dimensions = { left: side - zone.right - width, top: zone.top, width, height, fontSize };
    top = zone.top + height;
  }
  if (sellingPoint) {
    const { length } = validated(sellingPoint, maxSellingPointLength);
    const width = Math.min(sellingPointBox.width, innerWidth);
    const height = Math.min(sellingPointBox.height, innerHeight);
    const fontSize = fontSizeFor(length, width, height);
    if (fontSize < minFontSize) throw new Error('卖点标注超出安全区，请缩短后重试');
    layout.sellingPoint = { left: zone.left, top: bottom - height, width, height, fontSize };
    bottom = layout.sellingPoint.top;
  }
  const width = Math.min(sellingPointBox.width, innerWidth);
  const desired = layout.sellingPoint || layout.dimensions ? productTall : productFull;
  // 商品图在安全区内居中；剩余空间放不下时先收缩高度，仍不足则报错。
  const height = Math.min(desired, innerHeight, bottom - top);
  if (height < 64) throw new Error('安全区过小，无法放置商品图：' + slot);
  const centered = zone.top + Math.floor((innerHeight - Math.min(desired, innerHeight)) / 2);
  layout.product = { left: zone.left + Math.floor((innerWidth - width) / 2),
    top: Math.max(top, Math.min(centered, bottom - height)), width, height, fontSize: 0 };
  return layout;
}

function label(text: string, maxLength: number, box: OverlayBox, locale: string) {
  const { value } = validated(text, maxLength);
  const safe = value.replace(/[&<>"']/g, c => entities[c]!);
  const lang = /^[a-z]{2,3}(?:-[A-Z]{2})?$/.test(locale) ? locale : 'vi';
  return Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" xml:lang="' + lang + '" width="' + box.width + '" height="' + box.height + '">'
    + '<rect width="100%" height="100%" rx="14" fill="#104842"/>'
    + '<text x="50%" y="' + (box.height / 2 + box.fontSize * 0.34) + '" text-anchor="middle" font-family="' + fontStack(locale) + '"'
    + ' font-weight="bold" font-size="' + box.fontSize + '" fill="white">' + safe + '</text></svg>');
}

export interface VietnameseOverlay {
  sellingPoint?: string;
  dimensions?: string;
  locale?: string;
  slot?: string;
}

export async function composeWhiteBgAndOverlay(input: Buffer, { sellingPoint, dimensions, locale = 'vi', slot = 'main' }: VietnameseOverlay = {}) {
  assertMediaDiskWatermark();
  const layout = overlayLayout(slot, { sellingPoint, dimensions });
  const layers: { input: Buffer; left: number; top: number }[] = [];
  if (sellingPoint && layout.sellingPoint)
    layers.push({ input: label(sellingPoint, maxSellingPointLength, layout.sellingPoint, locale),
      left: layout.sellingPoint.left, top: layout.sellingPoint.top });
  if (dimensions && layout.dimensions)
    layers.push({ input: label(dimensions, maxDimensionsLength, layout.dimensions, locale),
      left: layout.dimensions.left, top: layout.dimensions.top });
  const product = await photo(input, layout.product.width, layout.product.height, 'contain');
  return (await canvas()).composite([{ input: product, left: layout.product.left, top: layout.product.top }, ...layers]).png().toBuffer();
}

export interface GridComposeOptions {
  // 测试可注入单片处理，用来观察并发度；生产走 photo 压缩。
  tile?: (input: Buffer, index: number) => Promise<Buffer>;
}

// 逐片串行处理：任一时刻只解码一张图，处理完即可释放该片缓冲。
export async function composeGridCollage(inputs: readonly Buffer[], options: GridComposeOptions = {}) {
  if (inputs.length !== 4) throw new Error('2×2 拼图需要四张图片');
  assertMediaDiskWatermark();
  const tiles: { input: Buffer; left: number; top: number }[] = [];
  for (let i = 0; i < inputs.length; i++) {
    const bytes = options.tile
      ? await options.tile(inputs[i]!, i)
      : await photo(inputs[i]!, 388, 388, 'cover');
    if (!bytes?.length) throw new Error('拼图失败：第 ' + (i + 1) + ' 张图片为空');
    tiles.push({ input: bytes, left: 8 + (i % 2) * 396, top: 8 + Math.floor(i / 2) * 396 });
  }
  return (await canvas()).composite(tiles).png().toBuffer();
}
