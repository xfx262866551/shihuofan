import { asArray, asBool, asString, firstDefined, isRecord, pick, pickBool, pickNum, pickStr, providerCategoryOrder, displayText } from '../../format.js';
import type { HealthInfo, ProviderView } from '../../types.js';

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------

export const normalizeHealth = (raw: unknown): HealthInfo => {
  const obj = isRecord(raw) ? raw : {};
  let db = '';
  const dbRaw = pick(obj, 'db', 'database');
  if (isRecord(dbRaw)) {
    db = asString(pick(dbRaw, 'status', 'state', 'driver', 'ok', 'message'));
  } else {
    db = asString(dbRaw);
  }
  return {
    ok: asBool(pick(obj, 'ok')) ?? true,
    service: asString(pick(obj, 'service', 'name'), 'selection-api'),
    site: asString(pick(obj, 'site', 'siteCode', 'site_code'), 'VN'),
    currency: asString(pick(obj, 'currency'), 'VND'),
    locale: asString(pick(obj, 'locale'), 'vi'),
    mode: asString(pick(obj, 'mode'), 'mock').toLowerCase(),
    db,
    raw,
  };
};

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------

const serviceNames: Record<string, string> = {
  selection_fastmoss: '热卖榜单 · FastMoss', selection_echotik: '热卖榜单 · EchoTik',
  sourcing_1688_official: '1688 官方找货', '1688_official_ak': '1688 官方找货',
  sourcing_tmapi: '1688 第三方比价', sourcing_apify: '1688 找货 · Apify',
  llm_primary: '本地语言文案', vision_review: '商品图片预审', embedding_image: '相似商品比对',
  image_gen: '商品套图', image_matting: '商品抠图', fx_auto: '实时汇率',
  feishu_webhook: '飞书消息', tiktok_vn_shop: '越南店铺授权',
};

export const normalizeProvider = (raw: unknown): ProviderView => {
  const obj = isRecord(raw) ? raw : {};
  const serviceId = pickStr(obj, 'id', 'providerId', 'key');
  const modeRaw = asString(pick(obj, 'mode'), 'mock').toLowerCase();
  const apiKeyMask = asString(pick(obj, 'apiKeyMask', 'api_key_mask', 'keyMask', 'key_mask', 'mask'));
  const hasApiKey = pickBool(obj, 'hasApiKey', 'has_api_key', 'apiKeyConfigured', 'api_key_configured') ?? Boolean(apiKeyMask);
  const lastTestStatus = asString(pick(obj, 'lastTestStatus', 'last_test_status', 'testStatus', 'test_status'), 'untested').toLowerCase();
  return {
    id: asString(pick(obj, 'id', 'providerId', 'provider_id', 'key')),
    category: asString(pick(obj, 'category', 'type', 'group'), 'other').toLowerCase(),
    label: Object.hasOwn(serviceNames, serviceId) ? serviceNames[serviceId]! :
      displayText(pickStr(obj, 'label', 'name'), '其他选品服务'),
    protocol: asString(pick(obj, 'protocol', 'adapter', 'driver')),
    billable: pickBool(obj, 'billable', 'supportsPaidProbe', 'isBillable'),
    enabled: pickBool(obj, 'enabled', 'isEnabled', 'is_enabled', 'active') ?? false,
    mode: /live|real|prod/.test(modeRaw) ? 'live' : 'mock',
    priority: pickNum(obj, 'priority', 'order', 'weight') ?? 100,
    baseUrl: asString(pick(obj, 'baseUrl', 'base_url', 'endpoint', 'url')),
    model: asString(pick(obj, 'model', 'modelName', 'model_name')),
    hasApiKey,
    apiKeyMask,
    extraConfig: pick(obj, 'extraConfig', 'extra_config', 'config'),
    lastTestStatus,
    lastTestLatencyMs: pickNum(obj, 'lastTestLatencyMs', 'last_test_latency_ms', 'latencyMs'),
    lastTestMessage: asString(pick(obj, 'lastTestMessage', 'last_test_message', 'testMessage')),
    lastTestedAt: asString(pick(obj, 'lastTestedAt', 'last_tested_at', 'testedAt')),
    updatedAt: asString(pick(obj, 'updatedAt', 'updated_at')),
  };
};

export const normalizeProviderList = (json: unknown): { items: ProviderView[]; masterKeyConfigured: boolean } => {
  const root = isRecord(json) ? json : {};
  const rawItems = Array.isArray(json) ? json : asArray(firstDefined(pick(root, 'items'), pick(root, 'providers')));
  const items = rawItems.filter(isRecord).map(normalizeProvider).sort((a, b) => {
    const catDiff = providerCategoryOrder(a.category) - providerCategoryOrder(b.category);
    if (catDiff !== 0) return catDiff;
    if (a.priority !== b.priority) return a.priority - b.priority;
    return a.label.localeCompare(b.label, 'zh-CN');
  });
  const masterKeyConfigured = pickBool(root, 'masterKeyConfigured', 'master_key_configured') ?? false;
  return { items, masterKeyConfigured };
};
