/**
 * Go networking rules.
 *
 * go/http-client-no-timeout
 *   http.Client{} without Timeout, http.Get/Post/…, http.DefaultClient: Go's default
 *   client never times out. Skipped when the function sets a context deadline
 *   (context.WithTimeout / WithDeadline) or the client's Timeout is assigned later.
 *
 * go/http-server-no-timeouts
 *   http.ListenAndServe(…) or an http.Server{} without ReadHeaderTimeout/ReadTimeout,
 *   and gin's r.Run(): slow clients hold connections and goroutines indefinitely.
 *
 * go/response-body-not-closed
 *   `resp, err := client.Do(…)` (or http.Get, …) whose resp.Body is never closed in the
 *   function, and resp is not returned or handed to another function.
 */

import { lineAt, matchBracket, objectKeys, snippet, type SourceFile } from '../source';
import type { Finding } from '../types';
import { goFunctionAt, goFunctions, goOnRequestPath } from './context';

export function goHttpClientNoTimeout(files: SourceFile[]): Finding[] {
  const findings: Finding[] = [];
  for (const file of files) {
    if (file.lang !== 'go') continue;
    const code = file.code;
    const funcs = goFunctions(code);
    const hits: Array<{ at: number; what: string }> = [];

    for (const m of code.matchAll(/(?:(\w+)\s*:?=\s*)?&?http\.Client\{/g)) {
      const open = m.index! + m[0].length - 1;
      const keys = objectKeys(code, open);
      if (!keys || keys.some(k => k.key === 'Timeout')) continue;
      if (m[1] && new RegExp(`\\b${m[1]}\\.Timeout\\s*=`).test(code)) continue;
      hits.push({ at: m.index!, what: 'http.Client{} without Timeout' });
    }
    for (const m of code.matchAll(/\bhttp\.(Get|Post|PostForm|Head)\s*\(|\bhttp\.DefaultClient\.(Do|Get|Post|PostForm|Head)\s*\(/g)) {
      hits.push({ at: m.index!, what: m[0].replace(/\s*\($/, '') });
    }

    // Requests built with a context the caller passes in (not Background/TODO) may carry the
    // caller's deadline, which a one-file scan cannot see: unprovable, so the rule stays quiet.
    const callerContext = /(?:NewRequestWithContext|\.WithContext)\(\s*(?!context\.(?:Background|TODO)\(\))[A-Za-z_]\w*/;
    const fileUsesCallerContext = callerContext.test(code);

    const reported = new Set<number>();
    for (const h of hits) {
      const fn = goFunctionAt(funcs, h.at);
      const body = fn ? code.slice(fn.bodyOpen, fn.bodyClose) : '';
      if (/context\.With(Timeout|Deadline)\s*\(/.test(body)) continue;
      const isHelper = /^http\.(Get|Post|PostForm|Head)$/.test(h.what); // cannot take a context
      if (!isHelper && (callerContext.test(body) || (h.what.startsWith('http.Client{}') && fileUsesCallerContext))) continue;
      const line = lineAt(code, h.at);
      if (reported.has(line)) continue;
      reported.add(line);
      const onPath = goOnRequestPath(code, funcs, h.at);
      findings.push({
        ruleId: 'go/http-client-no-timeout',
        severity: onPath ? 'high' : 'low',
        certainty: 'proven',
        title: `Outbound HTTP call with no timeout (${h.what})`,
        file: file.path,
        line,
        symbol: fn ? (fn.signature.match(/func\s*(?:\([^)]*\)\s*)?(\w+)/)?.[1] ?? null) : null,
        evidence: [{ file: file.path, line, lines: snippet(file, line), label: h.what }],
        facts: [
          `${file.path}:${line} sends HTTP requests through a client with no Timeout.`,
          'Go\'s http.Client has no timeout by default (Timeout: 0 means none), and this function sets no context deadline.',
          ...(onPath ? ['The call runs while serving an HTTP request.'] : [])
        ],
        assumptions: ['The remote server can be slow or stop responding (any network dependency eventually does).'],
        impact: 'When the upstream hangs, each call waits forever, holding a goroutine, a connection and, on the request path, the incoming request. Under load these pile up until memory or file descriptors run out.',
        fix: {
          summary: 'Give the client a Timeout, or pass a context with a deadline to the request.',
          code: 'client := &http.Client{Timeout: 10 * time.Second}\n// or per request:\nctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)\ndefer cancel()\nreq, _ := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)'
        },
        check: 'Point the upstream URL at a server that accepts connections but never answers (e.g. `nc -l 9999`): the call never returns.'
      });
    }
  }
  return findings;
}

export function goHttpServerNoTimeouts(files: SourceFile[]): Finding[] {
  const findings: Finding[] = [];
  for (const file of files) {
    if (file.lang !== 'go') continue;
    const code = file.code;
    const hits: Array<{ at: number; what: string }> = [];

    for (const m of code.matchAll(/\bhttp\.ListenAndServe(TLS)?\s*\(/g)) hits.push({ at: m.index!, what: `http.ListenAndServe${m[1] ?? ''}` });
    for (const m of code.matchAll(/(?:(\w+)\s*:?=\s*)?&?http\.Server\{/g)) {
      const keys = objectKeys(code, m.index! + m[0].length - 1);
      if (!keys) continue;
      if (keys.some(k => k.key === 'ReadHeaderTimeout' || k.key === 'ReadTimeout')) continue;
      if (m[1] && new RegExp(`\\b${m[1]}\\.(ReadHeaderTimeout|ReadTimeout)\\s*=`).test(code)) continue;
      hits.push({ at: m.index!, what: 'http.Server{} without ReadHeaderTimeout/ReadTimeout' });
    }
    if (/"github\.com\/gin-gonic\/gin"/.test(code)) {
      for (const v of code.matchAll(/(\w+)\s*:?=\s*gin\.(?:Default|New)\(\)/g)) {
        for (const r of code.matchAll(new RegExp(`\\b${v[1]}\\.Run(TLS)?\\s*\\(`, 'g'))) hits.push({ at: r.index!, what: `gin ${v[1]}.Run()` });
      }
    }

    for (const h of hits) {
      const line = lineAt(code, h.at);
      findings.push({
        ruleId: 'go/http-server-no-timeouts',
        severity: 'medium',
        certainty: 'likely',
        title: `HTTP server without read timeouts (${h.what})`,
        file: file.path,
        line,
        symbol: null,
        evidence: [{ file: file.path, line, lines: snippet(file, line), label: h.what }],
        facts: [
          `${file.path}:${line} starts an HTTP server with no ReadHeaderTimeout or ReadTimeout.`,
          'Without them, net/http waits indefinitely for a client to finish sending request headers.'
        ],
        assumptions: ['Clients reach this server directly, not through a proxy or load balancer that enforces its own timeouts.'],
        impact: 'Slow or idle clients each hold a connection and a goroutine open with no limit (slowloris). A few thousand of them exhaust file descriptors and the server stops accepting connections.',
        fix: {
          summary: 'Use an http.Server with explicit timeouts.',
          code: 'srv := &http.Server{\n\tAddr:              ":8080",\n\tHandler:           mux,\n\tReadHeaderTimeout: 5 * time.Second,\n\tReadTimeout:       30 * time.Second,\n\tWriteTimeout:      60 * time.Second,\n\tIdleTimeout:       120 * time.Second,\n}\nlog.Fatal(srv.ListenAndServe())'
        },
        check: 'Open many connections that send headers one byte at a time (e.g. `slowhttptest -c 2000 -H`): without timeouts they are never closed.'
      });
    }
  }
  return findings;
}

// Only call shapes that are HTTP: http.Get…, <something>Client.Do/Get…, x.Do(req). A method named Get on
// an arbitrary type (e.g. a repository's m.Get(name)) is not an HTTP call.
const RESP_CALL = /(\w+)\s*,\s*\w+\s*:?=\s*(?:http\.(?:Get|Post|PostForm|Head)\s*\(|[\w.]*[Cc]lient\w*\.(?:Do|Get|Post|PostForm|Head)\s*\(|[\w.]+\.Do\s*\(\s*\w*[Rr]eq\w*\s*\))/g;

/**
 * HTTP calls whose response is thrown away, so nothing can close it: `client.Do(req)` as a whole
 * statement, or `_, err := client.Do(req)`. HEAD is left out: its responses have no body.
 */
export function discardedResponses(code: string): Array<{ at: number; client: string; timeout: boolean }> {
  const out: Array<{ at: number; client: string; timeout: boolean }> = [];
  const call = '(http|[\\w.]*[Cc]lient\\w*)\\.(Do|Get|Post|PostForm)[ \\t]*\\(';
  for (const m of code.matchAll(new RegExp(`(?:^|\\n)[ \\t]*(?:go[ \\t]+|_[ \\t]*,[ \\t]*\\w+[ \\t]*:?=[ \\t]*)?${call}`, 'g'))) {
    const [, client, method] = m;
    const at = m.index! + m[0].lastIndexOf(`${client}.${method}`);
    const open = m.index! + m[0].length - 1;
    const close = matchBracket(code, open);
    if (close < 0 || !/^[ \t]*(?:\n|;|\}|$)/.test(code.slice(close + 1, close + 40))) continue; // part of a longer expression
    const literal = client === 'http' ? null : code.match(new RegExp(`(?<![\\w.])${client.replace(/\./g, '\\.')}[ \\t]*:?=[ \\t]*&?http\\.Client\\{([^}]*)\\}`));
    // Other libraries have clients with Get and Do too: require proof that this one is net/http
    const isHttp = client === 'http' ? method !== 'Do' : client === 'http.DefaultClient' || !!literal || (method === 'Do' && /^\(\s*\w*[Rr]eq\w*\s*\)$/.test(code.slice(open, close + 1)) && /"net\/http"/.test(code));
    if (isHttp) out.push({ at, client, timeout: !!literal && /\bTimeout\s*:/.test(literal[1]) });
  }
  return out;
}

export function goResponseBodyNotClosed(files: SourceFile[]): Finding[] {
  const findings: Finding[] = [];
  for (const file of files) {
    if (file.lang !== 'go') continue;
    const code = file.code;
    const funcs = goFunctions(code);
    for (const d of discardedResponses(code)) {
      const line = lineAt(code, d.at);
      const onPath = goOnRequestPath(code, funcs, d.at);
      findings.push({
        ruleId: 'go/response-body-not-closed',
        severity: d.timeout ? (onPath ? 'medium' : 'low') : onPath ? 'high' : 'medium',
        certainty: 'proven',
        title: 'HTTP response is discarded, so its body is never closed',
        file: file.path,
        line,
        symbol: goFunctionAt(funcs, d.at)?.signature.match(/func\s*(?:\([^)]*\)\s*)?(\w+)/)?.[1] ?? null,
        evidence: [{ file: file.path, line, lines: snippet(file, line), label: 'response not kept' }],
        facts: [
          `${file.path}:${line} makes an HTTP request and does not keep the response, so no code can close its body.`,
          'net/http only reuses a connection after the body has been read to the end or closed.',
          ...(d.timeout ? ['The client has a Timeout, which closes the connection when it expires, not when the response arrives.'] : []),
          ...(onPath ? ['This runs for incoming HTTP requests, so the number of open connections rises with traffic.'] : [])
        ],
        assumptions: ['The server sends a response body. An empty response is released at once.'],
        impact: d.timeout
          ? 'Every call opens a new connection and keeps it until the client Timeout expires. Under load the open connections add up to calls per second × timeout.'
          : 'Every call opens a new connection that stays open until the other side closes it, so connections and file descriptors pile up.',
        fix: { summary: 'Keep the response and close its body, even when you do not need it.', code: `resp, err := ${d.client}.Do(req)\nif err != nil {\n\treturn err\n}\ndefer resp.Body.Close()` },
        check: 'Count connections to that host while calling this path repeatedly (`ss -tn dst <host> | wc -l`): it grows with the number of calls instead of staying near 1.'
      });
    }
    for (const m of code.matchAll(RESP_CALL)) {
      const v = m[1];
      if (v === '_' ) continue;
      const fn = goFunctionAt(funcs, m.index!);
      if (!fn) continue;
      const callOpen = code.indexOf('(', m.index! + m[1].length);
      const callClose = matchBracket(code, callOpen);
      const after = code.slice(callClose > 0 ? callClose : m.index!, fn.bodyClose);
      // must be used like an *http.Response
      if (!new RegExp(`\\b${v}\\.(Body|StatusCode|Status|Header)\\b`).test(after)) continue;
      const closes = new RegExp(`\\b${v}\\.Body\\.Close\\s*\\(`).test(after);
      // resp handed off: returned, passed as an argument, stored, or its Body passed to a closer/helper
      const handedOff =
        // `return resp, nil` hands it off; `return io.ReadAll(resp.Body)` does not
        new RegExp(`\\breturn\\b[^\\n]*[\\s,(]&?${v}\\s*(?:,|\\)|$)`, 'm').test(after) ||
        new RegExp(`[(,]\\s*&?${v}\\s*[,)]`).test(after) ||
        new RegExp(`[=:]\\s*&?${v}\\s*$`, 'm').test(after) ||
        new RegExp(`\\w*[Cc]lose\\w*\\(\\s*${v}\\.Body\\b`).test(after) ||
        new RegExp(`\\b${v}\\.Body\\s*\\)`).test(after) && /defer\s+\w*[Cc]lose/.test(after);
      if (closes || handedOff) continue;
      const line = lineAt(code, m.index!);
      const onPath = goOnRequestPath(code, funcs, m.index!);
      findings.push({
        ruleId: 'go/response-body-not-closed',
        severity: onPath ? 'high' : 'medium',
        certainty: 'likely',
        title: `HTTP response body from \`${v}\` is never closed`,
        file: file.path,
        line,
        symbol: fn.signature.match(/func\s*(?:\([^)]*\)\s*)?(\w+)/)?.[1] ?? null,
        evidence: [{ file: file.path, line, lines: snippet(file, line, 0, 2), label: 'response obtained here' }],
        facts: [
          `\`${v}\` is assigned from an HTTP call at ${file.path}:${line}.`,
          `Nothing in the rest of this function calls \`${v}.Body.Close()\`, returns \`${v}\`, or passes it to another function.`
        ],
        assumptions: ['The body is not closed through some path this scan cannot see (e.g. a struct field closed elsewhere).'],
        impact: 'An unclosed body keeps its connection out of the pool. Each call leaks a connection and a file descriptor until the process runs out, and keep-alive reuse never happens.',
        fix: { summary: `Close the body right after the error check.`, code: `${v}, err := client.Do(req)\nif err != nil {\n\treturn err\n}\ndefer ${v}.Body.Close()` },
        check: 'Watch open file descriptors (`ls /proc/<pid>/fd | wc -l`) while calling this path repeatedly: the count keeps growing.'
      });
    }
  }
  return findings;
}
