/**
 * python/requests-no-timeout
 *   `requests.get/post/…(…)` without `timeout=` inside a request handler (route
 *   decorators, Django / DRF views). requests has no default timeout, so a slow
 *   upstream pins the worker for as long as it takes. Async code is covered by
 *   python/blocking-in-async instead.
 */

import { lineAt, matchBracket, snippet, type SourceFile } from '../source';
import type { Finding } from '../types';
import { pyDefAt, pyDefs, pyIsHandler } from './context';

export function pythonRequestsNoTimeout(files: SourceFile[]): Finding[] {
  const findings: Finding[] = [];
  for (const file of files) {
    if (file.lang !== 'py' || !/\bimport\s+requests\b|\bfrom\s+requests\s+import/.test(file.code)) continue;
    const code = file.code;
    const defs = pyDefs(file);
    for (const m of code.matchAll(/\brequests\.(get|post|put|patch|delete|head|request)\s*\(/g)) {
      const open = m.index! + m[0].length - 1;
      const close = matchBracket(code, open);
      if (close < 0) continue;
      const args = code.slice(open, close);
      if (/\btimeout\s*=/.test(args) || /\*\*\w+/.test(args)) continue; // explicit timeout, or kwargs we cannot see
      const line = lineAt(code, m.index!);
      const def = pyDefAt(defs, line);
      if (!def || def.isAsync || !pyIsHandler(def, file)) continue;
      findings.push({
        ruleId: 'python/requests-no-timeout',
        severity: 'high',
        certainty: 'proven',
        title: `requests.${m[1]}() with no timeout inside view ${def.name}()`,
        file: file.path,
        line,
        symbol: def.name,
        evidence: [{ file: file.path, line, lines: snippet(file, line), label: `requests.${m[1]} without timeout=` }],
        facts: [
          `\`${(file.lines[line - 1] ?? '').trim().slice(0, 100)}\` runs inside the request handler \`${def.name}\`.`,
          'requests has no default timeout: without `timeout=`, the call waits as long as the server keeps the connection open.'
        ],
        assumptions: ['The remote service can become slow or unresponsive.'],
        impact: 'Each hung upstream call pins a worker (gunicorn/uwsgi process or thread). With a handful of workers, a slow dependency takes the whole service down.',
        fix: { summary: 'Always pass a timeout (connect, read).', code: `requests.${m[1]}(url, timeout=(3.05, 10))` },
        check: 'Point the URL at a host that accepts connections but never responds (e.g. `nc -l 9999`): the request never returns and the worker stays busy.'
      });
    }
  }
  return findings;
}
