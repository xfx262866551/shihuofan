import { decimal, format, getSiteConfig, type ProfitEvaluation, type SiteConfig } from '@selection/core';
import { inspectRaster, rasterizeTrustedMockSvg } from '@selection/providers';
import { StreamingZipWriter, type ZipSink } from './zip.js';
import type {
  AdapterCapabilities, AdapterContext, AdapterError, AttrSchema, AuthGrant, CategoryNode,
  FeeBreakdown, FeeLine, HealthStatus, ListingDraft, ListingInput, ListingPatch, ListingRef,
  MediaBinary, PlatformAdapter, PriceStockPatch, PublishPayload, ShopRef, SiteCode, SiteResult,
  SyncResult, UploadedImage,
} from './contract.js';

export function exportInstructions(siteCode: SiteCode): string {
  const site = getSiteConfig(siteCode);
  return [
    site.name + '手工上架说明',
    '核对利润单、采购规格、库存、类目及资质，确认图片与实物一致。',
    '按 listing.csv 填写' + site.languageName + '资料，并依次上传 images 中的图片。请自行核对平台费用后再发布。',
    '合规提示：' + site.complianceHints.join('；'),
    '',
  ].join('\r\n');
}

export interface ExportEvaluation {
  productId: number;
  evaluationId: number;
  siteCode: SiteCode;
  profit: ProfitEvaluation;
}

type ImageReader = (url: string) => Promise<{ bytes: Buffer; extension: string; trustedSvg?: boolean }>;
type Listing = (path: (url: string) => string) => string;

const FEE_WARNING = '费率待核实';
function feeUnverifiedOf(profit: ProfitEvaluation) {
  return profit.feeUnverified === true || profit.hasUnverifiedRules === true
    || (profit.unverifiedReasons?.length ?? 0) > 0;
}

async function prepareZipImage(bytes: Buffer, rawExtension: string, trustedSvg?: boolean) {
  const extension = rawExtension.toLowerCase();
  if (!/^(png|jpe?g|webp|svg)$/.test(extension)) throw validation('图片格式无效');
  if (!Buffer.isBuffer(bytes) || !bytes.length) throw validation('图片内容无效');
  if (extension === 'svg') {
    if (trustedSvg !== true) throw validation('不支持 SVG 图片');
    try {
      const png = await rasterizeTrustedMockSvg(bytes);
      await inspectRaster(png);
      return { bytes: png, extension: 'png' };
    } catch {
      throw validation('演示图无效或像素超过 2500 万上限');
    }
  }
  try {
    const info = await inspectRaster(bytes);
    const expected = extension === 'jpg' || extension === 'jpeg' ? 'jpeg' : extension;
    if (info.format !== expected) throw new Error('format_mismatch');
  } catch (error) {
    throw validation(error instanceof Error && /上限|像素|10MB/.test(error.message)
      ? error.message : '图片格式无效');
  }
  return { bytes, extension } as const;
}

export class ExportPack {
  readonly 'manifest.json': string;
  readonly 'listing.csv': string;
  readonly 'profit-sheet.csv': string;
  readonly feeTier: 'non_mall' | 'mall';
  readonly feeVerified: boolean;
  readonly feeUnverified: boolean;
  readonly fee_unverified: boolean;
  readonly feeWarning: string | null;
  readonly warnings: string[];
  // Keep the existing three JSON properties. Only ZIP exports need the binary media and local paths.
  readonly #listing: Listing;
  readonly #profit: string;
  readonly #instructions?: string;

  constructor(manifest: string, listing: Listing, sheet: string, profit: ProfitEvaluation, instructions?: string) {
    this['manifest.json'] = manifest;
    this['listing.csv'] = listing(url => url);
    this['profit-sheet.csv'] = sheet;
    this.#listing = listing;
    this.#profit = stableJson(profit);
    this.#instructions = instructions;
    this.feeTier = profit.feeTier === 'mall' ? 'mall' : 'non_mall';
    this.feeUnverified = feeUnverifiedOf(profit);
    this.feeVerified = profit.feeVerified === true && !this.feeUnverified;
    this.fee_unverified = this.feeUnverified;
    this.feeWarning = this.feeUnverified ? FEE_WARNING : null;
    this.warnings = this.feeUnverified ? [FEE_WARNING] : [];
  }

