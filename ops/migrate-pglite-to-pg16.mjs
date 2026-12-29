// Migrates every business table from a PGlite data directory (.tmp/selection-vn)
// into the Docker PostgreSQL 16 service, preserving ciphertext byte-for-byte.
// Reads source from a temporary copy so .tmp/selection-vn is never mutated.
// Usage: node ops/migrate-pglite-to-pg16.mjs [--replace] [--source <pglite-dir>]
import { createRequire } from 'node:module';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(join(root, 'packages/db', 'package.json'));
const { Pool } = req('pg');
const { PGlite } = req('@electric-sql/pglite');
const { vector } = req('@electric-sql/pglite-pgvector');
const { btree_gist } = req('@electric-sql/pglite/contrib/btree_gist');

const argv = process.argv.slice(2);
const replace = argv.includes('--replace');
const sourceArgIndex = argv.indexOf('--source');
const sourceArg = sourceArgIndex >= 0 && argv[sourceArgIndex + 1] ? argv[sourceArgIndex + 1] : '.tmp/selection-vn';
const sourceDir = resolve(root, sourceArg);

function readEnvFile(path) {
  const map = {};
  if (!existsSync(path)) return map;
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    map[m[1]] = value;
  }
  return map;
}

const env = readEnvFile(join(root, '.env'));
const password = process.env.PGLITE_MIGRATE_PG_PASSWORD || env.POSTGRES_PASSWORD;
if (!password) throw new Error('缺少 PostgreSQL 密码：请在 .env 中设置 POSTGRES_PASSWORD');
if (!/^[A-Za-z0-9_-]+$/.test(password)) {
  throw new Error('POSTGRES_PASSWORD 含有需要 URL 编码的字符，DATABASE_URL 可能失效，请先改用 base64url 字符集');
}

const pgConfig = {
  host: process.env.PGHOST || '127.0.0.1',
  port: Number(process.env.PGPORT || 5432),
  user: process.env.PGUSER || 'selection',
  database: process.env.PGDATABASE || 'selection',
  password,
  max: 4,
};

