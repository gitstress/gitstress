/**
 * The whole program at once, for Java, C#, PHP and Ruby: its classes, their fields and methods, and which method
 * calls which, across files.
 *
 * Rules use it for two proofs:
 *  - a witness path: the shortest chain of calls from a web address to a line ("GET /orders → OrderController.list
 *    → OrderService.load"), found by breadth-first search from every entry point;
 *  - a value flow: that the item of a loop is handed from call to call until it reaches a query
 *    (see rules/query_flow.ts).
 *
 * A call is followed only when its target is certain: the receiver's type is declared in the code, the class exists
 * once in the repository, and an interface has exactly one implementation. Everything else is left out, so a path
 * that is shown exists; a path that is missing proves nothing.
 */

import { lineAt, matchBracket, type SourceFile } from './source';

export type ProgramLang = 'java' | 'cs' | 'php' | 'rb';
export const isProgramLang = (l: string): l is ProgramLang => l === 'java' || l === 'cs' || l === 'php' || l === 'rb';

export interface Param { name: string; type: string }
export interface Method {
  cls: Cls; name: string; params: Param[]; returns: string;
  /** Text before the name: modifiers, annotations or attributes. */
  head: string;
  /** Offsets of the declaration and of the body in the file. */
  at: number; open: number; close: number;
  isStatic: boolean; isPublic: boolean;
}
export interface Cls {
  name: string; kind: 'class' | 'interface' | 'other'; file: SourceFile; bare: string;
  /** Annotations or attributes in front of it. */
  head: string; parents: string[]; at: number; open: number; close: number;
  fields: Map<string, { type: string; head: string; at: number }>; methods: Method[];
}
export interface Call { name: string; /** Offset of the name. */ at: number; open: number; close: number; receiver: string; target: Method | null }
export interface Entry { method: Method; address: string }
/** One step of a proof, from the web address to the line. */
export interface Step { label: string; file: string; line: number }

/* ------------------------------------------------------------ strings and comments */

/**
 * `code`: comments blanked. `bare`: comments and the contents of strings blanked. Both keep every offset, so
 * structure is read in `bare` and names, routes and SQL at the same place in `code`.
 */
