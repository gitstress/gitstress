/**
 * Lets PostgreSQL judge the "no index covers this" findings.
 *
 * The scanner reads schemas and migrations as text and can misread them. Here the project's own SQL migrations are
 * run in a real PostgreSQL in memory (PGlite), the table is filled with generated rows, and the planner is asked for
 * the query of the finding, first as the project has it and then with the suggested index:
 *
 *   confirmed   it reads the whole table, and uses the suggested index once that is there
 *   covered     it already finds the rows quickly with an index: the finding is wrong
 *   useless     the suggested index is not used, or hardly makes it faster: the advice is wrong
 *   unknown     it could not be asked, with the reason
 *
 * Nothing of the scanner's own reading of the indexes is used, or its mistakes would only be repeated. What the answer
 * does not say is how large the table is in production: the rows are made up.
 */

import type { Finding } from './types';

/** The part of PGlite that is used, so that the package itself is needed only by those who run this. */
export interface Postgres {
  query<T = Record<string, unknown>>(sql: string): Promise<{ rows: T[] }>;
  exec(sql: string): Promise<unknown>;
  close(): Promise<void>;
}
export type Verdict = 'confirmed' | 'covered' | 'useless' | 'unknown';
export interface Proof {
  finding: Finding; verdict: Verdict;
  /** Why it is unknown, or which index PostgreSQL uses. */
  detail: string;
  rows?: number; beforeMs?: number; afterMs?: number;
}
export interface ProveResult { engine: string | null; migrations: Array<{ root: string; files: number; statements: number; failed: number }>; proofs: Proof[] }
type File = { path: string; content: string };

const ROWS = 50_000, SAME = 50; // each searched value is found in this many rows

/* ------------------------------------------------------------ reading SQL files */

/** The statements of an SQL text. Semicolons in strings, names, comments and $$ bodies $$ end nothing. */
export function statements(sql: string): string[] {
  const out: string[] = [];
  let from = 0, i = 0;
  while (i < sql.length) {
    const c = sql[i];
    if (c === '-' && sql[i + 1] === '-') { const e = sql.indexOf('\n', i); i = e < 0 ? sql.length : e; continue; }
    if (c === '/' && sql[i + 1] === '*') { let depth = 1; i += 2; while (i < sql.length && depth) { if (sql.startsWith('/*', i)) { depth++; i += 2; } else if (sql.startsWith('*/', i)) { depth--; i += 2; } else i++; } continue; }
    if (c === "'" || c === '"') {
      const escapes = c === "'" && /[eE]/.test(sql[i - 1] ?? '') && !/\w/.test(sql[i - 2] ?? '');
      i++;
      while (i < sql.length) { if (escapes && sql[i] === '\\') { i += 2; continue; } if (sql[i] === c) { if (sql[i + 1] === c) { i += 2; continue; } break; } i++; }
      i++; continue;
    }
    const tag = c === '$' && !/\w/.test(sql[i - 1] ?? '') ? /^\$(?:[A-Za-z_]\w*)?\$/.exec(sql.slice(i, i + 64))?.[0] : undefined;
    if (tag) { const e = sql.indexOf(tag, i + tag.length); i = e < 0 ? sql.length : e + tag.length; continue; }
    if (c === ';') { out.push(sql.slice(from, i)); from = i + 1; }
    i++;
  }
  out.push(sql.slice(from));
  return out.map(s => s.trim()).filter(s => s.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, '').trim());
}

/** Without the comments in front of it. */
const bare = (s: string) => s.replace(/^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)+/, '');
/** The forward direction: goose, dbmate and sql-migrate keep both in one file. */
const forward = (sql: string) => sql.split(/^--\s*(?:\+goose Down|migrate:down|\+migrate Down)/im)[0];

/**
 * Folders of SQL migrations, each in the order in which the project runs them: Prisma (one folder per migration),
 * Drizzle and most other tools (a number or a date in front of the name).
 */
