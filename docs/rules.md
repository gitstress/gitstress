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

## supabase/unindexed-filter
<a id="supabase-unindexed-filter"></a>

**Supabase query on unindexed columns** · TypeScript, JavaScript, Python

A Supabase query such as `.eq("slug", slug)` filters on columns that no key, unique constraint or index in the SQL files covers.

Does not fire on: tables that no SQL file creates, views, tables whose security rules (RLS) filter by an indexed column, `or()`, text search and `contains`, queries that other code may extend, filters only on fixed values or on boolean, enum and status-like columns.

## mongoose/unindexed-filter
<a id="mongoose-unindexed-filter"></a>

**Mongoose query on unindexed fields** · TypeScript, JavaScript

`find`, `findOne`, `updateOne` or an aggregation filters on fields that no index of the schema covers.

Does not fire on: schemas with fields from somewhere else (a spread), `$or`, `$text` and nested fields, `$ne`, `$exists` and patterns, fields that a `createIndex` anywhere covers, filters only on fixed values or on boolean, enum and status-like fields, models with the same name.

## gorm/unindexed-filter
<a id="gorm-unindexed-filter"></a>

**GORM query on unindexed columns** · Go

A `Where("column = ?")` chain filters on columns that no index in the struct tags covers.

Does not fire on: conditions with `OR`, functions or `LIKE`, chains with scopes or joins, structs that are not known to be tables, indexes in SQL files, bool and status-like columns.

## typeorm/unindexed-filter
<a id="typeorm-unindexed-filter"></a>

**TypeORM query on unindexed columns** · TypeScript

`find`, `findOne` or `findBy` filters on columns that no `@Index`, `@Unique` or key covers.

Does not fire on: query builders, `Like` and `Not`, conditions on relations, indexes in migrations, enum, boolean and status-like columns.

## spring/query-in-loop
<a id="spring-query-in-loop"></a>

**One query per item (Spring)** · Java

A loop hands its item to a repository, EntityManager or JdbcTemplate query, directly or through other methods and files.

Does not fire on: loops that stop early (`return`, `break`), batches, lists of a fixed size, calls whose target is not certain, cached methods, `saveAll` / `findAllById`.

## jpa/lazy-load-in-loop
<a id="jpa-lazy-load-in-loop"></a>

**JPA relation loaded per item** · Java

A loop over entities reads a lazy relation, so each item sends a query of its own.

Does not fire on: relations named in a `join fetch`, `@EntityGraph`, `@BatchSize` or `@Fetch` anywhere, projects that set `default_batch_fetch_size`, reading only the id.

## jpa/unindexed-filter
<a id="jpa-unindexed-filter"></a>

**Spring Data query on unindexed columns** · Java

A method such as `findByEmail` filters on columns that no key, unique constraint or index covers.

Does not fire on: `@Query` methods, methods nobody calls, `Or` conditions, `Like`/`Containing`, foreign keys unless the database is PostgreSQL, indexes in `@Table`, Flyway SQL or Liquibase XML, projects with Liquibase YAML.

## spring/http-client-no-timeout
<a id="spring-http-client-no-timeout"></a>

**Java HTTP client without a timeout** · Java

`new RestTemplate()` or a `java.net.http` request without a timeout.

Does not fire on: classes that set any timeout or request factory, `RestTemplateBuilder`.

## laravel/query-in-loop
<a id="laravel-query-in-loop"></a>

**One query per item (Laravel)** · PHP

A loop hands its item to an Eloquent or DB query, directly or through other methods and files.

Does not fire on: loops that stop early, chunks, lists of a fixed size, relations started from an object, cached methods.

## laravel/lazy-load-in-loop
<a id="laravel-lazy-load-in-loop"></a>

**Eloquent relation loaded per item** · PHP

A loop over models reads a relation that the query of the list did not load.

Does not fire on: relations in `with()`, `load()` or `$with`, queries with unknown scopes, lists that are assigned twice, projects with automatic eager loading.

## laravel/unindexed-filter
<a id="laravel-unindexed-filter"></a>

**Eloquent query on unindexed columns** · PHP

A `where()` chain filters on columns that no index in the migrations covers.

Does not fire on: chains with scopes, closures, `orWhere` or raw SQL, foreign keys unless the database is PostgreSQL, enum, boolean and status-like columns.

## php/http-client-no-timeout
<a id="php-http-client-no-timeout"></a>

**PHP HTTP client without a timeout** · PHP

curl or Guzzle without a timeout: both wait for ever by default.

Does not fire on: classes that set any timeout, clients whose options come from a variable, the HTTP client of Laravel (30 seconds).

## efcore/query-in-loop
<a id="efcore-query-in-loop"></a>

**One query per item (Entity Framework)** · C#

A loop hands its item to a DbSet query, directly or through other methods and files.

Does not fire on: loops that stop early, chunks, lists of a fixed size, calls through interfaces with several implementations, cached methods.

## efcore/unindexed-filter
<a id="efcore-unindexed-filter"></a>

**Entity Framework query on unindexed columns** · C#

A LINQ filter uses columns that no index in the model snapshot covers.

Does not fire on: projects without a model snapshot, `||`, functions on columns, conditions on relations, bool and status-like columns.

## dotnet/http-client-per-request
<a id="dotnet-http-client-per-request"></a>

**A new HttpClient per request** · C#

A method that serves requests creates an `HttpClient`.

Does not fire on: static and cached clients, `IHttpClientFactory`, clients with a shared handler, code without a known request.

## dotnet/sync-over-async
<a id="dotnet-sync-over-async"></a>

**Blocking on an async call** · C#

`.Result`, `.Wait()` or `.GetAwaiter().GetResult()` on an `…Async` call while a request is served.

Does not fire on: code without a known request, `await`, tasks that are stored first.

## rails/query-in-loop
<a id="rails-query-in-loop"></a>

**One query per item (Rails)** · Ruby

A loop hands its item to an ActiveRecord query, directly or through other methods and files.

Does not fire on: `find_in_batches`, `each_slice`, loops that stop early, lists of a fixed size, relations started from an object, cached methods.

## rails/lazy-load-in-loop
<a id="rails-lazy-load-in-loop"></a>

**ActiveRecord relation loaded per item** · Ruby

A loop over records reads a relation that the query of the list did not load.

Does not fire on: `includes`, `preload`, `eager_load`, queries with unknown scopes, lists that are assigned twice, views.

## rails/unindexed-filter
<a id="rails-unindexed-filter"></a>

**ActiveRecord query on unindexed columns** · Ruby

`where` or `find_by` uses columns that no index in `db/schema.rb` covers.

Does not fire on: conditions as SQL text, joins, scopes, models with a default scope, boolean and status-like columns.

