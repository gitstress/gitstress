import type { Finding, ScanResult, Severity } from './types';

export interface BriefOptions {
  /** Width of the terminal. */
  columns?: number;
  color?: boolean;
  /** How many findings to show before "and N more". */
  show?: number;
  /** What the user typed, for the hint at the end. */
  command?: string;
  seconds?: number;
}

const MARK: Record<Severity, [string, string]> = { high: ['31', '█'], medium: ['33', '▄'], low: ['90', '·'] };
const LEVELS: Severity[] = ['high', 'medium', 'low'];

/** Splits text into lines of at most `width`; a longer word gets a line of its own. */
export function wrap(text: string, width: number): string[] {
  const lines = [''];
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const last = lines[lines.length - 1];
    if (last && last.length + 1 + word.length > width) lines.push(word); else lines[lines.length - 1] = last ? `${last} ${word}` : word;
  }
  return lines;
}
/** Impact and fix texts start with the point; the rest is in the full report. */
export const firstSentence = (text: string): string => /^.*?[.!?](?=\s+[A-Z`]|$)/s.exec(text.trim())?.[0] ?? text.trim();

/** The cited line with at most two lines before and one after. */
function code(f: Finding): Array<{ n: string; text: string; hit: boolean }> {
  const shown = f.evidence.find(e => e.lines.some(l => new RegExp(`^\\s*${f.line} │`).test(l)) && e.file === f.file) ?? f.evidence[0];
  const lines = (shown?.lines ?? []).map(l => /^\s*(\d+)\s*│ ?(.*)$/.exec(l)).filter(m => m !== null).map(m => ({ n: m[1], text: m[2].replace(/\t/g, '  ').trimEnd(), hit: Number(m[1]) === f.line }));
  const at = Math.max(0, lines.findIndex(l => l.hit)), some = lines.slice(Math.max(0, at - 2), at + 2);
  const indent = Math.min(...some.filter(l => l.text).map(l => l.text.search(/\S/)));
  return some.map(l => ({ ...l, text: l.text.slice(Number.isFinite(indent) ? indent : 0) }));
}

/** "GET /orders → OrderController.list → OrderRepository.findByCode": the way of a request, at most five stops. */
export function way(f: Finding): string {
  const stops = (f.trace ?? []).filter(s => !/^(?:for each|searches) /.test(s.label)).flatMap(s => s.label.split(' → ')).filter(s => !s.startsWith('route to ')).map(s => s.replace(/\(.*$/, '()'));
  if (!f.trace?.[0]?.label.includes(' → ')) return '';
  if (stops.length < 2) return '';
  return (stops.length > 5 ? [...stops.slice(0, 2), '…', ...stops.slice(-2)] : stops).join(' → ');
}

/** "Java (41 files) and Kotlin (3 files)" */
export const unread = (r: ScanResult): string => r.coverage.unreadLanguages.slice(0, 2).map(l => `${l.name} (${l.files} ${l.files === 1 ? 'file' : 'files'})`).join(' and ');

/** One screen: what was found, where, why it matters and what to do. `renderScan` is the full report. */
export function renderBrief(r: ScanResult, o: BriefOptions = {}): string {
  const c = (style: string, s: string) => (o.color ? `\x1b[${style}m${s}\x1b[0m` : s);
  const width = Math.max(50, Math.min(o.columns ?? 80, 96)), room = width - 12, out: string[] = [''];
  const count = (s: Severity) => r.findings.filter(f => f.severity === s).length;
  const facts = [`${r.filesScanned} ${r.filesScanned === 1 ? 'file' : 'files'}`, `${r.rules.length} rules`, o.seconds === undefined ? '' : `${o.seconds.toFixed(1)} s`].filter(Boolean).join(', ');
  out.push(`  ${c('1', r.target === '.' ? 'This folder' : r.target)}  ${c('90', r.changedSince ? `changes since ${r.changedSince.ref}` : facts)}`, '');

  const total = r.findings.length;
  if (total) {
    const marks = LEVELS.flatMap(s => Array<string>(count(s)).fill(c(MARK[s][0], MARK[s][1]))), fit = width - 4;
    out.push(`  ${marks.slice(0, fit).join('')}${marks.length > fit ? '…' : ''}`);
    out.push(`  ${c('1', `${total} ${r.changedSince ? 'new ' : ''}${total === 1 ? 'problem' : 'problems'}`)}  ${LEVELS.filter(count).map(s => c(MARK[s][0], `${count(s)} ${s}`)).join('  ')}`);
  } else if (!r.changedSince && (r.coverage.mostlyUnread || !r.filesScanned)) out.push(`  ${c('1;33', 'Cannot judge this project')}`);
  else out.push(`  ${c('1;32', r.coverage.databaseUnchecked ? 'Nothing found, but not everything was checked' : r.changedSince ? 'This change adds no problems' : 'No problems found')}`);

  const show = o.show ?? 3;
  r.findings.slice(0, show).forEach((f, i) => {
    const title = wrap(f.title, room), label = f.severity.toUpperCase();
    out.push('', `  ${c('90', '─'.repeat(width - 4))}`, '');
    title.forEach((t, k) => out.push(`  ${k ? ' '.repeat(8) : c(`1;${MARK[f.severity][0]}`, label.padEnd(8))}${c('1', t)}`));
    out.push(`  ${' '.repeat(8)}${c('36', `${f.file}:${f.line}`)}`, '');
    for (const l of code(f)) {
      const text = l.text.length > room - 4 ? `${l.text.slice(0, room - 5)}…` : l.text;
      out.push(l.hit ? `  ${c('31', '▶')}${l.n.padStart(6)} ${c('31', '│')} ${c('1', text)}` : c('90', `   ${l.n.padStart(6)} │ ${text}`));
    }
    out.push('');
    for (const [name, text] of [['Path', way(f)], ['Why', firstSentence(f.impact)], ['Fix', firstSentence(f.fix.summary)]] as const) if (text) wrap(text, room).forEach((t, k) => out.push(`  ${c(name === 'Fix' ? '1;32' : '1', (k ? '' : name).padEnd(8))}${t}`));
  });

  out.push('', `  ${c('90', '─'.repeat(width - 4))}`, '');
  const say = (text: string, style = '90') => wrap(text, width - 4).forEach(t => out.push(`  ${c(style, t)}`));
  if (total > show) say(`And ${total - show} more.`);
  if (r.changedSince) { /* only the change was looked at */ } else if (r.coverage.mostlyUnread) say(`Mostly not read: ${unread(r)}. The rules read TypeScript, JavaScript, Python, Go, Java, C#, PHP and Ruby.`, '33');
  else if (!r.filesScanned) say('There is no code here in a language that the rules read.', '33');
  if (r.coverage.databaseUnchecked) {
    const how = [r.coverage.unreadLibraries.join(', '), r.coverage.sqlStatements ? `${r.coverage.sqlStatements} handwritten SQL ${r.coverage.sqlStatements === 1 ? 'query' : 'queries'}` : ''].filter(Boolean).join(' and ');
    say(`Database not checked: ${how}, which no rule can read yet.`, '33');
  }
  const hidden = [r.suppressed ? `${r.suppressed} silenced by a comment` : '', r.baselined ? `${r.baselined} in the baseline` : '', r.changedSince?.existing ? `${r.changedSince.existing} older` : ''].filter(Boolean);
  if (hidden.length) say(`Not shown: ${hidden.join(', ')}.`);
  const npx = o.command?.startsWith('npx ') ? 'npx ' : '';
  const hints = [[total ? 'All of it, with the proof' : 'What was checked', `${o.command ?? `gitstress ${r.target}`} --details`], ...(r.changedSince ? [] : [['Find the real limit', `${npx}gitstress measure http://localhost:3000/page`]])];
  const label = Math.max(...hints.map(h => h[0].length)) + 3, oneLine = hints.every(h => label + 2 + h[1].length <= width);
  for (const [name, command] of hints) out.push(...(oneLine ? [`  ${c('90', name.padEnd(label))}${command}`] : [`  ${c('90', name)}`, `    ${command}`]));
  return out.concat('').join('\n');
}
