import sharp from 'sharp';
import { expect, test } from 'vitest';
import { composeGridCollage, composeWhiteBgAndOverlay, fontFile, fontGroup, fontStack, hasFontFile, overlayLayout }
  from '../src/index.js';

function solid(background: string) {
  return sharp({ create: { width: 60, height: 40, channels: 4, background } }).png().toBuffer();
}

async function pixels(png: Buffer) {
  expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  const { data, info } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  expect(info).toMatchObject({ width: 800, height: 800, channels: 3 });
  return (x: number, y: number) => data.toString('hex', (800 * y + x) * 3, (800 * y + x + 1) * 3);
}

test('真实 PNG 白底居中、越南语与尺寸文字、XML 注入隔离、四格位置', async () => {
  const colors = ['ff0000','00ff00','0000ff','ffcc00'];
  const photos = await Promise.all(colors.map(c => solid('#' + c)));
  const read = await pixels(await composeWhiteBgAndOverlay(photos[0]!, {
    sellingPoint: 'Kệ bếp & "gọn" <b>đẹp</b> \'vi\'', dimensions: '20 × 30 cm & <5"',
  }));
  expect(read(400, 400)).toBe('ff0000');
  expect(read(10, 10)).toBe('ffffff');
  expect(read(400, 120)).toBe('ffffff');
  for (const [x, y] of [[600,56],[400,730]] as const) {
    const line = Array.from({ length: 240 }, (_, i) => read(x - 120 + i, y));
    expect(line).toContain('104842');
    expect(line).toContain('ffffff');
  }
  const escaped = await pixels(await composeWhiteBgAndOverlay(photos[0]!, {
    sellingPoint: '</text><rect width="800" height="92"/><text>',
  }));
  expect(escaped(42, 700)).toBe('104842');
  const grid = await pixels(await composeGridCollage(photos));
  expect([grid(200,200),grid(600,200),grid(200,600),grid(600,600)]).toEqual(colors);
  expect(grid(400,400)).toBe('ffffff');
  await expect(composeGridCollage(photos.slice(1))).rejects.toThrow();
});

test('文字位置从安全区推导，安全区变窄时收缩，越界即报错', async () => {
  const photo = await solid('#ff0000');
  // 主图安全区保持既有版式：底边卖点条 752×92，右上尺寸条 352×64。
  const main = overlayLayout('main', { sellingPoint: 'Kệ bếp', dimensions: '20 × 30 cm' });
  expect(main.zone).toEqual({ top: 24, bottom: 24, left: 24, right: 24 });
  expect(main.sellingPoint).toMatchObject({ left: 24, top: 684, width: 752, height: 92 });
  expect(main.dimensions).toMatchObject({ left: 424, top: 24, width: 352, height: 64 });
  expect(main.product).toMatchObject({ left: 24, top: 128, width: 752, height: 544 });
  // usage 安全区更窄：标注条收缩进内缩框，商品图不再与标注重叠。
  const usage = overlayLayout('usage', { sellingPoint: 'Kệ bếp', dimensions: '20 × 30 cm' });
  expect(usage.zone).toEqual({ top: 72, bottom: 120, left: 56, right: 56 });
  expect(usage.sellingPoint).toMatchObject({ left: 56, width: 688, top: 588, height: 92 });
  expect(usage.dimensions!.left + usage.dimensions!.width).toBe(800 - 56);
  expect(usage.product.top + usage.product.height).toBeLessThanOrEqual(usage.sellingPoint!.top);
  for (const box of [usage.sellingPoint!, usage.dimensions!, usage.product]) {
    expect(box.left).toBeGreaterThanOrEqual(usage.zone.left);
    expect(box.left + box.width).toBeLessThanOrEqual(800 - usage.zone.right);
    expect(box.top).toBeGreaterThanOrEqual(usage.zone.top);
    expect(box.top + box.height).toBeLessThanOrEqual(800 - usage.zone.bottom);
  }
  // 越界收缩：更长文本字号更小，仍不超出安全区宽度。
  const longer = overlayLayout('usage', { sellingPoint: 'Kệ bếp thông minh chống trượt tiện lợi' });
  expect(longer.sellingPoint!.fontSize).toBeLessThan(usage.sellingPoint!.fontSize);
  expect(longer.sellingPoint!.left + longer.sellingPoint!.width).toBeLessThanOrEqual(800 - 56);
  // 字数接近上限时字号继续收缩到安全区内；未知图位与超长文本直接报错。
  const dense = overlayLayout('usage', { sellingPoint: 'x'.repeat(47) });
  expect(dense.sellingPoint!.fontSize).toBeLessThan(longer.sellingPoint!.fontSize);
  expect(dense.sellingPoint!.left + dense.sellingPoint!.width).toBeLessThanOrEqual(800 - 56);
  expect(() => overlayLayout('banner', { sellingPoint: 'Kệ bếp' })).toThrow();
  expect(() => overlayLayout('main', { sellingPoint: 'x'.repeat(49) })).toThrow();
  await expect(composeWhiteBgAndOverlay(photo, { sellingPoint: 'x'.repeat(49) })).rejects.toThrow();
  // 合成仍为 800×800，文字落在 usage 安全区内。
  const read = await pixels(await composeWhiteBgAndOverlay(photo, { sellingPoint: 'Kệ bếp', slot: 'usage' }));
  expect(read(400, 610)).toBe('104842');
  expect(read(30, 700)).toBe('ffffff');
});