export function migrationSets(files: File[]): Array<{ root: string; files: File[] }> {
  const sets = new Map<string, File[]>();
  for (const f of files) {
    if (!/\.sql$/i.test(f.path) || /\.down\.sql$|(^|\/)down\.sql$/i.test(f.path)) continue;
    const m = /^(.*?)\/?([^/]*\d{3,}[^/]*)\/migration\.sql$/i.exec(f.path) ?? /^(.*?)\/?(V?\d{3,}[^/]*\.sql)$/i.exec(f.path);
    if (!m || !/(^|\/)(\w*migrations?|migrate|drizzle)(\/|$)/i.test(m[1])) continue;
    sets.set(m[1], [...(sets.get(m[1]) ?? []), f]);
  }
  // Prisma compares the names as text; the numbers of other tools need not have the same length
  const order = new Intl.Collator('en', { numeric: true }), prisma = (p: string) => /\/migration\.sql$/i.test(p);
  return [...sets].map(([root, list]) => ({ root, files: list.sort((a, b) => prisma(a.path) ? (a.path < b.path ? -1 : 1) : order.compare(a.path, b.path)) }));
}

/** How close two files are: migrations belong to the schema next to them. */
const nearness = (a: string, b: string) => { const x = a.split('/'), y = b.split('/'); let n = 0; while (n < x.length && x[n] === y[n]) n++; return n; };

/* ------------------------------------------------------------ the database */

const name = (s: string) => `"${s.replace(/"/g, '""')}"`;
const text = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** What Supabase has before the first migration: its roles, the users, the files, and who is asking. */
const SUPABASE = `
CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN; CREATE ROLE authenticator NOLOGIN; CREATE ROLE supabase_admin NOLOGIN; CREATE ROLE supabase_auth_admin NOLOGIN; CREATE ROLE supabase_storage_admin NOLOGIN; CREATE ROLE dashboard_user NOLOGIN;
CREATE SCHEMA auth; CREATE SCHEMA storage; CREATE SCHEMA extensions; CREATE SCHEMA realtime; CREATE SCHEMA graphql_public; CREATE SCHEMA vault; CREATE SCHEMA private;
CREATE TABLE auth.users (id uuid PRIMARY KEY, instance_id uuid, aud varchar(255), role varchar(255), email varchar(255), phone text, encrypted_password varchar(255), raw_app_meta_data jsonb, raw_user_meta_data jsonb, is_super_admin boolean, is_anonymous boolean, is_sso_user boolean, email_confirmed_at timestamptz, confirmed_at timestamptz, invited_at timestamptz, last_sign_in_at timestamptz, banned_until timestamptz, deleted_at timestamptz, created_at timestamptz, updated_at timestamptz);
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS 'SELECT NULL::uuid'; CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS 'SELECT NULL::text'; CREATE FUNCTION auth.email() RETURNS text LANGUAGE sql STABLE AS 'SELECT NULL::text'; CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS 'SELECT NULL::jsonb';
CREATE TABLE storage.buckets (id text PRIMARY KEY, name text, owner uuid, public boolean, avif_autodetection boolean, file_size_limit bigint, allowed_mime_types text[], created_at timestamptz, updated_at timestamptz);
CREATE TABLE storage.objects (id uuid PRIMARY KEY, bucket_id text, name text, owner uuid, owner_id text, metadata jsonb, path_tokens text[], version text, created_at timestamptz, updated_at timestamptz, last_accessed_at timestamptz);
CREATE FUNCTION storage.foldername(name text) RETURNS text[] LANGUAGE sql IMMUTABLE AS 'SELECT string_to_array(name, ''/'')'; CREATE FUNCTION storage.filename(name text) RETURNS text LANGUAGE sql IMMUTABLE AS 'SELECT name'; CREATE FUNCTION storage.extension(name text) RETURNS text LANGUAGE sql IMMUTABLE AS 'SELECT name';
CREATE PUBLICATION supabase_realtime`;

