import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';

export class OutboundUrlError extends Error {
  constructor() { super('服务商地址必须使用可解析的公网 HTTPS 域名和 443 端口'); }
}

const special = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.31.196.0', 24], ['192.52.193.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['192.175.48.0', 24], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 3], ['168.63.129.16', 32],
] as const) special.addSubnet(address, prefix);
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
for (const [address, prefix] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20], ['2620:4f:8000::', 48],
] as const) special.addSubnet(address, prefix, 'ipv6');

function isPublic(address: string) {
  switch (isIP(address)) {
    case 4: return !special.check(address);
    case 6: return globalV6.check(address, 'ipv6') && !special.check(address, 'ipv6');
    default: return false;
  }
}

// Cloud metadata endpoints stay blocked even for operator-approved origins.
const metadata4 = new BlockList();
for (const [address, prefix] of [['169.254.0.0', 16], ['0.0.0.0', 32]] as const) metadata4.addSubnet(address, prefix);
const metadata6 = new BlockList();
for (const [address, prefix] of [['fe80::', 10], ['::', 128], ['fd00:ec2::254', 128]] as const) metadata6.addSubnet(address, prefix, 'ipv6');

const bareHost = (host: string) => host.replace(/^\[|\]$/g, '');

function isMetadataAddress(address: string) {
  const bare = bareHost(address);
  const family = isIP(bare);
  if (family === 4) return metadata4.check(bare);
  if (family === 6) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(bare);
    if (mapped && isIP(mapped[1]!) === 4) return metadata4.check(mapped[1]!);
    return metadata6.check(bare, 'ipv6');
  }
  return false;
}

function normalizeOrigin(url: URL) {
  const port = url.port || (url.protocol === 'http:' ? '80' : '443');
  return `${url.protocol}//${url.hostname.toLowerCase()}:${port}`;
}

// Operator-approved origins come only from the environment. Anything that is not an exact
// http(s) origin (no credentials, query, fragment or non-root path) is ignored.
function trustedOrigins() {
  const origins = new Set<string>();
  const raw = process.env.TRUSTED_PROVIDER_ORIGINS;
  if (!raw) return origins;
  for (const entry of raw.split(',')) {
    const value = entry.trim();
    if (!value || /[\s\\#?]/.test(value)) continue;
    const url = URL.parse(value);
    if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) continue;
    if (url.username || url.password || url.search || url.hash || !url.hostname) continue;
    if (url.pathname !== '/' && url.pathname !== '') continue;
    if (isMetadataAddress(url.hostname)) continue;
    origins.add(normalizeOrigin(url));
  }
  return origins;
}

export interface OutboundUrlOptions {
  // Media fetches must never inherit the operator D27 allowlist.
  trustedOrigins?: boolean;
}

export function parseOutboundUrl(raw: string, allowQuery = false, options: OutboundUrlOptions = {}) {
  const url = URL.parse(raw);
  if (!url || /[\s\\#]/.test(raw) || (!allowQuery && raw.includes('?')) || url.username || url.password) {
    throw new OutboundUrlError();
  }
  if (options.trustedOrigins !== false && trustedOrigins().has(normalizeOrigin(url))) {
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !/^https?:\/\/[^/]/i.test(raw)
      || !url.hostname || url.hostname.length > 253 || isMetadataAddress(url.hostname)) {
      throw new OutboundUrlError();
    }
    return url;
  }
  if (!/^https:\/\/[^/]/i.test(raw)
    || url.protocol !== 'https:' || url.port
    || isIP(url.hostname) || url.hostname.length > 253 || !url.hostname.includes('.')
    || /(?:^|\.)(?:localhost|local|internal|home\.arpa)$/.test(url.hostname)
    || !url.hostname.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) {
    throw new OutboundUrlError();
  }
  return url;
}

export function parsePublicOutboundUrl(raw: string, allowQuery = false) {
  return parseOutboundUrl(raw, allowQuery, { trustedOrigins: false });
}

// Node 24 fetch dispatcher. Connect to the validated IP without another DNS lookup.
// Preserve the original host for HTTP, TLS SNI and certificate verification.
interface FetchHandler {
  onConnect(abort: (err?: Error) => void): void;
  onHeaders(status: number, headers: Buffer[], resume: () => void, message?: string): boolean;
  onData(chunk: Buffer): boolean;
  onComplete(trailers: Buffer[]): void;
  onError(error: Error): void;
}
export function pinnedDispatcher(url: URL, address: string) {
  const secure = url.protocol === 'https:';
  const port = Number(url.port) || (secure ? 443 : 80);
  const hostname = bareHost(address);
  // No SNI for plain HTTP or when the origin itself is an IP literal.
  const servername = secure && !isIP(bareHost(url.hostname)) ? url.hostname : undefined;
  return {
    dispatch(options: { method: string; headers: Record<string, string>; body?: AsyncIterable<Uint8Array> },
      handler: FetchHandler) {
      const requestOptions: https.RequestOptions = {
        hostname, port, agent: false,
        method: options.method, path: url.pathname + url.search, headers: { ...options.headers, host: url.host },
        ...(servername ? { servername } : {}),
        ...(secure ? { rejectUnauthorized: true } : {}),
      };
      const onResponse = (res: http.IncomingMessage) => {
        res.on('error', error => handler.onError(error));
        const headers = res.rawHeaders.map(h => Buffer.from(h, 'latin1'));
        if (!handler.onHeaders(res.statusCode!, headers, () => res.resume(), res.statusMessage)) res.pause();
        res.on('data', (chunk: Buffer) => { if (!handler.onData(chunk)) res.pause(); });
        res.on('end', () => handler.onComplete([]));
      };
      const req = secure ? https.request(requestOptions, onResponse) : http.request(requestOptions, onResponse);
      req.on('error', error => handler.onError(error));
      handler.onConnect(error => req.destroy(error));
      async function send() {
        if (options.body) for await (const chunk of options.body) req.write(chunk);
        req.end();
      }
      void send().catch(error => req.destroy(error));
      return true;
    },
  };
}

export const maxResponseBytes = 2 * 1024 * 1024;
export const maxImageBytes = 10 * 1024 * 1024;
export async function readBoundedBody(res: Response, limit = maxResponseBytes) {
  const reader = res.body?.getReader();
  if (!reader) throw new RangeError('响应体缺失或超限');
  const bytes = Buffer.allocUnsafe(limit);
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > limit) {
        await reader.cancel().catch(() => {});
        throw new RangeError('响应体缺失或超限');
      }
      bytes.set(value, size);
      size += value.byteLength;
    }
    return bytes.subarray(0, size);
  } finally { reader.releaseLock(); }
}

