/**
 * Saved measurements and capacity comparisons (for CI: "did this change lower capacity?").
 *
 * Single measurements are noisy, so a saved measurement holds several runs and the
 * comparison uses medians. The gate is on peak throughput, the most stable number.
 */

import type { MeasureResult } from './measure';

export interface RunSummary {
  peakThroughput: number | null; saturatesAt: number | null; stopReason: string;
  /** The whole curve, so that a saved file can be looked at later. Files from before 0.13 do not have it. */
  stages?: MeasureResult['stages']; verdict?: string; warnings?: string[];
}

export interface SavedMeasurement {
  tool: 'gitstress';
  kind: 'measurement';
  version: string;
  savedAt: string;
  url: string;
  method: string;
  commit?: string;
  runs: RunSummary[];
  median: { peakThroughput: number | null; saturatesAt: number | null };
}

const median = (xs: Array<number | null>): number | null => {
  const v = xs.filter((x): x is number => typeof x === 'number').sort((a, b) => a - b);
  return v.length ? v[Math.floor((v.length - 1) / 2)] : null;
};

export function summarize(results: MeasureResult[], version: string, commit?: string): SavedMeasurement {
  const runs = results.map(r => ({ peakThroughput: r.peak ? Math.round(r.peak.throughput) : null, saturatesAt: r.saturatesAt, stopReason: r.stopReason, verdict: r.verdict, warnings: r.warnings, stages: r.stages }));
  return {
    tool: 'gitstress',
    kind: 'measurement',
    version,
    savedAt: new Date().toISOString(),
    url: results[0]?.url ?? '',
    method: results[0]?.method ?? 'GET',
    ...(commit ? { commit } : {}),
    runs,
    median: { peakThroughput: median(runs.map(r => r.peakThroughput)), saturatesAt: median(runs.map(r => r.saturatesAt)) }
  };
}

export interface Comparison { peakChangePct: number | null; saturationChangePct: number | null; dropped: boolean; text: string }

export function compare(base: SavedMeasurement, current: SavedMeasurement, failOnDropPct: number | null): Comparison {
  const pct = (a: number | null, b: number | null) => (a && b !== null ? ((b - a) / a) * 100 : null);
  const peakChangePct = pct(base.median.peakThroughput, current.median.peakThroughput);
  const saturationChangePct = pct(base.median.saturatesAt, current.median.saturatesAt);
  const dropped = failOnDropPct !== null && peakChangePct !== null && peakChangePct < -failOnDropPct;
  const fmt = (v: number | null) => (v === null ? 'n/a' : `${v > 0 ? '+' : ''}${v.toFixed(1)}%`);
  const text = [
    `Peak throughput: ${base.median.peakThroughput ?? '—'} → ${current.median.peakThroughput ?? '—'} req/s (${fmt(peakChangePct)})`,
    `Saturation point: ${base.median.saturatesAt ?? '—'} → ${current.median.saturatesAt ?? '—'} concurrent (${fmt(saturationChangePct)})`,
    `Medians of ${base.runs.length} baseline run(s) and ${current.runs.length} current run(s).`,
    ...(failOnDropPct !== null ? [dropped ? `FAIL: peak throughput dropped more than ${failOnDropPct}%.` : `OK: within the ${failOnDropPct}% allowed drop.`] : [])
  ].join('\n');
  return { peakChangePct, saturationChangePct, dropped, text };
}
