/**
 * Tables of all SQL files, wherever they are: indexes written inside CREATE TABLE, added later, or created on their
 * own. Files for several databases are taken together, so an index in one of them counts.
 */

import { splitArgs } from './program';
import { matchBracket, type SourceFile } from './source';

const OPEN = '["`\\[]?', SHUT = '["`\\]]?';
const TABLE = `(?:${OPEN}\\w+${SHUT}\\.)?${OPEN}(\\w+)${SHUT}`;
const CREATE_TABLE = new RegExp(`CREATE\\s+(?:UNLOGGED\\s+|TEMPORARY\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${TABLE}\\s*\\(`, 'gi');
const CREATE_INDEX = new RegExp(`CREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+(?:CONCURRENTLY\\s+)?(?:IF\\s+NOT\\s+EXISTS\\s+)?\\S+\\s+ON\\s+(?:ONLY\\s+)?${TABLE}\\s*(?:USING\\s+\\w+\\s*)?\\(([^;]*)\\)`, 'gi');
const ALTER = new RegExp(`ALTER\\s+TABLE\\s+(?:ONLY\\s+)?(?:IF\\s+EXISTS\\s+)?${TABLE}([^;]*)`, 'gi');
const KEY = /^\s*(?:CONSTRAINT\s+\S+\s+)?(?:PRIMARY\s+KEY|UNIQUE(?:\s+(?:KEY|INDEX))?|KEY|INDEX)\b[^(]*\(([\s\S]*)\)[^)]*$/i;
const COLUMN_KEY = /^\s*["`[]?(\w+)["`\]]?\s+[\s\S]*\b(?:PRIMARY\s+KEY|UNIQUE)\b/i;
const ADD_KEY = /ADD\s+(?:CONSTRAINT\s+\S+\s+)?(?:PRIMARY\s+KEY|UNIQUE(?:\s+(?:KEY|INDEX))?|KEY|INDEX)\b[^(]*\(((?:[^()]|\(\d+\))*)\)/gi;

/** Column names up to the first expression; `name(191)` is an index on the beginning of `name`. */
function columns(list: string): string[] {
  const out: string[] = [];
  for (const part of list.replace(/\(\s*\d+\s*\)/g, '').split(',')) {
    const m = /^\s*["`[]?(\w+)["`\]]?(?:\s+(?:ASC|DESC))?\s*$/i.exec(part);
    if (!m) break;
    out.push(m[1].toLowerCase());
  }
  return out;
}

/** By table name in lower case. */
export function sqlTables(files: SourceFile[]): Map<string, string[][]> {
  const out = new Map<string, string[][]>();
  const add = (table: string, cols: string[]) => { const k = table.toLowerCase(), t = out.get(k) ?? []; if (cols.length) t.push(cols); out.set(k, t); };
  for (const f of files) {
    if (!/\.sql$/i.test(f.path)) continue;
    const sql = f.content.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, m => ' '.repeat(m.length));
    for (const m of sql.matchAll(CREATE_TABLE)) {
      const open = m.index! + m[0].length - 1, close = matchBracket(sql, open);
      if (close < 0) continue;
      add(m[1], []);
      for (const part of splitArgs(sql.slice(open + 1, close))) {
        const key = KEY.exec(part.text), column = key ? null : COLUMN_KEY.exec(part.text);
        if (key) add(m[1], columns(key[1])); else if (column) add(m[1], [column[1].toLowerCase()]);
      }
    }
    for (const m of sql.matchAll(CREATE_INDEX)) add(m[1], columns(m[2]));
    for (const m of sql.matchAll(ALTER)) for (const k of m[2].matchAll(ADD_KEY)) add(m[1], columns(k[1]));
  }
  return out;
}
