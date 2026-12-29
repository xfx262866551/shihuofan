import { maxImageBytes, pinnedDispatcher, readBoundedBody, validateOutboundUrl, validatePublicOutboundUrl } from '@selection/core';
import { isDiskWatermarkError } from './disk.js';
import { inspectRaster } from './image-safety.js';

export interface ProviderConfig {
  id: string;
  priority: number;
  mode: 'mock' | 'live';
  enabled: boolean;
  baseUrl: string;
  model: string;
  extraConfig: Record<string, unknown>;
  secret(): string;
}
export interface ProviderTestOptions {
  confirmPaidProbe?: boolean;
}
export interface ProviderTest {
  ok: boolean;
  mode: ProviderConfig['mode'];
  latencyMs: number;
  message: string;
  probeMode: 'non_billable' | 'paid';
  billable: boolean;
  failureKind?: Failure;
}
export interface Provider<I, O> {
  call(input: I): Promise<O>;
  test(options?: ProviderTestOptions): Promise<ProviderTest>;
}

type Auth = 'bearer' | 'apikey' | 'basic' | 'none';
export const basicFormatHint = 'EchoTik 密钥格式应为 username:password';
type Failure = 'disabled' | 'config' | 'auth' | 'rate_limit' | 'network' | 'timeout' | 'upstream' | 'invalid_response' | 'validation';
const failureMessages: Record<Failure, string> = {
  disabled: '连接失败：渠道未启用',
  config: '连接失败：地址或配置无效',
  auth: '连接失败：密钥或授权无效',
  rate_limit: '连接失败：请求过于频繁，请稍后重试',
  network: '连接失败：网络异常',
  timeout: '连接失败：请求超时',
  upstream: '连接失败：服务返回异常',
  invalid_response: '连接失败：返回数据格式异常',
  validation: '连接失败：请求参数被拒绝',
};
export class ProviderError extends Error {
  constructor(readonly kind: Failure, message: string = kind) { super(message); }
}
export type Json = Record<string, unknown>;
export function object(value: unknown): Json {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ProviderError('invalid_response');
  return value as Json;
}
export function required(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) throw new ProviderError('invalid_response');
  return value.trim();
}
export function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new ProviderError('invalid_response');
  return value;
}
export function endpoint(base: string, path = '') {
  const url = base.replace(/\/+$/, '');
  if (!path || url.endsWith(path)) return url;
  return url.endsWith('/v1') && path.startsWith('/v1/') ? url + path.slice(3) : url + path;
}

