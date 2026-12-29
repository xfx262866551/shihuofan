// Run after build. Exercise the exact JavaScript served to the browser.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BRAND_NAME } from '../dist/brand.js';
import { esc, productImageSrc, safeLocalImageSrc, safeUrl } from '../dist/format.js';
import { normalizeProduct, normalizeProductDetail } from '../dist/normalize.js';
import { authCapabilities } from '../dist/shared/contracts/capabilities.js';

const html = readFileSync(new URL('../dist/index.html', import.meta.url), 'utf8');
assert.equal(BRAND_NAME, '拾货帆');
assert.match(BRAND_NAME, /^[\u3400-\u9fff]+$/);
assert.doesNotMatch(html, /\{\{\w+\}\}/);
for (const pattern of [/<title>(.*?)<\/title>/, /name="description" content="([^"]+)"/,
  /class="boot-text">([^<]+)/, /<noscript>(.*?)<\/noscript>/]) {
  assert.ok(html.match(pattern)?.[1].includes(esc(BRAND_NAME)), String(pattern));
}
const favicon = html.match(/href="data:image\/svg\+xml,([^"]+)"/);
assert.ok(favicon && decodeURIComponent(favicon[1]).includes(`<title>${esc(BRAND_NAME)}</title>`));
for (const name of ['horizon', 'voyage', 'empty', 'loading']) {
  const image = readFileSync(new URL(`../dist/assets/sail-${name}.webp`, import.meta.url));
  assert.equal(image.toString('ascii', 8, 12), 'WEBP');
  assert.ok(image.length < 200_000, name);
}
console.log('Passed brand checks for', BRAND_NAME);

const bad = [
  'http://example.invalid/p.jpg', 'https://example.invalid/p.jpg',
  'HTtPs://example.invalid/p.jpg', '//example.invalid/p', '/\\example.invalid/p',
  'data:image/svg+xml,<svg/>', 'data:image/svg+xml;base64,PHN2Zy8+',
  '\t//example.invalid/p', '/\n/example.invalid/p', '/api/assets/../p.jpg',
  '/x" onerror="alert(1)', 'javascript:alert(1)',
];
for (const url of bad) {
  assert.equal(safeLocalImageSrc(url), '');
  assert.equal(safeUrl(url), '');
  assert.equal(productImageSrc(5, url, url), '/api/products/5/source-image');
}
for (const url of ['./assets/studio-empty-desk.webp', '/api/assets/image.png', '/api/mock-assets/vn-1.svg']) {
  assert.equal(safeLocalImageSrc(url), url);
}
const codes = [
  'archived','sandbox_environment','not_approved','profit_blocked','profit_missing','profit_unverified',
  'fx_stale','fx_unverified','media_unreviewed','missing_evidence','image_fallback','image_unchecked',
  'compliance_blocked','source_unmatched','demo_quote','quote_unconfirmed','media_stale',
];
const item = { id: 9, status: 'approved', capabilities: {canEditQuote: true, canExport: true},
  mediaAssets: [{slot: 'scene', stale: true, evidenceVersion: 1, storageUrl: bad[5]}] };
const detail = normalizeProductDetail({
  item, dataEnvironment: 'sandbox', evidenceVersion: 3,
  capabilities: {canEditQuote: false, canExport: false},
  exportBlockers: codes.map(code => ({code, message: code})),
});
assert.deepEqual(detail.exportBlockers.map(b => b.code), codes);
for (const blocker of detail.exportBlockers) {
  assert.match(blocker.message, /[\u3400-\u9fff]/);
  assert.doesNotMatch(blocker.message, /[a-zA-Z_]/);
}
assert.equal(detail.dataEnvironment, 'sandbox');
assert.equal(detail.evidenceVersion, 3);
assert.equal(detail.media[1].evidenceVersion, 1);
assert.equal(detail.media[1].stale, true);
assert.equal(detail.media[1].url, '');
assert.equal(detail.media[1].status, 'missing');
const main = {slot:'main', assetKind:'set_image', id:12, evidenceVersion:3, stale:false, storageUrl:'/api/assets/new.png',
  complianceChecks:[{status:'pass',message:'画面清晰'}, {status:'fail',message:'规格与实物不符'}]};
const old = {...main, id:1, stale:true, evidenceVersion:2, storageUrl:'/api/assets/old.png'};
const grid = {assetKind:'stitched_review',slot:'review_grid',storageUrl:'/api/assets/grid.png'};
for (const pair of [[old,main], [main,old]]) {
  const product = normalizeProductDetail({item:{mediaAssets:[grid, ...pair,
    {slot:'usage',complianceChecks:[{status:'skipped',message:'视觉质检调用失败（invalid_response）'}]},
    {slot:'detail',complianceChecks:[null,{status:'unknown',message:'自动通过'}]},
    {slot:'package',complianceChecks:[{status:'warn',message:'接口报错 upstream'}]},
  ]}});
  assert.equal(product.reviewGrid.url, grid.storageUrl);
  assert.equal(product.media.filter(m => m.group==='suite').length, 6);
  assert.deepEqual(product.media.filter(m => m.url).map(m => m.url), [main.storageUrl]);
  assert.equal(product.media[0].stale, false);
  assert.deepEqual(product.media[0].quality, {status:'fail',message:'规格与实物不符'});
  assert.equal(product.media[2].quality.status, 'skipped');
  assert.equal(product.media[5].quality.status, 'warn');
  assert.doesNotMatch(product.media.map(m => m.quality.message).join(''), /[a-z_]|自动通过|接口/i);
  assert.deepEqual(product.extraMedia, []);
}
assert.equal(normalizeProductDetail({mediaAssets:[{...grid,storageUrl:bad[0]}]}).reviewGrid.url,'');
assert.equal(detail.reviewGrid, null);
console.log('Passed six-slot review, newest main, isolated grid and quality summary checks.');
assert.equal(normalizeProductDetail({mediaAssets:[{slot:'main',status:'generating'}]}).media[0].status, 'pending');
assert.equal(detail.capabilities.canEditQuote, false);
assert.equal(detail.capabilities.canExport, false);
assert.equal(normalizeProduct(item).capabilities.canExport, true);
assert.equal(normalizeProduct({status:'approved'}).capabilities.canExport, false);
assert.equal(authCapabilities({canManageUsers:'true'}).canManageUsers, false);
assert.equal(Object.values(authCapabilities()).filter(Boolean).length, 0);
console.log('Passed', bad.length, 'unsafe image inputs, 3 local images,', codes.length, 'blockers, envelope precedence and default denial.');
