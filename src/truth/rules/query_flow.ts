/**
 * One query per item, for Java, C#, PHP and Ruby (`<framework>/query-in-loop` and `<framework>/lazy-load-in-loop`).
 *
 * The item of a loop is followed as a value: through assignments, and through the arguments of calls into other
 * methods and files, until it reaches a call that sends a query. Loop and query can be three calls apart. A finding
 * exists only when every step of that way is certain, and lists all of them.
 */

import { dbCall, type DbCall, type World } from '../frameworks';
import { label, splitArgs, elementType, simpleType, type Call, type Method, type Step } from '../program';
import { isLowTrafficPath, lineAt, matchBracket, snippet } from '../source';
import type { Evidence, Finding } from '../types';

interface Loop { at: number; from: number; to: number; item: string; source: string; sourceAt: number; type: string | null; real: boolean }
const FRAMEWORK = { java: 'spring', cs: 'efcore', php: 'laravel', rb: 'rails' } as const;
const DEPTH = 3;
/** One line, and a mark where something is left out. */
const short = (s: string, n: number) => { const t = s.replace(/\s*\n\s*/g, '').replace(/\s+/g, ' ').trim() || 'the collection'; return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

const esc = (s: string) => s.replace(/[^\w]/g, '\\$&');
const asValue = new Map<string, RegExp>();
/** Uses a name as a value: not as a property or as part of a longer name. */
export const mentions = (text: string, names: Iterable<string>) => { for (const n of names) if (text.includes(n)) { let r = asValue.get(n); if (!r) asValue.set(n, r = new RegExp(`(?<![\\w$.@]|->|::)${esc(n)}(?![\\w?!])(?!\\s*:[^:])`)); if (r.test(text)) return true; } return false; };

/** Collections of a fixed, small size. */
const fixedSize = (source: string) => /^\s*(?:\[|new\s*(?:\w+)?\s*\[\s*\]\s*\{|%w|%i|array\s*\(|range\s*\(\s*\d+\s*,\s*\d+)|\b(?:List|Set)\.of\s*\(|\bArrays\.asList\s*\(|\.values\(\)\s*$|\bEnum\.GetValues|::cases\(\)|^\s*(?:self::|static::|\w+::)?[A-Z][A-Z\d_]+(?:\.\w+)?\s*$|^\s*\(?\d+\.\.\.?\d+/.test(source);
/** At most 25, as a number in the code. */
const fewItems = (chain: string) => /(?:->|\.)(?:limit|take|Take|setMaxResults)\s*\(\s*(?:[1-9]|1\d|2[0-5])\s*\)/.test(chain);
const batched = (item: string, source: string) => /^\$?(?:batch|chunk|page|slice|group|partition)\w*$/i.test(item) || /(?:chunk|partition|slice|batch|grouped|groupBy|in_groups)/i.test(source)
  // lists that do not grow with the data
  || /^\$?(?:env|environment|locale|lang|language|type|kind|status|state|method|format|platform|provider|driver|channel|disk|guard|weekday|month|field|attribute|column|key|k|option|setting|permission|role|scope)$/i.test(item);

/** The expression that ends at `end`: names, dots and whole brackets, backwards. */
function chainBefore(bare: string, end: number, stop: number, oneLine: boolean): string {
  let i = end, depth = 0;
  for (; i > stop && end - i < 2000; i--) {
    const c = bare[i - 1];
    if (c === ')' || c === ']') { depth++; continue; }
    if (c === '(' || c === '[') { if (depth-- === 0) break; continue; }
    if (depth > 0) continue;
    if (/[\w.$@:?!>&%\\-]/.test(c) && !(c === '>' && bare[i - 2] === '=')) continue;
    if (/\s/.test(c)) { const next = /^\s*(\S)/.exec(bare.slice(i, end + 2))?.[1]; if (next === '.' || next === '-' || (next === '&' && oneLine)) continue; }
    break;
  }
  return bare.slice(i, end).trim();
}

export function loopsOf(w: World, m: Method): Loop[] {
  const out: Loop[] = [], bare = m.cls.bare;
  if (m.open < 0) return out;
  const body = bare.slice(m.open, m.close);
  const push = (l: Omit<Loop, 'sourceAt'> & { sourceAt?: number }) => { if (l.to > l.from && !fixedSize(l.source) && !fewItems(l.source) && !batched(l.item, l.source)) out.push({ sourceAt: l.at, ...l }); };
  if (w.lang === 'rb') {
    for (const x of body.matchAll(/\.(?:each|map|flat_map|each_with_index|find_each|each_with_object|collect|filter_map|sum|select|reject|index_with|to_h)(?:\([^()\n]*\))?[ \t]*(\{|do)[ \t]*\|[ \t]*\(?[ \t]*(\w+)[^|\n]*\|/g)) {
      const at = m.open + x.index!, from = at + x[0].length, opener = at + x[0].lastIndexOf(x[1], x[0].indexOf('|'));
      let to: number;
      if (x[1] === '{') to = matchBracket(bare, opener);
      else { const ls = bare.lastIndexOf('\n', opener) + 1, depth = bare.slice(ls, opener).search(/\S/), e = bare.indexOf(`\n${' '.repeat(Math.max(0, depth))}end`, from); to = e < 0 || e > m.close ? m.close : e; }
      push({ at, from, to, item: x[2], source: chainBefore(bare, at, m.open, true), type: null, real: true });
    }
    return out;
  }
  const head = w.lang === 'php' ? /\bforeach\s*\(/g : w.lang === 'cs' ? /\b(?:await\s+)?foreach\s*\(/g : /\bfor\s*\(/g;
  for (const x of body.matchAll(head)) {
    const open = m.open + x.index! + x[0].length - 1, close = matchBracket(bare, open); if (close < 0) continue;
    const text = bare.slice(open + 1, close), at = m.open + x.index!;
    const h = w.lang === 'php' ? /^([\s\S]+?)\s+as\s+(?:\$\w+\s*=>\s*)?&?(\$\w+)\s*$/.exec(text) : w.lang === 'cs' ? /^\s*([\w.<>?[\]]+)\s+(\w+)\s+in\s+([\s\S]+)$/.exec(text) : /^\s*(?:final\s+)?([\w.<>?,\s[\]]+?)\s+(\w+)\s*:\s*([\s\S]+)$/.exec(text);
    if (!h) continue;
    const next = bare.slice(close + 1).search(/\S/) + close + 1; if (bare[next] !== '{') continue;
    const [type, item, source] = w.lang === 'php' ? [null, h[2], h[1]] : [h[1], h[2], h[3]];
    push({ at, from: next + 1, to: matchBracket(bare, next), item, source: source.trim(), type: type === 'var' ? null : type, real: true, sourceAt: open });
  }
  // the same as a call with a function: list.forEach(x -> …), $items->each(function ($x) { … })
  const call = w.lang === 'php' ? /->\s*(each|map|transform|flatMap|filter|sum)\s*\(\s*(?:static\s+)?(?:function|fn)\s*\(\s*(?:[\w\\?]+\s+)?(\$\w+)[^)]*\)/g : w.lang === 'java' ? /\.\s*(forEach|map|flatMap|peek|filter)\s*\(\s*\(?\s*(\w+)\s*\)?\s*->/g : null;
  if (call) for (const x of body.matchAll(call)) {
    const at = m.open + x.index!, open = bare.indexOf('(', at), to = matchBracket(bare, open), source = chainBefore(bare, at, m.open, false);
    if (w.lang === 'java' && !(x[1] === 'forEach' && /^[\w.]+$/.test(source)) && !/stream\(\)/.test(source)) continue; // Optional.map is not a loop
    push({ at, from: at + x[0].length, to, item: x[2], source, type: null, real: false });
  }
  return out;
}

interface Hit { db: DbCall; steps: Step[]; /** The call inside the loop. */ at: number; last: { m: Method; at: number } }

/** Follows `names` through the text from..to of a method. The first query that uses one of them ends the search. */
function follow(w: World, m: Method, from: number, to: number, start: string[], depth: number, busy: Set<Method>): Hit | null {
  const bare = m.cls.bare, code = m.cls.file.code, names = new Set(start);
  for (const a of bare.slice(from, to).matchAll(w.lang === 'rb' ? /(?:^|[\s(])(\w+)\s*=(?![=~>])([^\n]*)/g : /(\$?[\w]+)\s*=(?![=>])([^;]*)/g)) if (!names.has(a[1]) && mentions(a[2], names)) names.add(a[1]);
  for (const c of w.program.callsOf(m)) {
    if (c.at < from || c.at > to || (w.program.aside(m, c.at) && !w.program.aside(m, from))) continue; // a job, or the loader of a cache
    const at = lineAt(code, c.at), here = m.cls.file.lines[at - 1] ?? '';
    if (/cache|memo/i.test(here)) continue;
    const db = dbCall(w, m, c);
    if (db) {
      if (mentions(bare.slice(Math.max(from, db.from), db.to + 1), names) || (w.lang === 'rb' && mentions(here, names))) return { db, steps: [{ label: db.what, file: m.cls.file.path, line: at }], at: c.at, last: { m, at: c.at } };
      continue;
    }
    const t = c.target;
    if (!t || t.open < 0 || depth >= DEPTH || busy.has(t) || c.open < 0) continue;
    if (/Cacheable|\[OutputCache|\[ResponseCache/.test(t.head) || /\b(?:Cache::|cache\(|_cache\b|memoryCache|Rails\.cache|\|\|=|computeIfAbsent)/i.test(t.cls.file.code.slice(t.open, t.close))) continue;
    const given = splitArgs(bare.slice(c.open + 1, c.close)).flatMap((a, i) => (mentions(a.text, names) && t.params[i]?.name ? [t.params[i].name] : []));
    if (!given.length) continue;
    const hit = follow(w, t, t.open, t.close, given, depth + 1, new Set([...busy, t]));
    if (hit) return { ...hit, at: c.at, steps: [{ label: `${label(t)}(${given.join(', ')})`, file: m.cls.file.path, line: at }, ...hit.steps] };
  }
  return null;
}

/** The request that leads to a method, as the beginning of a proof. `often`: a page or a search, not a rare action. */
export function pathTo(w: World, m: Method, at = m.at): { onPath: boolean; often: boolean; rare: boolean; steps: Step[]; fact: string[] } {
  const wit = w.program.aside(m, at) ? null : w.program.witness(m);
  if (!wit) return { onPath: false, often: false, rare: false, steps: [], fact: [] };
  const first = wit.steps[0];
  const rare = isLowTrafficPath(first.file) || wit.steps.some(s => /(?:Schedul|Job|Task|Setting|Admin|Setup|Install|Import|Export|Migrat|Scan|Webhook|Backup|Cleanup|Solution|Sync(?!hron)|[bB]ulk|Destroy|destroy|[dD]elet|Remove|Restore|Upgrade|Provision)/.test(s.label));
  return { onPath: !isLowTrafficPath(first.file), rare, often: !rare && /^(?:GET|ANY|route to) /.test(wit.address), steps: [{ ...first, label: `${wit.address} → ${first.label}` }, ...wit.steps.slice(1)], fact: [`${wit.address.startsWith('route to ') ? 'A route of the application' : `A request to \`${wit.address}\``} leads here: ${wit.steps.map(s => `\`${s.label}\``).join(' → ')}.`] };
}
const shown = (w: World, s: Step): Evidence => { const f = w.program.files.find(x => x.path === s.file)!; return { file: s.file, line: s.line, lines: snippet(f, s.line), label: s.label }; };

const WRITES = /(?:save|insert|update|create|delete|remove|merge|updateOrCreate)\w*[!?]?(?:Async)?\(?\)?$/i;
const FIX = {
  java: ['Load all of them with one query before the loop, for example `findAllById(ids)` or a method with `In`, and look them up in a map. For writes use `saveAll`.', 'Map<Long, Item> byId = repository.findAllById(ids).stream().collect(toMap(Item::getId, identity()));'],
  cs: ['Load all of them with one query before the loop, and look them up in a dictionary.', 'var byId = await context.Items.Where(x => ids.Contains(x.Id)).ToDictionaryAsync(x => x.Id);'],
  php: ['Load all of them with one query before the loop, and look them up by key. For writes use `upsert` or `insert`.', "$byId = Item::whereIn('id', $ids)->get()->keyBy('id');"],
  rb: ['Load all of them with one query before the loop, and look them up by key. For writes use `insert_all` or `upsert_all`.', 'by_id = Item.where(id: ids).index_by(&:id)']
};

export function queryInLoop(w: World): Finding[] {
  const out: Finding[] = [], seen = new Set<string>(), sinks = new Map<string, { f: Finding; others: string[] }>();
  for (const cls of w.program.classes) for (const m of cls.methods) for (const l of loopsOf(w, m)) {
    const inside = cls.bare.slice(l.from, l.to);
    if (l.real && w.lang !== 'rb' && /\b(?:return|break)\b/.test(inside)) continue; // a search stops early
    if (w.lang === 'rb' && /\b(?:break|return)\b/.test(inside)) continue;
    const hit = follow(w, m, l.from, l.to, [l.item], 0, new Set([m])); if (!hit) continue;
    const file = cls.file, line = lineAt(file.code, hit.at), loopLine = lineAt(file.code, l.at), key = `${file.path}:${line}`;
    if (seen.has(key) || w.program.aside(m, l.at) === 'cached' || w.program.aside(m, hit.at) === 'cached') continue; seen.add(key);
    const way = pathTo(w, m, l.at), hidden = hit.steps.length > 1, writes = WRITES.test(hit.db.what), last = hit.steps[hit.steps.length - 1];
    const trace: Step[] = [...way.steps, { label: `for each ${l.item} of ${short(l.source, 40)}`, file: file.path, line: loopLine }, ...hit.steps];
    const f: Finding = {
      ruleId: `${FRAMEWORK[w.lang]}/query-in-loop`, severity: way.onPath && !way.rare && !writes ? 'medium' : 'low', certainty: 'likely',
      title: hidden ? `One query per item, hidden in ${hit.steps[0].label.replace(/\(.*$/, '()')}` : `One query per item (${hit.db.what})`,
      file: file.path, line, symbol: m.name, trace,
      evidence: [{ file: file.path, line: loopLine, lines: snippet(file, loopLine), label: 'loop' }, { file: file.path, line, lines: snippet(file, line), label: hidden ? 'call for each item' : 'query for each item' }, ...(hidden ? hit.steps.slice(1).map(s => shown(w, s)) : [])],
      facts: [
        `The loop over \`${short(l.source, 60)}\` hands \`${l.item}\` to ${hidden ? `\`${hit.steps[0].label}\`, and it reaches the query \`${hit.db.what}\` in ${last.file}:${last.line}` : `the query \`${hit.db.what}\``}.`,
        'Each query starts after the previous one has returned, so the loop takes the number of items × one round trip to the database.', ...way.fact
      ],
      assumptions: ['The collection can hold many items.', ...(way.onPath ? [] : ['This code runs often. No request was found that leads to it.'])],
      impact: 'The time grows with the number of items, and a database connection is in use for all of it. Under load the connections run out, and requests queue.',
      fix: { summary: FIX[w.lang][0], code: FIX[w.lang][1] },
      check: 'Switch on the log of SQL statements and call this with 100 items: about 100 times the same statement confirms it.'
    };
    // several loops that end in the same hidden query are one problem with one fix
    const sink = hidden ? `${hit.steps[0].label}|${last.file}:${last.line}` : key, same = sinks.get(sink);
    if (!same) { sinks.set(sink, { f, others: [] }); out.push(f); continue; }
    const rank = { high: 2, medium: 1, low: 0 };
    if (rank[f.severity] > rank[same.f.severity]) { same.others.push(`${same.f.file}:${same.f.line}`); out[out.indexOf(same.f)] = f; same.f = f; } else same.others.push(key);
  }
  for (const { f, others } of sinks.values()) if (others.length) f.facts.push(`${others.length === 1 ? 'Another loop does' : `${others.length} other loops do`} the same: ${others.slice(0, 5).map(o => `\`${o}\``).join(', ')}${others.length > 5 ? ' and more' : ''}.`);
  return out;
}

/* ------------------------------------------------------------ relations that load themselves */

const EAGER = { php: /\b(?:with|load|loadMissing|withWhereHas)\s*\(/, rb: /\.(?:includes|preload|eager_load|strict_loading|with_\w+)\b/ } as const;

/** Where the list of a loop comes from: a chain that starts at a model, in the loop itself or assigned before it. */
function origin(w: World, m: Method, l: Loop): { model: string; chain: string; after: string } | null {
  const bare = m.cls.bare, code = m.cls.file.code;
  const start = (text: string, at: number): { model: string; chain: string } | null => {
    const s = w.lang === 'php' ? /^\s*\\?(?:\w+\\)*([A-Za-z_]\w*)::/.exec(text) : /^\s*(?:[A-Z]\w*::)*([A-Z]\w*)\./.exec(text);
    return s && w.models.has(s[1]) ? { model: s[1], chain: code.slice(at, at + text.length) } : null;
  };
  const inHead = bare.indexOf(l.source, l.at), from = inHead >= 0 && inHead < l.from ? inHead : bare.lastIndexOf(l.source, l.at);
  const direct = start(l.source, from); if (direct) return { ...direct, after: '' }; // from the code itself: in `bare` the names in quotes are blank
  const name = /^(\$\w+|@?\w+)$/.exec(l.source)?.[1]; if (!name) return null;
  const before = bare.slice(m.open, l.at), all = [...before.matchAll(new RegExp(`(?<![\\w.>])${esc(name)}\\s*=(?![=>])\\s*`, 'g'))];
  if (all.length !== 1) return null; // assigned twice: which one it is cannot be told
  const at = m.open + all[0].index! + all[0][0].length, end = w.lang === 'php' ? bare.indexOf(';', at) : rubyStatement(bare, at), s = start(bare.slice(at, end), at);
  return s ? { ...s, after: code.slice(end, l.at) } : null;
}
/** Ruby: a chain goes on while the next line starts with a dot. */
function rubyStatement(bare: string, at: number): number { let e = bare.indexOf('\n', at); while (e > 0 && /^\s*\./.test(bare.slice(e + 1, e + 200))) e = bare.indexOf('\n', e + 1); return e < 0 ? bare.length : e; }

export function lazyLoadInLoop(w: World): Finding[] {
  const out: Finding[] = [];
  if (w.lang === 'cs') return out; // Entity Framework loads nothing by itself unless told to
  const files = w.program.files;
  if (w.lang === 'php' && files.some(f => f.lang === 'php' && /automaticallyEagerLoadRelationships/.test(f.code))) return out;
  if (w.lang === 'java' && files.some(f => /default_batch_fetch_size/.test(f.content))) return out;
  const fetched = w.lang === 'java' ? files.filter(f => f.lang === 'java').map(f => (f.code.match(/join\s+fetch[^"]*|@(?:Named)?EntityGraph[\s\S]{0,200}|@BatchSize[\s\S]{0,160}|@Fetch\([\s\S]{0,160}/gi) ?? []).join(' ')).join(' ') : '';
  for (const cls of w.program.classes) for (const m of cls.methods) for (const l of loopsOf(w, m)) {
    let model: string, chain = '';
    if (w.lang === 'java') {
      const declared = l.type ? simpleType(l.type) : elementType(w.program.typeOf(m, l.source, l.at) ?? ''); if (!declared || !w.models.has(declared)) continue;
      // the list has to come from a repository in this method
      const from = new RegExp(`\\b${esc(l.source)}\\s*=\\s*([^;]*);`).exec(cls.bare.slice(m.open, l.at)), text = from?.[1] ?? l.source, c = w.program.callsOf(m).find(x => x.receiver && text.includes(`${x.receiver}.${x.name}`) && dbCall(w, m, x)); if (!c) continue;
      model = declared; chain = text;
    } else {
      const o = origin(w, m, l); if (!o) continue;
      model = o.model; chain = o.chain + o.after;
      if (/Scope|scoped/.test(chain) || fewItems(chain)) continue;
    }
    const known = w.models.get(model)!, inside = cls.bare.slice(l.from, l.to);
    for (const rel of known.relations.values()) {
      if (!rel.lazy) continue;
      const use = w.lang === 'java' ? new RegExp(`(?<![\\w.])${esc(l.item)}\\.get${rel.name[0].toUpperCase()}${rel.name.slice(1)}\\(\\)\\s*\\.(?!getId\\(\\))`) : w.lang === 'php' ? new RegExp(`${esc(l.item)}(?:\\?->|->)${rel.name}(?=\\s*(?:\\?->|->|\\)|,|;|\\sas\\b|\\s*\\?\\?))`) : new RegExp(`(?<![\\w.@])${esc(l.item)}&?\\.${rel.name}(?=\\s*(?:&?\\.(?!where|find|order|create|build|new|exists)\\w|\\)|,|$))`, 'm');
      const u = use.exec(inside); if (!u) continue;
      if (w.lang === 'java' ? new RegExp(`\\b${rel.name}\\b`).test(fetched) : EAGER[w.lang as 'php' | 'rb'].test(chain) && new RegExp(`\\b${rel.name}\\b|\\$\\w+|with_`).test((chain.match(w.lang === 'php' ? /(?:with|load|loadMissing|withWhereHas)\s*\([\s\S]*?\)\s*(?:->|;|$)/g : /\.(?:includes|preload|eager_load|strict_loading|with_)[\s\S]*/g) ?? []).join(' '))) continue;
      // a custom scope may load it: the chain has to consist of calls we know
      if (w.lang !== 'java' && [...chain.replace(/["'][^"']*["']/g, "''").matchAll(/(?:->|::|\.)([a-z]\w*[?!]?)/g)].some(x => !(w.lang === 'php' ? PHP_KNOWN : RB_KNOWN).test(x[1]))) continue;
      const file = cls.file, line = lineAt(file.code, l.from + u.index), loopLine = lineAt(file.code, l.at), way = pathTo(w, m), relation = `${model}.${rel.name}`;
      out.push({
        ruleId: `${w.lang === 'java' ? 'jpa' : FRAMEWORK[w.lang]}/lazy-load-in-loop`, severity: way.onPath && !way.rare ? 'medium' : 'low', certainty: 'likely',
        title: `${relation} is loaded again for every ${l.item.replace('$', '')}`, file: file.path, line, symbol: m.name,
        trace: [...way.steps, { label: `for each ${l.item} of ${short(l.source, 40)}`, file: file.path, line: loopLine }, { label: `reads ${relation}, which sends a query`, file: file.path, line }],
        evidence: [{ file: file.path, line: loopLine, lines: snippet(file, loopLine), label: 'loop' }, { file: file.path, line, lines: snippet(file, line), label: 'loads the relation' }, { file: known.cls.file.path, line: rel.line, lines: snippet(known.cls.file, rel.line), label: 'the relation' }],
        facts: [`\`${rel.name}\` is a relation of ${model} (${known.cls.file.path}:${rel.line}) that is loaded when it is read.`, `The list comes from \`${chain.replace(/\s+/g, ' ').trim().slice(0, 80)}\`, which does not load it.`, ...way.fact],
        assumptions: ['The list can hold many items.', ...(way.onPath ? [] : ['This code runs often. No request was found that leads to it.'])],
        impact: 'One query for the list, and then one more for every item in it. The time grows with the list, and a database connection is in use for all of it.',
        fix: w.lang === 'java' ? { summary: `Load it together with the list: a query with \`join fetch\`, or \`@EntityGraph\`.`, code: `@EntityGraph(attributePaths = "${rel.name}")\nList<${model}> findAll();` } : w.lang === 'php' ? { summary: `Load it together with the list.`, code: `${model}::with('${rel.name}')->…` } : { summary: 'Load it together with the list.', code: `${model}.includes(:${rel.name})` },
        check: 'Switch on the log of SQL statements and call this with 100 items: about 100 times the same statement confirms it.'
      });
      break;
    }
  }
  return out;
}

/** Calls of Eloquent and ActiveRecord that load no relations and add no conditions of their own. */
export const PHP_KNOWN = /^(?:query|where|whereIn|whereNotIn|whereNull|whereNotNull|whereBetween|whereDate|whereYear|whereMonth|whereKey|whereNot|orderBy|orderByDesc|latest|oldest|limit|take|skip|offset|forPage|select|addSelect|distinct|withTrashed|onlyTrashed|withoutTrashed|withCount|lockForUpdate|sharedLock|get|all|first|firstOrFail|firstWhere|find|findOrFail|findMany|count|exists|doesntExist|sum|avg|max|min|pluck|value|paginate|simplePaginate|cursorPaginate|cursor|sole|update|delete|toArray|id|user|input|now|subDays|subHours|subMinutes|addDays|format|with|load|loadMissing)$/;
export const RB_KNOWN = /^(?:where|find_by!?|find|order|reorder|limit|offset|select|distinct|pluck|pick|first!?|last!?|take|count|exists\?|ids|all|unscoped|find_each|find_in_batches|each|map|to_a|load|update_all|delete_all|destroy_all|sum|minimum|maximum|includes|preload|eager_load|now|ago|current|today|days?|hours?|minutes?|weeks?|months?|id|lock|readonly|size|any\?|empty\?|present\?|blank\?)$/;
