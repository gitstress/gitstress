/**
 * Gauntlet harness: runs the real analyzer on real repository snapshots and
 * scores its output against each phase manifest.
 *
 * For every repository in a manifest the harness:
 *   1. loads the frozen snapshot of files the product's GitHub fetcher selects,
 *   2. runs `analyzeVirtualFiles` exactly as the product does (real owner/name),
 *   3. runs it again "blind" (owner/name anonymised) to expose slug special-cases,
 *   4. scores the report.
 *
 * Detect phases (web runtimes) — a repo PASSES when:
 *   - scope:   the analyzer does not refuse it,
 *   - runtime: report.runtime matches the phase runtime (skipped when the
 *              engine has no runtime for the language, e.g. PHP),
 *   - culprit: at least half of the distinctive tokens of
 *              `expectedCulpritSymbol` appear in the reported culprit symbol/file.
 * The predicted ceiling is reported next to the manifest value but not gated:
 * the manifest numbers are themselves model outputs, not measurements.
 *
 * Refuse phases — a repo PASSES when the analyzer refuses it with the expected
 * workloadClass and refusalType and reports no concurrency number.
 *
 * The phase gate is the manifest's `targetThreshold` applied to the pass rate.
 */

import fs from 'fs';
import type { GitStressReport, WorkloadRuntime } from '../../src/core/types';
import { loadSnapshot, type RepoSnapshot } from './snapshots';

export type AnalyzeFn = (
  files: Array<{ path: string; content: string }>,
  repoInfo: Record<string, unknown>
) => GitStressReport;

export interface PhaseConfig {
  title: string;
  manifestPath: string;
  mode: 'detect' | 'refuse';
  /** Runtime every repo in this phase should classify as; null = not checkable. */
  expectedRuntime?: WorkloadRuntime | null;
}

interface RepoResult {
  slug: string;
  status: 'PASS' | 'FAIL' | 'MISSING';
  expected: string;
  got: string;
  checks: Record<string, boolean | null>;
  blindPass: boolean | null;
  note: string;
}

const STOP_TOKENS = new Set([
  'get', 'set', 'find', 'create', 'read', 'update', 'delete', 'the', 'and', 'for',
  'new', 'all', 'many', 'one', 'database', 'handler', 'service', 'func', 'main'
]);

export function symbolTokens(symbol: string): string[] {
  return Array.from(new Set(
    symbol
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .split(/[^A-Za-z0-9]+/)
      .map(t => t.toLowerCase())
      .filter(t => t.length >= 3 && !STOP_TOKENS.has(t))
  ));
}

export function culpritMatches(expectedSymbol: string, report: GitStressReport): boolean {
  const tokens = symbolTokens(expectedSymbol);
  if (tokens.length === 0) return false;
  const haystack = `${report.culprit?.symbol || ''} ${report.culprit?.file || ''}`.toLowerCase();
  const hits = tokens.filter(t => haystack.includes(t)).length;
  return hits >= Math.ceil(tokens.length / 2);
}