interface Built { db: Postgres; statements: number; failed: string[] }
async function build(open: () => Promise<Postgres>, set: { files: File[] }): Promise<Built> {
  const db = await open(), failed: string[] = [];
  let n = 0;
  if (set.files.some(f => /\bauth\s*\.\s*(?:uid|users|jwt|role)\b|\bstorage\.(?:objects|buckets)\b|\bTO\s+(?:anon|authenticated|service_role)\b/i.test(f.content))) await db.exec(SUPABASE);
  for (const f of set.files) for (const s of statements(forward(f.content))) {
    if (/^(?:BEGIN|COMMIT|END|START\s+TRANSACTION)\b[^;]{0,60}$/i.test(bare(s))) continue; // or one failure would undo what came before it
    n++;
    // one session, so nothing is locked that CONCURRENTLY would have to wait for
    try { await db.exec(s.replace(/\b(INDEX)\s+CONCURRENTLY\b/gi, '$1')); } catch (err) {
      // the column is there already, so nothing is missing
      if (!/^column .* already exists$/m.test(err instanceof Error ? err.message : '')) failed.push(s);
      await db.exec('ROLLBACK').catch(() => {});
    }
  }
  await db.exec('COMMIT').catch(() => {}); // nothing may be left open, or the first question would undo it
  await db.exec('RESET search_path').catch(() => {});
  return { db, statements: n, failed };
}

interface Column { name: string; type: string; base: string; kind: string; nullable: boolean; generated: boolean; mod: number; labels: string[] | null }
interface Table { oid: number; full: string; columns: Column[] }

async function findTable(db: Postgres, table: string, columns: string[]): Promise<Table | string> {
  const { rows } = await db.query<{ oid: number; schema: string; relname: string; relkind: string }>(
    `SELECT c.oid::int AS oid, n.nspname AS schema, c.relname, c.relkind::text AS relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relname = ${text(table)} AND c.relkind IN ('r','p') AND n.nspname !~ '^pg_|^information_schema' ORDER BY (n.nspname = 'public') DESC`);
  if (!rows.length) return 'the migrations do not create this table';
  if (rows[0].relkind === 'p') return 'the table is partitioned';
  const cols = (await db.query<Column>(
    `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, b.typname AS base, b.typtype::text AS kind, NOT a.attnotnull AS nullable, (a.attgenerated <> '') AS generated, a.atttypmod AS mod,
       (SELECT json_agg(e.enumlabel ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid = b.oid) AS labels
     FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid JOIN pg_type b ON b.oid = CASE WHEN t.typtype = 'd' THEN t.typbasetype ELSE t.oid END
     WHERE a.attrelid = ${rows[0].oid} AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`)).rows;
  const missing = columns.filter(c => !cols.some(x => x.name === c));
  if (missing.length) return `the migrations do not create the column ${missing.join(', ')}`;
  return { oid: rows[0].oid, full: `${name(rows[0].schema)}.${name(rows[0].relname)}`, columns: cols };
}

/** A value for row g; `s` numbers the values, so searched columns repeat each one and the others do not. */
function value(c: Column, s: string): string | null {
  const limit = c.mod > 4 ? c.mod - 4 : 0;
  if (c.labels?.length) return `(ARRAY[${c.labels.map(text).join(',')}])[1 + (${s}) % ${c.labels.length}]::${c.type}`;
  if (c.base.startsWith('_')) return `'{}'::${c.type}`;
  switch (c.base) {
    case 'int2': return `((${s}) % 32000)::int2`;
    case 'int4': case 'int8': case 'oid': return `(${s})::${c.type}`;
    case 'float4': case 'float8': return `(${s})::${c.base}`;
    case 'numeric': return `((${s}) % 9)::${c.type}`;
    case 'text': case 'varchar': case 'bpchar': case 'citext': return limit ? `left(md5((${s})::text), ${limit})::${c.type}` : `md5((${s})::text)::${c.type}`;
    case 'uuid': return `md5((${s})::text)::uuid`;
    case 'bool': return `(${s}) % 2 = 0`;
    case 'timestamp': case 'timestamptz': return `(timestamp '2026-01-01' - (${s}) * interval '1 minute')::${c.type}`;
    case 'date': return `(date '2026-01-01' - ((${s}) % 9000)::int)`;
    case 'time': case 'timetz': return `'12:00'::${c.type}`;
    case 'interval': return `'1 hour'::interval`;
    case 'json': case 'jsonb': return `'{}'::${c.type}`;
    case 'bytea': return `decode(md5((${s})::text), 'hex')`;
    case 'inet': case 'cidr': return `('10.0.0.0'::inet + ((${s}) % 16000000))::${c.type}`;
    case 'tsvector': return `''::tsvector`;
    default: return null;
  }
}

