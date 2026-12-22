/**
 * Calls that block a single-threaded event loop. While one runs, the process
 * serves no other request — a proven property of the call, not a heuristic.
 *
 * node/sync-crypto     bcrypt/bcryptjs *Sync, crypto.pbkdf2Sync / scryptSync (resolved through imports)
 * python/blocking-in-async   requests.*, time.sleep, urlopen, subprocess.run… directly inside `async def`
 *
 * Scripts, seeds and migrations are skipped: they do not serve concurrent traffic.
 */

import { enclosingFunction, lineAt, snippet, type SourceFile } from '../source';
import type { Finding } from '../types';

const NON_SERVING = /(^|\/)(scripts?|seeds?|migrations?|bin|tools|cli)\/|(^|\/)seed\.[jt]s$/i;
const REQUEST_PATH = /(^|\/)(api|routes?|handlers?|controllers?|server|app|pages\/api|middleware)(\/|\.)/i;

export function nodeSyncCrypto(files: SourceFile[]): Finding[] {
  const findings: Finding[] = [];
  for (const file of files) {
    if (file.lang !== 'ts' || NON_SERVING.test(file.path)) continue;
    const code = file.code;
    const patterns: Array<{ re: RegExp; lib: string }> = [];

    // bcrypt / bcryptjs: default, namespace and require bindings
    for (const m of code.matchAll(/import\s+(?:\*\s+as\s+)?(\w+)\s+from\s+['"](bcrypt|bcryptjs)['"]|(?:const|let|var)\s+(\w+)\s*=\s*require\(\s*['"](bcrypt|bcryptjs)['"]\s*\)/g)) {
      const name = m[1] || m[3];
      patterns.push({ re: new RegExp(`\\b${name}\\.(hashSync|compareSync|genSaltSync)\\s*\\(`, 'g'), lib: m[2] || m[4] });
    }
    // named imports: bcrypt *Sync and crypto pbkdf2Sync/scryptSync
    for (const m of code.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"](bcrypt|bcryptjs|crypto|node:crypto)['"]|(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\(\s*['"](bcrypt|bcryptjs|crypto|node:crypto)['"]\s*\)/g)) {
      const lib = m[2] || m[4];
      const names = (m[1] || m[3]).split(',').map(s => s.trim().split(/\s+as\s+|\s*:\s*/).pop()!.trim()).filter(Boolean);
      const wanted = lib.includes('crypto') ? ['pbkdf2Sync', 'scryptSync'] : ['hashSync', 'compareSync', 'genSaltSync'];
      const imported = (m[1] || m[3]).split(',').map(s => s.trim());
      imported.forEach((spec, idx) => {
        const original = spec.split(/\s+as\s+|\s*:\s*/)[0].trim();
        if (wanted.includes(original)) patterns.push({ re: new RegExp(`(?<![.\\w])${names[idx]}\\s*\\(`, 'g'), lib });
      });
    }
    // crypto namespace: import crypto from 'crypto' / require('crypto') / import * as crypto
    for (const m of code.matchAll(/import\s+(?:\*\s+as\s+)?(\w+)\s+from\s+['"](?:node:)?crypto['"]|(?:const|let|var)\s+(\w+)\s*=\s*require\(\s*['"](?:node:)?crypto['"]\s*\)/g)) {
      patterns.push({ re: new RegExp(`\\b${m[1] || m[2]}\\.(pbkdf2Sync|scryptSync)\\s*\\(`, 'g'), lib: 'crypto' });
    }

    const seen = new Set<number>();
    for (const { re, lib } of patterns) {
      for (const hit of code.matchAll(re)) {
        const line = lineAt(code, hit.index ?? 0);
        if (seen.has(line)) continue;
        seen.add(line);
        const call = hit[0].replace(/\s*\($/, '');
        const onRequestPath = REQUEST_PATH.test(file.path);
        findings.push({
          ruleId: 'node/sync-crypto',
          severity: onRequestPath ? 'high' : 'medium',
          certainty: 'proven',
          title: `${call}() blocks the Node.js event loop`,
          file: file.path,
          line,
          symbol: enclosingFunction(file, hit.index ?? 0),
          evidence: [{ file: file.path, line, lines: snippet(file, line), label: `${lib} synchronous call` }],
          facts: [
            `${file.path}:${line} calls ${call}() from ${lib}, which runs on the main thread.`,
            'While it runs, this Node.js process handles no other request.'
          ],
          assumptions: [
            'The call is reachable from request handling (e.g. login or signup), not only from a one-off script.',
            'Work factor is typical (bcrypt cost 10–12 ≈ 50–300 ms per call on one core).'
          ],
          impact: 'Throughput of the whole process is capped at roughly 1 ÷ (time per hash) for these requests, and every other request waits behind them.',
          fix: {
            summary: 'Use the async API. It runs on the libuv threadpool (4 threads by default; raise UV_THREADPOOL_SIZE if hashing is hot).',
            code: lib.includes('crypto')
              ? `const key = await promisify(crypto.${call.includes('scrypt') ? 'scrypt' : 'pbkdf2'})(/* same args */);`
              : `const ok = await bcrypt.${call.split('.').pop()!.replace('Sync', '')}(/* same args */);`
          },
          check: 'Run `node --cpu-prof` under load, or measure: concurrent requests to this endpoint serialize (throughput flat while concurrency rises).'
        });
      }
    }
  }
  return findings;
}

const PY_BLOCKING: Array<{ re: RegExp; label: string; fix: string }> = [
  { re: /\brequests\.(get|post|put|patch|delete|head|request)\s*\(/, label: 'requests (synchronous HTTP)', fix: 'Use httpx.AsyncClient / aiohttp, or `await asyncio.to_thread(requests.get, ...)`.' },
  { re: /\btime\.sleep\s*\(/, label: 'time.sleep', fix: 'Use `await asyncio.sleep(...)`.' },
  { re: /\burllib\.request\.urlopen\s*\(/, label: 'urllib urlopen', fix: 'Use an async HTTP client (httpx.AsyncClient / aiohttp).' },
  { re: /\bsubprocess\.(run|call|check_call|check_output)\s*\(/, label: 'subprocess (waits for child)', fix: 'Use `await asyncio.create_subprocess_exec(...)`.' },
  { re: /\bpsycopg2\.connect\s*\(/, label: 'psycopg2 (synchronous driver)', fix: 'Use asyncpg / psycopg 3 async, or a sync `def` endpoint (run in a threadpool by FastAPI).' }
];

export function pythonBlockingInAsync(files: SourceFile[]): Finding[] {
  const findings: Finding[] = [];
  for (const file of files) {
    if (file.lang !== 'py' || NON_SERVING.test(file.path)) continue;
    const lines = file.code.split('\n');
    const reported = new Set<number>();

    for (let i = 0; i < lines.length; i++) {
      const def = lines[i].match(/^(\s*)async\s+def\s+(\w+)/);
      if (!def) continue;
      const indent = def[1].length;
      let skipIndent: number | null = null; // inside a nested sync def/lambda block

      for (let j = i + 1; j < lines.length; j++) {
        const text = lines[j];
        if (!text.trim()) continue;
        const ind = text.length - text.trimStart().length;
        if (ind <= indent) break;
        if (skipIndent !== null) {
          if (ind > skipIndent) continue;
          skipIndent = null;
        }
        if (/^\s*def\s+\w+/.test(text)) { skipIndent = ind; continue; }
        if (/^\s*async\s+def\s+/.test(text)) break; // nested async def gets its own pass

        for (const b of PY_BLOCKING) {
          if (!b.re.test(text) || reported.has(j)) continue;
          if (/\bawait\s+asyncio\.to_thread|run_in_executor/.test(text)) continue;
          reported.add(j);
          const line = j + 1;
          findings.push({
            ruleId: 'python/blocking-in-async',
            severity: 'high',
            certainty: 'proven',
            title: `${b.label} inside async def ${def[2]}() blocks the event loop`,
            file: file.path,
            line,
            symbol: def[2],
            evidence: [
              { file: file.path, line: i + 1, lines: snippet(file, i + 1), label: 'async function' },
              { file: file.path, line, lines: snippet(file, line), label: b.label }
            ],
            facts: [
              `\`${text.trim().slice(0, 100)}\` runs directly inside \`async def ${def[2]}\`.`,
              'It is a blocking call: the asyncio event loop cannot run any other task until it returns.'
            ],
            assumptions: ['This coroutine runs on a shared event loop serving concurrent requests (FastAPI/Starlette/aiohttp).'],
            impact: 'Every request on this worker stalls for the duration of the call, so one slow upstream or sleep freezes the whole worker.',
            fix: { summary: b.fix },
            check: 'Run with `PYTHONASYNCIODEBUG=1` (asyncio debug mode): it logs "Executing <Task …> took N seconds" for this call.'
          });
        }
      }
    }
  }
  return findings;
}
