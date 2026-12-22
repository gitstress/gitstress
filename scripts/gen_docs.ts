/**
 * Regenerates docs/rules.md and the README rules table from src/truth/rules/catalog.ts.
 *   npm run docs          write
 *   npm run docs -- --check   exit 1 if the files are out of date (used by npm test)
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { RULE_CATALOG } from '../src/truth/rules/catalog';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const check = process.argv.includes('--check');
const anchor = (id: string) => id.replace(/[^a-z0-9]+/g, '-');

const doc = [
  '# Rules',
  '',
  'Generated from `src/truth/rules/catalog.ts` by `npm run docs`. Each rule fires only when everything it states is proven from the code; what it deliberately ignores is listed so false positives can be reported precisely.',
  '',
  'Findings in code that never serves traffic are dropped for every rule: migrations, seeds, scripts, CLIs, Django management commands and test utilities (the scan reports how many).',
  '',
  'Silence a finding with `// gitstress-ignore` (or `# gitstress-ignore: <rule-id>`) on the line or the line above, or a whole file with `gitstress-ignore-file` in its first 5 lines.',
  '',
  ...RULE_CATALOG.flatMap(r => [
    `## ${r.id}`,
    `<a id="${anchor(r.id)}"></a>`,
    '',
    `**${r.name}** · ${r.languages.join(', ')}`,
    '',
    r.summary,
    '',
    `Does not fire on: ${r.skips}.`,
    ''
  ])
].join('\n');

const table = [
  '<!-- rules:start -->',
  '| Rule | Fires when | Does not fire on |',
  '|---|---|---|',
  ...RULE_CATALOG.map(r => `| [\`${r.id}\`](docs/rules.md#${anchor(r.id)}) | ${r.summary} | ${r.skips} |`),
  '<!-- rules:end -->'
].join('\n');

const docPath = path.join(root, 'docs', 'rules.md');
const readmePath = path.join(root, 'README.md');
const readme = fs.readFileSync(readmePath, 'utf8');
if (!/<!-- rules:start -->[\s\S]*<!-- rules:end -->/.test(readme)) throw new Error('README.md is missing the <!-- rules:start --> / <!-- rules:end --> markers');
const nextReadme = readme.replace(/<!-- rules:start -->[\s\S]*<!-- rules:end -->/, table);
const current = fs.existsSync(docPath) ? fs.readFileSync(docPath, 'utf8') : '';

if (check) {
  const stale = [current !== doc + '\n' && 'docs/rules.md', nextReadme !== readme && 'README.md'].filter(Boolean);
  if (stale.length) { console.error(`Out of date: ${stale.join(', ')}. Run \`npm run docs\`.`); process.exit(1); }
  console.log('✔ rule docs are up to date');
} else {
  fs.writeFileSync(docPath, doc + '\n');
  fs.writeFileSync(readmePath, nextReadme);
  console.log(`Wrote docs/rules.md and README rules table (${RULE_CATALOG.length} rules).`);
}
