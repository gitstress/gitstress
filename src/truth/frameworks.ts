/**
 * Web and database frameworks of Java, C#, PHP and Ruby: where requests come in, which calls reach the database,
 * and which tables have which indexes.
 */

import type { OrmColumn, OrmTable } from './orm_schemas';
import { Program, elementType, simpleType, type Call, type Cls, type Entry, type Method, type ProgramLang } from './program';
import { lineAt, matchBracket, type SourceFile } from './source';
import { sqlTables } from './sql_tables';

const quoted = (s: string) => [...s.matchAll(/["']([^"'\n]*)["']/g)].map(m => m[1]);
export const snake = (s: string) => s.replace(/([a-z\d])([A-Z])/g, '$1_$2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2').toLowerCase();
/** The plural that Laravel and Rails derive from a class name; only regular forms, so an unknown word finds no table. */
export const plural = (w: string) => /(person|child|man|foot|mouse)$/.test(w) ? w.replace(/person$/, 'people').replace(/child$/, 'children').replace(/man$/, 'men').replace(/foot$/, 'feet').replace(/mouse$/, 'mice')
  : /[^aeiou]y$/.test(w) ? w.replace(/y$/, 'ies') : /(s|x|z|ch|sh)$/.test(w) ? /status$/.test(w) ? `${w}es` : `${w}es` : /(news|media|data|series|equipment|information)$/.test(w) ? w : `${w}s`;

/* ------------------------------------------------------------ where requests come in */

const join = (...parts: string[]) => `/${parts.map(p => p.replace(/^\/+|\/+$/g, '')).filter(Boolean).join('/')}`;

