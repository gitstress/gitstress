/**
 * go/blocking-under-lock
 *   A sync.Mutex / RWMutex is held across an operation that can block: network or
 *   database I/O, time.Sleep, a websocket/conn write, or a channel send not wrapped in
 *   a `select` with `default`. Every other goroutine needing the lock waits for it.
 *   The locked region is `X.Lock()` … `X.Unlock()`, or the rest of the function when
 *   unlocked by `defer`. Goroutines started inside the region are excluded.
 *
 * go/sql-pool-defaults
 *   database/sql opened (sql.Open / sqlx) without SetMaxOpenConns or SetMaxIdleConns
 *   anywhere in the repo: unlimited open connections and only 2 kept idle.
 */

import { lineAt, matchBracket, snippet, type SourceFile } from '../source';
import type { Finding } from '../types';
import { goFunctionAt, goFunctions, goOnRequestPath } from './context';

const BLOCKING: Array<{ re: RegExp; label: string }> = [
  { re: /\bhttp\.(?:Get|Post|PostForm|Head)\s*\(/g, label: 'HTTP request' },
  { re: /\b\w*[Cc]lient\w*\.(?:Do|Get|Post|Set|Incr\w*|Publish)\s*\(/g, label: 'network client call' },
  // arguments required: `r.URL.Query()` (no args) is the URL query string, not a database call
  { re: /\.(?:QueryContext|QueryRowContext|ExecContext|Query|QueryRow|Exec)\s*\(\s*[^)\s]/g, label: 'database call' },
  { re: /\btime\.Sleep\s*\(/g, label: 'time.Sleep' },
  { re: /\b\w*(?:[Cc]onn|ws|[Ss]ocket)\w*\.(?:Write|WriteMessage|WriteJSON|WriteControl)\s*\(/g, label: 'network write' }
];

type ChannelKind = 'unbuffered' | 'buffered';

/**
 * What `make(chan T, n)` calls say about each channel name, per Go package (directory).
 * One unbuffered `make` makes the name unbuffered. Names never made in the package are unknown.
 */
function channelKinds(files: SourceFile[]): Map<string, Map<string, ChannelKind>> {
  const byDir = new Map<string, Map<string, ChannelKind>>();
  for (const f of files) {
    if (f.lang !== 'go') continue;
    const dir = f.path.slice(0, f.path.lastIndexOf('/') + 1);
    const names = byDir.get(dir) ?? new Map<string, ChannelKind>();
    byDir.set(dir, names);
    for (const m of f.code.matchAll(/(\w+)[ \t]*(?::=|=|:)[ \t]*make\(\s*chan\b/g)) {
      const open = f.code.indexOf('(', m.index! + m[0].indexOf('make'));
      const close = matchBracket(f.code, open);
      if (close < 0) continue;
      // the capacity is whatever follows the last top-level comma
      let depth = 0;
      let comma = -1;
      for (let i = open + 1; i < close; i++) {
        if ('([{'.includes(f.code[i])) depth++;
        else if (')]}'.includes(f.code[i])) depth--;
        else if (f.code[i] === ',' && depth === 0) comma = i;
      }
      const capacity = comma < 0 ? '0' : f.code.slice(comma + 1, close).trim();
      const kind: ChannelKind = capacity === '0' ? 'unbuffered' : 'buffered';
      if (names.get(m[1]) !== 'unbuffered') names.set(m[1], kind);
    }
  }
  return byDir;
}

/** Whether `channel` belongs to the current item of a `for … range` loop open at `at`, e.g. `c.send` in `for _, c := range clients`. */
function perConsumer(code: string, from: number, at: number, channel: string): boolean {
  for (const m of code.slice(from, at).matchAll(/\bfor\s+([^\n{]*?):?=\s*range\b[^\n{]*\{/g)) {
    const open = from + m.index! + m[0].length - 1;
    if (matchBracket(code, open) < at) continue;
    if (m[1].split(',').map(v => v.trim()).some(v => v && v !== '_' && new RegExp(`\\b${v}\\b`).test(channel))) return true;
  }
  return false;
}

/** Package names a Go file imports, so `types.Query(x)` is not mistaken for a query on a handle. */
function importedPackages(code: string): Set<string> {
  const out = new Set<string>();
  const blocks = [...code.matchAll(/^import\s*\(([\s\S]*?)^\)/gm)].map(m => m[1]);
  for (const m of code.matchAll(/^import\s+([^\n(]+)$/gm)) blocks.push(m[1]);
  for (const b of blocks) {
    for (const m of b.matchAll(/(?:^|\n)\s*(?:([\w.]+)\s+)?"([^"]+)"/g)) {
      const last = m[2].replace(/\/v\d+$/, '').split('/').pop()!;
      out.add(m[1] ?? last.replace(/^go-|\.go$|-go$/g, ''));
    }
  }
  return out;
}

/**
 * Channel sends `x <- v` that can block while the lock is held. Not reported:
 *  - receives, including `<-done` on the line after a call such as `close(stop)`,
 *  - `case x <- v` inside a select with default,
 *  - channels that are buffered (they block only when full) or of unknown capacity, unless the send
 *    goes to each consumer in a loop: there one slow consumer stalls the rest whatever its buffer.
 */
function blockingSends(code: string, from: number, to: number, kinds: Map<string, ChannelKind>): Array<{ at: number; label: string }> {
  const out: Array<{ at: number; label: string }> = [];
  const region = code.slice(from, to);
  // [ \t], never \s: Go ends the statement at the newline, so a send stays on one line
  for (const m of region.matchAll(/([\w\]\)][\w.\[\]()]*)[ \t]*<-[ \t]*(?!-)/g)) {
    // `case <-done`, `return <-ch` are receives; `c <-chan T` and `chan<- T` are channel types
    if (/^(case|return|select|go|defer|if|else|chan|range)$/.test(m[1])) continue;
    if (/^chan\b/.test(region.slice(m.index! + m[0].length))) continue;
    if (/\bchan$/.test(m[1])) continue;
    const at = from + m.index!;
    const lineStart = code.lastIndexOf('\n', at) + 1;
    const lineText = code.slice(lineStart, at);
    if (/\bcase\s*$/.test(lineText) || /\bcase\s+[\w.\[\]()]*$/.test(lineText)) {
      // find the enclosing select block and check for default
      const sel = code.lastIndexOf('select', at);
      const open = sel >= 0 ? code.indexOf('{', sel) : -1;
      const close = open >= 0 ? matchBracket(code, open) : -1;
      if (close > at && /\bdefault\s*:/.test(code.slice(open, close))) continue;
    }
    const channel = m[1].replace(/\[[^\]]*\]$/, '').split('.').pop()!;
    const kind = kinds.get(channel);
    if (kind === 'unbuffered') out.push({ at, label: 'send on an unbuffered channel' });
    else if (perConsumer(code, from, at, m[1])) out.push({ at, label: 'channel send without default to each consumer' });
  }
  return out;
}

/** Functions that run once or rarely: a lock held there does not limit throughput. */
const LIFECYCLE = /^(?:Stop|Close|Shutdown|Start|Init|init|main|Run|Provision|Cleanup|New\w*|Set\w*Status)$/;

export function goBlockingUnderLock(files: SourceFile[]): Finding[] {
  const findings: Finding[] = [];
  const channels = channelKinds(files);
  for (const file of files) {
    if (file.lang !== 'go') continue;
    const code = file.code;
    const funcs = goFunctions(code);
    const kinds = channels.get(file.path.slice(0, file.path.lastIndexOf('/') + 1)) ?? new Map<string, ChannelKind>();
    const packages = importedPackages(code);
    const hits = new Map<string, Array<{ lockLine: number; opLine: number; label: string; fn: string | null; deferred: boolean; kind: string; onPath: boolean; writer: boolean }>>();

    for (const m of code.matchAll(/\b([\w.]+)\.(Lock|RLock)\(\)/g)) {
      const mu = m[1];
      const fn = goFunctionAt(funcs, m.index!);
      if (!fn) continue;
      const lockEnd = m.index! + m[0].length;
      const unlockName = m[2] === 'Lock' ? 'Unlock' : 'RUnlock';
      const deferred = new RegExp(`^\\s*defer\\s+${mu.replace(/\./g, '\\.')}\\.${unlockName}\\(\\)`).test(code.slice(lockEnd, lockEnd + 120));
      let regionEnd: number;
      if (deferred) regionEnd = fn.bodyClose;
      else {
        const u = code.slice(lockEnd, fn.bodyClose).search(new RegExp(`\\b${mu.replace(/\./g, '\\.')}\\.${unlockName}\\(\\)`));
        if (u < 0) continue;
        regionEnd = lockEnd + u;
      }

      // goroutines and nested func literals do not hold the lock
      const excluded: Array<[number, number]> = [];
      for (const f of funcs) if (f.bodyOpen > lockEnd && f.bodyClose < regionEnd) excluded.push([f.bodyOpen, f.bodyClose]);
      const held = (at: number) => at > lockEnd && at < regionEnd && !excluded.some(([a, b]) => at > a && at < b);

      let first: { at: number; label: string } | null = null;
      for (const b of BLOCKING) {
        b.re.lastIndex = 0;
        for (const hit of code.slice(lockEnd, regionEnd).matchAll(b.re)) {
          const at = lockEnd + hit.index!;
          if (b.label === 'database call') {
            // `types.Query(nil)`: a function or type of an imported package, not a call on a handle
            const receiver = code.slice(Math.max(0, at - 60), at).match(/(\w+)$/)?.[1];
            if (receiver && packages.has(receiver)) continue;
          }
          if (held(at) && (!first || at < first.at)) first = { at, label: b.label };
        }
      }
      for (const s of blockingSends(code, lockEnd, regionEnd, kinds)) if (held(s.at) && (!first || s.at < first.at)) first = s;
      if (!first) continue;

      const name = fn.signature.match(/func\s*(?:\([^)]*\)\s*)?(\w+)/)?.[1] ?? null;
      const list = hits.get(mu) ?? [];
      list.push({
        lockLine: lineAt(code, m.index!), opLine: lineAt(code, first.at), label: first.label, fn: name, deferred, kind: m[2],
        onPath: goOnRequestPath(code, funcs, m.index!),
        writer: /\)\s*Write\s*\(\s*\w+\s+\[\]byte\s*\)/.test(fn.signature)
      });
      hits.set(mu, list);
    }

    // One finding per mutex per file; every affected function is listed as evidence.
    for (const [mu, list] of hits) {
      const h = list[0];
      const unlockName = h.kind === 'Lock' ? 'Unlock' : 'RUnlock';
      const others = list.slice(1);
      // High needs proof that many goroutines get here: a request handler, or an io.Writer.
      const hot = list.some(x => x.onPath || x.writer);
      const rare = list.every(x => x.fn !== null && LIFECYCLE.test(x.fn));
      findings.push({
        ruleId: 'go/blocking-under-lock',
        severity: hot ? 'high' : rare ? 'low' : 'medium',
        certainty: 'likely',
        title: list.length === 1
          ? `${mu}.${h.kind}() is held across a blocking ${h.label}`
          : `${mu} is held across blocking calls in ${list.length} places`,
        file: file.path,
        line: h.opLine,
        symbol: h.fn,
        evidence: [
          { file: file.path, line: h.lockLine, lines: snippet(file, h.lockLine, 0, h.deferred ? 1 : 0), label: h.deferred ? 'lock taken, released by defer at function end' : 'lock taken' },
          { file: file.path, line: h.opLine, lines: snippet(file, h.opLine), label: `${h.label} while the lock is held` },
          ...others.slice(0, 3).map(o => ({ file: file.path, line: o.opLine, lines: snippet(file, o.opLine), label: `also in ${o.fn ?? 'function'}(): ${o.label} under ${mu}.${o.kind}()` }))
        ],
        facts: [
          `\`${mu}.${h.kind}()\` at line ${h.lockLine} is not released before line ${h.opLine}, a ${h.label}.`,
          ...(others.length ? [`${others.length} more function${others.length === 1 ? '' : 's'} in this file hold \`${mu}\` across blocking calls (lines ${others.map(o => o.opLine).join(', ')}).`] : []),
          'Network, database, timer and channel operations can wait on something outside this process or goroutine.',
          ...(list.some(x => x.onPath) ? ['At least one of these runs while serving an HTTP request.'] : []),
          ...(list.some(x => x.writer) ? ['At least one of these is an io.Writer `Write` method, which loggers and connections call from many goroutines.'] : [])
        ],
        assumptions: [
          'Other goroutines need the same lock concurrently (true for any mutex protecting shared state on a hot path).',
          ...(hot ? [] : ['This code runs often. It is not in an HTTP handler, so that could not be shown.'])
        ],
        impact: h.kind === 'RLock'
          ? 'While readers block on I/O under RLock, any writer waiting for Lock() also blocks all new readers. One slow call stalls every goroutine that touches this data.'
          : 'Every goroutine needing this lock queues behind the slowest blocking call. Throughput drops to one operation at a time, paced by I/O latency.',
        fix: {
          summary: 'Copy what you need under the lock, release it, then do the blocking work. For channel fan-out, send with `select { case ch <- v: default: }` or use per-consumer goroutines. If the lock exists to serialize database writes, let the database do that (transactions) instead.',
          code: `${mu}.${h.kind}()\nsnapshot := copyOfSharedState()\n${mu}.${unlockName}()\n// blocking work on snapshot, lock not held`
        },
        check: 'Enable the mutex profile (`runtime.SetMutexProfileFraction(1)`, then `go tool pprof http://…/debug/pprof/mutex`) under load: this lock dominates contention.'
      });
    }
  }
  return findings;
}

export function goSqlPoolDefaults(files: SourceFile[]): Finding[] {
  const goFiles = files.filter(f => f.lang === 'go');
  const all = goFiles.map(f => f.code).join('\n');
  const hasMaxOpen = /\.SetMaxOpenConns\s*\(/.test(all);
  const hasMaxIdle = /\.SetMaxIdleConns\s*\(/.test(all);
  if (hasMaxOpen && hasMaxIdle) return [];
  const findings: Finding[] = [];
  for (const file of goFiles) {
    for (const m of file.code.matchAll(/\b(?:sql|sqlx)\.(?:Open|Connect|MustConnect|MustOpen)\s*\(\s*("[^"]*")?/g)) {
      const line = lineAt(file.code, m.index!);
      const missing = [!hasMaxOpen && 'SetMaxOpenConns', !hasMaxIdle && 'SetMaxIdleConns'].filter(Boolean) as string[];
      const sqlite = /sqlite/i.test(m[1] ?? '');
      if (sqlite) {
        if (hasMaxOpen) continue; // idle defaults barely matter for a local file
        findings.push({
          ruleId: 'go/sql-pool-defaults',
          severity: 'medium',
          certainty: 'likely',
          title: 'SQLite opened through database/sql with unlimited connections',
          file: file.path,
          line,
          symbol: null,
          evidence: [{ file: file.path, line, lines: snippet(file, line), label: 'SQLite handle opened' }],
          facts: [
            `${file.path}:${line} opens SQLite through database/sql, and no Go file in this repo calls SetMaxOpenConns.`,
            'database/sql will open a new connection for every concurrent query, and SQLite allows only one writer at a time.'
          ],
          assumptions: ['Writes happen concurrently (e.g. from request handlers).', 'No busy_timeout is set on the connection string.'],
          impact: 'Concurrent writes on separate connections fail with "database is locked" (SQLITE_BUSY) instead of waiting their turn.',
          fix: { summary: 'Serialize writes through one connection, or set a busy timeout.', code: 'db.SetMaxOpenConns(1) // for the write handle\n// or: sql.Open("sqlite", "file:app.db?_pragma=busy_timeout(5000)")' },
          check: 'Send concurrent write requests and grep the logs for "database is locked".'
        });
        continue;
      }
      findings.push({
        ruleId: 'go/sql-pool-defaults',
        severity: 'medium',
        certainty: 'likely',
        title: `database/sql pool left at defaults (${missing.join(', ')} never called)`,
        file: file.path,
        line,
        symbol: null,
        evidence: [{ file: file.path, line, lines: snippet(file, line), label: 'database handle opened' }],
        facts: [
          `${file.path}:${line} opens a database/sql handle, and no Go file in this repo calls ${missing.join(' or ')}.`,
          ...(!hasMaxOpen ? ['database/sql then opens an unlimited number of connections (MaxOpenConns 0 = no limit).'] : []),
          ...(!hasMaxIdle ? ['It keeps only 2 idle connections (defaultMaxIdleConns = 2); others are closed after use and reopened on the next query.'] : [])
        ],
        assumptions: ['The database is shared, has a connection limit (Postgres default max_connections = 100), and receives concurrent queries.'],
        impact: 'Under a burst, the app opens connections until the database refuses them ("too many connections"), then closes all but two afterwards. The next burst pays the connection setup cost again.',
        fix: { summary: 'Size the pool explicitly for your database limit and replica count.', code: 'db.SetMaxOpenConns(25)\ndb.SetMaxIdleConns(25)\ndb.SetConnMaxLifetime(5 * time.Minute)' },
        check: 'Under load, compare `SELECT count(*) FROM pg_stat_activity` with your max_connections, and watch `db.Stats().MaxIdleClosed` grow.'
      });
    }
  }
  return findings;
}
