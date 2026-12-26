/**
 * js/sequential-db-await-in-loop
 *
 * A `for` / `for…of` / `for await` loop whose body directly `await`s a database call.
 * (`while` loops are skipped: they are usually pagination or retry loops, one query per page.)
 * Each iteration waits for one round-trip before starting the next, so N items
 * cost N sequential queries inside one request.
 *
 * A call counts as a database call only when it is provably one:
 *  - `<x>.<prismaModel>.<method>(` where <prismaModel> exists in schema.prisma, or
 *  - `<x>.$queryRaw` / `$executeRaw`, or
 *  - `supabase.from('table').select(…)` and the other calls of its client, or
 *  - `<Model>.find(` and the like, where <Model> is a Mongoose model, or
 *  - `.query(` / `.execute(` on a receiver named pool/db/database/client/knex/sql/conn/connection/trx/tx (also `DB`, `Database`).
 * Awaits inside a nested function in the loop body are ignored (they are not sequential).
 */

import type { PrismaSchema } from '../prisma_schema';
import { enclosingFunction, lineAt, matchBracket, snippet, type SourceFile } from '../source';
import type { Finding } from '../types';
import { chainFrom } from '../supabase';
import { inRanges, jsRequestRanges } from './context';

const LOOP = /\b(for\s+await|for)\s*\(/g;
const PRISMA_METHODS = /^(find\w*|create\w*|update\w*|upsert|delete\w*|count|aggregate|groupBy)$/;
const MONGOOSE_METHODS = /^(?:find\w*|create|insertMany|update(?:One|Many)|delete(?:One|Many)|replaceOne|countDocuments|exists|aggregate|distinct)$/;
const SQL_RECEIVERS = /^(pool|db|DB|Db|database|Database|client|knex|sql|conn|connection|trx|tx|pgPool|pg)$/;

export function sequentialDbAwaitInLoop(files: SourceFile[], schema: PrismaSchema | null, mongoose: Set<string> = new Set(), supabase = false): Finding[] {
  const findings: Finding[] = [];

  for (const file of files) {
    if (file.lang !== 'ts') continue;
    const code = file.code;
    const reported = new Set<number>(); // nested loops: report each await once
    const requestRanges = jsRequestRanges(file);

    for (const m of code.matchAll(LOOP)) {
      const headOpen = (m.index ?? 0) + m[0].length - 1;
      const headClose = matchBracket(code, headOpen);
      if (headClose < 0) continue;
      // Batched loops already do one query per batch: `i += BATCH_SIZE`, `for (const chunk of chunks)`.
      const header = code.slice(headOpen + 1, headClose);
      if (/\+=\s*(?!1\b)[\w.]+/.test(header) || /^\s*(?:const|let|var)\s+(batch|chunk|page|group|slice)\w*\b/i.test(header)) continue;
      const bodyOpen = code.slice(headClose + 1).search(/\S/) + headClose + 1;
      if (code[bodyOpen] !== '{') continue;
      const bodyClose = matchBracket(code, bodyOpen);
      if (bodyClose < 0) continue;

      const hit = firstDirectDbAwait(code, bodyOpen + 1, bodyClose, schema, mongoose, supabase);
      if (!hit) continue;
      // Search loops (`return`/`break` in the body) usually stop after a few items.
      if (/\b(return|break)\b/.test(hit.visible)) continue;
      // The query must depend on the loop item; a loop-invariant query is not one-query-per-item.
      const vars = loopVariables(header);
      if (vars.length && !vars.some(v => mentions(hit.args, v))) continue;

      if (reported.has(hit.offset)) continue;
      reported.add(hit.offset);
      const loopLine = lineAt(code, m.index ?? 0);
      const awaitLine = lineAt(code, hit.offset);
      const head = code.slice(headOpen + 1, headClose).replace(/\s+/g, ' ').trim();
      findings.push({
        ruleId: 'js/sequential-db-await-in-loop',
        severity: inRanges(requestRanges, hit.offset) ? 'medium' : 'low',
        certainty: 'likely',
        title: `Database call awaited once per loop iteration (${hit.call})`,
        file: file.path,
        line: awaitLine,
        symbol: enclosingFunction(file, m.index ?? 0),
        evidence: [
          { file: file.path, line: loopLine, lines: snippet(file, loopLine), label: 'loop' },
          { file: file.path, line: awaitLine, lines: snippet(file, awaitLine), label: 'await inside loop' }
        ],
        facts: [
          `The loop \`${m[1]} (${head.slice(0, 60)})\` awaits \`${hit.call}\` on every iteration.`,
          'Each query starts only after the previous one returns, so the loop takes N × (query round-trip time).'
        ],
        assumptions: [
          'The loop runs over a runtime-sized collection (not a short fixed list).',
          'This code runs inside a request or job where its latency matters.'
        ],
        impact: 'Latency grows linearly with the item count. The request holds its worker, and in a transaction its pool connection, for the whole loop.',
        fix: {
          summary: 'Fetch all rows in one query (`where: { id: { in: ids } }` / `WHERE id = ANY($1)`) or batch with a DataLoader. If the writes must be separate, use `createMany`/`updateMany` or one transaction with bounded concurrency.',
        },
        check: 'Log queries (Prisma: `log: ["query"]`) and call this path with 100 items: one query per item confirms it.'
      });
    }
  }
  return findings;
}

function firstDirectDbAwait(code: string, from: number, to: number, schema: PrismaSchema | null, mongoose: Set<string>, supabase: boolean): { offset: number; call: string; visible: string; args: string } | null {
  // Blank out nested function bodies so their awaits are not counted.
  const body = code.slice(from, to).split('');
  const nested = /(\bfunction\b[^{]*|=>\s*)\{/g;
  const text = code.slice(from, to);
  for (const n of text.matchAll(nested)) {
    const open = (n.index ?? 0) + n[0].length - 1;
    const close = matchBracket(text, open);
    if (close < 0) continue;
    for (let k = open; k <= close; k++) if (body[k] !== '\n') body[k] = ' ';
  }
  const visible = body.join('');

  // `(` for calls, a backtick for tagged templates such as prisma.$queryRaw`…`
  for (const a of visible.matchAll(/\bawait\s+([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*[(`]/g)) {
    const chain = a[1].replace(/\s+/g, '').split('.');
    const opener = from + (a.index ?? 0) + a[0].length - 1, last = chain[chain.length - 1];
    if (supabase && chain.length >= 2 && (last === 'from' || last === 'rpc') && code[opener] === '(') {
      const close = matchBracket(code, opener), next = close > 0 ? chainFrom(code, close + 1) : null;
      if (last === 'rpc' ? /^\(\s*['"`]/.test(code.slice(opener, opener + 20)) : /^(?:select|insert|update|upsert|delete)$/.test(next?.calls[0]?.name ?? '')) return { offset: from + (a.index ?? 0), call: `${chain.join('.')}()${last === 'from' ? `.${next!.calls[0].name}()` : ''}`, visible, args: code.slice(opener, Math.max(next!.end, close + 1)) };
      continue;
    }
    if (!isDbCall(chain, schema) && !(chain.length === 2 && mongoose.has(chain[0]) && MONGOOSE_METHODS.test(last))) continue;
    const closer = code[opener] === '`' ? code.indexOf('`', opener + 1) : matchBracket(code, opener);
    return { offset: from + (a.index ?? 0), call: `${chain.join('.')}()`, visible, args: closer > opener ? code.slice(opener, closer + 1) : '' };
  }
  return null;
}

function isDbCall(chain: string[], schema: PrismaSchema | null): boolean {
  const last = chain[chain.length - 1];
  if (chain.length >= 2 && /^\$(queryRaw|executeRaw|queryRawUnsafe|executeRawUnsafe)$/.test(last)) return true;
  if (chain.length >= 3 && schema?.models.has(chain[chain.length - 2]) && PRISMA_METHODS.test(last)) return true;
  if (chain.length >= 2 && (last === 'query' || last === 'execute') && SQL_RECEIVERS.test(chain[chain.length - 2])) return true;
  return false;
}

/** Whether `text` uses identifier `name` (not as a property, not as part of a longer name). */
function mentions(text: string, name: string): boolean {
  const escaped = name.replace(/\$/g, '\\$');
  return new RegExp(`(?<![\\w$.])${escaped}(?![\\w$])`).test(text);
}

/** Names bound by a loop header: `const x of`, destructuring `{ a, b: c }` / `[a, b]`, or `let i = 0`. */
function loopVariables(header: string): string[] {
  const ofIn = header.match(/^\s*(?:const|let|var)\s+([\s\S]+?)\s+(?:of|in)\s/);
  const binding = ofIn ? ofIn[1] : header.match(/^\s*(?:let|var)\s+([A-Za-z_$][\w$]*)\s*=/)?.[1];
  if (!binding) return [];
  if (/^[A-Za-z_$][\w$]*$/.test(binding.trim())) return [binding.trim()];
  // destructuring: take the local names (after `:` when renamed), skip defaults
  return [...binding.replace(/=[^,}\]]+/g, '').matchAll(/(?:^|[{[,:]\s*)([A-Za-z_$][\w$]*)\s*(?=[,}\]]|$)/g)].map(m => m[1]);
}
