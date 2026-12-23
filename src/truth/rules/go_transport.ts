/**
 * go/default-transport-idle-pool
 *
 * Go's net/http DefaultTransport keeps at most 2 idle connections per host
 * (net/http: DefaultMaxIdleConnsPerHost = 2). With more than 2 concurrent
 * requests to one upstream, extra connections are closed after each request
 * and reopened on the next one: TCP + TLS handshakes per request and
 * TIME_WAIT buildup.
 *
 * Fires on code that provably uses DefaultTransport:
 *  - httputil.NewSingleHostReverseProxy(...) whose `.Transport` is never assigned in the file,
 *  - &httputil.ReverseProxy{...} / http.Client{...} literals without a `Transport:` field,
 *  - http.Get/Post/PostForm/Head and http.DefaultClient,
 *  - `Transport: http.DefaultTransport`.
 * Suppressed when code replaces http.DefaultTransport or raises its MaxIdleConnsPerHost.
 */

import { enclosingFunction, lineAt, matchBracket, objectKeys, snippet, type SourceFile } from '../source';
import type { Finding } from '../types';
import { goFunctions, goOnRequestPath } from './context';
import { discardedResponses } from './go_net';

const MUTATES_DEFAULT = /\bhttp\.DefaultTransport\s*=[^=]|DefaultTransport\.\(\*http\.Transport\)\.MaxIdleConnsPerHost\s*=/;

interface Trigger { offset: number; kind: 'proxy' | 'client' | 'helper' | 'explicit'; text: string; inHandler?: boolean }

