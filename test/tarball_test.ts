/**
 * Tar reader test, offline. Archives are produced the way GitHub produces them
 * (`git archive`, pax headers carrying the commit SHA) and by GNU tar (long-name
 * records), then streamed in 7-byte chunks so every header and padding boundary
 * straddles a chunk.
 */
import assert from 'assert';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import { parseTarGz } from '../src/truth/tarball';
import { shouldKeep } from '../src/truth/scan';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gitstress-tar-'));
const repo = path.join(tmp, 'repo');
const longDir = 'packages/' + 'very-long-directory-name-'.repeat(5) + 'end';
const files: Record<string, string | Buffer> = {
  'src/server.ts': 'export const x = 1;\n',
  'prisma/schema.prisma': 'model A { id Int @id }\n',
  [`${longDir}/handler.go`]: 'package h\n',
  'exact512.py': 'x' .repeat(511) + '\n',
  'empty.ts': '',
  'node_modules/lib/index.js': 'skip me',
  '.next/cache.js': 'skip me',
  'logo.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 1]),
  'src/binary.ts': Buffer.from([0x61, 0, 0x62]),
  'big.ts': 'a'.repeat(600 * 1024),
  'README.md': '# not scanned'
};
for (const [p, content] of Object.entries(files)) {
  fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true });
  fs.writeFileSync(path.join(repo, p), content);
}

const git = (...args: string[]) => {
  const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  return r.stdout.trim();
};
git('init', '-q');
git('-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '-A', '-f');
git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'x');
const sha = git('rev-parse', 'HEAD');

const expected = ['empty.ts', 'exact512.py', `${longDir}/handler.go`, 'prisma/schema.prisma', 'src/server.ts'];

async function check(label: string, archive: Buffer, expectSha: string | null) {
  const chunks: Buffer[] = [];
  for (let i = 0; i < archive.length; i += 7) chunks.push(archive.subarray(i, i + 7));
  const res = await parseTarGz(Readable.from(chunks), shouldKeep);
  const got = res.files.map(f => f.path).sort();
  assert.deepStrictEqual(got, expected, `${label}: kept files`);
  assert.strictEqual(res.files.find(f => f.path === 'exact512.py')!.content.length, 512, `${label}: exact-block file intact`);
  assert.strictEqual(res.files.find(f => f.path === 'src/server.ts')!.content, 'export const x = 1;\n', `${label}: content intact`);
  if (expectSha) assert.strictEqual(res.sha, expectSha, `${label}: commit sha`);
  console.log(`✔ ${label}: ${got.length} files kept, sha=${res.sha?.slice(0, 12) ?? 'none'}`);
}

// 1. git archive — the format GitHub serves (pax global header with the commit SHA)
const gitArchive = spawnSync('git', ['archive', '--format=tar.gz', `--prefix=repo-${sha.slice(0, 7)}/`, 'HEAD'], { cwd: repo });
assert.strictEqual(gitArchive.status, 0);
await check('git archive (GitHub format)', gitArchive.stdout, sha);

// 2. GNU tar long-name records
const out = path.join(tmp, 'gnu.tar.gz');
fs.renameSync(repo, path.join(tmp, 'repo-abc1234'));
const tarRes = spawnSync('tar', ['--format=gnu', '-czf', 'gnu.tar.gz', '--exclude=.git', 'repo-abc1234'], { cwd: tmp });
if (tarRes.status === 0 && fs.existsSync(out)) {
  await check('GNU tar (long names)', fs.readFileSync(out), 'abc1234');
} else {
  console.log('… GNU tar not available, skipped');
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log('\x1b[32m✔ tarball reader test passed\x1b[0m');
