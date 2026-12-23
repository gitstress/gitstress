/** PostgreSQL as the judge: it has to confirm what is true and, above all, to contradict what is not. */
import assert from 'assert';
import { loadPostgres } from '../src/truth/pglite';
import { migrationSets, proveIndexes, renderProofs, statements } from '../src/truth/prove';
import { scanFiles } from '../src/truth/scan';
import type { Finding } from '../src/truth/types';

/* ---- statements end at the right semicolon */
assert.deepStrictEqual(statements(`a 'x;''y'; b "q;"; -- c; d\n e /* f; /* g; */ */ ; DO $$ begin; end; $$; h $t$ ; $$ ; $t$; E'\\'; k'; $1;`), ["a 'x;''y'", 'b "q;"', '-- c; d\n e /* f; /* g; */ */', 'DO $$ begin; end; $$', 'h $t$ ; $$ ; $t$', "E'\\'; k'", '$1']);
assert.deepStrictEqual(statements('-- only a comment\n;/* x */;select 1'), ['select 1']);

/* ---- migrations in the order of the tool */
const f = (path: string, content = '') => ({ path, content });
assert.deepStrictEqual(migrationSets([f('a/prisma/migrations/20240201_b/migration.sql'), f('a/prisma/migrations/20240101_a/migration.sql'), f('a/prisma/migrations/202401151200_c/migration.sql'), f('a/prisma/migrations/20240110000000_d/migration.sql'), f('b/drizzle/0010_x.sql'), f('b/drizzle/0002_y.sql'), f('db/migrations/001_a.down.sql'), f('db/migrations/001_a.up.sql'), f('sql/report_2024.sql')]).map(s => [s.root, s.files.map(x => x.path.split('/').slice(-2).join('/'))]),
  [['a/prisma/migrations', ['20240101_a/migration.sql', '20240110000000_d/migration.sql', '202401151200_c/migration.sql', '20240201_b/migration.sql']], ['b/drizzle', ['drizzle/0002_y.sql', 'drizzle/0010_x.sql']], ['db/migrations', ['migrations/001_a.up.sql']]]);

const open = await loadPostgres();
if (!open) throw new Error('@electric-sql/pglite is a development dependency: run npm install');

const SCHEMA = `datasource db {\n  provider = "postgresql"\n}\nenum Kind {\n  A\n  B\n}\nmodel Order {\n  id Int @id\n  ownerId Int @map("owner_id")\n  code String\n  note String\n  kind Kind\n  @@map("orders")\n}`;
const ROUTE = (where: string) => `import { prisma } from './db';\nexport async function GET(req: Request) {\n  return prisma.order.findMany({ where: { ${where} } });\n}`;
const TABLE = `-- first\nBEGIN;\nCREATE TYPE "Kind" AS ENUM ('A', 'B');\nCREATE TABLE "orders" ("id" SERIAL PRIMARY KEY, "owner_id" INTEGER NOT NULL, "code" VARCHAR(40) NOT NULL CHECK (length("code") < 3), "note" TEXT NOT NULL, "kind" "Kind" NOT NULL, "tags" TEXT[] NOT NULL, "data" JSONB NOT NULL, "at" TIMESTAMP(3) NOT NULL, "total" DECIMAL(4,2) NOT NULL, "key" UUID NOT NULL UNIQUE);\nCOMMIT;`;
async function ask(where: string, more = '', change: (s: string) => string = x => x) {
  const files = [f('prisma/schema.prisma', change(SCHEMA)), f('app/api/orders/route.ts', ROUTE(where)), f('prisma/migrations/20240101_a/migration.sql', TABLE), f('prisma/migrations/20240102_b/migration.sql', more)];
  const found = scanFiles('t', files).findings.filter(x => x.query);
  assert.strictEqual(found.length, 1, `the scanner reports ${where}`);
  const r = await proveIndexes(files, found, open!, { rows: 20_000 });
  return { ...r.proofs[0], all: r };
}

const plain = await ask('ownerId: 1');
assert.strictEqual(plain.verdict, 'confirmed', plain.detail);
assert.deepStrictEqual(plain.finding.query!.columns, ['owner_id'], 'the names of the database, not of the code');
assert.match(plain.finding.check!, /"owner_id" = \$1/);
assert.ok(plain.beforeMs! > plain.afterMs!); assert.match(plain.all.engine!, /^PostgreSQL \d/); assert.strictEqual(plain.all.migrations[0].failed, 0);

// the scanner cannot read these, PostgreSQL can
const loop = await ask('ownerId: 1', `DO $$ DECLARE c text; BEGIN FOREACH c IN ARRAY ARRAY['owner_id', 'note'] LOOP EXECUTE format('CREATE INDEX %I ON orders (%I)', 'ix_' || c, c); END LOOP; END $$;`);
assert.strictEqual(loop.verdict, 'covered', loop.detail); assert.match(loop.detail, /ix_owner_id/);
// one part of a search is enough
assert.strictEqual((await ask('ownerId: 1, code: "x"', `DO $$ BEGIN EXECUTE format('CREATE INDEX i2 ON orders (%I)', 'code'); END $$;`)).verdict, 'covered');
// the column is second in an index: it is used, but read from end to end, so the finding stands
const second = await ask('ownerId: 1', `CREATE UNIQUE INDEX s1 ON "orders" ("key", "owner_id");`);
assert.strictEqual(second.verdict, 'confirmed', second.detail);
// an index that is dropped again does not count
assert.strictEqual((await ask('ownerId: 1', `CREATE INDEX a1 ON "orders" ("owner_id"); DROP INDEX a1;`)).verdict, 'confirmed');

// what cannot be asked is said, and never called confirmed
const broken = await ask('ownerId: 1', `ALTER TABLE "orders" ADD COLUMN "geo" geometry(Point, 4326); CREATE INDEX x ON other (a);`);
assert.strictEqual(broken.verdict, 'unknown'); assert.match(broken.detail, /did not run here/);
assert.match((await ask('ownerId: 1', 'ALTER TABLE "orders" RENAME COLUMN "owner_id" TO "user_id";')).detail, /do not create the column owner_id/);
// failures that cannot hide an index do not matter
const data = await ask('ownerId: 1', `LOCK TABLE "orders"; WITH x AS (SELECT nope FROM orders) UPDATE orders SET note = 'a'; ALTER TABLE "orders" ADD COLUMN "note" TEXT;`);
assert.strictEqual(data.verdict, 'confirmed', data.detail);
const mysql = await ask('code: "x"', '', s => s.replace('postgresql', 'sqlserver'));
assert.strictEqual(mysql.verdict, 'unknown'); assert.match(mysql.detail, /sqlserver, not PostgreSQL/);

// an index on a column with two values does not help
const finding = (columns: string[]): Finding => ({ ...plain.finding, query: { ...plain.finding.query!, columns } });
const files = [f('prisma/migrations/20240101_a/migration.sql', TABLE)];
const [kind, none] = (await proveIndexes(files, [finding(['kind']), finding(['nothing'])], open, { rows: 20_000 })).proofs;
assert.strictEqual(kind.verdict, 'useless', kind.detail); assert.strictEqual(none.verdict, 'unknown');
assert.match((await proveIndexes([], [plain.finding], open)).proofs[0].detail, /no SQL migrations/);

const text = renderProofs({ ...plain.all, proofs: [plain, loop, broken] }, 'demo');
assert.match(text, /1 confirmed, 1 wrong, 1 not asked/); assert.match(text, /WRONG\s+orders\(owner_id\)/);
console.log('\x1b[32m✔ PostgreSQL confirms, contradicts, and says what it was not asked\x1b[0m');