interface Plan { 'Shared Hit Blocks'?: number; 'Shared Read Blocks'?: number; 'Node Type': string; 'Relation Name'?: string; 'Index Name'?: string; Plans?: Plan[] }
/** How the planner reads the table: null for the whole of it, or the index it uses. */
function indexOf(plan: Plan): string | null | undefined {
  if (plan['Node Type'] === 'Seq Scan') return null;
  if (plan['Index Name']) return plan['Index Name'];
  for (const p of plan.Plans ?? []) { const r = indexOf(p); if (r !== undefined) return r; }
  return undefined;
}

/** The verdict rests on the pages PostgreSQL reads, which are always the same. The time depends on the computer and is only shown. */
async function ask(db: Postgres, sql: string): Promise<{ index: string | null | undefined; ms: number; pages: number }> {
  let index: string | null | undefined, pages = 0;
  const times: number[] = [];
  for (let i = 0; i < 5; i++) {
    const { rows } = await db.query<{ 'QUERY PLAN': Array<{ Plan: Plan; 'Execution Time': number }> }>(`EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) ${sql}`);
    const [x] = typeof rows[0]['QUERY PLAN'] === 'string' ? JSON.parse(rows[0]['QUERY PLAN'] as unknown as string) : rows[0]['QUERY PLAN'];
    index = indexOf(x.Plan); pages = (x.Plan['Shared Hit Blocks'] ?? 0) + (x.Plan['Shared Read Blocks'] ?? 0); times.push(x['Execution Time']);
  }
  return { index, pages, ms: times.sort((a, b) => a - b)[2] };
}

