/**
 * Node.js rules that only fire on the request path (see context.ts for what counts).
 *
 * node/client-per-request
 *   A database / cache client is constructed inside a request handler: every request
 *   opens a new connection pool. Skipped when the construction is cached
 *   (`globalThis.x ??=`, `x ||=`, `if (!x) x = new …`).
 *
 * node/blocking-call-in-handler
 *   Synchronous file-system, child-process or compression calls inside a request
 *   handler, resolved through imports. They block the event loop for every request.
 */

import { enclosingFunction, lineAt, snippet, type SourceFile } from '../source';
import type { Finding } from '../types';
import { inRanges, jsRequestRanges } from './context';

interface ClientKind { re: RegExp; label: string; requires?: RegExp }

const CLIENTS: ClientKind[] = [
  { re: /\bnew\s+PrismaClient\s*\(/g, label: 'PrismaClient' },
  { re: /\bnew\s+(?:pg\.)?Pool\s*\(/g, label: 'pg Pool', requires: /from\s+['"]pg['"]|require\(\s*['"]pg['"]\s*\)/ },
  { re: /\b(?:mysql\.)?createPool\s*\(/g, label: 'mysql2 pool', requires: /['"]mysql2(\/promise)?['"]/ },
  { re: /\bnew\s+MongoClient\s*\(/g, label: 'MongoClient' },
  { re: /\bmongoose\.(?:connect|createConnection)\s*\(/g, label: 'mongoose connection' },
  { re: /\bnew\s+(?:Redis|IORedis)\s*\(/g, label: 'ioredis client', requires: /['"]ioredis['"]/ },
  { re: /\bcreateClient\s*\(/g, label: 'redis client', requires: /from\s+['"](redis|@redis\/client)['"]|require\(\s*['"]redis['"]\s*\)/ }
];

export function nodeClientPerRequest(files: SourceFile[]): Finding[] {
  const findings: Finding[] = [];
  for (const file of files) {
    if (file.lang !== 'ts') continue;
    const ranges = jsRequestRanges(file);
    if (!ranges.length) continue;
    const code = file.code;
    for (const kind of CLIENTS) {
      if (kind.requires && !kind.requires.test(code)) continue;
      for (const m of code.matchAll(kind.re)) {
        const at = m.index!;
        if (!inRanges(ranges, at)) continue;
        const line = lineAt(code, at);
        const text = file.lines[line - 1] ?? '';
        const above = file.lines.slice(Math.max(0, line - 4), line - 1).join('\n');
        // cached / singleton construction is fine
        if (/\?\?=|\|\|=|globalThis|global\.|\bcache/i.test(text) || /if\s*\(\s*!\s*[\w.$]+\s*\)/.test(above)) continue;
        findings.push({
          ruleId: 'node/client-per-request',
          severity: 'high',
          certainty: 'proven',
          title: `New ${kind.label} created on every request`,
          file: file.path,
          line,
          symbol: enclosingFunction(file, at),
          evidence: [{ file: file.path, line, lines: snippet(file, line, 1, 1), label: `${kind.label} constructed inside a request handler` }],
          facts: [
            `\`${text.trim().slice(0, 100)}\` runs inside a request handler, so it executes once per request.`,
            `Each ${kind.label} opens its own connection(s); they are not shared between requests.`
          ],
          assumptions: ['The handler is not running in a one-request-per-instance environment where the process is discarded after each request.'],
          impact: 'Every request pays for new connections and leaves them for the garbage collector. Under concurrency the database hits its connection limit and starts refusing clients.',
          fix: {
            summary: `Create the ${kind.label} once at module level and reuse it. In Next.js dev, cache it on globalThis so hot reload does not create more.`,
            code: kind.label === 'PrismaClient'
              ? "const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };\nexport const prisma = globalForPrisma.prisma ?? new PrismaClient();\nif (process.env.NODE_ENV !== 'production') globalForPrisma.prisma = prisma;"
              : undefined
          },
          check: 'Watch the database connection count (Postgres: `SELECT count(*) FROM pg_stat_activity;`) while sending requests: it grows with each request.'
        });
      }
    }
  }
  return findings;
}

const FS_SYNC = 'readFileSync|writeFileSync|appendFileSync|readdirSync|copyFileSync|cpSync|rmSync';
const CP_SYNC = 'execSync|execFileSync|spawnSync';
const ZLIB_SYNC = 'gzipSync|gunzipSync|deflateSync|inflateSync|brotliCompressSync|brotliDecompressSync';

export function nodeBlockingCallInHandler(files: SourceFile[]): Finding[] {
  const findings: Finding[] = [];
  for (const file of files) {
    if (file.lang !== 'ts') continue;
    const ranges = jsRequestRanges(file);
    if (!ranges.length) continue;
    const code = file.code;
    const patterns: Array<{ re: RegExp; kind: string }> = [];

    const modules: Array<{ mod: RegExp; fns: string; kind: string }> = [
      { mod: /^(?:node:)?fs(?:-extra)?$/, fns: FS_SYNC, kind: 'file system' },
      { mod: /^(?:node:)?child_process$/, fns: CP_SYNC, kind: 'child process' },
      { mod: /^(?:node:)?zlib$/, fns: ZLIB_SYNC, kind: 'compression' }
    ];
    for (const imp of code.matchAll(/import\s+(?:\*\s+as\s+)?(\w+)\s+from\s+['"]([^'"]+)['"]|(?:const|let|var)\s+(\w+)\s*=\s*require\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      const name = imp[1] || imp[3];
      const mod = imp[2] || imp[4];
      const spec = modules.find(x => x.mod.test(mod));
      if (spec) patterns.push({ re: new RegExp(`\\b${name}\\.(${spec.fns})\\s*\\(`, 'g'), kind: spec.kind });
    }
    for (const imp of code.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]|(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      const mod = imp[2] || imp[4];
      const spec = modules.find(x => x.mod.test(mod));
      if (!spec) continue;
      for (const raw of (imp[1] || imp[3]).split(',')) {
        const [orig, alias] = raw.trim().split(/\s+as\s+|\s*:\s*/).map(s => s.trim());
        if (orig && new RegExp(`^(${spec.fns})$`).test(orig)) patterns.push({ re: new RegExp(`(?<![.\\w$])${alias || orig}\\s*\\(`, 'g'), kind: spec.kind });
      }
    }

    const seen = new Set<number>();
    for (const { re, kind } of patterns) {
      for (const m of code.matchAll(re)) {
        if (!inRanges(ranges, m.index!)) continue;
        const line = lineAt(code, m.index!);
        if (seen.has(line)) continue;
        seen.add(line);
        const call = m[0].replace(/\s*\($/, '');
        findings.push({
          ruleId: 'node/blocking-call-in-handler',
          severity: kind === 'child process' ? 'high' : 'medium',
          certainty: 'proven',
          title: `${call}() blocks the event loop inside a request handler`,
          file: file.path,
          line,
          symbol: enclosingFunction(file, m.index!),
          evidence: [{ file: file.path, line, lines: snippet(file, line), label: `synchronous ${kind} call` }],
          facts: [
            `\`${(file.lines[line - 1] ?? '').trim().slice(0, 100)}\` runs inside a request handler.`,
            `${call}() is synchronous: the Node.js process serves no other request until it returns.`
          ],
          assumptions: ['The service runs as a long-lived Node.js process handling concurrent requests (not one request per serverless instance).'],
          impact: kind === 'child process'
            ? 'The whole process freezes for as long as the child runs, often hundreds of milliseconds or more, for every request that reaches this line.'
            : 'Each request adds its I/O time to every other in-flight request. Slow disks or large files turn this into a process-wide stall.',
          fix: {
            summary: kind === 'file system'
              ? 'Use the async API (`await fs.promises.readFile(...)`), or read the file once at startup if it does not change.'
              : kind === 'child process'
                ? 'Use the async API (`execFile` / `spawn` with promisify), or move the work to a job queue.'
                : 'Use the async zlib API or stream compression.'
          },
          check: 'Send a few concurrent requests to this route and compare p50 latency with one request alone: requests serialize behind the synchronous call.'
        });
      }
    }
  }
  return findings;
}
