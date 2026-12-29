export type PlatformCode = 'manual_export' | 'tiktok_shop' | 'mercadolibre';
export type SiteCode = 'TH' | 'VN' | 'MY' | 'PH' | 'SG' | 'ID' | 'MLM' | 'MLB' | 'MLC' | 'MCO' | 'MLA' | 'NA';

export interface AdapterCapabilities {
  readonly platform: PlatformCode;
  readonly contractVersion: 2;
  readonly supportsApiPublish: boolean;      // manual_export = false
  readonly supportsGlobalThenSitePublish: boolean; // TikTok 一品多发 = true
  readonly supportsImageUpload: boolean;     // 走平台换 uri 才为 true
  readonly supportsCategoryQuery: boolean;
  readonly supportsAttrSchemaQuery: boolean;
  readonly supportsListingCheck: boolean;
  readonly supportsPriceStockSync: boolean;
  readonly supportsUpdate: boolean;
  readonly supportsPause: boolean;
  readonly supportsOrderPull: boolean;       // Phase 2 才可能为 true
  readonly authMode: 'none' | 'oauth';       // manual_export = 'none'
  readonly requiredSiteScopes: SiteCode[];   // 由站点注册表与适配器实例决定
  readonly rateLimit: { perSitePerDay?: number; perSitePerSecond?: number };
  readonly maxAttempts: number;              // 由 publish_jobs.max_attempts 采用
}

export interface AdapterContext {
  shopAccountId: number;      // shop_accounts.id（授权账户 + 站点店铺）
  siteCodes: SiteCode[];
  idempotencyKey: string;     // 由 publish_jobs 生成，平台请求必须携带或落日志
  now: Date;
}

export type AdapterErrorClass =
  | 'auth'               // 401/403，令牌失效或未授权
  | 'rate_limit'         // 429，交给 BullMQ 限速/延迟
  | 'validation'         // 字段、类目、必填属性不合法
  | 'business_conflict'  // 重复发布、已下架、配额满、店铺状态不允许
  | 'platform_5xx'       // 平台内部错误，可重试
  | 'network'            // 超时、连接断开，可重试但需回查
  | 'unknown';

export interface AdapterError {
  class: AdapterErrorClass;
  code: string;            // 平台原始错误码
  message: string;
  retryable: boolean;      // 仅 rate_limit / platform_5xx / network 可为 true
  remoteTraceId?: string;
  details?: unknown;
}

export interface AuthGrant { shopAccountId: number; accessTokenRef: string; expiresAt: Date | null; scopes: SiteCode[]; }
export interface CategoryNode { categoryId: string; name: string; parentId: string | null; isLeaf: boolean; }
export interface AttrDef { key: string; label: string; required: boolean; valueType: 'text' | 'enum' | 'number' | 'bool' | 'image'; options?: string[]; }
export interface AttrSchema { categoryId: string; provisional: boolean; required: AttrDef[]; optional: AttrDef[]; }
export interface MediaBinary { mediaAssetId: number; filePath: string; mime: string; sha256: string; }
export interface UploadedImage { mediaAssetId: number; platformMediaUri: string | null; provisional: boolean; }
export interface ListingSkuDraft { skuCode: string; specSignature: string; price: number; currency: string; stock: number; imagePaths: string[]; }
export interface ListingDraft { globalProductId?: string; productId: number; evaluationId: number; siteCode: SiteCode; locale: string; title: string; description: string; categoryId: string; attributes: Record<string, unknown>; skus: ListingSkuDraft[]; weightKg: number; lengthCm: number; widthCm: number; heightCm: number; }
export interface ListingRef { listingId: number; siteCode: SiteCode; remoteGlobalId?: string | null; remoteSiteItemId?: string | null; }
export interface ListingPatch { title?: string; description?: string; attributes?: Record<string, unknown>; categoryId?: string; }
export interface PriceStockPatch { skus: Array<{ skuCode: string; price?: number; currency?: string; stock?: number }>; }

/** 分站结果：一个商品一次发布可能跨多站，每站单独成败 */
export interface SiteResult<T> { siteCode: SiteCode; ok: boolean; data?: T; error?: AdapterError; }
export interface PublishPayload {
  remoteGlobalId?: string;
  remoteSiteItemId?: string;
  mediaUris?: Record<string, string>;
}
export type PublishResult = SiteResult<PublishPayload>[];
export type SyncResult = SiteResult<{ remoteSiteItemId?: string }>;
export interface RemoteLookup { found: boolean; remoteGlobalId?: string; remoteSiteItemId?: string; status?: string; raw?: unknown; }

export interface ListingInput { siteCode: SiteCode; categoryId: string; price: number; currency: string; weightKg: number; lengthCm: number; widthCm: number; heightCm: number; orderChannel: 'self_operated' | 'creator'; }
export interface FeeLine { ruleId: number; ruleType: string; amountCny: number; currency: string; verifiedStatus: 'verified' | 'unverified'; }
export interface FeeBreakdown { lines: FeeLine[]; totalFeeCny: number; warnings: string[]; }
export interface ShopRef { shopAccountId: number; siteCode: SiteCode; }
export interface HealthStatus { ok: boolean; checkedAt: Date; error?: AdapterError; }
export interface Order { /* Phase 2 才定义具体字段 */ platformOrderId: string; siteCode: SiteCode; raw: unknown; }

export interface PlatformAdapter {
  /** 能力声明：核心层据此决定是否走某条路径（例如不支持 api 发布就走 ManualExport） */
  capabilities(): AdapterCapabilities;

  /** 授权与刷新：manual_export 返回本地伪凭据，不联网 */
  authorize(authCode: string, ctx: AdapterContext): Promise<AuthGrant>;
  refreshAuth(shop: ShopRef): Promise<AuthGrant>;

  /** 类目与必填属性 */
  queryCategories(ctx: AdapterContext, parentId?: string): Promise<CategoryNode[]>;
  queryRequiredAttributes(ctx: AdapterContext, categoryId: string): Promise<AttrSchema>;

  /** 传图换 uri：拿到 uri 才能发；manual_export 只落本地文件 */
  uploadImage(ctx: AdapterContext, media: MediaBinary): Promise<UploadedImage>;

  /** 发布：一品多发或单站发布由 capabilities 决定；返回分站结果 */
  publishProduct(ctx: AdapterContext, draft: ListingDraft): Promise<PublishResult>;
  updateListing(ctx: AdapterContext, ref: ListingRef, patch: ListingPatch): Promise<SyncResult>;
  pauseListing(ctx: AdapterContext, ref: ListingRef, reason: string): Promise<SyncResult>;
  syncPriceStock(ctx: AdapterContext, ref: ListingRef, patch: PriceStockPatch): Promise<SyncResult>;

  /** 费用计算：只读 fee_rules，不写库 */
  calcPlatformFees(ctx: AdapterContext, input: ListingInput): Promise<FeeBreakdown>;

  /** 健康检查：令牌与店铺状态 */
  healthCheck(shop: ShopRef): Promise<HealthStatus>;

  /** Phase 2 可选扩展：pull_orders 和幂等回查。 */
  pullOrders?(shop: ShopRef, since: Date): Promise<Order[]>;
  lookupByIdempotency?(ctx: AdapterContext, key: string): Promise<RemoteLookup>;
}
