/**
 * Repository snapshots for the gauntlet.
 *
 * A snapshot is the exact set of files the product's own GitHub fetcher
 * (`fetchLiveGitHubRepo`) selects for a repository, frozen to disk so the
 * gauntlet runs offline and deterministically against real source code.
 *
 * Snapshots live in `gauntlet/snapshots/<owner>__<repo>.json` and are
 * refreshed with `npm run gauntlet:snapshot`.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SNAPSHOT_DIR = path.resolve(__dirname, '..', 'snapshots');

/** Snapshot directory; GITSTRESS_SNAPSHOT_DIR overrides it (used by the harness self-test). */
function snapshotDir(): string {
  return process.env.GITSTRESS_SNAPSHOT_DIR || SNAPSHOT_DIR;
}

export interface RepoSnapshot {
  owner: string;
  repo: string;
  fetchedAt: string;
  defaultBranch: string;
  description: string;
  language: string;
  url: string;
  totalFileCount: number;
  files: Array<{ path: string; content: string }>;
}

export function snapshotPath(owner: string, repo: string): string {
  return path.join(snapshotDir(), `${owner.toLowerCase()}__${repo.toLowerCase()}.json`);
}

export function loadSnapshot(owner: string, repo: string): RepoSnapshot | null {
  const p = snapshotPath(owner, repo);
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, 'utf8')) as RepoSnapshot;
}

export function saveSnapshot(snap: RepoSnapshot): void {
  fs.mkdirSync(snapshotDir(), { recursive: true });
  fs.writeFileSync(snapshotPath(snap.owner, snap.repo), JSON.stringify(snap, null, 1) + '\n');
}

/**
 * Load GITHUB_TOKEN from the environment or the repository's .env.local without printing it.
 */
export function loadGitHubTokenFromEnvFiles(): void {
  // An explicitly set (even empty) variable wins over .env.local, e.g. GITHUB_TOKEN= to force anonymous.
  if ('GITHUB_TOKEN' in process.env || process.env.GITHUB_PATS || process.env.GITHUB_TOKENS) return;
  const candidates = [path.resolve(__dirname, '..', '..', '.env.local')];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*GITHUB_TOKEN\s*=\s*(.+?)\s*$/);
      if (m && m[1]) {
        process.env.GITHUB_TOKEN = m[1].replace(/^['"]|['"]$/g, '');
        return;
      }
    }
  }
}
