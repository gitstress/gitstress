/**
 * Precision tests for the evidence-based rules.
 *
 * Every rule has true-positive cases (must fire, at the right line) and
 * true-negative cases: look-alike code that a naive pattern matcher would flag
 * but that is NOT a problem. A rule change that adds a false positive fails here.
 */
import assert from 'assert';
import { scanFiles } from '../src/truth/scan';

const SCHEMA = `
datasource db {
  provider = "postgresql"
  url      = env("DATABASE_URL")
}
model User {
  id       Int       @id @default(autoincrement())
  email    String    @unique
  orgId    Int
  status   String
  bookings Booking[]
  @@index([orgId, status])
}
model Booking {
  id         Int      @id
  attendeeId Int
  userId     Int
  status     String
  startTime  DateTime
  user       User     @relation(fields: [userId], references: [id])
  // @@index([attendeeId])  <- commented out: must NOT count as an index
  @@index([userId])
  @@index([status, startTime])
}
`;

type F = { path: string; content: string };
const run = (files: F[]) => scanFiles('test', files).findings;
const ids = (files: F[], rule: string) => run(files).filter(f => f.ruleId === rule);
let cases = 0;
function expect(name: string, files: F[], rule: string, lines: number[]) {
  cases++;
  const got = ids(files, rule).map(f => f.line).sort((a, b) => a - b);
  assert.deepStrictEqual(got, lines, `${name}: expected ${rule} at [${lines}] got [${got}]`);
}

// ---------------- prisma/unindexed-filter ----------------
const schema = { path: 'prisma/schema.prisma', content: SCHEMA };
expect('TP: findMany on unindexed FK-like column', [schema, { path: 'src/bookings.ts', content:
`export async function list(id: number) {
  return prisma.booking.findMany({ where: { attendeeId: id } });
}` }], 'prisma/unindexed-filter', [2]);

expect('TP: multi-line where, shorthand key, tx client', [schema, { path: 'src/a.ts', content:
`async function f(tx, attendeeId) {
  const rows = await tx.booking.findFirst({
    select: { id: true },
    where: {
      attendeeId,
    },
  });
}` }], 'prisma/unindexed-filter', [2]);

expect('TN: @unique, @id, leading index column, composite lead', [schema, { path: 'src/ok.ts', content:
`prisma.user.findFirst({ where: { email: e } });
prisma.user.findMany({ where: { id: 1, status: 'x' } });
prisma.user.findMany({ where: { orgId: 1 } });
prisma.booking.findMany({ where: { status: 'ok', attendeeId: 3 } });
prisma.booking.findMany({ where: { userId: 2 } });` }], 'prisma/unindexed-filter', []);

expect('TP/TN: second column of a composite index alone is reported, the first is not', [schema, { path: 'src/c.ts', content:
`prisma.user.findMany({ where: { orgId: 1 } });
prisma.booking.findMany({ where: { startTime: d } });` }], 'prisma/unindexed-filter', [2]);

expect('TN: only low-cardinality columns (status-like names, enums, booleans)', [
  { path: 'schema.prisma', content: SCHEMA.replace('model Org', 'model Org').replace('  status     String\n', '  status     String\n  kind       BookingKind\n  isPaid     Boolean\n') + '\nenum BookingKind {\n  A\n  B\n}\n' },
  { path: 'src/lc.ts', content: `prisma.booking.findMany({ where: { status: 'x' } });\nprisma.booking.findMany({ where: { kind: 'A' } });\nprisma.booking.findMany({ where: { isPaid: true } });\nprisma.booking.findMany({ where: { kind: 'A', attendeeId: 1 } });` }
], 'prisma/unindexed-filter', [4]);

expect('TN: unprovable shapes are skipped (variable where, OR, relation filter, unknown key, findUnique)', [schema, { path: 'src/d.ts', content:
`prisma.booking.findMany({ where });
prisma.booking.findMany({ where: filter });
prisma.booking.findMany({ where: { OR: [{ attendeeId: 1 }] } });
prisma.booking.findMany({ where: { user: { email: 'a' } } });
prisma.booking.findMany({ where: { notAField: 1 } });
prisma.booking.findUnique({ where: { id: 1 } });
prisma.booking.findMany(args);` }], 'prisma/unindexed-filter', []);

expect('TN: negation and text-search operators cannot use a plain index', [schema, { path: 'src/ops.ts', content:
`prisma.booking.findMany({ where: { attendeeId: { not: null } } });
prisma.booking.findMany({ where: { attendeeId: { notIn: [1] } } });
prisma.user.findMany({ where: { email: { contains: 'a', mode: 'insensitive' } } });
prisma.booking.findMany({ where: { attendeeId: { in: [1, 2] } } });` }], 'prisma/unindexed-filter', [4]);