const qi = (name) => '"' + String(name).replace(/"/g, '""') + '"';
const qn = (table) => 'public.' + qi(table);

function topoSort(tables, edges) {
  // edges: [child, parent]; parents must be copied before children. Self-edges are ignored here.
  const deps = new Map(tables.map((t) => [t, new Set()]));
  for (const [child, parent] of edges) {
    if (child !== parent && deps.has(child) && deps.has(parent)) deps.get(child).add(parent);
  }
  const ordered = [];
  const done = new Set();
  while (ordered.length < tables.length) {
    const ready = tables.filter((t) => !done.has(t) && [...deps.get(t)].every((p) => done.has(p))).sort();
    if (ready.length === 0) throw new Error('外键依赖存在循环，无法确定复制顺序');
    for (const t of ready) { done.add(t); ordered.push(t); }
  }
  return ordered;
}

const tempRoot = mkdtempSync(join(tmpdir(), 'selection-vn-migrate-'));
const tempCopy = join(tempRoot, 'source');
let src;
let pool;
let client;
let committed = false;

try {
  if (!existsSync(join(sourceDir, 'PG_VERSION'))) {
    throw new Error('源目录不是 PGlite 数据目录：' + sourceArg);
  }
  cpSync(sourceDir, tempCopy, { recursive: true });
  src = new PGlite({ dataDir: tempCopy, extensions: { vector, btree_gist } });
  await src.exec("SET TIME ZONE 'UTC'");

  // Use the single serialized ledger migrator (0000-0008) on both sides so the schema sets never drift.
  const migrateModule = await import(pathToFileURL(join(root, 'packages', 'db', 'dist', 'migrate.js')).href);
  await migrateModule.runMigrations(src);

  pool = new Pool(pgConfig);
  const migrationClient = await pool.connect();
  try {
    const runner = {
      query: async (text, params = []) => ({ rows: (await migrationClient.query(text, params)).rows }),
      transaction: async (run) => {
        await migrationClient.query('BEGIN');
        try {
          const result = await run({
            query: async (text, params = []) => ({ rows: (await migrationClient.query(text, params)).rows }),
            exec: async (text) => { await migrationClient.query(text); },
          });
          await migrationClient.query('COMMIT');
          return result;
        } catch (error) {
          await migrationClient.query('ROLLBACK').catch(() => undefined);
          throw error;
        }
      },
    };
    await migrateModule.runMigrations(runner);
  } finally {
    migrationClient.release();
  }

  const srcTables = (await src.query(
    "select tablename from pg_tables where schemaname='public' and tablename <> 'schema_migrations' order by tablename"))
    .rows.map((r) => r.tablename);
  const dstTables = (await pool.query(
    "select tablename from pg_tables where schemaname='public' and tablename <> 'schema_migrations' order by tablename"))
    .rows.map((r) => r.tablename);
  const srcSet = [...srcTables].sort().join(',');
  const dstSet = [...dstTables].sort().join(',');
  if (srcSet !== dstSet) {
    throw new Error('源库与目标库表集合不一致：source=[' + srcSet + '] target=[' + dstSet + ']');
  }
  if (srcTables.length === 0) throw new Error('源库没有业务表');

  const fkRows = (await src.query(
    "select distinct tc.table_name as child, ccu.table_name as parent " +
    "from information_schema.table_constraints tc " +
    "join information_schema.constraint_column_usage ccu " +
    "on ccu.constraint_name = tc.constraint_name and ccu.constraint_schema = tc.constraint_schema " +
    "where tc.constraint_type='FOREIGN KEY' and tc.table_schema='public'")).rows;
  const order = topoSort(srcTables, fkRows.map((r) => [r.child, r.parent]));

  const colRows = (await src.query(
    "select table_name, column_name, data_type from information_schema.columns " +
    "where table_schema='public' order by table_name, ordinal_position")).rows;
  const columns = new Map(srcTables.map((t) => [t, colRows.filter((c) => c.table_name === t)]));
  const selfRefs = new Map(srcTables.map((t) => [t, fkRows
    .filter((r) => r.child === t && r.parent === t).map((r) => r.column_name).filter(Boolean)]));
  const selfRefColumns = new Map();
  for (const t of srcTables) {
    const set = new Set();
    // Self-referencing FK columns are not exposed by constraint_column_usage, so scan all columns for <table>_id self links.
    const fkSelf = (await src.query(
      "select distinct kcu.column_name from information_schema.table_constraints tc " +
      "join information_schema.key_column_usage kcu on kcu.constraint_name = tc.constraint_name and kcu.constraint_schema = tc.constraint_schema " +
      "join information_schema.constraint_column_usage ccu on ccu.constraint_name = tc.constraint_name and ccu.constraint_schema = tc.constraint_schema " +
      "where tc.constraint_type='FOREIGN KEY' and tc.table_schema='public' and tc.table_name=$1 and ccu.table_name=$1", [t])).rows;
    for (const row of fkSelf) set.add(row.column_name);
    if (selfRefs.get(t)?.length) for (const c of selfRefs.get(t)) set.add(c);
    selfRefColumns.set(t, [...set]);
  }

  // Source data is read fully before the target transaction starts.
  const sourceData = new Map();
  for (const t of order) {
    const cols = columns.get(t);
    const selectList = cols.map((c) => c.data_type === 'bytea'
      ? 'encode(' + qi(c.column_name) + ", 'hex') as " + qi(c.column_name)
      : qi(c.column_name) + '::text as ' + qi(c.column_name)).join(', ');
    const rows = (await src.query('select ' + selectList + ' from ' + qn(t))).rows;
    sourceData.set(t, rows);
  }

  client = await pool.connect();
  await client.query('BEGIN');
  await client.query("SET LOCAL TIME ZONE 'UTC'");

  const before = {};
  for (const t of order) {
    before[t] = Number((await client.query('select count(*)::int as c from ' + qn(t))).rows[0].c);
  }
  const nonEmpty = Object.entries(before).filter(([, c]) => c > 0);
  if (nonEmpty.length > 0 && !replace) {
    throw new Error('目标库非空（' + nonEmpty.map(([t, c]) => t + '=' + c).join(', ') + '），确认覆盖请显式传入 --replace');
  }
  if (replace) {
    await client.query('TRUNCATE TABLE ' + order.map(qn).join(', ') + ' RESTART IDENTITY CASCADE');
  }

  const deferred = [];
  for (const t of order) {
    const cols = columns.get(t);
    const rows = sourceData.get(t);
    if (rows.length === 0) continue;
    const selfCols = new Set(selfRefColumns.get(t));
    const hasId = cols.some((c) => c.column_name === 'id');
    const prepared = rows.map((row) => {
      const record = {};
      for (const c of cols) {
        const name = c.column_name;
        let value = row[name];
        if (selfCols.has(name) && value !== null && value !== undefined) {
          if (!hasId) throw new Error('表 ' + t + ' 含自引用列但没有 id 列，无法延迟回填');
          deferred.push({ table: t, id: row.id, column: name, value });
          value = null;
        }
        record[name] = value;
      }
      return record;
    });
    const colSql = cols.map((c) => qi(c.column_name)).join(', ');
    const chunkSize = Math.max(1, Math.floor(30000 / Math.max(cols.length, 1)));
    for (let offset = 0; offset < prepared.length; offset += chunkSize) {
      const chunk = prepared.slice(offset, offset + chunkSize);
      const params = [];
      const valuesSql = chunk.map((row) => '(' + cols.map((c) => {
        params.push(row[c.column_name]);
        return c.data_type === 'bytea' ? 'decode($' + params.length + ", 'hex')" : '$' + params.length;
      }).join(', ') + ')').join(', ');
      await client.query('INSERT INTO ' + qn(t) + ' (' + colSql + ') VALUES ' + valuesSql, params);
    }
  }

  for (const item of deferred) {
    await client.query('UPDATE ' + qn(item.table) + ' SET ' + qi(item.column) + ' = $1 WHERE id = $2', [item.value, item.id]);
  }

  // Verify exact row-count parity before committing.
  const parity = [];
  let mismatches = 0;
  for (const t of order) {
    const sourceCount = sourceData.get(t).length;
    const targetCount = Number((await client.query('select count(*)::int as c from ' + qn(t))).rows[0].c);
    parity.push({ table: t, source: sourceCount, target: targetCount });
    if (sourceCount !== targetCount) mismatches += 1;
  }
  if (mismatches > 0) throw new Error('行数校验失败，已回滚事务');

  // Reset every serial / identity sequence owned by a public table column.
  const seqRows = (await client.query(
    "select c.relname as table_name, a.attname as column_name, pg_get_serial_sequence('public.' || quote_ident(c.relname), a.attname) as seq " +
    "from pg_class c join pg_namespace n on n.oid = c.relnamespace " +
    "join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped " +
    "where n.nspname = 'public' and c.relkind = 'r' " +
    "and pg_get_serial_sequence('public.' || quote_ident(c.relname), a.attname) is not null " +
    "order by c.relname, a.attnum")).rows;
  const seqState = [];
  for (const row of seqRows) {
    const result = await client.query(
      'select setval($1::regclass, coalesce(max(' + qi(row.column_name) + '), 1), max(' + qi(row.column_name) + ') is not null) as value from ' + qn(row.table_name),
      [row.seq]);
    seqState.push({ table: row.table_name, column: row.column_name, value: Number(result.rows[0].value) });
  }
  const allSeqs = Number((await client.query(
    "select count(*)::int as c from pg_sequences where schemaname = 'public'")).rows[0].c);

  await client.query('COMMIT');
  committed = true;
  client.release();
  client = undefined;

  const assetRefs = Number((await src.query(
    "select count(*)::int as c from media_assets where storage_url like '/api/assets/%'")).rows[0].c);
  const assetDir = join(root, '.tmp', 'generated-assets');
  const localAssetFiles = existsSync(assetDir) ? 'present' : 'absent';

  console.log('迁移完成（事务已提交）：' + order.length + ' 张表，顺序=' + order.join(' -> '));
  console.log('table'.padEnd(26) + 'source'.padStart(8) + 'target'.padStart(8));
  for (const row of parity) {
    console.log(row.table.padEnd(26) + String(row.source).padStart(8) + String(row.target).padStart(8));
  }
  console.log('parity_mismatches=' + mismatches);
  console.log('sequences_reset=' + seqState.length + ' public_sequences_total=' + allSeqs);
  console.log('sequence_values=' + seqState.map((s) => s.table + '.' + s.column + '=' + s.value).join(', '));
  console.log('media_asset_local_refs=' + assetRefs + ' local_generated_assets_dir=' + localAssetFiles);
} catch (error) {
  if (client) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    client.release();
    client = undefined;
  }
  if (!committed) console.error('迁移失败：' + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
} finally {
  try { await src?.close(); } catch { /* ignore */ }
  try { await pool?.end(); } catch { /* ignore */ }
  try { rmSync(tempRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  console.log('temp_copy_removed=' + !existsSync(tempRoot));
}