export function goDefaultTransport(files: SourceFile[]): Finding[] {
  const goFiles = files.filter(f => f.lang === 'go');
  // Only changes to DefaultTransport itself matter; tuning a separate Transport does not affect it.
  if (goFiles.some(f => MUTATES_DEFAULT.test(f.code))) return [];

  const findings: Finding[] = [];
  for (const file of goFiles) {
    const code = file.code;
    const triggers: Trigger[] = [];

    for (const m of code.matchAll(/(\w+)\s*:?=\s*httputil\.NewSingleHostReverseProxy\s*\(/g)) {
      if (new RegExp(`\\b${m[1]}\\.Transport\\s*=`).test(code)) continue;
      triggers.push({ offset: m.index ?? 0, kind: 'proxy', text: 'httputil.NewSingleHostReverseProxy' });
    }
    // Composite literals only: gofmt writes `T{` with no space, while `func f() *T {` has one.
    for (const m of code.matchAll(/&?httputil\.ReverseProxy\{/g)) {
      const open = (m.index ?? 0) + m[0].length - 1;
      const keys = objectKeys(code, open);
      if (keys && !keys.some(k => k.key === 'Transport')) {
        triggers.push({ offset: m.index ?? 0, kind: 'proxy', text: 'httputil.ReverseProxy{} without Transport' });
      }
    }
    for (const m of code.matchAll(/&?http\.Client\{/g)) {
      const open = (m.index ?? 0) + m[0].length - 1;
      if (matchBracket(code, open) < 0) continue;
      // `c := http.Client{…}` with `c.Transport = …` later: what it uses is decided there
      const target = code.slice(Math.max(0, (m.index ?? 0) - 80), m.index).match(/([\w.]+)[ \t]*:?=[ \t]*$/)?.[1];
      if (target && new RegExp(`(?<![\\w.])${target.replace(/\./g, '\\.')}\\.Transport\\s*=[^=]`).test(code)) continue;
      const keys = objectKeys(code, open);
      if (keys && !keys.some(k => k.key === 'Transport')) {
        triggers.push({ offset: m.index ?? 0, kind: 'client', text: 'http.Client{} without Transport' });
      }
    }
    for (const m of code.matchAll(/\bhttp\.(Get|Post|PostForm|Head)\s*\(|\bhttp\.DefaultClient\b/g)) {
      triggers.push({ offset: m.index ?? 0, kind: 'helper', text: m[0].replace(/\s*\($/, '') });
    }
    for (const m of code.matchAll(/Transport\s*:\s*http\.DefaultTransport\b(?!\s*\.)/g)) {
      triggers.push({ offset: m.index ?? 0, kind: 'explicit', text: 'Transport: http.DefaultTransport' });
    }
    // `transport := http.DefaultTransport` used as it is, not as the base for a clone
    for (const m of code.matchAll(/([\w.]+)[ \t]*:?=[ \t]*http\.DefaultTransport\b(?![ \t]*\.)/g)) {
      const name = m[1].replace(/\./g, '\\.');
      if (new RegExp(`(?<![\\w.])${name}\\.(?:\\(\\*?http\\.Transport\\)|Clone\\()`).test(code)) continue;
      triggers.push({ offset: m.index ?? 0, kind: 'explicit', text: `${m[1]} = http.DefaultTransport` });
    }

    // A discarded response is never closed, so its connection cannot be reused whatever the pool size:
    // go/response-body-not-closed reports that, and a larger pool would not help.
    const thrownAway = discardedResponses(code);
    for (let i = triggers.length - 1; i >= 0; i--) {
      const t = triggers[i];
      const name = t.kind === 'client' ? code.slice(Math.max(0, t.offset - 80), t.offset).match(/([\w.]+)[ \t]*:?=[ \t]*$/)?.[1] : undefined;
      if (thrownAway.some(d => d.at === t.offset || d.client === name) && !(name && new RegExp(`=[ \\t]*${name.replace(/\./g, '\\.')}\\.(?:Do|Get|Post|PostForm|Head)\\(`).test(code.replace(/_[ \t]*,[ \t]*\w+[ \t]*:?=/g, '      ')))) triggers.splice(i, 1);
    }

    // Over HTTPS, Go negotiates HTTP/2 when the server offers it, and one connection then carries
    // all requests: the idle limit does not apply. A file that only names https:// hosts proves nothing.
    const plainHttp = /["`]http:\/\//.test(code);
    if (!plainHttp && /["`]https:\/\//.test(code)) {
      for (let i = triggers.length - 1; i >= 0; i--) if (triggers[i].kind !== 'proxy') triggers.splice(i, 1);
    }
    if (!triggers.length) continue;

    // Serving path: the call runs inside an HTTP handler, or the file implements a proxy/handler
    // (ServeHTTP). There, concurrency to the upstream equals incoming request concurrency.
    const funcs = goFunctions(code);
    // A client made at startup is on the request path when a handler in this file calls it.
    const clients = [...code.matchAll(/([\w.]+)[ \t]*:?=[ \t]*&?http\.Client\{/g)].map(m => ({ name: m[1], from: m.index!, to: matchBracket(code, m.index! + m[0].length - 1) }));
    const calledInHandler = (name: string) => [...code.matchAll(new RegExp(`(?<![\\w.])${name.replace(/\./g, '\\.')}\\.(?:Do|Get|Post|PostForm|Head)\\s*\\(`, 'g'))].some(u => goOnRequestPath(code, funcs, u.index!));
    for (const t of triggers) {
      const client = clients.find(c => t.offset >= c.from && t.offset <= c.to);
      t.inHandler = goOnRequestPath(code, funcs, t.offset) || (!!client && calledInHandler(client.name));
    }

    // One finding per file: the strongest trigger, with the others listed as extra evidence.
    const rank = { proxy: 0, explicit: 1, client: 2, helper: 3 } as const;
    triggers.sort((a, b) => Number(b.inHandler) - Number(a.inHandler) || rank[a.kind] - rank[b.kind] || a.offset - b.offset);
    const primary = triggers[0];
    const line = lineAt(code, primary.offset);
    const isProxy = primary.kind === 'proxy';
    const onRequestPath = isProxy || !!primary.inHandler;
    const others = triggers.slice(1, 4);

    findings.push({
      ruleId: 'go/default-transport-idle-pool',
      severity: onRequestPath ? 'high' : 'low',
      certainty: isProxy ? 'proven' : 'likely',
      title: isProxy
        ? 'Reverse proxy uses http.DefaultTransport: only 2 idle connections kept per upstream'
        : `Outbound HTTP uses http.DefaultTransport (${primary.text}): only 2 idle connections kept per host`,
      file: file.path,
      line,
      symbol: enclosingFunction(file, primary.offset),
      evidence: [
        { file: file.path, line, lines: snippet(file, line), label: primary.text },
        ...others.map(t => {
          const l = lineAt(code, t.offset);
          return { file: file.path, line: l, lines: snippet(file, l), label: t.text };
        })
      ],
      facts: [
        `${file.path}:${line} sends requests through http.DefaultTransport (${primary.text}).`,
        'Go net/http sets DefaultMaxIdleConnsPerHost = 2, and no code in this repo replaces http.DefaultTransport or raises its MaxIdleConnsPerHost.',
        ...(isProxy ? ['A single-host reverse proxy sends every request to one upstream host, so all its concurrency hits that limit.'] : []),
        ...(!isProxy && primary.inHandler ? ['The call runs while serving an HTTP request, so outbound concurrency rises with incoming traffic.'] : [])
      ],
      assumptions: onRequestPath
        ? [
            'More than 2 requests to the same upstream are in flight at once (normal under real traffic).',
            'The upstream is reached over HTTP/1.1. With HTTP/2 (which Go negotiates over HTTPS when offered) one connection carries all requests and this limit does not matter.'
          ]
        : ['This client sends more than 2 concurrent requests to the same host. It is not on an HTTP request path, so this may be a one-off call where the limit never matters.'],
      impact: 'Past 2 concurrent requests per host, connections are closed after use and redialed: extra TCP/TLS handshakes add latency, and TIME_WAIT sockets pile up until the OS runs out of ephemeral ports.',
      fix: {
        summary: 'Use a dedicated Transport sized for your concurrency (and reuse one client; do not create a client per request).',
        code: [
          't := http.DefaultTransport.(*http.Transport).Clone()',
          't.MaxIdleConns = 256',
          't.MaxIdleConnsPerHost = 256 // ≥ peak concurrent requests to one upstream',
          isProxy ? 'proxy.Transport = t' : 'client := &http.Client{Transport: t, Timeout: 30 * time.Second}'
        ].join('\n')
      },
      check: 'Under load, run `ss -tan state time-wait | wc -l` (Linux) or `netstat -an | find "TIME_WAIT"` (Windows): a count that climbs with traffic confirms it.'
    });
  }
  return findings;
}
