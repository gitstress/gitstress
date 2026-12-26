/**
 * Supabase: the tables from the SQL in the repository, and the queries of its client.
 *
 * The client builds its queries from names in quotes (`supabase.from('orders').select().eq('customer', id)`), so the
 * SQL files are the only place that says which indexes exist. All of them are taken together, and an index that some
 * file drops still counts: silence is better than a wrong finding. A table that no file creates is unknown, and its
 * queries are counted as not checked.
 */

import type { OrmColumn, OrmTable } from './orm_schemas';
import { splitArgs } from './program';
import { isNonServingPath, lineAt, matchBracket, type SourceFile } from './source';

const NAME = '(?:"?\\w+"?\\s*\\.\\s*)?"?(\\w+)"?';
const TABLE = new RegExp(`\\bCREATE\\s+(?:UNLOGGED\\s+|FOREIGN\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${NAME}\\s*\\(`, 'gi');
const VIEW = new RegExp(`\\bCREATE\\s+(?:OR\\s+REPLACE\\s+)?(?:RECURSIVE\\s+|MATERIALIZED\\s+)?VIEW\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${NAME}`, 'gi');
const INDEX = new RegExp(`\\bCREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+(?:CONCURRENTLY\\s+)?(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:"?[\\w.-]+"?\\s+)?ON\\s+(?:ONLY\\s+)?${NAME}\\s*(?:USING\\s+\\w+\\s*)?\\(`, 'gi');
const ALTER = new RegExp(`\\bALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?${NAME}\\s([^;]*)`, 'gi');
const POLICY = new RegExp(`\\bCREATE\\s+POLICY\\s+(?:"[^"]*"|\\w+)\\s+ON\\s+${NAME}([^;]*)`, 'gi');
const ENUM = new RegExp(`\\bCREATE\\s+TYPE\\s+${NAME}\\s+AS\\s+ENUM`, 'gi');

