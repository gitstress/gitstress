/**
 * prisma/unindexed-filter
 *
 * Fires only when ALL of these are proven from the repo:
 *  - a Prisma call `<client>.<model>.<method>({ where: { ... } })` with a literal `where`,
 *  - <model> is a model in schema.prisma,
 *  - every top-level `where` key is a known scalar column of that model,
 *  - none of those columns is @id / @unique / the leading column of an index, in the schema or in
 *    a migration of the same repository
 *    (or a MySQL FK, which InnoDB indexes automatically).
 * Variable `where` objects, AND/OR/NOT trees, relation filters and unknown keys are skipped:
 * if it cannot be proven, it is not reported.
 */

import { columnLeadsIndex, isForeignKey, type PrismaSchema } from '../prisma_schema';
import { enclosingFunction, isLowTrafficPath, lineAt, looksLowCardinality, matchBracket, objectKeys, snippet, type SourceFile } from '../source';
import type { Finding } from '../types';
import { inRanges, jsRequestRanges } from './context';

const METHODS = 'findFirst|findFirstOrThrow|findMany|count|updateMany|deleteMany|aggregate|groupBy';
const CALL = new RegExp(`\\b[A-Za-z_$][\\w$]*\\s*\\.\\s*([A-Za-z_$][\\w$]*)\\s*\\.\\s*(${METHODS})\\s*\\(`, 'g');

export function prismaUnindexedFilter(files: SourceFile[], schema: PrismaSchema | null): Finding[] {
  if (!schema || schema.models.size === 0) return [];
  const findings: Finding[] = [];
  const seen = new Set<string>();

  for (const file of files) {
    if (file.lang !== 'ts') continue;
    const requestRanges = jsRequestRanges(file);
    for (const m of file.code.matchAll(CALL)) {
      const model = schema.models.get(m[1]);
      if (!model) continue;
      const method = m[2];
      const parenOpen = (m.index ?? 0) + m[0].length - 1;
      const parenClose = matchBracket(file.code, parenOpen);
      if (parenClose < 0) continue;

      const argStart = file.code.slice(parenOpen + 1).search(/\S/) + parenOpen + 1;
      if (file.code[argStart] !== '{') continue; // args passed as a variable: unprovable
      const argKeys = objectKeys(file.code, argStart);
      const whereKey = argKeys?.find(k => k.key === 'where');
      if (!whereKey || whereKey.valueStart < 0) continue;

      const whereOpen = file.code.slice(whereKey.valueStart).search(/\S/) + whereKey.valueStart;
      if (file.code[whereOpen] !== '{') continue; // `where: filter` variable: unprovable
      const keys = objectKeys(file.code, whereOpen);
      if (!keys || keys.length === 0) continue;

      const whereClose = matchBracket(file.code, whereOpen);
      const columns: string[] = [];
      let provable = true;
      keys.forEach((k, i) => {
        if (!provable) return;
        const field = model.fields.get(k.key);
        if (!field || field.isRelation) { provable = false; return; } // AND/OR/NOT, relation filters, typos
        if (/^Json\b/.test(field.type)) { provable = false; return; } // looks inside a document: a B-tree index cannot serve it
        // Negations and text search cannot use a plain B-tree index on the column.
        const valueEnd = i + 1 < keys.length ? keys[i + 1].valueStart : whereClose;
        const value = k.valueStart > 0 ? file.code.slice(k.valueStart, valueEnd) : '';
        if (/^\s*\{[^}]*\b(not|notIn|contains|startsWith|endsWith|search|mode|has|hasSome|hasEvery|array_contains|string_contains)\s*:/.test(value)) { provable = false; return; }
        columns.push(k.key);
      });
      if (!provable) continue;
      if (columns.some(c => columnLeadsIndex(schema, model, c))) continue;
      // only low-cardinality columns (enum, boolean, status-like): an index on them alone rarely helps
      if (columns.every(c => model.fields.get(c)?.lowCardinality || looksLowCardinality(c))) continue;

      const line = lineAt(file.code, m.index ?? 0);
      const dedupe = `${file.path}:${line}`;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);

      const lead = columns[0];
      const fk = isForeignKey(model, lead);
      const indexList = model.indexes.length
        ? model.indexes.map(c => `[${c.join(', ')}]`).join(', ')
        : 'none';
      const uniques = [...model.fields.values()].filter(f => f.isId || f.isUnique).map(f => f.name);
      const callLine = file.lines[line - 1]?.trim() ?? '';
      const fn = enclosingFunction(file, m.index ?? 0);
      const dbColumns = columns.map(c => model.fields.get(c)?.dbName ?? c);
      const where = dbColumns.map((c, i) => `"${c}" = $${i + 1}`).join(' AND ');
      const rare = isLowTrafficPath(file.path);

      findings.push({
        ruleId: 'prisma/unindexed-filter',
        severity: rare ? 'low' : inRanges(requestRanges, m.index ?? 0) ? 'high' : 'medium',
        certainty: 'likely',
        title: `${model.name}.${method} filters on ${columns.join(' + ')}, which no index covers`,
        file: file.path,
        line,
        symbol: fn,
        evidence: [
          { file: file.path, line, lines: snippet(file, line, 0, Math.min(4, lineAt(file.code, parenClose) - line)), label: 'query' },
          { file: model.file, line: model.line, lines: [`      model ${model.name} — @id/@unique: [${uniques.join(', ') || 'none'}] · @@index/@@unique: ${indexList}`], label: 'schema' }
        ],
        facts: [
          `\`${callLine.slice(0, 100)}\` filters ${model.name} on ${columns.map(c => `\`${c}\``).join(', ')}.`,
          `Model ${model.name} (${model.file}:${model.line}) has no @id, @unique or index whose first column is ${columns.map(c => `\`${c}\``).join(' or ')}.`,
          ...(fk && schema.provider !== 'mysql' ? [`\`${lead}\` is a foreign key; ${schema.provider ?? 'PostgreSQL'} does not index foreign keys automatically.`] : []),
          ...(rare ? ['The path looks like an admin, support or scheduled-job route, which rarely runs concurrently, so this is rated low.'] : [])
        ],
        assumptions: [
          `The ${model.dbName} table grows large (thousands+ rows). On small tables a sequential scan is cheap and the planner may prefer it anyway.`,
          'No index was created outside this repository, by hand in the database. Its SQL migrations were read too.'
        ],
        impact: 'Each call scans the table, so query time grows with table size. While it scans it holds a pool connection; under concurrency the pool drains and requests queue.',
        fix: {
          summary: `Add an index on ${model.name}(${columns.join(', ')}) and run a migration.`,
          code: `model ${model.name} {\n  // ...\n  @@index([${columns.join(', ')}])\n}`
        },
        query: { table: model.dbName, columns: dbColumns, schema: model.file, dialect: schema.provider ?? null },
        check: `EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM "${model.dbName}" WHERE ${where};  -- "Seq Scan" confirms, "Index Scan" refutes`
      });
    }
  }
  return findings;
}
