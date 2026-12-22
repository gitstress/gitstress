/**
 * Fetch gauntlet snapshots with the product's own GitHub fetcher.
 *
 *   npm run gauntlet:snapshot              # fetch every missing snapshot
 *   npm run gauntlet:snapshot -- phase2    # only one phase
 *   npm run gauntlet:snapshot -- --refresh # re-fetch existing snapshots too
 *   npm run gauntlet:snapshot -- tkngate/tkngate gin-gonic/gin  # specific repos
 */

import fs from 'fs';
import { PHASES } from './phases';
import { loadGitHubTokenFromEnvFiles, loadSnapshot, saveSnapshot } from './harness/snapshots';

loadGitHubTokenFromEnvFiles();
const { fetchLiveGitHubRepo } = await import('../src/core/github_fetcher');

const args = process.argv.slice(2);
const refresh = args.includes('--refresh');
const positional = args.filter(a => !a.startsWith('--'));
// owner/repo arguments fetch just those repos; bare words select phases.
const explicitSlugs = positional.filter(a => a.includes('/'));
const phaseNames = positional.filter(a => !a.includes('/'));
const selected = phaseNames.length || explicitSlugs.length ? phaseNames : Object.keys(PHASES);

const slugs = new Map<string, { owner: string; repo: string }>();
for (const s of explicitSlugs) {
  const [owner, repo] = s.split('/');
  slugs.set(s.toLowerCase(), { owner, repo });
}
for (const name of selected) {
  const cfg = PHASES[name];
  if (!cfg) throw new Error(`Unknown phase "${name}". Known: ${Object.keys(PHASES).join(', ')}`);
  for (const r of JSON.parse(fs.readFileSync(cfg.manifestPath, 'utf8')).repositories) {
    slugs.set(`${r.owner}/${r.repo}`.toLowerCase(), { owner: r.owner, repo: r.repo });
  }
}

if (!process.env.GITHUB_TOKEN) {
  console.warn('No GITHUB_TOKEN found; unauthenticated GitHub API allows ~60 requests/hour.');
}

let fetched = 0, skipped = 0, failed = 0;
for (const { owner, repo } of slugs.values()) {
  if (!refresh && loadSnapshot(owner, repo)) { skipped++; continue; }
  process.stdout.write(`fetching ${owner}/${repo} ... `);
  const live = await fetchLiveGitHubRepo(owner, repo).catch((e: Error) => {
    console.log(`error: ${e.message}`);
    return null;
  });
  if (!live || live.authError || !live.files?.length) {
    failed++;
    console.log(live?.authError ? `failed (${live.authError.status}: ${live.authError.message.slice(0, 80)})` : 'failed (no files)');
    continue;
  }
  saveSnapshot({
    owner,
    repo,
    fetchedAt: new Date().toISOString(),
    defaultBranch: live.meta.defaultBranch,
    description: live.meta.description || '',
    language: live.meta.language || '',
    url: live.meta.url,
    totalFileCount: live.totalFileCount,
    files: live.files.map(f => ({ path: f.path, content: f.content }))
  });
  fetched++;
  console.log(`${live.files.length} files`);
}

console.log(`\nSnapshots: ${fetched} fetched, ${skipped} already present, ${failed} failed.`);
process.exit(failed ? 1 : 0);