export function entries(p: Program): Entry[] {
  const out: Entry[] = [];
  const add = (method: Method, verb: string, path: string) => out.push({ method, address: `${verb} ${path}` });
  if (p.lang === 'java') for (const c of p.classes) {
    const spring = /@(?:Rest)?Controller\b/.test(c.head), jax = /@Path\s*\(/.test(c.head);
    const base = quoted(/@(?:RequestMapping|Path)\s*\(([^)]*)\)/.exec(c.head)?.[1] ?? '')[0] ?? '';
    for (const m of c.methods) {
      const s = spring && /@(Get|Post|Put|Patch|Delete|Request)Mapping\b(?:\s*\(([^)]*)\))?/.exec(m.head);
      if (s) add(m, s[1] === 'Request' ? /RequestMethod\.(\w+)/.exec(s[2] ?? '')?.[1] ?? 'ANY' : s[1].toUpperCase(), join(base, quoted(s[2] ?? '')[0] ?? ''));
      const j = jax && /@(GET|POST|PUT|DELETE|PATCH)\b/.exec(m.head);
      if (j) add(m, j[1], join(base, quoted(/@Path\s*\(([^)]*)\)/.exec(m.head)?.[1] ?? '')[0] ?? ''));
    }
  }
  if (p.lang === 'cs') for (const c of p.classes) {
    if (!/\[\s*ApiController/.test(c.head) && !p.inherits(c, n => /^(?:Controller|ControllerBase|\w*ApiController)$/.test(n)) && !/Controller$/.test(c.name)) {
      if (p.inherits(c, n => n === 'PageModel')) for (const m of c.methods) { const v = /^On(Get|Post)/.exec(m.name); if (v) add(m, v[1].toUpperCase(), `/${c.name.replace(/Model$/, '')}`); }
      continue;
    }
    const base = (quoted(/\[\s*Route\s*\(([^)]*)\)/.exec(c.head)?.[1] ?? '')[0] ?? c.name.replace(/Controller$/, '')).replace(/\[controller\]/i, c.name.replace(/Controller$/, '')).replace(/\[area\]\/?/i, '');
    for (const m of c.methods) {
      if (!m.isPublic || m.isStatic || m.name === c.name) continue;
      const v = /\[\s*Http(Get|Post|Put|Patch|Delete)\b(?:\s*\(([^)]*)\))?/.exec(m.head), route = quoted(v?.[2] ?? /\[\s*Route\s*\(([^)]*)\)/.exec(m.head)?.[1] ?? '')[0] ?? '';
      if (v || /IActionResult|ActionResult|IResult/.test(m.returns)) add(m, v?.[1].toUpperCase() ?? 'ANY', join(route.startsWith('/') || route.startsWith('~') ? '' : base, (route || (v ? '' : m.name)).replace('~', '').replace(/\[action\]/i, m.name)));
    }
  }
  if (p.lang === 'php') {
    const named = new Map<string, string>(); // Class@method → address, from the route files
    for (const f of p.files) if (/(^|\/)routes\/[^/]*\.php$/.test(f.path)) {
      for (const m of f.code.matchAll(/(?:Route::|->)(get|post|put|patch|delete|any)\s*\(\s*['"]([^'"]*)['"]\s*,\s*(?:\[\s*([\w\\]+)::class\s*,\s*['"](\w+)['"]|([\w\\]+)::class|['"]([\w\\]+)@(\w+)['"])/g)) named.set(`${simpleType(m[3] ?? m[5] ?? m[6])}@${m[4] ?? m[7] ?? '__invoke'}`, `${m[1].toUpperCase()} ${join(m[2])}`);
      for (const m of f.code.matchAll(/(?:Route::|->)(?:api)?[rR]esource\s*\(\s*['"]([^'"]*)['"]\s*,\s*([\w\\]+)::class/g)) for (const [a, v] of [['index', 'GET'], ['show', 'GET'], ['store', 'POST'], ['update', 'PUT'], ['destroy', 'DELETE'], ['edit', 'GET'], ['create', 'GET']]) named.set(`${simpleType(m[2])}@${a}`, `${v} ${join(m[1])}`);
    }
    for (const c of p.classes) for (const m of c.methods) {
      const a = named.get(`${c.name}@${m.name}`);
      if (a) { const i = a.indexOf(' '); add(m, a.slice(0, i), a.slice(i + 1)); }
      else if (/(^|\/)Http\/Controllers\//.test(c.file.path) && /Controller$/.test(c.name) && m.isPublic && !m.isStatic && !m.name.startsWith('__') && /\b(?:JsonResponse|Response|View|RedirectResponse|Resource|ResourceCollection|AnonymousResourceCollection)$/.test(m.returns.split('|')[0].replace('?', ''))) add(m, 'route to', `${c.name}@${m.name}`);
    }
  }
  if (p.lang === 'rb') for (const c of p.classes) if (/(^|\/)controllers\//.test(c.file.path) && /Controller$/.test(c.name)) for (const m of c.methods) if (m.isPublic && !m.isStatic && !/[?!]$/.test(m.name)) {
    const verb = ({ index: 'GET', show: 'GET', new: 'GET', edit: 'GET', create: 'POST', update: 'PATCH', destroy: 'DELETE' } as Record<string, string>)[m.name];
    add(m, verb ?? 'route to', verb ? join(snake(c.name.replace(/Controller$/, '')), /show|edit|update|destroy/.test(m.name) ? ':id' : '') : `${c.name}#${m.name}`);
  }
  return out;
}

/* ------------------------------------------------------------ tables and indexes */

const column = (name: string, x: Partial<OrmColumn> = {}): OrmColumn => ({ name, indexed: false, foreignKey: false, relation: false, ...x });
/** A relation of a model: its name in code, the other class, and whether reading it starts a query of its own. */
export interface Relation { name: string; to: string; lazy: boolean; many: boolean; line: number }
export interface Model { table: OrmTable; cls: Cls; relations: Map<string, Relation> }

function dialectOf(files: SourceFile[]): OrmTable['dialect'] {
  const seen = new Set<string>();
  for (const f of files) if (/(^|\/)(application[^/]*\.(ya?ml|properties)|docker-compose[^/]*\.ya?ml|compose[^/]*\.ya?ml|\.env\.(example|sample)|database\.yml)$/.test(f.path)) {
    if (/jdbc:postgresql|postgres(?:ql)?:|image:\s*["']?postgres|DB_CONNECTION=pgsql|adapter:\s*postgresql/i.test(f.content)) seen.add('postgresql');
    if (/jdbc:(?:mysql|mariadb)|image:\s*["']?(?:mysql|mariadb)|DB_CONNECTION=(?:mysql|mariadb)|adapter:\s*(?:mysql2|trilogy)/i.test(f.content)) seen.add('mysql');
  }
  return seen.size === 1 ? [...seen][0] as OrmTable['dialect'] : 'unknown';
}

/** JPA entities, with the indexes of @Table, @Column(unique), Flyway SQL (added later) and Liquibase XML. */
function jpa(p: Program): Map<string, Model> {
  const out = new Map<string, Model>(), dialect = dialectOf(p.files), extra = new Map<string, string[][]>(), known = new Set<string>(), sql = sqlTables(p.files);
  for (const [name, indexes] of sql) { known.add(name); if (indexes.length) extra.set(name, indexes); }
  // Hibernate makes the tables itself: then the entities are the whole truth
  const generated = p.files.some(f => /(^|\/)application[^/]*\.(?:ya?ml|properties)$/.test(f.path) && /ddl-auto\s*[:=]\s*["']?(?:\$\{[^:}]*:)?(?:update|create)/.test(f.content));
  for (const f of p.files) if (/\.xml$/.test(f.path)) {
    for (const m of f.content.matchAll(/<(createIndex|addUniqueConstraint|addPrimaryKey)\b([^>]*)>?([\s\S]*?)(?=<\/createIndex>|<\/changeSet>|<(?:createIndex|addUniqueConstraint|addPrimaryKey|createTable)\b)/g)) {
      const table = /tableName="([^"]+)"/.exec(m[2])?.[1].toLowerCase(), cols = m[1] === 'createIndex' ? [...m[3].matchAll(/<column\b[^>]*\bname="([^"]+)"/g)].map(x => x[1]) : (/columnNames="([^"]+)"/.exec(m[2])?.[1] ?? '').split(',').map(x => x.trim()).filter(Boolean);
      if (table && cols.length) extra.set(table, [...(extra.get(table) ?? []), cols.map(c => c.toLowerCase())]);
    }
    for (const t of f.content.matchAll(/<createTable\b[^>]*tableName="([^"]+)"[^>]*>([\s\S]*?)<\/createTable>/g)) for (const c of t[2].matchAll(/<column\b[^>]*\bname="([^"]+)"[^>]*>\s*<constraints\b[^>]*(?:unique|primaryKey)="true"/g)) extra.set(t[1].toLowerCase(), [...(extra.get(t[1].toLowerCase()) ?? []), [c[1].toLowerCase()]]);
    for (const t of f.content.matchAll(/<createTable\b[^>]*tableName="([^"]+)"/g)) known.add(t[1].toLowerCase());
  }
  // YAML and JSON change logs are not read, so nothing can be said about their tables
  if (p.files.some(f => /(changelog|liquibase)[^/]*\/.*\.(ya?ml|json)$/i.test(f.path) && /createIndex|createTable/.test(f.content))) return out;
  for (const c of p.classes) {
    if (!/@Entity\b/.test(c.head)) continue;
    const table = /@Table\s*\(([\s\S]*)\)/.exec(c.head)?.[1] ?? '', dbName = quoted(/\bname\s*=\s*("[^"]*")/.exec(table.replace(/@\w+\s*\([^()]*(?:\([^()]*\)[^()]*)*\)/g, ''))?.[1] ?? '')[0]?.replace(/[`"[\]]/g, '') ?? snake(c.name);
    // where the real table was not seen, "no index" cannot be proven; reads and loops can still be judged
    const seen = generated || known.has(dbName.toLowerCase());
    const columns = new Map<string, OrmColumn>(), relations = new Map<string, Relation>(), dbCols = new Map<string, string>();
    const read = (k: Cls | null, depth: number) => {
      if (!k || depth > 5) return;
      for (const [name, f] of k.fields) {
        if (/\bstatic\b|@Transient\b|\btransient\b/.test(f.head)) continue;
        const rel = /@(ManyToOne|OneToOne|OneToMany|ManyToMany)\b(?:\s*\(([^)]*)\))?/.exec(f.head), col = /@(?:Column|JoinColumn)\s*\(([^)]*)\)/.exec(f.head)?.[1] ?? '';
        const db = (quoted(/\bname\s*=\s*("[^"]*")/.exec(col)?.[1] ?? '')[0]?.replace(/[`"[\]]/g, '') ?? snake(name) + (rel && !/Many$/.test(rel[1]) ? '_id' : '')).toLowerCase();
        if (rel) relations.set(name, { name, to: elementType(f.type) ?? simpleType(f.type), lazy: /Many$/.test(rel[1]) ? !/EAGER/.test(rel[2] ?? '') : /LAZY/.test(rel[2] ?? ''), many: /Many$/.test(rel[1]), line: lineAt(k.file.code, f.at) });
        columns.set(name, column(name, { indexed: !seen || /@(?:Id|EmbeddedId|NaturalId)\b/.test(f.head) || /\bunique\s*=\s*true/.test(col) || rel?.[1] === 'OneToOne', foreignKey: !!rel, relation: !!rel && /Many$/.test(rel[1]), lowCardinality: /^(?:boolean|Boolean)$/.test(f.type) || p.cls(f.type)?.kind === 'other' }));
        dbCols.set(db, name);
      }
      for (const par of k.parents) read(p.cls(par), depth + 1);
    };
    read(c, 0);
    const inJava = (d: string) => dbCols.get(d.toLowerCase()) ?? dbCols.get(snake(d)) ?? (columns.has(d) ? d : [...columns.keys()].find(k => k.toLowerCase() === d.toLowerCase().replace(/_/g, ''))) ?? d;
    const indexes = [...table.matchAll(/columnList\s*=\s*"([^"]+)"/g)].map(m => m[1].split(',').map(x => inJava(x.trim().replace(/\s+(?:ASC|DESC)$/i, ''))));
    for (const u of table.matchAll(/@UniqueConstraint\s*\([^)]*columnNames\s*=\s*(\{[^}]*\}|"[^"]*")/g)) indexes.push(quoted(u[1]).map(inJava));
    for (const x of extra.get(dbName.toLowerCase()) ?? []) indexes.push(x.map(inJava));
    out.set(c.name, { cls: c, relations, table: { orm: 'jpa', name: c.name, dbName, file: c.file.path, line: lineAt(c.file.code, c.at), columns, indexes, dialect, aliases: dbCols } });
  }
  return out;
}

/** Tables from Laravel migrations, replayed in the order of their names. */
function laravelTables(p: Program): Map<string, { columns: Map<string, OrmColumn>; indexes: Array<{ name: string; cols: string[] }>; file: string; line: number }> {
  const out: ReturnType<typeof laravelTables> = new Map();
  for (const f of p.files.filter(x => x.lang === 'php' && /(^|\/)migrations\/(?:.*\/)?[^/]+\.php$/.test(x.path)).sort((a, b) => a.path.split('/').pop()!.localeCompare(b.path.split('/').pop()!))) {
    const down = f.bare!.search(/function\s+down\s*\(/), up = f.bare!.search(/function\s+up\s*\(/), end = down > up ? down : f.code.length;
    for (const m of f.code.slice(0, end).matchAll(/Schema::(?:connection\([^)]*\)->)?(create|table|rename|drop|dropIfExists)\s*\(\s*['"](\w+)['"]\s*(,)?/g)) {
      if (/^drop/.test(m[1])) { out.delete(m[2]); continue; }
      const open = f.code.indexOf('(', m.index!), close = matchBracket(f.bare!, open), body = f.code.slice(open, close);
      if (m[1] === 'rename') { const to = quoted(body)[1], t = out.get(m[2]); if (to && t) { out.set(to, t); out.delete(m[2]); } continue; }
      const t = out.get(m[2]) ?? { columns: new Map<string, OrmColumn>(), indexes: [], file: f.path, line: lineAt(f.code, m.index!) };
      out.set(m[2], t);
      const add = (cols: string[], name?: string) => { if (cols.length) t.indexes.push({ name: name ?? `${m[2]}_${cols.join('_')}_index`, cols }); };
      for (const s of body.matchAll(/\$\w+->(\w+)\(([^;]*?)\)((?:\s*->\w+\((?:[^()]|\([^()]*\))*\))*)\s*;/g)) {
        const [, kind, args, chain] = s, names = quoted(args), first = names[0];
        if (/^(?:index|unique|primary|fullText|spatialIndex)$/.test(kind)) { if (/^(?:index|unique|primary)$/.test(kind)) { const list = /^\s*\[([^\]]*)\]/.exec(args); add(list ? quoted(list[1]) : names.slice(0, 1), list ? quoted(args.slice(list[0].length))[0] : names[1]); } continue; }
        if (/^dropColumns?$/.test(kind)) { for (const n of names) { t.columns.delete(n); t.indexes = t.indexes.filter(ix => !ix.cols.includes(n)); } continue; }
        if (kind === 'renameColumn' && names[1]) { const c = t.columns.get(names[0]); if (c) { t.columns.delete(names[0]); t.columns.set(names[1], { ...c, name: names[1] }); } for (const ix of t.indexes) ix.cols = ix.cols.map(x => x === names[0] ? names[1] : x); continue; }
        if (/^drop(?:Index|Unique|Primary)$/.test(kind)) { const list = /^\s*\[([^\]]*)\]/.exec(args); t.indexes = t.indexes.filter(ix => list ? ix.cols.join() !== quoted(list[1]).join() : ix.name !== first); continue; }
        if (/^(?:id|increments|bigIncrements|uuidPrimary)$/.test(kind)) { const n = first ?? 'id'; t.columns.set(n, column(n, { indexed: true })); continue; }
        if (/^(?:nullable)?(?:Uuid|Ulid|Numeric)?[mM]orphs$/.test(kind) && first) { t.columns.set(`${first}_id`, column(`${first}_id`)); t.columns.set(`${first}_type`, column(`${first}_type`)); add([`${first}_type`, `${first}_id`]); continue; }
        if (/^(?:timestamps|timestampsTz|nullableTimestamps)$/.test(kind)) { for (const n of ['created_at', 'updated_at']) t.columns.set(n, column(n)); continue; }
        if (/^softDeletes/.test(kind)) { t.columns.set('deleted_at', column('deleted_at')); continue; }
        if (kind === 'foreign') { const c = t.columns.get(first ?? ''); if (c) c.foreignKey = true; continue; }
        if (!first || /^(?:drop|engine|charset|collation|comment|rename)/.test(kind)) continue;
        const old = /->change\(/.test(chain) ? t.columns.get(first) : undefined;
        t.columns.set(first, column(first, { indexed: /->(?:unique|index|primary)\(/.test(chain) || !!old?.indexed, foreignKey: /->(?:constrained|references)\(/.test(chain) || !!old?.foreignKey, lowCardinality: /^(?:boolean|enum|tinyInteger)$/.test(kind) }));
      }
    }
    // an index written as SQL
    for (const s of f.code.slice(0, end).matchAll(/CREATE\s+(?:UNIQUE\s+)?INDEX\b[^(;]*?\bON\s+[\\"`]*(\w+)[\\"`]*\s*(?:USING\s+\w+\s*)?\(([^()]*)\)/gi)) out.get(s[1])?.indexes.push({ name: 'sql', cols: s[2].split(',').map(c => /\w+/.exec(c)?.[0] ?? '') });
    // an index built from variables, often in a loop over a list: which columns get one cannot be told, so all that are named here count
    if (/->(?:index|unique)\(\s*\$|CREATE\s+(?:UNIQUE\s+)?INDEX[^;]*(?:\$|['"]\s*\.)|Schema::(?:connection\([^)]*\)->)?table\(\s*\$[\s\S]*?->(?:index|unique)\(/i.test(f.code.slice(0, end))) {
      const named = new Set([...f.code.matchAll(/['"](\w+)['"]/g)].map(x => x[1]));
      for (const n of named) { const t = out.get(n); if (t) for (const c of named) if (t.columns.has(c)) t.indexes.push({ name: 'dynamic', cols: [c] }); }
    }
  }
  return out;
}

function laravel(p: Program): Map<string, Model> {
  const tables = laravelTables(p), out = new Map<string, Model>(), dialect = dialectOf(p.files);
  for (const c of p.classes) {
    if (c.kind !== 'class' || !p.inherits(c, n => /^(?:Model|Authenticatable|Pivot|User)$/.test(n))) continue;
    const text = c.file.code.slice(c.open, c.close), dbName = /\$table\s*=\s*['"]([\w.]+)['"]/.exec(text)?.[1] ?? snake(c.name).replace(/[a-z\d]+$/, plural), t = tables.get(dbName);
    const relations = new Map<string, Relation>(), always = new Set(quoted(/\$with\s*=\s*\[([^\]]*)\]/.exec(text)?.[1] ?? ''));
    for (const m of c.methods) {
      const r = m.open >= 0 && /return\s+\$this\s*->\s*(belongsTo|hasOne|hasMany|belongsToMany|morphTo|morphOne|morphMany|hasManyThrough|hasOneThrough|morphToMany)\s*\(\s*(?:([\w\\]+)::class)?/.exec(c.file.code.slice(m.open, m.close));
      if (r) relations.set(m.name, { name: m.name, to: simpleType(r[2] ?? ''), lazy: !always.has(m.name), many: /Many/.test(r[1]), line: lineAt(c.file.code, m.at) });
    }
    if (!t) continue;
    const indexes = t.indexes.map(i => i.cols);
    // SoftDeletes adds `deleted_at is null` to every query, so an index that starts with it goes on with the next column
    if (/\buse\s+[^;(]*\bSoftDeletes\b/.test(text)) indexes.push(...indexes.filter(i => i[0] === 'deleted_at' && i.length > 1).map(i => i.slice(1)));
    out.set(c.name, { cls: c, relations, table: { orm: 'laravel', name: c.name, dbName, file: t.file, line: t.line, columns: t.columns, indexes, dialect } });
  }
  return out;
}

/** Entity Framework: the model snapshot next to the migrations is the complete truth about indexes. */
function efcore(p: Program): Map<string, Model> {
  const out = new Map<string, Model>(), sets = new Set<string>();
  for (const c of p.classes) if (p.inherits(c, n => /DbContext$/.test(n)) || /DbContext$/.test(c.name)) for (const f of c.fields.values()) { const e = /^DbSet</.test(f.type) ? elementType(f.type) : null; if (e) sets.add(e); }
  const snaps = new Map<string, { columns: Map<string, OrmColumn>; indexes: string[][]; file: string; line: number; dbName: string } | null>();
  for (const f of p.files) if (f.lang === 'cs' && /ModelSnapshot\.cs$/.test(f.path)) for (const m of f.code.matchAll(/modelBuilder\.Entity\(\s*"([\w.+]+)"\s*,/g)) {
    const open = f.code.indexOf('(', m.index!), close = matchBracket(f.bare!, open), body = f.code.slice(open, close), name = simpleType(m[1].replace(/\+/g, '.'));
    const columns = new Map<string, OrmColumn>();
    for (const c of body.matchAll(/\.Property<([\w.?<>[\]]+)>\("(\w+)"\)/g)) columns.set(c[2], column(c[2], { lowCardinality: /^bool\??$/.test(c[1]) }));
    const indexes = [...body.matchAll(/\.(?:HasIndex|HasKey|HasAlternateKey)\(([^)]*)\)/g)].map(x => quoted(x[1])).filter(x => x.length);
    // Several databases may each have a snapshot; the class counts as unknown when they disagree
    const old = snaps.get(name), now = { columns, indexes, file: f.path, line: lineAt(f.code, m.index!), dbName: /\.ToTable\("(\w+)"/.exec(body)?.[1] ?? name };
    if (!columns.size) continue; // the second mention of an entity only holds its relations
    snaps.set(name, old === undefined || (old && old.columns.size === columns.size) ? { ...now, indexes: old ? [...old.indexes, ...indexes] : indexes } : null);
  }
  for (const name of sets) {
    const c = p.cls(name), s = snaps.get(name); if (!c || !s) continue;
    out.set(name, { cls: c, relations: new Map(), table: { orm: 'efcore', name, dbName: s.dbName, file: s.file, line: s.line, columns: s.columns, indexes: s.indexes, dialect: 'unknown' } });
  }
  return out;
}

/** Rails: db/schema.rb is written by Rails itself and holds every table, column and index. */
function rails(p: Program): Map<string, Model> {
  const out = new Map<string, Model>(), tables = new Map<string, OrmTable>();
  for (const f of p.files) if (/(^|\/)db\/(?:\w+_)?schema\.rb$/.test(f.path)) {
    const lines = f.code.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const m = /^\s*create_table\s+["'](\w+)["'](.*)$/.exec(lines[i]);
      if (m) {
        const columns = new Map<string, OrmColumn>(), indexes: string[][] = [];
        const pk = /primary_key:\s*(\[[^\]]*\]|["']\w+["'])/.exec(m[2]);
        if (pk) indexes.push(quoted(pk[1])); else if (!/id:\s*false/.test(m[2])) columns.set('id', column('id', { indexed: true }));
        for (i++; i < lines.length && !/^\s*end\b/.test(lines[i]); i++) {
          const ix = /^\s*t\.index\s*\(?\s*(\[[^\]]*\]|["'][^"']+["'])(.*)$/.exec(lines[i]);
          if (ix) { if (!/using:\s*:(?:gin|gist|brin)/.test(ix[2])) { const cols = quoted(ix[1]); if (cols.every(x => /^\w+$/.test(x))) indexes.push(cols); } continue; }
          const c = /^\s*t\.(\w+)\s+["'](\w+)["']/.exec(lines[i]);
          if (c) columns.set(c[2], column(c[2], { lowCardinality: /^(?:boolean|enum)$/.test(c[1]), foreignKey: /_id$/.test(c[2]) }));
        }
        tables.set(m[1], { orm: 'rails', name: m[1], dbName: m[1], file: f.path, line: lines.slice(0, i).length, columns, indexes, dialect: /enable_extension|postgresql|using: :btree/.test(f.code) ? 'postgresql' : 'unknown' });
      }
      const a = /^\s*add_index\s+["'](\w+)["']\s*,\s*(\[[^\]]*\]|["']\w+["'])/.exec(lines[i]);
      if (a) tables.get(a[1])?.indexes.push(quoted(a[2]));
    }
  }
  if (!tables.size) return out;
  for (const c of p.classes) {
    if (!/(^|\/)models\//.test(c.file.path) || !p.inherits(c, n => n === 'ApplicationRecord' || n === 'Base')) continue;
    const text = c.file.code.slice(c.open, c.close), parent = c.parents.map(x => p.cls(x)).find(x => x && !/^(?:ApplicationRecord|Base)$/.test(x.name));
    const dbName = /self\.table_name\s*=\s*["'](\w+)["']/.exec(text)?.[1] ?? snake((parent && /models\//.test(parent.file.path) ? parent : c).name).replace(/[a-z\d]+$/, plural), t = tables.get(dbName);
    if (!t) continue;
    const relations = new Map<string, Relation>();
    for (const r of text.matchAll(/^\s*(belongs_to|has_one|has_many|has_and_belongs_to_many)\s+:(\w+)([^\n]*)/gm)) relations.set(r[2], { name: r[2], to: /class_name:\s*["'](?:\w+::)*(\w+)["']/.exec(r[3])?.[1] ?? '', lazy: true, many: /many/.test(r[1]), line: lineAt(c.file.code, c.open + r.index!) });
    out.set(c.name, { cls: c, relations, table: { ...t, name: c.name } });
  }
  return out;
}

export interface World { program: Program; models: Map<string, Model>; entries: Entry[]; lang: ProgramLang }

export function readWorlds(files: SourceFile[]): World[] {
  return (['java', 'cs', 'php', 'rb'] as const).filter(l => files.some(f => f.lang === l)).map(lang => {
    const program = new Program(lang, files), models = { java: jpa, cs: efcore, php: laravel, rb: rails }[lang](program), all = entries(program);
    program.reach(all);
    return { program, models, entries: all, lang };
  });
}

/* ------------------------------------------------------------ calls that reach the database */

export interface DbCall { what: string; model: Model | null; /** Where its arguments are: the item has to be in there. */ from: number; to: number }

const JAVA_REPO = /^(?:Jpa|Crud|PagingAndSorting|ListCrud|ListPagingAndSorting)Repository$/;
export const isRepository = (p: Program, c: Cls | null): boolean => !!c && c.kind === 'interface' && (p.inherits(c, n => JAVA_REPO.test(n)) || c.parents.some(x => JAVA_REPO.test(simpleType(x))));
export function repositoryEntity(p: Program, c: Cls, depth = 0): string | null {
  for (const x of c.parents) { const g = /<\s*([\w.]+)\s*,/.exec(x); if (g && p.cls(g[1])) return simpleType(g[1]); const pc = depth < 4 ? p.cls(x) : null; const e = pc && repositoryEntity(p, pc, depth + 1); if (e) return e; }
  return null;
}

const ELOQUENT_END = /^(?:get|first|firstOrFail|find|findOrFail|findMany|count|exists|sum|avg|max|min|pluck|value|paginate|update|delete|insert|create|updateOrCreate|firstOrCreate|save|sole|all)$/;
const EF_END = /^(?:First|FirstOrDefault|Single|SingleOrDefault|ToList|ToArray|ToDictionary|Any|All|Count|LongCount|Sum|Max|Min|Average|Find|Last|LastOrDefault)(?:Async)?$/;
const AR_END = /^(?:find|find_by|find_by!|find_or_create_by!?|find_or_initialize_by|take|first|last|exists\?|count|sum|pluck|pick|update_all|delete_all|create!?|update!?|load|to_a|ids|maximum|minimum)$/;

const seen = new WeakMap<Call, DbCall | null>();
/** Whether this call sends a query, and which text belongs to it. */
export function dbCall(w: World, m: Method, c: Call): DbCall | null {
  let d = seen.get(c); if (d === undefined) seen.set(c, d = findDbCall(w, m, c));
  return d;
}
function findDbCall(w: World, m: Method, c: Call): DbCall | null {
  const p = w.program, bare = m.cls.bare, code = m.cls.file.code;
  if (w.lang === 'java') {
    if (!c.receiver || c.receiver === '?' || c.open < 0) return null;
    const type = p.field(m.cls, c.receiver.replace('this.', ''))?.type ?? p.typeOf(m, c.receiver, c.at); if (!type) return null;
    const t = simpleType(type), cls = p.cls(t);
    if (isRepository(p, cls) && /^(?:find|get|read|query|count|exists|delete|remove|save|stream|search|update|insert|load|list|fetch)/.test(c.name) && !/^(?:saveAll|findAllById|deleteAll\w*|getOne|getReferenceById|flush)$/.test(c.name)) return { what: `${c.receiver}.${c.name}()`, model: w.models.get(repositoryEntity(p, cls!) ?? '') ?? null, from: c.open, to: c.close };
    if (t === 'EntityManager' && /^(?:find|createQuery|createNativeQuery|createNamedQuery|merge)$/.test(c.name)) { const end = bare.indexOf(';', c.close); return { what: `${c.receiver}.${c.name}()`, model: null, from: c.open, to: end < 0 ? c.close : end }; }
    if (/^(?:NamedParameter)?Jdbc(?:Template|Client|Operations)$/.test(t) && /^(?:query|queryForObject|queryForList|queryForMap|update|execute)$/.test(c.name)) return { what: `${c.receiver}.${c.name}()`, model: null, from: c.open, to: c.close };
    return null;
  }
  // the statement around the call: a chain that starts at a model and ends in a call that runs it
  if (!(w.lang === 'php' ? ELOQUENT_END : w.lang === 'cs' ? EF_END : AR_END).test(c.name)) return null;
  const before = bare.slice(Math.max(m.open, c.at - 4000), c.at), base = c.at - before.length;
  if (w.lang === 'php') {
    const start = Math.max(before.lastIndexOf(';'), before.lastIndexOf('{'), before.lastIndexOf('}')) + 1, chain = before.slice(start);
    let s = /(?:^|[^\w\\>])\\?((?:\w+\\)*[A-Z]\w*)::\s*(?:query\(\)|(\w+)\s*\()?((?!.*(?:;|\bfunction\b|\bfn\b))[\s\S]*)$/.exec(chain);
    // a class name in small letters is legal too; only the name of a model counts
    if (!s) { s = /(?:^|[^\w\\>$])\\?((?:\w+\\)*[a-z_]\w*)::\s*(?:query\(\)|(\w+)\s*\()?((?!.*(?:;|\bfunction\b|\bfn\b))[\s\S]*)$/.exec(chain); if (s && !w.models.has(simpleType(s[1]))) s = null; }
    if (!s || depthOf(chain.slice(s.index)) !== 0) return null;
    const model = w.models.get(simpleType(s[1])) ?? null, isDb = simpleType(s[1]) === 'DB' && /^(?:table|select|selectOne|statement|update|insert|delete)$/.test(s[2] ?? c.name);
    if (!model && !isDb) return null;
    if (model && !s[2] && !s[3].trim() && model.cls.methods.some(x => x.name === c.name)) return null; // a method of the project with the same name
    return { what: `${simpleType(s[1])}::${s[2] === c.name || !(s[2] ?? s[3].trim()) ? c.name : `…->${c.name}`}()`, model, from: base + start + s.index, to: c.close };
  }
  if (w.lang === 'cs') {
    const start = Math.max(before.lastIndexOf(';'), before.lastIndexOf('{'), before.lastIndexOf('}')) + 1, chain = before.slice(start);
    const s = /\b((?:this\.)?\w+)\s*\.\s*(\w+)\s*(?:\.[\s\S]*)?\.\s*$/.exec(chain.replace(/^[\s\S]*?\b(?:await|return|=|\()\s*(?=\w+\s*\.)/, x => ' '.repeat(x.length))); if (!s) return null;
    const type = p.field(m.cls, s[1].replace('this.', ''))?.type ?? p.typeOf(m, s[1], c.at), ctx = type ? p.cls(type) : null;
    if (!ctx || !(/DbContext$/.test(ctx.name) || p.inherits(ctx, n => /DbContext$/.test(n)))) return null;
    const set = p.field(ctx, s[2])?.type, entity = set && /^DbSet</.test(set) ? elementType(set) : null; if (!entity) return null;
    return { what: `${s[1]}.${s[2]}…${c.name}()`, model: w.models.get(entity) ?? null, from: base + start + s.index, to: c.close };
  }
  if (!c.receiver) return null;
  const line = before.lastIndexOf('\n') + 1, s = /(?:^|[^\w:.@])((?:[A-Z]\w*::)*[A-Z]\w*)\.([\w?!.()\s:,"'[\]=>@&-]*)$/.exec(before.slice(line) + (c.receiver ? '' : ''));
  const root = s?.[1] ?? /^((?:[A-Z]\w*::)*[A-Z]\w*)\b/.exec(c.receiver)?.[1], model = root ? w.models.get(root.split('::').pop()!) : undefined;
  if (!model) return null;
  const eol = bare.indexOf('\n', c.at);
  return { what: `${root!.split('::').pop()}.${c.name}`, model, from: base + line, to: c.open >= 0 ? c.close : eol < 0 ? c.close : eol };
}
const depthOf = (s: string) => { let d = 0; for (const c of s) if (c === '(' || c === '[') d++; else if (c === ')' || c === ']') d--; return d; };

/** Names of the web and database frameworks in use, for the report. */
export function frameworksOf(files: SourceFile[]): string[] {
  const found = new Set<string>();
  const signs: Array<[string, SourceFile['lang'], RegExp]> = [
    ['Spring Boot', 'java', /@SpringBootApplication\b|import\s+org\.springframework\.web/], ['JAX-RS', 'java', /import\s+(?:javax|jakarta)\.ws\.rs\./], ['JPA', 'java', /import\s+(?:javax|jakarta)\.persistence\./], ['MyBatis', 'java', /import\s+(?:org\.apache\.ibatis|com\.baomidou\.mybatisplus)\./],
    ['ASP.NET Core', 'cs', /using\s+Microsoft\.AspNetCore\b/], ['Entity Framework', 'cs', /using\s+Microsoft\.EntityFrameworkCore\b/], ['Dapper', 'cs', /using\s+Dapper\b/],
    ['Laravel', 'php', /use\s+Illuminate\\/], ['Symfony', 'php', /use\s+Symfony\\Bundle/], ['Doctrine', 'php', /use\s+Doctrine\\ORM/], ['WordPress', 'php', /\badd_action\s*\(\s*['"]/],
    ['Rails', 'rb', /<\s*(?:ApplicationController|ActionController::(?:Base|API)|ApplicationRecord|ActiveRecord::Base)\b/], ['Sinatra', 'rb', /require\s+['"]sinatra/],
    ['Next.js', 'ts', /from\s+['"]next(?:\/[\w-]+)*['"]/], ['NestJS', 'ts', /from\s+['"]@nestjs\/common['"]/], ['Express', 'ts', /(?:from\s+|require\(\s*)['"]express['"]/], ['Fastify', 'ts', /(?:from\s+|require\(\s*)['"]fastify['"]/], ['Hono', 'ts', /from\s+['"]hono['"]/], ['tRPC', 'ts', /from\s+['"]@trpc\/server['"]/], ['Remix', 'ts', /from\s+['"]@remix-run\//], ['SvelteKit', 'ts', /from\s+['"]@sveltejs\/kit['"]/],
    ['Prisma', 'ts', /from\s+['"]@prisma\/client['"]/], ['Drizzle', 'ts', /from\s+['"]drizzle-orm/], ['TypeORM', 'ts', /from\s+['"]typeorm['"]/],
    ['Django', 'py', /from\s+django\b|import\s+django\b/], ['FastAPI', 'py', /from\s+fastapi\b/], ['Flask', 'py', /from\s+flask\b/], ['SQLAlchemy', 'py', /from\s+sqlalchemy\b/], ['SQLModel', 'py', /from\s+sqlmodel\b/],
    ['Gin', 'go', /"github\.com\/gin-gonic\/gin"/], ['Echo', 'go', /"github\.com\/labstack\/echo/], ['Fiber', 'go', /"github\.com\/gofiber\/fiber/], ['chi', 'go', /"github\.com\/go-chi\/chi/], ['GORM', 'go', /"gorm\.io\/gorm"/]
  ];
  for (const f of files) for (const [name, lang, sign] of signs) if (f.lang === lang && !found.has(name) && sign.test(f.code)) found.add(name);
  return signs.map(s => s[0]).filter(n => found.has(n));
}
