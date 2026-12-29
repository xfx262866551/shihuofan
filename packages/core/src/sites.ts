export type SiteCode = 'VN' | 'TH' | 'MY' | 'PH' | 'SG' | 'ID';
export type EnabledSiteCode = 'VN' | 'TH' | 'MY' | 'PH' | 'SG';
export type WeightRounding = 'none' | 'ceil_100g' | 'ceil_500g';

export interface SiteConfig {
  code: SiteCode;
  name: string;
  currency: string;
  currencyName: string;
  symbol: string;
  decimals: number;
  locale: string;
  languageName: string;
  promptLanguage: string;
  timezone: string;
  enabled: boolean;
  defaultShipping: { volumetricDivisor: number; weightRounding: WeightRounding };
  complianceHints: string[];
}

const defaultShipping = { volumetricDivisor: 5000, weightRounding: 'ceil_100g' as const };

export const SEA_SITES: Record<SiteCode, SiteConfig> = {
  VN: {
    code: 'VN', name: '越南站', currency: 'VND', currencyName: '越南盾', symbol: '₫', decimals: 0,
    locale: 'vi', languageName: '越南语', promptLanguage: 'Vietnamese', timezone: 'Asia/Ho_Chi_Minh',
    enabled: true, defaultShipping: { ...defaultShipping },
    complianceHints: ['越南语标签需完整标注品名、规格与产地', '带电、液体与磁性货物需走特货通道'],
  },
  TH: {
    code: 'TH', name: '泰国站', currency: 'THB', currencyName: '泰铢', symbol: '฿', decimals: 2,
    locale: 'th', languageName: '泰语', promptLanguage: 'Thai', timezone: 'Asia/Bangkok',
    enabled: true, defaultShipping: { ...defaultShipping },
    complianceHints: ['泰国 FDA 认证类目需提前备案', '泰语标签需标注进口商信息'],
  },
  MY: {
    code: 'MY', name: '马来西亚站', currency: 'MYR', currencyName: '马来西亚林吉特', symbol: 'RM', decimals: 2,
    locale: 'ms', languageName: '马来语', promptLanguage: 'Malay', timezone: 'Asia/Kuala_Lumpur',
    enabled: true, defaultShipping: { ...defaultShipping },
    complianceHints: ['马来西亚清真与 NPRA 化妆品备案需提前核实', '马来语标签需标注品名与进口商'],
  },
  PH: {
    code: 'PH', name: '菲律宾站', currency: 'PHP', currencyName: '菲律宾比索', symbol: '₱', decimals: 2,
    locale: 'en-PH', languageName: '菲律宾英语', promptLanguage: 'English (Philippines)', timezone: 'Asia/Manila',
    enabled: true, defaultShipping: { ...defaultShipping },
    complianceHints: ['菲律宾 FDA 注册类目需提前备案', '带电与液体货物需走特货通道'],
  },
  SG: {
    code: 'SG', name: '新加坡站', currency: 'SGD', currencyName: '新加坡元', symbol: 'S$', decimals: 2,
    locale: 'en-SG', languageName: '新加坡英语', promptLanguage: 'English (Singapore)', timezone: 'Asia/Singapore',
    enabled: true, defaultShipping: { ...defaultShipping },
    complianceHints: ['新加坡 HSA 与安全标识要求需提前核实', '英语标签需标注品名、规格与进口商'],
  },
  ID: {
    code: 'ID', name: '印尼站', currency: 'IDR', currencyName: '印尼盾', symbol: 'Rp', decimals: 0,
    locale: 'id', languageName: '印尼语', promptLanguage: 'Indonesian', timezone: 'Asia/Jakarta',
    enabled: false, defaultShipping: { ...defaultShipping },
    complianceHints: ['印尼站暂不启用，仅保留配置', '印尼语标签与 BPOM 备案需提前核实'],
  },
};

export const ENABLED_SITE_CODES: readonly EnabledSiteCode[] = ['VN', 'TH', 'MY', 'PH', 'SG'];
export const DEFAULT_SITE_CODE: EnabledSiteCode = 'VN';

export function isEnabledSite(code: string | null | undefined): code is EnabledSiteCode {
  return typeof code === 'string' && Object.hasOwn(SEA_SITES, code) && SEA_SITES[code as SiteCode].enabled;
}

export function getSiteConfig(code: string): SiteConfig {
  if (!Object.hasOwn(SEA_SITES, code)) throw new Error('未知站点：' + code);
  return SEA_SITES[code as SiteCode];
}

export function assertEnabledSite(code: string): SiteConfig {
  const site = getSiteConfig(code);
  if (!site.enabled) throw new Error('站点暂未启用：' + code);
  return site;
}
