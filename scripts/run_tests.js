import { spawnSync } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

// `node scripts/run_tests.js`         evidence-based engine (default, what ships)
// `node scripts/run_tests.js legacy`  previous model-based engine and its gauntlet (needs snapshots)
const SUITES = {
  default: [
    'test/scan_rules_test.ts',
    'test/scan_rules_more_test.ts',
    'test/frameworks_test.ts',
    'test/document_db_test.ts',
    'test/prove_test.ts',
    'test/formats_test.ts',
    'test/agents_test.ts',
    'test/tarball_test.ts',
    'test/measure_test.ts',
    'scripts/gen_docs.ts --check'
  ],
  legacy: [
    'gauntlet/runner.ts',
    'gauntlet/phase1_runner.ts',
    'gauntlet/phase2_runner.ts',
    'gauntlet/phase3_runner.ts',
    'gauntlet/phase4_runner.ts',
    'gauntlet/phase5_runner.ts',
    'gauntlet/phase6_runner.ts',
    'test/queuing_network_test.ts',
    'test/multiline_orm_test.ts'
  ]
};

const which = process.argv[2] === 'legacy' ? 'legacy' : 'default';
console.log(`Running GitStress test suites (${which})...`);

for (const suite of SUITES[which]) {
  const [file, ...args] = suite.split(' ');
  console.log(`\n▶ ${suite}`);
  const res = spawnSync('npx', ['tsx', path.join(rootDir, file), ...args], { cwd: rootDir, stdio: 'inherit', shell: true });
  if (res.status !== 0) {
    console.error(`✖ ${suite} failed with exit code ${res.status}`);
    process.exit(res.status || 1);
  }
}

console.log('\n✔ All test suites passed\n');
