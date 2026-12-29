import { asString, dig, displayText, evidenceMeta, firstDefined, isRecord, mediaStatusMeta, pick, pickNum, safeEvidenceUrl, safeUrl } from '../../format.js';
import type { ClaimView, EvidenceKey, MediaQuality, MediaSlotView } from '../../types.js';

const mapEvidenceKey = (value: unknown): EvidenceKey => {
  if (typeof value === 'boolean') return value ? 'verified' : 'unverified';
  const s = asString(value).trim().toLowerCase();
  if (!s) return 'unknown';
  if (/reject|false|unsupport|contradict|refut|invalid|no_evidence|none|无依据|驳回|不成立|无证据/.test(s)) return 'rejected';
  if (/unverified|pending|unknown|uncertain|needs|todo|待核实|未核实|待补|待确认/.test(s)) return 'unverified';
  if (/verified|confirmed|ok|pass|support|true|evidenced|已证实|已核实|有据/.test(s)) return 'verified';
  return 'unknown';
};

export const normalizeClaims = (raw: Record<string, unknown>): ClaimView[] => {
  const claimsSource = firstDefined(
    pick(raw, 'claimEvidence', 'claim_evidence'),
    pick(raw, 'claimsEvidence', 'claims_evidence'),
    pick(raw, 'sellingPointEvidence', 'selling_point_evidence'),
    pick(raw, 'claims'),
    pick(raw, 'sellingPoints', 'selling_points'),
    pick(raw, 'evidenceClaims'),
    Array.isArray(pick(raw, 'evidence')) ? pick(raw, 'evidence') : undefined,
    dig(raw, 'evidence', 'claims'),
    isRecord(pick(raw, 'evidence')) ? pick(raw, 'evidence') : undefined,
  );
  let list: unknown[] = [];
  if (Array.isArray(claimsSource)) list = claimsSource;
  else if (isRecord(claimsSource) && Array.isArray(claimsSource.claims)) list = claimsSource.claims;
  else if (isRecord(claimsSource) && isRecord(claimsSource.items)) list = Object.values(claimsSource.items);
  return list.map((item, index) => {
    const rec = isRecord(item) ? item : {};
    const claim = asString(firstDefined(
      isRecord(item) ? firstDefined(rec.claim, rec.text, rec.claimVi, rec.claim_vi, rec.vi, rec.sellingPoint, rec.selling_point, rec.content, rec.point, rec.title, rec.name) : item,
    )).trim();
    const claimZh = asString(firstDefined(rec.claimZh, rec.claim_zh, rec.translation, rec.zh, rec.textZh, rec.text_zh, rec.nameZh)).trim();
    const statusRaw = firstDefined(rec.evidenceStatus, rec.evidence_status, rec.verificationStatus, rec.verification_status, rec.status, rec.state, rec.verified, rec.evidenceOk);
    const status = mapEvidenceKey(statusRaw);
    const evidenceUrl = asString(firstDefined(rec.evidence_url, rec.evidenceUrl, rec.evidence_uri)).trim();
    const evidenceType = asString(firstDefined(rec.evidence_type, rec.evidenceType, rec.type, rec.sourceType, rec.source_type)).trim();
    const sourceRaw = firstDefined(
      evidenceUrl || undefined,
      rec.source, rec.evidenceSource, rec.evidence_source, rec.evidenceRef, rec.evidence_ref, rec.ref, rec.reference, rec.url, rec.note, rec.evidence, rec.proof,
    );
    let source = '';
    if (isRecord(sourceRaw)) {
      source = asString(firstDefined(pick(sourceRaw, 'url', 'label', 'title', 'name', 'ref', 'note', 'path')));
    } else {
      source = asString(sourceRaw);
    }
    const sourceUrl = safeEvidenceUrl(evidenceUrl || source);
    return {
      claim: claim || '未命名卖点 ' + (index + 1),
      claimZh: claimZh && claimZh !== claim ? claimZh : '',
      status,
      statusText: evidenceMeta(status).text,
      source,
      sourceUrl,
      evidenceType,
    };
  });
};

