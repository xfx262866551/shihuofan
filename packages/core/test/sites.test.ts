import { expect, test } from 'vitest';
import {
  DEFAULT_SITE_CODE, ENABLED_SITE_CODES, SEA_SITES, assertEnabledSite, getSiteConfig, isEnabledSite,
} from '../src/index.js';

test('站点注册表字段与启用状态完整', () => {
  expect(DEFAULT_SITE_CODE).toBe('VN');
  expect(ENABLED_SITE_CODES).toEqual(['VN', 'TH', 'MY', 'PH', 'SG']);
  const expected = [
    ['VN', '越南站', 'VND', '越南盾', '₫', 0, 'vi', 'Asia/Ho_Chi_Minh', true],
    ['TH', '泰国站', 'THB', '泰铢', '฿', 2, 'th', 'Asia/Bangkok', true],
    ['MY', '马来西亚站', 'MYR', '马来西亚林吉特', 'RM', 2, 'ms', 'Asia/Kuala_Lumpur', true],
    ['PH', '菲律宾站', 'PHP', '菲律宾比索', '₱', 2, 'en-PH', 'Asia/Manila', true],
    ['SG', '新加坡站', 'SGD', '新加坡元', 'S$', 2, 'en-SG', 'Asia/Singapore', true],
    ['ID', '印尼站', 'IDR', '印尼盾', 'Rp', 0, 'id', 'Asia/Jakarta', false],
  ] as const;
  expect(Object.keys(SEA_SITES).sort()).toEqual(['ID', 'MY', 'PH', 'SG', 'TH', 'VN']);
  for (const [code, name, currency, currencyName, symbol, decimals, locale, timezone, enabled] of expected) {
    expect(getSiteConfig(code)).toMatchObject({
      code, name, currency, currencyName, symbol, decimals, locale, timezone, enabled,
      defaultShipping: { volumetricDivisor: 5000, weightRounding: 'ceil_100g' },
      complianceHints: expect.any(Array),
    });
    expect(getSiteConfig(code).complianceHints.length).toBeGreaterThan(0);
    expect(isEnabledSite(code)).toBe(enabled);
  }
  expect(isEnabledSite('US')).toBe(false);
  expect(() => getSiteConfig('US')).toThrow(/未知站点/);
  expect(assertEnabledSite('TH')).toMatchObject({ code: 'TH', currency: 'THB' });
  expect(() => assertEnabledSite('ID')).toThrow(/未启用/);
});