export function lex(src: string, lang: ProgramLang): { code: string; bare: string } {
  // ranges to blank, in rising order; the texts are put together at the end
  const code: number[] = [], bare: number[] = [];
  const blank = (a: number[], from: number, to: number) => { if (to > from) a.push(from, Math.min(to, src.length)); };
  const without = (a: number[]) => { let out = '', at = 0; for (let k = 0; k < a.length; k += 2) { const from = Math.max(at, a[k]); if (a[k + 1] <= from) continue; out += src.slice(at, from) + src.slice(from, a[k + 1]).replace(/[^\r\n]+/g, s => ' '.repeat(s.length)); at = a[k + 1]; } return out + src.slice(at); };
  const comment = (from: number, to: number) => { blank(code, from, to); blank(bare, from, to); };
  const eol = (i: number) => { const e = src.indexOf('\n', i); return e < 0 ? src.length : e; };
  const until = (s: string, i: number) => { const e = src.indexOf(s, i); return e < 0 ? src.length : e + s.length; };
  let i = lang === 'php' ? until('<?php', 0) : 0;
  if (lang === 'php') { if (i >= src.length && !src.includes('<?php')) return { code: ' '.repeat(src.length), bare: ' '.repeat(src.length) }; comment(0, i); }
  let lineStart = true;
  const later: Array<[number, number]> = []; // Ruby: the body of a here-document starts on the next line, after the rest of this one
  while (i < src.length) {
    if (later.length && i >= later[0][0]) { i = Math.max(i, later.shift()![1]); continue; }
    const c = src[i];
    if (lineStart && lang === 'rb' && src.startsWith('=begin', i)) { const e = until('\n=end', i); comment(i, e); i = e; continue; }
    lineStart = c === '\n';
    if (lang !== 'rb' && c === '/' && src[i + 1] === '/') { const e = eol(i); comment(i, e); i = e; continue; }
    if (lang !== 'rb' && c === '/' && src[i + 1] === '*') { const e = until('*/', i + 2); comment(i, e); i = e; continue; }
    if (c === '#' && (lang === 'rb' ? src[i + 1] !== '{' : lang === 'php' && src[i + 1] !== '[')) { const e = eol(i); comment(i, e); i = e; continue; }
    if (c === '"' && src.startsWith('"""', i) && lang !== 'php' && lang !== 'rb') { const e = until('"""', i + 3); blank(bare, i + 1, e - 1); i = e; continue; }
    if (lang === 'cs' && c === '"' && (src[i - 1] === '@' || (src[i - 1] === '$' && src[i - 2] === '@'))) { // verbatim: "" is a quote
      let k = i + 1; while (k < src.length && (src[k] !== '"' || src[k + 1] === '"')) k += src[k] === '"' ? 2 : 1;
      blank(bare, i + 1, k); i = k + 1; continue;
    }
    if (c === '"' || c === "'" || (c === '`' && lang !== 'java' && lang !== 'cs')) {
      let k = i + 1; while (k < src.length && src[k] !== c) { if (src[k] === '\\') k++; else if (src[k] === '\n' && (lang === 'java' || lang === 'cs')) break; k++; }
      blank(bare, i + 1, Math.min(k, src.length)); i = k + 1; continue;
    }
    const here = (lang === 'php' && src.startsWith('<<<', i) && /^<<<\s*["']?(\w+)["']?\r?\n/.exec(src.slice(i, i + 80))) || (lang === 'rb' && c === '<' && /^<<[~-]["']?([A-Z_]\w*)["']?/.exec(src.slice(i, i + 80)));
    if (here) { const from = eol(i), end = new RegExp(`\\n[ \\t]*${here[1]}\\b`).exec(src.slice(from)), e = end ? from + end.index + end[0].length : src.length; blank(bare, from, e); if (lang === 'rb') { later.push([from, e]); i += here[0].length; } else i = e; continue; }
    i++;
  }
  return { code: without(code), bare: without(bare) };
}
/** Splits at commas outside of brackets. `text` has no string contents. */
export function splitArgs(text: string): Array<{ at: number; text: string }> {
  const out: Array<{ at: number; text: string }> = []; let depth = 0, from = 0;
  for (let i = 0; i <= text.length; i++) {
    const c = text[i];
    if (c === '(' || c === '[' || c === '{') depth++; else if (c === ')' || c === ']' || c === '}') depth--;
    else if (c === '<' && /[\w]/.test(text[i - 1] ?? '') && /^<[\w\s,.?<>[\]]*>/.test(text.slice(i, i + 160))) depth++; else if (c === '>' && depth > 0 && /[\w>\]?]/.test(text[i - 1] ?? '') && !/[=-]/.test(text[i - 1])) depth--;
    if (i === text.length || (c === ',' && depth <= 0)) { if (text.slice(from, i).trim()) out.push({ at: from, text: text.slice(from, i) }); from = i + 1; }
  }
  return out;
}

export const simpleType = (t: string): string => t.replace(/<[\s\S]*$/, '').replace(/[?[\]&]/g, '').trim().split(/[.\\]/).pop()!.trim();
/** `List<Order>`, `IEnumerable<Order>`, `Order[]` → Order. */
export const elementType = (t: string): string | null => { const g = /<\s*(?:\?\s*extends\s+)?([\w.\\]+)\s*>\s*\??\s*$/.exec(t); return g ? simpleType(g[1]) : /\[\s*\]\s*$/.test(t) ? simpleType(t) : null; };

/* ------------------------------------------------------------ Java, C#, PHP */

/** `@Name(...)` or `[Name(...)]` / `#[Name(...)]` in front of a declaration, cut off; brackets are matched. */
function cutMarks(bare: string, from: number, to: number, lang: ProgramLang): number {
  let i = from;
  for (;;) {
    while (i < to && /\s/.test(bare[i])) i++;
    const rest = bare.slice(i, Math.min(to, i + 120));
    const m = lang === 'java' ? /^@(?!interface\b)[\w.]+\s*(\()?/.exec(rest) : /^#?\[/.exec(rest);
    if (!m) return i;
    if (lang === 'java' && !m[1]) { i += m[0].trimEnd().length; continue; }
    const close = matchBracket(bare, i + m[0].length - 1);
    if (close < 0 || close >= to) return i;
    i = close + 1;
  }
}

const NOT_METHODS = new Set(['if', 'for', 'foreach', 'while', 'switch', 'catch', 'return', 'new', 'lock', 'using', 'synchronized', 'function', 'fn', 'match', 'elseif', 'isset', 'empty', 'array', 'list', 'echo', 'print', 'exit', 'die', 'unset', 'typeof', 'nameof', 'sizeof', 'default', 'checked', 'unchecked', 'fixed', 'await', 'throw', 'assert', 'base', 'super', 'this', 'when', 'and', 'or', 'not']);

function readMembers(cls: Cls, lang: ProgramLang): void {
  const { bare } = cls, code = cls.file.code;
  let start = cls.open + 1, depth = 0;
  const member = (from: number, to: number, open: number, close: number) => {
    const at = cutMarks(bare, from, to, lang), text = bare.slice(at, to);
    if (!text.trim()) return;
    const head = code.slice(from, at);
    const eq = text.search(/(?<![=!<>])=(?![=>])/), paren = text.search(/\(/);
    // a method: `type name(params)`, before any `=`
    if (paren > 0 && (eq < 0 || paren < eq)) {
      const m = /([\w$]+)\s*(?:<[\w\s,.?&]*>)?\s*$/.exec(text.slice(0, paren)), end = matchBracket(bare, at + paren);
      if (!m || NOT_METHODS.has(m[1]) || end < 0) return;
      const before = text.slice(0, m.index);
      const params = splitArgs(bare.slice(at + paren + 1, end)).map((p): Param => {
        const own = p.text.slice(cutMarks(p.text, 0, p.text.length, lang)).replace(/\s*=[\s\S]*$/, '').trim(), n = /(\$?[\w$]+)\s*$/.exec(own);
        const type = own.slice(0, n?.index ?? 0).replace(/\b(?:final|this|ref|out|in|params|public|private|protected|readonly)\b/g, '').replace(/[.&]+\s*$/, '').trim();
        // PHP: a constructor parameter with a visibility is also a field
        if (lang === 'php' && n && /\b(?:public|private|protected)\b/.test(own)) cls.fields.set(n[1].replace('$', ''), { type, head: '', at: at + paren + 1 + p.at });
        return { name: n?.[1] ?? '', type };
      });
      const arrow = lang === 'cs' && open < 0 ? bare.slice(end + 1, to).search(/=>/) : -1;
      cls.methods.push({
        cls, name: m[1], params, returns: lang === 'php' ? (/^\s*:\s*([\w\\?|]+)/.exec(bare.slice(end + 1, open > 0 ? open : to))?.[1] ?? '') : before.replace(/\b(?:public|private|protected|internal|static|final|abstract|async|virtual|override|sealed|default|synchronized|partial|new|function)\b/g, '').replace(/^\s*<[^>]*>/, '').trim(),
        head: head + before, at: at + m.index, open: arrow >= 0 ? end + 1 + arrow + 1 : open, close: arrow >= 0 ? to : close,
        isStatic: /\bstatic\b/.test(before), isPublic: lang === 'php' ? !/\b(?:private|protected)\b/.test(before) : /\bpublic\b/.test(before) || (lang === 'java' && cls.kind === 'interface')
      });
      return;
    }
    // a field or property: `type name`, `type name = …`, `type name { get; set; }`
    const decl = (eq < 0 ? text : text.slice(0, eq)).replace(/=>[\s\S]*$/, '').trim(), n = /(\$?[\w$]+)\s*$/.exec(decl);
    if (!n) return;
    const type = decl.slice(0, n.index).replace(/\b(?:public|private|protected|internal|static|final|readonly|volatile|transient|virtual|override|required|const|var|new|sealed|abstract)\b/g, '').trim();
    const made = !type || type === 'var' ? /=\s*new\s+([\w.\\]+)/.exec(text)?.[1] : undefined;
    if (type || made || lang === 'php') cls.fields.set(n[1].replace('$', ''), { type: type || made || '', head: head + decl.slice(0, n.index), at });
  };
  for (let i = start; i < cls.close; i++) {
    const c = bare[i];
    if (c === '(' || c === '[') depth++; else if (c === ')' || c === ']') depth--;
    else if (depth > 0) continue;
    else if (c === '{') {
      const close = matchBracket(bare, i); if (close < 0) return;
      if (!/\b(?:class|interface|enum|record|struct|trait)\s+\w/.test(bare.slice(cutMarks(bare, start, i, lang), i))) member(start, i, i, close);
      i = close; start = close + 1;
    } else if (c === ';') { member(start, i, -1, -1); start = i + 1; }
  }
}

const CLASS = /\b(class|interface|record|struct|trait|enum)\s+([A-Za-z_]\w*)/g;

function readClasses(file: SourceFile, bare: string, lang: ProgramLang): Cls[] {
  const out: Cls[] = [];
  for (const m of bare.matchAll(CLASS)) {
    const at = m.index!;
    if (/[.:$]\s*$/.test(bare.slice(Math.max(0, at - 3), at))) continue; // Foo::class, where T : class
    // the brace of the body, past generics, a primary constructor and the parents
    let open = -1, depth = 0;
    for (let i = at + m[0].length; i < bare.length; i++) { const c = bare[i]; if (c === '(') depth++; else if (c === ')') depth--; else if (depth === 0 && c === '{') { open = i; break; } else if (depth === 0 && c === ';') break; }
    if (open < 0) continue;
    const close = matchBracket(bare, open); if (close < 0) continue;
    const between = bare.slice(at + m[0].length, open), primary = /^\s*(?:<[^>{]*>)?\s*\(/.exec(between);
    let from = at; while (from > 0 && !/[;{}]/.test(bare[from - 1])) from--; // annotations may hold braces: go on past balanced ones
    for (let guard = 0; guard < 6 && bare[from - 1] === '}'; guard++) { const s = bare.lastIndexOf('{', from - 1); if (s < 0 || !/[(,]\s*[\w\s=]*$/.test(bare.slice(Math.max(0, s - 60), s))) break; from = s; while (from > 0 && !/[;{}]/.test(bare[from - 1])) from--; }
    const parents = lang === 'cs' ? splitArgs((between.slice(primary ? matchBracket(between, primary[0].length - 1) + 1 : 0).match(/:([\s\S]*?)(?:\bwhere\b|$)/)?.[1] ?? '')).map(p => p.text.trim())
      : [...between.matchAll(/\b(?:extends|implements)\s+([\s\S]*?)(?=\bextends\b|\bimplements\b|\bpermits\b|$)/g)].flatMap(p => splitArgs(p[1]).map(x => x.text.trim()));
    const cls: Cls = { name: m[2], kind: m[1] === 'interface' ? 'interface' : m[1] === 'class' || m[1] === 'record' ? 'class' : 'other', file, bare, head: file.code.slice(from, at), parents, at, open, close, fields: new Map(), methods: [] };
    if (primary) { const s = at + m[0].length + primary[0].length - 1; for (const p of splitArgs(bare.slice(s + 1, matchBracket(bare, s)))) { const own = p.text.slice(cutMarks(p.text, 0, p.text.length, lang)).trim(), n = /(\w+)\s*(?:=[\s\S]*)?$/.exec(own); if (n) cls.fields.set(n[1], { type: own.slice(0, n.index).trim(), head: '', at: s }); } }
    readMembers(cls, lang);
    out.push(cls);
  }
  return out;
}

/* ------------------------------------------------------------ Ruby */

/** Line of the `end` that closes the block opened on line `i`: Ruby code is indented, so it is the first one at the same depth. */
export function rubyEnd(lines: string[], i: number): number {
  const depth = lines[i].search(/\S/);
  for (let k = i + 1; k < lines.length; k++) if (lines[k].trim() && lines[k].search(/\S/) <= depth) return /^\s*end\b/.test(lines[k]) ? k : k - 1;
  return lines.length - 1;
}

function readRuby(file: SourceFile, bare: string): Cls[] {
  const out: Cls[] = [], lines = bare.split('\n'), starts = [0]; for (const l of lines) starts.push(starts[starts.length - 1] + l.length + 1);
  const outer: Array<{ name: string; end: number }> = [];
  for (let i = 0; i < lines.length; i++) {
    while (outer.length && i > outer[outer.length - 1].end) outer.pop();
    const m = /^\s*(class|module)\s+([A-Z][\w:]*)(?:\s*<\s*([A-Z][\w:]*))?/.exec(lines[i]);
    if (!m || /;\s*end\b/.test(lines[i])) continue;
    const end = rubyEnd(lines, i), name = m[2].split('::').pop()!;
    outer.push({ name, end });
    const cls: Cls = { name, kind: 'class', file, bare, head: '', parents: m[3] ? [m[3].split('::').pop()!] : [], at: starts[i], open: starts[i] + lines[i].length, close: starts[end], fields: new Map(), methods: [] };
    let isPublic = true;
    const depth = lines[i].search(/\S/);
    for (let k = i + 1; k < end; k++) {
      if (/^\s*(?:private|protected)\s*$/.test(lines[k]) && lines[k].search(/\S/) <= depth + 2) isPublic = false;
      if (/^\s*(?:class|module)\s+[A-Z]/.test(lines[k])) { k = rubyEnd(lines, k); continue; }
      const d = /^(\s*)def\s+(self\.)?(\w+[?!]?)\s*(?:\(([^)]*)\)|([^=\n;]*))?/.exec(lines[k]);
      if (!d) continue;
      const stop = /^\s*def\s+[^\n]*\)?\s=\s/.test(lines[k]) ? k : rubyEnd(lines, k);
      cls.methods.push({ cls, name: d[3], params: (d[4] ?? d[5] ?? '').split(',').map(p => ({ name: p.trim().replace(/^[*&]+/, '').replace(/[:=\s][\s\S]*$/, ''), type: '' })).filter(p => p.name), returns: '', head: '', at: starts[k] + d[0].indexOf('def'), open: starts[k] + d[0].length, close: starts[stop], isStatic: !!d[2], isPublic });
      k = stop;
    }
    out.push(cls);
  }
  return out;
}

/* ------------------------------------------------------------ the program */

export class Program {
  readonly classes: Cls[] = [];
  private byName = new Map<string, Cls[]>();
  private children = new Map<string, Cls[]>();
  private calls = new Map<Method, Call[]>();
  private paths: Map<Method, { from: Method | null; at: number; entry: Entry }> | null = null;

  constructor(readonly lang: ProgramLang, readonly files: SourceFile[]) {
    for (const f of files) if (f.lang === lang) this.classes.push(...(lang === 'rb' ? readRuby(f, f.bare!) : readClasses(f, f.bare!, lang)));
    for (const c of this.classes) {
      this.byName.set(c.name, [...(this.byName.get(c.name) ?? []), c]);
      for (const p of c.parents) { const n = simpleType(p); this.children.set(n, [...(this.children.get(n) ?? []), c]); }
    }
    if (lang === 'cs') for (const [name, parts] of this.byName) if (parts.length > 1 && parts.every(p => /\bpartial\b/.test(p.head))) { // one class in several files
      const [first, ...rest] = parts; for (const r of rest) { for (const [k, v] of r.fields) first.fields.set(k, v); first.parents.push(...r.parents); }
      for (const r of rest) r.fields = first.fields; this.byName.set(name, [first]);
    }
  }

  /** The class of that name, if there is exactly one. */
  cls(name: string): Cls | null { const c = this.byName.get(simpleType(name)); return c?.length === 1 ? c[0] : null; }
  /** Where calls on this type end up: the class itself, or the only implementation of an interface. */
  concrete(name: string): Cls | null {
    const c = this.cls(name);
    if (!c || (c.kind !== 'interface' && !/\babstract\b/.test(c.head))) return c;
    const kids = this.children.get(c.name) ?? [];
    return kids.length === 1 ? kids[0] : kids.length ? null : c;
  }
  inherits(c: Cls | null, test: (name: string, full: string) => boolean, depth = 0): boolean {
    return !!c && depth < 6 && c.parents.some(p => test(simpleType(p), p) || this.inherits(this.cls(p), test, depth + 1));
  }
  private method(c: Cls | null, name: string, args: number, depth = 0): Method | null {
    if (!c || depth > 5) return null;
    const same = c.methods.filter(m => m.name === name && m.open >= 0), fit = same.filter(m => m.params.length === args);
    if (same.length === 1) return same[0];
    if (fit.length === 1) return fit[0];
    if (same.length) return null;
    for (const p of c.parents) { const pc = this.cls(p); if (pc && pc.kind !== 'interface') { const m = this.method(pc, name, args, depth + 1); if (m) return m; } }
    return null;
  }

  /** Local variables with a type that is written down: `Order o`, `var o = new Order()`, `$o = new Order`. */
  private locals = new Map<Method, Array<{ name: string; type: string; at: number }>>();
  private localsOf(m: Method) {
    let l = this.locals.get(m); if (l) return l;
    l = []; this.locals.set(m, l);
    if (m.open < 0 || this.lang === 'rb') return l;
    const body = m.cls.bare.slice(m.open, m.close);
    if (this.lang === 'php') for (const x of body.matchAll(/(\$\w+)\s*=\s*new\s+([\w\\]+)/g)) l.push({ name: x[1], type: x[2], at: m.open + x.index! });
    else for (const x of body.matchAll(/(?<![\w.$])([A-Z][\w.]*(?:<[\w\s,.?<>]*>)?(?:\[\])?\??|var)[ \t]+(\w+)[ \t]*(?=[=;:)]|in\b)(?:=\s*(?:await\s+)?new\s+([\w.]+(?:<[\w\s,.<>]*>)?))?/g)) { const type = x[1] === 'var' ? x[3] : x[1]; if (type) l.push({ name: x[2], type, at: m.open + x.index! }); }
    return l;
  }

  /** The declared type of a name inside a method: a local, a parameter, or a field of the class. */
  typeOf(m: Method, name: string, before = m.close): string | null {
    let local: string | null = null;
    for (const l of this.localsOf(m)) if (l.name === name && l.at < before) local = l.type;
    if (local) return local;
    return m.params.find(p => p.name === name)?.type || this.field(m.cls, name)?.type || null;
  }
  field(c: Cls | null, name: string, depth = 0): { type: string; head: string; at: number } | null {
    if (!c || depth > 5) return null;
    const f = c.fields.get(name.replace('$', '')); if (f) return f;
    for (const p of c.parents) { const x = this.field(this.cls(p), name, depth + 1); if (x) return x; }
    return null;
  }

  /** Every call in the body of a method, with its target when that is certain. */
  callsOf(m: Method): Call[] {
    const known = this.calls.get(m); if (known) return known;
    const out: Call[] = []; this.calls.set(m, out);
    if (m.open < 0) return out;
    const bare = m.cls.bare, body = bare.slice(m.open, m.close);
    const re = this.lang === 'rb' ? /(?:((?:@?[\w:]+(?:\([^()]*\))?\.)*@?[\w:]+(?:\([^()]*\))?)&?\.)?([a-z_]\w*[?!]?)(\s*\(|(?=\s+[:@\w"'[])|(?=\s*(?:$|[.)\],}]|do\b|&&|\|\|)))/gm
      : this.lang === 'php' ? /(?:(\$this->\w+|\$\w+|\$this|[A-Z][\w\\]*|static|self|parent)(?:\?->|->|::))?(\w+)\s*\(/g : /(?:((?:this\.)?[\w$]+)\s*(?:\?\.|\.)\s*)?([\w$]+)\s*(?:<[\w\s,.?<>[\]]*>)?\s*\(/g;
    for (const c of body.matchAll(re)) {
      const name = c[2]; if (NOT_METHODS.has(name)) continue;
      const nameAt = m.open + c.index! + c[0].lastIndexOf(name);
      const paren = bare[m.open + c.index! + c[0].length - 1] === '(' ? m.open + c.index! + c[0].length - 1 : -1, close = paren >= 0 ? matchBracket(bare, paren) : nameAt + name.length;
      if (paren >= 0 && close < 0) continue;
      const receiver = c[1] ?? '', prev = bare.slice(Math.max(m.open, m.open + c.index! - 12), m.open + c.index!);
      if (!receiver && /(?:->|::|\.|\bnew\s+|\bfunction\s+|\bdef\s+)\s*$/.test(prev)) { out.push({ name, at: nameAt, open: paren, close, receiver: '?', target: null }); continue; }
      const args = paren >= 0 ? splitArgs(bare.slice(paren + 1, close)).length : 0;
      out.push({ name, at: nameAt, open: paren, close, receiver, target: this.resolve(m, receiver, name, args, nameAt) });
    }
    return out;
  }

  private resolve(m: Method, receiver: string, name: string, args: number, at: number): Method | null {
    if (!receiver || receiver === 'this' || receiver === '$this' || receiver === 'self' || receiver === 'static') return this.method(m.cls, name, args);
    if (this.lang === 'rb') {
      const made = /^([A-Z][\w:]*)\.new(?:\(.*\))?$/.exec(receiver) ?? /^([A-Z][\w:]*)$/.exec(receiver);
      const t = made && this.cls(made[1].split('::').pop()!), found = t && this.method(t, name, args);
      return found && found.isStatic === !receiver.includes('.new') ? found : null;
    }
    const field = /^(?:this\.|\$this->)([\w$]+)$/.exec(receiver);
    const type = field ? this.field(m.cls, field[1])?.type : this.typeOf(m, receiver, at) ?? (/^[A-Z]/.test(receiver) ? receiver : null);
    return type ? this.method(this.concrete(type), name, args) : null;
  }

  private sides = new Map<Method, Array<{ from: number; to: number; kind: 'later' | 'cached' }>>();
  /**
   * Code that a request does not wait for each time: work handed to a queue or another thread, and what a cache
   * computes only when it has no value.
   */
  aside(m: Method, at: number): 'later' | 'cached' | null {
    let list = this.sides.get(m);
    if (!list) {
      this.sides.set(m, list = []);
      if (m.open >= 0) {
        const bare = m.cls.bare, body = bare.slice(m.open, m.close);
        const add = (re: RegExp, kind: 'later' | 'cached') => { for (const c of body.matchAll(re)) { const open = m.open + c.index! + c[0].length - 1, close = matchBracket(bare, open); if (close > 0) list!.push({ from: open, to: close, kind }); } };
        if (this.lang === 'rb') {
          for (const c of body.matchAll(/^([ \t]*).*\bcache\.fetch\b.*\bdo\b.*$/gm)) { const from = m.open + c.index!, end = new RegExp(`^${c[1]}end\\b`, 'm').exec(bare.slice(from, m.close)); list.push({ from, to: end ? from + end.index : m.close, kind: 'cached' }); }
          add(/\bcache\.fetch[^\n{]*\{/g, 'cached');
        } else {
          add(this.lang === 'php' ? /(?:\bCache::|\bcache\(\)->|->cache->)(?:\w+\([^()]*\)->)?(?:remember|flexible|sear)\w*\s*\(/g : /(?:\b(?:GetOrCreate|GetOrSet|GetOrAdd|computeIfAbsent)(?:Async)?|\b\w*[cC]ache\w*\.(?:get|Get|fetch|Fetch|load|Load)\w*)\s*(?:<[^<>()]*>)?\s*\(/g, 'cached');
          add(this.lang === 'cs' ? /\b(?:(?:BackgroundJob|RecurringJob)\.\w+|Task\.Run|QueueBackgroundWorkItem(?:Async)?|\w*[jJ]obClient\.\w+)\s*(?:<[^<>()]*>)?\s*\(/g : this.lang === 'php' ? /\b(?:dispatch|defer)\s*\(/g : /(?:\b\w*(?:[eE]xecutor|[eE]xecutorService|[sS]cheduler)\w*\.(?:submit|execute|schedule\w*)|\bCompletableFuture\.(?:run|supply)Async)\s*\(/g, 'later');
        }
      }
    }
    return list.find(r => at > r.from && at < r.to)?.kind ?? null;
  }

  /** Breadth-first from all entry points: each method is reached by its shortest path. */
  reach(entries: Entry[]): void {
    this.paths = new Map();
    const queue: Method[] = [];
    for (const e of entries) if (!this.paths.has(e.method)) { this.paths.set(e.method, { from: null, at: e.method.at, entry: e }); queue.push(e.method); }
    for (let i = 0; i < queue.length; i++) {
      const m = queue[i], entry = this.paths.get(m)!.entry;
      for (const c of this.callsOf(m)) if (c.target && !this.paths.has(c.target) && !this.aside(m, c.at) && !/@(?:Async|Scheduled|Cacheable)\b/.test(c.target.head)) { this.paths.set(c.target, { from: m, at: c.at, entry }); queue.push(c.target); }
    }
  }
  /** The witness path to a method, or null when no address is known to lead there. */
  witness(m: Method): { address: string; steps: Step[] } | null {
    if (!this.paths?.has(m)) return null;
    const steps: Step[] = []; let at: Method | null = m;
    while (at) { const p: { from: Method | null; at: number; entry: Entry } = this.paths.get(at)!; steps.unshift({ label: label(at), file: at.cls.file.path, line: lineAt(at.cls.file.code, at.at) }); at = p.from; }
    return { address: this.paths.get(m)!.entry.address, steps };
  }
  methodAt(file: SourceFile, offset: number): Method | null {
    let best: Method | null = null;
    for (const c of this.classes) if (c.file === file) for (const m of c.methods) if (m.open >= 0 && offset >= m.at && offset <= m.close && (!best || m.at > best.at)) best = m;
    return best;
  }
}

export const label = (m: Method) => `${m.cls.name}.${m.name}`;
