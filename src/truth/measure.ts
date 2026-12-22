/**
 * Measured saturation: closed-loop concurrency ramp against a running endpoint.
 *
 * Concurrency doubles each stage (1, 2, 4, 8, …). At each stage we record
 * throughput, latency percentiles and errors. The service is saturated when
 * doubling concurrency stops adding throughput and only adds latency (requests
 * are queuing). This is a measurement of the user's real service on real
 * hardware, unlike a static estimate.
 *
 * Integrity check: in a closed loop with no think time, Little's Law requires
 * concurrency ≈ throughput × mean latency. A large gap means the load generator,
 * not the service, was the bottleneck, and the result is flagged.
 */

import http from 'http';
import https from 'https';
import { URL } from 'url';

export interface MeasureOptions {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  start?: number;
  max?: number;
  stageSeconds?: number;
  timeoutMs?: number;
  /** Stop when p99 exceeds this (ms). */
  sloP99Ms?: number | null;
  /** Stop when the error rate exceeds this fraction. */
  maxErrorRate?: number;
  onStage?: (stage: Stage) => void;
}

export interface Stage {
  concurrency: number;
  seconds: number;
  requests: number;
  ok: number;
  errors: number;
  errorKinds: Record<string, number>;
  throughput: number;
  meanMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  /** throughput × mean latency; should be ≈ concurrency (Little's Law). */
  littleL: number;
  /** Added while bisecting the saturation bracket. */
  refine?: boolean;
}

export type StopReason = 'saturation' | 'errors' | 'slo' | 'max-concurrency' | 'unreachable';

export interface MeasureResult {
  url: string;
  method: string;
  stages: Stage[];
  peak: { concurrency: number; throughput: number } | null;
  /** Saturation: N* = peak throughput × unloaded latency. Errors/SLO: highest clean concurrency. */
  saturatesAt: number | null;
  /** [last clean, first failing] concurrency, bisected, for error / SLO limits. */
  range: [number, number] | null;
  stopReason: StopReason;
  verdict: string;
  warnings: string[];
}

