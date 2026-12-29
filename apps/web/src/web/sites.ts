import type { Site } from './types.js';

// Keep the five supported sites available when the catalogue cannot be reached.
export const fallbackSites: Site[] = [
  { code: 'VN', name: '越南站', currency: 'VND', currencyName: '越南盾', symbol: '₫', decimals: 0, locale: 'vi', languageName: '越南语', enabled: true,
    complianceHints: ['请用越南语标明品名、规格和产地', '带电、液体或含磁铁的商品请先确认运输方式'] },
  { code: 'TH', name: '泰国站', currency: 'THB', currencyName: '泰铢', symbol: '฿', decimals: 2, locale: 'th', languageName: '泰语', enabled: true,
    complianceHints: ['请先核对商品是否需要备案', '请在泰语标签上标明进口商信息'] },
  { code: 'MY', name: '马来西亚站', currency: 'MYR', currencyName: '马来西亚林吉特', symbol: 'RM', decimals: 2, locale: 'ms', languageName: '马来语', enabled: true,
    complianceHints: ['请先核对清真认证和化妆品备案要求', '请用马来语标明品名和进口商'] },
  { code: 'PH', name: '菲律宾站', currency: 'PHP', currencyName: '菲律宾比索', symbol: '₱', decimals: 2, locale: 'en-PH', languageName: '菲律宾英语', enabled: true,
    complianceHints: ['请先核对商品注册和备案要求', '带电或液体商品请先确认运输方式'] },
  { code: 'SG', name: '新加坡站', currency: 'SGD', currencyName: '新加坡元', symbol: 'S$', decimals: 2, locale: 'en-SG', languageName: '新加坡英语', enabled: true,
    complianceHints: ['请先核对商品安全标识要求', '请用英语标明品名、规格和进口商'] },
];

export function enabledSites(catalog: Site[] | undefined): Site[] {
  if (!Array.isArray(catalog)) return fallbackSites;
  const sites: Site[] = [];
  for (const defaults of fallbackSites) {
    const site = catalog.find(item => item?.code === defaults.code);
    if (site?.enabled !== true) continue;
    const label = (value: string, fallback: string) =>
      typeof value === 'string' && /^[\u3400-\u9fff]{2,16}$/.test(value) ? value : fallback;
    const hints = Array.isArray(site.complianceHints)
      ? site.complianceHints.filter((hint) => typeof hint === 'string' && hint.trim()) : [];
    sites.push({
      ...defaults, name: label(site.name, defaults.name),
      currencyName: label(site.currencyName, defaults.currencyName),
      languageName: label(site.languageName, defaults.languageName),
      complianceHints: hints.length ? hints : defaults.complianceHints,
    });
  }
  return sites;
}

export const siteInfo = (code: string) => fallbackSites.find(site => site.code === code) ?? fallbackSites[0]!;
export const currencyInfo = (currency: string) => fallbackSites.find(site => site.currency === currency);
