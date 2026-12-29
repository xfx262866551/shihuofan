import { expect, test } from 'vitest';
import { evidenceReport, hasEvidence, imageClaims, requiredSlots, safeZone, slotLocale, slotPrompt,
  type ClaimEvidence } from '../packages/core/src/index.js';

const claimEvidence: ClaimEvidence[] = [
  { claim: 'Kệ bếp', evidence_type: 'source_image', evidence_url: 'https://example.org/c.png', status: 'supported' },
  { claim: 'Chống trượt', evidence_type: 'source_image', evidence_url: 'https://example.org/c.png', status: 'supported' },
  { claim: 'Chống nước tuyệt đối', status: 'unsupported' },
];
const claims = imageClaims(claimEvidence);

test('六个图位各自独立的提示词，两两不同，裂变主图复用主图模板', () => {
  expect(claims).toEqual(['Kệ bếp', 'Chống trượt']);
  const prompts = requiredSlots.map(slot => slotPrompt(slot, { claimEvidence, locale: 'vi' }));
  expect(prompts).toHaveLength(6);
  expect(new Set(prompts).size).toBe(6);
  for (const prompt of prompts) expect(prompt).toContain('Kệ bếp · Chống trượt');
  expect(slotPrompt('main_1', { claimEvidence, locale: 'vi' })).toBe(prompts[0]);
  expect(slotPrompt('main_5', { claimEvidence, locale: 'vi' })).toBe(prompts[0]);
  expect(() => slotPrompt('banner', { claimEvidence, locale: 'vi' })).toThrow();
});

test('提示词只出现 imageClaims 白名单词，unsupported 卖点绝不进入', () => {
  for (const slot of requiredSlots) {
    const fromEvidence = slotPrompt(slot, { claimEvidence, locale: 'th' });
    const fromClaims = slotPrompt(slot, { claims, locale: 'th' });
    expect(fromEvidence).toBe(fromClaims);
    expect(fromEvidence).toContain('Kệ bếp');
    expect(fromEvidence).toContain('Chống trượt');
    expect(fromEvidence).not.toContain('Chống nước tuyệt đối');
    expect(fromEvidence).not.toContain('tuyệt đối');
  }
  expect(hasEvidence(claimEvidence[2]!)).toBe(false);
  expect(() => slotPrompt('main', { claims: [], locale: 'vi' })).toThrow();
  expect(() => slotPrompt('main', { claimEvidence: [claimEvidence[2]!], locale: 'vi' })).toThrow();
});

test('提示词按 locale 使用对应语言抬头', () => {
  const expected: [string, string][] = [
    ['vi', 'Ảnh sản phẩm (vi)'], ['th', 'ภาพสินค้า (th)'], ['ms', 'Gambar produk (ms)'],
    ['fil', 'Larawan ng produkto (fil)'], ['en', 'Product photo (en)'], ['en-PH', 'Product photo (en-PH)'],
  ];
  for (const [locale, headline] of expected) {
    const prompt = slotPrompt('scene', { claims, locale });
    expect(prompt.startsWith(headline)).toBe(true);
  }
  expect(slotLocale('vi')).toBe('vi');
  expect(slotLocale('th')).toBe('th');
  expect(slotLocale('ms')).toBe('ms');
  expect(slotLocale('en-PH')).toBe('en');
  expect(slotLocale('fil')).toBe('fil');
  expect(slotLocale('')).toBe('vi');
  // 同一图位、不同 locale 的提示词互不相同
  expect(slotPrompt('detail', { claims, locale: 'vi' })).not.toBe(slotPrompt('detail', { claims, locale: 'th' }));
});

test('六个图位各有安全区规格，越界检查与裂变位沿用主图安全区', () => {
  const zones = requiredSlots.map(slot => safeZone(slot));
  for (const zone of zones) {
    for (const key of ['top', 'bottom', 'left', 'right'] as const) {
      expect(Number.isInteger(zone[key])).toBe(true);
      expect(zone[key]).toBeGreaterThanOrEqual(0);
      expect(zone[key]).toBeLessThan(400);
    }
    expect(zone.left + zone.right).toBeLessThan(800);
    expect(zone.top + zone.bottom).toBeLessThan(800);
  }
  expect(safeZone('main')).toEqual({ top: 24, bottom: 24, left: 24, right: 24 });
  expect(new Set(zones.map(zone => JSON.stringify(zone))).size).toBe(6);
  expect(safeZone('main_3')).toEqual(safeZone('main'));
  zoneGuard();
  expect(() => safeZone('banner')).toThrow();
});

// safeZone 返回副本，调用方改写不会污染下一次读取。
function zoneGuard() {
  const zone = safeZone('main');
  zone.top = 999;
  expect(safeZone('main').top).toBe(24);
}

test('四宫格拼图作为额外复核资产不改变 6 图计数', () => {
  const assets = requiredSlots.map(slot => ({ assetKind: 'set_image', slot, storageUrl: '/api/assets/f-' + slot + '.png',
    status: 'needs_review' }));
  const withGrid = [...assets, { assetKind: 'stitched_review', slot: 'review_grid',
    storageUrl: '/api/assets/grid.png', status: 'needs_review' }];
  const report = evidenceReport({ claimEvidence, mediaAssets: withGrid });
  expect(report.mediaSlots).toBe(6);
  expect(report.requiredMediaSlots).toBe(6);
  expect(report.passed).toBe(true);
});
