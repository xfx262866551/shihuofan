import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { vector } from '@electric-sql/pglite-pgvector';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { readFileSync } from 'node:fs';

export const migrationsFolder = 'packages/db/drizzle';

export async function testDatabase() {
  const pg = new PGlite({ extensions: { vector, btree_gist } });
  const db = drizzle(pg);
  await migrate(db, { migrationsFolder });
  await pg.exec(readFileSync(migrationsFolder + '/0004_sea_multishop.sql', 'utf8'));
  return { db, pg };
}
