/**
 * `gitstress . --changed`: only the findings a change introduces.
 *
 * Both versions of the code are scanned, the working tree and the base commit, and what the base
 * already had is left out. That is more reliable than keeping findings on changed lines: removing an
 * index from a schema creates a finding in a query file nobody touched, and it is still reported.
 *
 * The base is where the branch left the default branch, so commits, staged, unstaged and new files
 * all count as the change.
 */

import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { scanFiles, shouldKeep, type ScanOptions } from './scan';
import type { ScanResult } from './types';

type SourceInput = Array<{ path: string; content: string }>;

/** A problem the user can act on, printed without a stack trace. */
export class ChangedScanError extends Error {}

function git(cwd: string, args: string[], input?: string): Buffer | null {
  const r = spawnSync('git', args, { cwd, input, maxBuffer: 1 << 30, windowsHide: true });
  if (r.error && (r.error as NodeJS.ErrnoException).code === 'ENOENT') throw new ChangedScanError('--changed needs git, which was not found.');
  if (r.error) throw r.error;
  return r.status === 0 ? r.stdout : null;
}
const text = (b: Buffer | null) => b?.toString('utf8').trim() || null;
const nul = (b: Buffer | null) => (b ? b.toString('utf8').split('\0').filter(Boolean) : []);

const commitOf = (cwd: string, ref: string) => text(git(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]));

/** The commit to compare with. Null when the repository has no commits yet. */
export function findBase(cwd: string, wanted?: string): { ref: string; sha: string } | null {
  if (wanted !== undefined) {
    const sha = wanted && !wanted.startsWith('-') ? commitOf(cwd, wanted) : null;
    if (!sha) throw new ChangedScanError(`--base ${wanted || '(empty)'} is not a branch, tag or commit in this repository.`);
    // a shallow clone may lack the common ancestor: the ref itself is then the best available base
    return { ref: wanted, sha: text(git(cwd, ['merge-base', 'HEAD', sha])) ?? sha };
  }
  const head = commitOf(cwd, 'HEAD');
  if (!head) return null;
  const originHead = text(git(cwd, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']));
  for (const ref of [originHead, 'origin/main', 'origin/master', 'main', 'master']) {
    const sha = ref && commitOf(cwd, ref);
    if (!sha) continue;
    const fork = text(git(cwd, ['merge-base', 'HEAD', sha]));
    if (fork) return { ref: ref!, sha: fork };
  }
  return { ref: 'HEAD', sha: head };
}

/** Files as they are now: tracked and new ones, without what .gitignore excludes. */
function workingFiles(cwd: string): SourceInput {
  const out: SourceInput = [];
  for (const rel of new Set(nul(git(cwd, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'])))) {
    try {
      const full = path.join(cwd, rel);
      const st = fs.lstatSync(full);
      if (st.isFile() && shouldKeep(rel, st.size)) out.push({ path: rel, content: fs.readFileSync(full, 'utf8') });
    } catch { /* deleted in the working tree */ }
  }
  return out;
}

/** Files as they were in the base commit. Renamed files get their new path, so moving code is not a finding. */
function baseFiles(cwd: string, sha: string, prefix: string, renamed: Map<string, string>): SourceInput {
  const wanted: Array<{ oid: string; path: string }> = [];
  for (const entry of nul(git(cwd, ['ls-tree', '-r', '-l', '-z', '--full-tree', prefix ? `${sha}:${prefix}` : sha]))) {
    const m = entry.match(/^(\d+) blob ([0-9a-f]+)\s+(\d+)\t([\s\S]+)$/);
    if (!m || m[1] === '120000' || !shouldKeep(m[4], Number(m[3]))) continue;
    wanted.push({ oid: m[2], path: renamed.get(m[4]) ?? m[4] });
  }
  if (!wanted.length) return [];
  const blobs = git(cwd, ['cat-file', '--batch'], wanted.map(w => w.oid).join('\n') + '\n');
  if (!blobs) throw new ChangedScanError('git could not read the base commit.');
  const out: SourceInput = [];
  let at = 0;
  for (const w of wanted) {
    const eol = blobs.indexOf(10, at);
    const size = Number(blobs.toString('utf8', at, eol).split(' ')[2]);
    if (!Number.isFinite(size)) throw new ChangedScanError('git could not read the base commit. In a shallow or partial clone, fetch it first.');
    out.push({ path: w.path, content: blobs.toString('utf8', eol + 1, eol + 1 + size) });
    at = eol + 1 + size + 1;
  }
  return out;
}

const RANK = { high: 3, medium: 2, low: 1 } as const;

export function scanChanged(dir: string, label: string, opts: ScanOptions & { base?: string } = {}): ScanResult {
  const cwd = path.resolve(dir);
  const prefixOut = git(cwd, ['rev-parse', '--show-prefix']);
  if (prefixOut === null) throw new ChangedScanError(`${label} is not in a git repository. Leave out --changed to scan everything.`);
  const prefix = prefixOut.toString('utf8').trim().replace(/\/$/, '');
  const base = findBase(cwd, opts.base);

  const changed = new Set<string>();
  const renamed = new Map<string, string>();
  if (base) {
    const parts = nul(git(cwd, ['diff', '--name-status', '-M', '-z', '--relative', base.sha, '--']));
    for (let i = 0; i < parts.length;) {
      const status = parts[i++];
      const from = parts[i++];
      const to = /^[RC]/.test(status) ? parts[i++] : from;
      if (status.startsWith('R')) renamed.set(from, to);
      changed.add(to);
    }
    for (const f of nul(git(cwd, ['ls-files', '-z', '--others', '--exclude-standard']))) changed.add(f);
  }
  const relevant = [...changed].filter(f => shouldKeep(f, 0));

  // Nothing the scanner reads has changed: no need to scan twice to find that out
  const now = scanFiles(label, base && !relevant.length ? [] : workingFiles(cwd), opts);
  if (!base) {
    now.changedSince = { ref: null, commit: null, files: now.filesScanned, existing: 0 };
    return now;
  }
  const before = new Map<string, number>();
  if (relevant.length) for (const f of scanFiles(label, baseFiles(cwd, base.sha, prefix, renamed), { rules: opts.rules }).findings) before.set(f.fingerprint!, RANK[f.severity]);
  const total = now.findings.length;
  // a finding that became more severe, e.g. because a request handler now reaches it, counts as new
  now.findings = now.findings.filter(f => (before.get(f.fingerprint!) ?? 0) < RANK[f.severity]);
  now.changedSince = { ref: base.ref, commit: base.sha, files: relevant.length, existing: total - now.findings.length };
  return now;
}
