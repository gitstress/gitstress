/**
 * Runs the real analyzer on real repository snapshots for phase1.
 * Scoring rules: see ./harness/run_phase.ts. Refresh snapshots: npm run gauntlet:snapshot
 */
import { analyzeVirtualFiles } from '../src/core/analyzer';
import { runPhase } from './harness/run_phase';
import { PHASES } from './phases';

process.exit(runPhase(PHASES.phase1, analyzeVirtualFiles as any));
