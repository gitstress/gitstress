/**
 * Unindexed-filter rules for Drizzle, Django and SQLAlchemy / SQLModel.
 *
 * Same standard as prisma/unindexed-filter: fire only when every filtered column is a
 * known column of a known table, no index starts with any of them, and the filter is
 * a shape an index could serve (equality, IN, ranges). OR conditions, relation
 * traversals, pattern matches (icontains/like), joins across models, positional Q
 * objects and **kwargs are skipped as unprovable.
 */

import { leadsIndex, type OrmTable } from '../orm_schemas';
import { enclosingFunction, isLowTrafficPath, lineAt, looksLowCardinality, matchBracket, snippet, type SourceFile } from '../source';
import type { Finding } from '../types';
import { inRanges, jsRequestRanges, pyDefAt, pyDefs, pyIsHandler } from './context';

function splitTopLevel(code: string, open: number, close: number): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = open + 1;
  for (let i = open + 1; i < close; i++) {
    const c = code[i];
    if (c === '"' || c === "'" || c === '`') {
      const q = c; i++;
      while (i < close && code[i] !== q) { if (code[i] === '\\') i++; i++; }
      continue;
    }
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    else if (c === ',' && depth === 0) { parts.push(code.slice(start, i)); start = i + 1; }
  }
  parts.push(code.slice(start, close));
  return parts.map(p => p.trim()).filter(Boolean);
}

/** The name in the database, where the code uses another one. */
const dbColumn = (t: OrmTable, c: string) => [...(t.orm === 'jpa' ? t.aliases ?? [] : [])].find(([, name]) => name === c)?.[0] ?? c;

function fixFor(t: OrmTable, cols: string[]): string {
  switch (t.orm) {
    case 'drizzle': return `export const ${t.name} = pgTable('${t.dbName}', { /* … */ }, (t) => [\n  index('${t.dbName}_${cols.join('_')}_idx').on(${cols.map(c => `t.${c}`).join(', ')}),\n]);`;
    case 'django': return `class ${t.name}(models.Model):\n    # …\n    class Meta:\n        indexes = [models.Index(fields=[${cols.map(c => `'${c}'`).join(', ')}])]`;
    case 'jpa': return `@Table(indexes = @Index(columnList = "${cols.map(c => dbColumn(t, c)).join(', ')}"))\npublic class ${t.name} { … }`;
    case 'laravel': return `Schema::table('${t.dbName}', function (Blueprint $table) {\n    $table->index(${cols.length === 1 ? `'${cols[0]}'` : `[${cols.map(c => `'${c}'`).join(', ')}]`});\n});`;
    case 'efcore': return `modelBuilder.Entity<${t.name}>().HasIndex(x => ${cols.length === 1 ? `x.${cols[0]}` : `new { ${cols.map(c => `x.${c}`).join(', ')} }`});`;
    case 'gorm': return `${cols.map(c => `${c} … \`gorm:"index:idx_${t.dbName}_${cols.join('_')}"\``).join('\n')}`;
    case 'typeorm': return cols.length === 1 ? `@Index()\n${cols[0]}: …` : `@Index([${cols.map(c => `'${c}'`).join(', ')}])\nexport class ${t.name} { … }`;
    case 'supabase': return `create index on public.${t.dbName} (${cols.join(', ')});`;
    case 'mongoose': return `schema.index({ ${cols.map(c => `${c}: 1`).join(', ')} });`;
    case 'rails': return `add_index :${t.dbName}, ${cols.length === 1 ? `:${cols[0]}` : `[${cols.map(c => `:${c}`).join(', ')}]`}, algorithm: :concurrently`;
    default: return cols.length === 1
      ? `${cols[0]} = Column(..., index=True)  # or mapped_column(..., index=True) / Field(index=True)`
      : `__table_args__ = (Index('ix_${t.dbName}_${cols.join('_')}', ${cols.map(c => `'${c}'`).join(', ')}),)`;
  }
}

