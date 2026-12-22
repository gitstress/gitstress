# GitStress CLI

> Find the code that breaks under concurrency, with proof. Then measure exactly where your service saturates.

[![CI](https://github.com/gitstress/gitstress/actions/workflows/ci.yml/badge.svg)](https://github.com/gitstress/gitstress/actions/workflows/ci.yml)
[![GitStress](https://gitstress.com/api/badge/gitstress/gitstress)](https://gitstress.com/gitstress/gitstress)
[![npm](https://img.shields.io/npm/v/gitstress.svg)](https://www.npmjs.com/package/gitstress)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

GitStress does two separate jobs and never mixes them up:

| | `gitstress scan` | `gitstress measure` |
|---|---|---|
| Input | Source code (local folder or GitHub repo) | A running HTTP endpoint you own |
| Output | Concurrency bugs, each with the lines that prove it | Where throughput stops scaling, from real requests |
| Numbers | None invented. Pool sizes are quoted from config | Measured: req/s, latency, saturation point |

Static analysis can prove *that* a query has no index or *that* a call blocks the event loop. It cannot know your table sizes, traffic or hardware, so it never claims "dies at N users". That number comes from `measure`.

---

## Quickstart

```bash
npx gitstress .                                  # scan the current repo
npx gitstress fastapi/full-stack-fastapi-template  # download and scan a GitHub repo (GITHUB_TOKEN for private)
npx gitstress . --fail-on high                   # exit 1 on any high-severity finding
npx gitstress measure http://localhost:3000/api/bookings --repeat 3
```

## Let your coding agent use it

```bash
npx gitstress install
```

Claude Code, Codex, Cursor, OpenCode, GitHub Copilot and Gemini CLI then check the backend code they write. After a change they run `gitstress . --changed`, which reports only what that change introduced, check each finding against the code, and fix what is real. `install` adds two small files to the project and never overwrites one you edited. [How it works](docs/agent_skills_integration.md).

## What a finding looks like

Real output, shortened, from scanning [`fastapi/full-stack-fastapi-template`](https://github.com/fastapi/full-stack-fastapi-template):

```
HIGH   Item is filtered on owner_id, which no index covers
       backend/app/api/routes/items.py:32 in read_items()  [sqlalchemy/unindexed-filter · likely]
       query
     32 │             .where(Item.owner_id == current_user.id)
       schema — backend/app/models.py:87
        Item — indexed columns: [id] · composite indexes: none
       Proven:
         • `.where(Item.owner_id == current_user.id)` filters Item on `owner_id`.
         • Item (backend/app/models.py:87) has no primary key, unique constraint or index whose first column is `owner_id`.
         • `owner_id` is a foreign key; PostgreSQL and SQLite do not index foreign keys automatically.
         • The query runs while serving a request.
       Assumes:
         • The item table grows large (thousands+ rows). On small tables a sequential scan is cheap.
         • No index was created outside this repository, by hand in the database. Its migrations were read too.
       Fix: Add an index on Item(owner_id) and create a migration.
       Verify: EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM "item" WHERE "owner_id" = $1;  -- "Seq Scan" confirms, "Index Scan" refutes
```

Every finding separates **Proven** (true from the code alone) from **Assumes** (what the scanner cannot see), and includes a command that confirms or refutes it.

## Rules

<!-- rules:start -->
| Rule | Fires when | Does not fire on |
|---|---|---|
| [`prisma/unindexed-filter`](docs/rules.md#prisma-unindexed-filter) | A Prisma query filters on columns that no @id, @unique or index covers. | filters only on low-cardinality columns (enums, booleans, status/type-like names), negation and text-search operators (`not`, `notIn`, `contains`, `startsWith`, `search`), filters inside Json columns, variable or OR/AND/NOT `where`, relation filters, unknown fields, `findUnique`, MySQL foreign keys, indexes that exist only in a SQL migration, repos without schema.prisma |
| [`drizzle/unindexed-filter`](docs/rules.md#drizzle-unindexed-filter) | A Drizzle where() filters on columns that no primary key, unique constraint or index covers. | filters only on low-cardinality columns (enums, booleans, status/type-like names), `or()`, `like`/`ilike`/`ne`, raw `sql`, joins across tables, MySQL foreign keys, indexes that exist only in a SQL migration, duplicate table names |
| [`django/unindexed-filter`](docs/rules.md#django-unindexed-filter) | A Django ORM filter uses fields with no db_index, unique, foreign key or Meta index. | filters only on low-cardinality columns (enums, booleans, status/type-like names), foreign keys (Django indexes them), SlugField, `unique`/`db_index`/Meta indexes, indexes that exist only in a migration, `icontains`-style lookups, relation traversals, Q objects, `**kwargs`, duplicate model names |
| [`sqlalchemy/unindexed-filter`](docs/rules.md#sqlalchemy-unindexed-filter) | A SQLAlchemy / SQLModel where() or filter() uses columns with no index. | filters only on low-cardinality columns (enums, booleans, status/type-like names), `or_`/`not_`/`|`, `like`/`!=`, joins across models, indexes that exist only in an Alembic migration, SQLModel classes without `table=True`, pandas `where` |
| [`js/sequential-db-await-in-loop`](docs/rules.md#js-sequential-db-await-in-loop) | A for loop awaits one database round-trip per item instead of batching. | batched loops (`i += BATCH`, `for (const chunk of …)`), search loops that `return`/`break`, queries that do not use the loop item, `Map.get`, `fetch`, file I/O, `while` pagination, awaits inside callbacks, `Promise.all` |
| [`node/client-per-request`](docs/rules.md#node-client-per-request) | A request handler constructs a new PrismaClient / pool / Redis / Mongo client. | module-level clients, `globalThis`/`??=` caches, `if (!client)` guards, factories outside handlers |
| [`node/blocking-call-in-handler`](docs/rules.md#node-blocking-call-in-handler) | fs/child_process/zlib *Sync calls inside a request handler block the event loop. | async APIs, `existsSync`, sync calls at module load time, scripts and seeds |
| [`node/sync-crypto`](docs/rules.md#node-sync-crypto) | bcrypt *Sync, pbkdf2Sync or scryptSync block the event loop. | async APIs, unrelated functions named `hashSync`, scripts/seeds/migrations |
| [`go/default-transport-idle-pool`](docs/rules.md#go-default-transport-idle-pool) | Outbound HTTP through DefaultTransport churns connections past 2 concurrent requests per host. | proxies and clients with `Transport` set, code that tunes or replaces DefaultTransport, files that only name `https://` hosts (HTTP/2 shares one connection) |
| [`go/http-client-no-timeout`](docs/rules.md#go-http-client-no-timeout) | Outbound HTTP through a client with no Timeout and no context deadline. | clients with `Timeout`, `.Timeout =` assigned later, functions that set a context deadline |
| [`go/http-server-no-timeouts`](docs/rules.md#go-http-server-no-timeouts) | ListenAndServe / http.Server without ReadHeaderTimeout or ReadTimeout. | servers with ReadHeaderTimeout/ReadTimeout (in the literal or assigned), `Run` on non-gin values |
| [`go/response-body-not-closed`](docs/rules.md#go-response-body-not-closed) | A response is discarded or its body is never closed, so its connection is not reused. | deferred `Body.Close()`, responses returned or passed on, bodies given to a close helper, HEAD requests, non-HTTP methods named `Get` |
| [`go/blocking-under-lock`](docs/rules.md#go-blocking-under-lock) | Network, database, sleep or a blocking channel send while a mutex is held. | I/O after `Unlock()`, sends in `select` with `default`, sends on buffered channels outside a loop over consumers, channels whose capacity is unknown, goroutines started under the lock, `r.URL.Query()`, channel receives |
| [`go/sql-pool-defaults`](docs/rules.md#go-sql-pool-defaults) | No SetMaxOpenConns / SetMaxIdleConns: unlimited connections, 2 kept idle. | repos that call SetMaxOpenConns and SetMaxIdleConns anywhere; SQLite gets SQLite-specific advice |
| [`python/blocking-in-async`](docs/rules.md#python-blocking-in-async) | requests, time.sleep, urlopen, subprocess or psycopg2 inside a coroutine. | sync `def`, `asyncio.to_thread`/`run_in_executor`, nested sync helpers |
| [`python/requests-no-timeout`](docs/rules.md#python-requests-no-timeout) | requests.get/post/… without timeout= inside a request handler. | `timeout=` given, `**kwargs`, code outside handlers, `async def` (covered by python/blocking-in-async) |
<!-- rules:end -->

Each rule has true-positive and look-alike cases in [`test/scan_rules_test.ts`](test/scan_rules_test.ts) and [`test/scan_rules_more_test.ts`](test/scan_rules_more_test.ts). Test files, comments, `node_modules`, `vendor` and build output are skipped.

Severity is **high** when the code runs on a request path: Next.js route handlers, `pages/api`, Express/Fastify/Koa/Hono routes, tRPC procedures, NestJS controllers, server actions, Remix/SvelteKit loaders, Go handlers, Python route decorators and Django/DRF views. Same-file helpers called from those count too.

**Capacity inputs**: the scan also reports pool sizes that bound concurrency (Prisma `connection_limit`, `pg` Pool `max`, SQLAlchemy `pool_size + max_overflow`, Go `SetMaxOpenConns`), each marked `configured` (quoted from the repo) or `default`.

**Checked against real code**: every rule is run against a corpus of popular open-source repositories. Findings are then checked against the source, starting with the high-severity ones. Each verdict, its reason, who reviewed it, and what has not been reviewed yet are published in [gitstress-benchmark](https://github.com/gitstress/gitstress-benchmark).

## In CI

GitHub Action (findings appear as annotations on the pull request):

```yaml
- uses: actions/checkout@v4
- uses: gitstress/gitstress@v0.13
  with:
    fail-on: high                       # high | medium | low | none
    baseline: .gitstress-baseline.json  # optional: only report new findings
    upload-sarif: false                 # true = also send to GitHub code scanning
```

Any other CI:

```bash
npx gitstress . --format sarif --output gitstress.sarif   # SARIF 2.1.0 for code-scanning tools
npx gitstress . --format github                           # GitHub workflow annotations
npx gitstress . --changed --base origin/main --fail-on high   # fail only on what the branch adds (needs git history)
npx gitstress . --write-baseline .gitstress-baseline.json # accept today's findings...
npx gitstress . --baseline .gitstress-baseline.json --fail-on medium   # ...and fail only on new ones
```

Silence a finding with a comment on the line or the line above: `// gitstress-ignore` (all rules) or `# gitstress-ignore: go/http-server-no-timeouts`. Silence a file with `gitstress-ignore-file` in its first 5 lines. Findings are fingerprinted by rule, file and the normalized code line, so baselines survive unrelated edits.

## Measuring saturation

```bash
gitstress measure http://localhost:3000/api/checkout -X POST -d '{"cart":1}' -H 'Content-Type: application/json'
```

Concurrency doubles each stage (1, 2, 4, 8, …) until latency shows queueing, errors exceed 1%, or p99 passes `--slo`. Real output against `gitstress-benchmark/archetypes/02` (a server with 10 database connections), some stages trimmed:

```
   c=   1       9 req/s  p50   109.5 ms  p99   114.8 ms  errors 0%
   c=   8      73 req/s  p50   109.2 ms  p99   124.0 ms  errors 0%
   c=  16      90 req/s  p50   195.8 ms  p99   230.9 ms  errors 0%
   c=  64      89 req/s  p50   659.2 ms  p99   858.3 ms  errors 0%
Saturates at ~10 concurrent requests (90 req/s peak × 109 ms fastest latency = 9.8).
```

The saturation point is N* = peak throughput × the fastest latency observed before queueing (asymptotic bound analysis for closed systems). Both inputs are measured. Error and SLO limits are located by bisecting between stages. A Little's Law check (concurrency ≈ throughput × latency) warns when the load generator itself was the bottleneck.

### Catch capacity regressions

```bash
gitstress measure http://localhost:3000/api/feed --repeat 3 --save capacity.json        # on main
gitstress measure http://localhost:3000/api/feed --repeat 3 --compare capacity.json --fail-on-drop 15   # on the PR
```

Comparisons use the median of the runs, because single load tests are noisy. Run both on the same machine type.

`measure` only targets localhost and private networks unless you pass `--allow-remote`. Only load-test services you own.

## Library

```ts
import { scanGitHubRepo, scanDirectory, measure, toSarif } from 'gitstress';
const result = await scanGitHubRepo('fastapi', 'full-stack-fastapi-template');
```

## Options

Run `gitstress --help` for every flag, and `gitstress rules` for the rule list. `verify` and `bench` are aliases of `measure`. `--legacy` runs the previous model-based report (deprecated: it can report numbers not backed by code or measurement).

## Limits

- Static scan: no table sizes, traffic, latency or deployed config. It finds where code will break, not how many users it takes.
- No call graph across files: a helper in another file that a handler calls is treated as off the request path (lower severity, never a missed finding for the index rules).
- Not yet covered: TypeORM, Sequelize and Knex models; queries written as raw SQL; SQLAlchemy and SQLModel columns inherited from a parent class or mixin; Rust, PHP, Ruby, Java, Elixir.
- `measure` tests one endpoint at a time from one machine. Production capacity also depends on replicas, the database shared across them, and traffic mix.

## Tests

```bash
npm test     # rule precision cases, formats and CLI exit codes, --changed and install on real git repositories, measure against servers of known capacity, tar reader
```

## License

See [LICENSE](LICENSE).