// Slot keys follow the backend mediaSlots contract:
// main, scene, detail, dimensions, usage, package + main_1..main_5.
const SUITE_SLOTS: Array<{ key: string; label: string; vi: string }> = [
  { key: 'main', label: '主图', vi: 'Ảnh chính' },
  { key: 'scene', label: '场景图', vi: 'Ảnh bối cảnh' },
  { key: 'detail', label: '细节图', vi: 'Ảnh chi tiết' },
  { key: 'dimensions', label: '尺寸/参数图', vi: 'Ảnh thông số' },
  { key: 'usage', label: '使用场景图', vi: 'Ảnh sử dụng' },
  { key: 'package', label: '包装图', vi: 'Ảnh đóng gói' },
];

const VARIANT_SLOTS: Array<{ key: string; label: string; vi: string }> = [
  { key: 'main_1', label: '备用主图 1', vi: 'Ảnh biến thể 1' },
  { key: 'main_2', label: '备用主图 2', vi: 'Ảnh biến thể 2' },
  { key: 'main_3', label: '备用主图 3', vi: 'Ảnh biến thể 3' },
  { key: 'main_4', label: '备用主图 4', vi: 'Ảnh biến thể 4' },
  { key: 'main_5', label: '备用主图 5', vi: 'Ảnh biến thể 5' },
];

type MediaAsset = Pick<MediaSlotView, 'url' | 'status' | 'caption' | 'stale' | 'evidenceVersion' | 'quality'>;

const qualityFallback = {
  fail: '图片有问题，请核对后修改',
  warn: '请仔细核对图片和文字',
  skipped: '暂无质检结果，请人工核对',
  pass: '暂未发现明显问题',
};

function qualityReason(text: string, status: MediaQuality['status']): string {
  if (status === 'skipped') {
    if (text.includes('预算不足')) return '质检预算不足，请人工核对';
    if (/未启用|未配置/.test(text)) return '暂未开启图片质检';
    if (/本地资产|文件不可用/.test(text)) return '未能读取图片，请人工核对';
    if (/质检.*(?:失败|未返回)/.test(text)) return '本次未能完成质检，请人工核对';
  }
  const plain = displayText(text.replace(/logo/gi, '标志').replace(/生成图视觉质检|视觉质检/g, '图片质检')
    .replace(/未返回该图位结论/g, '暂无结果'));
  if (!plain || /[a-zA-Z_<>]|自动通过|免审|无需.{0,4}复核|接口|调用|通道/.test(plain)) return qualityFallback[status];
  return plain.length > 60 ? plain.slice(0, 60) + '…' : plain;
}

function summarizeQuality(value: unknown): MediaQuality {
  const checks = Array.isArray(value) ? value.filter(isRecord) : [];
  // An incomplete check must not be hidden by a passing one.
  for (const status of ['fail', 'warn', 'skipped', 'pass'] as const) {
    const matching = checks.filter(check => check.status === status);
    if (!matching.length) continue;
    const messages = matching.map(check => qualityReason(asString(check.message), status));
    return { status, message: [...new Set(messages)].slice(0, 2).join('；') };
  }
  return { status: 'skipped', message: qualityFallback.skipped };
}

const emptySlot = (group: MediaSlotView['group'], key: string, label: string, viNote: string): MediaSlotView => ({
  quality: summarizeQuality([]),
  key, group, label, viNote, stale: false, evidenceVersion: null, url: '', status: 'missing', statusText: mediaStatusMeta('missing').text, caption: '',
});

const mediaAssetStatus = (raw: string, url: string): MediaSlotView['status'] => {
  const s = raw.trim().toLowerCase();
  if (/fail|error|reject/.test(s)) return 'error';
  if (/skip|omit/.test(s)) return 'skipped';
  if (/^(ready|done|completed?|succeed(ed)?|success|generated|finished|ok|auto_passed|reviewed?)$/.test(s)) return 'done';
  if (/generating|pending|queued?|running|in_progress|processing|progress/.test(s)) return 'pending';
  if (url && /ready|done|complete|success|generate/.test(s)) return 'done';
  return url ? 'done' : 'missing';
};

