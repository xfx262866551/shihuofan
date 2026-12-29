import { readFileSync, writeFileSync, cpSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tsc = resolve(root, '../../node_modules/typescript/bin/tsc');
if (!existsSync(tsc)) {
  console.error('[web:build] 未找到根目录 typescript 编译器：' + tsc);
  process.exit(1);
}

function runTsc(config) {
  const res = spawnSync(process.execPath, [tsc, '-p', config], { cwd: root, stdio: 'inherit' });
  if (res.error) { console.error('[web:build] 启动 tsc 失败：' + res.error.message); process.exit(1); }
  if (res.status !== 0) { console.error('[web:build] 编译失败：' + config); process.exit(res.status ?? 1); }
}

const dist = resolve(root, 'dist');
rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

runTsc('tsconfig.json');
runTsc('tsconfig.web.json');

const src = resolve(root, 'src/web');
// Render the same brand before JavaScript starts, including the no-script fallback.
const { BRAND_NAME } = await import('../dist/brand.js');
const { icon } = await import('../dist/icons.js');
const { esc } = await import('../dist/format.js');
const mark = icon('studio');
const favicon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" color="white">
  <title>${esc(BRAND_NAME)}</title><rect width="32" height="32" rx="8" fill="#1d4ed8"/>
  ${mark.replace('<svg ', '<svg x="4" y="4" width="24" height="24" ')}
</svg>`;
const html = readFileSync(resolve(src, 'index.html'), 'utf8')
  .replaceAll('{{brand}}', () => esc(BRAND_NAME))
  .replace('{{mark}}', mark)
  .replace('{{favicon}}', encodeURIComponent(favicon));
writeFileSync(resolve(dist, 'index.html'), html);
// Keep the source manifest readable by browsers and inline it for production.
const css = readFileSync(resolve(src, 'styles.css'), 'utf8').trim().split(/\r?\n/).map(line => {
  const part = /^@import "\.\/(styles\/[a-z-]+\.css)";$/.exec(line)?.[1];
  if (!part) throw new Error('Invalid style import: ' + line);
  return readFileSync(resolve(src, part), 'utf8');
}).join('\n');
writeFileSync(resolve(dist, 'styles.css'), css);
const assetsSrc = resolve(root, 'src/web/assets');
if (existsSync(assetsSrc)) {
  cpSync(assetsSrc, resolve(dist, 'assets'), { recursive: true });
}

const expected = [
  'index.html',
  'styles.css',
  'app.js',
  'index.js',
  'index.d.ts',
  'assets/sail-voyage.webp',
  'assets/sail-loading.webp',
  'assets/sail-horizon.webp',
  'assets/studio-banner-ambient.webp',
  'assets/sail-empty.webp',
];
const missing = expected.filter((f) => !existsSync(resolve(dist, f)));
if (missing.length > 0) {
  console.error('[web:build] dist 缺少产物：' + missing.join(', '));
  process.exit(1);
}
const stats = expected.map((f) => `${f} (${statSync(resolve(dist, f)).size} B)`).join(' · ');
console.log('[web:build] 构建完成 → dist/: ' + stats);
