/**
 * Source helpers for the evidence-based scanner.
 *
 * Everything here is about locating code precisely: comment stripping that
 * keeps offsets and line numbers intact, bracket matching that skips strings,
 * and offset → line conversion. Rules only report what these helpers can point at.
 */

import { isProgramLang, lex, type ProgramLang } from './program';

export type Lang = 'ts' | 'go' | 'py' | 'prisma' | 'other' | ProgramLang;

export interface SourceFile {
  path: string;
  content: string;
  /** Same length as content; comments replaced by spaces (newlines kept). */
  code: string;
  /** Java, C#, PHP, Ruby: also without the contents of strings, at the same offsets. */
  bare?: string;
  lang: Lang;
  lines: string[];
}

export function langOf(path: string): Lang {
  if (/\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/i.test(path)) return 'ts';
  if (/\.go$/i.test(path)) return 'go';
  if (/\.py$/i.test(path)) return 'py';
  if (/\.prisma$/i.test(path)) return 'prisma';
  if (/\.java$/i.test(path)) return 'java';
  if (/\.cs$/i.test(path)) return 'cs';
  if (/\.php$/i.test(path)) return 'php';
  if (/\.rb$/i.test(path)) return 'rb';
  return 'other';
}

export function isTestPath(p: string): boolean {
  return /(^|\/)(__(?:\w+_)?tests__|__mocks__|__fixtures__|tests?|testing|spec|fixtures?|e2e|testdata|examples?|cypress|playwright|\.storybook|stories)\//i.test(p) ||
    /[._-](test|spec|stories)\.[a-z]+$/i.test(p) || /_test\.go$/i.test(p) || /(^|\/)test_[^/]+\.py$/i.test(p) ||
    /(^|\/)conftest\.py$/i.test(p) || /(?:Tests?|IT|Spec|TestCase)\.(?:java|cs|php)$/.test(p) || /(^|\/)[\w.]*(?:\.|_)?(?:Unit|Integration|Functional|E2E)?\.?Tests?\//.test(p) || /(^|\/)(?:factories|database\/factories)\//.test(p) || /(^|\/)(jest|vitest)\.[\w.-]*(config|setup|teardown)\.[cm]?[jt]s$/i.test(p);
}

/** Go helpers shared by tests: only test code imports "testing", whatever the file is called. */
export function isGoTestHelper(p: string, content: string): boolean {
  return /\.go$/i.test(p) && /^import\s+"testing"\s*$|^import\s*\([^)]*^\s*"testing"\s*$/m.test(content);
}

/**
 * Routes used by staff or by a scheduler: admin pages, back offices, support tools, cron jobs.
 * What a rule says about them can be right, but they rarely run at the same time.
 */
export function isLowTrafficPath(p: string): boolean {
  return /(^|\/)(admin(istration)?|admin[-_][\w-]+|[\w-]+[-_]admin|back[-_]?office|support|crons?|cron[-_]jobs?)(\/|\.\w+$)/i.test(p);
}

/**
 * Code that never serves concurrent traffic: migrations, seeds, one-off scripts, CLIs and
 * Django management commands. Concurrency findings there cannot matter, so scans drop them.
 */
export function isNonServingPath(p: string): boolean {
  return /(^|\/)(scripts?|seeds?|seeders?|seeding|migrate|alembic|management\/commands|bin|tools|devtools|cli)\//i.test(p) ||
    /(^|\/)\w*migrations?\//i.test(p) || // migrations/, db_migrations/, backgroundMigrations/
    /(^|\/)revisions\/(.*\/)?versions\//i.test(p) || // Alembic under a custom folder name

    /(^|\/)(seed|seeds|seeder)[\w.-]*\.(t|j)sx?$/i.test(p) ||
    /(^|\/)(?:app\/Console|lib\/tasks|db|Migrations|DataSeeding|SeedData)\/.*\.(?:php|rb|cs|java)$/.test(p) ||
    /(^|\/)(manage|setup|noxfile|fabfile)\.py$/i.test(p);
}

export function makeSourceFile(path: string, content: string): SourceFile {
  const p = path.replace(/\\/g, '/');
  const lang = langOf(p);
  if (isProgramLang(lang)) return { path: p, content, ...lex(content, lang), lang, lines: content.split(/\r?\n/) };
  return { path: p, content, code: stripComments(content, lang), lang, lines: content.split(/\r?\n/) };
}

/** Replace comments with spaces, preserving every offset and newline. Strings are kept. */
export function stripComments(src: string, lang: Lang): string {
  const out = src.split('');
  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (out[k] !== '\n' && out[k] !== '\r') out[k] = ' ';
  };
  const lineComment = lang === 'py' ? '#' : '//';
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    // strings
    if (c === '"' || c === "'" || c === '`') {
      if (lang === 'py' && src.startsWith(c.repeat(3), i)) {
        const end = src.indexOf(c.repeat(3), i + 3);
        i = end === -1 ? src.length : end + 3;
        continue;
      }
      if (lang === 'go' && c === "'") { i = skipString(src, i, c); continue; }
      if (c === '`' && lang !== 'ts' && lang !== 'go') { i++; continue; }
      i = skipString(src, i, c);
      continue;
    }
    if (src.startsWith(lineComment, i)) {
      const end = src.indexOf('\n', i);
      const stop = end === -1 ? src.length : end;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (lang !== 'py' && src.startsWith('/*', i)) {
      const end = src.indexOf('*/', i + 2);
      const stop = end === -1 ? src.length : end + 2;
      blank(i, stop);
      i = stop;
      continue;
    }
    i++;
  }
  return out.join('');
}

