/**
 * Mongoose: collections, their fields and indexes, from `new Schema({ … })`, `schema.index({ … })` and the model that
 * is made of it. Unlike a foreign key in MySQL, a `ref` gets no index of its own.
 */

import type { OrmColumn, OrmTable } from './orm_schemas';
import { lineAt, matchBracket, objectKeys, type SourceFile } from './source';

export const usesMongoose = (f: SourceFile): boolean => f.lang === 'ts' && /['"]mongoose['"]/.test(f.code);

interface Schema { file: SourceFile; line: number; columns: Map<string, OrmColumn>; indexes: string[][]; unsure?: boolean }

/** Plugins that neither add an index nor a condition to the queries. Of any other plugin we do not know. */
const PLAIN_PLUGIN = /paginat|json|populate|lean|valid|slug|sequence|increment|hash|password|encrypt|timestamp/i;
/** A hook that adds conditions to each query. */
const HOOK = /\.pre\s*(?:<[^()]*?>)?\s*\([^)]*\bfind[\s\S]{0,400}?\bthis\s*(?:as\s+\w+\s*\)\s*)?\.\s*(?:where|getQuery|getFilter|setQuery|find|and)\s*\(/;

/** The fields of an index: `{ user: 1, createdAt: -1 }`. */
export function indexFields(code: string, open: number): string[] {
  const close = matchBracket(code, open); if (close < 0) return [];
  return [...code.slice(open + 1, close).matchAll(/(?:^|,)\s*(?:(['"`])([\w.$]+)\1|([\w$]+))\s*:/g)].map(m => m[2] ?? m[3]);
}

function readSchema(file: SourceFile, open: number, at: number): Schema | null {
  const code = file.code, keys = objectKeys(code, open), close = matchBracket(code, open); if (!keys || close < 0) return null; // a spread: fields we cannot see
  const columns = new Map<string, OrmColumn>([['_id', { name: '_id', indexed: true, foreignKey: false, relation: false }], ['id', { name: 'id', indexed: true, foreignKey: false, relation: false }]]);
  keys.forEach((k, i) => {
    const text = k.valueStart < 0 ? '' : code.slice(k.valueStart, keys.slice(i + 1).find(n => n.valueStart >= 0)?.valueStart ?? close), from = k.valueStart < 0 ? -1 : k.valueStart + text.search(/\S/);
    const end = from >= 0 && /[{[(]/.test(code[from]) ? matchBracket(code, from) : -1, value = end > 0 ? code.slice(from, end + 1) : text;
    columns.set(k.key, { name: k.key, indexed: k.key === '_id' || /\b(?:index|unique|sparse|text)\s*:\s*(?!false\b)|\bexpires\s*:/.test(value), foreignKey: false, relation: false, lowCardinality: /\benum\s*:|^\s*(?:\{\s*type\s*:\s*)?(?:Schema\.Types\.)?Boolean\b/.test(value) });
  });
  const after = code.slice(close + 1, close + 400); // the options
  if (/^\s*,\s*\{[\s\S]*?\btimestamps\s*:\s*(?!false)/.test(after)) for (const n of ['createdAt', 'updatedAt']) if (!columns.has(n)) columns.set(n, { name: n, indexed: false, foreignKey: false, relation: false });
  return { file, line: lineAt(code, at), columns, indexes: [] };
}

const NEW_SCHEMA = String.raw`(?:new\s+(?:[\w$]+\.)?|mongoose\.)Schema\s*(?:<[^()]*?>)?\s*\(\s*\{`;

/** By every name that the code may use for the model: the one in quotes, and the variable. */
export function parseMongoose(files: SourceFile[]): Map<string, OrmTable> {
  const tables = new Map<string, OrmTable>(), twice = new Set<string>(), own = new Map<SourceFile, Map<string, Schema>>(), shared = new Map<string, Schema | null>(), indexedElsewhere = new Set<string>();
  let everywhere = false;
  const sources = files.filter(usesMongoose); if (!sources.length) return tables;
  for (const file of sources) {
    const here = new Map<string, Schema>(); own.set(file, here);
    for (const m of file.code.matchAll(new RegExp(String.raw`(?:const|let|var)\s+([\w$]+)\s*(?::[^=]+)?=\s*${NEW_SCHEMA}`, 'g'))) {
      const s = readSchema(file, m.index! + m[0].length - 1, m.index!); if (!s) continue;
      here.set(m[1], s); shared.set(m[1], shared.has(m[1]) ? null : s);
    }
  }
  const find = (file: SourceFile, name: string) => own.get(file)?.get(name) ?? shared.get(name) ?? null;
  for (const file of files) {
    if (file.lang !== 'ts') continue;
    // indexes made by a migration or at the start: which collection is not always clear, so they count for all
    for (const m of file.code.matchAll(/\.(?:createIndex|ensureIndex)\s*\(\s*\{/g)) { const f = indexFields(file.code, m.index! + m[0].length - 1)[0]; if (f) indexedElsewhere.add(f); }
    for (const m of file.code.matchAll(/\bkey\s*:\s*\{/g)) if (/createIndexes/.test(file.code)) { const f = indexFields(file.code, m.index! + m[0].length - 1)[0]; if (f) indexedElsewhere.add(f); }
    if (!usesMongoose(file) && !/[Ss]chema\.(?:index|add|plugin)\(|\([\w$]*[Ss]chema\s*[,)]/.test(file.code)) continue;
    for (const m of file.code.matchAll(/([\w$]+)\.plugin\s*\(\s*([\w$.]*)/g)) if (!PLAIN_PLUGIN.test(m[2])) { const s = find(file, m[1]); if (s) s.unsure = true; else if (m[1] === 'mongoose') everywhere = true; }
    // a function of the project that gets the schema: it may add an index, or a condition to every query
    for (const m of file.code.matchAll(/([\w$]+)\s*(?:<[^()]*?>)?\s*\(\s*([\w$]+)\s*(?:,\s*(\{))?/g)) {
      const s = /^(?:model|if|return|typeof|function|log|loadClass|createForClass)$/.test(m[1]) ? null : find(file, m[2]); if (!s) continue;
      if (/index/i.test(m[1]) && m[3]) s.indexes.push(indexFields(file.code, m.index! + m[0].length - 1)); else s.unsure = true;
    }
    for (const m of file.code.matchAll(/([\w$]+)\.index\s*\(\s*(\{)?/g)) {
      const s = find(file, m[1]); if (!s) continue;
      if (m[2]) s.indexes.push(indexFields(file.code, m.index! + m[0].length - 1)); else for (const c of s.columns.values()) c.indexed = true; // an index from a variable: any field
    }
  }
  const add = (name: string, t: OrmTable) => { const old = tables.get(name); if (old && old !== t) twice.add(name); tables.set(name, t); };
  for (const file of sources) for (const m of file.code.matchAll(/(?:(?:const|let|var)\s+([\w$]+)\s*(?::[^=;]+)?=\s*(?:[\s\S]{0,160}?(?:\|\||\?\?|\?|:)\s*)?)?(?:\(\s*)?(?:\b[\w$]+\.)?\bmodel\s*(?:<[^()]*?>)?\s*\(\s*(['"`])([\w$.-]+)\2\s*,\s*/g)) {
    const at = m.index! + m[0].length, rest = file.code.slice(at), inline = new RegExp(`^${NEW_SCHEMA}`).exec(rest), named = /^([\w$]+)/.exec(rest);
    const s = inline ? readSchema(file, at + inline[0].length - 1, at) : named ? find(file, named[1]) : null; if (!s) continue;
    const t: OrmTable = { orm: 'mongoose', name: m[3], dbName: m[3], file: s.file.path, line: s.line, columns: s.columns, indexes: s.indexes, dialect: 'mongodb', ...((s.unsure || everywhere || HOOK.test(s.file.code)) && { unsure: true }) };
    for (const c of indexedElsewhere) { const column = s.columns.get(c); if (column) column.indexed = true; }
    add(m[3], t); if (m[1] && m[1] !== m[3]) add(m[1], t);
  }
  for (const n of twice) tables.delete(n);
  return tables;
}
