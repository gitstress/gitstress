/**
 * Schema readers for Drizzle (TS), Django and SQLAlchemy / SQLModel (Python).
 *
 * Each produces tables with columns and the column lists of their indexes, so the
 * unindexed-filter rules can decide whether a filter is covered by an index whose
 * first column it uses. Anything ambiguous (duplicate model names, unknown parents)
 * is dropped so that rules stay silent rather than guess.
 */

import { lineAt, matchBracket, objectKeys, type SourceFile } from './source';

export interface OrmColumn { name: string; indexed: boolean; foreignKey: boolean; relation: boolean; /** enum / boolean / choices column */ lowCardinality?: boolean }
export interface OrmTable {
  orm: 'drizzle' | 'django' | 'sqlalchemy' | 'jpa' | 'laravel' | 'efcore' | 'rails' | 'gorm' | 'typeorm' | 'supabase' | 'mongoose';
  name: string; // class / variable name used in queries
  dbName: string;
  file: string;
  line: number;
  columns: Map<string, OrmColumn>;
  indexes: string[][];
  dialect: 'postgresql' | 'mysql' | 'sqlite' | 'mongodb' | 'unknown';
  /** Django: query aliases (author_id → author). JPA, GORM, TypeORM: database column → name in the code. */
  aliases?: Map<string, string>;
  /** Code that we cannot read changes the table or its queries, so nothing is said about missing indexes. */
  unsure?: boolean;
}

export function leadsIndex(t: OrmTable, col: string): boolean {
  const c = t.columns.get(col);
  if (c?.indexed) return true;
  if (c?.foreignKey && t.dialect === 'mysql') return true; // InnoDB indexes FKs
  return t.indexes.some(ix => ix[0] === col);
}

