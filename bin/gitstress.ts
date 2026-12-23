#!/usr/bin/env node

/**
 * GitStress CLI
 *
 *   gitstress [scan] <directory | owner/repo | github url>   evidence-based static scan
 *   gitstress measure <url>                                  measured saturation of a running service
 *   gitstress rules                                          list the rules
 *   gitstress install | uninstall                            the skill for coding agents
 *
 * `verify` and `bench` are aliases of `measure`. `--legacy` runs the previous model-based report.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { AGENTS, install, uninstall, type AgentId } from '../src/agents/install';
import { ChangedScanError, scanChanged } from '../src/truth/changed';
import { collectDirectory, scanDirectory, scanFiles, scanGitHubRepo, shouldKeep, VERSION } from '../src/truth/scan';
import { loadPostgres } from '../src/truth/pglite';
import { proveIndexes, renderProofs } from '../src/truth/prove';
import { fetchRepoTarball } from '../src/truth/tarball';
import { isLocalTarget, measure, type MeasureResult } from '../src/truth/measure';
import { compare, summarize, type SavedMeasurement } from '../src/truth/measure_compare';
import { renderBrief } from '../src/truth/format_brief';
import { renderMeasure, renderScan, renderStage } from '../src/truth/format';
import { readBaseline, toBaseline, toGithubAnnotations, toSarif } from '../src/truth/report_formats';
import { RULE_CATALOG } from '../src/truth/rules/catalog';
import type { ScanResult } from '../src/truth/types';

const argv = process.argv.slice(2);

const HELP = `
GitStress — find the code that breaks under concurrency, then measure where it breaks.

USAGE
  gitstress [scan] <dir | owner/repo | url>   Static scan. Every finding cites the code that proves it.
                                              Remote repos are downloaded as one archive (GITHUB_TOKEN for private).
  gitstress measure <url>                     Ramp concurrency against a running service and report
                                              where throughput stops scaling (aliases: verify, bench).
  gitstress prove <dir | owner/repo>          Let PostgreSQL judge the findings about missing indexes: it runs your SQL
                                              migrations in memory and asks the planner. Needs one more package:
                                              npx -p gitstress -p @electric-sql/pglite gitstress prove .
  gitstress rules                             List the rules.
  gitstress install                           Teach your coding agents to check the backend code they write
                                              (Claude Code, Codex, Cursor, OpenCode, GitHub Copilot, Gemini CLI).
  gitstress uninstall                         Remove it again.

SCAN OPTIONS
  --details               Every finding with its proof (always, when the output is not a terminal)
  --brief                 The short view, also when the output is not a terminal
  --changed               Only findings that are new compared with the default branch (needs git)
  --base <ref>            With --changed: compare with this branch, tag or commit instead
  --format <f>            text (default) | json | sarif | github (workflow annotations)
  --output <file>         Write the report to a file instead of stdout
  --fail-on <severity>    Exit 1 if any finding at or above: high | medium | low   (--ci = --fail-on high)
  --baseline <file>       Hide findings recorded in a baseline file (only new ones are reported)
  --write-baseline <file> Record the current findings as the baseline
  --rules <a,b>           Only run these rule ids
  --ref <branch>          Branch/tag for remote repositories
  --legacy                Previous model-based report (deprecated)

  Silence a finding with a comment on the line or the line above:
    // gitstress-ignore                      (all rules)
    # gitstress-ignore: go/http-server-no-timeouts
  or the whole file with "gitstress-ignore-file" in its first 5 lines.

MEASURE OPTIONS
  --max <n>               Highest concurrency to try (default 512)
  --stage <sec>           Seconds per stage (default 5)
  --repeat <n>            Run the ramp n times and report medians (default 1)
  --slo <ms>              Stop when p99 exceeds this latency
  --errors <pct>          Stop when the error rate exceeds this percentage (default 1)
  --timeout <ms>          Per-request timeout (default 10000)
  -X, --method <m>        HTTP method (default GET)
  -d, --data <body>       Request body
  -H <header>             Request header, repeatable ("Authorization: Bearer …")
  --save <file>           Save the measurement (medians of all runs) as JSON
  --compare <file>        Compare with a saved measurement
  --fail-on-drop <pct>    With --compare: exit 1 if peak throughput dropped more than pct %
  --allow-remote          Allow targets outside localhost/private networks (only load-test what you own)
  --json                  Machine-readable output

INSTALL OPTIONS
  --agent <a,b>           Only for these: claude, codex, cursor, opencode, copilot, gemini
  --global                For all your projects (home folder) instead of this one
  --force                 Replace or remove the skill even if it was edited
  --dry-run               Show what would change and write nothing

EXAMPLES
  gitstress .
  gitstress . --changed
  gitstress . --format sarif --output gitstress.sarif
  gitstress . --baseline .gitstress-baseline.json --fail-on medium
  gitstress vercel/next.js --ref canary
  gitstress measure http://localhost:3000/api/bookings --repeat 3 --save capacity.json
  gitstress measure http://localhost:3000/api/bookings --repeat 3 --compare capacity.json --fail-on-drop 15
`;

interface Parsed { positional: string[]; flags: Map<string, string | true>; headers: string[] }

const VALUED = new Set(['--max', '--stage', '--slo', '--errors', '--timeout', '--method', '-X', '--data', '-d', '--ref', '--port',
  '--format', '--output', '-o', '--fail-on', '--baseline', '--write-baseline', '--rules', '--repeat', '--save', '--compare', '--fail-on-drop', '--base', '--agent']);

function parse(args: string[]): Parsed {
  const p: Parsed = { positional: [], flags: new Map(), headers: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-H' || a === '--header') { p.headers.push(args[++i] ?? ''); continue; }
    const eq = a.match(/^(--[\w-]+)=(.*)$/);
    if (eq && VALUED.has(eq[1])) { p.flags.set(eq[1], eq[2]); continue; }
    if (VALUED.has(a)) { p.flags.set(a, args[++i] ?? ''); continue; }
    if (a.startsWith('-')) { p.flags.set(a, true); continue; }
    p.positional.push(a);
  }
  return p;
}

const str = (p: Parsed, ...names: string[]) => {
  for (const n of names) { const v = p.flags.get(n); if (typeof v === 'string') return v; }
  return undefined;
};

function num(p: Parsed, name: string, fallback: number): number {
  const v = p.flags.get(name);
  if (v === undefined || v === true) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) { console.error(`${name} expects a positive number`); process.exit(2); }
  return n;
}

function parseRepoSlug(arg: string): { owner: string; repo: string } | null {
  const clean = arg.trim().replace(/^https?:\/\/(www\.)?github\.com\//i, '').replace(/\.git$/i, '').replace(/\/$/, '');
  const parts = clean.split('/');
  return parts.length === 2 && /^[\w.-]+$/.test(parts[0]) && /^[\w.-]+$/.test(parts[1]) ? { owner: parts[0], repo: parts[1] } : null;
}

function emit(text: string, out: string | undefined) {
  if (out) { fs.writeFileSync(out, text.endsWith('\n') ? text : text + '\n'); console.error(`Wrote ${out}`); }
  else console.log(text);
}

const SEVERITY_RANK = { high: 3, medium: 2, low: 1 } as const;

async function runScan(p: Parsed, target: string): Promise<number> {
  if (p.flags.has('--legacy')) {
    const { analyzeLocalDirectory } = await import('../src/core/analyzer_node');
    const { getDiagnosticForRepo } = await import('../src/core/gauntlet_loader');
    const { renderTerminalCard } = await import('../src/core/culprit');
    const resolved = path.resolve(target);
    const slug = parseRepoSlug(target);
    const report = fs.existsSync(resolved) ? await analyzeLocalDirectory(resolved) : slug ? await getDiagnosticForRepo(slug.owner, slug.repo) : await analyzeLocalDirectory(resolved);
    console.log(p.flags.has('--json') ? JSON.stringify(report, null, 2) : renderTerminalCard(report));
    return 0;
  }

  const format = str(p, '--format') ?? (p.flags.has('--json') ? 'json' : 'text');
  if (!['text', 'json', 'sarif', 'github'].includes(format)) { console.error(`Unknown --format ${format} (text | json | sarif | github)`); return 2; }
  const failOn = str(p, '--fail-on') ?? (p.flags.has('--ci') ? 'high' : undefined);
  if (failOn && !(failOn in SEVERITY_RANK) && failOn !== 'none') { console.error('--fail-on expects high | medium | low | none'); return 2; }
  const baselinePath = str(p, '--baseline');
  let baseline: Set<string> | undefined;
  if (baselinePath) {
    if (fs.existsSync(baselinePath)) baseline = readBaseline(fs.readFileSync(baselinePath, 'utf8'));
    else console.error(`Baseline ${baselinePath} not found: reporting all findings.`);
  }
  const rules = str(p, '--rules')?.split(',').map(s => s.trim()).filter(Boolean);
  const unknown = rules?.filter(r => !RULE_CATALOG.some(c => c.id === r));
  if (unknown?.length) { console.error(`Unknown rule(s): ${unknown.join(', ')}. Run \`gitstress rules\`.`); return 2; }

  const out = str(p, '--output', '-o');
  // People get one screen; agents, scripts and files get everything.
  const terminal = Boolean(process.stdout.isTTY), brief = p.flags.has('--brief') || (terminal && !out && !p.flags.has('--details'));
  const started = performance.now();
  const resolved = path.resolve(process.cwd(), target);
  let result: ScanResult;
  const changed = p.flags.has('--changed') || p.flags.has('--base');
  if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
    result = changed ? scanChanged(resolved, target, { baseline, rules, base: str(p, '--base') }) : scanDirectory(resolved, target, { baseline, rules });
  } else {
    if (changed) { console.error('--changed works on a local folder, not on a remote repository.'); return 2; }
    const slug = parseRepoSlug(target);
    if (!slug) { console.error(`Not a directory or GitHub repository: ${target}`); return 2; }
    const quiet = format !== 'text', live = Boolean(process.stderr.isTTY);
    if (!quiet) process.stderr.write(`${live ? '\n  ' : ''}Reading ${slug.owner}/${slug.repo}…${live ? '' : '\n'}`);
    result = await scanGitHubRepo(slug.owner, slug.repo, { ref: str(p, '--ref'), token: process.env.GITHUB_TOKEN || undefined, baseline, rules });
    if (!quiet && live) process.stderr.write('\r\x1b[K\x1b[1A');
  }

  const writeBaseline = str(p, '--write-baseline');
  if (writeBaseline) {
    fs.writeFileSync(writeBaseline, JSON.stringify(toBaseline(result), null, 2) + '\n');
    console.error(`Wrote baseline with ${result.findings.length} finding(s) to ${writeBaseline}`);
  }

  if (format === 'json') emit(JSON.stringify(result, null, 2), out);
  else if (format === 'sarif') emit(JSON.stringify(toSarif(result), null, 2), out);
  else if (format === 'github') { const a = toGithubAnnotations(result); if (a) emit(a, out); }
  else if (brief) emit(renderBrief(result, { color: !process.env.NO_COLOR && (terminal || Boolean(process.env.FORCE_COLOR)), columns: process.stdout.columns, seconds: (performance.now() - started) / 1000, command: `${process.env.npm_command === 'exec' ? 'npx ' : ''}gitstress ${target}${changed ? ' --changed' : ''}` }), out);
  else emit(renderScan(result), out);

  if (!failOn || failOn === 'none') return 0;
  const threshold = SEVERITY_RANK[failOn as keyof typeof SEVERITY_RANK];
  return result.findings.some(f => SEVERITY_RANK[f.severity] >= threshold) ? 1 : 0;
}

async function runMeasure(p: Parsed): Promise<number> {
  const raw = p.positional[1];
  if (!raw) { console.error('Usage: gitstress measure <url>   (e.g. http://localhost:3000/api/health)'); return 2; }
  const url = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
  try { new URL(url); } catch { console.error(`Invalid URL: ${raw}`); return 2; }
  if (!isLocalTarget(url) && !p.flags.has('--allow-remote')) {
    console.error(`Refusing to load-test ${new URL(url).host}: not a local or private-network host.\nOnly load-test services you own; pass --allow-remote to confirm.`);
    return 2;
  }

  const headers: Record<string, string> = {};
  for (const h of p.headers) {
    const i = h.indexOf(':');
    if (i > 0) headers[h.slice(0, i).trim()] = h.slice(i + 1).trim();
  }
  const json = p.flags.has('--json');
  const method = str(p, '--method', '-X');
  const body = str(p, '--data', '-d');
  const stageSeconds = num(p, '--stage', 5);
  const max = num(p, '--max', 512);
  const repeat = Math.round(num(p, '--repeat', 1));
  const comparePath = str(p, '--compare');
  let base: SavedMeasurement | null = null;
  if (comparePath) {
    base = JSON.parse(fs.readFileSync(comparePath, 'utf8'));
    if (base?.kind !== 'measurement') { console.error(`${comparePath} is not a saved gitstress measurement.`); return 2; }
  }

  if (!json) {
    console.log(`\nMeasuring ${method || 'GET'} ${url}`);
    console.log(`Concurrency doubles each stage (${stageSeconds}s per stage, up to ${max}) until throughput stops scaling or errors appear.${repeat > 1 ? ` ${repeat} runs.` : ''}\n`);
  }
  const results: MeasureResult[] = [];
  for (let r = 0; r < repeat; r++) {
    if (!json && repeat > 1) console.log(`Run ${r + 1}/${repeat}`);
    const result = await measure({
      url, method, body, headers, max, stageSeconds,
      timeoutMs: num(p, '--timeout', 10_000),
      sloP99Ms: p.flags.has('--slo') ? num(p, '--slo', 0) : null,
      maxErrorRate: num(p, '--errors', 1) / 100,
      onStage: json ? undefined : s => console.log(renderStage(s))
    });
    results.push(result);
    if (!json) console.log(renderMeasure(result));
    if (result.stopReason === 'unreachable') return 1;
  }

  const saved = summarize(results, VERSION, process.env.GITHUB_SHA);
  const savePath = str(p, '--save');
  if (savePath) { fs.writeFileSync(savePath, JSON.stringify(saved, null, 2) + '\n'); if (!json) console.log(`Saved measurement to ${savePath}`); }
  if (!json && repeat > 1) console.log(`Medians: peak ${saved.median.peakThroughput ?? '—'} req/s, saturation ${saved.median.saturatesAt ?? '—'} concurrent.`);

  let failed = false;
  if (base) {
    const failOnDrop = p.flags.has('--fail-on-drop') ? num(p, '--fail-on-drop', 10) : null;
    const c = compare(base, saved, failOnDrop);
    failed = c.dropped;
    if (!json) console.log(`\nCompared with ${comparePath}\n${c.text}`);
    if (json) console.log(JSON.stringify({ measurement: saved, comparison: c, runs: results }, null, 2));
  } else if (json) {
    console.log(JSON.stringify(repeat > 1 ? { measurement: saved, runs: results } : results[0], null, 2));
  }
  return failed ? 1 : 0;
}

async function runProve(p: Parsed): Promise<number> {
  const target = p.positional[1] || '.', resolved = path.resolve(target), json = p.flags.has('--json');
  const open = await loadPostgres();
  if (!open) { console.error('PostgreSQL in memory is one more package (27 MB):\n\n  npx -p gitstress -p @electric-sql/pglite gitstress prove .\n'); return 2; }
  let files: Array<{ path: string; content: string }>;
  if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) files = collectDirectory(resolved);
  else {
    const slug = parseRepoSlug(target);
    if (!slug) { console.error(`Not a directory or GitHub repository: ${target}`); return 2; }
    files = (await fetchRepoTarball(slug.owner, slug.repo, { ref: str(p, '--ref'), token: process.env.GITHUB_TOKEN || undefined, keep: shouldKeep })).files;
  }
  const scan = scanFiles(target, files), live = !json && Boolean(process.stderr.isTTY);
  const result = await proveIndexes(files, scan.findings, open, { onProgress: live ? (i, n) => process.stderr.write(`\r  Asking PostgreSQL, ${i + 1} of ${n} `) : undefined });
  if (live) process.stderr.write('\r\x1b[K');
  console.log(json ? JSON.stringify(result, null, 2) : renderProofs(result, target));
  // a wrong finding is a mistake of GitStress, not of the project
  return 0;
}

function listRules(): number {
  const w = Math.max(...RULE_CATALOG.map(r => r.id.length));
  for (const r of RULE_CATALOG) console.log(`${r.id.padEnd(w)}  ${r.summary}`);
  return 0;
}

function runInstall(p: Parsed, remove: boolean): number {
  const extra = p.positional.slice(1);
  const known = new Set(['--agent', '--global', '--force', '--dry-run']);
  const unknown = [...p.flags.keys()].filter(f => !known.has(f));
  if (extra.length || unknown.length) { console.error(`Unexpected: ${[...extra, ...unknown].join(' ')}. See \`gitstress --help\`.`); return 2; }
  const asked = p.flags.has('--agent') ? (str(p, '--agent') ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean) : undefined;
  const wrong = asked?.filter(a => !(a in AGENTS));
  if (asked && (!asked.length || wrong!.length)) { console.error(`--agent expects one or more of: ${Object.keys(AGENTS).join(', ')}`); return 2; }

  const everywhere = p.flags.has('--global');
  const top = everywhere ? null : spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', windowsHide: true });
  const root = everywhere ? os.homedir() : path.resolve(top?.status === 0 && top.stdout.trim() ? top.stdout.trim() : process.cwd());
  const template = fs.readFileSync(new URL('../skills/gitstress/SKILL.md', import.meta.url), 'utf8');
  const dryRun = p.flags.has('--dry-run');
  const results = (remove ? uninstall : install)({ root, template, agents: asked as AgentId[] | undefined, force: p.flags.has('--force'), dryRun });

  console.log(`\nGitStress skill ${remove ? 'for coding agents, removing from' : 'for coding agents, in'} ${root}${dryRun ? '  (dry run, nothing written)' : ''}\n`);
  const word: Record<string, string> = { kept: 'NOT TOUCHED', absent: 'not there' };
  for (const r of results) console.log(`  ${(word[r.action] ?? r.action).padEnd(12)} ${r.path}   ${r.agents.join(', ')}`);
  const kept = results.filter(r => r.action === 'kept');
  if (kept.length) console.log(`\n${kept.length === 1 ? 'That file was' : 'Those files were'} edited or not written by GitStress. Use --force to ${remove ? 'remove' : 'replace'} ${kept.length === 1 ? 'it' : 'them'}.`);
  if (!remove && !dryRun && kept.length < results.length) {
    console.log(`\nStart a new agent session, then try: "Check my changes with gitstress".`);
    if (!everywhere) console.log(`Commit ${results.length === 1 ? 'the file' : 'the files'} to share ${results.length === 1 ? 'it' : 'them'} with your team. Undo with: npx gitstress uninstall`);
    else console.log('Undo with: npx gitstress uninstall --global');
  }
  console.log('');
  return kept.length ? 1 : 0;
}

async function main(): Promise<number> {
  const p = parse(argv);
  if (p.flags.has('--help') || p.flags.has('-h')) { console.log(HELP); return 0; }
  if (p.flags.has('--version') || p.flags.has('-v')) { console.log(`gitstress v${VERSION}`); return 0; }

  const cmd = p.positional[0];
  if (cmd === 'measure' || cmd === 'verify' || cmd === 'bench') return runMeasure(p);
  if (cmd === 'prove') return runProve(p);
  if (cmd === 'rules') return listRules();
  if (cmd === 'install' || cmd === 'uninstall') return runInstall(p, cmd === 'uninstall');
  if (cmd === 'scan') return runScan(p, p.positional[1] || '.');
  return runScan(p, cmd || '.');
}

main().then(code => process.exit(code), err => {
  console.error(`gitstress: ${err?.message || err}`);
  process.exit(err instanceof ChangedScanError ? 2 : 1);
});