function skipString(src: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < src.length) {
    const c = src[i];
    if (c === '\\') { i += 2; continue; }
    if (c === quote) return i + 1;
    if (c === '\n' && quote !== '`') return i; // unterminated single-line string
    i++;
  }
  return src.length;
}

const PAIRS: Record<string, string> = { '(': ')', '{': '}', '[': ']' };

/** Index of the bracket closing the one at `open`, skipping strings. -1 if unbalanced. */
export function matchBracket(code: string, open: number): number {
  const opener = code[open];
  const closer = PAIRS[opener];
  if (!closer) return -1;
  let depth = 0;
  let i = open;
  while (i < code.length) {
    const c = code[i];
    if (c === '"' || c === "'" || c === '`') { i = skipString(code, i, c); continue; }
    if (c === opener) depth++;
    else if (c === closer) {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

/** Start of every line of the text that was asked about last: rules ask about one file many times. */
let lines: { of: string; starts: number[] } = { of: '', starts: [0] };
export function lineAt(code: string, offset: number): number {
  if (lines.of !== code) { const starts = [0]; for (let i = code.indexOf('\n'); i >= 0; i = code.indexOf('\n', i + 1)) starts.push(i + 1); lines = { of: code, starts }; }
  let low = 0, high = lines.starts.length;
  while (high - low > 1) { const mid = (low + high) >> 1; if (lines.starts[mid] <= offset) low = mid; else high = mid; }
  return low + 1;
}

export function snippet(file: SourceFile, line: number, before = 0, after = 0): string[] {
  const out: string[] = [];
  for (let l = Math.max(1, line - before); l <= Math.min(file.lines.length, line + after); l++) {
    const text = file.lines[l - 1].replace(/\t/g, '  ');
    out.push(`${String(l).padStart(5)} │ ${text.length > 140 ? text.slice(0, 139) + '…' : text}`);
  }
  return out;
}

/**
 * Top-level keys of an object literal `{ ... }` given the offset of `{`.
 * Returns null when the literal contains spreads or computed keys (cannot be proven).
 */
export function objectKeys(code: string, open: number): Array<{ key: string; valueStart: number }> | null {
  const close = matchBracket(code, open);
  if (close < 0) return null;
  const keys: Array<{ key: string; valueStart: number }> = [];
  let i = open + 1;
  let depth = 0;
  let segStart = i;
  const flush = (end: number) => {
    const seg = code.slice(segStart, end);
    const trimmed = seg.trim();
    if (!trimmed) return true;
    if (trimmed.startsWith('...') || trimmed.startsWith('[') || /^(["'`])[^"'`]*[^\w$"'`][^"'`]*\1\s*:/.test(trimmed)) return false; // 'address.city' is not `address`
    const m = trimmed.match(/^["']?([A-Za-z_$][\w$]*)["']?\s*(:)?/);
    if (!m) return false;
    const colon = seg.indexOf(':');
    keys.push({ key: m[1], valueStart: m[2] ? segStart + colon + 1 : -1 });
    return true;
  };
  while (i < close) {
    const c = code[i];
    if (c === '"' || c === "'" || c === '`') { i = skipString(code, i, c); continue; }
    if (c === '(' || c === '{' || c === '[') depth++;
    else if (c === ')' || c === '}' || c === ']') depth--;
    else if (c === ',' && depth === 0) {
      if (!flush(i)) return null;
      segStart = i + 1;
    }
    i++;
  }
  if (!flush(close)) return null;
  return keys;
}

/** Name of the function enclosing `offset` (best effort, used only for labels). */
export function enclosingFunction(file: SourceFile, offset: number): string | null {
  const before = file.code.slice(0, offset);
  const patterns = file.lang === 'go'
    ? [/func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(/g]
    : file.lang === 'py'
      ? [/(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/g]
      : [
          /(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/g,
          /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/g,
          /^\s*(?:public\s+|private\s+|protected\s+|static\s+|async\s+)*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::\s*[^{]+)?\{/gm
        ];
  let best: { name: string; at: number } | null = null;
  for (const re of patterns) {
    for (const m of before.matchAll(re)) {
      const name = m[1];
      if (['if', 'for', 'while', 'switch', 'catch', 'return'].includes(name)) continue;
      if (!best || (m.index ?? 0) > best.at) best = { name, at: m.index ?? 0 };
    }
  }
  return best?.name ?? null;
}

/**
 * Column names that conventionally hold a handful of distinct values (status, type, flags).
 * An index on such a column alone rarely helps, so unindexed-filter rules do not fire when
 * every filtered column is low-cardinality.
 */
export function looksLowCardinality(name: string): boolean {
  return /^(status|state|type|kind|role|level|tier|plan|priority|visibility|mode|source|channel|category|scope|provider|environment|env|direction|action|outcome|result|severity|currency|locale|language|country|gender|enabled|active|archived|deleted|disabled|verified|published|hidden|locked|pinned|draft|removed|banned|blocked)$/i.test(name) ||
    /^(is|has|can|should|was)(_|[A-Z])/.test(name) ||
    /_(status|state|type|kind|flag)$/i.test(name) ||
    /(Status|State|Type|Kind)$/.test(name);
}