expect('Severity: high in a route handler, medium elsewhere', [schema,
  { path: 'app/api/b/route.ts', content: 'export async function GET() {\n  return prisma.booking.findMany({ where: { attendeeId: 1 } });\n}' },
  { path: 'lib/jobs.ts', content: 'export async function job() {\n  return prisma.booking.findMany({ where: { attendeeId: 1 } });\n}' }
], 'prisma/unindexed-filter', [2, 2]);
{
  cases++;
  const sev = scanFiles('t', [schema,
    { path: 'app/api/b/route.ts', content: 'export async function GET() {\n  return prisma.booking.findMany({ where: { attendeeId: 1 } });\n}' },
    { path: 'lib/jobs.ts', content: 'export async function job() {\n  return prisma.booking.findMany({ where: { attendeeId: 1 } });\n}' },
    { path: 'worker/src/backgroundMigrations/patch.ts', content: 'prisma.booking.findMany({ where: { attendeeId: 1 } });' }
  ]).findings.filter(f => f.ruleId === 'prisma/unindexed-filter').map(f => `${f.file}:${f.severity}`).sort();
  assert.deepStrictEqual(sev, ['app/api/b/route.ts:high', 'lib/jobs.ts:medium']);
}

expect('TN: no schema.prisma → rule cannot prove anything', [{ path: 'src/e.ts', content:
`prisma.booking.findMany({ where: { attendeeId: 1 } });` }], 'prisma/unindexed-filter', []);

expect('TN: code in comments and test files', [schema,
  { path: 'src/f.ts', content: `// prisma.booking.findMany({ where: { attendeeId: 1 } });\n/* prisma.booking.count({ where: { attendeeId: 1 } }) */` },
  { path: 'src/f.test.ts', content: `prisma.booking.findMany({ where: { attendeeId: 1 } });` }
], 'prisma/unindexed-filter', []);

expect('TN: bracket-less @@index(field) and @@index(field(sort: Desc)) count as indexes', [
  { path: 'schema.prisma', content: SCHEMA.replace('  @@index([userId])\n', '  @@index(userId)\n  @@index(attendeeId(sort: Desc))\n') },
  { path: 'src/q2.ts', content: `prisma.booking.findMany({ where: { userId: 1 } });\nprisma.booking.findMany({ where: { attendeeId: 2 } });` }
], 'prisma/unindexed-filter', []);

expect('TN: MySQL auto-indexes foreign keys', [
  { path: 'schema.prisma', content: SCHEMA.replace('"postgresql"', '"mysql"').replace('  @@index([userId])\n', '') },
  { path: 'src/g.ts', content: `prisma.booking.findMany({ where: { userId: 1 } });` }
], 'prisma/unindexed-filter', []);

// ---------------- js/sequential-db-await-in-loop ----------------
expect('TP: await prisma model call per item', [schema, { path: 'src/h.ts', content:
`async function sync(ids: number[]) {
  for (const id of ids) {
    await prisma.booking.update({ where: { id }, data: { status: 'x' } });
  }
}` }], 'js/sequential-db-await-in-loop', [3]);

expect('TP: pool.query in classic for, raw query', [{ path: 'src/i.ts', content:
`for (let i = 0; i < rows.length; i++) {
  const r = await pool.query('select $1', [rows[i].id]);
}
for (const x of xs) { await prisma.$queryRaw\`select \${x}\`; }` }], 'js/sequential-db-await-in-loop', [2, 4]);

expect('TN: Map.get, fetch, non-db awaits, while pagination, nested callback, Promise.all', [schema, { path: 'src/j.ts', content:
`for (const k of keys) { const v = cache.get(k); }
for (const u of urls) { await fetch(u); }
for (const f of files) { await fs.promises.readFile(f); }
while (cursor) { const page = await prisma.booking.findMany({ take: 100 }); cursor = page.at(-1)?.id; }
for (const id of ids) { jobs.push(async () => { await prisma.booking.delete({ where: { id } }); }); }
await Promise.all(ids.map(id => prisma.booking.delete({ where: { id } })));
for (const item of items) { await repo.query('x'); }` }], 'js/sequential-db-await-in-loop', []);

// ---------------- go/default-transport-idle-pool ----------------
expect('TP: reverse proxy without Transport', [{ path: 'proxy/proxy.go', content:
`package proxy
func New(target *url.URL) *httputil.ReverseProxy {
	p := httputil.NewSingleHostReverseProxy(target)
	return p
}` }], 'go/default-transport-idle-pool', [3]);

expect('TP: tuned transport elsewhere does not change DefaultTransport', [{ path: 'main.go', content:
`package main
var tuned = &http.Transport{MaxIdleConnsPerHost: 50}
func call() { c := &http.Client{Timeout: time.Second}; c.Get(u) }` }], 'go/default-transport-idle-pool', [3]);

expect('TN: proxy with Transport assigned, client with Transport, signature returning *http.Client', [{ path: 'ok.go', content:
`package ok
func New(target *url.URL) *httputil.ReverseProxy {
	p := httputil.NewSingleHostReverseProxy(target)
	p.Transport = tuned
	return p
}
func Client() *http.Client {
	return &http.Client{Transport: tuned, Timeout: 5 * time.Second}
}` }], 'go/default-transport-idle-pool', []);

expect('TN: DefaultTransport tuned globally', [{ path: 'init.go', content:
`package main
func init() { http.DefaultTransport.(*http.Transport).MaxIdleConnsPerHost = 100 }
func get() { http.Get("http://x") }` }], 'go/default-transport-idle-pool', []);

