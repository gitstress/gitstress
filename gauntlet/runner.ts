/**
 * Runs the real analyzer on real repository snapshots for gauntlet.
 * Scoring rules: see ./harness/run_phase.ts. Refresh snapshots: npm run gauntlet:snapshot
 */
import { analyzeVirtualFiles } from '../src/core/analyzer';
import { runPhase } from './harness/run_phase';
import { PHASES } from './phases';

process.exit(runPhase(PHASES.gauntlet, analyzeVirtualFiles as any));
