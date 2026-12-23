/**
 * Queries on columns that no index covers, for GORM (Go) and TypeORM (TypeScript). Both write their tables from the
 * code, so the struct tags and decorators are the truth about indexes, together with the SQL files of the repository.
 */

import { leadsIndex, type OrmColumn, type OrmTable } from '../orm_schemas';
import { sqlTables } from '../sql_tables';
import { lineAt, looksLowCardinality, matchBracket, objectKeys, type SourceFile } from '../source';
import type { Finding } from '../types';
import { goFunctionAt, goFunctions, goOnRequestPath, inRanges, jsRequestRanges } from './context';
import { unindexedFinding } from './orm_unindexed';

const snake = (s: string) => s.replace(/([a-z\d])([A-Z])/g, '$1_$2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2').toLowerCase();
const plural = (w: string) => (/[^aeiou]y$/.test(w) ? w.replace(/y$/, 'ies') : /(s|x|z|ch|sh)$/.test(w) ? `${w}es` : `${w}s`);
const covered = (t: OrmTable, cols: string[]) => !cols.length || !cols.every(c => t.columns.has(c) && !t.columns.get(c)!.relation) || cols.some(c => leadsIndex(t, c)) || cols.every(c => t.columns.get(c)!.lowCardinality || looksLowCardinality(c));
const fromSql = (t: OrmTable, sql: Map<string, string[][]>, inCode: (db: string) => string) => { for (const ix of sql.get(t.dbName.toLowerCase()) ?? []) t.indexes.push(ix.map(inCode)); };

/* ---------------------------------------------------------------- GORM */

