import { cp, lstat, mkdtemp, realpath, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// PGlite writes during startup. Only open a disposable copy of an explicit offline snapshot.
async function check(id, directory) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const source = await realpath(directory);
  if (source.toLowerCase() === resolve(root, '.tmp/selection-vn').toLowerCase()
    || !(await lstat(join(source, 'PG_VERSION'))).isFile()
    || !(await lstat(join(source, 'global', 'pg_control'))).isFile()) throw new Error();
  const temp = await mkdtemp(join(root, '.evidence-'));
  try {
    const snapshot = join(temp, 'snapshot');
    await cp(source, snapshot, { recursive: true, filter: async path => {
      const stat = await lstat(path);
      if ((!stat.isFile() && !stat.isDirectory()) || path === join(source, 'postmaster.pid')) throw new Error();
      return true;
    } });
    const { openDatabase, productDetail, productEvidence } = await import('../packages/db/dist/index.js');
    const { createVault } = await import('../packages/core/dist/index.js');
    const store = await openDatabase(snapshot, createVault(''), { existingSnapshot: true });
    try {
      const item = await productDetail(store, BigInt(id));
      if (!item) { console.error('未找到商品'); return 1; }
      const { supportedClaims, ...report } = await productEvidence(store, item);
      console.log(JSON.stringify({ ...report, supportedClaimCount: supportedClaims.length,
        netProfitCny: item.netProfitCny, netMarginRate: item.netMarginRate }));
      return report.passed ? 0 : 1;
    } finally { await store.close(); }
  } finally {
    if (dirname(temp) === resolve(root)) await rm(temp, { recursive: true, force: true });
  }
}

const [, , id, directory] = process.argv;
if (process.argv.length !== 4 || !/^[1-9]\d{0,17}$/.test(id ?? '') || !directory?.trim()) {
  console.error('用法: node ops/check-evidence.mjs <商品编号> <离线数据库副本目录>');
  process.exitCode = 2;
} else {
  try { process.exitCode = await check(id, directory); }
  catch {
    console.error('无法检查，请确认已构建项目，并提供未被占用的离线数据库副本');
    process.exitCode = 2;
  }
}
