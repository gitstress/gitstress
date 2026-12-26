/**
 * Evidence-based scan: collects source files, runs the rules, returns findings
 * with proof plus the capacity inputs that bound concurrency.
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { findCapacityInputs } from './capacity';
import { coverageOf, unreadLanguage } from './coverage';
import { readWorlds } from './frameworks';
import { applyMigrationIndexes, isMigrationPath } from './migration_indexes';
import { parseDjango, parseDrizzle, parseSqlAlchemy } from './orm_schemas';
import { parseMongoose } from './mongoose';
import { parsePrismaSchema } from './prisma_schema';
import { sequentialDbAwaitInLoop } from './rules/await_in_loop';
import { RULES } from './rules/catalog';
import { nodeSyncCrypto, pythonBlockingInAsync } from './rules/event_loop_blocking';
import { goHttpClientNoTimeout, goHttpServerNoTimeouts, goResponseBodyNotClosed } from './rules/go_net';
import { goBlockingUnderLock, goSqlPoolDefaults } from './rules/go_sync';
import { goDefaultTransport } from './rules/go_transport';
import { nodeBlockingCallInHandler, nodeClientPerRequest } from './rules/node_request_path';
import { djangoUnindexedFilter, drizzleUnindexedFilter, sqlalchemyUnindexedFilter } from './rules/orm_unindexed';
import { mongooseUnindexedFilter, supabaseUnindexedFilter } from './rules/document_filters';
import { outgoingCalls } from './rules/outgoing_calls';
import { prismaUnindexedFilter } from './rules/prisma_unindexed';
import { gormUnindexedFilter, parseGorm, parseTypeOrm, typeormUnindexedFilter } from './rules/gorm_typeorm';
import { lazyLoadInLoop, queryInLoop } from './rules/query_flow';
import { unindexedFilters } from './rules/table_filters';
import { pythonRequestsNoTimeout } from './rules/py_requests';
import { isGoTestHelper, isNonServingPath, isTestPath, makeSourceFile, type SourceFile } from './source';
import { parseSupabaseSql, supabaseCoverage, usesSupabase } from './supabase';
import { fetchRepoTarball } from './tarball';
import type { Finding, ScanResult } from './types';

export { RULES };
export const VERSION = '0.15.0';

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'out', 'coverage', 'vendor', 'target',
  '__pycache__', '.venv', 'venv', 'env', 'site-packages', '.turbo', '.cache', '.svelte-kit', '.nuxt', 'third_party']);
const CODE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts|go|py|prisma|java|cs|php|rb)$/i;
const CONFIG_FILE = /(^|\/)(\.env\.example|\.env\.sample|docker-compose[^/]*\.ya?ml|compose[^/]*\.ya?ml|settings\.py|application[^/]*\.(?:ya?ml|properties)|config\/database\.yml)$|(?:changelog|liquibase)[^/]*\/.*\.(?:xml|ya?ml|json)$/i;
const MAX_BYTES = 512 * 1024;
/** One file may hold the whole database: a dump, or the migrations of years put together. */
const MAX_SQL_BYTES = 3 * 1024 * 1024;

export interface ScanOptions {
  /** Source files in languages no rule reads, by language; counted while collecting the files. */
  unreadFiles?: Map<string, number>;
  /** Fingerprints to hide (from a baseline file). */
  baseline?: Set<string>;
  /** Only run these rule ids. */
  rules?: string[];
}

export function fingerprint(f: Finding, file: SourceFile | undefined): string {
  const src = (file?.lines[f.line - 1] ?? '').trim().replace(/\s+/g, ' ');
  return crypto.createHash('sha1').update(`${f.ruleId}|${f.file}|${src}`).digest('hex').slice(0, 16);
}

/** `gitstress-ignore` on the finding's line or the line above (optionally `: rule-a, rule-b`). */
function isSuppressed(f: Finding, file: SourceFile | undefined): boolean {
  if (!file) return false;
  if (file.lines.slice(0, 5).some(l => /gitstress-ignore-file\b/.test(l))) return true;
  for (const l of [file.lines[f.line - 1], file.lines[f.line - 2]]) {
    const m = l?.match(/gitstress-ignore(?!-file)(?:\s*:\s*([\w/\-, ]+))?/);
    if (!m) continue;
    if (!m[1]) return true;
    if (m[1].split(',').map(s => s.trim()).includes(f.ruleId)) return true;
  }
  return false;
}

