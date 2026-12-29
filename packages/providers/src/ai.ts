import { createHash } from 'node:crypto';
import { getSiteConfig, hasEvidence, parseOutboundUrl, validateOutboundUrl, type ComplianceCheck, type Copy,
  type GeneratedImageQaItem, type GeneratedImageQaResult, type Quote, type QuoteMatch, type Signal, type SiteCode } from '@selection/core';
import { Client, endpoint, list, object, ProviderError, required, type ProviderConfig } from './client.js';
import { GeneratedAssets } from './assets.js';
import { photo } from './image-compose.js';

type Request = { item: Signal; quote?: Quote; onImageUnavailable?: () => void; siteCode?: SiteCode };
function parseJsonContent(raw: string): unknown {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  return JSON.parse(cleaned);
}
function coverUrls(item: Signal) {
  const urls = new Set<string>();
  for (const value of [item.coverUrl, ...(item.coverCandidates ?? [])]) {
    try { urls.add(parseOutboundUrl(value.trim(), true).href); } catch { /* unusable cover */ }
  }
  return [...urls].slice(0, 8);
}
const hasHttpUrl = (v: string | undefined) => Boolean(v && /^https?:\/\//i.test(v.trim()));
const MAX_REJECT_REASON = 30;
function rejectReason(value: unknown) {
  const text = typeof value === 'string' ? value.trim().replace(/\s+/g, '') : '';
  return text ? Array.from(text).slice(0, MAX_REJECT_REASON).join('') : '含受保护品牌标识或违规内容';
}

// 同款核验的中文品类词表：两侧都命中且无交集即判定品类不符。
const categoryGroups = [
  ['包','袋','背包','手提','túi','bag','tote','woven','straw','麻布','草编','编织'],
  ['挂钩','墙贴','贴纸','móc','treo','sticker','decal','hook','hanger'],
  ['置物架','收纳架','架子','kệ','shelf','rack'],
  ['水壶','水杯','bình','bottle','flask'],
  ['笔','文具','盒','bút','pen','case'],
  ['篮','筐','giỏ','basket'],
  ['充电宝','电池','pin','power bank','battery'],
];
function categories(text: string) {
  const value = text.toLowerCase();
  return categoryGroups.map((group, i) => (group.some(word => value.includes(word)) ? i : -1)).filter(i => i >= 0);
}
// 无图或模型不支持多模态时的降级判断：只能给 match / uncertain，绝不强行判 match。
function textMatch(item: Signal, quote: Quote): QuoteMatch {
  const source = `${item.title} ${item.titleZh ?? ''} ${item.categoryPath ?? ''}`;
  const target = `${quote.title ?? ''} ${quote.spec ?? ''}`;
  if (!quote.title?.trim() && !quote.spec?.trim()) {
    return { status: 'uncertain', reason: '货源无标题无图片，无法核验同款' };
  }
  const a = categories(source);
  const b = categories(target);
  if (a.length && b.length && !a.some(i => b.includes(i))) {
    return { status: 'mismatch', reason: '品类不符，非同一商品' };
  }
  return { status: 'uncertain', reason: '无法核验图片，需人工确认同款' };
}

export class OpenAICompatLLMProvider extends Client<Request, Copy | boolean> {
  // 最近一次预审拒绝原因（简短中文），供 pipeline 落入 metrics.visionRejectReason。
  rejectReason?: string;
  protected mock({ item, quote, siteCode = 'VN' }: Request): Copy | boolean {
    if (!quote) {
      const safe = !item.title.includes('có logo');
      if (!safe) this.rejectReason = '含受保护品牌标识';
      return safe;
    }
    const claim = item.title;
    const site = getSiteConfig(siteCode);
    const copy = site.locale === 'vi'
      ? { titleVi: item.title + ' – Phong cách tối giản',
          descriptionVi: `${claim}. Xem ảnh thực tế và kiểm tra kích thước trước khi đặt hàng.`,
          recommendation: 'Ưu tiên thử nghiệm, cần xác nhận phí vận chuyển.' }
      : site.locale === 'th'
        ? { titleVi: item.title + ' – สไตล์มินิมอล',
            descriptionVi: `${claim}. ตรวจสอบภาพจริงและขนาดก่อนสั่งซื้อ`,
            recommendation: 'ทดลองก่อน ต้องยืนยันค่าจัดส่ง' }
        : site.locale === 'ms'
          ? { titleVi: item.title + ' – Gaya minimalis',
              descriptionVi: `${claim}. Semak foto sebenar dan ukuran sebelum membuat pesanan.`,
              recommendation: 'Cuba dahulu, sahkan kos penghantaran.' }
          : site.locale === 'id'
            ? { titleVi: item.title + ' – Gaya minimalis',
                descriptionVi: `${claim}. Periksa foto asli dan ukuran sebelum memesan.`,
                recommendation: 'Coba dulu, pastikan biaya pengiriman.' }
            : { titleVi: item.title + ' – Minimalist style',
                descriptionVi: `${claim}. Check the actual photo and size before ordering.`,
                recommendation: 'Test first and confirm shipping fees.' };
    return {
      titleVi: copy.titleVi,
      titleZh: item.titleZh ?? item.title,
      descriptionVi: copy.descriptionVi,
      score: Math.min(96, 71 + Math.floor(item.unitsSold / 125)),
      recommendation: copy.recommendation,
      claimEvidence: [
        { claim, evidence_type: 'source_image', evidence_url: item.coverUrl, status: 'supported' },
        { claim: 'Chống nước tuyệt đối', status: 'unsupported' },
      ],
    };
  }
  protected async live({ item, quote, onImageUnavailable, siteCode = 'VN' }: Request) {
    const { baseUrl, model } = this.config;
    const urls = coverUrls(item);
    const site = getSiteConfig(siteCode);
    const text = (image: string) => quote
      ? 'Return JSON {titleVi,titleZh,descriptionVi,score (0..100),recommendation,claimEvidence:[{claim,evidence_url,evidence_type,status}]}. Write titleZh in natural Simplified Chinese, other text in ' + site.promptLanguage + ' (locale ' + site.locale + '). Only use facts supported by the source image or supplier URL. Use supported or unsupported. ' +
        JSON.stringify({ title: item.title, unitsSold: item.unitsSold, price: item.price, priceVnd: item.price, currency: site.currency, locale: site.locale, image, quote })
      : 'Pre-screen for protected branding, logos and restricted cargo. Return JSON {safe:boolean, reason?:string}. ' +
        'Write reason in Simplified Chinese, at most 30 characters, only when safe is false. ' +
        JSON.stringify({ title: item.title, brand: item.brand, category: item.categoryPath, cargoType: item.cargoType });
    const request = (content: unknown) => this.request(endpoint(baseUrl, '/v1/chat/completions'), {
      model, messages: [{ role: 'user', content }], response_format: { type: 'json_object' }, temperature: 0,
    });
    let raw: unknown;
    let imageError: unknown;
    let usedUrl: string | undefined;
    for (const url of urls) {
      if (!await validateOutboundUrl(url, true).catch(() => undefined)) continue;
      try {
        raw = await request([{ type: 'text', text: text(url) }, { type: 'image_url', image_url: { url } }]);
        usedUrl = url;
        break;
      } catch (e) {
        if (!(e instanceof ProviderError) || e.kind !== 'validation') throw e;
        imageError = e;
      }
    }
    // Pre-screen can fall back to title/brand/category text when the image cannot be fetched.
    if (raw === undefined) {
      if (quote) throw imageError ?? new ProviderError('validation');
      onImageUnavailable?.();
      raw = await request(text(''));
    }
    const res = object(raw);
    const message = object(object(list(res.choices)[0]).message);
    const data = object(parseJsonContent(required(message.content)));
    if (!quote) {
      if (typeof data.safe !== 'boolean') throw new ProviderError('invalid_response');
      // 兼容旧 {safe:boolean} 返回：无 reason 时给出简短中文兜底。
      if (data.safe === true) {
        if (usedUrl) return true;
        this.rejectReason = '未能核对图片，请人工检查品牌标识和敏感货';
        return false;
      }
      this.rejectReason = rejectReason(data.reason);
      return false;
    }
    const score = Number(data.score);
    if (!Number.isFinite(score) || score < 0 || score > 100) throw new ProviderError('invalid_response');
    const copy: Copy = { titleVi: required(data.titleVi), titleZh: required(data.titleZh), descriptionVi: required(data.descriptionVi),
      score, recommendation: required(data.recommendation),
      claimEvidence: list(data.claimEvidence).map(entry => {
        const e = object(entry);
        const url = String(e.evidence_url ?? '');
        return { claim: required(e.claim), evidence_url: url, evidence_type: String(e.evidence_type ?? ''),
          status: e.status === 'supported' && [usedUrl, quote.detailUrl].includes(url) ? 'supported' : 'unsupported' };
      }) };
    if (copy.claimEvidence.some(e => !hasEvidence(e) && [copy.titleVi, copy.titleZh, copy.descriptionVi].some(t => t.includes(e.claim)))) {
      throw new ProviderError('invalid_response');
    }
    return copy;
  }
  // 同款视觉核验：先确认是否同一商品，再交给 pipeline 比价算账。
  // 未配置密钥或未启用时视为“不具备同款核验能力”，由 pipeline 按旧行为直接比价。
  async matchQuote(item: Signal, quote: Quote): Promise<QuoteMatch | null> {
    if (!this.config.enabled) return null;
    try {
      if (!this.config.secret()) return null;
    } catch {
      return null;
    }
    if (this.config.mode !== 'live') return this.mockMatch(item, quote);
    try {
      return await this.liveMatch(item, quote);
    } catch (e) {
      // 核验能力不可用只降级为 uncertain，绝不伪造 match。
      if (e instanceof ProviderError && ['disabled', 'config', 'auth'].includes(e.kind)) throw e;
      return { status: 'uncertain', reason: '同款核验不可用，需人工确认' };
    }
  }
  private mockMatch(item: Signal, quote: Quote): QuoteMatch {
    // 演示报价（sandbox）没有真实标题与图片，按本商品的演示货源处理。
    if (quote.sandbox) return { status: 'match', reason: '演示货源，需人工核对同款' };
    const source = `${item.title} ${item.titleZh ?? ''} ${item.categoryPath ?? ''}`;
    const target = `${quote.title ?? ''} ${quote.spec ?? ''}`.trim();
    if (!target) return { status: 'uncertain', reason: '货源缺少标题与图片，无法确认同款' };
    const a = categories(source);
    const b = categories(target);
    if (a.length && b.length && !a.some(i => b.includes(i))) {
      return { status: 'mismatch', reason: '品类不符，非同一商品' };
    }
    const material = ['草编', '麻布', '帆布', '牛津布', '真皮', '塑料', '不锈钢', '硅胶', '木质', '竹'];
    const left = material.filter(word => source.includes(word) || source.toLowerCase().includes(word));
    const right = material.filter(word => target.includes(word));
    if (left.length && right.length && !left.some(word => right.includes(word))) {
      return { status: 'uncertain', reason: '材质不一致，需人工确认同款' };
    }
    if (/错配|mismatch|demo-mismatch/i.test(target)) {
      return { status: 'uncertain', reason: '演示错配样本，需人工确认' };
    }
    return { status: 'match', reason: '标题与品类一致' };
  }
  private async liveMatch(item: Signal, quote: Quote): Promise<QuoteMatch> {
    const { baseUrl, model } = this.config;
    const urls = coverUrls(item);
    // 无图（或模型不支持多模态）时只做标题+品类比对，绝不返回 match。
    if (!urls.length) return textMatch(item, quote);
    const text = 'Compare the source product image with the candidate supplier offer. Return JSON {status:"match"|"uncertain"|"mismatch", reason:string}. ' +
      'Write reason in Simplified Chinese, at most 30 characters. Judge by product shape, material, quantity and accessories. ' +
      JSON.stringify({ source: { title: item.title, titleZh: item.titleZh, category: item.categoryPath },
        candidate: { title: quote.title, spec: quote.spec, offerId: quote.offerId, detailUrl: quote.detailUrl } });
    let raw: unknown;
    for (const url of urls) {
      if (!await validateOutboundUrl(url, true).catch(() => undefined)) continue;
      try {
        raw = await this.request(endpoint(baseUrl, '/v1/chat/completions'), {
          model, messages: [{ role: 'user', content: [{ type: 'text', text },
            { type: 'image_url', image_url: { url } }] }],
          response_format: { type: 'json_object' }, temperature: 0,
        });
        break;
      } catch (e) {
        if (!(e instanceof ProviderError) || e.kind !== 'validation') throw e;
      }
    }
    if (raw === undefined) return { status: 'uncertain', reason: '原图不可用，需人工确认同款' };
    const res = object(raw);
    const message = object(object(list(res.choices)[0]).message);
    const data = object(parseJsonContent(required(message.content)));
    const status = data.status === 'match' || data.status === 'mismatch' || data.status === 'uncertain'
      ? data.status : 'uncertain';
    const reason = typeof data.reason === 'string' && data.reason.trim()
      ? Array.from(data.reason.trim()).slice(0, MAX_REJECT_REASON).join('') : '';
    return { status, reason: reason || (status === 'match' ? '同款一致' : status === 'mismatch' ? '非同一商品' : '需人工确认同款') };
  }
  protected probe() { return this.request(endpoint(this.config.baseUrl, '/v1/models')); }
  protected probePaid() {
    return this.request(endpoint(this.config.baseUrl, '/v1/chat/completions'), {
      model: this.config.model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1, temperature: 0,
    });
  }
}

// Generated-image visual QA. One request can carry several local /api/assets images
// (for example main + 4-grid stitched_review); each conclusion is attributed to its slot.
// QA is advisory only: callers still keep every generated image in needs_review for human review.
export class VisionReviewProvider extends OpenAICompatLLMProvider {
  constructor(config: ProviderConfig, private readonly assets = new GeneratedAssets()) { super(config); }
  private skippedQa(items: readonly GeneratedImageQaItem[], source: ComplianceCheck['source'], reason: string,
    checkedAt: string): GeneratedImageQaResult {
    return {
      skipped: true, reason,
      slots: Object.fromEntries(items.map(item => [item.slot, [{
        code: 'generated_image_qa', status: 'skipped' as const, message: reason, source, checkedAt,
      }]])),
    };
  }
  async generatedImageQa(items: readonly GeneratedImageQaItem[],
    options: { source?: ComplianceCheck['source'] } = {}): Promise<GeneratedImageQaResult> {
    const source = options.source ?? (items.length > 1 ? 'vision_review_batch' : 'vision_review_single');
    const checkedAt = new Date().toISOString();
    if (!items.length) return { slots: {}, skipped: true, reason: '没有可质检的生成图' };
    if (!this.config.enabled) {
      return this.skippedQa(items, source, '视觉质检服务未启用，已跳过生成图视觉质检', checkedAt);
    }
    let secret = '';
    try { secret = this.config.secret(); } catch { secret = ''; }
    if (this.config.mode !== 'live' || !secret) {
      return this.skippedQa(items, source, '视觉质检未配置正式通道，已跳过生成图视觉质检', checkedAt);
    }
    const prepared: { slot: string; dataUrl: string }[] = [];
    for (const item of items) {
      const url = typeof item.storageUrl === 'string' ? item.storageUrl.trim() : '';
      if (!url.startsWith('/api/assets/')) continue;
      const filename = url.slice('/api/assets/'.length);
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,80}\.(png|jpe?g|webp)$/.test(filename)
        || /^(con|prn|aux|nul|com\d|lpt\d)\./i.test(filename)) continue;
      // Never route local assets through outbound URL validation; read bytes via GeneratedAssets
      // (which enforces filename allow-list, realpath containment, raster format and size).
      const file = await this.assets.read(filename).catch(() => undefined);
      if (!file) continue;
      prepared.push({ slot: item.slot, dataUrl: 'data:' + file.type + ';base64,' + file.bytes.toString('base64') });
    }
    if (!prepared.length) {
      return this.skippedQa(items, source, '生成图本地文件不可用，已跳过生成图视觉质检', checkedAt);
    }
    const instruction = 'Review these generated product listing images for brand logos, protected marks, misleading claims, '
      + 'garbled or clipped on-image text, and forbidden content. Return JSON '
      + '{"results":[{"slot":"slot name","status":"pass"|"warn"|"fail","message":"short Simplified Chinese reason"}]}. '
      + 'Keep it advisory; humans still review every image. Slots: ' + items.map(item => item.slot).join(', ');
    const content: unknown[] = [{ type: 'text', text: instruction }];
    for (const image of prepared) {
      content.push({ type: 'text', text: 'slot=' + image.slot });
      content.push({ type: 'image_url', image_url: { url: image.dataUrl } });
    }
    let entries: Map<string, { status: ComplianceCheck['status']; message: string }>;
    try {
      const raw = await this.request(endpoint(this.config.baseUrl, '/v1/chat/completions'), {
        model: this.config.model, messages: [{ role: 'user', content }],
        response_format: { type: 'json_object' }, temperature: 0,
      });
      const res = object(raw);
      const message = object(object(list(res.choices)[0]).message);
      const data = object(parseJsonContent(required(message.content)));
      entries = new Map();
      for (const entry of list(data.results)) {
        const row = object(entry);
        const slot = typeof row.slot === 'string' ? row.slot.trim() : '';
        if (!slot) continue;
        const status: ComplianceCheck['status'] = row.status === 'pass' || row.status === 'warn'
          || row.status === 'fail' || row.status === 'skipped' ? row.status : 'warn';
        const messageText = typeof row.message === 'string' && row.message.trim()
          ? Array.from(row.message.trim()).slice(0, 200).join('') : '生成图视觉质检需人工复核';
        entries.set(slot, { status, message: messageText });
      }
    } catch (error) {
      const kind = error instanceof ProviderError ? error.kind : 'invalid_response';
      return this.skippedQa(items, source, '视觉质检调用失败（' + kind + '），已记录待人工复核', checkedAt);
    }
    const preparedSlots = new Set(prepared.map(image => image.slot));
    const slots: Record<string, ComplianceCheck[]> = {};
    for (const item of items) {
      if (!preparedSlots.has(item.slot)) {
        slots[item.slot] = [{ code: 'generated_image_qa', status: 'skipped',
          message: '生成图不是本地资产，已跳过生成图视觉质检', source, checkedAt }];
        continue;
      }
      const result = entries.get(item.slot);
      slots[item.slot] = [result
        ? { code: 'generated_image_qa', status: result.status, message: result.message, source, checkedAt }
        : { code: 'generated_image_qa', status: 'warn',
          message: '视觉质检未返回该图位结论，请人工复核', source, checkedAt }];
    }
    return { slots, skipped: false };
  }
}

