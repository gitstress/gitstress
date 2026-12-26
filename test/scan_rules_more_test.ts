/**
 * Precision tests for request-path detection and the rules added in 0.13:
 * every rule has true positives (exact lines) and look-alikes that must stay silent.
 */
import assert from 'assert';
import { scanFiles } from '../src/truth/scan';
import { jsRequestRanges, inRanges, pyDefs, pyIsHandler } from '../src/truth/rules/context';
import { makeSourceFile } from '../src/truth/source';

type F = { path: string; content: string };
const run = (files: F[]) => scanFiles('test', files).findings;
let cases = 0;
function expect(name: string, files: F[], rule: string, lines: number[], severity?: string) {
  cases++;
  const got = run(files).filter(f => f.ruleId === rule);
  assert.deepStrictEqual(got.map(f => f.line).sort((a, b) => a - b), lines, `${name}: expected ${rule} at [${lines}] got [${got.map(f => f.line)}]`);
  if (severity) for (const f of got) assert.strictEqual(f.severity, severity, `${name}: severity`);
}
const onPath = (path: string, content: string, needle: string) => {
  const f = makeSourceFile(path, content);
  return inRanges(jsRequestRanges(f), f.code.indexOf(needle));
};

// ---------------- request-path detection (JS/TS) ----------------
cases++;
assert.ok(onPath('app/api/users/route.ts', 'export async function GET(req: Request) {\n  HIT()\n}', 'HIT'), 'Next.js app router GET');
assert.ok(onPath('src/app/api/x/route.ts', 'export const POST = withAuth(async (req) => {\n  HIT()\n});', 'HIT'), 'wrapped const handler');
assert.ok(onPath('pages/api/a.ts', 'export default async function handler(req, res) {\n  HIT()\n}', 'HIT'), 'pages/api default');
assert.ok(onPath('pages/api/b.ts', 'async function handler(req, res) {\n  HIT()\n}\nexport default handler;', 'HIT'), 'pages/api named default');
assert.ok(onPath('src/routes.ts', "router.get('/users/:id', auth, async (req, res) => {\n  HIT()\n});", 'HIT'), 'express route');
assert.ok(onPath('server/trpc.ts', 'export const r = t.router({ get: publicProcedure.query(async ({ ctx }) => {\n  HIT()\n}) });', 'HIT'), 'tRPC procedure');
assert.ok(onPath('src/users.controller.ts', "@Controller('u')\nexport class C {\n  @Get(':id')\n  @UseGuards(AuthGuard)\n  async find(@Param('id') id: string) {\n    HIT()\n  }\n}", 'HIT'), 'NestJS controller method');
assert.ok(onPath('app/actions.ts', "'use server'\nexport async function save() {\n  HIT()\n}", 'HIT'), 'server action module');
assert.ok(onPath('app/api/z/route.ts', 'async function helper(id) {\n  HIT()\n}\nexport async function GET() {\n  return helper(1)\n}', 'HIT'), 'same-file helper called by handler');
assert.ok(!onPath('lib/util.ts', 'export async function GET() {\n  HIT()\n}', 'HIT'), 'GET export outside a route file');
assert.ok(!onPath('src/cache.ts', "cache.get('/x')\nfunction f() { HIT() }", 'HIT'), 'Map#get with a path-like key is not a route');
assert.ok(!onPath('app/api/z/route.ts', 'const unused = 1;\nfunction helper() {\n  HIT()\n}\nexport async function GET() {\n  return 1\n}', 'HIT'), 'helper never called from handler');

assert.ok(onPath('src/a.routes.ts', "class R {\n  init(app) { app.get(PREFIX + 'x', this.getX); }\n  private async getX(req: Request, res: Response): Promise<void> {\n    HIT()\n  }\n}", 'HIT'), 'Express handler declared as a method');
assert.ok(!onPath('src/fetcher.ts', 'async function send(req: Request): Promise<Response> {\n  HIT()\n}', 'HIT'), 'a fetch wrapper is not a handler');
assert.ok(!onPath('src/log.ts', 'function log(res: Response, text: string) {\n  HIT()\n}', 'HIT'), 'a function that takes a response only');