/** The command that lets the database itself confirm or refute a missing index, in the words of that database. */
export function explainCheck(table: string, cols: string[], dialect: string | null | undefined): string {
  if (dialect === 'mysql') return `EXPLAIN SELECT * FROM \`${table}\` WHERE ${cols.map(c => `\`${c}\` = ?`).join(' AND ')};  -- type "ALL" confirms, "ref" refutes`;
  if (dialect === 'sqlite') return `EXPLAIN QUERY PLAN SELECT * FROM "${table}" WHERE ${cols.map(c => `"${c}" = ?`).join(' AND ')};  -- "SCAN" confirms, "SEARCH … USING INDEX" refutes`;
  if (dialect === 'mongodb') return `${table}.find({ ${cols.map(c => `${c}: …`).join(', ')} }).explain('executionStats')  // "COLLSCAN" confirms, "IXSCAN" refutes`;
  if (dialect === 'sqlserver') return `SELECT * FROM [${table}] WHERE ${cols.map(c => `[${c}] = …`).join(' AND ')};  -- look at its execution plan: a "Scan" confirms, an "Index Seek" refutes`;
  const known = dialect === 'postgresql' || dialect === 'postgres' || dialect === 'cockroachdb';
  return `EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM "${table}" WHERE ${cols.map((c, i) => `"${c}" = $${i + 1}`).join(' AND ')};  -- ${known ? '' : 'on PostgreSQL: '}"Seq Scan" confirms, "Index Scan" refutes`;
}

export function unindexedFinding(ruleId: string, t: OrmTable, cols: string[], file: SourceFile, at: number, onPath: boolean, staffOnly = false): Finding {
  const line = lineAt(file.code, at);
  const indexList = t.indexes.length ? t.indexes.map(ix => `[${ix.join(', ')}]`).join(', ') : 'none';
  const unique = [...t.columns.values()].filter(c => c.indexed && c.name !== 'pk').map(c => c.name);
  const fkCol = cols.find(c => t.columns.get(c)?.foreignKey);
  const dbCols = cols.map(c => (t.orm === 'django' && t.columns.get(c)?.foreignKey ? `${c}_id` : dbColumn(t, c)));
  const rare = staffOnly || isLowTrafficPath(file.path);
  return {
    ruleId,
    severity: rare ? 'low' : onPath ? 'high' : 'medium',
    certainty: 'likely',
    title: `${t.name} is filtered on ${cols.join(' + ')}, which no index covers`,
    file: file.path,
    line,
    symbol: enclosingFunction(file, at),
    evidence: [
      { file: file.path, line, lines: snippet(file, line, 0, 2), label: 'query' },
      { file: t.file, line: t.line, lines: [`      ${t.name} — indexed columns: [${unique.join(', ') || 'none'}] · composite indexes: ${indexList}`], label: 'schema' }
    ],
    facts: [
      `\`${(file.lines[line - 1] ?? '').trim().slice(0, 110)}\` filters ${t.name} on ${cols.map(c => `\`${c}\``).join(', ')}.`,
      `${t.name} (${t.file}:${t.line}) has no primary key, unique constraint or index whose first column is ${cols.map(c => `\`${c}\``).join(' or ')}.`,
      ...(fkCol && t.orm !== 'django' && t.orm !== 'rails' && t.dialect !== 'mysql' ? [`\`${fkCol}\` is a foreign key; PostgreSQL and SQLite do not index foreign keys automatically.`] : []),
      ...(onPath ? ['The query runs while serving a request.'] : []),
      ...(staffOnly ? ['The endpoint requires an admin or staff user, so it rarely runs concurrently and is rated low.'] : rare ? ['The path looks like an admin, support or scheduled-job route, which rarely runs concurrently, so this is rated low.'] : [])
    ],
    assumptions: [
      `The ${t.dbName} table grows large (thousands+ rows). On small tables a sequential scan is cheap.`,
      'No index was created outside this repository, by hand in the database. Its migrations were read too.',
      ...(t.orm === 'sqlalchemy' && fkCol && t.dialect === 'unknown' ? ['The database is PostgreSQL or SQLite (MySQL would index the foreign key automatically).'] : [])
    ],
    impact: 'Each query scans the whole table, so its time grows with the table. While it scans it holds a pool connection; under concurrency the pool drains and requests queue.',
    fix: { summary: `Add an index on ${t.name}(${cols.join(', ')}) and create a migration.`, code: fixFor(t, cols) },
    query: { table: t.dbName, columns: dbCols, schema: t.file, dialect: t.dialect ?? null },
    check: explainCheck(t.dbName, dbCols, t.dialect)
  };
}

