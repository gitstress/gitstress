/**
 * Queries on columns that no index covers, for JPA, Laravel, Entity Framework and Rails. The same standard as the
 * other `unindexed-filter` rules: every filtered column is known, no index starts with one of them, and the filter
 * has a shape that an index could serve. A chain with a call we do not know may add conditions, so it is skipped.
 */

import { dbCall, isRepository, repositoryEntity, type Model, type World } from '../frameworks';
import type { OrmTable } from '../orm_schemas';
import { simpleType, splitArgs, type Method } from '../program';
import { lineAt, looksLowCardinality, matchBracket, type SourceFile } from '../source';
import type { Finding } from '../types';
import { unindexedFinding } from './orm_unindexed';
import { PHP_KNOWN, RB_KNOWN, pathTo } from './query_flow';

const uncovered = (t: OrmTable, cols: string[]) => cols.length > 0 && cols.every(c => t.columns.has(c) && !t.columns.get(c)!.relation)
  && !cols.some(c => t.columns.get(c)!.indexed || t.indexes.some(ix => ix[0] === c) || (t.columns.get(c)!.foreignKey && t.orm !== 'rails' && t.dialect !== 'postgresql'))
  && !cols.every(c => t.columns.get(c)!.lowCardinality || looksLowCardinality(c) || /_type$/.test(c));

export function unindexedFilters(w: World): Finding[] {
  const out: Finding[] = [], seen = new Set<string>();
  const report = (model: Model, cols: string[], file: SourceFile, at: number, m: Method | null) => {
    const uniq = [...new Set(cols)], t = model.table; if (!uncovered(t, uniq)) return;
    const key = `${file.path}:${lineAt(file.code, at)}`; if (seen.has(key)) return; seen.add(key);
    const way = m ? pathTo(w, m, m.cls.file === file ? at : m.at) : { onPath: false, often: false, rare: false, steps: [], fact: [] };
    const f = unindexedFinding(`${t.orm}/unindexed-filter`, t, uniq, file, at, way.often);
    if (f.severity === 'medium' && (!way.onPath || way.rare) && way.steps.length) f.severity = 'low';
    f.symbol = m?.name ?? f.symbol; f.facts = [...f.facts.filter(x => !/^The query runs while/.test(x)), ...way.fact];
    if (way.steps.length) f.trace = [...way.steps, { label: `searches ${t.dbName} by ${uniq.join(' and ')}`, file: file.path, line: f.line }];
    out.push(f);
  };
  if (w.lang === 'java') derived(w, report);
  else for (const cls of w.program.classes) for (const m of cls.methods) for (const c of w.program.callsOf(m)) {
    const db = dbCall(w, m, c); if (!db?.model || w.program.aside(m, c.at) === 'cached') continue;
    const code = cls.file.code.slice(db.from, db.to + 1), bare = cls.bare.slice(db.from, db.to + 1);
    const cols = w.lang === 'php' ? eloquent(code, bare) : w.lang === 'cs' ? linq(code, bare) : activeRecord(code, bare, db.model);
    if (cols?.length) report(db.model, cols, cls.file, c.at, m);
  }
  return out;
}

const names = (bare: string, sep: string) => [...bare.matchAll(new RegExp(`(?:${sep})\\s*(\\w+[?!]?)`, 'g'))].map(x => x[1]);