export function parseGorm(files: SourceFile[]): Map<string, OrmTable> {
  const out = new Map<string, OrmTable>(), twice = new Set<string>(), go = files.filter(f => f.lang === 'go');
  if (!go.some(f => /"gorm\.io\/gorm"/.test(f.code))) return out;
  const all = go.map(f => f.code).join('\n'), sql = sqlTables(files);
  for (const f of go) for (const m of f.code.matchAll(/\btype\s+([A-Z]\w*)\s+struct\s*\{/g)) {
    const open = m.index! + m[0].length - 1, close = matchBracket(f.code, open); if (close < 0) continue;
    const body = f.code.slice(open + 1, close), columns = new Map<string, OrmColumn>(), groups = new Map<string, Array<{ c: string; p: number }>>();
    let tagged = false;
    const add = (name: string, x: Partial<OrmColumn> = {}) => columns.set(name, { name, indexed: false, foreignKey: false, relation: false, ...x });
    for (const l of body.split('\n')) {
      if (/^\s*gorm\.Model\b/.test(l)) { tagged = true; add('id', { indexed: true }); add('created_at'); add('updated_at'); add('deleted_at', { indexed: true }); continue; }
      const x = /^\s*([A-Z]\w*)\s+([\w.*[\]]+)\s*(?:`([^`]*)`)?/.exec(l); if (!x) continue;
      const tag = /gorm:"([^"]*)"/.exec(x[3] ?? '')?.[1] ?? ''; if (tag) tagged = true;
      if (tag === '-' || /^-:/.test(tag)) continue;
      const parts = tag.split(';').map(p => p.trim()), has = (n: RegExp) => parts.some(p => n.test(p)), name = parts.map(p => /^column:(\w+)/i.exec(p)?.[1]).find(Boolean) ?? snake(x[1]);
      add(name, { indexed: has(/^(?:primary_?key|unique)$/i) || name === 'id', foreignKey: /_id$/.test(name), relation: /^(?:\*|\[\])/.test(x[2]) && !/^(?:\*(?:string|u?int\d*|time\.Time|bool|float\d+)|\[\]byte)$/.test(x[2]), lowCardinality: /^\*?bool$/.test(x[2]) });
      for (const p of parts) { const ix = /^(?:unique_?)?index(?::([\w-]*))?(.*)$/i.exec(p); if (ix) { const g = ix[1] || `${name}:own`; groups.set(g, [...(groups.get(g) ?? []), { c: name, p: Number(/priority:(\d+)/.exec(ix[2])?.[1] ?? 10) }]); } }
    }
    // only structs that are known to be tables
    if (!tagged && !new RegExp(`AutoMigrate\\([^)]*\\b${m[1]}\\b`).test(all)) continue;
    const named = new RegExp(`func\\s*\\(\\s*(?:\\w+\\s+)?\\*?${m[1]}\\s*\\)\\s*TableName\\(\\)\\s*string\\s*\\{\\s*return\\s+"(\\w+)"`).exec(all)?.[1];
    const t: OrmTable = { orm: 'gorm', name: m[1], dbName: named ?? plural(snake(m[1])), file: f.path, line: lineAt(f.code, m.index!), columns, indexes: [...groups.values()].map(g => g.sort((a, b) => a.p - b.p).map(x => x.c)), dialect: 'unknown' };
    fromSql(t, sql, c => c);
    if (out.has(m[1])) twice.add(m[1]); out.set(m[1], t);
  }
  for (const d of twice) out.delete(d);
  return out;
}

const RUNS = /^(?:First|Take|Last|Find|Scan|Count|Pluck|Delete|Update|Updates)$/, KNOWN = /^(?:Model|Where|Order|Limit|Offset|Select|Preload|WithContext|Session|Debug|Omit|Distinct|Unscoped|Clauses|First|Take|Last|Find|Scan|Count|Pluck|Delete|Update|Updates|Error|RowsAffected)$/;

export function gormUnindexedFilter(files: SourceFile[], tables: Map<string, OrmTable>): Finding[] {
  const out: Finding[] = []; if (!tables.size) return out;
  for (const f of files) {
    if (f.lang !== 'go' || !/\.Where\(/.test(f.code)) continue;
    const funcs = goFunctions(f.code);
    for (const m of f.code.matchAll(/(?:\.\s*)?\.Where\(/g)) {
      // the whole chain around this Where
      let from = m.index!; while (from > 0 && !/[\n;{=]/.test(f.code[from - 1]) || /^\s*\n\s*$/.test(f.code.slice(Math.max(0, from - 1), from)) && f.code[from - 2] === '.') from--;
      const calls: Array<{ name: string; args: string }> = []; let i = f.code.indexOf('.', from), end = i;
      for (;;) { const c = /^\s*\.\s*(\w+)\s*(\()?/.exec(f.code.slice(i, i + 200)); if (!c) break; i += c[0].length; let args = ''; if (c[2]) { const close = matchBracket(f.code, i - 1); if (close < 0) break; args = f.code.slice(i, close); i = close + 1; } calls.push({ name: c[1], args }); end = i; }
      if (end < m.index!) continue;
      const first = calls.findIndex(c => KNOWN.test(c.name) && c.args), chain = calls.slice(first);
      if (first < 0 || calls.some(c => /^(?:Scopes|(?:Inner)?Joins|Table|Group|Having|Or|Not|Raw)$/.test(c.name)) || chain.some(c => !KNOWN.test(c.name)) || !chain.some(c => RUNS.test(c.name))) continue;
      const fn = goFunctionAt(funcs, m.index!); if (!fn) continue;
      const body = f.code.slice(fn.start, fn.bodyClose), typeOfArg = (a: string): string | null => {
        const lit = /^\s*&?(?:\[\]\*?)?(?:\w+\.)?([A-Z]\w*)\s*\{/.exec(a); if (lit) return lit[1];
        const v = /^\s*&?(\w+)\s*(?:,|$)/.exec(a)?.[1]; if (!v) return null;
        const d = new RegExp(`\\bvar\\s+${v}\\s+(?:\\[\\])?\\*?(?:\\w+\\.)?([A-Z]\\w*)\\b|\\b${v}\\s*:?=\\s*&?(?:new\\(|make\\()?(?:\\[\\])?\\*?(?:\\w+\\.)?([A-Z]\\w*)\\s*[{),]|[(,]\\s*${v}\\s+(?:\\[\\])?\\*?(?:\\w+\\.)?([A-Z]\\w*)\\b`).exec(body);
        return d?.[1] ?? d?.[2] ?? d?.[3] ?? null;
      };
      const model = chain.filter(c => c.name === 'Model' || RUNS.test(c.name)).map(c => typeOfArg(c.args)).find(Boolean), t = model ? tables.get(model) : undefined; if (!t) continue;
      const cols: string[] = []; let ok = true;
      for (const c of chain.filter(c => c.name === 'Where')) {
        const text = /^\s*"([^"]*)"/.exec(c.args)?.[1]; if (!text || /\bOR\b|[()]|\|\|/i.test(text.replace(/\(\?\)|\bIN\s*\(\s*\?\s*\)/gi, ''))) { ok = false; break; }
        for (const p of text.split(/\s+AND\s+/i)) { const k = /^\s*(?:["`]?\w+["`]?\.)?["`]?(\w+)["`]?\s*(=|>=|<=|>|<|IN|LIKE|<>|!=|IS\s+NOT|IS|NOT\s+IN)/i.exec(p); if (!k) { ok = false; break; } if (/^(?:=|>=|<=|>|<|IN)$/i.test(k[2])) cols.push(k[1]); else if (leadsIndex(t, k[1])) ok = false; }
      }
      const uniq = [...new Set(cols)]; if (!ok || covered(t, uniq)) continue;
      const line = lineAt(f.code, m.index!); if (out.some(x => x.file === f.path && x.line === line)) continue;
      out.push(unindexedFinding('gorm/unindexed-filter', t, uniq, f, m.index!, goOnRequestPath(f.code, funcs, m.index!)));
    }
  }
  return out;
}

/* ---------------------------------------------------------------- TypeORM */

export function parseTypeOrm(files: SourceFile[]): Map<string, OrmTable> {
  const out = new Map<string, OrmTable>(), twice = new Set<string>(), sql = files.some(f => f.lang === 'ts' && /from\s+['"]typeorm['"]/.test(f.code)) ? sqlTables(files) : new Map<string, string[][]>();
  const made = files.filter(f => f.lang === 'ts' && /(^|\/)\w*migrations?\//i.test(f.path)).map(f => f.code).join('\n');
  for (const f of files) {
    if (f.lang !== 'ts' || !/from\s+['"]typeorm['"]/.test(f.code)) continue;
    for (const m of f.code.matchAll(/@Entity\s*\(/g)) {
      const e = matchBracket(f.code, m.index! + m[0].length - 1), c = /\bclass\s+(\w+)[^{]*\{/.exec(f.code.slice(e)); if (e < 0 || !c) continue;
      const open = e + c.index + c[0].length - 1, close = matchBracket(f.code, open); if (close < 0) continue;
      const opts = f.code.slice(m.index!, e), marks = f.code.slice(Math.max(0, f.code.lastIndexOf('}', m.index!)), e + c.index), body = f.code.slice(open + 1, close);
      const columns = new Map<string, OrmColumn>(), indexes: string[][] = [], db = new Map<string, string>();
      for (const x of marks.matchAll(/@(?:Index|Unique)\s*\(([^)]*)\)/g)) { const list = /\[([^\]]*)\]/.exec(x[1]); if (list) indexes.push([...list[1].matchAll(/['"](\w+)['"]/g)].map(q => q[1])); }
      // each property with the decorators in front of it
      for (const p of body.matchAll(/((?:@\w+\s*\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)\s*)+)(?:public\s+|private\s+|readonly\s+)*(\w+)\s*[?!]?\s*:\s*([^;\n]+)/g)) {
        const d = p[1], rel = /@(?:OneToMany|ManyToMany|OneToOne|ManyToOne)\b/.test(d), name = p[2]; if (!rel && !/@(?:\w*Column|Index)\b/.test(d)) continue;
        columns.set(name, { name, indexed: /@Primary\w*Column\b|@Index\b|\bunique\s*:\s*true/.test(d), foreignKey: /@ManyToOne\b/.test(d), relation: rel, lowCardinality: /^\s*boolean\b/.test(p[3]) || /type\s*:\s*['"](?:enum|bool)/.test(d) });
        db.set(name, /\bname\s*:\s*['"](\w+)['"]/.exec(d)?.[1] ?? name);
      }
      const name = c[1], dbName = /@Entity\s*\(\s*(?:\{[^}]*\bname\s*:\s*)?['"](\w+)['"]/.exec(opts)?.[1] ?? snake(name);
      const t: OrmTable = { orm: 'typeorm', name, dbName, file: f.path, line: lineAt(f.code, m.index!), columns, indexes, dialect: 'unknown' }, inCode = (d: string) => [...db].find(([, v]) => v.toLowerCase() === d.toLowerCase())?.[0] ?? d;
      fromSql(t, sql, inCode);
      for (const x of made.matchAll(new RegExp(`CREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+[^;]*?\\bON\\s+[\\\\"'\`]*${dbName}[\\\\"'\`]*\\s*(?:USING\\s+\\w+\\s*)?\\(([^)]*)\\)|UNIQUE\\s*\\(([^)]*)\\)`, 'gi'))) indexes.push((x[1] ?? x[2]).split(',').map(q => inCode(q.replace(/[\\"'`\s]/g, ''))));
      if (out.has(name)) twice.add(name); out.set(name, t);
    }
  }
  for (const d of twice) out.delete(d);
  return out;
}

export function typeormUnindexedFilter(files: SourceFile[], tables: Map<string, OrmTable>): Finding[] {
  const out: Finding[] = []; if (!tables.size) return out;
  for (const f of files) {
    if (f.lang !== 'ts') continue;
    const repos = new Map([...f.code.matchAll(/(\w+)\s*:\s*Repository<(\w+)>/g)].map(m => [m[1], m[2]])); if (!repos.size) continue;
    const req = jsRequestRanges(f);
    for (const m of f.code.matchAll(/(?:this\.)?(\w+)\s*\.\s*(find|findOne|findOneOrFail|findAndCount|count|exists?|findBy|findOneBy|findOneByOrFail|findAndCountBy|countBy|existsBy)\s*\(\s*\{/g)) {
      const t = tables.get(repos.get(m[1]) ?? ''); if (!t) continue;
      let open = m.index! + m[0].length - 1;
      if (!/By(?:OrFail)?$/.test(m[2])) { const w = objectKeys(f.code, open)?.find(k => k.key === 'where'); if (!w || w.valueStart < 0) continue; open = w.valueStart + f.code.slice(w.valueStart).search(/\S/); if (f.code[open] !== '{') continue; }
      const keys = objectKeys(f.code, open); if (!keys?.length) continue;
      const close = matchBracket(f.code, open), cols: string[] = []; let ok = true;
      keys.forEach((k, i) => { const v = k.valueStart < 0 ? k.key : f.code.slice(k.valueStart, i + 1 < keys.length ? keys[i + 1].valueStart : close); if (/^\s*\{/.test(v)) ok = false; else if (/^\s*(?:Not|I?Like|Raw|ArrayContains|Or)\s*\(/.test(v)) { if (leadsIndex(t, k.key)) ok = false; } else cols.push(k.key); });
      if (!ok || covered(t, cols)) continue;
      out.push(unindexedFinding('typeorm/unindexed-filter', t, cols, f, m.index!, inRanges(req, m.index!)));
    }
  }
  return out;
}
