/**
 * Indexes that exist only in the repository's migrations.
 *
 * A schema or model file is not the whole truth: teams add indexes in raw SQL, or in an Alembic
 * migration without repeating them on the model. Reporting "no index covers this" while a migration
 * in the same repository creates it would be plainly wrong, so the index rules read both.
 *
 * Understood: `CREATE INDEX` / `DROP INDEX` / `ADD CONSTRAINT … UNIQUE` in SQL (files, or strings in
 * Python and TypeScript migrations) and Alembic operations in `upgrade()`. Migrations are replayed in
 * path order, so an index dropped later does not count.
 */

import type { OrmTable } from './orm_schemas';
import type { PrismaSchema } from './prisma_schema';
import { matchBracket, type SourceFile } from './source';

/** SQL and code migrations: migrations/, db_migrations/, alembic/, versions/, drizzle/. */
export function isMigrationPath(p: string): boolean {
  return /(^|\/)(\w*migrations?|alembic|versions|drizzle|migrate)\/.*\.(sql|py|ts|js)$/i.test(p) && !/\.down\.sql$|(^|\/)down\.sql$/i.test(p);
}

type Event = { at: number; drop?: string; add?: { name: string; table: string; columns: string[] } };

const Q = '["`\\[]?';
const E = '["`\\]]?';
const CREATE = new RegExp(`CREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+(?:CONCURRENTLY\\s+)?(?:IF\\s+NOT\\s+EXISTS\\s+)?${Q}([\\w-]+)${E}\\s+ON\\s+(?:ONLY\\s+)?(?:${Q}\\w+${E}\\.)?${Q}(\\w+)${E}\\s*(?:USING\\s+(\\w+)\\s*)?\\(`, 'gi');
const CONSTRAINT = new RegExp(`ALTER\\s+TABLE\\s+(?:ONLY\\s+)?(?:IF\\s+EXISTS\\s+)?(?:${Q}\\w+${E}\\.)?${Q}(\\w+)${E}\\s+ADD\\s+CONSTRAINT\\s+${Q}([\\w-]+)${E}\\s+(?:UNIQUE|PRIMARY\\s+KEY)\\s*\\(`, 'gi');
const DROP = new RegExp(`DROP\\s+(?:INDEX|CONSTRAINT)\\s+(?:CONCURRENTLY\\s+)?(?:IF\\s+EXISTS\\s+)?(?:${Q}\\w+${E}\\.)?${Q}([\\w-]+)${E}`, 'gi');

const strings = (s: string) => [...s.matchAll(/['"]([^'"]+)['"]/g)].map(m => m[1]);