/** Whether the expected symbol's final identifier occurs anywhere in the fetched files. */
function expectationGrounded(expectedSymbol: string, snap: RepoSnapshot): boolean {
  const last = expectedSymbol.split(/[.:#/]+/).filter(Boolean).pop() || expectedSymbol;
  const needle = last.replace(/\(.*$/, '').toLowerCase();
  if (needle.length < 3) return false;
  return snap.files.some(f => f.content.toLowerCase().includes(needle) || f.path.toLowerCase().includes(needle));
}

function analyzeSnapshot(analyze: AnalyzeFn, snap: RepoSnapshot, blind: boolean): GitStressReport {
  return analyze(snap.files, {
    name: blind ? 'repo' : snap.repo,
    owner: blind ? 'anon' : snap.owner,
    url: blind ? '' : snap.url,
    description: snap.description,
    language: snap.language
  });
}

function scoreDetect(cfg: PhaseConfig, entry: any, report: GitStressReport) {
  const scope = report.isRefusal !== true;
  const runtime = cfg.expectedRuntime ? report.runtime === cfg.expectedRuntime : null;
  const culprit = scope && culpritMatches(entry.expectedCulpritSymbol, report);
  const pass = scope && runtime !== false && culprit;
  return { pass, checks: { scope, runtime, culprit } };
}

function scoreRefuse(entry: any, report: GitStressReport) {
  const refused = report.isRefusal === true;
  const klass = report.workloadClass === entry.workloadClass;
  const type = report.refusalType === entry.refusalType;
  const zeroN = (report.culprit?.failsAtNum ?? 0) === 0;
  const pass = refused && klass && type && zeroN;
  return { pass, checks: { refused, class: klass, type, zeroN } };
}

function describe(report: GitStressReport): string {
  if (report.isRefusal) return `REFUSED ${report.workloadClass}/${report.refusalType}`;
  return `${report.culprit?.symbol || '?'} @ ${report.culprit?.failsAtNum ?? '?'}`;
}

const pad = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s.padEnd(n));
const mark = (v: boolean | null) => (v === null ? ' – ' : v ? ' ✔ ' : ' ✖ ');
const color = (s: string, ok: boolean) => `\x1b[${ok ? 32 : 31}m${s}\x1b[0m`;

export function runPhase(cfg: PhaseConfig, analyze: AnalyzeFn): number {
  const manifest = JSON.parse(fs.readFileSync(cfg.manifestPath, 'utf8'));
  const entries: any[] = manifest.repositories;
  const threshold: number = manifest.targetThreshold ?? 1;
  const results: RepoResult[] = [];

  console.log(`\n\x1b[1;36m${cfg.title}\x1b[0m — real analyzer on ${entries.length} repository snapshots`);

  for (const entry of entries) {
    const slug = `${entry.owner}/${entry.repo}`;
    const snap = loadSnapshot(entry.owner, entry.repo);
    const expected = cfg.mode === 'detect'
      ? `${entry.expectedCulpritSymbol} @ ${entry.expectedFailConcurrency}`
      : `REFUSE ${entry.workloadClass}/${entry.refusalType}`;

    if (!snap) {
      results.push({ slug, status: 'MISSING', expected, got: '(no snapshot)', checks: {}, blindPass: null, note: '' });
      continue;
    }

    const report = analyzeSnapshot(analyze, snap, false);
    const blind = analyzeSnapshot(analyze, snap, true);
    const scored = cfg.mode === 'detect' ? scoreDetect(cfg, entry, report) : scoreRefuse(entry, report);
    const blindScored = cfg.mode === 'detect' ? scoreDetect(cfg, entry, blind) : scoreRefuse(entry, blind);

    let note = '';
    if (cfg.mode === 'detect' && !expectationGrounded(entry.expectedCulpritSymbol, snap)) {
      note = 'expected symbol not in fetched files';
    }
    if (cfg.mode === 'detect' && !cfg.expectedRuntime) note = [note, 'runtime unchecked'].filter(Boolean).join('; ');

    results.push({
      slug,
      status: scored.pass ? 'PASS' : 'FAIL',
      expected,
      got: describe(report),
      checks: scored.checks,
      blindPass: blindScored.pass,
      note
    });
  }

  const checkNames = Object.keys(results.find(r => Object.keys(r.checks).length)?.checks || {});
  console.log(
    `${pad('REPOSITORY', 34)} ${pad('EXPECTED', 34)} ${pad('ANALYZER REPORTED', 44)} ` +
    checkNames.map(c => pad(c.toUpperCase(), 8)).join('') + `${pad('BLIND', 7)}STATUS`
  );
  for (const r of results) {
    const checks = checkNames.map(c => pad(r.status === 'MISSING' ? ' · ' : mark(r.checks[c] ?? null), 8)).join('');
    const blind = r.blindPass === null ? ' · ' : mark(r.blindPass);
    const status = r.status === 'MISSING' ? '\x1b[33mMISSING\x1b[0m' : color(r.status, r.status === 'PASS');
    console.log(`${pad(r.slug, 34)} ${pad(r.expected, 34)} ${pad(r.got, 44)} ${checks}${pad(blind, 7)}${status}${r.note ? `  (${r.note})` : ''}`);
  }

  const total = results.length;
  const passed = results.filter(r => r.status === 'PASS').length;
  const missing = results.filter(r => r.status === 'MISSING').length;
  const blindPassed = results.filter(r => r.blindPass).length;
  const ungrounded = results.filter(r => r.note.includes('not in fetched')).length;
  const rate = total ? passed / total : 0;
  const ok = rate >= threshold && missing === 0;

  console.log(`\nScore: ${color(`${passed}/${total}`, ok)} (${Math.round(rate * 100)}%) · gate ${Math.round(threshold * 100)}%` +
    ` · blind (owner/name hidden): ${blindPassed}/${total}` +
    (cfg.mode === 'detect' ? ` · expected symbol absent from fetched files: ${ungrounded}/${total}` : ''));
  if (missing) {
    console.log(`\x1b[33m${missing} snapshot(s) missing — run \`npm run gauntlet:snapshot\` (needs network + GITHUB_TOKEN).\x1b[0m`);
  }
  console.log(ok ? color('✔ PHASE PASSED', true) : color('✖ PHASE FAILED', false));
  return ok ? 0 : 1;
}