const stringsIn = (s: string) => [...s.matchAll(/['"]([\w-]+)['"]/g)].map(m => m[1].replace(/^-/, ''));

/* ------------------------------------------------------------------ Drizzle */

export function parseDrizzle(files: SourceFile[]): Map<string, OrmTable> {
  const tables = new Map<string, OrmTable>();
  const dupes = new Set<string>();
  for (const f of files) {
    if (f.lang !== 'ts' || !/drizzle-orm/.test(f.code)) continue;
    const code = f.code;
    for (const m of code.matchAll(/(?:export\s+)?const\s+(\w+)\s*=\s*(pgTable|mysqlTable|sqliteTable|\w+)\s*\(\s*['"`]([^'"`]+)['"`]\s*,\s*\{/g)) {
      const fn = m[2];
      if (!/Table$/.test(fn) && fn !== 'pgTable' && fn !== 'mysqlTable' && fn !== 'sqliteTable') continue;
      const dialect = fn.startsWith('mysql') ? 'mysql' : fn.startsWith('sqlite') ? 'sqlite' : 'postgresql';
      const open = m.index! + m[0].length - 1;
      const close = matchBracket(code, open);
      const keys = objectKeys(code, open);
      if (close < 0 || !keys) continue;
      const columns = new Map<string, OrmColumn>();
      keys.forEach((k, i) => {
        const end = i + 1 < keys.length ? keys[i + 1].valueStart : close;
        const val = k.valueStart > 0 ? code.slice(k.valueStart, end) : '';
        columns.set(k.key, { name: k.key, indexed: /\.primaryKey\(\)|\.unique\(\)/.test(val), foreignKey: /\.references\(/.test(val), relation: false, lowCardinality: /^\s*(boolean\s*\(|\w+Enum\s*\()/.test(val) });
      });
      // extra config: third argument callback / array with index().on(t.a, t.b), primaryKey({ columns: [...] })
      const callOpen = code.lastIndexOf('(', open);
      const callClose = matchBracket(code, callOpen);
      const extra = callClose > close ? code.slice(close, callClose) : '';
      const indexes: string[][] = [];
      for (const on of extra.matchAll(/\.on\(\s*([^)]*)\)/g)) {
        const cols = [...on[1].matchAll(/\w+\.(\w+)/g)].map(x => x[1]);
        if (cols.length) indexes.push(cols);
      }
      for (const pk of extra.matchAll(/primaryKey\(\s*\{\s*columns\s*:\s*\[([^\]]*)\]/g)) {
        const cols = [...pk[1].matchAll(/\w+\.(\w+)/g)].map(x => x[1]);
        if (cols.length) indexes.push(cols);
      }
      if (tables.has(m[1])) dupes.add(m[1]);
      tables.set(m[1], { orm: 'drizzle', name: m[1], dbName: m[3], file: f.path, line: lineAt(code, m.index!), columns, indexes, dialect });
    }
  }
  for (const d of dupes) tables.delete(d);
  return tables;
}

/* ------------------------------------------------------------------ Python classes */

interface PyClass { name: string; bases: string; file: SourceFile; line: number; bodyStart: number; bodyEnd: number; statements: Array<{ name: string; annotation: string; rhs: string; offset: number }>; meta: string }

function pyClasses(file: SourceFile): PyClass[] {
  const code = file.code;
  const out: PyClass[] = [];
  for (const m of code.matchAll(/^([ \t]*)class\s+(\w+)\s*(\()?/gm)) {
    const indent = m[1].length;
    let bases = '';
    let headerEnd = m.index! + m[0].length;
    if (m[3]) {
      const open = m.index! + m[0].length - 1;
      const close = matchBracket(code, open);
      if (close < 0) continue;
      bases = code.slice(open + 1, close);
      headerEnd = close + 1;
    }
    const colon = code.indexOf(':', headerEnd);
    if (colon < 0) continue;
    const bodyStart = code.indexOf('\n', colon) + 1;
    // body: following lines indented deeper than the class line
    let pos = bodyStart;
    let bodyEnd = bodyStart;
    let bodyIndent = -1;
    while (pos < code.length) {
      const nl = code.indexOf('\n', pos);
      const lineEnd = nl < 0 ? code.length : nl;
      const text = code.slice(pos, lineEnd);
      if (text.trim()) {
        const ind = text.length - text.trimStart().length;
        if (ind <= indent) break;
        if (bodyIndent < 0) bodyIndent = ind;
      }
      bodyEnd = lineEnd;
      pos = lineEnd + 1;
    }
    if (bodyIndent < 0) continue;
    const statements: PyClass['statements'] = [];
    let meta = '';
    const body = code.slice(bodyStart, bodyEnd);
    for (const s of body.matchAll(new RegExp(`^[ \\t]{${bodyIndent}}(\\w+)\\s*(?::([^=\\n]+))?=\\s*`, 'gm'))) {
      const rhsStart = bodyStart + s.index! + s[0].length;
      const callOpen = code.slice(rhsStart).search(/[(\[]/);
      const lineEnd = code.indexOf('\n', rhsStart);
      let rhsEnd = lineEnd < 0 ? code.length : lineEnd;
      if (callOpen >= 0 && rhsStart + callOpen < rhsEnd) {
        const close = matchBracket(code, rhsStart + callOpen);
        if (close > 0) rhsEnd = Math.max(rhsEnd, close + 1);
      }
      statements.push({ name: s[1], annotation: (s[2] ?? '').trim(), rhs: code.slice(rhsStart, rhsEnd), offset: bodyStart + s.index! });
    }
    const metaMatch = body.match(new RegExp(`^[ \\t]{${bodyIndent}}class\\s+Meta\\b[^:]*:`, 'm'));
    if (metaMatch) {
      const mStart = bodyStart + metaMatch.index!;
      const nextSibling = body.slice(metaMatch.index! + metaMatch[0].length).search(new RegExp(`\\n[ \\t]{${bodyIndent}}\\S`));
      meta = code.slice(mStart, nextSibling < 0 ? bodyEnd : mStart + metaMatch[0].length + nextSibling);
    }
    out.push({ name: m[2], bases, file, line: lineAt(code, m.index!), bodyStart, bodyEnd, statements, meta });
  }
  return out;
}

/* ------------------------------------------------------------------ Django */

export function parseDjango(files: SourceFile[]): Map<string, OrmTable> {
  const classes = files.filter(f => f.lang === 'py' && /from\s+django\.db\s+import\s+models|django\.db\.models/.test(f.code)).flatMap(pyClasses);
  const byName = new Map<string, PyClass[]>();
  for (const c of classes) byName.set(c.name, [...(byName.get(c.name) ?? []), c]);

  const isModel = (c: PyClass, depth = 0): boolean => {
    if (/\bmodels\.Model\b|(^|[\s,])Model\b/.test(c.bases)) return true;
    if (depth > 4) return false;
    return c.bases.split(',').map(b => b.trim().split('.').pop()!).some(b => byName.get(b)?.length === 1 && isModel(byName.get(b)![0], depth + 1));
  };

  const tables = new Map<string, OrmTable>();
  for (const [name, list] of byName) {
    if (list.length !== 1) continue; // ambiguous across apps
    const cls = list[0];
    if (!isModel(cls)) continue;
    const columns = new Map<string, OrmColumn>();
    const indexes: string[][] = [];
    const aliases = new Map<string, string>();
    let unknownParent = false;
    const chain: PyClass[] = [];
    const walk = (c: PyClass, depth: number) => {
      chain.push(c);
      if (depth > 4) return;
      for (const b of c.bases.split(',').map(x => x.trim().split('.').pop()!).filter(Boolean)) {
        if (b === 'Model' || /^(models|object|Meta)$/.test(b)) continue;
        const p = byName.get(b);
        if (p?.length === 1) walk(p[0], depth + 1); else unknownParent = true;
      }
    };
    walk(cls, 0);
    let explicitPk = false;
    for (const c of chain) {
      for (const s of c.statements) {
        const fm = s.rhs.match(/^(?:models\.)?(\w*Field|ForeignKey|OneToOneField|ManyToManyField|GenericForeignKey)\s*\(/);
        if (!fm || columns.has(s.name)) continue;
        const type = fm[1];
        const relation = type === 'ManyToManyField' || type === 'GenericForeignKey';
        const fk = type === 'ForeignKey' || type === 'OneToOneField';
        const noIndex = /db_index\s*=\s*False/.test(s.rhs);
        const pk = /primary_key\s*=\s*True/.test(s.rhs);
        if (pk) explicitPk = true;
        const indexed = pk || /\bunique\s*=\s*True|db_index\s*=\s*True/.test(s.rhs) || ((fk || type === 'SlugField') && !noIndex);
        columns.set(s.name, { name: s.name, indexed, foreignKey: fk, relation, lowCardinality: /^(Null)?BooleanField$/.test(type) || /\bchoices\s*=/.test(s.rhs) });
        if (fk) aliases.set(`${s.name}_id`, s.name);
      }
      const meta = c.meta;
      for (const ix of meta.matchAll(/Index\s*\(([^)]*fields\s*=\s*[\[(][^\])]*[\])][^)]*)\)/g)) {
        const fields = ix[1].match(/fields\s*=\s*[\[(]([^\])]*)[\])]/);
        const cols = fields ? stringsIn(fields[1]) : [];
        if (cols.length) indexes.push(cols);
      }
      for (const ix of meta.matchAll(/UniqueConstraint\s*\(([^)]*)\)/g)) {
        const fields = ix[1].match(/fields\s*=\s*[\[(]([^\])]*)[\])]/);
        const cols = fields ? stringsIn(fields[1]) : [];
        if (cols.length) indexes.push(cols);
      }
      for (const t of meta.matchAll(/(?:unique_together|index_together)\s*=\s*([\[(][\s\S]*?[\])])\s*$/gm)) {
        const groups = [...t[1].matchAll(/[\[(]\s*((?:['"][\w-]+['"]\s*,?\s*)+)[\])]/g)].map(g => stringsIn(g[1]));
        if (groups.length) groups.forEach(g => g.length && indexes.push(g)); else { const flat = stringsIn(t[1]); if (flat.length) indexes.push(flat); }
      }
    }
    if (!explicitPk) columns.set('id', { name: 'id', indexed: true, foreignKey: false, relation: false });
    columns.set('pk', { name: 'pk', indexed: true, foreignKey: false, relation: false });
    if (unknownParent) {
      // fields may come from a parent we could not read: mark the table so keys not found are unprovable
      aliases.set('__unknown_parent__', '1');
    }
    const dbTable = cls.meta.match(/db_table\s*=\s*['"]([^'"]+)['"]/)?.[1] ?? name.toLowerCase();
    tables.set(name, { orm: 'django', name, dbName: dbTable, file: cls.file.path, line: cls.line, columns, indexes, dialect: 'unknown', aliases });
  }
  return tables;
}

/* ------------------------------------------------------------------ SQLAlchemy / SQLModel */

export function parseSqlAlchemy(files: SourceFile[]): Map<string, OrmTable> {
  const py = files.filter(f => f.lang === 'py' && /sqlalchemy|sqlmodel|flask_sqlalchemy/i.test(f.code));
  const allPy = files.filter(f => f.lang === 'py' || f.lang === 'other').map(f => f.content).join('\n');
  const dialect: OrmTable['dialect'] = /mysql\+|mysql:\/\/|mariadb/i.test(allPy) && !/postgres/i.test(allPy) ? 'mysql' : /postgres/i.test(allPy) ? 'postgresql' : 'unknown';
  const tables = new Map<string, OrmTable>();
  const dupes = new Set<string>();
  const moduleIndexes: Array<{ model: string; col: string }> = [];
  // `class Kind(str, Enum)`: a column typed with one of these holds only a few values, even when stored as String
  const enums = new Set<string>();
  for (const f of files) if (f.lang === 'py') for (const m of f.code.matchAll(/^\s*class\s+(\w+)\s*\([^)]*\b(?:Str|Int)?Enum\b[^)]*\)/gm)) enums.add(m[1]);
  const fewValues = (annotation: string) => /\bbool\b/.test(annotation) || [...annotation.matchAll(/\w+/g)].some(m => enums.has(m[0]));

  for (const f of py) {
    for (const m of f.code.matchAll(/\bIndex\s*\(\s*['"][^'"]*['"]\s*,\s*(\w+)\.(\w+)/g)) moduleIndexes.push({ model: m[1], col: m[2] });
    for (const cls of pyClasses(f)) {
      const hasTablename = cls.statements.some(s => s.name === '__tablename__');
      const sqlmodelTable = /\btable\s*=\s*True/.test(cls.bases);
      const isSqlModelSchema = /\bSQLModel\b/.test(cls.bases) && !sqlmodelTable;
      const colStatements = cls.statements.filter(s => /^(?:sa\.|sqlalchemy\.|db\.|orm\.)?(Column|mapped_column|Field|relationship)\s*\(/.test(s.rhs));
      if (isSqlModelSchema || (!hasTablename && !sqlmodelTable)) continue;
      if (!colStatements.length) continue;
      const columns = new Map<string, OrmColumn>();
      for (const s of colStatements) {
        const kind = s.rhs.match(/(Column|mapped_column|Field|relationship)\s*\(/)![1];
        columns.set(s.name, {
          name: s.name,
          indexed: /\bprimary_key\s*=\s*True|\bindex\s*=\s*True|\bunique\s*=\s*True/.test(s.rhs),
          foreignKey: /ForeignKey\s*\(|foreign_key\s*=/.test(s.rhs),
          relation: kind === 'relationship',
          lowCardinality: /\b(Boolean|Enum)\b\s*[(,)]/.test(s.rhs) || fewValues(s.annotation)
        });
      }
      // SQLModel / annotations without assignment are not columns we can see; fine.
      const indexes: string[][] = [];
      const targs = cls.statements.find(s => s.name === '__table_args__')?.rhs ?? '';
      for (const ix of targs.matchAll(/\b(?:Index|UniqueConstraint|PrimaryKeyConstraint)\s*\(([^)]*)\)/g)) {
        const isIndex = /^\s*['"]/.test(ix[1]) && /\bIndex\b/.test(ix[0]);
        const strs = stringsIn(ix[1]);
        const cols = isIndex ? strs.slice(1) : strs;
        if (cols.length) indexes.push(cols);
      }
      const dbName = cls.statements.find(s => s.name === '__tablename__')?.rhs.match(/['"]([^'"]+)['"]/)?.[1] ?? cls.name.toLowerCase();
      if (tables.has(cls.name)) dupes.add(cls.name);
      tables.set(cls.name, { orm: 'sqlalchemy', name: cls.name, dbName, file: f.path, line: cls.line, columns, indexes, dialect });
    }
  }
  for (const d of dupes) tables.delete(d);
  for (const mi of moduleIndexes) tables.get(mi.model)?.indexes.push([mi.col]);
  return tables;
}
