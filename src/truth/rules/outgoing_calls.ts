/**
 * Outgoing connections in Java, PHP and C#, where the library's default is the problem:
 *  - spring/http-client-no-timeout: `new RestTemplate()` and `HttpClient` requests wait for ever
 *  - php/http-client-no-timeout: curl and Guzzle wait for ever
 *  - dotnet/http-client-per-request: every `new HttpClient()` opens its own connections, and closed ones stay in TIME_WAIT
 *  - dotnet/sync-over-async: `.Result` blocks a thread of the pool that has to run the answer
 */

import type { World } from '../frameworks';
import { label, type Method } from '../program';
import { lineAt, matchBracket, snippet } from '../source';
import type { Finding } from '../types';
import { pathTo } from './query_flow';

export function outgoingCalls(w: World): Finding[] {
  const out: Finding[] = [];
  const add = (m: Method, at: number, f: Pick<Finding, 'ruleId' | 'severity' | 'certainty' | 'title' | 'assumptions' | 'impact' | 'fix' | 'check'> & { facts: string[]; mark: string }, way = pathTo(w, m)) => {
    const file = m.cls.file, line = lineAt(file.code, at), { mark, ...rest } = f;
    if (out.some(x => x.file === file.path && x.line === line)) return;
    out.push({ ...rest, facts: [...f.facts, ...way.fact], file: file.path, line, symbol: m.name, evidence: [{ file: file.path, line, lines: snippet(file, line), label: mark }], ...(way.steps.length ? { trace: [...way.steps, { label: mark, file: file.path, line }] } : {}) });
  };
  const forever = 'When the other server hangs, each request that waits for it keeps its thread. When all threads wait, the service answers nobody.';
  const hang = 'Point the address at a server that accepts connections but never answers (e.g. `nc -l 9999`): the call never returns.';

  for (const cls of w.program.classes) {
    const { bare } = cls, code = cls.file.code, own = code.slice(cls.open, cls.close);
    for (const m of cls.methods) {
      if (m.open < 0) continue;
      const body = bare.slice(m.open, m.close), way = pathTo(w, m);
      if (w.lang === 'java') {
        for (const x of body.matchAll(/\bnew\s+RestTemplate\s*\(\s*\)/g)) if (!/setRequestFactory|setReadTimeout|setConnectTimeout|ReadTimeout|readTimeout/.test(own)) add(m, m.open + x.index!, {
          ruleId: 'spring/http-client-no-timeout', severity: 'medium', certainty: 'proven', mark: 'a client without a timeout', title: 'RestTemplate without a timeout',
          facts: ['`new RestTemplate()` uses the connection class of the JDK, whose connect and read timeouts are 0: wait for ever.', `Nothing in ${cls.name} sets a timeout.`], assumptions: ['The other server can become slow or stop answering.'], impact: forever,
          fix: { summary: 'Set both timeouts.', code: 'var factory = new SimpleClientHttpRequestFactory();\nfactory.setConnectTimeout(3_000);\nfactory.setReadTimeout(10_000);\nvar rest = new RestTemplate(factory);' }, check: hang });
        for (const x of body.matchAll(/\bHttpRequest\s*\.\s*newBuilder\s*\(/g)) if (!/\.timeout\s*\(|\.connectTimeout\s*\(/.test(own) && /java\.net\.http/.test(code)) add(m, m.open + x.index!, {
          ruleId: 'spring/http-client-no-timeout', severity: way.onPath ? 'medium' : 'low', certainty: 'proven', mark: 'a request without a timeout', title: 'HttpClient request without a timeout',
          facts: ['`java.net.http` has no timeout unless the request sets one with `.timeout(…)`.', `Nothing in ${cls.name} sets one.`], assumptions: ['The other server can become slow or stop answering.'], impact: forever,
          fix: { summary: 'Give every request a timeout.', code: 'HttpRequest.newBuilder(uri).timeout(Duration.ofSeconds(10))…' }, check: hang });
      }
      if (w.lang === 'php') {
        for (const x of body.matchAll(/\bcurl_init\s*\(/g)) if (!/CURLOPT_(?:TIMEOUT|LOW_SPEED)/.test(code.slice(m.open, m.close)) && !/CURLOPT_TIMEOUT/.test(own) && /curl_exec/.test(body)) add(m, m.open + x.index!, {
          ruleId: 'php/http-client-no-timeout', severity: way.onPath ? 'high' : 'medium', certainty: 'proven', mark: 'curl without a timeout', title: 'curl request without a timeout',
          facts: ['curl waits for ever unless `CURLOPT_TIMEOUT` is set, and it is not set here.', 'The time limit of PHP does not count waiting for the network on Linux.'], assumptions: ['The other server can become slow or stop answering.'], impact: 'Each PHP process that waits serves nobody else. With a few dozen processes, one hanging server stops the whole site.',
          fix: { summary: 'Set a time limit.', code: 'curl_setopt($ch, CURLOPT_CONNECTTIMEOUT, 3);\ncurl_setopt($ch, CURLOPT_TIMEOUT, 10);' }, check: hang });
        if (/use\s+GuzzleHttp\\Client\b/.test(code)) for (const x of body.matchAll(/\bnew\s+(?:\\?GuzzleHttp\\)?Client\s*(\()?/g)) {
          const open = x[1] ? m.open + x.index! + x[0].length - 1 : -1, args = open >= 0 ? code.slice(open, matchBracket(bare, open)) : '';
          if (/timeout/i.test(own) || /^\(\s*\$/.test(args) || /\.\.\./.test(args)) continue;
          add(m, m.open + x.index!, { ruleId: 'php/http-client-no-timeout', severity: way.onPath ? 'high' : 'medium', certainty: 'proven', mark: 'Guzzle without a timeout', title: 'Guzzle client without a timeout',
            facts: ['Guzzle has no timeout by default (`timeout` is 0: wait for ever).', `Nothing in ${cls.name} sets one.`], assumptions: ['The other server can become slow or stop answering.'], impact: 'Each PHP process that waits serves nobody else. With a few dozen processes, one hanging server stops the whole site.',
            fix: { summary: 'Set a time limit.', code: "new Client(['connect_timeout' => 3, 'timeout' => 10])" }, check: hang });
        }
      }
      if (w.lang === 'cs' && way.onPath) {
        for (const x of body.matchAll(/\bnew\s+HttpClient\s*\(/g)) {
          const close = matchBracket(bare, m.open + x.index! + x[0].length - 1);
          if (/\b_?\w*\s*(?:\?\?=)\s*$|\bstatic\b/.test(body.slice(Math.max(0, x.index! - 60), x.index!)) || (close > 0 && /\w*[hH]andler/.test(bare.slice(m.open + x.index!, close)) && !/new\s+\w*Handler/.test(bare.slice(m.open + x.index!, close)))) continue;
          add(m, m.open + x.index!, { ruleId: 'dotnet/http-client-per-request', severity: 'high', certainty: 'proven', mark: 'a new client for each request', title: 'A new HttpClient for every request',
            facts: [`\`${label(m)}\` creates an HttpClient each time it runs. Each one opens its own connections and shares none.`], assumptions: ['The endpoint is called often: closed connections stay in TIME_WAIT for minutes, and the ports run out.'], impact: 'Every request pays for a new connection. Under load the free ports of the machine run out, and all outgoing calls fail.',
            fix: { summary: 'Take the client from IHttpClientFactory, which shares connections.', code: 'builder.Services.AddHttpClient();\n// in the class: IHttpClientFactory factory\nvar client = factory.CreateClient();' }, check: 'Load the endpoint and count connections in TIME_WAIT (`netstat -an | find "TIME_WAIT"`): the number grows with every request.' });
        }
        for (const x of body.matchAll(/\b(\w+Async)\s*(?:<[^<>()]*>)?\s*\(/g)) {
          const open = m.open + x.index! + x[0].length - 1, close = matchBracket(bare, open); if (close < 0) continue;
          const after = /^\s*(?:\.ConfigureAwait\s*\(\s*false\s*\))?\s*\.\s*(Result\b|Wait\s*\(|GetAwaiter\s*\(\s*\)\s*\.\s*GetResult)/.exec(bare.slice(close + 1, close + 120)); if (!after) continue;
          const blocks = after[1].startsWith('Result') ? 'Result' : after[1].startsWith('Wait') ? 'Wait()' : 'GetAwaiter().GetResult()';
          add(m, m.open + x.index!, { ruleId: 'dotnet/sync-over-async', severity: way.rare ? 'low' : 'medium', certainty: 'proven', mark: `${x[1]}(…).${blocks}`, title: `${x[1]}() blocks a thread until it is finished`,
            facts: [`\`.${blocks}\` holds a thread of the pool while \`${x[1]}\` waits, and \`${x[1]}\` needs another one to go on.`], assumptions: ['Many requests run at the same time.'], impact: 'Each request takes two threads instead of none. When the pool is used up, new threads come at one or two per second, and every request of the server waits.',
            fix: { summary: 'Make the method async and await the call.', code: `await ${x[1]}(…)` }, check: 'Load the endpoint and watch `dotnet-counters monitor System.Runtime`: the queue of the thread pool grows while the processor is idle.' });
        }
      }
    }
  }
  return out;
}
