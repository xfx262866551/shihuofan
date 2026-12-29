import { imageClaims, requiredSlots, type ClaimEvidence } from './evidence.js';

// 六个图位各自独立：提示词模板与安全区规格都只在这里定义，pipeline 与合成代码共用。
export type ImageSlot = (typeof requiredSlots)[number];
export const imageSlots: readonly ImageSlot[] = requiredSlots;

export type SlotLocale = 'vi' | 'th' | 'ms' | 'fil' | 'en';

// 站点 locale 到提示语言/字体分组的映射：vi / th / ms / fil / en。
export function slotLocale(locale?: string | null): SlotLocale {
  const value = (locale ?? '').trim().toLowerCase();
  if (!value) return 'vi';
  if (value.startsWith('vi')) return 'vi';
  if (value.startsWith('th')) return 'th';
  if (value.startsWith('ms') || value.startsWith('id')) return 'ms';
  if (value.startsWith('fil') || value.startsWith('tl')) return 'fil';
  return 'en';
}

export function isImageSlot(slot: string): slot is ImageSlot {
  return (requiredSlots as readonly string[]).includes(slot);
}

// main_1..main_5 是主图裂变位，沿用主图模板与安全区。
export function baseSlot(slot: string): ImageSlot {
  if (isImageSlot(slot)) return slot;
  if (/^main_[0-9]+$/.test(slot)) return 'main';
  throw new Error('未知图位：' + slot);
}

const headlines: Record<SlotLocale, string> = {
  vi: 'Ảnh sản phẩm',
  th: 'ภาพสินค้า',
  ms: 'Gambar produk',
  fil: 'Larawan ng produkto',
  en: 'Product photo',
};

const slotTitles: Record<ImageSlot, Record<SlotLocale, string>> = {
  main: { vi: 'Ảnh chính', th: 'ภาพหลัก', ms: 'Imej utama', fil: 'Pangunahing larawan', en: 'Main image' },
  scene: { vi: 'Ảnh bối cảnh', th: 'ภาพการใช้งานจริง', ms: 'Imej suasana', fil: 'Larawan ng tagpuan', en: 'Scene image' },
  detail: { vi: 'Ảnh cận cảnh chi tiết', th: 'ภาพรายละเอียด', ms: 'Imej butiran', fil: 'Larawan ng detalye', en: 'Detail image' },
  dimensions: { vi: 'Ảnh kích thước', th: 'ภาพขนาด', ms: 'Imej saiz', fil: 'Larawan ng sukat', en: 'Dimensions image' },
  usage: { vi: 'Ảnh hướng dẫn sử dụng', th: 'ภาพวิธีใช้', ms: 'Imej cara guna', fil: 'Larawan ng paggamit', en: 'Usage image' },
  package: { vi: 'Ảnh đóng gói', th: 'ภาพบรรจุภัณฑ์', ms: 'Imej pembungkusan', fil: 'Larawan ng pakete', en: 'Package image' },
};

// 每个图位独立的构图要求，不含任何卖点词，卖点只能来自 imageClaims 白名单。
const slotBriefs: Record<ImageSlot, string> = {
  main: 'hero shot on a clean white background, whole product centered, soft natural shadow, no props',
  scene: 'lifestyle scene with the product in real use at home, natural daylight, uncluttered background',
  detail: 'macro close-up of material, texture, seams and finish, shallow depth of field',
  dimensions: 'flat lay on white background leaving clean empty space for width, height and depth callouts, no invented numbers',
  usage: 'step-by-step demonstration of how to use the product, hands only, clear action',
  package: 'flat lay of everything in the box: product, packaging and included accessories',
};

export interface SlotPromptContext {
  // 已是白名单词（imageClaims 的输出）。
  claims?: readonly string[];
  // 或直接给证据数组，内部仍按 supported 过滤，unsupported 绝不进入提示词。
  claimEvidence?: readonly ClaimEvidence[];
  locale?: string | null;
}

function permittedClaims(ctx: SlotPromptContext) {
  const supported = imageClaims(ctx.claimEvidence ?? []);
  const direct = (ctx.claims ?? []).map(claim => claim.normalize('NFC').trim()).filter(Boolean);
  return [...new Set([...supported, ...direct])];
}

const localePattern = /^[a-z]{2,3}(?:-[A-Z]{2})?$/;

export function slotPrompt(slot: string, ctx: SlotPromptContext = {}): string {
  const key = baseSlot(slot);
  const language = slotLocale(ctx.locale);
  const claims = permittedClaims(ctx);
  if (!claims.length) throw new Error('缺少可验证卖点，已停止生成图位提示词');
  const raw = (ctx.locale ?? '').trim();
  const code = localePattern.test(raw) ? raw : language;
  return headlines[language] + ' (' + code + ') • ' + slotTitles[key][language]
    + ' • ' + slotBriefs[key] + ' • ' + claims.join(' · ');
}

// 安全区：800×800 画布上的内缩像素，文字与卖点条只能落在内缩框内。
export interface SafeZone {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export const IMAGE_CANVAS_SIZE = 800;

const safeZones: Record<ImageSlot, SafeZone> = {
  main: { top: 24, bottom: 24, left: 24, right: 24 },
  scene: { top: 64, bottom: 96, left: 48, right: 48 },
  detail: { top: 48, bottom: 48, left: 40, right: 40 },
  dimensions: { top: 96, bottom: 80, left: 40, right: 40 },
  usage: { top: 72, bottom: 120, left: 56, right: 56 },
  package: { top: 56, bottom: 72, left: 48, right: 48 },
};

export function safeZone(slot: string): SafeZone {
  return { ...safeZones[baseSlot(slot)] };
}
