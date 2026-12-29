import { expect, test } from 'vitest';
import { evidenceReport, imageClaims, type ClaimEvidence } from '../packages/core/src/index.js';

const supported: ClaimEvidence = {
  claim: '长 21 cm', evidence_type: 'measurement', evidence_url: 'images/measure.jpg', status: 'supported',
};

test('只允许有证据且状态已确认的卖点进入图注', () => {
  expect(imageClaims([
    supported,
    { ...supported, claim: '防水', evidence_url: ' ' },
    { ...supported, claim: '防火', evidence_type: null },
    { ...supported, claim: '含电池', status: 'unsupported' },
    { claim: '赠送配件', status: 'supported' },
  ])).toEqual(['长 21 cm']);
  expect(imageClaims([])).toEqual([]);
});

test('证据检查报告统计可核实卖点与六张套图槽位', () => {
  expect(evidenceReport({ claimEvidence: [supported], mediaAssets: [] })).toEqual({
    passed: false, supportedClaims: ['长 21 cm'], mediaSlots: 0, requiredMediaSlots: 6,
    issues: ['missing_media_slots:0/6'],
  });
  const slots = ['main', 'scene', 'detail', 'dimensions', 'usage', 'package'];
  const report = evidenceReport({
    claimEvidence: [supported, { ...supported, status: 'unsupported' }],
    mediaAssets: slots.map(slot => ({ assetKind: 'set_image', slot, storageUrl: '/api/assets/' + slot + '.png' })),
  });
  expect(report).toEqual({ passed: true, supportedClaims: ['长 21 cm'], mediaSlots: 6,
    requiredMediaSlots: 6, issues: [] });
});

test('缺图、错槽、驳回、占位图和缺资料不能显示证据齐全', () => {
  const mediaAssets = ['main','scene','detail','dimensions','usage','package']
    .map(slot => ({ slot, assetKind: 'set_image', storageUrl: '/api/assets/' + slot, status: 'ready' }));
  const input = { claimEvidence: [supported], mediaAssets };
  for (const patch of [{ slot: 'other' }, { storageUrl: ' ' }, { status: 'rejected' }, { storageUrl: 'mock://x' }]) {
    expect(evidenceReport({ ...input, mediaAssets: [{ ...mediaAssets[0]!, ...patch }, ...mediaAssets.slice(1)] }).passed).toBe(false);
  }
  for (const extra of [{ riskFlags: ['image_fallback'] }, { profitConfidence: 'needs_data' }, { riskFlags: ['image_unchecked'] }]) {
    expect(evidenceReport({ ...input, ...extra }).passed).toBe(false);
  }
});
