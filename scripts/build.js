import esbuild from 'esbuild';
import { spawnSync } from 'child_process';
import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

fs.mkdirSync(path.join(rootDir, 'dist'), { recursive: true });

try {
  // CLI
  esbuild.buildSync({
    entryPoints: [path.join(rootDir, 'bin', 'gitstress.ts')],
    bundle: true,
    platform: 'node',
    target: 'node18',
    format: 'esm',
    outfile: path.join(rootDir, 'dist', 'gitstress.js'),
  });
  console.log('Built dist/gitstress.js (CLI)');

  // Library: import { scanGitHubRepo, measure } from 'gitstress'
  esbuild.buildSync({
    entryPoints: [path.join(rootDir, 'src', 'truth', 'index.ts')],
    bundle: true,
    platform: 'node',
    target: 'node18',
    format: 'esm',
    packages: 'external',
    outfile: path.join(rootDir, 'dist', 'lib', 'index.js'),
  });
  console.log('Built dist/lib/index.js (library)');

  fs.rmSync(path.join(rootDir, 'dist', 'types'), { recursive: true, force: true });
  const tscBin = createRequire(import.meta.url).resolve('typescript/bin/tsc');
  const tsc = spawnSync(process.execPath, [tscBin, '-p', 'tsconfig.lib.json'], { cwd: rootDir, stdio: 'inherit' });
  if (tsc.status !== 0) throw new Error('Type declaration build failed');
  console.log('Built dist/types (type declarations)');
} catch (err) {
  console.error('Build failed:', err);
  process.exit(1);
}
