/**
 * Capacity inputs: pool sizes that bound concurrency, read from the repo.
 *
 * These are inputs, not predictions. A pool of K connections where each request
 * holds one for S seconds caps throughput at K / S requests per second
 * (Little's Law). K can be read from code; S cannot. It depends on data and
 * hardware, so it must be measured (`gitstress measure`).
 */

import type { PrismaSchema } from './prisma_schema';
import { lineAt, matchBracket, objectKeys, type SourceFile } from './source';
import type { CapacityInput } from './types';

export function findCapacityInputs(files: SourceFile[], prisma: PrismaSchema | null): CapacityInput[] {
  const out: CapacityInput[] = [];

  // Prisma connection pool
  if (prisma && prisma.provider && prisma.provider !== 'sqlite' && prisma.provider !== 'mongodb') {
    let found = false;
    for (const f of files) {
      for (const m of f.content.matchAll(/connection_limit=(\d+)/g)) {
        found = true;
        out.push({ kind: 'db-pool', name: 'Prisma connection_limit', value: Number(m[1]), source: 'configured', file: f.path, line: lineAt(f.content, m.index ?? 0), note: 'Per Prisma Client instance (per process / serverless instance).' });
      }
    }
    if (!found) {
      out.push({ kind: 'db-pool', name: 'Prisma connection pool', value: null, source: 'default', note: 'No connection_limit found in the repo: Prisma defaults to (physical CPUs × 2) + 1 per process. Check the deployed DATABASE_URL.' });
    }
  }

  for (const f of files) {
    const code = f.code;
    // node-postgres
    if (f.lang === 'ts' && /from\s+['"]pg['"]|require\(\s*['"]pg['"]\s*\)/.test(code)) {
      for (const m of code.matchAll(/new\s+(?:pg\.)?Pool\s*\(/g)) {
        const open = (m.index ?? 0) + m[0].length - 1;
        const argOpen = code.slice(open + 1).search(/\S/) + open + 1;
        const line = lineAt(code, m.index ?? 0);
        let max: number | null = null;
        let provable = code[argOpen] === ')' ;
        if (code[argOpen] === '{') {
          const keys = objectKeys(code, argOpen);
          const mk = keys?.find(k => k.key === 'max');
          if (keys) provable = true;
          if (mk && mk.valueStart > 0) {
            const v = code.slice(mk.valueStart).match(/^\s*(\d+)/);
            if (v) max = Number(v[1]); else provable = false;
          }
        }
        if (!provable) continue;
        out.push(max !== null
          ? { kind: 'db-pool', name: 'pg Pool max', value: max, source: 'configured', file: f.path, line, note: 'node-postgres pool size per process.' }
          : { kind: 'db-pool', name: 'pg Pool max', value: 10, source: 'default', file: f.path, line, note: 'No `max` set: node-postgres defaults to 10 connections per process.' });
      }
    }
    // SQLAlchemy
    if (f.lang === 'py') {
      for (const m of code.matchAll(/\bcreate_(?:async_)?engine\s*\(/g)) {
        const open = (m.index ?? 0) + m[0].length - 1;
        const close = matchBracket(code, open);
        if (close < 0) continue;
        const args = code.slice(open, close);
        if (/poolclass\s*=\s*NullPool/.test(args)) continue;
        const line = lineAt(code, m.index ?? 0);
        const size = args.match(/pool_size\s*=\s*(\d+)/);
        const overflow = args.match(/max_overflow\s*=\s*(\d+)/);
        const k = (size ? Number(size[1]) : 5) + (overflow ? Number(overflow[1]) : 10);
        out.push({
          kind: 'db-pool', name: 'SQLAlchemy pool_size + max_overflow', value: k,
          source: size || overflow ? 'configured' : 'default', file: f.path, line,
          note: `pool_size=${size ? size[1] : '5 (default)'}, max_overflow=${overflow ? overflow[1] : '10 (default)'} per process.`
        });
      }
    }
    // Go database/sql
    if (f.lang === 'go') {
      for (const m of code.matchAll(/\.SetMaxOpenConns\s*\(\s*(\d+)\s*\)/g)) {
        out.push({ kind: 'db-pool', name: 'database/sql MaxOpenConns', value: Number(m[1]), source: 'configured', file: f.path, line: lineAt(code, m.index ?? 0), note: 'Per *sql.DB.' });
      }
    }
  }

  const goOpens = files.filter(f => f.lang === 'go' && /\bsql\.Open\s*\(/.test(f.code));
  if (goOpens.length && !files.some(f => f.lang === 'go' && /SetMaxOpenConns/.test(f.code))) {
    const f = goOpens[0];
    out.push({ kind: 'db-pool', name: 'database/sql MaxOpenConns', value: null, source: 'default', file: f.path, line: lineAt(f.code, f.code.search(/\bsql\.Open\s*\(/)), note: 'Not set: unlimited. The database max_connections (Postgres default 100) becomes the real limit and fails with errors instead of queuing.' });
  }
  return out;
}