  // Streams entries into any sink; only one validated image is resident at a time.
  async writeZip(sink: ZipSink, readImage: ImageReader, instructions?: string) {
    const writer = new StreamingZipWriter(sink, { hashEntries: true });
    const manifest = JSON.parse(this['manifest.json']);
    const paths = new Map<string, string>();
    for (const url of manifest.images as string[]) {
      const { bytes, extension, trustedSvg } = await readImage(url);
      const prepared = await prepareZipImage(bytes, extension, trustedSvg);
      const name = 'images/' + String(paths.size + 1).padStart(2, '0') + '.' + prepared.extension;
      paths.set(url, name);
      await writer.addFile(name, prepared.bytes);
    }
    manifest.images = [...paths.values()];
    manifest.files = ['listing.csv', 'profit-sheet.csv', 'profit-sheet.json', ...manifest.images];
    const baseNote = instructions ?? this.#instructions;
    const feeBanner = `${FEE_WARNING}：部分平台费率尚未核实（fee_unverified），上架前请核对平台费用。\r\n`;
    let readme = baseNote ?? '';
    if (this.feeUnverified) {
      // 无论说明是否为空、图片是否为普通 PNG，未核实费率都必须随包发出醒目中文警示。
      readme = readme
        ? (readme.includes(FEE_WARNING) ? readme
          : `${feeBanner}${readme}${readme.endsWith('\r\n') ? '' : '\r\n'}`)
        : feeBanner;
    }
    if (readme) {
      manifest.files.push('README.txt');
      await writer.addFile('README.txt', Buffer.from(readme));
    }
    manifest.feeTier = this.feeTier;
    manifest.feeVerified = this.feeVerified;
    manifest.feeUnverified = this.feeUnverified;
    manifest.fee_unverified = this.feeUnverified;
    manifest.feeWarning = this.feeWarning;
    manifest.warnings = this.warnings;
    await writer.addFile('manifest.json', Buffer.from(stableJson(manifest)));
    await writer.addFile('listing.csv', Buffer.from(this.#listing(url => paths.get(url)!)));
    await writer.addFile('profit-sheet.csv', Buffer.from(this['profit-sheet.csv']));
    await writer.addFile('profit-sheet.json', Buffer.from(this.#profit));
    await writer.finish();
    return writer;
  }

  async zip(readImage: ImageReader, instructions?: string) {
    const chunks: Buffer[] = [];
    await this.writeZip({ write(chunk) { chunks.push(chunk); } }, readImage, instructions);
    return Buffer.concat(chunks);
  }
}

function csv(rows: (string | number)[][]) {
  return rows.map(row => row.map(field => {
    const raw = String(field);
    const value = /^\s*[=+@\-\t\r\n]/.test(raw) ? "'" + raw : raw;
    return /[",\r\n]/.test(value) ? '"' + value.replaceAll('"', '""') + '"' : value;
  }).join(',')).join('\r\n') + '\r\n';
}

function stableJson(data: unknown) {
  return JSON.stringify(data, (_, value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  });
}

const validation = (message: string): AdapterError => ({
  class: 'validation', code: 'INVALID_EXPORT', message, retryable: false,
});

const unsupported = (ref: ListingRef): SyncResult => ({
  siteCode: ref.siteCode, ok: false,
  error: { class: 'business_conflict', code: 'MANUAL_ONLY', message: '请手动操作', retryable: false },
});

export class ManualExportAdapter implements PlatformAdapter {
  constructor(
    private readonly evaluation: ExportEvaluation,
    private readonly readFees: (input: ListingInput) => readonly FeeLine[] = () => [],
  ) {}

  capabilities(): AdapterCapabilities {
    return {
      platform: 'manual_export', contractVersion: 2, authMode: 'none', requiredSiteScopes: [this.evaluation.siteCode],
      supportsApiPublish: false, supportsGlobalThenSitePublish: false, supportsImageUpload: false,
      supportsCategoryQuery: false, supportsAttrSchemaQuery: false, supportsListingCheck: false,
      supportsPriceStockSync: false, supportsUpdate: false, supportsPause: false, supportsOrderPull: false,
      rateLimit: {}, maxAttempts: 1,
    };
  }

  async authorize(_code: string, ctx: AdapterContext): Promise<AuthGrant> {
    return { shopAccountId: ctx.shopAccountId, accessTokenRef: 'local', expiresAt: null, scopes: [...ctx.siteCodes] };
  }

  async refreshAuth(shop: ShopRef): Promise<AuthGrant> {
    return { shopAccountId: shop.shopAccountId, accessTokenRef: 'local', expiresAt: null, scopes: [shop.siteCode] };
  }

  async queryCategories(_ctx: AdapterContext, _parentId?: string): Promise<CategoryNode[]> { return []; }

  async queryRequiredAttributes(_ctx: AdapterContext, categoryId: string): Promise<AttrSchema> {
    return { categoryId, provisional: true, required: [], optional: [] };
  }

  async uploadImage(_ctx: AdapterContext, media: MediaBinary): Promise<UploadedImage> {
    return { mediaAssetId: media.mediaAssetId, platformMediaUri: null, provisional: true };
  }

  exportPack(draft: ListingDraft): ExportPack {
    const { productId, evaluationId, siteCode, profit } = this.evaluation;
    let site: SiteConfig;
    try { site = getSiteConfig(siteCode); } catch { throw validation('站点无效'); }
    if (!site.enabled) throw validation('站点暂未启用：' + site.name);
    if (draft.productId !== productId || draft.evaluationId !== evaluationId || draft.siteCode !== siteCode
      || draft.locale !== site.locale || profit.inputSnapshot.currency !== site.currency
      || profit.gateResult === 'block' || profit.blockingReasons?.length || profit.netProfitCny == null
      || profit.gateReasons.some(r => ['below_sku_min','negative_profit'].includes(r)
        || r.startsWith('fee_rule_missing:'))) throw validation('评估不匹配或闸门拦截');
    const dimensions = [draft.weightKg, draft.lengthCm, draft.widthCm, draft.heightCm];
    if (dimensions.some(n => !Number.isFinite(n) || n <= 0)) throw validation('缺少有效重量或尺寸');
    const skus = [...draft.skus].sort((a, b) => a.skuCode < b.skuCode ? -1 : a.skuCode > b.skuCode ? 1 : 0);
    if (!skus.length || new Set(skus.map(s => s.skuCode)).size !== skus.length
      || skus.some(s => {
        const price = String(s.price);
        const priceOk = site.decimals === 0
          ? Number.isSafeInteger(s.price) && s.price > 0
          : /^\d{1,10}(?:\.\d{1,2})?$/.test(price) && Number(price) > 0;
        return !s.skuCode.trim() || s.currency !== site.currency || !priceOk
          || !Number.isSafeInteger(s.stock) || s.stock < 0;
      })) throw validation('SKU 或价格库存无效');
    // 每个包只绑定一份评估。变价后必须重新算账。
    const evaluatedPrice = decimal(profit.inputSnapshot.salePrice, 2);
    if (skus.some(s => decimal(String(s.price)) !== evaluatedPrice)) throw validation('SKU 售价与评估不符');

    const header = 'site_code,product_id,sku_code,spec,title_local,description_local,category_hint,price,currency,stock,weight_kg,length_cm,width_cm,height_cm,image_main,image_extra,attrs_json';
    const listing: Listing = path => csv([header.split(','), ...skus.map(s => [
      site.code, productId, s.skuCode, s.specSignature, draft.title, draft.description, draft.categoryId,
      s.price, s.currency, s.stock, ...dimensions, s.imagePaths[0] ? path(s.imagePaths[0]) : '', s.imagePaths.slice(1).map(path).join('|'),
      stableJson(draft.attributes),
    ])]);
    const feeUnverified = feeUnverifiedOf(profit);
    const feeWarning = feeUnverified ? FEE_WARNING : '';
    const sheet = csv([
      ['evaluation_id', 'product_id', 'currency', 'sale_price', 'fx_to_cny', 'revenue_cny', 'landed_cost_cny',
        'net_profit_cny', 'net_margin_rate', 'gate_result', 'gate_reasons', 'stress_results',
        'feeUnverified', 'fee_unverified', 'feeWarning'],
      [evaluationId, productId, site.currency, profit.inputSnapshot.salePrice, profit.inputSnapshot.fxToCny,
        profit.revenueCny, profit.landedCostCny ?? '', profit.netProfitCny ?? '', profit.netMarginRate ?? '',
        profit.gateResult, stableJson(profit.gateReasons), stableJson(profit.stressResults),
        String(feeUnverified), String(feeUnverified), feeWarning],
    ]);
    const manifest = stableJson({
      siteCode: site.code, locale: site.locale, currency: site.currency, productId, evaluationId, gateResult: profit.gateResult,
      provisional: profit.provisional !== false,
      feeTier: profit.feeTier === 'mall' ? 'mall' : 'non_mall',
      feeVerified: feeUnverified ? false : profit.feeVerified !== false,
      feeUnverified,
      fee_unverified: feeUnverified,
      feeWarning: feeUnverified ? FEE_WARNING : null,
      warnings: feeUnverified ? [FEE_WARNING] : [],
      files: ['listing.csv', 'profit-sheet.csv'], images: [...new Set(skus.flatMap(s => s.imagePaths))],
    });
    return new ExportPack(manifest, listing, sheet, profit,
      site.code === 'VN' ? undefined : exportInstructions(siteCode));
  }

  async publishProduct(ctx: AdapterContext, draft: ListingDraft): Promise<SiteResult<PublishPayload & { pack: ExportPack }>[]> {
    return ctx.siteCodes.map(siteCode => {
      if (siteCode !== draft.siteCode) return { siteCode, ok: false, error: validation('站点不匹配') };
      try {
        const pack = this.exportPack(draft);
        return { siteCode, ok: true, data: { pack } };
      } catch (error) {
        const failure: AdapterError = error && typeof error === 'object' && 'class' in error && error.class === 'validation'
          ? error as AdapterError
          : { class: 'unknown', code: 'EXPORT_FAILED', message: '无法生成上架包', retryable: false };
        return { siteCode, ok: false, error: failure };
      }
    });
  }

  async updateListing(_ctx: AdapterContext, ref: ListingRef, _patch: ListingPatch) { return unsupported(ref); }
  async pauseListing(_ctx: AdapterContext, ref: ListingRef, _reason: string) { return unsupported(ref); }
  async syncPriceStock(_ctx: AdapterContext, ref: ListingRef, _patch: PriceStockPatch) { return unsupported(ref); }

  async calcPlatformFees(_ctx: AdapterContext, input: ListingInput): Promise<FeeBreakdown> {
    const lines = [...this.readFees(input)];
    const warnings = lines.filter(line => line.verifiedStatus === 'unverified').map(line => 'fee_rule_unverified:' + line.ruleId);
    if (!lines.length) warnings.push('fee_rule_missing');
    const total = lines.reduce((sum, line) => sum + decimal(String(line.amountCny)), 0n);
    return { lines, totalFeeCny: Number(format(total, 10)), warnings };
  }

  async healthCheck(shop: ShopRef): Promise<HealthStatus> {
    let ok = false;
    try { ok = getSiteConfig(shop.siteCode).enabled; } catch { ok = false; }
    return { ok, checkedAt: new Date() };
  }
}
