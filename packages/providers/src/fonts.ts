import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { slotLocale, type SlotLocale } from '@selection/core';

// 随仓库分发的 OFL 字体子集（packages/providers/assets/fonts）。
// 生产镜像把它们安装到系统 fontconfig 路径，开发机缺失时回退到系统字体。
export const FONT_DIRECTORY = fileURLToPath(new URL('../assets/fonts/', import.meta.url));

export type FontWeight = 'regular' | 'bold';

interface FontFace {
  family: string;
  files: Record<FontWeight, string>;
}

const notoSans: FontFace = {
  family: "'Noto Sans'",
  files: { regular: 'NotoSans-Regular.ttf', bold: 'NotoSans-Bold.ttf' },
};

const notoSansThai: FontFace = {
  family: "'Noto Sans Thai', 'Noto Sans'",
  files: { regular: 'NotoSansThai-Regular.ttf', bold: 'NotoSansThai-Bold.ttf' },
};

// locale → 字体分组：vi / ms / fil / en 用 Noto Sans（拉丁+越南语），th 用 Noto Sans Thai。
const faces: Record<SlotLocale, FontFace> = {
  vi: notoSans,
  ms: notoSans,
  fil: notoSans,
  en: notoSans,
  th: notoSansThai,
};

const fallbackFamily = 'Arial, sans-serif';

export function fontGroup(locale?: string | null): SlotLocale {
  return slotLocale(locale);
}

export function fontStack(locale?: string | null): string {
  return faces[slotLocale(locale)].family + ', ' + fallbackFamily;
}

export function fontFile(locale?: string | null, weight: FontWeight = 'bold'): string {
  return resolve(FONT_DIRECTORY, faces[slotLocale(locale)].files[weight]);
}

export function hasFontFile(locale?: string | null, weight: FontWeight = 'bold'): boolean {
  return existsSync(fontFile(locale, weight));
}
