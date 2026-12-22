/**
 * What coding agents rely on: `--changed` reports exactly what a change introduces, and
 * `install` / `uninstall` never touch a file they did not write. Runs on real git repositories.
 */
import assert from 'assert';
import esbuild from 'esbuild';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { install, isUnedited, stamp, uninstall } from '../src/agents/install';
import { scanChanged } from '../src/truth/changed';
import { VERSION } from '../src/truth/scan';

const here = path.dirname(fileURLToPath(import.meta.url));
const made: string[] = [];
let cases = 0;
const temp = () => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gitstress-agents-'))); made.push(d); return d; };
const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const put = (root: string, files: Record<string, string>) => { for (const [f, c] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), c); } };
const commit = (root: string, msg = 'x') => { git(root, 'add', '-A'); git(root, 'commit', '-qm', msg); };
const repo = (files: Record<string, string>) => { const d = temp(); git(d, 'init', '-q', '-b', 'main'); git(d, 'config', 'core.autocrlf', 'false'); put(d, files); commit(d); return d; };

const SCHEMA = (index: boolean) => `datasource db {\n  provider = "postgresql"\n}\nmodel Order {\n  id      String @id\n  userId  String\n  shopId  String\n${index ? '  @@index([userId])\n' : ''}}\n`;
const ROUTE = (field: string) => `export async function GET() {\n  return prisma.order.findMany({ where: { ${field}: 1 } });\n}\n`;
const changed = (dir: string, base?: string) => {
  const r = scanChanged(dir, 'demo', { base });
  return { at: r.findings.map(f => `${f.severity} ${f.file}:${f.line}`).sort(), since: r.changedSince! };
};
const OLD = { 'schema.prisma': SCHEMA(true), 'app/api/old/route.ts': ROUTE('shopId'), 'lib/orders.ts': 'export const byUser = (id) => prisma.order.findMany({ where: { userId: id } });\n' };

