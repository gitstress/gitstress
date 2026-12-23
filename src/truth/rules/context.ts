/**
 * Shared code-structure helpers for rules: where requests are served (JS, Go,
 * Python), function bodies, and Python definitions.
 *
 * Many concurrency defects only matter on the request path, so rules use these
 * helpers to decide severity, or to fire at all. Detection is conservative:
 * code not recognised as a handler is treated as "not proven to be on the
 * request path".
 */

import { lineAt, matchBracket, type SourceFile } from '../source';

export type Range = [number, number];

export const inRanges = (ranges: Range[], offset: number) => ranges.some(([a, b]) => offset >= a && offset <= b);

/* ---------------------------------------------------------------- JS / TS */

const HTTP_METHOD = 'GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS';

/**
 * Range of the function that starts at or after `from`: a `function` declaration
 * or expression, an arrow function, or a wrapper call such as `withAuth(async (req) => {…})`.
 */
export function jsFunctionRange(code: string, from: number): Range | null {
  let i = from;
  while (i < code.length && /\s/.test(code[i])) i++;
  const exp = code.slice(i, i + 30).match(/^export\s+(?:default\s+)?/);
  if (exp) i += exp[0].length;
  const rest = code.slice(i, i + 400);

  const fn = rest.match(/^(?:async\s+)?function\b[^(]*\(/);
  if (fn) {
    const paren = i + fn[0].length - 1;
    const close = matchBracket(code, paren);
    if (close < 0) return null;
    const body = code.indexOf('{', close);
    const end = body >= 0 ? matchBracket(code, body) : -1;
    return end > 0 ? [i, end] : null;
  }
  const arrow = rest.match(/^(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::\s*[^=]+?)?=>\s*/);
  if (arrow) {
    const body = i + arrow[0].length;
    if (code[body] === '{') {
      const end = matchBracket(code, body);
      return end > 0 ? [i, end] : null;
    }
    // expression body: to the end of the line / statement
    const nl = code.indexOf('\n', body);
    return [i, nl < 0 ? code.length : nl];
  }
  const wrapper = rest.match(/^[A-Za-z_$][\w$.]*\s*(?:<[^>]*>)?\s*\(/);
  if (wrapper) {
    const open = i + wrapper[0].length - 1;
    const end = matchBracket(code, open);
    return end > 0 ? [i, end] : null;
  }
  return null;
}

/** Code ranges in a JS/TS file that run once per incoming request. */
export function jsRequestRanges(file: SourceFile): Range[] {
  if (file.lang !== 'ts') return [];
  const code = file.code;
  const p = file.path;
  const ranges: Range[] = [];
  const add = (r: Range | null) => { if (r) ranges.push(r); };

  // Server actions: every export of a 'use server' module runs per call.
  if (/^\s*['"]use server['"]/.test(code)) return [[0, code.length]];

  // Next.js app router (route.ts), SvelteKit +server.ts: exported HTTP method handlers
  if (/(^|\/)(app|src\/app)\/.*\/route\.(t|j)sx?$|(^|\/)route\.(t|j)s$|\+server\.(t|j)s$/.test(p)) {
    for (const m of code.matchAll(new RegExp(`export\\s+(?:async\\s+)?function\\s+(?:${HTTP_METHOD})\\s*\\(`, 'g'))) add(jsFunctionRange(code, m.index!));
    for (const m of code.matchAll(new RegExp(`export\\s+const\\s+(?:${HTTP_METHOD})\\s*(?::[^=]+)?=`, 'g'))) add(jsFunctionRange(code, m.index! + m[0].length));
  }

  // Remix / React Router loaders & actions, SvelteKit load / actions
  if (/(^|\/)app\/routes\/|\+page\.server\.(t|j)s$|\+layout\.server\.(t|j)s$/.test(p)) {
    for (const m of code.matchAll(/export\s+(?:async\s+)?function\s+(?:loader|action|load)\s*\(/g)) add(jsFunctionRange(code, m.index!));
    for (const m of code.matchAll(/export\s+const\s+(?:loader|action|load|actions)\s*(?::[^=]+)?=/g)) add(jsFunctionRange(code, m.index! + m[0].length));
  }

  // Next.js pages/api: the default export
  if (/(^|\/)pages\/api\//.test(p)) {
    const d = code.match(/export\s+default\s+/);
    if (d) {
      const at = d.index! + d[0].length;
      const named = code.slice(at).match(/^([A-Za-z_$][\w$]*)\s*;?\s*$/m);
      if (named && !/^(async|function)$/.test(named[1])) {
        const decl = code.match(new RegExp(`(?:async\\s+)?function\\s+${named[1]}\\s*\\(|(?:const|let)\\s+${named[1]}\\s*(?::[^=]+)?=`));
        if (decl) add(jsFunctionRange(code, decl[0].startsWith('const') || decl[0].startsWith('let') ? decl.index! + decl[0].length : decl.index!));
      } else {
        add(jsFunctionRange(code, at));
      }
    }
  }

  // Express / Koa / Fastify / Hono style: router.get('/path', ..., handler)
  for (const m of code.matchAll(/\b[\w$]+\.(?:get|post|put|patch|delete|all|options|head)\s*\(\s*(['"`])[/*]/g)) {
    const open = code.indexOf('(', m.index!);
    const end = matchBracket(code, open);
    if (end > 0 && /=>|\bfunction\b/.test(code.slice(open, end))) ranges.push([open, end]);
  }
  // Handlers declared as methods or functions and passed by name: `async getUser(req: Request, res: Response) {`.
  // Both typed parameters together are Express's signature; client code has no reason to use it.
  for (const m of code.matchAll(/[A-Za-z_$][\w$]*\s*\(\s*_?req(?:uest)?\s*:\s*(?:express\.)?Request\b[^,)]*,\s*_?res(?:ponse)?\s*:\s*(?:express\.)?Response\b/g)) {
    const paren = code.indexOf('(', m.index!);
    const close = matchBracket(code, paren);
    const body = close > 0 ? code.slice(close + 1).match(/^\s*(?::\s*[\w<>[\]\s|.]+?)?\s*\{/) : null;
    if (!body) continue;
    const end = matchBracket(code, close + body[0].length);
    if (end > 0) ranges.push([m.index!, end]);
  }
  // Fastify route objects: fastify.route({ ..., handler })
  for (const m of code.matchAll(/\b[\w$]+\.route\s*\(\s*\{/g)) {
    const open = code.indexOf('(', m.index!);
    const end = matchBracket(code, open);
    if (end > 0 && /\bhandler\b/.test(code.slice(open, end))) ranges.push([open, end]);
  }
  // tRPC procedures: .query(async (...) => …) / .mutation(...)
  for (const m of code.matchAll(/\.(?:query|mutation|subscription)\s*\(\s*(?:async\s*)?(?:\(|function\b)/g)) {
    const open = code.indexOf('(', m.index!);
    const end = matchBracket(code, open);
    if (end > 0) ranges.push([open, end]);
  }
  // NestJS controller methods: @Get() … method(…) { … }
  for (const m of code.matchAll(/@(?:Get|Post|Put|Patch|Delete|All|Head|Options)\s*\(/g)) {
    let i = matchBracket(code, code.indexOf('(', m.index!));
    if (i < 0) continue;
    i++;
    // skip further decorators
    for (;;) {
      const rest = code.slice(i).match(/^\s*@[\w.]+\s*/);
      if (!rest) break;
      i += rest[0].length;
      if (code[i] === '(') { const c = matchBracket(code, i); if (c < 0) break; i = c + 1; }
    }
    const sig = code.slice(i).match(/^\s*(?:public\s+|private\s+|protected\s+)?(?:async\s+)?[A-Za-z_$][\w$]*\s*\(/);
    if (!sig) continue;
    const paren = i + sig[0].length - 1;
    const close = matchBracket(code, paren);
    const body = close > 0 ? code.indexOf('{', close) : -1;
    const end = body > 0 ? matchBracket(code, body) : -1;
    if (end > 0) ranges.push([i, end]);
  }
  return withSameFileCallees(code, ranges);
}

/**
 * One-file call graph: a function declared in this file and called from a request range is on the
 * request path too (e.g. `getActiveOrg()` called by `GET`). Followed two levels deep.
 */
function withSameFileCallees(code: string, ranges: Range[]): Range[] {
  if (!ranges.length) return ranges;
  const decls: Array<{ name: string; range: Range }> = [];
  for (const m of code.matchAll(/(?:^|\n)[ \t]*(?:export\s+)?((?:async\s+)?function)\s+([A-Za-z_$][\w$]*)\s*\(/g)) {
    const range = jsFunctionRange(code, m.index! + m[0].indexOf(m[1]));
    if (range) decls.push({ name: m[2], range });
  }
  for (const m of code.matchAll(/(?:^|\n)\s*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*(?=async\b|\(|function\b)/g)) {
    const range = jsFunctionRange(code, m.index! + m[0].length);
    if (range) decls.push({ name: m[1], range });
  }
  const out = [...ranges];
  for (let depth = 0; depth < 2; depth++) {
    let added = false;
    for (const d of decls) {
      if (inRanges(out, d.range[0] + 1)) continue; // already covered
      const call = new RegExp(`(?<![\\w$.])${d.name.replace(/\$/g, '\\$')}\\s*\\(`, 'g');
      for (const c of code.matchAll(call)) {
        if (c.index! >= d.range[0] && c.index! <= d.range[1]) continue; // recursion / own declaration
        if (inRanges(out, c.index!)) { out.push(d.range); added = true; break; }
      }
    }
    if (!added) break;
  }
  return out;
}

/* ---------------------------------------------------------------- Go */

export interface GoFunc { start: number; bodyOpen: number; bodyClose: number; signature: string }

/** Every Go function declaration and literal that has a body. */
export function goFunctions(code: string): GoFunc[] {
  const out: GoFunc[] = [];
  for (const m of code.matchAll(/\bfunc\b/g)) {
    const start = m.index!;
    let depth = 0;
    let body = -1;
    for (let i = start + 4; i < code.length; i++) {
      const c = code[i];
      if (c === '"' || c === '`' || c === "'") {
        const q = c;
        i++;
        while (i < code.length && code[i] !== q) { if (code[i] === '\\' && q !== '`') i++; i++; }
        continue;
      }
      if (c === '(' || c === '[') depth++;
      else if (c === ')' || c === ']') { depth--; if (depth < 0) break; }
      else if (c === '\n' && depth === 0) break; // Go inserts a semicolon here: a func type, no body
      else if (c === '{' && depth === 0) {
        const before = code.slice(Math.max(start, i - 12), i);
        if (/\b(interface|struct)\s*$/.test(before)) {
          const close = matchBracket(code, i);
          if (close < 0) break;
          i = close;
          continue;
        }
        body = i;
        break;
      } else if (c === ';' && depth === 0) break;
    }
    if (body < 0) continue;
    const close = matchBracket(code, body);
    if (close < 0) continue;
    out.push({ start, bodyOpen: body, bodyClose: close, signature: code.slice(start, body) });
  }
  return out;
}

export function goFunctionAt(funcs: GoFunc[], offset: number): GoFunc | null {
  let best: GoFunc | null = null;
  for (const f of funcs) if (offset > f.bodyOpen && offset < f.bodyClose && (!best || f.bodyOpen > best.bodyOpen)) best = f;
  return best;
}

export const GO_HANDLER_SIG = /http\.ResponseWriter|\*gin\.Context|echo\.Context|\*fiber\.Ctx|\*chi\.Context/;

/**
 * Whether a function serves a request. `*http.Request` alone is not enough: client-side hooks take
 * one too (CheckRedirect, RoundTrip, a proxy Director, `do(req *http.Request)`). Only the server-side
 * naming convention `r *http.Request` on a declared function counts.
 */
const goServesRequest = (signature: string) => GO_HANDLER_SIG.test(signature) ||
  (/^func\s*(?:\([^)]*\)\s*)?(?!RoundTrip\b)\w+\s*\(/.test(signature) && /\br\s+\*http\.Request\b/.test(signature) && !/\*http\.Response\b/.test(signature));

/** Whether `offset` runs while serving an HTTP request (inside a handler, or a file implementing ServeHTTP). */
export function goOnRequestPath(code: string, funcs: GoFunc[], offset: number): boolean {
  if (/\)\s*ServeHTTP\s*\(/.test(code)) return true;
  // any enclosing function (closures inside handlers count)
  for (const f of funcs) if (offset > f.bodyOpen && offset < f.bodyClose && goServesRequest(f.signature)) return true;
  return false;
}

/* ---------------------------------------------------------------- Python */

export interface PyDef {
  name: string;
  isAsync: boolean;
  indent: number;
  line: number; // 1-based line of `def`
  endLine: number; // last line of the body (1-based)
  params: string;
  decorators: string[];
  className: string | null;
}

export function pyDefs(file: SourceFile): PyDef[] {
  if (file.lang !== 'py') return [];
  const lines = file.code.split('\n');
  const defs: PyDef[] = [];
  const classStack: Array<{ name: string; indent: number }> = [];
  const lineStarts: number[] = [0];
  for (let i = 0; i < file.code.length; i++) if (file.code[i] === '\n') lineStarts.push(i + 1);

  for (let i = 0; i < lines.length; i++) {
    const text = lines[i];
    if (!text.trim()) continue;
    const ind = text.length - text.trimStart().length;
    while (classStack.length && ind <= classStack[classStack.length - 1].indent) classStack.pop();
    const cls = text.match(/^(\s*)class\s+(\w+)/);
    if (cls) { classStack.push({ name: cls[2], indent: cls[1].length }); continue; }
    const m = text.match(/^(\s*)(async\s+)?def\s+(\w+)\s*\(/);
    if (!m) continue;
    const open = lineStarts[i] + text.indexOf('(', m[0].length - 1);
    const close = matchBracket(file.code, open);
    const params = close > 0 ? file.code.slice(open + 1, close) : '';
    const headerEndLine = close > 0 ? lineAt(file.code, close) : i + 1;
    let end = headerEndLine;
    for (let j = headerEndLine; j < lines.length; j++) {
      const t = lines[j];
      if (!t.trim()) continue;
      if (t.length - t.trimStart().length <= ind) break;
      end = j + 1;
    }
    const decorators: string[] = [];
    // Walk upward over decorators, including ones spread over several lines: while the
    // net bracket balance is open we are inside a multi-line decorator call.
    let balance = 0;
    for (let j = i - 1; j >= 0; j--) {
      const t = lines[j].trim();
      if (!t) { if (balance > 0) continue; break; }
      balance += (t.match(/[)\]}]/g)?.length ?? 0) - (t.match(/[(\[{]/g)?.length ?? 0);
      if (balance > 0) continue;
      if (t.startsWith('@')) { decorators.unshift(t); balance = 0; continue; }
      break;
    }
    const enclosingClass = classStack.length && classStack[classStack.length - 1].indent < ind ? classStack[classStack.length - 1].name : null;
    defs.push({ name: m[3], isAsync: !!m[2], indent: ind, line: i + 1, endLine: end, params, decorators, className: enclosingClass });
  }
  return defs;
}

const PY_ROUTE_DECORATOR = /^@[\w.]+\.(get|post|put|patch|delete|head|options|route|api_route|websocket)\s*\(|^@(api_view|action)\b|^@(app|bp|blueprint|router)\.\w+\(/;

/** Whether a Python function serves HTTP requests: route decorators, Django/DRF views. */
export function pyIsHandler(def: PyDef, file: SourceFile): boolean {
  if (def.decorators.some(d => PY_ROUTE_DECORATOR.test(d))) return true;
  const firstParam = def.params.split(',')[0]?.trim().split(':')[0].trim();
  const secondParam = def.params.split(',')[1]?.trim().split(':')[0].trim();
  const viewsFile = /(^|\/)views?(\.py$|\/)/.test(file.path);
  if (viewsFile && !def.className && firstParam === 'request') return true;
  if (viewsFile && def.className && firstParam === 'self' && secondParam === 'request' && /^(get|post|put|patch|delete|list|create|retrieve|update|partial_update|destroy)$/.test(def.name)) return true;
  return false;
}

/** Innermost Python def containing a 1-based line. */
export function pyDefAt(defs: PyDef[], line: number): PyDef | null {
  let best: PyDef | null = null;
  for (const d of defs) if (line > d.line && line <= d.endLine && (!best || d.line > best.line)) best = d;
  return best;
}
