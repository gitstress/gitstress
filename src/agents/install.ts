/**
 * `gitstress install`: puts the GitStress skill where coding agents look for skills.
 *
 * Two folders reach every supported agent. Each agent's documentation, read on 2026-12-22:
 *  - .claude/skills   Claude Code
 *  - .agents/skills   Codex, Cursor, OpenCode, GitHub Copilot, Gemini CLI
 *
 * An installed file carries a checksum of itself. That tells an unedited copy, which is safe to update
 * or remove, from one the user changed or wrote, which is never touched without --force.
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

export const AGENTS = {
  claude: { name: 'Claude Code', dir: '.claude/skills' },
  codex: { name: 'Codex', dir: '.agents/skills' },
  cursor: { name: 'Cursor', dir: '.agents/skills' },
  opencode: { name: 'OpenCode', dir: '.agents/skills' },
  copilot: { name: 'GitHub Copilot', dir: '.agents/skills' },
  gemini: { name: 'Gemini CLI', dir: '.agents/skills' }
} as const;
export type AgentId = keyof typeof AGENTS;

export type Action = 'created' | 'updated' | 'unchanged' | 'removed' | 'absent' | 'kept';
export interface FileResult { /** Relative to the root, with forward slashes. */ path: string; action: Action; agents: string[] }
export interface Options { root: string; template: string; agents?: AgentId[]; force?: boolean; dryRun?: boolean }

const SKILL = 'gitstress/SKILL.md';
const CHECKSUM = /^ {2}checksum: "([0-9a-f]{16})"\n/m;
// git may rewrite line endings on checkout: that is not an edit
const normal = (s: string) => s.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const digest = (s: string) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);

/** The file to install: the skill plus a checksum in its metadata. */
export function stamp(template: string): string {
  const body = normal(template);
  const out = body.replace(/^( {2}version: "[^"]+"\n)/m, `$1  checksum: "${digest(body)}"\n`);
  if (out === body) throw new Error('the bundled skill has no version in its metadata');
  return out;
}

/** Whether nobody has edited this file since GitStress wrote it (or it is the bundled skill as published). */
export function isUnedited(content: string, template: string): boolean {
  const c = normal(content);
  const sum = c.match(CHECKSUM)?.[1];
  return sum ? digest(c.replace(CHECKSUM, '')) === sum : c === normal(template);
}

/** One entry per folder. Folders that are the same place on disk, e.g. through a symlink, are written once. */
function targets(o: Options): Array<{ rel: string; full: string; agents: string[] }> {
  const byPlace = new Map<string, { rel: string; full: string; agents: string[] }>();
  for (const id of o.agents ?? (Object.keys(AGENTS) as AgentId[])) {
    const { dir, name } = AGENTS[id];
    let existing = path.join(o.root, dir);
    const missing: string[] = [];
    while (!fs.existsSync(existing) && path.dirname(existing) !== existing) { missing.unshift(path.basename(existing)); existing = path.dirname(existing); }
    const place = path.join(fs.realpathSync(existing), ...missing);
    const entry = byPlace.get(place) ?? { rel: `${dir}/${SKILL}`, full: path.join(o.root, dir, SKILL), agents: [] };
    entry.agents.push(name);
    byPlace.set(place, entry);
  }
  return [...byPlace.values()];
}

const read = (file: string) => { try { return fs.readFileSync(file, 'utf8'); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e; } };

export function install(o: Options): FileResult[] {
  const wanted = stamp(o.template);
  return targets(o).map(t => {
    const current = read(t.full);
    const action: Action = current === null ? 'created'
      : normal(current) === wanted ? 'unchanged'
      : o.force || isUnedited(current, o.template) ? 'updated' : 'kept';
    if (!o.dryRun && (action === 'created' || action === 'updated')) {
      fs.mkdirSync(path.dirname(t.full), { recursive: true });
      fs.writeFileSync(t.full, wanted);
    }
    return { path: t.rel, action, agents: t.agents };
  });
}

export function uninstall(o: Options): FileResult[] {
  return targets(o).map(t => {
    const current = read(t.full);
    const action: Action = current === null ? 'absent' : o.force || isUnedited(current, o.template) ? 'removed' : 'kept';
    if (!o.dryRun && action === 'removed') {
      fs.rmSync(t.full);
      // then the folders this leaves empty: gitstress/, skills/, .agents/. A link is the user's own, and
      // removing an emptied folder behind it would leave it dangling, so stop there.
      let dir = path.dirname(t.full);
      for (let i = 0; i < 3; i++, dir = path.dirname(dir)) {
        if (fs.lstatSync(dir).isSymbolicLink() || fs.readdirSync(dir).length) break;
        fs.rmdirSync(dir);
      }
    }
    return { path: t.rel, action, agents: t.agents };
  });
}