test('四宫格拼图逐片串行处理，并发度始终为 1，输出仍为 800×800', async () => {
  const colors = ['ff0000','00ff00','0000ff','ffcc00'];
  const photos = await Promise.all(colors.map(c => solid('#' + c)));
  let active = 0, peak = 0;
  const order: number[] = [];
  const grid = await composeGridCollage(photos, {
    async tile(source, index) {
      active += 1;
      peak = Math.max(peak, active);
      order.push(index);
      try {
        await new Promise(resolve => setTimeout(resolve, 5));
        return await sharp(source).resize(388, 388, { fit: 'cover', background: '#ffffff' }).png().toBuffer();
      } finally { active -= 1; }
    },
  });
  expect(peak).toBe(1);
  expect(order).toEqual([0, 1, 2, 3]);
  const read = await pixels(grid);
  expect([read(200, 200), read(600, 200), read(200, 600), read(600, 600)]).toEqual(colors);
  expect(read(400, 400)).toBe('ffffff');
});

test('字体按 locale 映射 vi/th/ms/fil/en', () => {
  expect(fontGroup('vi')).toBe('vi');
  expect(fontGroup('th')).toBe('th');
  expect(fontGroup('ms')).toBe('ms');
  expect(fontGroup('fil')).toBe('fil');
  expect(fontGroup('en-PH')).toBe('en');
  expect(fontStack('th')).toContain("'Noto Sans Thai'");
  for (const locale of ['vi', 'ms', 'fil', 'en', 'en-PH']) expect(fontStack(locale)).toContain("'Noto Sans'");
  expect(fontFile('vi')).toMatch(/NotoSans-Bold\.ttf$/);
  expect(fontFile('th')).toMatch(/NotoSansThai-Bold\.ttf$/);
});

test('泰语卖点使用 Noto Sans Thai 渲染出字形', async (ctx) => {
  if (!hasFontFile('th', 'bold')) ctx.skip('缺少 packages/providers/assets/fonts/NotoSansThai-Bold.ttf，跳过泰语字形检查');
  const photo = await solid('#ffffff');
  const read = await pixels(await composeWhiteBgAndOverlay(photo, { sellingPoint: 'กันน้ำ แข็งแรง', locale: 'th' }));
  let white = 0;
  for (let y = 690; y < 776; y++) for (let x = 40; x < 760; x++) if (read(x, y) === 'ffffff') white++;
  expect(white).toBeGreaterThan(500);
});
