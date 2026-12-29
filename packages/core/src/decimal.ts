// 最多三项相乘（原币金额 × 汇率 × 费率），每项最多 10 位小数。
export const ONE = 10n ** 30n;

export function decimal(value: string, places = 10): bigint {
  const [whole, fraction = ''] = value.split('.');
  if (!/^\d+(?:\.\d+)?$/.test(value) || fraction.length > places || places > 10) {
    throw new RangeError('无效非负定点数 ' + value);
  }
  return BigInt(whole + fraction.padEnd(30, '0'));
}

export function positive(value: string, places = 10): bigint {
  const n = decimal(value, places);
  if (n === 0n) throw new RangeError('必须大于零');
  return n;
}

export const multiply = (a: bigint, b: bigint) => a * b / ONE;

// 与 numeric 一致，恰好一半时远离零。只在输出边界舍入。
export function format(value: bigint, places: number): string {
  if (!Number.isInteger(places) || places < 0 || places > 30) throw new RangeError('无效精度');
  const unit = 10n ** BigInt(30 - places);
  const rounded = ((value < 0n ? -value : value) + unit / 2n) / unit;
  const digits = rounded.toString().padStart(places + 1, '0');
  return (value < 0n && rounded ? '-' : '') +
    (places ? digits.slice(0, -places) + '.' + digits.slice(-places) : digits);
}