export async function measure(opts: MeasureOptions): Promise<MeasureResult> {
  const url = new URL(opts.url);
  const method = (opts.method || 'GET').toUpperCase();
  const max = opts.max ?? 512;
  const stageMs = (opts.stageSeconds ?? 5) * 1000;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const maxErrorRate = opts.maxErrorRate ?? 0.01;
  const lib = url.protocol === 'https:' ? https : http;
  const agent = new lib.Agent({ keepAlive: true, maxSockets: Infinity });
  const warnings: string[] = [];
  const stages: Stage[] = [];

  const fire = () => new Promise<{ ms: number; error?: string }>(resolve => {
    const t0 = performance.now();
    const req = lib.request(url, { method, agent, headers: { ...(opts.body ? { 'content-length': Buffer.byteLength(opts.body).toString() } : {}), ...opts.headers } }, res => {
      res.resume();
      res.on('end', () => {
        const ms = performance.now() - t0;
        const code = res.statusCode ?? 0;
        resolve(code >= 400 ? { ms, error: `HTTP ${code}` } : { ms });
      });
      res.on('error', e => resolve({ ms: performance.now() - t0, error: (e as NodeJS.ErrnoException).code || 'response error' }));
    });
    req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })));
    req.on('error', e => resolve({ ms: performance.now() - t0, error: (e as NodeJS.ErrnoException).code || e.message }));
    if (opts.body) req.write(opts.body);
    req.end();
  });

  // Reachability probe
  const probe = await fire();
  if (probe.error && !probe.error.startsWith('HTTP')) {
    agent.destroy();
    return { url: url.toString(), method, stages, peak: null, saturatesAt: null, range: null, stopReason: 'unreachable', verdict: `Could not reach ${url} (${probe.error}). Start the service and retry.`, warnings };
  }
  if (probe.error) warnings.push(`Probe request returned ${probe.error}; error responses count as failures.`);

  let stopReason: StopReason = 'max-concurrency';
  let queuedStages = 0;
  let fastestMean = Infinity;
  let c = Math.max(1, opts.start ?? 1);

  // A stage is "queued" when mean latency exceeds 2× the fastest seen so far. Past the knee N*,
  // latency grows in proportion to concurrency (Little's Law), so at 2 × N* it has doubled: requests
  // spend at least as long waiting as being served. Two queued stages in a row = saturated.
  // Latency is used rather than throughput gains because one noisy throughput reading must not
  // make a saturated service look like it is still scaling.
  const isQueued = (s: Stage) => s.ok > 0 && s.meanMs > fastestMean * 2;

  while (c <= max) {
    const stage = await runStage(fire, c, stageMs);
    stages.push(stage);
    opts.onStage?.(stage);

    const errorRate = stage.requests ? stage.errors / stage.requests : 1;
    if (errorRate > maxErrorRate) { stopReason = 'errors'; break; }
    if (opts.sloP99Ms && stage.p99Ms > opts.sloP99Ms) { stopReason = 'slo'; break; }

    queuedStages = isQueued(stage) ? queuedStages + 1 : 0;
    if (stage.ok > 0) fastestMean = Math.min(fastestMean, stage.meanMs);
    if (queuedStages >= 2) { stopReason = 'saturation'; break; }
    c *= 2;
  }

  // Reached --max with the last stage already queued: saturated, not "still scaling".
  if (stopReason === 'max-concurrency' && queuedStages >= 1) stopReason = 'saturation';

  // Saturation point. For a closed system the knee is N* = X_max × R_0: peak throughput times the
  // no-queueing service time — asymptotic bound analysis (Lazowska et al., "Quantitative System
  // Performance", ch. 5). Below N* requests rarely wait; above it they queue. R_0 is the fastest mean
  // latency seen up to the peak, not just the first stage: an idle process can be slower than a busy
  // one (timer coalescing, CPU power states). Both inputs are measured.
  let range: [number, number] | null = null;
  let kneeFormula: string | null = null;

  // Error / SLO limits are hard cutoffs: bisect the doubling bracket to locate them exactly.
  const isBad = (s: Stage) =>
    (s.requests ? s.errors / s.requests : 1) > maxErrorRate || (!!opts.sloP99Ms && s.p99Ms > opts.sloP99Ms);
  if (stopReason === 'errors' || stopReason === 'slo') {
    const firstBad = stages.findIndex(isBad);
    if (firstBad > 0) {
      let lo = stages[firstBad - 1].concurrency;
      let hi = stages[firstBad].concurrency;
      while (hi - lo > Math.max(1, Math.floor(lo * 0.25))) {
        const mid = Math.floor((lo + hi) / 2);
        const stage = { ...(await runStage(fire, mid, stageMs)), refine: true };
        stages.push(stage);
        opts.onStage?.(stage);
        if (isBad(stage)) hi = mid; else lo = mid;
      }
      range = [lo, hi];
    }
  }
  agent.destroy();

  for (const s of stages) {
    if (s.requests > 20 && s.littleL < s.concurrency * 0.7) {
      warnings.push(`At concurrency ${s.concurrency}, throughput × latency = ${s.littleL.toFixed(1)} (expected ≈ ${s.concurrency}). The load generator may have been the bottleneck; run it on another machine to confirm.`);
      break;
    }
  }

  const healthy = stages.filter(s => s.requests && s.errors / s.requests <= maxErrorRate && (!opts.sloP99Ms || s.p99Ms <= opts.sloP99Ms));
  const peakStage = healthy.reduce<Stage | null>((best, s) => (!best || s.throughput > best.throughput ? s : best), null);
  let saturatesAt: number | null = range ? range[0] : null;
  const upToPeak = peakStage ? healthy.filter(st => st.concurrency <= peakStage.concurrency && st.ok > 0) : [];
  const baseMean = upToPeak.length ? Math.min(...upToPeak.map(st => st.meanMs)) : (stages[0]?.meanMs ?? 0);
  const ms = (v: number) => (v < 10 ? v.toFixed(1) : String(Math.round(v)));
  if (stopReason === 'saturation' && peakStage) {
    const nStar = peakStage.throughput * (baseMean / 1000);
    saturatesAt = Math.max(1, Math.round(nStar));
    kneeFormula = `${Math.round(peakStage.throughput)} req/s peak × ${ms(baseMean)} ms fastest latency = ${nStar.toFixed(1)}`;
  }
  const ramp = stages.filter(s => !s.refine);
  const last = ramp[ramp.length - 1];
  const failing = stages.find(s => s.concurrency === range?.[1]) ?? last;

  const verdict = (() => {
    const peak = peakStage ? `${Math.round(peakStage.throughput)} req/s at concurrency ${peakStage.concurrency}` : 'no healthy stage';
    const bracket = range ? (range[1] - range[0] > 1 ? ` (limit lies between ${range[0]} and ${range[1]})` : '') : '';
    switch (stopReason) {
      case 'saturation':
        return `Saturates at ~${saturatesAt} concurrent requests (${kneeFormula}). Throughput plateaus at ~${Math.round(peakStage!.throughput)} req/s; beyond that, extra requests only queue (mean latency ${ms(baseMean)} ms without queueing → ${ms(last.meanMs)} ms at ${last.concurrency}).`;
      case 'errors':
        return saturatesAt === null
          ? `Errors above ${(maxErrorRate * 100).toFixed(0)}% from the first stage (${Object.entries(last.errorKinds).map(([k, v]) => `${k}×${v}`).join(', ')}). Fix the endpoint before measuring capacity.`
          : `Fails at ~${failing.concurrency} concurrent requests: errors above ${(maxErrorRate * 100).toFixed(0)}% (${Object.entries(failing.errorKinds).map(([k, v]) => `${k}×${v}`).join(', ')}). Clean up to ${saturatesAt}${bracket}. Peak ${peak}.`;
      case 'slo':
        return saturatesAt === null
          ? `p99 exceeds ${opts.sloP99Ms} ms even at concurrency ${stages[0].concurrency}.`
          : `p99 exceeds ${opts.sloP99Ms} ms above ~${saturatesAt} concurrent requests${bracket}. Peak ${peak}.`;
      default:
        return `Still scaling at the maximum tested concurrency (${last?.concurrency}). Peak ${peak}. Raise --max to find the limit.`;
    }
  })();
  stages.sort((a, b) => a.concurrency - b.concurrency);

  return { url: url.toString(), method, stages, peak: peakStage ? { concurrency: peakStage.concurrency, throughput: peakStage.throughput } : null, saturatesAt, range, stopReason, verdict, warnings };
}

