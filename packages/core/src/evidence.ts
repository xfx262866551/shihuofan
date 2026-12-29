export interface ClaimEvidence {
  claim: string;
  evidence_type?: string | null;
  evidence_url?: string | null;
  status: 'supported' | 'unsupported';
}

// Generated-image visual QA result stored per media asset in media_assets.compliance_checks.
export type ComplianceCheckStatus = 'pass' | 'warn' | 'fail' | 'skipped';
export type ComplianceCheckSource = 'vision_review_batch' | 'vision_review_single';
export interface ComplianceCheck {
  code: string;
  status: ComplianceCheckStatus;
  message: string;
  source: ComplianceCheckSource;
  checkedAt: string;
}
export interface GeneratedImageQaItem {
  slot: string;
  storageUrl: string;
}
export interface GeneratedImageQaResult {
  slots: Record<string, ComplianceCheck[]>;
  skipped?: boolean;
  reason?: string;
}

export function hasEvidence(item: ClaimEvidence): boolean {
  return item?.status === 'supported' && [item.claim, item.evidence_type, item.evidence_url]
    .every(value => typeof value === 'string' && !!value.trim());
}

// prompt 和图注都只能从这个白名单取词。
export function imageClaims(items: readonly ClaimEvidence[]): string[] {
  return items.filter(hasEvidence).map(item => item.claim.trim());
}

export interface EvidenceAsset {
  assetKind?: string | null;
  slot?: string | null;
  storageUrl?: string | null;
  status?: string | null;
}

export const requiredSlots = ['main', 'scene', 'detail', 'dimensions', 'usage', 'package'] as const;

export function evidenceReport(input: {
  claimEvidence?: readonly ClaimEvidence[]; mediaAssets?: readonly EvidenceAsset[];
  riskFlags?: readonly string[]; profitConfidence?: string;
}, allowDemoFallback = false) {
  const claims = (input.claimEvidence ?? []).filter(hasEvidence);
  const assets = input.mediaAssets ?? [];
  const slots = requiredSlots.filter(slot => assets.some(asset => asset.assetKind === 'set_image'
    && asset.slot === slot && asset.storageUrl?.trim()
    && (asset.status == null || ['ready','reviewed','generated','needs_review','auto_passed'].includes(asset.status))));
  const issues: string[] = [];
  const flags = input.riskFlags ?? [];
  if (!claims.length || flags.includes('missing_evidence')) issues.push('missing_claim_evidence');
  if (slots.length < requiredSlots.length) issues.push('missing_media_slots:' + slots.length + '/' + requiredSlots.length);
  if (!allowDemoFallback && (flags.includes('image_fallback') || assets.some(a =>
    /^(?:\/api\/mock-assets\/|mock:\/\/)/i.test(a.storageUrl?.trim() ?? '')))) issues.push('image_fallback');
  if (flags.includes('image_unchecked')) issues.push('image_unchecked');
  if (input.profitConfidence === 'needs_data' || flags.includes('source_unmatched')) issues.push('needs_data');
  return { passed: !issues.length, supportedClaims: claims.map(item => item.claim.trim()),
    mediaSlots: slots.length, requiredMediaSlots: requiredSlots.length, issues };
}