expect('TN: Go test files and comments', [
  { path: 'proxy_test.go', content: `package p\nfunc T() { http.Get("x") }` },
  { path: 'doc.go', content: `package p\n// uses http.Get(url) with httputil.NewSingleHostReverseProxy(t)` }
], 'go/default-transport-idle-pool', []);

// Severity: high only on the request path (handler signature, ServeHTTP, proxy); low otherwise.
{
  const sev = (content: string) => run([{ path: 'x.go', content }]).find(f => f.ruleId === 'go/default-transport-idle-pool')?.severity;
  cases++;
  assert.strictEqual(sev(`package x\nfunc Proxy(w http.ResponseWriter, r *http.Request) {\n\tc := &http.Client{}\n\tc.Do(r)\n}`), 'high', 'net/http handler');
  assert.strictEqual(sev(`package x\nfunc h(c *fiber.Ctx, u string) error {\n\tresp, _ := http.Get(u)\n\treturn nil\n}`), 'high', 'fiber handler');
  assert.strictEqual(sev(`package x\nfunc (p *P) ServeHTTP(w http.ResponseWriter, r *http.Request) {}\nfunc New() *P { return &P{c: &http.Client{Timeout: 5}} }`), 'high', 'file implements ServeHTTP');
  assert.strictEqual(sev(`package x\nfunc ValidateKey(k string) error {\n\tc := &http.Client{Timeout: 5}\n\treturn nil\n}`), 'low', 'one-off call off the request path');
}

// ---------------- node/sync-crypto ----------------
expect('TP: bcrypt default + named import, crypto namespace, require', [{ path: 'src/api/auth.ts', content:
`import bcrypt from 'bcrypt';
import { hashSync as hs } from 'bcryptjs';
import crypto from 'node:crypto';
const ok = bcrypt.compareSync(pw, hash);
const h = hs(pw, 10);
const k = crypto.pbkdf2Sync(pw, salt, 1e5, 64, 'sha512');` }], 'node/sync-crypto', [4, 5, 6]);

expect('TN: async APIs, unrelated hashSync, scripts and seeds', [
  { path: 'src/api/a.ts', content: `import bcrypt from 'bcrypt';\nawait bcrypt.compare(pw, h);\nconst x = other.hashSync(1);\nfunction hashSync() {}` },
  { path: 'scripts/seed-users.ts', content: `import bcrypt from 'bcrypt';\nbcrypt.hashSync('pw', 10);` },
  { path: 'prisma/seed.ts', content: `import bcrypt from 'bcrypt';\nbcrypt.hashSync('pw', 10);` }
], 'node/sync-crypto', []);

// ---------------- python/blocking-in-async ----------------
expect('TP: requests and time.sleep inside async def', [{ path: 'app/main.py', content:
`import requests, time
@app.get("/x")
async def handler():
    r = requests.get("http://up")
    time.sleep(1)
    return r.json()` }], 'python/blocking-in-async', [4, 5]);

expect('TN: sync def, to_thread, nested sync helper, comments, after async body ends', [{ path: 'app/ok.py', content:
`def sync_view():
    requests.get("http://up")
async def a():
    await asyncio.to_thread(requests.get, "u")
    def helper():
        time.sleep(1)
    # requests.get("u")
    await asyncio.sleep(1)
x = requests.get("module level")` }], 'python/blocking-in-async', []);

// ---------------- capacity inputs ----------------
{
  const r = scanFiles('t', [
    schema,
    { path: '.env.example', content: 'DATABASE_URL=postgresql://u:p@h/db?connection_limit=7' },
    { path: 'src/db.ts', content: `import { Pool } from 'pg';\nexport const pool = new Pool({ max: 20 });\nconst p2 = new Pool();` },
    { path: 'app/db.py', content: `engine = create_engine(url, pool_size=8)` },
    { path: 'db.go', content: `package db\nfunc open() { d, _ := sql.Open("pgx", dsn); d.SetMaxOpenConns(25) }` }
  ]);
  const cap = Object.fromEntries(r.capacity.map(c => [`${c.name}@${c.line ?? ''}`, `${c.value}/${c.source}`]));
  cases++;
  assert.deepStrictEqual(cap, {
    'Prisma connection_limit@1': '7/configured',
    'pg Pool max@2': '20/configured',
    'pg Pool max@3': '10/default',
    'SQLAlchemy pool_size + max_overflow@1': '18/configured',
    'database/sql MaxOpenConns@2': '25/configured'
  });
}

// Every finding must carry proof: evidence lines, facts and a fix.
for (const f of run([schema, { path: 'src/x.ts', content: 'prisma.booking.findMany({ where: { attendeeId: 1 } });' }])) {
  assert.ok(f.evidence.length && f.evidence.every(e => e.lines.length), 'evidence lines required');
  assert.ok(f.facts.length && f.fix.summary, 'facts and fix required');
}

console.log(`\x1b[32m✔ scan rule precision tests passed (${cases} cases)\x1b[0m`);