function eloquent(code: string, bare: string): string[] | null {
  if (names(bare.replace(/\([\s\S]*?\)(?=\s*(?:->|$))/g, '()'), '->|::').some(n => !PHP_KNOWN.test(n))) return null;
  if (/->(?:find|findOrFail|findMany|findOr|findOrNew|whereKey|whereId)\s*\(/.test(bare)) return null; // the primary key too
  if (/\b(?:DB::raw|function|fn)\b|->(?:orWhere|whereNot\b|whereRaw)/.test(bare)) return null;
  // what comes after the rows were loaded is filtered by PHP, and no index helps there
  const loaded = /(?:->|::)\s*(?:all|get|paginate|simplePaginate|cursorPaginate|cursor)\s*\(/.exec(bare), query = loaded ? code.slice(0, loaded.index) : code;
  const cols: string[] = [];
  let varies = false; // a filter whose value is not written in the code
  for (const m of query.matchAll(/(?:->|::)\s*(where|whereIn|whereBetween|whereDate|firstWhere)\s*\(\s*(['"]?)([\w.]*)\2\s*(?:,\s*(['"])([^'"]*)\4\s*(,)?)?/g)) {
    if (!m[2] || !m[3]) return null; // where($array), where($column, …)
    if (m[5] !== undefined && m[6] && !/^(?:=|>|<|>=|<=)$/.test(m[5])) { cols.push(`!${m[3]}`); continue; } // like, <>: no index serves it, but others may
    if (m[1] !== 'whereDate') cols.push(m[3].split('.').pop()!);
    const rest = query.slice(m.index! + m[0].length), fixed = m[5] !== undefined && (m[6] ? m[5] !== '=' && /^\s*(?:-?\d+(?:\.\d+)?|'[^']*'|"[^"]*")\s*\)/.test(rest) : /^\s*\)/.test(rest));
    if (!fixed) varies = true;
  }
  const good = cols.filter(c => c[0] !== '!');
  // `title = 'company'`, `debit > 0`: a fixed value usually matches a large part of the table
  return good.length && varies ? good : null;
}

const EF_KNOWN = /^(?:Where|Include|ThenInclude|AsNoTracking|AsTracking|AsSplitQuery|OrderBy|OrderByDescending|ThenBy|ThenByDescending|Select|Skip|Take|Distinct|TagWith)$/;
function linq(code: string, bare: string): string[] | null {
  const cols: string[] = [];
  let i = bare.search(/\.\s*\w+\s*\./) , depth = 0;
  const calls: Array<{ name: string; args: string }> = [];
  for (const m of bare.matchAll(/\.\s*(\w+)\s*(?:<[^<>()]*>)?\s*\(/g)) {
    const before = bare.slice(0, m.index!); depth = 0; for (const c of before) if (c === '(') depth++; else if (c === ')') depth--;
    if (depth !== 0) continue;
    const open = m.index! + m[0].length - 1, close = matchBracket(bare, open); calls.push({ name: m[1], args: code.slice(open + 1, close < 0 ? undefined : close) });
  }
  void i;
  for (const [k, c] of calls.entries()) {
    const last = k === calls.length - 1;
    if (!last && !EF_KNOWN.test(c.name)) return null;
    if (c.name !== 'Where' && !(last && /^(?:First|Single|Last|Any|Count|LongCount)/.test(c.name))) continue;
    const l = /^\s*(\w+)\s*=>\s*([\s\S]*)$/.exec(c.args); if (!l) { if (c.name === 'Where') return null; continue; }
    const [, x, body] = l;
    if (/\|\||\?/.test(body.replace(/\?\?|\?\./g, ''))) return null;
    if (new RegExp(`\\b${x}\\.\\w+\\.(?!Value\\b)`).test(body)) return null; // a relation, or a function on the column
    for (const u of body.matchAll(new RegExp(`\\b${x}\\.(\\w+)(?:\\.Value)?\\s*(==|>=|<=|>|<)`, 'g'))) if (!/^\s*null\b/.test(body.slice(u.index! + u[0].length))) cols.push(u[1]);
    for (const u of body.matchAll(new RegExp(`==\\s*${x}\\.(\\w+)\\b|\\.Contains\\(\\s*${x}\\.(\\w+)\\s*\\)`, 'g'))) cols.push(u[1] ?? u[2]);
  }
  return cols.length ? cols : null;
}

function activeRecord(code: string, bare: string, model: Model): string[] | null {
  if (/\bdefault_scope\b|acts_as_tenant/.test(model.cls.file.code)) return null;
  const start = new RegExp(`\\b${model.cls.name}\\.`).exec(bare); if (!start) return null;
  const chain = bare.slice(start.index), text = code.slice(start.index), cols: string[] = [];
  let i = model.cls.name.length;
  while (i < chain.length) {
    const m = /^\s*&?\.\s*(\w+[?!]?)(\s*\()?/.exec(chain.slice(i)); if (!m) break;
    if (!RB_KNOWN.test(m[1]) || m[1] === 'find') return null;
    i += m[0].length; let args = '';
    if (m[2]) { const close = matchBracket(chain, i - 1); if (close < 0) return null; args = text.slice(i, close); i = close + 1; }
    if (!/^(?:where|find_by!?|exists\?)$/.test(m[1])) continue;
    if (!m[2] || !args.trim()) return null;
    for (const a of splitArgs(chain.slice(i - args.length - 1, i - 1))) {
      const k = /^\s*(\w+):\s*(\S)?/.exec(a.text); if (!k || k[2] === '{') return null; // SQL as text, a joined table
      const rel = model.relations.get(k[1]); cols.push(rel && !model.table.columns.has(k[1]) ? `${k[1]}_id` : k[1]);
      if (rel && model.table.columns.has(`${k[1]}_type`)) cols.push(`${k[1]}_type`);
    }
  }
  return cols.length ? cols : null;
}

/** Spring Data writes the query from the name of the method: findByEmailAndActive. */
function derived(w: World, report: (model: Model, cols: string[], file: SourceFile, at: number, m: Method | null) => void) {
  const p = w.program, users = new Map<string, Method>();
  for (const cls of p.classes) for (const m of cls.methods) for (const c of p.callsOf(m)) {
    if (!c.receiver || c.receiver === '?') continue;
    const t = p.field(m.cls, c.receiver.replace('this.', ''))?.type ?? p.typeOf(m, c.receiver, c.at); if (!t) continue;
    const key = `${simpleType(t)}.${c.name}`; if (!users.has(key) || (!p.witness(users.get(key)!) && p.witness(m))) users.set(key, m);
  }
  for (const repo of p.classes) {
    if (!isRepository(p, repo)) continue;
    const model = w.models.get(repositoryEntity(p, repo) ?? ''); if (!model) continue;
    for (const m of repo.methods) {
      const d = m.open < 0 && !/@(?:Query|NativeQuery|Modifying|Cacheable|Procedure|Select)\b/.test(m.head) && /^(?:find|get|read|query|count|exists|delete|remove|search|stream)\w*?By([A-Z]\w*)$/.exec(m.name); if (!d) continue;
      const user = users.get(`${repo.name}.${m.name}`); if (!user) continue; // nobody calls it
      const parts = d[1].replace(/OrderBy[A-Z]\w*$/, '').split(/And(?=[A-Z])/); if (/[a-z\d]Or[A-Z]/.test(d[1].replace(/OrderBy[A-Z]\w*$/, ''))) continue;
      const cols: string[] = []; let ok = true, served = 0;
      for (const part of parts) {
        const s = /(IsNotNull|NotNull|IsNull|Null|NotIn|IsNot|Not|NotLike|Like|NotContaining|Containing|Contains|EndingWith|EndsWith|IgnoreCase|AllIgnoreCase|IsTrue|True|IsFalse|False)$/.exec(part), prop = part.replace(/(IsNotNull|NotNull|IsNull|Null|NotIn|IsNot|Not|NotLike|Like|NotContaining|Containing|Contains|EndingWith|EndsWith|IgnoreCase|IsTrue|True|IsFalse|False|StartingWith|StartsWith|In|Between|LessThanEqual|LessThan|GreaterThanEqual|GreaterThan|IsAfter|After|IsBefore|Before|Equals|Is)+$/, '');
        const name = prop[0]?.toLowerCase() + prop.slice(1), rel = name.replace(/_?Id$/, ''), col = model.table.columns.has(name) ? name : model.table.columns.get(rel)?.foreignKey ? rel : null;
        if (!col) { ok = false; break; }
        cols.push(col); if (!s && !model.table.columns.get(col)!.lowCardinality && !looksLowCardinality(col)) served++; // Like, Not, IsNull: no help from an index
      }
      if (ok && served) report(model, cols, repo.file, m.at, user);
    }
  }
}
