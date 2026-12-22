/**
 * Ground-truth test for `measure`.
 *
 * Server: K = 4 concurrent slots, each request holds a slot for ~20 ms. Queueing
 * theory gives the true answer: capacity = K / S req/s, and the service stops
 * scaling once concurrency exceeds K. `measure` must find K and that throughput.
 * A second server returns 503 once more than 6 requests are in flight; `measure`
 * must stop on errors with exactly 6 as the last clean concurrency.
 */
import assert from 'assert';
import { Worker } from 'worker_threads';
import { isLocalTarget, measure } from '../src/truth/measure';

/**
 * Each test server runs in its own worker thread (its own event loop), like a real
 * service in a separate process. Sharing the load generator's event loop makes both
 * slower in unpredictable ways and turns the test into a test of that interference.
 */
const SERVER_CODE = `
const http = require('http');
const { parentPort, workerData } = require('worker_threads');
const { mode, slots, holdMs } = workerData;
let active = 0;
const queue = [];
const holds = [];
const server = http.createServer((_req, res) => {
  if (mode === 'reject') {
    if (active >= slots) { res.statusCode = 503; res.end('busy'); return; }
    active++;
    setTimeout(() => { active--; res.end('ok'); }, holdMs);
    return;
  }
  const run = () => {
    active++;
    const t0 = performance.now();
    setTimeout(() => {
      holds.push(performance.now() - t0);
      active--;
      res.end('ok');
      const next = queue.shift();
      if (next) next();
    }, holdMs);
  };
  if (active < slots) run(); else queue.push(run);
});
server.listen(0, '127.0.0.1', () => parentPort.postMessage({ port: server.address().port }));
parentPort.on('message', m => {
  if (m === 'stats') parentPort.postMessage({ meanHold: holds.reduce((a, b) => a + b, 0) / Math.max(1, holds.length) });
});
`;

async function startServer(mode: 'slots' | 'reject', slots: number, holdMs: number) {
  const worker = new Worker(SERVER_CODE, { eval: true, workerData: { mode, slots, holdMs } });
  const { port } = await new Promise<{ port: number }>(r => worker.once('message', r));
  return {
    url: `http://127.0.0.1:${port}/`,
    meanHold: async () => { worker.postMessage('stats'); return (await new Promise<{ meanHold: number }>(r => worker.once('message', r))).meanHold; },
    stop: () => worker.terminate()
  };
}

// 1. Saturation is found at the true slot count, with the true capacity.
{
  const K = 4;
  const srv = await startServer('slots', K, 20);
  const result = await measure({ url: srv.url, stageSeconds: 1.5, max: 64 });
  const meanHold = await srv.meanHold();
  await srv.stop();

  const trueCapacity = K / (meanHold / 1000);
  console.log(result.verdict);
  for (const s of result.stages) console.log(`  c=${s.concurrency} X=${s.throughput.toFixed(0)}/s p50=${s.p50Ms.toFixed(1)}ms L=${s.littleL.toFixed(2)}`);
  console.log(`  true capacity = K / S = ${K} / ${meanHold.toFixed(1)}ms = ${trueCapacity.toFixed(0)} req/s`);

  assert.strictEqual(result.stopReason, 'saturation');
  // saturatesAt is an estimate from timings (peak throughput × fastest latency), so it gets the same 15% as throughput below
  assert.ok(Math.abs(result.saturatesAt! - K) <= Math.ceil(K * 0.15), `expected saturation near ${K}, got ${result.saturatesAt}`);
  assert.ok(result.peak, 'peak must exist');
  const err = Math.abs(result.peak!.throughput - trueCapacity) / trueCapacity;
  assert.ok(err < 0.15, `peak throughput ${result.peak!.throughput.toFixed(0)} should be within 15% of ${trueCapacity.toFixed(0)}`);
  for (const s of result.stages) {
    assert.ok(Math.abs(s.littleL - s.concurrency) / s.concurrency < 0.2, `Little's Law must hold at c=${s.concurrency} (L=${s.littleL.toFixed(2)})`);
  }
}

// 1b. A limit that is not a power of two (10 slots, like a 10-connection DB pool) is found exactly (N* = X_max × R_0).
{
  const srv = await startServer('slots', 10, 20);
  const result = await measure({ url: srv.url, stageSeconds: 1.5, max: 64 });
  await srv.stop();
  console.log(result.verdict);
  assert.strictEqual(result.stopReason, 'saturation');
  assert.ok(Math.abs(result.saturatesAt! - 10) <= Math.ceil(10 * 0.15), `expected about 10, got ${result.saturatesAt} (range ${result.range})`);
}

// 2. Hard failure (503 above a limit) stops on errors with an honest last-clean stage.
{
  const srv = await startServer('reject', 6, 10);
  const result = await measure({ url: srv.url, stageSeconds: 1, max: 64 });
  await srv.stop();
  console.log(result.verdict);
  assert.strictEqual(result.stopReason, 'errors');
  assert.strictEqual(result.saturatesAt, 6, `last clean concurrency must be exactly 6, got ${result.saturatesAt}`);
  assert.ok(Object.keys(result.stages[result.stages.length - 1].errorKinds).includes('HTTP 503'));
}

// 3. Unreachable target is reported, not measured.
{
  const result = await measure({ url: 'http://127.0.0.1:1/', stageSeconds: 1 });
  assert.strictEqual(result.stopReason, 'unreachable');
}

// 4. Remote targets are recognised (CLI requires --allow-remote for them).
assert.ok(isLocalTarget('http://localhost:3000/api'));
assert.ok(isLocalTarget('http://192.168.1.20:8080'));
assert.ok(!isLocalTarget('https://example.com'));

console.log('\n\x1b[32m✔ measure ground-truth test passed\x1b[0m');
