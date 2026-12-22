import path from 'path';
import { fileURLToPath } from 'url';
import type { PhaseConfig } from './harness/run_phase';

const dir = path.dirname(fileURLToPath(import.meta.url));

export const PHASES: Record<string, PhaseConfig> = {
  gauntlet: {
    title: 'GAUNTLET: 20-REPO COMPOSE STACKS',
    manifestPath: path.join(dir, 'manifest.json'),
    mode: 'detect',
    expectedRuntime: null // mixed runtimes
  },
  phase1: {
    title: 'PHASE 1: TYPESCRIPT / NODE.JS',
    manifestPath: path.join(dir, 'phase1_typescript.json'),
    mode: 'detect',
    expectedRuntime: 'node-http'
  },
  phase2: {
    title: 'PHASE 2: GO',
    manifestPath: path.join(dir, 'phase2_go.json'),
    mode: 'detect',
    expectedRuntime: 'go-http'
  },
  phase3: {
    title: 'PHASE 3: PYTHON',
    manifestPath: path.join(dir, 'phase3_python.json'),
    mode: 'detect',
    expectedRuntime: 'python-http'
  },
  phase4: {
    title: 'PHASE 4: PHP / LARAVEL',
    manifestPath: path.join(dir, 'phase4_php.json'),
    mode: 'detect',
    expectedRuntime: null // WorkloadRuntime has no PHP value
  },
  phase5: {
    title: 'PHASE 5: RUST',
    manifestPath: path.join(dir, 'phase5_rust.json'),
    mode: 'detect',
    expectedRuntime: 'rust-tokio'
  },
  phase6: {
    title: 'PHASE 6: ARCHITECTURAL REFUSALS',
    manifestPath: path.join(dir, 'phase6_refusal.json'),
    mode: 'refuse'
  }
};