export function scanFiles(target: string, input: Array<{ path: string; content: string }>, opts: ScanOptions = {}): ScanResult {
  let skipped = 0;
  const files: SourceFile[] = [];
  for (const f of input) {
    const p = f.path.replace(/\\/g, '/');
    if (isTestPath(p) || /\.d\.ts$|\.min\.js$/.test(p) || isGoTestHelper(p, f.content)) { skipped++; continue; }
    files.push(makeSourceFile(p, f.content));
  }
  const byPath = new Map(files.map(f => [f.path, f]));

  const prisma = parsePrismaSchema(files);
  const drizzle = parseDrizzle(files);
  const django = parseDjango(files);
  const sqlalchemy = parseSqlAlchemy(files);
  const worlds = readWorlds(files), gorm = parseGorm(files), typeorm = parseTypeOrm(files), mongoose = parseMongoose(files);
  const supabase = usesSupabase(files) ? parseSupabaseSql(files) : null, asked = supabase && supabaseCoverage(files, supabase);
  applyMigrationIndexes(files, prisma, [drizzle, django, sqlalchemy]);

  const all: Finding[] = [
    ...prismaUnindexedFilter(files, prisma),
    ...drizzleUnindexedFilter(files, drizzle),
    ...djangoUnindexedFilter(files, django),
    ...sqlalchemyUnindexedFilter(files, sqlalchemy),
    ...(supabase ? supabaseUnindexedFilter(files, supabase) : []),
    ...mongooseUnindexedFilter(files, mongoose),
    ...sequentialDbAwaitInLoop(files, prisma, new Set(mongoose.keys()), !!supabase),
    ...nodeClientPerRequest(files),
    ...nodeBlockingCallInHandler(files),
    ...nodeSyncCrypto(files),
    ...goDefaultTransport(files),
    ...goHttpClientNoTimeout(files),
    ...goHttpServerNoTimeouts(files),
    ...goResponseBodyNotClosed(files),
    ...goBlockingUnderLock(files),
    ...goSqlPoolDefaults(files),
    ...pythonBlockingInAsync(files),
    ...pythonRequestsNoTimeout(files),
    ...gormUnindexedFilter(files, gorm),
    ...typeormUnindexedFilter(files, typeorm),
    ...worlds.flatMap(w => [...queryInLoop(w), ...lazyLoadInLoop(w), ...unindexedFilters(w), ...outgoingCalls(w)])
  ];

  let suppressed = 0;
  let nonServing = 0;
  let baselined = 0;
  const findings: Finding[] = [];
  const seen = new Set<string>();
  // Identical code lines in one file share a base fingerprint; the 2nd, 3rd… occurrence (by line)
  // gets a derived one so every finding has a unique, stable id.
  const occurrences = new Map<string, number>();
  all.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  for (const f of all) {
    if (opts.rules && !opts.rules.includes(f.ruleId)) continue;
    const file = byPath.get(f.file);
    const base = fingerprint(f, file);
    if (seen.has(`${base}:${f.line}`)) continue;
    seen.add(`${base}:${f.line}`);
    const k = occurrences.get(base) ?? 0;
    occurrences.set(base, k + 1);
    f.fingerprint = k === 0 ? base : crypto.createHash('sha1').update(`${base}#${k}`).digest('hex').slice(0, 16);
    if (isNonServingPath(f.file)) { nonServing++; continue; }
    if (isSuppressed(f, file)) { suppressed++; continue; }
    if (opts.baseline?.has(f.fingerprint)) { baselined++; continue; }
    findings.push(f);
  }
  const order = { high: 0, medium: 1, low: 2 } as const;
  findings.sort((a, b) => order[a.severity] - order[b.severity] || (a.certainty === 'proven' ? -1 : 1) - (b.certainty === 'proven' ? -1 : 1) || a.file.localeCompare(b.file) || a.line - b.line);

  const langs = new Set(files.map(f => f.lang));
  const read = [['ts', 'TypeScript/JavaScript'], ['go', 'Go'], ['py', 'Python'], ['java', 'Java'], ['cs', 'C#'], ['php', 'PHP'], ['rb', 'Ruby']].filter(([l]) => langs.has(l as SourceFile['lang'])).map(([, n]) => n);
  const schemas = [prisma && 'Prisma', drizzle.size && 'Drizzle', django.size && 'Django', sqlalchemy.size && 'SQLAlchemy', gorm.size && 'GORM', typeorm.size && 'TypeORM', [...mongoose.values()].filter(t => !t.unsure).length > mongoose.size / 2 && 'Mongoose', asked && asked.known > asked.lost && 'Supabase', ...worlds.map(w => [...w.models.values()].some(m => [...m.table.columns.values()].some(c => !c.indexed)) && { java: 'JPA', cs: 'EFCore', php: 'Laravel', rb: 'Rails' }[w.lang])].filter((s): s is string => Boolean(s));
  const coverage = coverageOf(files, schemas, opts.rules ?? RULES, opts.unreadFiles, asked);
  const limits = [
    'Static analysis cannot know table sizes, traffic, latency or deployed config. Findings say where the code will break, not how many users it takes. `gitstress measure` gives the real number.',
    `Languages covered: TypeScript/JavaScript, Go, Python, Java, C#, PHP, Ruby.${read.length ? ` Found here: ${read.join(', ')}.` : ''}`,
    schemas.length ? `Query-index rules ran against these schemas: ${schemas.join(', ')}.` : 'No schema of Prisma, Drizzle, Django, SQLAlchemy, GORM, TypeORM, Mongoose, Supabase, JPA, Entity Framework, Laravel or Rails found, so query-index rules did not run.',
    'Not yet covered: Sequelize and Knex models; queries written as raw SQL; SQLAlchemy and SQLModel columns inherited from a parent class; in TypeScript, Go and Python, calls across files (a helper in another file counts as off the request path); Rust, Kotlin, Elixir.'
  ];

  return {
    tool: 'gitstress',
    version: VERSION,
    target,
    scannedAt: new Date().toISOString(),
    filesScanned: files.length,
    filesSkipped: skipped,
    rules: opts.rules ?? RULES,
    findings,
    suppressed,
    coverage,
    nonServing,
    ...(opts.baseline ? { baselined } : {}),
    capacity: findCapacityInputs(files, prisma),
    limits
  };
}

