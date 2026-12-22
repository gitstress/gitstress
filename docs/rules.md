# Rules

Generated from `src/truth/rules/catalog.ts` by `npm run docs`. Each rule fires only when everything it states is proven from the code; what it deliberately ignores is listed so false positives can be reported precisely.

Findings in code that never serves traffic are dropped for every rule: migrations, seeds, scripts, CLIs, Django management commands and test utilities (the scan reports how many).

Silence a finding with `// gitstress-ignore` (or `# gitstress-ignore: <rule-id>`) on the line or the line above, or a whole file with `gitstress-ignore-file` in its first 5 lines.

## prisma/unindexed-filter
<a id="prisma-unindexed-filter"></a>

**Prisma query on unindexed columns** · TypeScript, JavaScript

A Prisma query filters on columns that no @id, @unique or index covers.

Does not fire on: filters only on low-cardinality columns (enums, booleans, status/type-like names), negation and text-search operators (`not`, `notIn`, `contains`, `startsWith`, `search`), filters inside Json columns, variable or OR/AND/NOT `where`, relation filters, unknown fields, `findUnique`, MySQL foreign keys, indexes that exist only in a SQL migration, repos without schema.prisma.

## drizzle/unindexed-filter
<a id="drizzle-unindexed-filter"></a>

**Drizzle query on unindexed columns** · TypeScript, JavaScript

A Drizzle where() filters on columns that no primary key, unique constraint or index covers.

Does not fire on: filters only on low-cardinality columns (enums, booleans, status/type-like names), `or()`, `like`/`ilike`/`ne`, raw `sql`, joins across tables, MySQL foreign keys, indexes that exist only in a SQL migration, duplicate table names.

## django/unindexed-filter
<a id="django-unindexed-filter"></a>

**Django query on unindexed fields** · Python

A Django ORM filter uses fields with no db_index, unique, foreign key or Meta index.

Does not fire on: filters only on low-cardinality columns (enums, booleans, status/type-like names), foreign keys (Django indexes them), SlugField, `unique`/`db_index`/Meta indexes, indexes that exist only in a migration, `icontains`-style lookups, relation traversals, Q objects, `**kwargs`, duplicate model names.

## sqlalchemy/unindexed-filter
<a id="sqlalchemy-unindexed-filter"></a>

**SQLAlchemy query on unindexed columns** · Python

A SQLAlchemy / SQLModel where() or filter() uses columns with no index.

Does not fire on: filters only on low-cardinality columns (enums, booleans, status/type-like names), `or_`/`not_`/`|`, `like`/`!=`, joins across models, indexes that exist only in an Alembic migration, SQLModel classes without `table=True`, pandas `where`.

## js/sequential-db-await-in-loop
<a id="js-sequential-db-await-in-loop"></a>

**Database call awaited per loop iteration** · TypeScript, JavaScript

A for loop awaits one database round-trip per item instead of batching.

Does not fire on: batched loops (`i += BATCH`, `for (const chunk of …)`), search loops that `return`/`break`, queries that do not use the loop item, `Map.get`, `fetch`, file I/O, `while` pagination, awaits inside callbacks, `Promise.all`.

## node/client-per-request
<a id="node-client-per-request"></a>

**Database client created per request** · TypeScript, JavaScript

A request handler constructs a new PrismaClient / pool / Redis / Mongo client.

Does not fire on: module-level clients, `globalThis`/`??=` caches, `if (!client)` guards, factories outside handlers.

## node/blocking-call-in-handler
<a id="node-blocking-call-in-handler"></a>

**Synchronous call in request handler** · TypeScript, JavaScript

fs/child_process/zlib *Sync calls inside a request handler block the event loop.

Does not fire on: async APIs, `existsSync`, sync calls at module load time, scripts and seeds.

## node/sync-crypto
<a id="node-sync-crypto"></a>

**Synchronous password hashing** · TypeScript, JavaScript

bcrypt *Sync, pbkdf2Sync or scryptSync block the event loop.

Does not fire on: async APIs, unrelated functions named `hashSync`, scripts/seeds/migrations.

## go/default-transport-idle-pool
<a id="go-default-transport-idle-pool"></a>

**http.DefaultTransport keeps 2 idle connections per host** · Go

Outbound HTTP through DefaultTransport churns connections past 2 concurrent requests per host.

Does not fire on: proxies and clients with `Transport` set, code that tunes or replaces DefaultTransport, files that only name `https://` hosts (HTTP/2 shares one connection).

## go/http-client-no-timeout
<a id="go-http-client-no-timeout"></a>

**HTTP client without timeout** · Go

Outbound HTTP through a client with no Timeout and no context deadline.

Does not fire on: clients with `Timeout`, `.Timeout =` assigned later, functions that set a context deadline.

## go/http-server-no-timeouts
<a id="go-http-server-no-timeouts"></a>

**HTTP server without read timeouts** · Go

ListenAndServe / http.Server without ReadHeaderTimeout or ReadTimeout.

Does not fire on: servers with ReadHeaderTimeout/ReadTimeout (in the literal or assigned), `Run` on non-gin values.

## go/response-body-not-closed
<a id="go-response-body-not-closed"></a>

**HTTP response body not closed** · Go

A response is discarded or its body is never closed, so its connection is not reused.

Does not fire on: deferred `Body.Close()`, responses returned or passed on, bodies given to a close helper, HEAD requests, non-HTTP methods named `Get`.

## go/blocking-under-lock
<a id="go-blocking-under-lock"></a>

**Blocking call while holding a mutex** · Go

Network, database, sleep or a blocking channel send while a mutex is held.

Does not fire on: I/O after `Unlock()`, sends in `select` with `default`, sends on buffered channels outside a loop over consumers, channels whose capacity is unknown, goroutines started under the lock, `r.URL.Query()`, channel receives.

## go/sql-pool-defaults
<a id="go-sql-pool-defaults"></a>

**database/sql pool left at defaults** · Go

No SetMaxOpenConns / SetMaxIdleConns: unlimited connections, 2 kept idle.

Does not fire on: repos that call SetMaxOpenConns and SetMaxIdleConns anywhere; SQLite gets SQLite-specific advice.

## python/blocking-in-async
<a id="python-blocking-in-async"></a>

**Blocking call inside async def** · Python

requests, time.sleep, urlopen, subprocess or psycopg2 inside a coroutine.

Does not fire on: sync `def`, `asyncio.to_thread`/`run_in_executor`, nested sync helpers.

## python/requests-no-timeout
<a id="python-requests-no-timeout"></a>

**requests call without timeout in a view** · Python

requests.get/post/… without timeout= inside a request handler.

Does not fire on: `timeout=` given, `**kwargs`, code outside handlers, `async def` (covered by python/blocking-in-async).

