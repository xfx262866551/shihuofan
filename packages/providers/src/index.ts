import { decimal, format, validateOutboundUrl, type PipelineServices } from '@selection/core';
import { Client, endpoint, object, ProviderError, type ProviderConfig } from './client.js';
import { FxProvider, SelectionProvider, SelectionProviders, SourcingProvider, SourcingProviders } from './commerce.js';
import { OpenAICompatLLMProvider, EmbeddingProvider, ImageGenProvider, MattingProvider, VisionReviewProvider } from './ai.js';
import { composeGridCollage, composeWhiteBgAndOverlay } from './image-compose.js';
import { GeneratedAssets } from './assets.js';
import { isDiskWatermarkError } from './disk.js';
export * from './assets.js';
export * from './disk.js';
export * from './fonts.js';
export * from './image-compose.js';
export * from './image-safety.js';
export * from './client.js';
export * from './commerce.js';
export * from './ai.js';

export class FeishuWebhookProvider extends Client<string, boolean> {
  readonly log: string[] = [];
  protected mock(message: string) { this.log.push(message); return true; }
  protected async live(message: string) {
    const key = this.key();
    const url = key.startsWith('https://open.feishu.cn/open-apis/bot/v2/hook/')
      ? key : endpoint(this.config.baseUrl, '/' + encodeURIComponent(key));
    const response = object(await this.request(url, { msg_type: 'text', content: { text: message } }, 'none'));
    if ((response.code ?? response.StatusCode) !== 0) throw new ProviderError('upstream');
    return true;
  }
  protected async probe() {
    const key = this.key();
    const url = key.startsWith('https://open.feishu.cn/open-apis/bot/v2/hook/')
      ? key : endpoint(this.config.baseUrl, '/' + encodeURIComponent(key));
    if (!/^https:\/\//i.test(url)) throw new ProviderError('config');
    await validateOutboundUrl(url, true).catch(() => { throw new ProviderError('config'); });
    return { verified: 'config' };
  }
  protected probePaid() { return this.live('VN 选品服务连接测试'); }
}
export class TikTokVnPlaceholderProvider extends Client<void, string> {
  protected mock() { return '需开店授权'; }
  protected async live() { return this.mock(); }
  protected async probe() { return this.mock(); }
}

export function registry(configs: ProviderConfig[], assets?: GeneratedAssets, formal = false) {
  const get = (id: string) => {
    const config = configs.find(c => c.id === id);
    if (!config) throw new ProviderError('config');
    return config;
  };
  const selection = ['selection_fastmoss', 'selection_echotik'].map(id => new SelectionProvider(get(id)));
  const sourcing = ['sourcing_1688_official', 'sourcing_tmapi', 'sourcing_apify'].map(id => new SourcingProvider(get(id)));
  const signals = new SelectionProviders(selection.filter(c => !formal || c.config.mode === 'live'));
  const quotes = new SourcingProviders(sourcing.filter(c => !formal || c.config.mode === 'live'));
  const llm = new OpenAICompatLLMProvider(get('llm_primary'));
  const generated = assets ?? new GeneratedAssets();
  const vision = new VisionReviewProvider(get('vision_review'), generated);
  const embedding = new EmbeddingProvider(get('embedding_image'));
  const matting = new MattingProvider(get('image_matting'));
  const image = new ImageGenProvider(get('image_gen'), generated);
  const fx = new FxProvider(get('fx_auto'));
  const feishu = new FeishuWebhookProvider(get('feishu_webhook'));
  const shop = new TikTokVnPlaceholderProvider(get('tiktok_vn_shop'));
  const clients = [...selection, ...sourcing, llm, vision, embedding, matting, image, fx, feishu, shop];
  const brands = vision.config.extraConfig.brandBlacklist;
  const prices = { embedding_image: '0.01', vision_review: '0.03', llm_primary: '0.05',
    image_matting: '0.05', image_gen: '0.10' };
  const services: PipelineServices = {
    formal,
    fingerprint: formal ? item => embedding.fingerprint(item) : undefined,
    live: {
      sourcing: sourcing.some(p => p.config.enabled && p.config.mode === 'live'),
      fx: fx.config.enabled && fx.config.mode === 'live',
      notify: feishu.config.enabled && feishu.config.mode === 'live',
    },
    signals: (limit, siteCode, keyword, page) => signals.call(limit, siteCode, keyword, page),
    supportsNativeKeywordSearch: () => signals.supportsNativeKeywordSearch(),
    embed: item => embedding.call(item),
    embeddingModel: formal ? 'pixels:128:v1' : embedding.config.mode + ':' + (embedding.config.model || 'image-768'),
    blacklist: Array.isArray(brands) ? brands.map(String) : ['Nike', 'Adidas', 'Disney', 'Gucci'],
    async review(item, onImageUnavailable) {
      if (formal && (vision.config.mode !== 'live' || !/^https:\/\//i.test(item.coverUrl))) throw new ProviderError('validation');
      return await vision.call({ item, onImageUnavailable }) === true;
    },
    reviewReason: () => vision.rejectReason,
    quotes: (item, siteCode) => quotes.call(item, siteCode),
    matchQuote: (item, quote) => quote.sandbox ? Promise.resolve(null) : llm.matchQuote(item, quote),
    fx: async siteCode => {
      if (formal && fx.config.mode !== 'live') throw new ProviderError('config');
      return fx.call({ siteCode });
    },
    async copy(item, quote, siteCode) {
      if (formal && llm.config.mode !== 'live') throw new ProviderError('config');
      const result = await llm.call({ item, quote, siteCode });
      if (typeof result === 'boolean') throw new ProviderError('invalid_response');
      return result;
    },
    cutout: item => formal && (matting.config.mode !== 'live' || !matting.config.enabled)
      ? Promise.resolve(item.coverUrl) : matting.call(item),
    image: (prompt, cutout, slot, siteCode, referenceUrl) => formal
      ? image.edit({ prompt, cutout: referenceUrl?.trim() || cutout, slot, siteCode })
      : image.call({ prompt, cutout, slot, siteCode }),
    generatedImageQa: (images, options) => vision.generatedImageQa(images, options),
    // Live generation failures must never silently downgrade to a mock illustration (INV-L4A-2).
    imageFallback: !formal && image.config.mode === 'mock'
      ? (cutout, slot) => image.placeholder(cutout, slot) : undefined,
    async composeMedia(storageUrl, overlay) {
      try {
        if (!storageUrl.startsWith('/api/assets/')) return undefined;
        const file = await generated.read(storageUrl.slice('/api/assets/'.length));
        if (!file) return undefined;
        const composed = await composeWhiteBgAndOverlay(file.bytes, overlay);
        return await generated.save(composed, 'composed_main');
      } catch (error) {
        if (isDiskWatermarkError(error)) throw error;
        return undefined;
      }
    },
    // 四宫格拼图只是额外复核资产，不改 6 图计数；任一输入不是本地资产就跳过。
    async composeGrid(storageUrls) {
      try {
        const tiles: Buffer[] = [];
        for (const storageUrl of storageUrls.slice(0, 4)) {
          if (!storageUrl.startsWith('/api/assets/')) return undefined;
          const file = await generated.read(storageUrl.slice('/api/assets/'.length));
          if (!file) return undefined;
          tiles.push(file.bytes);
        }
        if (tiles.length !== 4) return undefined;
        return await generated.save(await composeGridCollage(tiles), 'review_grid');
      } catch (error) {
        if (isDiskWatermarkError(error)) throw error;
        return undefined;
      }
    },
    notify: text => feishu.config.enabled ? feishu.call(text) : Promise.resolve(false),
    costs: Object.fromEntries(Object.entries(prices).map(([id, price]) => [
      id, format(decimal(String(get(id).extraConfig.unitCostCny ?? price), 6), 6),
    ])),
  };
  return { services, clients, feishu };
}