type Answer = Omit<Proof, 'finding'>;
async function judge(b: Built, table: string, columns: string[], rows: number): Promise<Answer> {
  const { db } = b, unknown = (detail: string): Answer => ({ verdict: 'unknown', detail });
  const t = await findTable(db, table, columns);
  if (typeof t === 'string') return unknown(t);
  // a migration of this table that did not run here may have been the one with the index
  const lost = b.failed.find(s => new RegExp(`(?<![\\w-])${table.replace(/[^\w]/g, '\\$&')}(?![\\w-])`).test(s) && !/^\s*(?:INSERT|UPDATE|DELETE|WITH|SELECT|LOCK|TRUNCATE|GRANT|REVOKE|COMMENT)\b/i.test(bare(s)));
  if (lost) return unknown(`a migration of this table did not run here: ${bare(lost).replace(/\s+/g, ' ').slice(0, 90)}`);

  const searched = new Set(columns), names: string[] = [], values: string[] = [];
  for (const c of t.columns) {
    if (c.generated) continue;
    // spread over the table, as rows of one owner are in real life
    const v = value(c, searched.has(c.name) ? `(g::bigint * 7919 % ${rows}) / ${SAME}` : 'g');
    if (v === null) { if (c.nullable && !searched.has(c.name)) continue; return unknown(`no test data for the type ${c.type}`); }
    names.push(name(c.name)); values.push(v);
  }
  await db.exec('BEGIN');
  try {
    // rows are made up, so neither foreign keys nor triggers nor checks can hold
    await db.exec(`SET LOCAL session_replication_role = replica; SET LOCAL max_parallel_workers_per_gather = 0; SET LOCAL jit = off`);
    for (const { conname } of (await db.query<{ conname: string }>(`SELECT conname FROM pg_constraint WHERE conrelid = ${t.oid} AND contype IN ('c','x')`)).rows) await db.exec(`ALTER TABLE ${t.full} DROP CONSTRAINT ${name(conname)}`);
    const insert = `INSERT INTO ${t.full} (${names.join(',')}) SELECT ${values.join(',')} FROM generate_series(1, ${rows}) g`;
    await db.exec('SAVEPOINT filled');
    // rows that hit a unique constraint are left out; a deferrable constraint does not allow that, but seldom needs it
    try { await db.exec(insert); } catch { await db.exec('ROLLBACK TO filled'); await db.exec(`${insert} ON CONFLICT DO NOTHING`); }
    await db.exec(`ANALYZE ${t.full}`);
    const list = columns.map(name).join(', '), [row] = (await db.query<Record<string, string>>(`SELECT ${columns.map((c, i) => `${name(c)}::text AS v${i}`).join(', ')} FROM ${t.full} OFFSET ${rows >> 1} LIMIT 1`)).rows;
    if (!row) return unknown('a unique constraint keeps the test rows out');
    const type = (c: string) => t.columns.find(x => x.name === c)!.type;
    const sql = `SELECT * FROM ${t.full} WHERE ${columns.map((c, i) => `${name(c)} = ${text(row[`v${i}`])}::${type(c)}`).join(' AND ')}`;
    const before = await ask(db, sql);
    if (before.index === undefined) return unknown('the plan has a form that is not understood');
    await db.exec(`CREATE INDEX gitstress_suggestion ON ${t.full} (${list})`); await db.exec(`ANALYZE ${t.full}`);
    const after = await ask(db, sql);
    if (before.index) {
      // an index with the column in second place may be read from end to end, which is hardly better than the table
      const [{ size }] = (await db.query<{ size: number }>(`SELECT relpages::int AS size FROM pg_class WHERE relname = ${text(before.index)} AND relkind = 'i' ORDER BY (SELECT count(*) FROM pg_index WHERE indexrelid = pg_class.oid AND indrelid = ${t.oid}) DESC LIMIT 1`)).rows;
      if (before.pages - after.pages < size / 4) return { verdict: 'covered', detail: `PostgreSQL finds the rows with ${before.index}`, rows, beforeMs: before.ms, afterMs: after.ms };
      if (after.index === 'gitstress_suggestion') return { verdict: 'confirmed', detail: `PostgreSQL has to read most of ${before.index}, and uses the suggested index`, rows, beforeMs: before.ms, afterMs: after.ms };
    }
    if (after.index !== 'gitstress_suggestion') return { verdict: 'useless', detail: 'PostgreSQL reads the whole table with the suggested index as well', rows, beforeMs: before.ms, afterMs: after.ms };
    // used is not the same as useful: with two values in the column half the table is read either way
    if (after.pages * 2 > before.pages) return { verdict: 'useless', detail: 'PostgreSQL uses the suggested index, but reads almost as much', rows, beforeMs: before.ms, afterMs: after.ms };
    return { verdict: 'confirmed', detail: 'PostgreSQL reads the whole table, and uses the suggested index', rows, beforeMs: before.ms, afterMs: after.ms };
  } catch (err) {
    return unknown(`PostgreSQL refused: ${(err instanceof Error ? err.message : String(err)).split('\n')[0].slice(0, 120)}`);
  } finally {
    await db.exec('ROLLBACK').catch(() => {});
  }
}