const cgnat = new BlockList();
cgnat.addSubnet('100.64.0.0', 10);

const dohCache = new Map<string, { address: string; expiresAt: number }>();
const DOH_PROVIDERS = [
  { url: 'https://cloudflare-dns.com/dns-query', ip: '1.1.1.1' },
  { url: 'https://dns.alidns.com/resolve', ip: '223.5.5.5' },
];

async function queryDoh(host: string, provider: { url: string; ip: string }, signal: AbortSignal) {
  const url = new URL(provider.url);
  url.searchParams.set('name', host);
  url.searchParams.set('type', 'A');
  // Bootstrap via the resolver's own public address. Never resolve it through the TUN.
  const attempt = AbortSignal.any([signal, AbortSignal.timeout(3000)]);
  const init = { signal: attempt, redirect: 'error' as const, headers: { Accept: 'application/dns-json' },
    dispatcher: pinnedDispatcher(url, provider.ip) };
  const response = await fetch(url, init);
  if (!response.ok) {
    await response.body?.cancel();
    throw new OutboundUrlError();
  }
  const data = JSON.parse((await readBoundedBody(response)).toString('utf8'));
  if (data?.Status !== 0 || data.TC || !Array.isArray(data.Answer)) throw new OutboundUrlError();
  if (data.Question !== undefined) {
    const questions = Array.isArray(data.Question) ? data.Question : [data.Question];
    const question = questions[0];
    if (questions.length !== 1 || question?.type !== 1 ||
      typeof question.name !== 'string' ||
      question.name.toLowerCase().replace(/\.$/, '') !== host) throw new OutboundUrlError();
  }
  let address: string | undefined;
  for (const answer of data.Answer) {
    if (typeof answer?.data !== 'string') throw new OutboundUrlError();
    if (answer.type === 5) {
      const alias = answer.data.replace(/\.$/, '');
      if (!/^[a-z0-9.-]+$/i.test(alias)) throw new OutboundUrlError();
      parseOutboundUrl('https://' + alias);
      continue;
    }
    if (answer.type !== 1 || isIP(answer.data) !== 4 || !isPublic(answer.data)) throw new OutboundUrlError();
    address ??= answer.data;
  }
  if (!address) throw new OutboundUrlError();
  return address;
}

async function resolvePublicA(host: string, signal: AbortSignal) {
  const cached = dohCache.get(host);
  if (cached && cached.expiresAt > Date.now() && isPublic(cached.address)) return cached.address;
  for (const provider of DOH_PROVIDERS) {
    try {
      const address = await queryDoh(host, provider, signal);
      dohCache.set(host, { address, expiresAt: Date.now() + 5 * 60_000 });
      return address;
    } catch {
      signal.throwIfAborted();
    }
  }
  throw new OutboundUrlError();
}

export async function validateOutboundUrl(raw: string, allowQuery = false,
  signal = AbortSignal.timeout(15000), options: OutboundUrlOptions = {}) {
  const url = parseOutboundUrl(raw, allowQuery, options);
  const trusted = options.trustedOrigins !== false && trustedOrigins().has(normalizeOrigin(url));
  signal.throwIfAborted();
  // Approved IP origins connect directly; metadata ranges stay blocked.
  if (trusted && isIP(bareHost(url.hostname))) {
    const literal = bareHost(url.hostname);
    if (isMetadataAddress(literal)) throw new OutboundUrlError();
    return { url, address: literal };
  }
  let abort: () => void;
  const aborted = new Promise<never>((_, reject) => {
    abort = () => reject(new OutboundUrlError());
    signal.addEventListener('abort', abort, { once: true });
  });
  const answers = await Promise.race([dns.lookup(url.hostname, { all: true }), aborted])
    .catch(() => []).finally(() => signal.removeEventListener('abort', abort));
  if (!answers.length) throw new OutboundUrlError();
  if (trusted) {
    // Approved domain origins may resolve to private or docker-internal addresses.
    if (answers.some(a => isMetadataAddress(a.address))) throw new OutboundUrlError();
    return { url, address: answers.find(a => a.family === 4)?.address ?? answers[0]!.address };
  }
  if (process.env.OUTBOUND_DOH_FALLBACK === 'true' &&
    answers.every(a => a.family === 4 && isIP(a.address) === 4 && cgnat.check(a.address))) {
    try { return { url, address: await resolvePublicA(url.hostname, signal) }; }
    catch { throw new OutboundUrlError(); }
  }
  if (answers.some(a => !isPublic(a.address))) throw new OutboundUrlError();
  return { url, address: answers.find(a => a.family === 4)?.address ?? answers[0]!.address };
}

export function validatePublicOutboundUrl(raw: string, allowQuery = false,
  signal = AbortSignal.timeout(15000)) {
  return validateOutboundUrl(raw, allowQuery, signal, { trustedOrigins: false });
}