// ---------------- --changed ----------------
{
  cases++;
  const d = repo(OLD);
  git(d, 'checkout', '-qb', 'feature');
  assert.deepStrictEqual(changed(d).at, [], 'nothing changed');
  assert.strictEqual(changed(d).since.files, 0);
  put(d, { 'app/api/committed/route.ts': ROUTE('shopId') });
  commit(d);
  put(d, { 'app/api/staged/route.ts': ROUTE('shopId') });
  git(d, 'add', '-A');
  put(d, { 'app/api/untracked/route.ts': ROUTE('shopId') });
  const r = changed(d);
  assert.deepStrictEqual(r.at, ['high app/api/committed/route.ts:2', 'high app/api/staged/route.ts:2', 'high app/api/untracked/route.ts:2'], 'committed, staged and new files count, the old route does not');
  assert.strictEqual(r.since.existing, 1, 'the old finding is counted');
  assert.strictEqual(r.since.ref, 'main');
  assert.strictEqual(r.since.commit, git(d, 'rev-parse', 'main'));
}
{
  cases++;
  const d = repo(OLD);
  put(d, { 'schema.prisma': SCHEMA(false) });
  assert.deepStrictEqual(changed(d).at, ['medium lib/orders.ts:1'], 'removing an index is reported at the query nobody touched');
}
{
  cases++;
  const d = repo(OLD);
  fs.mkdirSync(path.join(d, 'app/api/moved'), { recursive: true });
  git(d, 'mv', 'app/api/old/route.ts', 'app/api/moved/route.ts');
  assert.deepStrictEqual(changed(d).at, [], 'a renamed file brings no new findings');
  put(d, { 'app/api/moved/route.ts': '// a line above\n\n' + ROUTE('shopId') });
  assert.deepStrictEqual(changed(d).at, [], 'nor does moving the line');
}
{
  cases++;
  const fn = (sig: string) => `package s\nfunc (s *S) ${sig} {\n\ts.mu.Lock()\n\tdefer s.mu.Unlock()\n\ts.db.Exec("update t set n = n + 1", 1)\n}\n`;
  const d = repo({ 's.go': fn('bump()') });
  assert.deepStrictEqual(changed(d).at, []);
  put(d, { 's.go': fn('bump(w http.ResponseWriter, r *http.Request)') });
  assert.deepStrictEqual(changed(d).at, ['high s.go:5'], 'the same line, now reached by requests, is reported again');
}
{
  cases++;
  const d = repo({ ...OLD, '.gitignore': 'generated/\n' });
  put(d, { 'generated/app/api/x/route.ts': ROUTE('shopId') });
  assert.deepStrictEqual(changed(d).at, [], 'ignored files are not part of the change');
  fs.rmSync(path.join(d, 'app/api/old/route.ts'));
  assert.deepStrictEqual(changed(d).at, [], 'deleted files are fine');
}
{
  cases++;
  const d = repo(OLD);
  for (const f of Object.keys(OLD)) fs.writeFileSync(path.join(d, f), fs.readFileSync(path.join(d, f), 'utf8').replace(/\n/g, '\r\n'));
  assert.deepStrictEqual(changed(d).at, [], 'line endings alone add nothing');
}
{
  cases++;
  const d = temp();
  git(d, 'init', '-q', '-b', 'main');
  put(d, OLD);
  const r = changed(d);
  assert.deepStrictEqual(r.at, ['high app/api/old/route.ts:2'], 'without commits everything is new');
  assert.strictEqual(r.since.commit, null);
}
{
  cases++;
  const d = repo({ 'api/schema.prisma': SCHEMA(true), 'api/app/api/old/route.ts': ROUTE('shopId'), 'web/x.ts': 'export {};\n' });
  put(d, { 'api/app/api/new/route.ts': ROUTE('shopId'), 'web/app/api/w/route.ts': ROUTE('shopId') });
  assert.deepStrictEqual(changed(path.join(d, 'api')).at, ['high app/api/new/route.ts:2'], 'a subfolder is compared with itself');
  put(d, { 'fresh/schema.prisma': SCHEMA(true), 'fresh/app/api/f/route.ts': ROUTE('shopId') });
  assert.deepStrictEqual(changed(path.join(d, 'fresh')).at, ['high app/api/f/route.ts:2'], 'a folder the base does not have');
}
{
  cases++;
  const upstream = repo(OLD);
  const d = temp();
  git(d, 'clone', '-q', upstream, '.');
  put(d, { 'app/api/new/route.ts': ROUTE('shopId') });
  commit(d);
  const r = changed(d);
  assert.strictEqual(r.since.ref, 'origin/main');
  assert.deepStrictEqual(r.at, ['high app/api/new/route.ts:2'], 'unpushed commits on the default branch count');
  git(d, 'checkout', '-qb', 'next');
  put(d, { 'app/api/newer/route.ts': ROUTE('shopId') });
  assert.deepStrictEqual(changed(d, 'main').at, ['high app/api/newer/route.ts:2'], '--base picks another starting point');
}