/** Asks PostgreSQL about every index finding. `open` starts an empty database. */
export async function proveIndexes(files: File[], findings: Finding[], open: () => Promise<Postgres>, opts: { rows?: number; onProgress?: (done: number, of: number) => void } = {}): Promise<ProveResult> {
  const asked = findings.filter(f => f.query), sets = migrationSets(files), built = new Map<string, Built>(), known = new Map<string, Answer>();
  const result: ProveResult = { engine: null, migrations: [], proofs: [] };
  /** The file that creates the table, when it is no migration: the whole schema in one file. */
  const alone = (schema: string) => { const f = /\.sql$/i.test(schema) && !sets.some(s => s.files.some(x => x.path === schema)) ? files.find(x => x.path === schema) : null; return f ? { root: f.path, files: [f] } : null; };
  try {
    for (const [i, f] of asked.entries()) {
      opts.onProgress?.(i, asked.length);
      const { table, columns, schema, dialect } = f.query!, key = `${schema}|${table}|${columns.join()}`;
      let answer = known.get(key);
      if (!answer) {
        if (dialect && dialect !== 'postgresql' && dialect !== 'unknown') answer = { verdict: 'unknown', detail: `the project uses ${dialect}, not PostgreSQL` };
        else if (!sets.length && !alone(schema)) answer = { verdict: 'unknown', detail: 'the project has no SQL migrations that could be run' };
        else {
          answer = { verdict: 'unknown', detail: 'the migrations do not create this table' };
          for (const set of [...sets, ...(alone(schema) ? [alone(schema)!] : [])].sort((a, b) => nearness(schema, b.root) - nearness(schema, a.root))) {
            let b = built.get(set.root);
            if (!b) {
              built.set(set.root, b = await build(open, set));
              result.engine ??= (await b.db.query<{ v: string }>(`SELECT 'PostgreSQL ' || current_setting('server_version') AS v`)).rows[0].v;
              result.migrations.push({ root: set.root, files: set.files.length, statements: b.statements, failed: b.failed.length });
            }
            const a = await judge(b, table, columns, opts.rows ?? ROWS);
            if (!/do not create/.test(a.detail)) { answer = a; break; }
            if (/column/.test(a.detail)) answer = a;
          }
        }
        known.set(key, answer);
      }
      result.proofs.push({ finding: f, ...answer });
    }
  } finally {
    for (const b of built.values()) await b.db.close().catch(() => {});
  }
  return result;
}

const WORD: Record<Verdict, string> = { confirmed: 'CONFIRMED', covered: 'WRONG', useless: 'NO HELP', unknown: 'NOT ASKED' };
const ms = (x: number) => (x >= 10 ? x.toFixed(0) : x.toFixed(x >= 1 ? 1 : 2));

export function renderProofs(r: ProveResult, target: string): string {
  const count = (v: Verdict) => r.proofs.filter(p => p.verdict === v).length, out: string[] = [''];
  if (!r.proofs.length) return '\n  No finding about a missing index, so there is nothing to ask.\n';
  out.push(`  ${target}: ${r.proofs.length} ${r.proofs.length === 1 ? 'finding' : 'findings'} about missing indexes${r.engine ? `, asked ${r.engine}` : ''}`);
  for (const m of r.migrations) out.push(`  Ran ${m.files} migrations of ${m.root} (${m.statements - m.failed} of ${m.statements} statements)`);
  out.push('');
  for (const v of ['covered', 'useless', 'confirmed', 'unknown'] as const) for (const p of r.proofs.filter(x => x.verdict === v)) {
    out.push(`  ${WORD[v].padEnd(10)} ${p.finding.query!.table}(${p.finding.query!.columns.join(', ')})  ${p.finding.file}:${p.finding.line}`);
    out.push(`             ${p.detail}${p.beforeMs !== undefined && p.afterMs !== undefined ? `: ${ms(p.beforeMs)} ms, then ${ms(p.afterMs)} ms with ${p.rows!.toLocaleString('en-US')} made-up rows` : ''}`);
  }
  out.push('', `  ${count('confirmed')} confirmed, ${count('covered') + count('useless')} wrong, ${count('unknown')} not asked. How large your tables really are, only you know.`, '');
  return out.join('\n');
}