export const normalizeMedia = (raw: Record<string, unknown>) => {
  const listSource = firstDefined(
    pick(raw, 'mediaAssets', 'media_assets'),
    dig(raw, 'media', 'assets'),
    dig(raw, 'media', 'slots'),
    dig(raw, 'media', 'images'),
    Array.isArray(pick(raw, 'media')) ? pick(raw, 'media') : undefined,
    pick(raw, 'images'),
    pick(raw, 'gallery'),
    pick(raw, 'assets'),
  );
  const list = Array.isArray(listSource) ? listSource : [];
  const suite = SUITE_SLOTS.map((s) => emptySlot('suite', s.key, s.label, s.vi));
  const variants = VARIANT_SLOTS.map((s) => emptySlot('variant', s.key, s.label, s.vi));
  const extras: MediaSlotView[] = [];
  const grid = emptySlot('extra', 'review_grid', '4 宫格总览图', '');
  const currentIds = new Map<string, number>();
  const variantUsed = new Set<string>();
  const apply = (slot: MediaSlotView, asset: MediaAsset): void => {
    Object.assign(slot, asset);
    slot.statusText = mediaStatusMeta(asset.status).text;
  };
  const takeSuiteByKey = (key: string, asset: MediaAsset): boolean => {
    if (currentIds.has(key)) return false;
    const idx = SUITE_SLOTS.findIndex((s) => s.key === key);
    const slot = suite[idx];
    if (!slot) return false;
    currentIds.set(key, 0);
    apply(slot, asset);
    return true;
  };
  const takeSuiteNext = (asset: MediaAsset): boolean => {
    for (const meta of SUITE_SLOTS) {
      if (!currentIds.has(meta.key)) return takeSuiteByKey(meta.key, asset);
    }
    return false;
  };
  const takeVariant = (index: number | null, asset: MediaAsset): boolean => {
    if (index !== null && index >= 1 && index <= 5) {
      const meta = VARIANT_SLOTS[index - 1];
      if (!meta || variantUsed.has(meta.key)) return false;
      const slot = variants[index - 1];
      if (!slot) return false;
      variantUsed.add(meta.key);
      apply(slot, asset);
      return true;
    }
    for (let i = 0; i < VARIANT_SLOTS.length; i++) {
      const meta = VARIANT_SLOTS[i];
      const slot = variants[i];
      if (meta && slot && !variantUsed.has(meta.key)) {
        variantUsed.add(meta.key);
        apply(slot, asset);
        return true;
      }
    }
    return false;
  };
  for (const entry of list) {
    const rec: Record<string, unknown> = isRecord(entry) ? entry : { url: entry };
    const url = safeUrl(firstDefined(
      pick(rec, 'sourceImageProxyUrl', 'storageUrl', 'storage_url', 'url', 'imageUrl', 'image_url', 'src', 'assetUrl', 'asset_url', 'outputUrl', 'output_url', 'fileUrl', 'file_url', 'publicUrl', 'public_url'),
      dig(rec, 'output', 'url'),
      dig(rec, 'file', 'url'),
    ));
    const caption = asString(firstDefined(
      pick(rec, 'copy', 'caption', 'textVi', 'text_vi', 'viCopy', 'vi_copy', 'viCaption', 'vi_caption', 'headline'),
      dig(rec, 'copy', 'vi'),
      dig(rec, 'copy', 'text'),
      isRecord(rec.copy) ? pick(rec.copy, 'vi', 'text', 'zh') : undefined,
    )).trim();
    const statusRaw = asString(firstDefined(pick(rec, 'status', 'state', 'generationStatus', 'generation_status')));
    const status = mediaAssetStatus(statusRaw, url);
    const asset = { url, status, caption, stale: rec.stale === true, evidenceVersion: pickNum(rec, 'evidenceVersion'),
      quality: summarizeQuality(rec.complianceChecks) };
    const slotRaw = asString(pick(rec, 'slot', 'slotKey', 'slot_key', 'key')).trim().toLowerCase();
    // Main regeneration appends a version. Never fill a missing slot or variant with an older main.
    const target = rec.assetKind === 'stitched_review' ? grid : suite.find(s => s.key === slotRaw);
    if (target) {
      const id = pickNum(rec, 'id') ?? 0;
      const previousId = currentIds.get(target.key);
      if (previousId !== undefined) {
        const newer = Number(target.stale) - Number(asset.stale)
          || (asset.evidenceVersion ?? 0) - (target.evidenceVersion ?? 0)
          || id - previousId;
        if (newer < 0) continue;
      }
      currentIds.set(target.key, id);
      apply(target, asset);
      continue;
    }
    const metaText = [
      pick(rec, 'slot', 'key', 'kind', 'type', 'role', 'purpose', 'group', 'bucket', 'phase', 'category', 'label', 'name', 'title'),
    ].map((v) => asString(v)).join(' ').toLowerCase();
    let variantIdx = pickNum(rec, 'variantIndex', 'variant_index', 'variantNo', 'variant_no');
    const slotVariant = /^main[_-]?([1-5])$/.exec(slotRaw);
    if (variantIdx === null && slotVariant && slotVariant[1]) variantIdx = Number(slotVariant[1]);
    if (variantIdx === null) {
      const vm = /(?:variant|裂变|biến thể|bien the|ab[\s_-]*test)[\s_#-]*([1-5])/.exec(metaText);
      if (vm && vm[1]) variantIdx = Number(vm[1]);
    }
    if (variantIdx !== null && variantIdx >= 1 && variantIdx <= 5) {
      if (!takeVariant(variantIdx, asset)) extras.push(extraSlot(rec, asset, extras.length));
      continue;
    }
    if (/variant|裂变|biến thể|bien the/.test(metaText)) {
      if (!takeVariant(null, asset)) extras.push(extraSlot(rec, asset, extras.length));
      continue;
    }
    const slotNum = pickNum(rec, 'slotIndex', 'slot_index', 'slotNo', 'slot_no', 'order', 'index');
    if (slotNum !== null && slotNum >= 1 && slotNum <= 6 && /suite|set|套图/.test(metaText)) {
      const meta = SUITE_SLOTS[Math.round(slotNum) - 1];
      if (meta && takeSuiteByKey(meta.key, asset)) continue;
    }
    let suiteKey = '';
    if (/dimension|spec|size|param|参数|尺寸|规格|尺码/.test(metaText)) suiteKey = 'dimensions';
    else if (/usage|use.?scene|使用/.test(metaText)) suiteKey = 'usage';
    else if (/package|packing|pack|包装|包裹/.test(metaText)) suiteKey = 'package';
    else if (/detail|close.?up|细节|特写/.test(metaText)) suiteKey = 'detail';
    else if (/scene|lifestyle|场景/.test(metaText)) suiteKey = 'scene';
    else if (/main|cover|hero|主图|首图/.test(metaText)) suiteKey = 'main';
    if (suiteKey && takeSuiteByKey(suiteKey, asset)) continue;
    if (/suite|set|套图|6/.test(metaText) && takeSuiteNext(asset)) continue;
    if (takeSuiteNext(asset)) continue;
    if (takeVariant(null, asset)) continue;
    extras.push(extraSlot(rec, asset, extras.length));
  }
  return { media: [...suite, ...variants], extraMedia: extras, reviewGrid: currentIds.has(grid.key) ? grid : null };
};

const extraSlot = (rec: Record<string, unknown>, asset: MediaAsset, index: number): MediaSlotView => ({
  key: 'extra-' + (index + 1),
  group: 'extra',
  label: asString(pick(rec, 'label', 'name', 'title', 'kind', 'type', 'slot'), '其他素材 ' + (index + 1)),
  viNote: asString(pick(rec, 'viNote', 'vi_note')),
  ...asset,
  statusText: mediaStatusMeta(asset.status).text,
});
