/**
 * Machine formats: SARIF 2.1.0 (GitHub code scanning, IDEs), GitHub Actions workflow
 * annotations, and baseline files.
 */

import { RULE_CATALOG } from './rules/catalog';
import type { Finding, ScanResult } from './types';

const DOCS = 'https://github.com/gitstress/gitstress/blob/main/docs/rules.md';
const level = (f: Finding) => (f.severity === 'high' ? 'error' : f.severity === 'medium' ? 'warning' : 'note');

export function toSarif(r: ScanResult): object {
  const used = new Set(r.findings.map(f => f.ruleId));
  const rules = RULE_CATALOG.filter(x => used.has(x.id) || r.rules.includes(x.id)).map(x => ({
    id: x.id,
    name: x.name.replace(/[^A-Za-z0-9]+/g, ''),
    shortDescription: { text: x.name },
    fullDescription: { text: x.summary },
    helpUri: `${DOCS}#${x.id.replace(/[^a-z0-9]+/g, '-')}`,
    properties: { tags: ['concurrency', 'performance', ...x.languages.map(l => l.toLowerCase())] }
  }));
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [{
      tool: { driver: { name: 'gitstress', version: r.version, informationUri: 'https://github.com/gitstress/gitstress', rules } },
      results: r.findings.map(f => ({
        ruleId: f.ruleId,
        level: level(f),
        message: {
          text: [
            f.title + '.',
            ...f.facts,
            `Assumes: ${f.assumptions.join(' ')}`,
            `Fix: ${f.fix.summary}`,
            ...(f.check ? [`Verify: ${f.check}`] : [])
          ].join('\n')
        },
        locations: [{ physicalLocation: { artifactLocation: { uri: f.file }, region: { startLine: f.line } } }],
        relatedLocations: f.evidence.filter(e => e.file !== f.file || e.line !== f.line).map((e, i) => ({
          id: i + 1,
          physicalLocation: { artifactLocation: { uri: e.file }, region: { startLine: e.line } },
          message: { text: e.label ?? 'evidence' }
        })),
        partialFingerprints: f.fingerprint ? { 'gitstress/v1': f.fingerprint } : undefined,
        properties: { certainty: f.certainty, severity: f.severity }
      }))
    }]
  };
}

/** GitHub Actions workflow commands: annotations on the PR diff without any upload step. */
export function toGithubAnnotations(r: ScanResult): string {
  const esc = (s: string) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  const escProp = (s: string) => esc(s).replace(/:/g, '%3A').replace(/,/g, '%2C');
  return r.findings.map(f => {
    const kind = f.severity === 'high' ? 'error' : f.severity === 'medium' ? 'warning' : 'notice';
    const body = [...f.facts, `Fix: ${f.fix.summary}`].join('\n');
    return `::${kind} file=${escProp(f.file)},line=${f.line},title=${escProp(`${f.ruleId}: ${f.title}`)}::${esc(body)}`;
  }).join('\n');
}

export interface BaselineFile { tool: 'gitstress'; version: string; createdAt: string; fingerprints: Array<{ fingerprint: string; ruleId: string; file: string; title: string }> }

export function toBaseline(r: ScanResult): BaselineFile {
  return {
    tool: 'gitstress',
    version: r.version,
    createdAt: new Date().toISOString(),
    fingerprints: r.findings.filter(f => f.fingerprint).map(f => ({ fingerprint: f.fingerprint!, ruleId: f.ruleId, file: f.file, title: f.title }))
  };
}

export function readBaseline(json: string): Set<string> {
  const data = JSON.parse(json) as Partial<BaselineFile>;
  if (!Array.isArray(data.fingerprints)) throw new Error('Not a gitstress baseline file (missing "fingerprints").');
  return new Set(data.fingerprints.map(x => (typeof x === 'string' ? x : x.fingerprint)));
}