// ---------------- what a scan could not judge ----------------
{
  cases++;
  const cov = (files: F[]) => scanFiles('test', files).coverage;
  const sql = (n: number) => Array.from({ length: n }, (_, i) => `await DB.query('SELECT a FROM t${i} WHERE b = ?', [x]);`).join('\n');
  const raw = cov([{ path: 'src/repo.ts', content: `async function f(x) {\n${sql(6)}\n}` }]);
  assert.strictEqual(raw.sqlStatements, 6); assert.strictEqual(raw.databaseUnchecked, true); assert.deepStrictEqual(raw.sqlExample, { file: 'src/repo.ts', line: 2 });
  assert.ok(raw.rulesApplied.every(r => /^(js|node)\//.test(r)) && raw.rulesApplied.length === 4, 'only the JavaScript rules had something to read');
  assert.strictEqual(cov([{ path: 'src/a.ts', content: 'export const s = "Select a file from the list";' }]).sqlStatements, 0, 'prose is not SQL');
  assert.strictEqual(cov([{ path: 'src/a.test.ts', content: sql(9) }]).sqlStatements, 0, 'tests do not count');
  assert.deepStrictEqual(cov([{ path: 'm.go', content: 'package m\nimport "gorm.io/gorm"\n' }]).unreadLibraries, ['GORM']);
  // Supabase: the client in one file, the queries in another
  const client = { path: 'lib/db.ts', content: "import { createClient } from '@supabase/supabase-js';\nexport const db = createClient(a, b);\n" };
  const asked = cov([client, { path: 'app/api/o/route.ts', content: "export async function GET() {\n  return db\n    .from('orders')\n    .select('id')\n    .eq('owner', 1);\n}\n" }]);
  assert.deepStrictEqual([asked.unreadLibraries, asked.databaseUnchecked], [['Supabase'], true]);
  assert.deepStrictEqual(cov([client, { path: 'app/login.ts', content: "export const go = () => db.auth.signInWithOtp({ email });\nconst a = Array.from(x);\n" }]).unreadLibraries, [], 'only the login');
  assert.deepStrictEqual(cov([{ path: 'a.ts', content: "import { MongoClient } from 'mongodb';\n" }]).unreadLibraries, ['MongoDB']);
  const prisma = cov([{ path: 'prisma/schema.prisma', content: 'model User {\n  id Int @id\n  email String\n}\n' }, { path: 'src/repo.ts', content: sql(6) }]);
  assert.strictEqual(prisma.databaseUnchecked, false, 'index rules ran against the Prisma schema'); assert.ok(prisma.rulesApplied.includes('prisma/unindexed-filter'));
  assert.strictEqual(cov([{ path: 'a.ts', content: 'export const a = 1;' }]).databaseUnchecked, false);
}
expect('database object in capitals', [{ path: 'src/x.ts', content: "for (const id of ids) {\n  await DB.query('UPDATE t SET a = 1 WHERE id = ?', [id]);\n}" }], 'js/sequential-db-await-in-loop', [2], 'low');

// ---------------- request-path detection (Python) ----------------
{
  cases++;
  const src = `@router.get(\n    "/users",\n    response_model=X,\n)\ndef list_users(db: Session):\n    pass\n\ndef helper():\n    pass\n`;
  const f = makeSourceFile('app/api/users.py', src);
  const defs = pyDefs(f);
  assert.ok(pyIsHandler(defs.find(d => d.name === 'list_users')!, f), 'multi-line route decorator');
  assert.ok(!pyIsHandler(defs.find(d => d.name === 'helper')!, f), 'plain function');
  const v = makeSourceFile('blog/views.py', 'def detail(request, pk):\n    pass\nclass V(APIView):\n    def get(self, request):\n        pass\n    def helper(self, x):\n        pass\n');
  const vd = pyDefs(v);
  assert.ok(pyIsHandler(vd.find(d => d.name === 'detail')!, v), 'Django function view');
  assert.ok(pyIsHandler(vd.find(d => d.name === 'get')!, v), 'DRF method');
  assert.ok(!pyIsHandler(vd.find(d => d.name === 'helper')!, v), 'non-handler method');
}

// ---------------- node/client-per-request ----------------
expect('TP: PrismaClient and pg Pool in handlers', [
  { path: 'app/api/a/route.ts', content: "import { PrismaClient } from '@prisma/client';\nexport async function GET() {\n  const prisma = new PrismaClient();\n  return prisma.user.findMany();\n}" },
  { path: 'src/server.ts', content: "import { Pool } from 'pg';\napp.get('/x', async (req, res) => {\n  const pool = new Pool();\n  res.json(await pool.query('select 1'));\n});" }
], 'node/client-per-request', [3, 3], 'high');
expect('TN: module-level client, cached on globalThis, guarded singleton, non-handler factory', [
  { path: 'lib/db.ts', content: "export const prisma = new PrismaClient();\nexport function make() { return new PrismaClient(); }" },
  { path: 'app/api/b/route.ts', content: "export async function GET() {\n  globalThis.prisma ??= new PrismaClient();\n}" },
  { path: 'app/api/c/route.ts', content: "let client;\nexport async function GET() {\n  if (!client) {\n    client = new PrismaClient();\n  }\n}" },
  { path: 'src/pool.ts', content: "import { Pool } from 'some-other-lib';\napp.get('/y', (req, res) => { const p = new Pool(); });" }
], 'node/client-per-request', []);

// ---------------- node/blocking-call-in-handler ----------------
expect('TP: readFileSync / execSync / named import in handlers', [
  { path: 'app/api/f/route.ts', content: "import fs from 'fs';\nexport async function GET() {\n  const t = fs.readFileSync('x');\n}" },
  { path: 'pages/api/g.ts', content: "import { execSync } from 'node:child_process';\nexport default function handler(req, res) {\n  res.send(execSync('ls'));\n}" }
], 'node/blocking-call-in-handler', [3, 3]);
expect('TN: async fs, module-level readFileSync, existsSync, non-handler', [
  { path: 'app/api/h/route.ts', content: "import fs from 'fs';\nconst cfg = fs.readFileSync('cfg.json');\nexport async function GET() {\n  await fs.promises.readFile('x');\n  fs.existsSync('y');\n}" },
  { path: 'scripts/build.ts', content: "import fs from 'fs';\nfunction main() { fs.readFileSync('x'); }" }
], 'node/blocking-call-in-handler', []);

// ---------------- go/http-client-no-timeout ----------------
expect('TP: client without Timeout in handler; http.Get elsewhere', [
  { path: 'h.go', content: 'package h\nfunc Proxy(w http.ResponseWriter, r *http.Request) {\n\tc := &http.Client{}\n\tc.Do(r)\n}' },
  { path: 'job.go', content: 'package j\nfunc Sync() {\n\tresp, _ := http.Get("http://x")\n\t_ = resp\n}' }
], 'go/http-client-no-timeout', [3, 3]);
expect('TN: Timeout set, assigned later, context deadline', [
  { path: 'a.go', content: 'package a\nfunc A() {\n\tc := &http.Client{Timeout: 5 * time.Second}\n\tc.Get("x")\n}' },
  { path: 'b.go', content: 'package b\nfunc B() {\n\tc := &http.Client{}\n\tc.Timeout = time.Second\n}' },
  { path: 'c.go', content: 'package c\nfunc C(ctx context.Context) {\n\tctx, cancel := context.WithTimeout(ctx, time.Second)\n\tdefer cancel()\n\thttp.DefaultClient.Do(req.WithContext(ctx))\n}' },
  { path: 'd.go', content: 'package d\nfunc Fetch(ctx context.Context, u string) {\n\treq, _ := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)\n\thttp.DefaultClient.Do(req)\n}' }
], 'go/http-client-no-timeout', []);
{
  cases++;
  const f = run([{ path: 'e.go', content: 'package e\nfunc Fetch(u string) {\n\treq, _ := http.NewRequestWithContext(context.Background(), http.MethodGet, u, nil)\n\thttp.DefaultClient.Do(req)\n}' }]).filter(x => x.ruleId === 'go/http-client-no-timeout');
  assert.strictEqual(f.length, 1, 'context.Background() carries no deadline');
  assert.strictEqual(f[0].severity, 'low', 'off the request path');
}

// ---------------- go/http-server-no-timeouts ----------------
expect('TP: ListenAndServe, Server{} without read timeouts, gin Run', [
  { path: 'main.go', content: 'package main\nfunc main() {\n\thttp.ListenAndServe(":8080", nil)\n}' },
  { path: 'srv.go', content: 'package main\nfunc s() {\n\tsrv := &http.Server{Addr: ":1", Handler: h}\n\tsrv.ListenAndServe()\n}' },
  { path: 'g.go', content: 'package main\nimport "github.com/gin-gonic/gin"\nfunc g() {\n\tr := gin.Default()\n\tr.Run(":8080")\n}' }
], 'go/http-server-no-timeouts', [3, 3, 5]);
expect('TN: ReadHeaderTimeout set, assigned later, Run on non-gin value', [
  { path: 'a.go', content: 'package a\nfunc a() {\n\tsrv := &http.Server{Addr: ":1", ReadHeaderTimeout: 5 * time.Second}\n\tsrv.ListenAndServe()\n}' },
  { path: 'b.go', content: 'package b\nfunc b() {\n\tsrv := &http.Server{Addr: ":1"}\n\tsrv.ReadTimeout = time.Minute\n}' },
  { path: 'c.go', content: 'package c\nfunc c() {\n\tcmd.Run(":x")\n}' }
], 'go/http-server-no-timeouts', []);

// ---------------- go/response-body-not-closed ----------------
expect('TP: body read but never closed', [
  { path: 'a.go', content: 'package a\nfunc Fetch(client *http.Client, req *http.Request) ([]byte, error) {\n\tresp, err := client.Do(req)\n\tif err != nil {\n\t\treturn nil, err\n\t}\n\treturn io.ReadAll(resp.Body)\n}' }
], 'go/response-body-not-closed', [3]);
expect('TN: deferred close, returned response, non-HTTP Get, helper closes body', [
  { path: 'a.go', content: 'package a\nfunc A() error {\n\tresp, err := http.Get("x")\n\tif err != nil {\n\t\treturn err\n\t}\n\tdefer resp.Body.Close()\n\t_ = resp.StatusCode\n\treturn nil\n}' },
  { path: 'b.go', content: 'package b\nfunc B(c *http.Client, req *http.Request) (*http.Response, error) {\n\tresp, err := c.Do(req)\n\treturn resp, err\n}' },
  { path: 'c.go', content: 'package c\nfunc (m *Manager) Diff(name string) error {\n\tinfo, err := m.Get(name)\n\t_ = info.Path\n\treturn err\n}' },
  { path: 'd.go', content: 'package d\nfunc D() {\n\tresp, _ := httpClient.Get("x")\n\tdrainAndClose(resp.Body)\n\t_ = resp.StatusCode\n}' }
], 'go/response-body-not-closed', []);

// ---------------- go/blocking-under-lock ----------------
expect('TP: DB call under deferred unlock; channel send in select without default; grouped per mutex', [
  { path: 'a.go', content: 'package a\nfunc (s *S) Save(x int) {\n\ts.mu.Lock()\n\tdefer s.mu.Unlock()\n\ts.db.Exec("insert", x)\n}\nfunc (s *S) Load() {\n\ts.mu.Lock()\n\tdefer s.mu.Unlock()\n\ts.db.QueryRow("select", 1)\n}' },
  { path: 'b.go', content: 'package b\nfunc (f *F) Broadcast(ev []byte) {\n\tf.mu.RLock()\n\tdefer f.mu.RUnlock()\n\tfor _, n := range f.nodes {\n\t\tselect {\n\t\tcase n.send <- ev:\n\t\tcase <-time.After(50 * time.Millisecond):\n\t\t}\n\t}\n}' }
], 'go/blocking-under-lock', [5, 7]);
expect('TN: lock released before I/O, select with default, goroutine inside lock, URL Query(), receives', [
  { path: 'a.go', content: 'package a\nfunc (s *S) A() {\n\ts.mu.Lock()\n\tv := s.v\n\ts.mu.Unlock()\n\thttp.Get(v)\n}' },
  { path: 'b.go', content: 'package b\nfunc (f *F) B(ev []byte) {\n\tf.mu.RLock()\n\tdefer f.mu.RUnlock()\n\tfor _, n := range f.nodes {\n\t\tselect {\n\t\tcase n.send <- ev:\n\t\tdefault:\n\t\t}\n\t}\n}' },
  { path: 'c.go', content: 'package c\nfunc (s *S) C() {\n\ts.mu.Lock()\n\tdefer s.mu.Unlock()\n\tgo func() {\n\t\thttp.Get("x")\n\t}()\n}' },
  { path: 'd.go', content: 'package d\nfunc (s *S) D(w http.ResponseWriter, r *http.Request) {\n\ts.mu.Lock()\n\tdefer s.mu.Unlock()\n\tq := r.URL.Query()\n\tselect {\n\tcase <-ctx.Done():\n\t}\n\t_ = q\n}' }
], 'go/blocking-under-lock', []);

// Mistakes found by reading the source behind the corpus findings (gitstress-benchmark/corpus/triage.json).
expect('TN: a receive on the line after close() is not a send', [
  { path: 'w.go', content: 'package w\nfunc (w *W) Drain() {\n\tw.mu.Lock()\n\tdefer w.mu.Unlock()\n\tclose(w.stopCh)\n\t<-w.stoppedCh\n}' },
  { path: 'w2.go', content: 'package w\nfunc newW() *W {\n\treturn &W{stopCh: make(chan struct{}), stoppedCh: make(chan bool)}\n}' }
], 'go/blocking-under-lock', []);
expect('TN: types.Query(nil) is a type from an imported package, not a query', [
  { path: 'es.go', content: 'package es\nimport (\n\t"sync"\n\t"github.com/elastic/go-elasticsearch/v8/typedapi/types"\n)\nfunc (e *E) Search() {\n\te.mu.RLock()\n\tdefer e.mu.RUnlock()\n\tq := append([]types.Query(nil), extra...)\n\t_ = q\n}' }
], 'go/blocking-under-lock', []);
expect('TN: sends on buffered channels, and on channels of unknown capacity', [
  { path: 'sched/a.go', content: 'package sched\nfunc New() *S {\n\treturn &S{expired: make(chan *R, maxQueue)}\n}' },
  { path: 'sched/b.go', content: 'package sched\nfunc (s *S) expire(r *R) {\n\tr.mu.Lock()\n\ts.expired <- r\n\tr.mu.Unlock()\n}\nfunc (s *S) publish(m Msg) {\n\ts.mu.Lock()\n\tdefer s.mu.Unlock()\n\ts.givenByCaller <- m\n}' }
], 'go/blocking-under-lock', []);
expect('TP: unbuffered channel made elsewhere in the package', [
  { path: 'hub/a.go', content: 'package hub\nfunc New() *H {\n\treturn &H{register: make(chan *C)}\n}' },
  { path: 'hub/b.go', content: 'package hub\nfunc (h *H) Register(c *C) {\n\th.mu.Lock()\n\tdefer h.mu.Unlock()\n\th.register <- c\n}' }
], 'go/blocking-under-lock', [5], 'medium');
expect('TP: a buffer of 1 per client does not stop one slow client from stalling the loop', [
  { path: 's/a.go', content: 'package s\nfunc newClient() *client {\n\treturn &client{write: make(chan *Msg, 1)}\n}' },
  { path: 's/b.go', content: 'package s\nfunc (a *API) Notify(m *Msg) {\n\ta.lock.RLock()\n\tdefer a.lock.RUnlock()\n\tfor _, c := range a.clients {\n\t\tselect {\n\t\tcase c.write <- m:\n\t\tcase <-c.closed:\n\t\t}\n\t}\n}' }
], 'go/blocking-under-lock', [7], 'medium');
expect('severity: high in a handler', [
  { path: 'h.go', content: 'package h\nfunc (s *S) Get(w http.ResponseWriter, r *http.Request) {\n\ts.mu.Lock()\n\tdefer s.mu.Unlock()\n\ts.db.Exec("update t set n = n + 1", 1)\n}' }
], 'go/blocking-under-lock', [5], 'high');
expect('severity: high in an io.Writer', [
  { path: 'n.go', content: 'package n\nfunc (c *redialer) Write(b []byte) (n int, err error) {\n\tc.mu.Lock()\n\tdefer c.mu.Unlock()\n\treturn c.Conn.Write(b)\n}' }
], 'go/blocking-under-lock', [5], 'high');
expect('severity: low where it runs once', [
  { path: 'c.go', content: 'package c\nfunc (s *S) Shutdown() {\n\ts.mu.Lock()\n\tdefer s.mu.Unlock()\n\ttime.Sleep(time.Second)\n}' }
], 'go/blocking-under-lock', [5], 'low');

expect('TN: only https:// hosts (HTTP/2 shares one connection); Transport assigned after the literal; clone of the default', [
  { path: 'a.go', content: 'package a\nconst base = "https://api.example.com"\nfunc H(w http.ResponseWriter, r *http.Request) {\n\thttp.DefaultClient.Do(req)\n}' },
  { path: 'b.go', content: 'package b\nfunc (p *P) ServeHTTP(w http.ResponseWriter, r *http.Request) {}\nfunc New(tr http.RoundTripper) *P {\n\tp := &P{}\n\tp.client = http.Client{Timeout: 5}\n\tp.client.Transport = tr\n\treturn p\n}' },
  { path: 'c.go', content: 'package c\nfunc (p *P) ServeHTTP(w http.ResponseWriter, r *http.Request) {}\nfunc New() {\n\tbase := http.DefaultTransport\n\ttr := base.(*http.Transport).Clone()\n\t_ = tr\n}' }
], 'go/default-transport-idle-pool', []);
expect('TP: DefaultTransport reached through a variable, in a middleware', [
  { path: 'fwd.go', content: 'package auth\nfunc (f *F) ServeHTTP(w http.ResponseWriter, r *http.Request) {}\nfunc New() {\n\tfa.client = http.Client{Timeout: 30}\n\ttransport := http.DefaultTransport\n\tfa.client.Transport = wrap(transport)\n}' }
], 'go/default-transport-idle-pool', [5], 'high');
expect('severity: high when a handler uses a client created at startup', [
  { path: 'main.go', content: 'package main\nfunc main() {\n\tclient := &http.Client{\n\t\tTransport: http.DefaultTransport,\n\t}\n\thttp.HandleFunc("/proxy", func(w http.ResponseWriter, r *http.Request) {\n\t\tclient.Do(req)\n\t})\n}' }
], 'go/default-transport-idle-pool', [4], 'high');
expect('severity: a CheckRedirect callback is not a request handler', [
  { path: 'pull.go', content: 'package pull\nfunc fetch(req *http.Request) (*http.Response, error) {\n\tcheck := func(req *http.Request, via []*http.Request) error { return nil }\n\tc := &http.Client{CheckRedirect: check}\n\treturn c.Do(req)\n}' }
], 'go/default-transport-idle-pool', [4], 'low');
expect('TN: Go files that import "testing" are test helpers whatever their name', [
  { path: 'common/helpers.go', content: 'package common\n\nimport (\n\t"net/http/httputil"\n\t"testing"\n)\n\nfunc NewRecorder(t *testing.T) {\n\tproxy := httputil.NewSingleHostReverseProxy(u)\n\t_ = proxy\n}' }
], 'go/default-transport-idle-pool', []);

{
  const schema = { path: 'schema.prisma', content: 'datasource db {\n  provider = "postgresql"\n}\nmodel Job {\n  id      String @id\n  jobId   String\n  payload Json\n  ownerId String\n}' };
  const q = (path: string, where: string) => ({ path, content: `export async function GET() {\n  return prisma.job.findMany({ where: { ${where} } });\n}` });
  expect('TN: a filter inside a Json column, which the suggested index could not serve', [schema, q('app/api/jobs/route.ts', "jobId: 'x', payload: { path: ['a'], equals: 1 }")], 'prisma/unindexed-filter', []);
  expect('severity: high on a user route', [schema, q('app/api/jobs/route.ts', 'ownerId: id')], 'prisma/unindexed-filter', [2], 'high');
  expect('severity: low in a cron route', [schema, q('app/api/cron/cleanup/route.ts', 'ownerId: id')], 'prisma/unindexed-filter', [2], 'low');
  expect('severity: low in an admin route', [schema, q('app/api/admin/jobs/route.ts', 'ownerId: id')], 'prisma/unindexed-filter', [2], 'low');
}
{
  const model = { path: 'models.py', content: 'from sqlalchemy.orm import Mapped, mapped_column\nfrom enum import StrEnum\n\nclass FileService(StrEnum):\n    a = "a"\n\nclass File(Base):\n    __tablename__ = "files"\n    id: Mapped[int] = mapped_column(primary_key=True)\n    service: Mapped[FileService] = mapped_column(String)\n    visible: Mapped[bool] = mapped_column(nullable=False)\n    owner: Mapped[str] = mapped_column(String)\n' };
  expect('TN: enum and bool columns known only from their annotation', [model, { path: 'q.py', content: 'from sqlalchemy import select\ndef a(s):\n    return select(File).where(File.service == s)\ndef b():\n    return select(File).where(File.visible == True)\n' }], 'sqlalchemy/unindexed-filter', []);
  expect('TP: a plain string column of the same table', [model, { path: 'q.py', content: 'from sqlalchemy import select\ndef a(o):\n    return select(File).where(File.owner == o)\n' }], 'sqlalchemy/unindexed-filter', [3]);
}

// Found on repositories the rules had not seen: the index existed, but only in a migration.
{
  const model = { path: 'app/models.py', content: 'from sqlalchemy import Column, Text\nclass Grant(Base):\n    __tablename__ = "access_grant"\n    id = Column(Text, primary_key=True)\n    principal_id = Column(Text, nullable=False)\n    note = Column(Text)\n' };
  const query = { path: 'app/q.py', content: 'from sqlalchemy import select\ndef a(p):\n    return select(Grant).where(Grant.principal_id == p)\n' };
  const mig = (up: string, down = 'pass', name = '001') => ({ path: `app/migrations/versions/${name}_x.py`, content: `from alembic import op\nimport sqlalchemy as sa\n\ndef upgrade():\n    ${up}\n\ndef downgrade():\n    ${down}\n` });
  const rule = 'sqlalchemy/unindexed-filter';
  expect('TP: no index anywhere', [model, query, mig("op.create_table('access_grant', sa.Column('id', sa.Text(), primary_key=True), sa.Column('principal_id', sa.Text()))")], rule, [3]);
  expect('TN: Alembic create_index; the drop in downgrade() does not count', [model, query, mig("op.create_index('idx_p', 'access_grant', ['principal_id', 'note'])", "op.drop_index('idx_p', table_name='access_grant')")], rule, []);
  expect('TN: UniqueConstraint inside create_table', [model, query, mig("op.create_table('access_grant', sa.Column('id', sa.Text()), sa.UniqueConstraint('principal_id', 'note', name='uq'))")], rule, []);
  expect('TP: the index does not start with the column', [model, query, mig("op.create_index('idx_n', 'access_grant', ['note', 'principal_id'])")], rule, [3]);
  expect('TP: created, then dropped by a later migration', [model, query, mig("op.create_index('idx_p', 'access_grant', ['principal_id'])"), mig("op.drop_index('idx_p', table_name='access_grant')", 'pass', '002')], rule, [3]);
  expect('severity: low when the endpoint requires an admin', [model, { path: 'app/routes.py', content: "from sqlalchemy import select\n@router.get('/x')\nasync def a(p, user=Depends(get_admin_user)):\n    return select(Grant).where(Grant.principal_id == p)\n" }], rule, [4], 'low');
}
{
  const schema = { path: 'prisma/schema.prisma', content: 'datasource db {\n  provider = "postgresql"\n}\nmodel ApiKey {\n  id        String @id\n  hashedKey String @map("hashed_key")\n  @@map("api_keys")\n}' };
  const q = { path: 'lib/k.ts', content: 'export async function f(k: string) {\n  return prisma.apiKey.findFirst({ where: { hashedKey: k } });\n}' };
  const sql = (n: string, content: string) => ({ path: `prisma/migrations/${n}/migration.sql`, content });
  expect('TN: index only in a SQL migration, with mapped table and column names', [schema, q, sql('1', 'CREATE INDEX CONCURRENTLY IF NOT EXISTS "k_idx" ON "public"."api_keys" ("hashed_key");')], 'prisma/unindexed-filter', []);
  expect('TP: dropped later; GIN and expression indexes do not serve equality', [schema, q, sql('1', 'CREATE UNIQUE INDEX "k" ON "api_keys"("hashed_key");'), sql('2', 'DROP INDEX IF EXISTS "public"."k";\nCREATE INDEX g ON api_keys USING gin (hashed_key);\nCREATE INDEX e ON api_keys (lower(hashed_key));')], 'prisma/unindexed-filter', [2]);
}

// ---------------- discarded HTTP responses ----------------
{
  const rule = 'go/response-body-not-closed';
  const h = (body: string) => `package s\nimport "net/http"\nfunc (s *S) handle(w http.ResponseWriter, r *http.Request) {\n${body}\n}`;
  expect('TP: client.Do(req) as a statement; no timeout in a handler', [{ path: 'a.go', content: h('\tclient := &http.Client{}\n\tclient.Do(req)') }], rule, [5], 'high');
  expect('TP: a Timeout limits it', [{ path: 'a.go', content: h('\tgo func() {\n\t\tclient := &http.Client{Timeout: 5 * time.Second}\n\t\tclient.Do(req)\n\t}()') }], rule, [6], 'medium');
  expect('TP: response assigned to _', [{ path: 'a.go', content: h('\t_, err := http.Post(u, "application/json", b)\n\t_ = err') }], rule, [4], 'high');
  expect('TN: HEAD, a client of another library, a call inside a larger expression', [
    { path: 'a.go', content: h('\thttp.Head(u)\n\treturn wrap(client.Do(req))') },
    { path: 'b.go', content: 'package b\nfunc f() {\n\tredisClient.Do(ctx, "SET", k, v)\n\tcacheClient.Get(key)\n}' }
  ], rule, []);
  expect('TN: the idle-pool rule stays silent where the response is discarded', [{ path: 'a.go', content: h('\tclient := &http.Client{Timeout: 5}\n\tclient.Do(req)') }], 'go/default-transport-idle-pool', []);
  expect('TP: the idle-pool rule still fires when the response is used', [{ path: 'a.go', content: h('\tclient := &http.Client{Timeout: 5}\n\tresp, err := client.Do(req)\n\tdefer resp.Body.Close()') }], 'go/default-transport-idle-pool', [4], 'high');
}

// ---------------- go/sql-pool-defaults ----------------
expect('TP: sql.Open without pool config; SQLite variant', [
  { path: 'db.go', content: 'package db\nfunc Open() {\n\tdb, _ := sql.Open("pgx", dsn)\n\t_ = db\n}' }
], 'go/sql-pool-defaults', [3]);
{
  cases++;
  const f = run([{ path: 'l.go', content: 'package l\nfunc O() {\n\tdb, _ := sql.Open("sqlite", path)\n\t_ = db\n}' }]).find(x => x.ruleId === 'go/sql-pool-defaults');
  assert.ok(f && /SQLite/.test(f.title), 'SQLite gets SQLite-specific advice');
}
expect('TN: pool configured anywhere in the repo', [
  { path: 'db.go', content: 'package db\nfunc Open() {\n\tdb, _ := sql.Open("pgx", dsn)\n\tdb.SetMaxOpenConns(20)\n\tdb.SetMaxIdleConns(20)\n}' }
], 'go/sql-pool-defaults', []);

// ---------------- python/requests-no-timeout ----------------
expect('TP: requests without timeout in Flask route and Django view', [
  { path: 'app.py', content: 'import requests\n@app.route("/x")\ndef x():\n    return requests.get("http://up").text\n' },
  { path: 'shop/views.py', content: 'import requests\ndef checkout(request):\n    r = requests.post(URL, json={})\n    return r\n' }
], 'python/requests-no-timeout', [3, 4]);
expect('TN: timeout given, **kwargs, outside handlers, async (other rule)', [
  { path: 'app.py', content: 'import requests\n@app.get("/a")\ndef a():\n    requests.get(u, timeout=5)\n    requests.get(u, **opts)\ndef job():\n    requests.get(u)\n@app.get("/b")\nasync def b():\n    requests.get(u)\n' }
], 'python/requests-no-timeout', []);

// ---------------- drizzle/unindexed-filter ----------------
const DRIZZLE = `import { pgTable, text, integer, index, uniqueIndex } from 'drizzle-orm/pg-core';
export const member = pgTable('member', {
  id: text('id').primaryKey(),
  orgId: text('org_id').notNull().references(() => org.id),
  userId: text('user_id').notNull(),
  email: text('email').unique(),
  status: text('status'),
}, (t) => [index('member_org_status').on(t.orgId, t.status)]);
`;
const dz = { path: 'src/db/schema.ts', content: DRIZZLE };
expect('TP: eq on unindexed column, in handler -> high', [dz,
  { path: 'app/api/m/route.ts', content: "import { eq } from 'drizzle-orm';\nexport async function GET() {\n  return db.select().from(member).where(eq(member.userId, uid));\n}" }
], 'drizzle/unindexed-filter', [3], 'high');
expect('TN: pk, unique, leading index column, or(), second index column alone is reported only when alone', [dz,
  { path: 'src/q.ts', content: "import { eq, and, or } from 'drizzle-orm';\ndb.select().from(member).where(eq(member.id, x));\ndb.select().from(member).where(eq(member.email, x));\ndb.select().from(member).where(and(eq(member.orgId, o), eq(member.status, s)));\ndb.select().from(member).where(or(eq(member.userId, a), eq(member.userId, b)));" }
], 'drizzle/unindexed-filter', []);
expect('TN/TP: MySQL indexes FKs; status alone is low-cardinality; userId is reported', [
  { path: 's.ts', content: DRIZZLE.replace(/pgTable/g, 'mysqlTable').replace('pg-core', 'mysql-core') },
  { path: 'q.ts', content: "import { eq } from 'drizzle-orm';\ndb.select().from(member).where(eq(member.orgId, o));\ndb.select().from(member).where(eq(member.status, s));\ndb.select().from(member).where(eq(member.userId, u));" }
], 'drizzle/unindexed-filter', [4]);

// ---------------- django/unindexed-filter ----------------
const DJANGO = `from django.db import models
class Org(models.Model):
    name = models.CharField(max_length=100)
class Booking(models.Model):
    org = models.ForeignKey(Org, on_delete=models.CASCADE)
    attendee_email = models.EmailField()
    slug = models.SlugField()
    code = models.CharField(max_length=20, unique=True)
    status = models.CharField(max_length=20)
    created = models.DateTimeField()
    class Meta:
        indexes = [models.Index(fields=['status', '-created'])]
`;
const dj = { path: 'bookings/models.py', content: DJANGO };
expect('TP: unindexed field in a view -> high', [dj,
  { path: 'bookings/views.py', content: 'def mine(request):\n    return Booking.objects.filter(attendee_email=request.user.email)\n' }
], 'django/unindexed-filter', [2], 'high');
expect('TN: FK, FK _id alias, SlugField, unique, pk, Meta index lead, icontains, Q objects, traversal', [dj,
  { path: 'bookings/q.py', content: 'Booking.objects.filter(org=o)\nBooking.objects.filter(org_id=1)\nBooking.objects.get(slug=s)\nBooking.objects.get(code=c)\nBooking.objects.get(pk=1)\nBooking.objects.filter(status="x")\nBooking.objects.filter(attendee_email__icontains="a")\nBooking.objects.filter(Q(attendee_email="a"))\nBooking.objects.filter(org__name="x")\nBooking.objects.filter(**filters)\n' }
], 'django/unindexed-filter', []);
expect('TP: second Meta-index column alone; __in lookup', [dj,
  { path: 'bookings/r.py', content: 'Booking.objects.filter(created__gte=t)\nBooking.objects.filter(attendee_email__in=emails)\n' }
], 'django/unindexed-filter', [1, 2]);

// ---------------- sqlalchemy/unindexed-filter ----------------
const SA = `from sqlmodel import SQLModel, Field
from sqlalchemy import Column, String, Index, ForeignKey
class User(SQLModel, table=True):
    id: int | None = Field(default=None, primary_key=True)
    email: str = Field(unique=True, index=True)
    full_name: str = Field()
    team_id: int = Field(foreign_key="team.id")
class UserCreate(SQLModel):
    email: str = Field()
class Item(Base):
    __tablename__ = "item"
    id = Column(Integer, primary_key=True)
    owner_id = Column(Integer, ForeignKey("user.id"))
    title = Column(String)
    sku = Column(String)
    __table_args__ = (Index("ix_item_sku", "sku"),)
`;
const sa = { path: 'app/models.py', content: SA };
expect('TP: where on unindexed columns; filter_by; FK without index (postgres)', [sa,
  { path: 'app/crud.py', content: 'def by_name(s, n):\n    return s.exec(select(User).where(User.full_name == n)).first()\ndef items(s, o):\n    return s.query(Item).filter_by(owner_id=o).all()\ndef titled(s, t):\n    return s.query(Item).filter(Item.title.in_(t)).all()\n' }
], 'sqlalchemy/unindexed-filter', [2, 4, 6]);
expect('TN: indexed/unique/pk, __table_args__ Index, like(), or_(), joins across models, pydantic schema class, pandas where', [sa,
  { path: 'app/ok.py', content: 'select(User).where(User.email == e)\nselect(User).where(User.id == 1)\nselect(Item).where(Item.sku == s)\nselect(User).where(User.full_name.like("%a"))\nselect(User).where(or_(User.full_name == a, User.email == b))\nselect(User).join(Item).where(User.full_name == a, Item.title == b)\nselect(UserCreate).where(UserCreate.email == e)\ndf.where(df.a > 1)\n' }
], 'sqlalchemy/unindexed-filter', []);

// ---------------- non-serving code and batched loops ----------------
{
  cases++;
  const r = scanFiles('t', [
    dj,
    { path: 'bookings/migrations/0042_backfill.py', content: 'def fwd(apps, schema_editor):\n    Booking.objects.filter(attendee_email="x").delete()\n' },
    { path: 'bookings/management/commands/cleanup.py', content: 'Booking.objects.filter(attendee_email="x")\n' },
    { path: 'scripts/seed-db.ts', content: "import { Pool } from 'pg';\nfor (const u of users) { await pool.query('insert', [u]); }" },
    { path: 'packages/testing/src/scenario.ts', content: "for (const u of users) { await pool.query('insert', [u]); }" }
  ]);
  assert.strictEqual(r.findings.length, 0, `non-serving code is not reported: ${r.findings.map(f => f.file)}`);
  assert.ok((r.nonServing ?? 0) >= 2, 'and is counted');
}
expect('TN: search loops (return/break) and loop-invariant queries', [
  { path: 'src/find.ts', content: "async function f(emails) {\n  for (const email of emails) {\n    const u = await pool.query('select', [email]);\n    if (u) return u;\n  }\n}\nfor (const inv of invoices) {\n  const ws = await pool.query('select', [DUB_WORKSPACE_ID]);\n}" }
], 'js/sequential-db-await-in-loop', []);
expect('TP: query depends on a destructured loop variable', [
  { path: 'src/d.ts', content: "for (const { id: accountId, name } of accounts) {\n  await pool.query('update', [accountId]);\n}\nfor (let i = 0; i < ids.length; i++) {\n  await pool.query('x', [ids[i]]);\n}" }
], 'js/sequential-db-await-in-loop', [2, 5]);
expect('TN: batched loops already do one query per batch', [
  { path: 'src/jobs.ts', content: "for (let i = 0; i < ids.length; i += BATCH) {\n  await pool.query('update', [ids.slice(i, i + BATCH)]);\n}\nfor (const chunk of chunks) {\n  await pool.query('update', [chunk]);\n}" }
], 'js/sequential-db-await-in-loop', []);
{
  cases++;
  const sev = (path: string) => run([{ path, content: "export async function POST() {\n  for (const id of ids) {\n    await pool.query('delete', [id]);\n  }\n}" }]).find(f => f.ruleId === 'js/sequential-db-await-in-loop')?.severity;
  assert.strictEqual(sev('app/api/x/route.ts'), 'medium', 'request path');
  assert.strictEqual(sev('lib/jobs.ts'), 'low', 'off the request path');
}

// ---------------- suppression & fingerprints ----------------
{
  cases++;
  const base = 'package a\nfunc main() {\n\thttp.ListenAndServe(":1", nil)\n}';
  assert.strictEqual(run([{ path: 'a.go', content: base }]).filter(f => f.ruleId === 'go/http-server-no-timeouts').length, 1);
  const ignored = scanFiles('t', [{ path: 'a.go', content: base.replace('\thttp.', '\t// gitstress-ignore: go/http-server-no-timeouts\n\thttp.') }]);
  assert.strictEqual(ignored.findings.filter(f => f.ruleId === 'go/http-server-no-timeouts').length, 0, 'rule-specific ignore');
  assert.strictEqual(ignored.suppressed, 1);
  const otherRule = scanFiles('t', [{ path: 'a.go', content: base.replace('\thttp.', '\t// gitstress-ignore: go/other-rule\n\thttp.') }]);
  assert.strictEqual(otherRule.findings.filter(f => f.ruleId === 'go/http-server-no-timeouts').length, 1, 'ignore for another rule does not apply');
  const fileIgnored = scanFiles('t', [{ path: 'a.go', content: '// gitstress-ignore-file\n' + base }]);
  assert.strictEqual(fileIgnored.findings.length, 0, 'file-level ignore');
  // fingerprint survives line shifts
  const fp1 = run([{ path: 'a.go', content: base }])[0].fingerprint;
  const fp2 = run([{ path: 'a.go', content: '\n\n\n' + base }])[0].fingerprint;
  assert.ok(fp1 && fp1 === fp2, 'fingerprint stable across line shifts');
  // identical lines in one file still get distinct ids; the first keeps the base id
  const twice = run([{ path: 'b.go', content: 'package b\nfunc main() {\n\thttp.ListenAndServe(":1", nil)\n}\nfunc other() {\n\thttp.ListenAndServe(":1", nil)\n}' }]).filter(f => f.ruleId === 'go/http-server-no-timeouts');
  assert.strictEqual(twice.length, 2);
  assert.notStrictEqual(twice[0].fingerprint, twice[1].fingerprint, 'duplicate lines get unique fingerprints');
  const baselined = scanFiles('t', [{ path: 'a.go', content: base }], { baseline: new Set([fp1!]) });
  assert.strictEqual(baselined.findings.length, 0);
  assert.strictEqual(baselined.baselined, 1);
}

console.log(`\x1b[32m✔ request-path detection and 0.13 rule precision tests passed (${cases} cases)\x1b[0m`);