function fitTo768(input: number[]): number[] {
  if (input.length === 768) return input;
  const out = new Array<number>(768).fill(0);
  const ratio = input.length / 768;
  for (let i = 0; i < 768; i++) {
    const start = i * ratio;
    const end = (i + 1) * ratio;
    let sum = 0;
    let weight = 0;
    for (let j = Math.floor(start); j < Math.min(input.length, Math.ceil(end)); j++) {
      const w = Math.min(end, j + 1) - Math.max(start, j);
      if (w > 0) { sum += input[j]! * w; weight += w; }
    }
    out[i] = weight > 0 ? sum / weight : 0;
  }
  const norm = Math.hypot(...out);
  if (!Number.isFinite(norm) || norm === 0) throw new ProviderError('invalid_response');
  return out.map(v => v / norm);
}

export class EmbeddingProvider extends Client<Signal, number[]> {
  async fingerprint(item: Signal) {
    const urls = coverUrls(item);
    if (!urls.length) throw new ProviderError('invalid_response');
    let failure: unknown;
    for (const url of urls) {
      try {
        const normalized = await photo(await this.download(url), 128, 128, 'contain');
        // Match only identical decoded thumbnails. A one-byte difference in the
        // digest changes a whole block; URLs and textual vectors are never compared.
        const bytes = createHash('sha256').update(normalized).digest();
        // Downstream image search and cutout also need the reachable cover.
        if (item.coverUrl !== url) {
          item.coverCandidates = urls.filter(candidate => candidate !== url);
          item.coverUrl = url;
        }
        return Array.from({ length: 768 }, (_, i) =>
          (bytes[Math.floor(i / 24)]! & (1 << (i % 8))) ? 1 : -1);
      } catch (error) {
        failure = error;
      }
    }
    throw failure instanceof ProviderError ? failure : new ProviderError('invalid_response');
  }
  protected mock(item: Signal) {
    const seed = item.coverUrl.replace('/vn-2.svg', '/vn-1.svg');
    const vector = Array<number>(768).fill(0);
    const bytes = createHash('sha256').update(seed).digest();
    bytes.forEach((b, i) => { vector[i * 24 + b % 24] = 1; });
    if (/-DEMO-2$/.test(item.sourceProductId)) vector[0] = 0.05;
    return vector;
  }
  protected async live(item: Signal) {
    const { baseUrl, model } = this.config;
    const input = item.title?.trim() || item.sourceProductId;
    const supportsDimensions = /^text-embedding-3/i.test(model) || this.config.extraConfig.supportsDimensions === true;
    const url = endpoint(baseUrl, '/v1/embeddings');
    let res: Record<string, unknown>;
    try {
      res = object(await this.request(url, supportsDimensions ? { model, input, dimensions: 768 } : { model, input }));
    } catch (e) {
      if (supportsDimensions && e instanceof ProviderError && e.kind === 'validation') {
        res = object(await this.request(url, { model, input }));
      } else {
        console.warn('[embed-error]', model, e instanceof ProviderError ? e.kind : 'invalid_response');
        throw e;
      }
    }
    const raw = list(object(list(res.data)[0]).embedding);
    if (raw.length < 64 || !raw.every(v => typeof v === 'number' && Number.isFinite(v))) {
      console.warn('[embed-error]', model, 'bad_vector_len_' + raw.length);
      throw new ProviderError('invalid_response');
    }
    return fitTo768(raw as number[]);
  }
  protected probe() { return this.request(endpoint(this.config.baseUrl, '/v1/models')); }
  protected async probePaid() {
    return this.request(endpoint(this.config.baseUrl, '/v1/embeddings'), {
      model: this.config.model, input: 'ping',
    });
  }
}