async function runStage(fire: () => Promise<{ ms: number; error?: string }>, concurrency: number, stageMs: number): Promise<Stage> {
  const latencies: number[] = [];
  const errorKinds: Record<string, number> = {};
  let errors = 0;
  const t0 = performance.now();
  const deadline = t0 + stageMs;

  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (performance.now() < deadline) {
      const r = await fire();
      if (r.error) {
        errors++;
        errorKinds[r.error] = (errorKinds[r.error] || 0) + 1;
      } else {
        latencies.push(r.ms);
      }
    }
  }));

  const seconds = (performance.now() - t0) / 1000;
  latencies.sort((a, b) => a - b);
  const pct = (p: number) => (latencies.length ? latencies[Math.min(latencies.length - 1, Math.floor(p * latencies.length))] : 0);
  const mean = latencies.length ? latencies.reduce((a, b) => a + b, 0) / latencies.length : 0;
  const throughput = latencies.length / seconds;
  return {
    concurrency,
    seconds,
    requests: latencies.length + errors,
    ok: latencies.length,
    errors,
    errorKinds,
    throughput,
    meanMs: mean,
    p50Ms: pct(0.5),
    p95Ms: pct(0.95),
    p99Ms: pct(0.99),
    littleL: throughput * (mean / 1000)
  };
}

/** True for loopback / private-network hosts. Load against anything else needs explicit consent. */
export function isLocalTarget(rawUrl: string): boolean {
  const host = new URL(rawUrl).hostname.replace(/^\[|\]$/g, '');
  return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || /^127\./.test(host) ||
    /^10\./.test(host) || /^192\.168\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host) || host === 'host.docker.internal';
}