// ---------------- CLI ----------------
// Bundled once, laid out like the npm package: that is what users run, and it starts much faster than tsx.
const pkg = temp();
esbuild.buildSync({ entryPoints: [path.join(here, '..', 'bin', 'gitstress.ts')], bundle: true, platform: 'node', target: 'node18', format: 'esm', outfile: path.join(pkg, 'dist', 'gitstress.mjs') });
fs.cpSync(path.join(here, '..', 'skills'), path.join(pkg, 'skills'), { recursive: true });
const home = temp();
const cli = (cwd: string, ...args: string[]) => {
  const r = spawnSync(process.execPath, [path.join(pkg, 'dist', 'gitstress.mjs'), ...args], { encoding: 'utf8', cwd, env: { ...process.env, HOME: home, USERPROFILE: home } });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const HELP = cli(home, '--help').out;
{
  cases++;
  const d = repo(OLD);
  put(d, { 'app/api/new/route.ts': ROUTE('shopId') });
  const t = cli(d, '.', '--changed', '--fail-on', 'high');
  assert.strictEqual(t.code, 1, t.err);
  assert.match(t.out, /app\/api\/new\/route\.ts:2/);
  assert.doesNotMatch(t.out, /old\/route|Capacity inputs|Not covered/, 'only the change, without the full report around it');
  assert.match(t.out, /1 new finding: 1 high, 0 medium, 0 low\.\n1 older finding not shown/);
  const j = JSON.parse(cli(d, '.', '--changed', '--json').out);
  assert.deepStrictEqual([j.findings.length, j.changedSince.existing, j.changedSince.files], [1, 1, 1]);
  commit(d);
  const clean = cli(d, '.', '--changed', '--fail-on', 'low');
  assert.strictEqual(clean.code, 0);
  assert.match(clean.out, /No source files changed\./);
  for (const bad of ['nope', '-x', '--output=/x']) {
    const b = cli(d, '.', '--base', bad);
    assert.strictEqual(b.code, 2, `--base ${bad}`);
    assert.match(b.err, /is not a branch, tag or commit/);
  }
  const outside = cli(home, '.', '--changed');
  assert.strictEqual(outside.code, 2);
  assert.match(outside.err, /not in a git repository/);
  assert.strictEqual(cli(d, 'owner/repo', '--changed').code, 2, 'remote targets are refused');
}

// ---------------- the skill ----------------
const template = fs.readFileSync(path.join(here, '..', 'skills', 'gitstress', 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n');
{
  cases++;
  const front = template.match(/^---\n([\s\S]*?)\n---\n/)![1];
  const field = (k: string) => front.match(new RegExp(`^${k}: (.*)$`, 'm'))?.[1] ?? '';
  // limits from https://agentskills.io/specification
  assert.strictEqual(field('name'), 'gitstress');
  assert.ok(field('description').length > 100 && field('description').length <= 1024, `description is ${field('description').length} characters`);
  assert.ok(field('compatibility').length <= 500);
  assert.ok(!/: /.test(field('description')), 'an unquoted ": " would break the YAML');
  assert.ok(template.split('\n').length < 500);
  assert.ok(front.includes(`version: "${VERSION}"`), 'the skill names the version it ships with');
  const minor = VERSION.split('.').slice(0, 2).join('.');
  const commands = [...template.matchAll(/npx --yes gitstress@(\S+)([^`\n]*)/g)];
  assert.ok(commands.length >= 4);
  for (const c of commands) assert.strictEqual(c[1], minor, 'commands run the version the skill was written for');
  for (const flag of new Set([...template.matchAll(/(?<![-\w])(--[a-z][a-z-]+)/g)].map(m => m[1]))) if (flag !== '--yes') assert.ok(HELP.includes(flag), `${flag} is a real option`);
}

{
  // npm drops a bin entry written as ./dist/… when publishing, and `npx gitstress` then has nothing to run
  cases++;
  const p = JSON.parse(fs.readFileSync(path.join(here, '..', 'package.json'), 'utf8'));
  assert.deepStrictEqual(p.bin, { gitstress: 'dist/gitstress.js' });
  assert.ok(p.files.includes('dist') && p.files.includes('skills'), 'the package ships the skill');
  assert.strictEqual(p.version, VERSION);
}

// ---------------- install / uninstall ----------------
const CLAUDE = '.claude/skills/gitstress/SKILL.md', SHARED = '.agents/skills/gitstress/SKILL.md';
const actions = (rs: Array<{ path: string; action: string }>) => Object.fromEntries(rs.map(r => [r.path, r.action]));
{
  cases++;
  const root = temp();
  const o = { root, template };
  assert.deepStrictEqual(actions(install({ ...o, dryRun: true })), { [CLAUDE]: 'created', [SHARED]: 'created' });
  assert.deepStrictEqual(fs.readdirSync(root), [], 'a dry run writes nothing');
  install(o);
  const file = path.join(root, CLAUDE);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), fs.readFileSync(path.join(root, SHARED), 'utf8'));
  assert.strictEqual(fs.readFileSync(file, 'utf8').replace(/^ {2}checksum: .*\n/m, ''), template, 'only the checksum is added');
  assert.deepStrictEqual(actions(install(o)), { [CLAUDE]: 'unchanged', [SHARED]: 'unchanged' });
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/\n/g, '\r\n'));
  assert.strictEqual(actions(install(o))[CLAUDE], 'unchanged', 'CRLF from a Windows checkout is not an edit');

  const older = template.replace(`version: "${VERSION}"`, 'version: "0.12.9"').replace('# GitStress', '# GitStress, older text');
  fs.writeFileSync(file, stamp(older));
  assert.ok(isUnedited(stamp(older), template));
  assert.strictEqual(actions(install(o))[CLAUDE], 'updated', 'an unedited older version is updated');

  const mine = fs.readFileSync(file, 'utf8') + '\nAlways answer in French.\n';
  fs.writeFileSync(file, mine);
  assert.strictEqual(actions(install(o))[CLAUDE], 'kept');
  assert.strictEqual(actions(uninstall(o))[CLAUDE], 'kept');
  assert.strictEqual(fs.readFileSync(file, 'utf8'), mine, 'an edited skill is left exactly as it was');
  assert.ok(!fs.existsSync(path.join(root, '.agents')), 'the other copy is removed with its empty folders');
  assert.strictEqual(actions(install({ ...o, force: true }))[CLAUDE], 'updated');

  put(root, { '.agents/skills/other/SKILL.md': 'x' });
  uninstall(o);
  assert.ok(fs.existsSync(path.join(root, '.agents/skills/other/SKILL.md')), 'other skills stay');
  assert.ok(!fs.existsSync(path.join(root, '.agents/skills/gitstress')) && !fs.existsSync(path.join(root, '.claude')));
  assert.deepStrictEqual(actions(uninstall(o)), { [CLAUDE]: 'absent', [SHARED]: 'absent' });
}
{
  cases++;
  const root = temp();
  put(root, { [SHARED]: '---\nname: gitstress\ndescription: mine\n---\n' });
  assert.deepStrictEqual(actions(install({ root, template, agents: ['codex', 'cursor'] })), { [SHARED]: 'kept' }, 'a skill somebody else wrote is not replaced');
  fs.writeFileSync(path.join(root, SHARED), template);
  assert.strictEqual(actions(install({ root, template, agents: ['codex'] }))[SHARED], 'updated', 'the published copy, e.g. from `npx skills add`, is ours');
}
{
  // teams often link one folder to the other so both agents share the skills
  cases++;
  const root = temp();
  fs.mkdirSync(path.join(root, '.agents/skills'), { recursive: true });
  fs.mkdirSync(path.join(root, '.claude'));
  let linked = true;
  try { fs.symlinkSync(path.join(root, '.agents/skills'), path.join(root, '.claude/skills'), 'junction'); } catch { linked = false; }
  if (linked) {
    const r = install({ root, template });
    assert.strictEqual(r.length, 1, 'one place on disk, one write');
    assert.ok(r[0].agents.includes('Claude Code') && r[0].agents.includes('Codex'));
    uninstall({ root, template });
    assert.ok(fs.lstatSync(path.join(root, '.claude/skills')).isSymbolicLink() && fs.existsSync(path.join(root, '.claude/skills')), 'the link stays and still works');
    assert.deepStrictEqual(fs.readdirSync(path.join(root, '.agents/skills')), []);
  }
}
{
  cases++;
  const d = repo({ 'packages/api/a.ts': 'export {};\n' });
  const sub = path.join(d, 'packages/api');
  const r = cli(sub, 'install');
  assert.strictEqual(r.code, 0, r.err);
  assert.ok(fs.existsSync(path.join(d, CLAUDE)) && fs.existsSync(path.join(d, SHARED)), 'installs at the top of the repository');
  for (const name of ['Claude Code', 'Codex', 'Cursor', 'OpenCode', 'GitHub Copilot', 'Gemini CLI']) assert.ok(r.out.includes(name), name);
  fs.appendFileSync(path.join(d, CLAUDE), 'edited');
  const again = cli(d, 'install');
  assert.strictEqual(again.code, 1, 'a file that was not updated is not reported as success');
  assert.match(again.out, /NOT TOUCHED[^\n]*\.claude[\s\S]*--force/);
  assert.strictEqual(cli(d, 'uninstall', '--force').code, 0);
  assert.ok(!fs.existsSync(path.join(d, '.claude')) && !fs.existsSync(path.join(d, '.agents')));

  assert.strictEqual(cli(d, 'install', '--agent', 'claude').code, 0);
  assert.ok(fs.existsSync(path.join(d, CLAUDE)) && !fs.existsSync(path.join(d, SHARED)));
  assert.strictEqual(cli(d, 'install', '--agent', 'emacs').code, 2);
  assert.strictEqual(cli(d, 'install', '--agent').code, 2);
  assert.strictEqual(cli(d, 'install', '--glob').code, 2, 'a mistyped option must not install somewhere else');

  assert.strictEqual(cli(d, 'install', '--global').code, 0);
  assert.ok(fs.existsSync(path.join(home, CLAUDE)), '--global uses the home folder');
  assert.strictEqual(cli(d, 'uninstall', '--global').code, 0);
  assert.ok(!fs.existsSync(path.join(home, '.claude')));
}

for (const d of made) fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 });
console.log(`\x1b[32m✔ --changed, install and skill tests passed (${cases} cases)\x1b[0m`);