type ImageRequest = { prompt: string; cutout: string; slot: string; siteCode?: SiteCode };
export interface ImageRetryOptions {
  // 一次 edit/generate 链条最多 2 次尝试（含 validation 回退的文生图）。
  attempts?: number;
  // 429 退避毫秒数，测试可传 0 缩短。
  delayMs?: number;
}
type AttemptBudget = { left: number };
export class ImageGenProvider extends Client<ImageRequest, string> {
  private reference?: { url: string; file: Blob; filename: string };
  private readonly attempts: number;
  private readonly delayMs: number;
  constructor(config: ProviderConfig, private readonly assets = new GeneratedAssets(), options: ImageRetryOptions = {}) {
    super(config);
    const attempts = Number(options.attempts);
    const delayMs = Number(options.delayMs);
    this.attempts = Number.isInteger(attempts) && attempts >= 1 && attempts <= 2 ? attempts : 2;
    this.delayMs = Number.isFinite(delayMs) && delayMs >= 0 ? delayMs : 250;
  }
  // 只有 429 限流自动重试，其它失败（鉴权、参数、上游、超时）一律直接抛出。
  private async limited<T>(budget: AttemptBudget, run: () => Promise<T>): Promise<T> {
    for (;;) {
      budget.left -= 1;
      try { return await run(); }
      catch (error) {
        if (error instanceof ProviderError && error.kind === 'rate_limit' && budget.left > 0) {
          if (this.delayMs > 0) await new Promise(resolve => setTimeout(resolve, this.delayMs));
          continue;
        }
        throw error;
      }
    }
  }
  // http(s) references keep the original remote download + 1024px normalization;
  // local /api/assets references are read straight from GeneratedAssets (validated filename,
  // no path traversal, no extra HTTP request) and passed to the edits endpoint as a Blob.
  private async loadReference(cutout: string) {
    if (this.reference?.url === cutout) return this.reference;
    let bytes: Buffer;
    let type = 'image/png';
    if (cutout.startsWith('/api/assets/')) {
      const filename = cutout.slice('/api/assets/'.length);
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,80}\.(png|jpe?g|webp)$/.test(filename) || /^(con|prn|aux|nul|com\d|lpt\d)\./i.test(filename)) {
        throw new ProviderError('config');
      }
      const local = await this.assets.read(filename).catch(() => undefined);
      if (!local) throw new ProviderError('config');
      bytes = local.bytes;
      type = local.type;
    } else if (hasHttpUrl(cutout)) {
      bytes = await photo(await this.download(cutout), 1024, 1024, 'contain');
    } else {
      throw new ProviderError('config');
    }
    const extension = type === 'image/jpeg' ? 'jpg' : type === 'image/webp' ? 'webp' : 'png';
    const file = new Blob([new Uint8Array(bytes)], { type });
    this.reference = { url: cutout, file, filename: 'source.' + extension };
    return this.reference;
  }
  async edit({ prompt, cutout, slot, siteCode }: ImageRequest) {
    if (!this.config.enabled || this.config.mode !== 'live'
      || !(hasHttpUrl(cutout) || cutout.startsWith('/api/assets/'))) throw new ProviderError('config');
    const reference = await this.loadReference(cutout);
    const budget: AttemptBudget = { left: this.attempts };
    return this.limited(budget, async () => {
      const form = new FormData();
      form.set('model', this.config.model);
      form.set('image', reference.file, reference.filename);
      form.set('prompt', 'Keep the exact product, quantity, colors and shape. Do not invent specifications or accessories. ' + prompt);
      form.set('size', '1024x1024');
      try {
        return await this.save(object(await this.request(endpoint(this.config.baseUrl, '/v1/images/edits'), form)), slot);
      } catch (error) {
        // 部分生图模型（如 agnes-image-2.5-flash）只开放文生图：/v1/images/edits 返回 400
        // “Use /v1/images/generations”。同一付费槽位内改用文生图，参考图以链接写进提示词，
        // 这次回退计入 2 次尝试上限；鉴权、限流、超时等其它失败不在此重试。
        if (!(error instanceof ProviderError) || error.kind !== 'validation') throw error;
        return this.generate({ prompt, cutout, slot, siteCode }, budget);
      }
    });
  }
  placeholder(cutout: string, slot: string) {
    const id = cutout.match(/^\/api\/mock-assets\/(vn-[0-7])\.svg$/)?.[1] ?? 'vn-0';
    return '/api/mock-assets/' + id + '-' + slot + '.svg';
  }
  protected mock({ cutout, slot }: ImageRequest) { return this.placeholder(cutout, slot); }
  protected async live(input: ImageRequest) { return this.generate(input); }
  private async generate(input: ImageRequest, budget: AttemptBudget = { left: this.attempts }) {
    const { baseUrl, model } = this.config;
    const { prompt, cutout, slot, siteCode = 'VN' } = input;
    const site = getSiteConfig(siteCode);
    const prefix = site.code === 'VN' ? 'Ảnh gốc: ' : 'Reference image (' + site.locale + '): ';
    return this.limited(budget, async () => {
      const res = object(await this.request(endpoint(baseUrl, '/v1/images/generations'), {
        model, prompt: prompt + '\n' + prefix + cutout, n: 1, size: '1024x1024',
      }));
      return this.save(res, slot);
    });
  }
  private async save(res: Record<string, unknown>, slot: string) {
    const image = object(list(res.data)[0]);
    if (image.b64_json) {
      const base64 = required(image.b64_json);
      const bytes = Buffer.from(base64, 'base64');
      const encoded = bytes.toString('base64');
      if (encoded !== base64 && encoded.replace(/=+$/, '') !== base64) throw new ProviderError('invalid_response');
      return this.assets.save(bytes, slot);
    }
    return this.assets.save(await this.download(required(image.url)), slot);
  }
  protected probe() { return this.request(endpoint(this.config.baseUrl, '/v1/models')); }
  protected async probePaid() {
    const res = object(await this.request(endpoint(this.config.baseUrl, '/v1/images/generations'), {
      model: this.config.model, prompt: 'probe', n: 1, size: '512x512',
    }));
    return list(res.data);
  }
}

export class MattingProvider extends Client<Signal, string> {
  protected mock(item: Signal) { return /^\/api\/mock-assets\/[\w-]+\.svg$/.test(item.coverUrl) ? item.coverUrl : '/api/mock-assets/vn-0.svg'; }
  protected async live(item: Signal) {
    const result = object(await this.request(this.config.baseUrl, { image_url: item.coverUrl, model: this.config.model }));
    return required(result.url ?? result.image_url);
  }
  protected async probe() {
    if (!this.config.baseUrl) throw new ProviderError('config');
    await validateOutboundUrl(this.config.baseUrl, true).catch(() => { throw new ProviderError('config'); });
    this.key();
    return { verified: 'config' };
  }
  protected probePaid() {
    return this.request(this.config.baseUrl, { image_url: 'https://example.org/source.png', model: this.config.model });
  }
}
