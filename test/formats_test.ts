/**
 * Output formats and CI plumbing: SARIF structure, GitHub annotations, baseline round
 * trip, measurement comparison, and the CLI's exit codes.
 */
import assert from 'assert';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { compare, summarize } from '../src/truth/measure_compare';
import { readBaseline, toBaseline, toGithubAnnotations, toSarif } from '../src/truth/report_formats';
import { scanFiles } from '../src/truth/scan';

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = 'package main\nfunc main() {\n\thttp.ListenAndServe(":8080", nil)\n}\nfunc Proxy(w http.ResponseWriter, r *http.Request) {\n\tc := &http.Client{}\n\tc.Do(r)\n}\n';
const result = scanFiles('demo', [{ path: 'main.go', content: SRC }]);
assert.ok(result.findings.length >= 2, 'demo produces findings');

// SARIF 2.1.0
const sarif = toSarif(result) as any;
assert.strictEqual(sarif.version, '2.1.0');
const run = sarif.runs[0];
assert.strictEqual(run.tool.driver.name, 'gitstress');
assert.strictEqual(run.results.length, result.findings.length);
for (const r of run.results) {
  assert.ok(run.tool.driver.rules.some((x: any) => x.id === r.ruleId), `rule ${r.ruleId} declared`);
  assert.ok(['error', 'warning', 'note'].includes(r.level));
  assert.ok(r.locations[0].physicalLocation.region.startLine > 0);
  assert.ok(/^[0-9a-f]{16}$/.test(r.partialFingerprints['gitstress/v1']));
}

// GitHub annotations: one line per finding, properties escaped
const ann = toGithubAnnotations(result).split('\n');
assert.strictEqual(ann.length, result.findings.length);
assert.ok(ann.every(l => /^::(error|warning|notice) file=main\.go,line=\d+,title=/.test(l)), ann.join('\n'));
assert.ok(ann.every(l => !l.slice(2).split('::')[0].includes('\n')));

// Baseline round trip hides exactly the recorded findings
const baseline = readBaseline(JSON.stringify(toBaseline(result)));
const again = scanFiles('demo', [{ path: 'main.go', content: SRC + 'func Other() {\n\thttp.Get("http://x")\n}\n' }], { baseline });
assert.ok(again.findings.length >= 1 && again.findings.every(f => f.file === 'main.go' && f.line >= 9), 'only the new finding is reported');
assert.strictEqual(again.baselined, result.findings.length);
assert.throws(() => readBaseline('{"nope":1}'));

// Measurement comparison uses medians and gates on peak-throughput drop
const mk = (peaks: number[]) => summarize(peaks.map(p => ({ url: 'http://x', method: 'GET', stages: [], peak: { concurrency: 8, throughput: p }, saturatesAt: 8, range: null, stopReason: 'saturation', verdict: '', warnings: [] } as any)), '0.13.0');
const base = mk([100, 400, 110]); // median 110 — one outlier does not move it
assert.strictEqual(base.median.peakThroughput, 110);
assert.strictEqual(compare(base, mk([105, 108, 112]), 10).dropped, false);
assert.strictEqual(compare(base, mk([80, 85, 90]), 10).dropped, true);
assert.strictEqual(compare(base, mk([80]), null).dropped, false, 'no gate without --fail-on-drop');

// CLI exit codes and file output
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gitstress-cli-'));
fs.writeFileSync(path.join(tmp, 'main.go'), SRC);
// resolve tsx from this package: the CLI runs with cwd in a temp folder where tsx is not installed
const tsxLoader = import.meta.resolve('tsx');
const cli = (...args: string[]) => spawnSync(process.execPath, ['--import', tsxLoader, path.join(here, '..', 'bin', 'gitstress.ts'), ...args], { encoding: 'utf8', cwd: tmp });
const probe = cli('--version');
assert.strictEqual(probe.status, 0, `CLI must start: ${probe.stderr}`);
assert.strictEqual(cli('.', '--fail-on', 'high').status, 1, 'high finding fails the build');
assert.strictEqual(cli('.').status, 0, 'no gate by default');
const s = cli('.', '--format', 'sarif', '--output', 'out.sarif');
assert.strictEqual(s.status, 0, s.stderr);
assert.strictEqual(JSON.parse(fs.readFileSync(path.join(tmp, 'out.sarif'), 'utf8')).version, '2.1.0');
assert.strictEqual(cli('.', '--write-baseline', 'base.json').status, 0);
assert.strictEqual(cli('.', '--baseline', 'base.json', '--fail-on', 'low').status, 0, 'baselined findings do not fail');
assert.strictEqual(cli('.', '--rules', 'no/such-rule').status, 2);
assert.ok(/go\/blocking-under-lock/.test(cli('rules').stdout));
fs.rmSync(tmp, { recursive: true, force: true });

console.log('\x1b[32m✔ formats, baseline, comparison and CLI exit-code tests passed\x1b[0m');