export abstract class Client<I, O> implements Provider<I, O> {
  constructor(readonly config: ProviderConfig) {}
  protected abstract mock(input: I): O;
  protected abstract live(input: I): Promise<O>;
  // Non-billable default probe: config/URL validation plus model-list/connectivity only.
  protected abstract probe(): Promise<unknown>;
  protected probePaid(): Promise<unknown> { return this.probe(); }
  protected key() {
    let key: string;
    try { key = this.config.secret(); } catch { throw new ProviderError('auth'); }
    if (!key) throw new ProviderError('auth');
    return key;
  }
  protected async request(url: string, body?: unknown, auth: Auth = 'bearer',
    extraHeaders: Record<string, string> = {}): Promise<unknown> {
    return this.send(url, body, auth, extraHeaders, (bytes, secrets) => {
      const data: unknown = JSON.parse(bytes.toString('utf8'));
      if (secrets.length) {
        const json = JSON.stringify(data);
        // Compare in the same escaped form even for passwords containing quotes or backslashes.
        if (secrets.some(s => json.includes(JSON.stringify(s).slice(1, -1)))) throw new ProviderError('invalid_response');
      }
      return data;
    });
  }
  protected async download(url: string) {
    const ms = Number(this.config.extraConfig.timeoutMs);
    const defaultMs = this.config.id === 'sourcing_apify' ? 90_000 : 45_000;
    return fetchPublicImage(url, Number.isInteger(ms) && ms > 0 && ms <= 120000 ? ms : defaultMs);
  }
  private async send<T>(url: string, body: unknown, auth: Auth,
    extraHeaders: Record<string, string>, decode: (bytes: Buffer, secrets: string[]) => T): Promise<T> {
    const headers: Record<string, string> = { Accept: 'application/json', ...extraHeaders };
    const token = auth === 'none' ? '' : this.key();
    const secrets = token ? [token] : [];
    if (auth === 'bearer') headers.Authorization = 'Bearer ' + token;
    if (auth === 'apikey') headers.apikey = token;
    if (auth === 'basic' || (this.config.id === 'selection_echotik' && token.includes(':'))) {
      const raw = token.replace(/^(?:Basic\s+)+/i, '');
      const colon = raw.indexOf(':');
      if (colon < 0) throw new ProviderError('config', basicFormatHint);
      const encoded = Buffer.from(raw, 'utf8').toString('base64');
      const password = raw.slice(colon + 1);
      if (raw !== token) secrets.push(raw);
      secrets.push(encoded);
      if (password.length >= 6) secrets.push(password);
      if (auth === 'basic') headers.Authorization = 'Basic ' + encoded;
    }
    const ms = Number(this.config.extraConfig.timeoutMs);
    const defaultMs = this.config.id === 'sourcing_apify' ? 90_000 : 45_000;
    const signal = AbortSignal.timeout(Number.isInteger(ms) && ms > 0 && ms <= 120000 ? ms : defaultMs);
    const target = await validateOutboundUrl(url, true, signal).catch(() => {
      throw new ProviderError(signal.aborted ? 'timeout' : 'config');
    });
    const form = body instanceof URLSearchParams || body instanceof FormData;
    // fetch supplies the multipart boundary for uploaded reference images.
    if (body !== undefined && !(body instanceof FormData))
      headers['Content-Type'] = form ? 'application/x-www-form-urlencoded' : 'application/json';
    try {
      const init = { method: body === undefined ? 'GET' : 'POST', headers,
        redirect: 'error' as const, signal, body: form ? body : JSON.stringify(body),
        dispatcher: pinnedDispatcher(target.url, target.address) };
      const res = await fetch(target.url, init);
      if (!res.ok) {
        await res.body?.cancel();
        throw new ProviderError([401, 403].includes(res.status) ? 'auth' : res.status === 429 ? 'rate_limit'
          : res.status >= 500 ? 'upstream' : 'validation');
      }
      return decode(await readBoundedBody(res), secrets);
    } catch (e) {
      if (e instanceof ProviderError) throw new ProviderError(e.kind);
      throw new ProviderError(signal.aborted ? 'timeout' : e instanceof SyntaxError || e instanceof RangeError ? 'invalid_response' : 'network');
    }
  }
  async call(input: I) {
    if (!this.config.enabled) throw new ProviderError('disabled');
    try {
      return this.config.mode === 'mock' ? this.mock(input) : await this.live(input);
    } catch (e) {
      if (isDiskWatermarkError(e)) throw e;
      throw e instanceof ProviderError ? e : new ProviderError('invalid_response');
    }
  }
  async test(options: ProviderTestOptions = {}): Promise<ProviderTest> {
    const start = Date.now();
    const { mode, id } = this.config;
    let ok = false, message: string;
    let failureKind: Failure | undefined;
    const probeMode: 'non_billable' | 'paid' = id === 'tiktok_vn_shop' ? 'non_billable'
      : mode === 'live' && options.confirmPaidProbe === true ? 'paid' : 'non_billable';
    const billable = probeMode === 'paid';
    try {
      if (id === 'tiktok_vn_shop') message = '需开店授权';
      else {
        if (mode === 'live') await (probeMode === 'paid' ? this.probePaid() : this.probe());
        ok = true;
        message = mode === 'live' ? (probeMode === 'paid' ? '连接成功（付费探活）' : '连接成功') : '沙盒可用，无外部请求';
      }
    } catch (e) {
      const kind = e instanceof ProviderError ? e.kind : 'invalid_response';
      failureKind = kind;
      message = failureMessages[kind];
      if (id === 'selection_echotik' && e instanceof ProviderError) {
        if (kind === 'config' && e.message === basicFormatHint) message = basicFormatHint;
        if (kind === 'invalid_response') message = 'EchoTik 返回为空或接口路径不匹配，请核对商品列表路径';
      }
    }
    return { ok, mode, latencyMs: Date.now() - start, message, probeMode, billable,
      ...(failureKind ? { failureKind } : {}) };
  }
}

// Fetch an untrusted raster image from a strictly public HTTPS origin.
// D27 trusted origins, private IPs, redirects, SVG and >10MB bodies are always rejected.
export async function fetchPublicImage(url: string, timeoutMs = 45_000): Promise<Buffer> {
  const signal = AbortSignal.timeout(timeoutMs);
  let target: Awaited<ReturnType<typeof validatePublicOutboundUrl>>;
  try {
    if (/\.svg$/i.test(new URL(url).pathname)) throw new Error('svg');
    target = await validatePublicOutboundUrl(url, true, signal);
  } catch {
    throw new ProviderError(signal.aborted ? 'timeout' : 'config');
  }
  try {
    const init = {
      method: 'GET', headers: { Accept: 'image/png, image/jpeg, image/webp' },
      redirect: 'error' as const, signal, dispatcher: pinnedDispatcher(target.url, target.address),
    };
    const res = await fetch(target.url, init);
    if (!res.ok) {
      await res.body?.cancel();
      throw new ProviderError([401, 403].includes(res.status) ? 'auth' : res.status === 429 ? 'rate_limit'
        : res.status >= 500 ? 'upstream' : 'validation');
    }
    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    if (contentType.includes('svg')) {
      await res.body?.cancel();
      throw new ProviderError('validation');
    }
    const bytes = await readBoundedBody(res, maxImageBytes);
    await inspectRaster(bytes);
    return bytes;
  } catch (e) {
    if (e instanceof ProviderError) throw new ProviderError(e.kind);
    throw new ProviderError(signal.aborted ? 'timeout' : e instanceof RangeError ? 'invalid_response' : 'network');
  }
}

export async function fallback<I, O>(chain: Client<I, O>[], input: I): Promise<O> {
  let last = new ProviderError('disabled');
  let liveFailed = false;
  for (const client of chain.filter(p => p.config.enabled).sort((a, b) => a.config.priority - b.config.priority)) {
    // Once a live upstream fails, a configured mock provider must not silently fabricate data.
    if (liveFailed && client.config.mode === 'mock') continue;
    try { return await client.call(input); }
    catch (e) {
      if (e instanceof ProviderError) {
        console.warn('[provider-fallback]', client.config.id, e.kind);
        last = e;
        if (client.config.mode === 'live') liveFailed = true;
      } else throw e;
    }
  }
  throw last;
}
