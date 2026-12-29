const ASSET_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.(?:png|jpe?g|webp|svg)$/i;
const MOCK_ASSET_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.svg$/i;

export const isSafeAssetPath = (raw: string): boolean => {
  if (!raw || /[\s"'<>\\?#]/.test(raw) || raw.includes('..')) return false;
  if (raw.startsWith('/api/assets/')) return ASSET_FILE_RE.test(raw.slice('/api/assets/'.length));
  if (raw.startsWith('/api/mock-assets/')) return MOCK_ASSET_FILE_RE.test(raw.slice('/api/mock-assets/'.length));
  return false;
};

// Only local paths reach an image element. Exclude authority prefixes, browser
// whitespace, backslashes, schemes and traversal even before HTML escaping.
export function safeLocalImageSrc(value: unknown): string {
  if (typeof value !== 'string' || !/^(?:\.?\/)(?!\/)[^/]/.test(value) ||
      /[\x00-\x20\x7f\s"'<>\\:]/.test(value) || /(?:^|\/)\.\.(?:\/|$)/.test(value)) return '';
  if (/^\/api\/(?:mock-)?assets\//.test(value) && !isSafeAssetPath(value)) return '';
  return value;
}

export const safeUrl = (value: unknown): string => {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return '';
  // Legacy mock data used https://sandbox.invalid and mock:// URLs; map them to the local SVG mock assets.
  const mockScheme = /^mock:\/\/vi\/VN-DEMO-([1-7])\/([\w-]+)\.webp$/i.exec(raw);
  if (mockScheme) return '/api/mock-assets/vn-' + mockScheme[1] + '-' + mockScheme[2] + '.svg';
  if (/^https?:\/\/sandbox\.invalid\//i.test(raw)) {
    const legacy = /\/vn\/([1-7])\.webp$/i.exec(raw);
    if (legacy) return '/api/mock-assets/vn-' + legacy[1] + '.svg';
    const named = /\/vn-([1-7])(?:-([\w-]+))?\.(?:svg|webp|png|jpg)$/i.exec(raw);
    if (named && named[2]) return '/api/mock-assets/vn-' + named[1] + '-' + named[2] + '.svg';
    if (named) return '/api/mock-assets/vn-' + named[1] + '.svg';
    return '';
  }
  return safeLocalImageSrc(raw);
};

export function productImageSrc(id: string | number, proxy: unknown, image: unknown): string {
  const local = safeLocalImageSrc(proxy) || safeUrl(image);
  if (local) return local;
  return image && id !== 'unknown' && /^[\w-]+$/.test(String(id))
    ? '/api/products/' + encodeURIComponent(id) + '/source-image' : '';
}