/** The columns of an index up to the first expression. The class of operators and the order do not matter. */
function leading(list: string): string[] {
  const out: string[] = [];
  for (const { text } of splitArgs(list)) { const m = /^\s*"?(\w+)"?\s*(?!\()(?=\s|$)/.exec(`${text} `); if (!m) break; out.push(m[1].toLowerCase()); }
  return out;
}

export interface Supabase {
  tables: Map<string, OrmTable>;
  /** Tables whose rules (RLS) add `column = auth.uid()` to each query of a visitor. */
  ownerColumns: Map<string, Set<string>>;
  views: Set<string>;
}

export function parseSupabaseSql(files: SourceFile[]): Supabase {
  const tables = new Map<string, OrmTable>(), ownerColumns = new Map<string, Set<string>>(), views = new Set<string>(), enums = new Set<string>();
  const sql = files.filter(f => /\.sql$/i.test(f.path)).map(f => ({ f, text: f.content.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, ' ')) }));
  for (const { text } of sql) for (const m of text.matchAll(ENUM)) enums.add(m[1].toLowerCase());

  const column = (t: OrmTable, def: string) => {
    const m = /^\s*"?(\w+)"?\s+(?:"?\w+"?\s*\.\s*)?"?(\w+)"?([\s\S]*)$/.exec(def); if (!m) return;
    const name = m[1].toLowerCase(), old = t.columns.get(name), rest = m[3];
    const c: OrmColumn = {
      name, indexed: !!old?.indexed || /\bPRIMARY\s+KEY\b|\bUNIQUE\b/i.test(rest), foreignKey: !!old?.foreignKey || /\bREFERENCES\b/i.test(rest), relation: false,
      lowCardinality: /^(?:bool|boolean)$/i.test(m[2]) || enums.has(m[2].toLowerCase()) || new RegExp(`\\bCHECK\\s*\\(+\\s*"?${name}"?\\)?(?:::\\w+)?\\s*(?:IN\\s*\\(|=\\s*ANY)`, 'i').test(rest)
    };
    t.columns.set(name, c);
  };
  const KEY = /^\s*(?:CONSTRAINT\s+(?:"[^"]*"|\w+)\s+)?(?:PRIMARY\s+KEY|UNIQUE)\b[^(]*\(([\s\S]*?)\)/i;

  for (const { f, text } of sql) for (const m of text.matchAll(TABLE)) {
    const open = m.index! + m[0].length - 1, close = matchBracket(text, open), name = m[1].toLowerCase(); if (close < 0) continue;
    const t: OrmTable = tables.get(name) ?? { orm: 'supabase', name: m[1], dbName: m[1], file: f.path, line: lineAt(text, m.index!), columns: new Map(), indexes: [], dialect: 'postgresql' };
    tables.set(name, t);
    for (const { text: part } of splitArgs(text.slice(open + 1, close))) {
      const key = KEY.exec(part);
      if (key) t.indexes.push(leading(key[1])); else if (!/^\s*(?:CONSTRAINT|FOREIGN\s+KEY|CHECK|EXCLUDE|LIKE)\b/i.test(part)) column(t, part);
    }
  }
  const renamed: Array<[string, string]> = [];
  for (const { text } of sql) for (const m of text.matchAll(ALTER)) {
    const to = /^\s*RENAME\s+TO\s+"?(\w+)"?/i.exec(m[2]); if (to) { renamed.push([m[1].toLowerCase(), to[1].toLowerCase()]); continue; }
  }
  // the new name has everything of the old one, and what is said about either counts for both
  for (const [from, to] of renamed) { const t = tables.get(from) ?? tables.get(to); if (t) { tables.set(from, t); tables.set(to, t); } }
  for (const { text } of sql) {
    for (const m of text.matchAll(ALTER)) {
      const t = tables.get(m[1].toLowerCase()); if (!t) continue;
      for (const { text: part } of splitArgs(m[2])) {
        const add = /^\s*ADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?([\s\S]+)$/i.exec(part); if (!add) continue;
        const key = KEY.exec(add[1]);
        if (key) t.indexes.push(leading(key[1])); else if (!/^\s*(?:CONSTRAINT|FOREIGN\s+KEY|CHECK|EXCLUDE|GENERATED)\b/i.test(add[1])) column(t, add[1]);
      }
      const name = /\bRENAME\s+(?:COLUMN\s+)?"?(\w+)"?\s+TO\s+"?(\w+)"?/i.exec(m[2]);
      if (name && t.columns.has(name[1].toLowerCase())) { // both names lead to the same indexes
        const [a, b] = [name[1].toLowerCase(), name[2].toLowerCase()]; t.columns.set(b, { ...t.columns.get(a)!, name: b });
        (t.aliases ??= new Map()).set(b, a);
      }
    }
    for (const m of text.matchAll(INDEX)) {
      const t = tables.get(m[1].toLowerCase()), open = m.index! + m[0].length - 1, close = matchBracket(text, open);
      if (t && close > 0) t.indexes.push(leading(text.slice(open + 1, close)));
    }
    for (const m of text.matchAll(VIEW)) views.add(m[1].toLowerCase());
    for (const m of text.matchAll(POLICY)) {
      const set = ownerColumns.get(m[1].toLowerCase()) ?? new Set<string>(); ownerColumns.set(m[1].toLowerCase(), set);
      for (const c of m[2].matchAll(/(?:"?\w+"?\s*\.\s*)?"?(\w+)"?\s*\)?\s*=\s*\(*\s*(?:SELECT\s+)?auth\s*\.\s*(?:uid|jwt)\s*\(/gi)) set.add(c[1].toLowerCase());
      for (const c of m[2].matchAll(/auth\s*\.\s*uid\s*\(\s*\)(?:\s+AS\s+"?\w+"?)?\s*\)?(?:::\w+)?\s*=\s*\(?\s*(?:"?\w+"?\s*\.\s*)?"?(\w+)"?/gi)) set.add(c[1].toLowerCase());
    }
    // an index whose table or column is put together in a function: all names in that file count as indexed
    if (/CREATE\s+(?:UNIQUE\s+)?INDEX[^;]*(?:%[IsL]|'\s*\|\||\|\|\s*')/i.test(text)) for (const [name, t] of tables) if (new RegExp(`\\b${name}\\b`, 'i').test(text)) for (const c of t.columns.values()) if (new RegExp(`'${c.name}'`, 'i').test(text)) c.indexed = true;
  }
  for (const t of tables.values()) for (const [b, a] of t.aliases ?? []) for (const ix of [...t.indexes]) if (ix.includes(a)) t.indexes.push(ix.map(c => (c === a ? b : c)));
  return { tables, ownerColumns, views };
}

/* ------------------------------------------------------------ queries */

const CLIENT = /['"]@supabase\/(?:supabase-js|ssr|postgrest-js|auth-helpers-\w+)(?:@[\w.^~-]+)?['"]|['"](?:jsr:|npm:|https:\/\/[^'"]*)@?supabase[^'"]*['"]|^\s*(?:from|import)\s+supabase\b/m;
export const usesSupabase = (files: SourceFile[]): boolean => files.some(f => (f.lang === 'ts' || f.lang === 'py') && CLIENT.test(f.code));

export interface QueryCall { name: string; args: string; at: number; negated?: boolean }
export interface SupabaseQuery { file: SourceFile; table: string; /** Offset of `.from(`. */ at: number; end: number; calls: QueryCall[]; /** What stands in front of the client: `const x =`, `await`. */ before: string }

/** The calls that follow each other from an offset on: `.select('*').eq('id', id)`. */
export function chainFrom(code: string, from: number): { calls: QueryCall[]; end: number } {
  const calls: QueryCall[] = []; let i = from, negated = false;
  for (;;) {
    const m = /^(?:\s|\\\r?\n)*(?:[!?])?\.\s*([A-Za-z_]\w*)\s*(<[^()]{0,300}>)?\s*(\()?/.exec(code.slice(i, i + 700)); if (!m) break;
    if (!m[3]) { if (m[1] !== 'not_') break; negated = true; i += m[0].length; continue; }
    const open = i + m[0].length - 1, close = matchBracket(code, open); if (close < 0) break;
    calls.push({ name: m[1].replace(/_$/, ''), args: code.slice(open + 1, close), at: i + m[0].indexOf('.'), ...(negated && { negated }) });
    negated = false; i = close + 1;
  }
  return { calls, end: i };
}

/** Where the expression in front of a `.` begins: `db`, `this.db!`, `(await createClient())`, `getClient(a).schema('x')`. */
function receiverStart(code: string, dot: number): number {
  let i = dot;
  const skip = () => { while (i > 0 && /[\s!?]/.test(code[i - 1])) i--; };
  for (;;) {
    skip();
    if (code[i - 1] === ')') {
      let depth = 0; const stop = Math.max(0, i - 2000);
      do { i--; if (code[i] === ')') depth++; else if (code[i] === '(') depth--; } while (depth && i > stop);
      if (depth) return dot;
    }
    const end = i; while (i > 0 && /[\w$]/.test(code[i - 1])) i--;
    if (/^(?:await|return|if|yield|from)$/.test(code.slice(i, end))) return end; // `await (…)`: the brackets were all of it
    const at = i; skip();
    if (code[i - 1] !== '.' || code[i - 2] === '.') return at;
    i--;
  }
}

/** All queries on tables, not yet judged. */
export function supabaseQueries(files: SourceFile[]): SupabaseQuery[] {
  const out: SupabaseQuery[] = [];
  for (const file of files) {
    if (file.lang !== 'ts' && file.lang !== 'py') continue;
    const code = file.code, re = file.lang === 'ts' ? /\.\s*from\s*\(\s*(?:(['"`])([\w.-]+)\1|([A-Za-z_$][\w$]*))\s*(?:as\s+\w+\s*)?,?\s*\)/g : /\.\s*(?:table|from_)\s*\(\s*(?:(['"])([\w.-]+)\1|([A-Za-z_]\w*))\s*\)/g;
    for (const m of code.matchAll(re)) {
      const table = m[2] ?? new RegExp(`(?:^|[\\s;])(?:(?:export\\s+)?const\\s+)?${m[3].replace(/\$/g, '\\$')}\\s*(?::\\s*\\w+\\s*)?=\\s*(['"\`])([\\w.-]+)\\1`).exec(code)?.[2];
      if (!table) continue;
      const { calls, end } = chainFrom(code, m.index! + m[0].length);
      if (!/^(?:select|update|delete|insert|upsert)$/.test(calls[0]?.name ?? '')) continue; // Array.from, storage.from('bucket').upload()
      const start = receiverStart(code, m.index!);
      out.push({ file, table, at: m.index!, end, calls, before: code.slice(Math.max(0, start - 300), start) });
    }
  }
  return out;
}

/** Queries on tables that the SQL files create, queries on others, and the names of those others, most asked first. */
export interface SupabaseCoverage { known: number; lost: number; unknown: string[] }

/** Which of the tables that the code asks for are unknown, because no SQL file creates them. */
export function supabaseCoverage(files: SourceFile[], schema: Supabase): SupabaseCoverage | null {
  if (!usesSupabase(files)) return null;
  const queries = supabaseQueries(files).filter(q => !isNonServingPath(q.file.path) && !/^(?:insert|upsert)$/.test(q.calls[0].name)); if (!queries.length) return null;
  const has = (t: string) => { const n = t.split('.').pop()!.toLowerCase(); return schema.tables.has(n) || schema.views.has(n); };
  const unknown = queries.filter(q => !has(q.table));
  const count = new Map<string, number>(); for (const q of unknown) count.set(q.table, (count.get(q.table) ?? 0) + 1);
  return { known: queries.length - unknown.length, lost: unknown.length, unknown: [...count].sort((a, b) => b[1] - a[1]).map(([t]) => t) };
}