/** Whether a repo-relative path is a file the scanner reads. */
export function shouldKeep(rel: string, size: number): boolean {
  if (size > (/\.sql$/i.test(rel) ? MAX_SQL_BYTES : MAX_BYTES)) return false;
  const parts = rel.split('/');
  for (const seg of parts.slice(0, -1)) {
    if (SKIP_DIRS.has(seg) || (seg.startsWith('.') && seg !== '.github')) return false;
  }
  // C# migrations repeat the whole model each time; the snapshot has the last one
  if (/\.Designer\.cs$|(^|\/)Migrations\/(?!.*ModelSnapshot\.cs$).*\.cs$/i.test(rel)) return false;
  return CODE_EXT.test(parts[parts.length - 1]) || CONFIG_FILE.test(rel) || (/\.sql$/i.test(rel) && (isMigrationPath(rel) || /(^|\/)(?:sql|db|database|schema|ddl|init|resources|supabase)\/|schema|ddl|init|create/i.test(rel)));
}

/** Counts the source files of other languages, outside of dependencies and tests. */
function noteUnread(rel: string, into: Map<string, number>) {
  const name = unreadLanguage(rel);
  if (name && !isTestPath(rel) && !rel.split('/').slice(0, -1).some(seg => SKIP_DIRS.has(seg) || seg.startsWith('.') || /^(?:tests?|specs?)$/i.test(seg))) into.set(name, (into.get(name) ?? 0) + 1);
}

export function collectDirectory(root: string, unreadFiles?: Map<string, number>): Array<{ path: string; content: string }> {
  const out: Array<{ path: string; content: string }> = [];
  const rootReal = fs.realpathSync(root);
  const walk = (dir: string, depth: number) => {
    if (depth > 20) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink()) continue;
      const rel = path.relative(rootReal, full).replace(/\\/g, '/');
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name) || (e.name.startsWith('.') && e.name !== '.github')) continue;
        walk(full, depth + 1);
        continue;
      }
      if (unreadFiles) noteUnread(rel, unreadFiles);
      try {
        if (!shouldKeep(rel, fs.statSync(full).size)) continue;
        out.push({ path: rel, content: fs.readFileSync(full, 'utf8') });
      } catch { /* unreadable: skip */ }
    }
  };
  walk(rootReal, 0);
  return out;
}

export function scanDirectory(dir: string, label = dir, opts: ScanOptions = {}): ScanResult {
  const unreadFiles = new Map<string, number>(), files = collectDirectory(dir, unreadFiles);
  return scanFiles(label, files, { ...opts, unreadFiles });
}

/** Download a GitHub repo archive (public, or private with a token) and scan all of it. */
export async function scanGitHubRepo(owner: string, repo: string, opts: { ref?: string; token?: string; timeoutMs?: number } & ScanOptions = {}): Promise<ScanResult> {
  const unreadFiles = new Map<string, number>();
  const archive = await fetchRepoTarball(owner, repo, { ref: opts.ref, token: opts.token, keep: (rel, size) => { noteUnread(rel, unreadFiles); return shouldKeep(rel, size); }, timeoutMs: opts.timeoutMs });
  const result = scanFiles(`${owner}/${repo}`, archive.files, { ...opts, unreadFiles });
  result.commit = archive.sha;
  result.repoUrl = `https://github.com/${owner}/${repo}`;
  return result;
}