/* ------------------------------------------------------------------ Drizzle */

export function drizzleUnindexedFilter(files: SourceFile[], tables: Map<string, OrmTable>): Finding[] {
  if (!tables.size) return [];
  const findings: Finding[] = [];
  for (const file of files) {
    if (file.lang !== 'ts' || !/drizzle-orm/.test(file.code)) continue;
    const code = file.code;
    const req = jsRequestRanges(file);
    const calls: Array<[number, number]> = [];
    for (const m of code.matchAll(/\.where\s*\(/g)) {
      const open = m.index! + m[0].length - 1;
      const close = matchBracket(code, open);
      if (close > 0) calls.push([open, close]);
    }
    for (const m of code.matchAll(/\bwhere\s*:\s*(?=(?:and|eq|inArray)\s*\()/g)) {
      const open = code.indexOf('(', m.index! + m[0].length);
      const close = matchBracket(code, open);
      if (close > 0) calls.push([open - 1, close]);
    }
    const seen = new Set<number>();
    for (const [open, close] of calls) {
      const args = code.slice(open, close + 1);
      if (/\bor\s*\(|\bsql\s*`|\b(?:i?like|ne|not|notInArray|arrayContains)\s*\(/.test(args)) continue;
      const refs = [...args.matchAll(/\b(eq|inArray|gt|gte|lt|lte|between)\s*\(\s*(\w+)\.(\w+)/g)].filter(r => tables.has(r[2]));
      if (!refs.length) continue;
      const tNames = new Set(refs.map(r => r[2]));
      if (tNames.size !== 1) continue;
      const t = tables.get(refs[0][2])!;
      const cols = [...new Set(refs.map(r => r[3]))];
      if (!cols.every(c => t.columns.has(c))) continue;
      if (cols.some(c => leadsIndex(t, c))) continue;
      if (cols.every(c => t.columns.get(c)?.lowCardinality || looksLowCardinality(c))) continue; // enum/boolean/status-like only
      const line = lineAt(code, open);
      if (seen.has(line)) continue;
      seen.add(line);
      findings.push(unindexedFinding('drizzle/unindexed-filter', t, cols, file, open, inRanges(req, open)));
    }
  }
  return findings;
}

/* ------------------------------------------------------------------ Django */

const DJANGO_INDEXABLE = new Set(['exact', 'in', 'gt', 'gte', 'lt', 'lte', 'range', 'isnull']);

export function djangoUnindexedFilter(files: SourceFile[], tables: Map<string, OrmTable>): Finding[] {
  if (!tables.size) return [];
  const findings: Finding[] = [];
  for (const file of files) {
    if (file.lang !== 'py') continue;
    const code = file.code;
    const defs = pyDefs(file);
    for (const m of code.matchAll(/\b(\w+)\.objects\.(filter|get|exclude|get_or_create|update_or_create)\s*\(/g)) {
      const t = tables.get(m[1]);
      if (!t) continue;
      const open = m.index! + m[0].length - 1;
      const close = matchBracket(code, open);
      if (close < 0) continue;
      const args = splitTopLevel(code, open, close);
      const cols: string[] = [];
      let provable = args.length > 0;
      for (const a of args) {
        const km = a.match(/^(\w+)\s*=(?!=)/);
        if (!km) { provable = false; break; } // Q objects, *args, **kwargs
        if (km[1] === 'defaults' || km[1] === 'create_defaults') continue;
        const [rawField, ...lookups] = km[1].split('__');
        const field = t.aliases?.get(rawField) ?? rawField;
        const col = t.columns.get(field);
        if (!col || col.relation) { provable = false; break; }
        if (lookups.length > 1 || (lookups.length === 1 && !DJANGO_INDEXABLE.has(lookups[0]))) { provable = false; break; }
        cols.push(field);
      }
      if (!provable || !cols.length) continue;
      const uniq = [...new Set(cols)];
      if (uniq.some(c => leadsIndex(t, c))) continue;
      if (uniq.every(c => t.columns.get(c)?.lowCardinality || looksLowCardinality(c))) continue;
      const line = lineAt(code, m.index!);
      const def = pyDefAt(defs, line);
      findings.push(unindexedFinding('django/unindexed-filter', t, uniq, file, m.index!, !!def && pyIsHandler(def, file)));
    }
  }
  return findings;
}

/* ------------------------------------------------------------------ SQLAlchemy / SQLModel */

const SA_OK_OPS = /^(==|>=|<=|>|<|\.in_|\.between)$/;

export function sqlalchemyUnindexedFilter(files: SourceFile[], tables: Map<string, OrmTable>): Finding[] {
  if (!tables.size) return [];
  const findings: Finding[] = [];
  for (const file of files) {
    if (file.lang !== 'py') continue;
    const code = file.code;
    const defs = pyDefs(file);
    const seen = new Set<number>();
    const emit = (t: OrmTable, cols: string[], at: number) => {
      if (!cols.every(c => t.columns.has(c) && !t.columns.get(c)!.relation)) return;
      if (cols.some(c => leadsIndex(t, c))) return;
      if (cols.every(c => t.columns.get(c)?.lowCardinality || looksLowCardinality(c))) return;
      const line = lineAt(code, at);
      if (seen.has(line)) return;
      seen.add(line);
      const def = pyDefAt(defs, line);
      findings.push(unindexedFinding('sqlalchemy/unindexed-filter', t, cols, file, at, !!def && (pyIsHandler(def, file) || def.isAsync && /\bDepends\s*\(/.test(def.params)), !!def && /\bDepends\s*\(\s*\w*(?:admin|superuser|staff)/i.test(def.params + def.decorators.join(' '))));
    };

    for (const m of code.matchAll(/\.(where|filter)\s*\(/g)) {
      const open = m.index! + m[0].length - 1;
      const close = matchBracket(code, open);
      if (close < 0) continue;
      const args = code.slice(open + 1, close);
      if (/\bor_\s*\(|\bnot_\s*\(|\)\s*\|\s*\(|\btext\s*\(/.test(args)) continue;
      const refs = [...args.matchAll(/\b([A-Z]\w*)\.(\w+)\s*(==|!=|>=|<=|>|<|\.\w+(?=\s*\())/g)].filter(r => tables.has(r[1]));
      if (!refs.length) continue;
      if (refs.some(r => !SA_OK_OPS.test(r[3]))) continue;
      if (new Set(refs.map(r => r[1])).size !== 1) continue;
      emit(tables.get(refs[0][1])!, [...new Set(refs.map(r => r[2]))], m.index!);
    }
    for (const m of code.matchAll(/\.filter_by\s*\(/g)) {
      const back = code.slice(Math.max(0, m.index! - 300), m.index!);
      const models = [...back.matchAll(/\b(?:query|select)\s*\(\s*([A-Z]\w*)\s*\)/g)];
      const model = models.length ? models[models.length - 1][1] : null;
      const t = model ? tables.get(model) : undefined;
      if (!t) continue;
      const open = m.index! + m[0].length - 1;
      const close = matchBracket(code, open);
      if (close < 0) continue;
      const args = splitTopLevel(code, open, close);
      const cols: string[] = [];
      let ok = args.length > 0;
      for (const a of args) {
        const km = a.match(/^(\w+)\s*=(?!=)/);
        if (!km) { ok = false; break; }
        cols.push(km[1]);
      }
      if (ok) emit(t, [...new Set(cols)], m.index!);
    }
  }
  return findings;
}
