/**
 * Queries on columns that no index covers, for the Supabase client and for Mongoose. Both name the columns in the call
 * itself, so a query is only judged when all of its conditions can be read. The same standard as the other
 * `unindexed-filter` rules: every filtered column is known, no index starts with one of them, and at least one
 * condition compares with a value that is not written in the code (a fixed value usually matches much of the table).
 */

import { usesMongoose } from '../mongoose';
import { leadsIndex, type OrmTable } from '../orm_schemas';
import { lineAt, looksLowCardinality, matchBracket, objectKeys, type SourceFile } from '../source';
import { supabaseQueries, usesSupabase, type QueryCall, type Supabase, type SupabaseQuery } from '../supabase';
import type { Finding } from '../types';
import { inRanges, jsFunctionRange, jsRequestRanges, pyDefAt, pyDefs, pyIsHandler, type Range } from './context';
import { unindexedFinding } from './orm_unindexed';

const FIXED = /^\s*(?:-?\d+(?:\.\d+)?|true|false|null|undefined|True|False|None|(['"`])(?:(?!\1|\$\{).)*\1)\s*$/;
const judged = (t: OrmTable, cols: string[]) => cols.length > 0 && cols.every(c => t.columns.has(c)) && !cols.some(c => leadsIndex(t, c)) && !cols.every(c => t.columns.get(c)!.lowCardinality || looksLowCardinality(c));

/* ------------------------------------------------------------ Supabase */

/** The first argument when it is a name in quotes, and the text after it. */
const column = (args: string): { name: string; rest: string } | null => { const m = /^\s*(['"`])([^'"`$]+)\1\s*(?:,([\s\S]*))?$/.exec(args); return m ? { name: m[2], rest: m[3] ?? '' } : null; };
const HARMLESS = /^(?:select|update|delete|order|limit|range|single|maybeSingle|maybe_single|csv|returns|overrideTypes|throwOnError|abortSignal|execute|then|catch|finally|explain|retry|setHeader)$/;

/** The columns that an index could serve, or null when not everything can be read. */
function conditions(calls: QueryCall[]): { cols: string[]; first: QueryCall | null } | null {
  const cols: string[] = []; let varies = false, first: QueryCall | null = null;
  const use = (c: QueryCall, name: string, value: string) => { cols.push(name.toLowerCase()); first ??= c; if (!FIXED.test(value)) varies = true; };
  for (const c of calls) {
    if (HARMLESS.test(c.name)) { if (/^(?:then|catch|finally)$/.test(c.name)) break; continue; }
    if (/^(?:is|neq|not|like|ilike|likeAllOf|likeAnyOf|ilikeAllOf|ilikeAnyOf|isDistinct|notIn)$/.test(c.name) || c.negated) { if (!column(c.args)) return null; continue; } // no index helps, but others may
    if (c.name === 'match') {
      const open = c.args.indexOf('{'), keys = open >= 0 && !c.args.slice(0, open).trim() ? objectKeys(c.args, open) : null; if (!keys) return null;
      keys.forEach((k, i) => use(c, k.key, k.valueStart < 0 ? k.key : c.args.slice(k.valueStart, i + 1 < keys.length ? undefined : c.args.lastIndexOf('}'))));
      continue;
    }
    const a = column(c.args); if (!a) return null;
    if (c.name === 'filter') { const op = column(a.rest); if (!op || !/^(?:eq|in|gte?|lte?)$/.test(op.name)) return null; if (!/[.>-]/.test(a.name)) use(c, a.name, op.rest); continue; }
    if (!/^(?:eq|in|gte?|lte?)$/.test(c.name)) return null; // or, textSearch, contains, …
    if (/[.>-]/.test(a.name)) continue; // a joined table, a field inside JSON
    use(c, a.name, a.rest);
  }
  return varies ? { cols: [...new Set(cols)], first } : null;
}

/** Whether more conditions may be added to the query later, or by the function that gets it. */
function mayGrow(q: SupabaseQuery): boolean {
  const code = q.file.code, before = q.before;
  if (/\bawait\s*\(?\s*$/.test(before)) return false;
  const call = /([\w$]+)\s*\(\s*$/.exec(before); if (call && !/^(?:all|allSettled|race|push|if|return|await|run|gather|append)$/.test(call[1])) return true;
  const name = /(?:^|[\s;{(,])([\w$]+)\s*(?::[^=;{}]+)?=\s*\(?\s*$/.exec(before)?.[1]; if (!name) return false;
  const n = name.replace(/\$/g, '\\$'), rest = code.slice(q.end, q.end + 8000);
  return new RegExp(`(?<![\\w$.])${n}\\s*(?:=[^=]|\\.\\s*(?:eq|neq|gte?|lte?|in_?|is_?|or_?|not_?|like|ilike|match|filter|contains|textSearch|overlaps)\\b)|(?<!\\b(?:await|all|return)\\s*)[\\w$]+\\(\\s*${n}\\s*[,)]`).test(rest);
}

/** Where code runs for each visitor: request handlers, Edge Functions and pages that the server renders. */
function servedRanges(file: SourceFile): Range[] {
  const code = file.code, out = jsRequestRanges(file);
  if (/(^|\/)supabase\/functions\//.test(file.path)) for (const m of code.matchAll(/\b(?:Deno\.)?serve\s*\(/g)) { const end = matchBracket(code, m.index! + m[0].length - 1); if (end > 0) out.push([m.index!, end]); }
  if (/(^|\/)app\/(?:.*\/)?(?:page|layout)\.[jt]sx?$/.test(file.path) && !/^\s*['"]use client['"]/.test(code)) { const d = /export\s+default\s+(?=async\b|function\b)/.exec(code), r = d && jsFunctionRange(code, d.index + d[0].length); if (r) out.push(r); }
  return out;
}

export function supabaseUnindexedFilter(files: SourceFile[], schema: Supabase): Finding[] {
  if (!schema.tables.size || !usesSupabase(files)) return [];
  const out: Finding[] = [], ranges = new Map<SourceFile, Range[]>(), seen = new Set<string>();
  for (const q of supabaseQueries(files)) {
    if (/^(?:insert|upsert)$/.test(q.calls[0].name)) continue;
    const key = q.table.split('.').pop()!.toLowerCase(), t = schema.tables.get(key); if (!t || schema.views.has(key)) continue;
    const c = conditions(q.calls); if (!c?.first || !judged(t, c.cols)) continue;
    // the rules of the table add their own condition to a visitor's query, and its index can be used
    if ([...schema.ownerColumns.get(key) ?? []].some(o => leadsIndex(t, o))) continue;
    if (mayGrow(q)) continue;
    const id = `${q.file.path}:${lineAt(q.file.code, c.first.at)}`; if (seen.has(id)) continue; seen.add(id);
    let onPath: boolean;
    if (q.file.lang === 'py') { const def = pyDefAt(pyDefs(q.file), lineAt(q.file.code, q.at)); onPath = !!def && pyIsHandler(def, q.file); }
    else { if (!ranges.has(q.file)) ranges.set(q.file, servedRanges(q.file)); onPath = inRanges(ranges.get(q.file)!, q.at); }
    out.push(unindexedFinding('supabase/unindexed-filter', t, c.cols, q.file, c.first.at, onPath));
  }
  return out;
}

/* ------------------------------------------------------------ Mongoose */

const METHODS = 'find|findOne|findOneAndUpdate|findOneAndDelete|findOneAndRemove|findOneAndReplace|updateOne|updateMany|deleteOne|deleteMany|replaceOne|countDocuments|count|exists';

export function mongooseUnindexedFilter(files: SourceFile[], tables: Map<string, OrmTable>): Finding[] {
  if (!tables.size) return [];
  const out: Finding[] = [];
  for (const file of files) {
    if (file.lang !== 'ts') continue;
    const code = file.code; let ranges: Range[] | null = null;
    for (const m of code.matchAll(new RegExp(String.raw`(?<![\w$])([A-Za-z_$][\w$]*)\s*\.\s*(?:(?:${METHODS})\s*(?:<[^()]*?>)?\s*\(\s*(\{)|aggregate\s*(?:<[^()]*?>)?\s*\(\s*\[\s*\{\s*['"]?\$match['"]?\s*:\s*(\{))`, 'g'))) {
      const t = modelOf(file, m[1], tables); if (!t || t.unsure) continue;
      const open = m.index! + m[0].length - 1, close = matchBracket(code, open), keys = close > 0 ? objectKeys(code, open) : null; if (!keys?.length) continue;
      const cols: string[] = []; let varies = false, sure = true;
      keys.forEach((k, i) => {
        if (k.key[0] === '$') { sure = false; return; } // $or, $and, $text, $expr
        const next = keys.slice(i + 1).find(n => n.valueStart >= 0), raw = k.valueStart < 0 ? k.key : code.slice(k.valueStart, next?.valueStart ?? close), value = raw.replace(/(?:,\s*['"]?[\w$]+['"]?\s*:?\s*)+$|,\s*$/, '');
        const at = value.trimStart();
        if (!t.columns.has(k.key)) { sure = false; return; }
        if (at[0] === '/' || /^new\s+RegExp\b/.test(at)) return; // a pattern
        if (at[0] === '{') { if (!/^\{\s*['"]?\$(?:eq|in|gte?|lte?)\b/.test(at.replace(/^\{\s*['"]?\$exists['"]?\s*:\s*true\s*,\s*/, '{ '))) return; } // $ne, $exists, $regex, $nin
        cols.push(k.key); if (!FIXED.test(value)) varies = true;
      });
      if (!sure || !varies || !judged(t, cols)) continue;
      if (new RegExp(String.raw`^\s*[^;]*?\.\s*(?:where|or|and|nor)\s*\(`).test(code.slice(close, close + 300).split(/;|\n\s*\n/)[0])) continue;
      ranges ??= jsRequestRanges(file);
      const f = unindexedFinding('mongoose/unindexed-filter', t, cols, file, m.index!, inRanges(ranges, m.index!));
      out.push({ ...f, facts: f.facts.map(x => x.replace('no primary key, unique constraint or index', 'no index')), assumptions: [`The ${t.name} collection grows large (thousands+ documents). In a small one, reading everything is cheap.`, 'No index was created outside this repository, by hand in the database.'],
        impact: 'Each query reads the whole collection, so its time grows with it. While it reads it holds a connection; with many requests at once the pool drains and the others wait.' });
    }
  }
  return out;
}

/** The model behind a name: the model itself, `User` for `UserModel`, or a variable that was given `mongoose.models.User`. */
function modelOf(file: SourceFile, name: string, tables: Map<string, OrmTable>): OrmTable | undefined {
  const alias = new RegExp(`(?:const|let|var)\\s+${name.replace(/\$/g, '\\$')}\\s*(?::[^=;]+)?=\\s*(?:\\(?\\s*[\\w$]+\\s*\\.\\s*models\\s*\\.\\s*([\\w$]+)|[\\w$.]+\\.model\\s*(?:<[^()]*?>)?\\(\\s*['"\`]([\\w$]+)['"\`]\\s*\\))`).exec(file.code);
  if (alias) return tables.get(alias[1] ?? alias[2]);
  const t = tables.get(name) ?? tables.get(name.replace(/Model$/, '')); if (!t) return undefined;
  // the same name may be something else here; it is the model when this file makes it or imports it
  return usesMongoose(file) || new RegExp(`import\\s[^;]*\\b${name}\\b[^;]*from|(?:const|let|var)\\s+(?:\\{[^}]*\\b${name}\\b[^}]*\\}|${name})\\s*=\\s*(?:await\\s+)?(?:require|import)\\b`).test(file.code) ? t : undefined;
}
