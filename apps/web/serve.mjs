import { createServer, request as httpRequest } from 'node:http';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const dist = resolve(root, 'dist');
const distReal = (() => { try { return realpathSync(dist); } catch { return null; } })();
const normalizeCase = (value) => (process.platform === 'win32' ? value.toLowerCase() : value);
// Symlink-safe boundary check: resolved real path must stay inside the real dist directory.
function withinDist(file) {
  if (!distReal) return false;
  try {
    const real = normalizeCase(realpathSync(file));
    const base = normalizeCase(distReal);
    return real === base || real.startsWith(base + sep);
  } catch {
    return false;
  }
}
const port = Number(process.env.PORT || 5173);
const host = process.env.HOST || '127.0.0.1';
const apiTarget = process.env.API_TARGET || 'http://127.0.0.1:3001';
let upstream;
try { upstream = new URL(apiTarget); } catch { console.error('[web:serve] API_TARGET 无效：' + apiTarget); process.exit(1); }

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.map': 'application/json; charset=utf-8',
};

function proxy(req, res, url) {
  const headers = { ...req.headers, host: upstream.host };
  const upstreamReq = httpRequest({
    protocol: upstream.protocol,
    hostname: upstream.hostname,
    port: upstream.port || (upstream.protocol === 'https:' ? 443 : 80),
    method: req.method,
    path: url.pathname + url.search,
    headers,
  }, (upstreamRes) => {
    res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
    upstreamRes.pipe(res);
  });
  upstreamReq.on('error', (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
    }
    res.end(JSON.stringify({ error: 'backend_unreachable', message: '无法连接后端服务 ' + apiTarget + '：' + err.message }));
  });
  req.pipe(upstreamReq);
}

function serveStatic(req, res, url) {
  let pathname = '/';
  try { pathname = decodeURIComponent(url.pathname); } catch { pathname = url.pathname; }
  let rel = pathname === '/' ? '/index.html' : pathname;
  let file = resolve(dist, '.' + rel);
  if (!file.startsWith(dist + sep) && file !== dist) { res.writeHead(403); res.end('Forbidden'); return; }
  if (existsSync(file) && !withinDist(file)) { res.writeHead(403); res.end('Forbidden'); return; }
  if (!existsSync(file) || (existsSync(file) && statSync(file).isDirectory())) {
    if (extname(rel)) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); res.end('Not Found'); return; }
    file = resolve(dist, 'index.html');
  }
  if (!existsSync(file)) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('dist 尚未构建，请先运行 pnpm --filter @selection/web build');
    return;
  }
  if (!withinDist(file)) { res.writeHead(403); res.end('Forbidden'); return; }
  const body = readFileSync(file);
  res.writeHead(200, {
    'content-type': MIME[extname(file).toLowerCase()] || 'application/octet-stream',
    'cache-control': 'no-store',
    'content-length': body.length,
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}

const server = createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://localhost');
  if (url.pathname === '/api' || url.pathname.startsWith('/api/')) { proxy(req, res, url); return; }
  serveStatic(req, res, url);
});

server.listen(port, host, () => {
  const shown = host === '0.0.0.0' ? 'http://localhost:' + port : 'http://' + host + ':' + port;
  console.log('[web:serve] 选品算账中台已启动：' + shown);
  console.log('[web:serve] 接口代理：/api → ' + apiTarget);
  if (host === '0.0.0.0') console.log('[web:serve] 手机 H5 同一 Wi-Fi 可用本机局域网 IP 访问');
});
