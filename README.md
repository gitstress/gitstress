<div align="center">

<img src="docs/media/logo.svg" width="72" height="72" alt="">

# GitStress

**Find the first line that breaks under load.**<br>
Point it at a repo. Get the exact line, the proof and the fix.

[![npm](https://img.shields.io/npm/v/gitstress.svg?color=1c1b1a&label=npm)](https://www.npmjs.com/package/gitstress)
[![CI](https://github.com/gitstress/gitstress/actions/workflows/ci.yml/badge.svg)](https://github.com/gitstress/gitstress/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-1c1b1a.svg)](LICENSE)

<a href="https://gitstress.com"><img src="docs/media/website.webp" width="960" alt="Typing a repository on gitstress.com: requests queue behind a query without an index, the fix clears the queue, and each question about it is answered below"></a>

**[Try it in your browser](https://gitstress.com)**, or replace `hub` with `stress` in any GitHub URL.

</div>

## Start

```bash
npx gitstress .
```

No account, no config, and your code stays on your computer. It reads TypeScript, JavaScript, Python, Go, Java, C#, PHP and Ruby.

<div align="center"><img src="docs/media/cli.webp" width="720" alt="npx gitstress in a terminal: two problems, each with its line, why it matters and the fix"></div>

## What it finds

| | |
|---|---|
| **Searches without an index** | Fast with 100 rows, slow with 100,000 |
| **One query per item** | A database call inside a loop |
| **Code that freezes the server** | Hashing, file reads or `time.sleep` while everybody waits |
| **Locks held too long** | One slow client holds up all the others |
| **Connections that pile up** | A new client per request, bodies never closed, no timeouts |

It knows the frameworks:

| | |
|---|---|
| **TypeScript, JavaScript** | Next.js, NestJS, Express, Prisma, Drizzle, TypeORM, Supabase, Mongoose |
| **Python** | FastAPI, Django, Flask, SQLAlchemy |
| **Go** | net/http, Gin, Echo, Chi, GORM |
| **Java** | Spring Boot, JAX-RS, JPA and Hibernate |
| **C#** | ASP.NET Core, Entity Framework Core |
| **PHP** | Laravel, Eloquent |
| **Ruby** | Rails, ActiveRecord |

For Java, C#, PHP and Ruby it follows a request from its address through your classes, and prints every step on the way:

```text
Path    POST /orders/many → OrderController.many → OrderServiceImpl.many → Pricing.price() → Pricing.lookup()
```

[All 33 rules](docs/rules.md), and what each one deliberately leaves alone.

## Let your AI use it

```bash
npx gitstress install
```

Claude Code, Codex, Cursor, OpenCode, GitHub Copilot and Gemini CLI then check the backend code they write. They run `gitstress . --changed`, which reports only what their change brought in. [How it works](docs/agent_skills_integration.md).

## Stop problems in pull requests

```yaml
- uses: actions/checkout@v4
- uses: gitstress/gitstress@v0.14
  with:
    fail-on: high
```

## Let PostgreSQL judge

A missing index is easy to claim. This asks the database instead:

```bash
npx -p gitstress -p @electric-sql/pglite gitstress prove .
```

It runs your own SQL migrations in a real PostgreSQL in memory, fills the table with made-up rows, and times the search twice, without and with the suggested index. PostgreSQL then confirms the finding or contradicts it. Nothing leaves your computer, and your database is not touched.

Works with Prisma, Drizzle, Supabase and other SQL migrations for PostgreSQL. It cannot know how large your tables really are.

## Find the real limit

A scan can prove *that* a line breaks, never *at how many users*. For that, start your app and measure it:

```bash
npx gitstress measure http://localhost:3000/api/login
```

```
   c=   1       7 req/s  p50   149.1 ms  p99   175.7 ms  errors 0%
   c=   2       6 req/s  p50   310.1 ms  p99   531.7 ms  errors 0%
   c=   4       6 req/s  p50   615.2 ms  p99   656.4 ms  errors 0%

  Saturates at ~1 concurrent requests (7 req/s peak × 151 ms fastest latency = 1.0).
```

Real output from [a small server that hashes on the main thread](https://github.com/gitstress/gitstress-benchmark). More clients only wait longer.

## Can you trust it?

- **Every finding shows its proof**: the lines, what follows from them, and what the scanner cannot see.
- **No invented numbers.** Load numbers come only from `measure`.
- **It is tested on 56 popular projects**, and we [publish what it got wrong](https://gitstress.com/benchmark), not only what it got right.
- **The fixes are measured** on several computers, with exact confidence intervals: [gitstress-benchmark](https://github.com/gitstress/gitstress-benchmark).

<details>
<summary><b>A finding with all its proof</b> (<code>--details</code>)</summary>

Shortened, from [`fastapi/full-stack-fastapi-template`](https://github.com/fastapi/full-stack-fastapi-template):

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

</details>

<details>
<summary><b>Every rule, and what it does not report</b></summary>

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
| [`supabase/unindexed-filter`](docs/rules.md#supabase-unindexed-filter) | A Supabase query such as `.eq("slug", slug)` filters on columns that no key, unique constraint or index in the SQL files covers. | tables that no SQL file creates, views, tables whose security rules (RLS) filter by an indexed column, `or()`, text search and `contains`, queries that other code may extend, filters only on fixed values or on boolean, enum and status-like columns |
| [`mongoose/unindexed-filter`](docs/rules.md#mongoose-unindexed-filter) | `find`, `findOne`, `updateOne` or an aggregation filters on fields that no index of the schema covers. | schemas with fields from somewhere else (a spread), `$or`, `$text` and nested fields, `$ne`, `$exists` and patterns, fields that a `createIndex` anywhere covers, filters only on fixed values or on boolean, enum and status-like fields, models with the same name |
| [`gorm/unindexed-filter`](docs/rules.md#gorm-unindexed-filter) | A `Where("column = ?")` chain filters on columns that no index in the struct tags covers. | conditions with `OR`, functions or `LIKE`, chains with scopes or joins, structs that are not known to be tables, indexes in SQL files, bool and status-like columns |
| [`typeorm/unindexed-filter`](docs/rules.md#typeorm-unindexed-filter) | `find`, `findOne` or `findBy` filters on columns that no `@Index`, `@Unique` or key covers. | query builders, `Like` and `Not`, conditions on relations, indexes in migrations, enum, boolean and status-like columns |
| [`spring/query-in-loop`](docs/rules.md#spring-query-in-loop) | A loop hands its item to a repository, EntityManager or JdbcTemplate query, directly or through other methods and files. | loops that stop early (`return`, `break`), batches, lists of a fixed size, calls whose target is not certain, cached methods, `saveAll` / `findAllById` |
| [`jpa/lazy-load-in-loop`](docs/rules.md#jpa-lazy-load-in-loop) | A loop over entities reads a lazy relation, so each item sends a query of its own. | relations named in a `join fetch`, `@EntityGraph`, `@BatchSize` or `@Fetch` anywhere, projects that set `default_batch_fetch_size`, reading only the id |
| [`jpa/unindexed-filter`](docs/rules.md#jpa-unindexed-filter) | A method such as `findByEmail` filters on columns that no key, unique constraint or index covers. | `@Query` methods, methods nobody calls, `Or` conditions, `Like`/`Containing`, foreign keys unless the database is PostgreSQL, indexes in `@Table`, Flyway SQL or Liquibase XML, projects with Liquibase YAML |
| [`spring/http-client-no-timeout`](docs/rules.md#spring-http-client-no-timeout) | `new RestTemplate()` or a `java.net.http` request without a timeout. | classes that set any timeout or request factory, `RestTemplateBuilder` |
| [`laravel/query-in-loop`](docs/rules.md#laravel-query-in-loop) | A loop hands its item to an Eloquent or DB query, directly or through other methods and files. | loops that stop early, chunks, lists of a fixed size, relations started from an object, cached methods |
| [`laravel/lazy-load-in-loop`](docs/rules.md#laravel-lazy-load-in-loop) | A loop over models reads a relation that the query of the list did not load. | relations in `with()`, `load()` or `$with`, queries with unknown scopes, lists that are assigned twice, projects with automatic eager loading |
| [`laravel/unindexed-filter`](docs/rules.md#laravel-unindexed-filter) | A `where()` chain filters on columns that no index in the migrations covers. | chains with scopes, closures, `orWhere` or raw SQL, foreign keys unless the database is PostgreSQL, enum, boolean and status-like columns |
| [`php/http-client-no-timeout`](docs/rules.md#php-http-client-no-timeout) | curl or Guzzle without a timeout: both wait for ever by default. | classes that set any timeout, clients whose options come from a variable, the HTTP client of Laravel (30 seconds) |
| [`efcore/query-in-loop`](docs/rules.md#efcore-query-in-loop) | A loop hands its item to a DbSet query, directly or through other methods and files. | loops that stop early, chunks, lists of a fixed size, calls through interfaces with several implementations, cached methods |
| [`efcore/unindexed-filter`](docs/rules.md#efcore-unindexed-filter) | A LINQ filter uses columns that no index in the model snapshot covers. | projects without a model snapshot, `||`, functions on columns, conditions on relations, bool and status-like columns |
| [`dotnet/http-client-per-request`](docs/rules.md#dotnet-http-client-per-request) | A method that serves requests creates an `HttpClient`. | static and cached clients, `IHttpClientFactory`, clients with a shared handler, code without a known request |
| [`dotnet/sync-over-async`](docs/rules.md#dotnet-sync-over-async) | `.Result`, `.Wait()` or `.GetAwaiter().GetResult()` on an `…Async` call while a request is served. | code without a known request, `await`, tasks that are stored first |
| [`rails/query-in-loop`](docs/rules.md#rails-query-in-loop) | A loop hands its item to an ActiveRecord query, directly or through other methods and files. | `find_in_batches`, `each_slice`, loops that stop early, lists of a fixed size, relations started from an object, cached methods |
| [`rails/lazy-load-in-loop`](docs/rules.md#rails-lazy-load-in-loop) | A loop over records reads a relation that the query of the list did not load. | `includes`, `preload`, `eager_load`, queries with unknown scopes, lists that are assigned twice, views |
| [`rails/unindexed-filter`](docs/rules.md#rails-unindexed-filter) | `where` or `find_by` uses columns that no index in `db/schema.rb` covers. | conditions as SQL text, joins, scopes, models with a default scope, boolean and status-like columns |
<!-- rules:end -->

Severity is **high** when the code runs on a request path: Next.js route handlers, `pages/api`, Express/Fastify/Koa/Hono routes, tRPC procedures, NestJS controllers, server actions, Remix/SvelteKit loaders, Go handlers, Python route decorators and Django/DRF views. Same-file helpers called from those count too.

**Capacity inputs**: the scan also reports pool sizes that bound concurrency (Prisma `connection_limit`, `pg` Pool `max`, SQLAlchemy `pool_size + max_overflow`, Go `SetMaxOpenConns`), each marked `configured` (quoted from the repo) or `default`.

Each rule has cases that must be found and look-alikes that must not, in [`test/scan_rules_test.ts`](test/scan_rules_test.ts) and [`test/scan_rules_more_test.ts`](test/scan_rules_more_test.ts).

</details>

<details>
<summary><b>More for CI</b>: baselines, SARIF, silencing a finding</summary>

GitHub Action (findings appear as annotations on the pull request):

```yaml
- uses: actions/checkout@v4
- uses: gitstress/gitstress@v0.14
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

</details>

<details>
<summary><b>More about measuring</b></summary>

Concurrency doubles each stage until latency shows queueing, errors exceed 1%, or p99 passes `--slo`. The saturation point is peak throughput × the fastest latency observed before queueing; both are measured. A Little's Law check warns when the load generator itself was the bottleneck.

### Catch capacity regressions

```bash
gitstress measure http://localhost:3000/api/feed --repeat 3 --save capacity.json        # on main
gitstress measure http://localhost:3000/api/feed --repeat 3 --compare capacity.json --fail-on-drop 15   # on the PR
```

Comparisons use the median of the runs, because single load tests are noisy. Run both on the same machine type.

`measure` only targets localhost and private networks unless you pass `--allow-remote`. Only load-test services you own.

</details>

<details>
<summary><b>Use it as a library</b></summary>

```ts
import { scanGitHubRepo, scanDirectory, measure, toSarif } from 'gitstress';
const result = await scanGitHubRepo('fastapi', 'full-stack-fastapi-template');
```

</details>

## Options

Run `gitstress --help` for every flag, and `gitstress rules` for the rule list. `verify` and `bench` are aliases of `measure`. `--legacy` runs the previous model-based report (deprecated: it can report numbers not backed by code or measurement).

## Limits

- Static scan: no table sizes, traffic, latency or deployed config. It finds where code will break, not how many users it takes.
- Calls are followed across files in Java, C#, PHP and Ruby. In TypeScript, Python and Go a helper in another file counts as off the request path (lower severity, never a missed finding for the index rules).
- Not yet covered: Sequelize and Knex models; queries written as raw SQL; SQLAlchemy and SQLModel columns inherited from a parent class or mixin; Rust, Kotlin, Elixir.
- It is sometimes wrong. [These are the findings we checked](https://gitstress.com/benchmark), with every mistake.
- `measure` tests one endpoint at a time from one machine. Production capacity also depends on replicas, the database shared across them, and traffic mix.

## Contributing

A wrong finding is the most useful bug report: [tell us the line](https://github.com/gitstress/gitstress/issues). To work on the code, see [CONTRIBUTING.md](CONTRIBUTING.md) and run `npm test`.

## Support

GitStress is free. If it saved you an evening:

<a href="https://buymeacoffee.com/kilopal"><img src="docs/media/coffee.svg" width="232" height="60" alt="Buy me a coffee"></a>

[Apache-2.0](LICENSE)