/** Plain column names of an index column list; empty when it starts with an expression. */
function plainColumns(list: string): string[] {
  const out: string[] = [];
  for (const part of list.split(',')) {
    const m = part.trim().match(/^["`\[]?(\w+)["`\]]?(?:\s+(?:ASC|DESC|NULLS\s+(?:FIRST|LAST)|\w+_ops))*$/i);
    if (!m) break; // lower(x), JSON paths: columns after this cannot lead anyway
    out.push(m[1]);
  }
  return out;
}

function sqlEvents(text: string, withDrops: boolean): Event[] {
  const events: Event[] = [];
  const listAt = (open: number) => { const close = matchBracket(text, open); return close < 0 ? '' : text.slice(open + 1, close); };
  for (const m of text.matchAll(CREATE)) {
    if (m[3] && !/^(btree|hash)$/i.test(m[3])) continue; // GIN, GiST, BRIN do not serve equality on a scalar column
    const columns = plainColumns(listAt(m.index! + m[0].length - 1));
    if (columns.length) events.push({ at: m.index!, add: { name: m[1], table: m[2], columns } });
  }
  for (const m of text.matchAll(CONSTRAINT)) {
    const columns = plainColumns(listAt(m.index! + m[0].length - 1));
    if (columns.length) events.push({ at: m.index!, add: { name: m[2], table: m[1], columns } });
  }
  if (withDrops) for (const m of text.matchAll(DROP)) events.push({ at: m.index!, drop: m[1] });
  return events;
}

function alembicEvents(code: string): Event[] {
  const events: Event[] = [];
  const args = (at: number) => { const open = code.indexOf('(', at); const close = matchBracket(code, open); return close < 0 ? null : code.slice(open + 1, close); };
  const batches: Array<{ from: number; table: string }> = [];
  for (const m of code.matchAll(/batch_alter_table\s*\(\s*['"](\w+)['"]/g)) batches.push({ from: m.index!, table: m[1] });
  const batchTable = (at: number) => batches.filter(b => b.from < at).pop()?.table;

  for (const m of code.matchAll(/\b(op|batch_op)\.(create_index|create_unique_constraint|create_primary_key)\s*\(/g)) {
    const a = args(m.index!);
    const list = a?.match(/\[([^\]]*)\]/);
    if (!a || !list) continue;
    const before = strings(a.slice(0, list.index));
    const table = m[1] === 'op' ? before[1] : batchTable(m.index!);
    const columns = strings(list[1]);
    if (table && columns.length) events.push({ at: m.index!, add: { name: before[0] ?? `${table}:${columns}`, table, columns } });
  }
  for (const m of code.matchAll(/\bop\.create_table\s*\(\s*['"](\w+)['"]/g)) {
    const a = args(m.index!);
    if (!a) continue;
    for (const c of a.matchAll(/\b(?:UniqueConstraint|PrimaryKeyConstraint)\s*\(([^)]*)\)/g)) {
      const columns = strings(c[1].replace(/\bname\s*=.*$/s, ''));
      if (columns.length) events.push({ at: m.index!, add: { name: strings(c[1].match(/\bname\s*=.*$/s)?.[0] ?? '')[0] ?? `${m[1]}:${columns}`, table: m[1], columns } });
    }
    for (const c of a.matchAll(/\bColumn\s*\(\s*['"](\w+)['"]/g)) {
      const open = a.indexOf('(', c.index!);
      const close = matchBracket(a, open);
      if (close > 0 && /\b(?:unique|index|primary_key)\s*=\s*True/.test(a.slice(open, close))) events.push({ at: m.index!, add: { name: `${m[1]}:${c[1]}`, table: m[1], columns: [c[1]] } });
    }
  }
  for (const m of code.matchAll(/\b(?:op|batch_op)\.(?:drop_index|drop_constraint)\s*\(/g)) {
    const name = strings(args(m.index!) ?? '')[0];
    if (name) events.push({ at: m.index!, drop: name });
  }
  return events;
}

/** Column lists per database table (lower case), after replaying every migration in path order. */
export function migrationIndexes(files: SourceFile[]): Map<string, string[][]> {
  const live = new Map<string, { table: string; columns: string[] }>();
  for (const f of files.filter(x => isMigrationPath(x.path)).sort((a, b) => a.path.localeCompare(b.path))) {
    let events: Event[];
    if (/\.sql$/i.test(f.path)) {
      // goose, dbmate and sql-migrate keep both directions in one file
      const up = f.content.split(/^--\s*(?:\+goose Down|migrate:down|\+migrate Down)/im)[0].replace(/--[^\n]*/g, '');
      events = sqlEvents(up, true);
    } else {
      const up = f.code.split(/^(?:async\s+)?def\s+downgrade\b|\basync\s+down\s*\(|\bexports\.down\b|\bfunction\s+down\b/m)[0];
      // reverse SQL often sits next to the forward SQL here, so only forward statements are read
      events = [...sqlEvents(up, false), ...(f.lang === 'py' ? alembicEvents(up) : [])];
    }
    for (const e of events.sort((a, b) => a.at - b.at)) {
      if (e.drop) live.delete(e.drop.toLowerCase());
      else if (e.add) live.set(e.add.name.toLowerCase(), e.add);
    }
  }
  const out = new Map<string, string[][]>();
  for (const { table, columns } of live.values()) out.set(table.toLowerCase(), [...(out.get(table.toLowerCase()) ?? []), columns]);
  return out;
}

/** Add to each model the indexes its migrations create but its schema does not mention. */
export function applyMigrationIndexes(files: SourceFile[], prisma: PrismaSchema | null, tables: Array<Map<string, OrmTable>>): void {
  const found = migrationIndexes(files);
  if (!found.size) return;
  // a single column the schema already marks as key, unique or indexed says nothing new
  const merge = (indexes: string[][], add: string[][], known: (column: string) => boolean) => {
    for (const cols of add) if (!(cols.length === 1 && known(cols[0])) && !indexes.some(ix => ix.join() === cols.join())) indexes.push(cols);
  };
  for (const model of prisma?.models.values() ?? []) {
    const byColumn = new Map([...model.fields.values()].map(f => [f.dbName.toLowerCase(), f.name]));
    merge(model.indexes, (found.get(model.dbName.toLowerCase()) ?? []).map(cols => cols.map(c => byColumn.get(c.toLowerCase()) ?? c)), c => !!model.fields.get(c)?.isId || !!model.fields.get(c)?.isUnique);
  }
  for (const map of tables) for (const t of map.values()) {
    // Django stores the foreign key `owner` in the column `owner_id`
    const field = (c: string) => t.columns.has(c) ? c : t.columns.has(c.replace(/_id$/, '')) ? c.replace(/_id$/, '') : c;
    merge(t.indexes, (found.get(t.dbName.toLowerCase()) ?? []).map(cols => cols.map(field)), c => !!t.columns.get(c)?.indexed);
  }
}
