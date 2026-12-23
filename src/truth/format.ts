import { unread } from './format_brief';
import type { MeasureResult, Stage } from './measure';
import type { Finding, ScanResult } from './types';

const tty = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code: string, s: string) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
const bold = (s: string) => c('1', s);
const dim = (s: string) => c('90', s);
const sev = (f: Finding) => f.severity === 'high' ? c('1;31', 'HIGH  ') : f.severity === 'medium' ? c('1;33', 'MEDIUM') : c('36', 'LOW   ');

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function renderScan(r: ScanResult): string {
  const out: string[] = [];
  const since = r.changedSince;
  out.push('');
  out.push(since
    ? `${bold('gitstress scan')} ${r.target}  ${dim(since.commit ? `changes since ${since.ref} (${since.commit.slice(0, 7)}) · ${plural(since.files, 'changed source file')}` : 'no commits yet, so everything counts as new')}`
    : `${bold('gitstress scan')} ${r.target}  ${dim(`${r.filesScanned} files · ${r.filesSkipped} test files skipped · ${r.rules.length} rules`)}`);
  out.push('');

  if (!r.findings.length && since) {
    out.push(c('32', since.files ? 'This change adds no findings.' : 'No source files changed.'));
  } else if (!r.findings.length && (r.coverage.mostlyUnread || !r.filesScanned)) {
    out.push(c('33', 'Cannot judge this project: most of its code is in a language that no rule reads.'));
  } else if (!r.findings.length) {
    out.push(c('32', 'No proven concurrency problems found by the current rules.'));
    out.push(dim('That is not a capacity guarantee. See "Not covered" below, and measure the running service.'));
  }

  r.findings.forEach((f, i) => {
    out.push(`${sev(f)} ${bold(f.title)}`);
    out.push(`       ${c('36', `${f.file}:${f.line}`)}${f.symbol ? dim(` in ${f.symbol}()`) : ''}  ${dim(`[${f.ruleId} · ${f.certainty}]`)}`);
    for (const e of f.evidence) {
      if (e.label) out.push(dim(`       ${e.label}${e.file !== f.file ? ` — ${e.file}:${e.line}` : ''}`));
      for (const l of e.lines) out.push(`  ${l}`);
    }
    out.push(`       ${bold('Proven:')}`);
    if (f.trace && f.trace.length > 1) { out.push('         The way there:'); f.trace.forEach((s, i) => out.push(`           ${i + 1}. ${s.label}  ${s.file}:${s.line}`)); }
    for (const fact of f.facts) out.push(`         • ${fact}`);
    out.push(`       ${bold('Assumes:')}`);
    for (const a of f.assumptions) out.push(dim(`         • ${a}`));
    out.push(`       ${bold('Impact:')} ${f.impact}`);
    out.push(`       ${bold('Fix:')} ${f.fix.summary}`);
    if (f.fix.code) for (const l of f.fix.code.split('\n')) out.push(c('32', `         ${l}`));
    if (f.check) out.push(`       ${bold('Verify:')} ${f.check}`);
    if (i < r.findings.length - 1) out.push('');
  });

  if (since) {
    const quiet = r.suppressed ? ` ${plural(r.suppressed, 'finding')} silenced by gitstress-ignore.` : '';
    if (r.findings.length) out.push('', `${plural(r.findings.length, 'new finding')}: ${r.findings.filter(f => f.severity === 'high').length} high, ${r.findings.filter(f => f.severity === 'medium').length} medium, ${r.findings.filter(f => f.severity === 'low').length} low.`);
    if (since.existing || quiet) out.push(dim(`${since.existing ? `${plural(since.existing, 'older finding')} not shown.` : ''}${quiet} Leave out --changed to scan everything.`.trim()));
    return out.join('\n') + '\n';
  }

  out.push('');
  out.push(bold('Capacity inputs'));
  if (!r.capacity.length) out.push(dim('  No connection pools detected.'));
  for (const cap of r.capacity) {
    const where = cap.file ? dim(` (${cap.file}${cap.line ? `:${cap.line}` : ''})`) : '';
    out.push(`  ${cap.name}: ${cap.value ?? '—'} ${dim(`[${cap.source}]`)}${where}`);
    out.push(dim(`    ${cap.note}`));
  }
  out.push(dim('  Max throughput ≈ pool size ÷ time each request holds a connection. Hold time depends on your data,'));
  out.push(dim('  so measure it: run the service, then `gitstress measure http://localhost:PORT/your/endpoint`.'));

  out.push('');
  out.push(bold('Not covered'));
  for (const l of r.limits) out.push(dim(`  • ${l}`));
  out.push('');
  const high = r.findings.filter(f => f.severity === 'high').length;
  const hidden = [r.suppressed ? `${r.suppressed} silenced by gitstress-ignore` : '', r.baselined ? `${r.baselined} in baseline` : ''].filter(Boolean);
  if (r.coverage.mostlyUnread) out.push(`Mostly not read: ${unread(r)}.`);
  if (r.coverage.databaseUnchecked) {
    const how = [r.coverage.unreadLibraries.join(', '), r.coverage.sqlStatements ? plural(r.coverage.sqlStatements, 'SQL statement') : ''].filter(Boolean).join(' and ');
    out.push(`Database not checked: this code uses ${how}, which no rule reads yet. ${r.coverage.rulesApplied.length} of ${r.rules.length} rules applied here.`);
  }
  out.push(`${r.findings.length} finding(s): ${high} high, ${r.findings.length - high} other.${hidden.length ? ` (${hidden.join(', ')})` : ''}`);
  return out.join('\n');
}

export function renderStage(s: Stage): string {
  const err = s.requests ? (s.errors / s.requests) * 100 : 0;
  return `${s.refine ? '  ↳' : '   '}c=${String(s.concurrency).padStart(4)}  ${String(Math.round(s.throughput)).padStart(6)} req/s  ` +
    `p50 ${s.p50Ms.toFixed(1).padStart(7)} ms  p99 ${s.p99Ms.toFixed(1).padStart(7)} ms  ` +
    `${err > 0 ? c('31', `errors ${err.toFixed(1)}%`) : dim('errors 0%')}`;
}

export function renderMeasure(r: MeasureResult): string {
  const out = ['', bold(r.stopReason === 'unreachable' ? 'Not measured' : 'Result'), `  ${r.verdict}`];
  for (const w of r.warnings) out.push(c('33', `  ! ${w}`));
  out.push('');
  return out.join('\n');
}
