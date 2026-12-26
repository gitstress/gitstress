/**
 * Evidence-based findings.
 *
 * A finding is only emitted when every statement in `facts` is backed by code
 * the scanner located. Anything the scanner cannot see (data volume, traffic,
 * latency, deployed config) goes into `assumptions` — never into `facts`.
 * Concurrency numbers are never invented here; they come from `measure`.
 */

export type Severity = 'high' | 'medium' | 'low';

export interface Evidence {
  file: string;
  line: number;
  /** Pre-rendered source lines ("  42 │ code"). */
  lines: string[];
  label?: string;
}

export interface Finding {
  ruleId: string;
  severity: Severity;
  /** 'proven': the code pattern alone guarantees the problem. 'likely': depends on runtime inputs listed in assumptions. */
  certainty: 'proven' | 'likely';
  title: string;
  file: string;
  line: number;
  symbol: string | null;
  evidence: Evidence[];
  /** The whole way from the web address to the line, call by call, where it could be followed. */
  trace?: Array<{ label: string; file: string; line: number }>;
  facts: string[];
  assumptions: string[];
  impact: string;
  fix: { summary: string; code?: string };
  /** The search of an index finding, in the names of the database, so that a database can be asked about it (`gitstress prove`). */
  query?: { table: string; columns: string[]; schema: string; dialect: string | null };
  /** A concrete command that confirms or refutes the finding. */
  check?: string;
  /** Stable id: rule + file + normalized source line. Survives line shifts; used by baselines and SARIF. */
  fingerprint?: string;
}

export interface CapacityInput {
  kind: 'db-pool' | 'http-pool' | 'threadpool';
  name: string;
  value: number | null;
  /** 'configured' = read from the repo; 'default' = library default because nothing was configured. */
  source: 'configured' | 'default';
  file?: string;
  line?: number;
  note: string;
}

export interface Coverage {
  /** Rules that had something to look at: their language, and for index rules their schema, is in the repository. */
  rulesApplied: string[];
  /** Web and database frameworks in use. */
  frameworks: string[];
  /** ORM schemas that were read. */
  schemas: string[];
  /** SQL statements written by hand. No rule reads them. */
  sqlStatements: number;
  sqlExample: { file: string; line: number } | null;
  /** Database libraries in use that no rule reads. */
  unreadLibraries: string[];
  /** Supabase tables that the code asks for and no SQL file in the repository creates, so their indexes are unknown. */
  unknownTables?: string[];
  /** Languages in the repository that no rule reads, most files first. */
  unreadLanguages: Array<{ name: string; files: number }>;
  /** Most of its code is in such languages: finding nothing says nothing about it. */
  mostlyUnread: boolean;
  /** The repository talks to a database, and none of its queries could be checked for missing indexes. */
  databaseUnchecked: boolean;
}

export interface ScanResult {
  tool: 'gitstress';
  version: string;
  target: string;
  /** Commit the scan ran against (remote scans). */
  commit?: string | null;
  repoUrl?: string;
  scannedAt: string;
  filesScanned: number;
  filesSkipped: number;
  rules: string[];
  findings: Finding[];
  /** Findings silenced by `gitstress-ignore` comments. */
  suppressed: number;
  coverage: Coverage;
  /** Findings dropped because they are in migrations, seeds, scripts or CLIs (code that never serves traffic). */
  nonServing?: number;
  /** Findings hidden because they are listed in a baseline file. */
  baselined?: number;
  /** Set by `--changed`: `findings` then holds only what is new since this commit. */
  changedSince?: {
    /** Branch or ref the base was found from; null when the repository has no commits yet. */
    ref: string | null;
    commit: string | null;
    /** Changed files that the scanner reads. */
    files: number;
    /** Findings that were there before the change, not listed. */
    existing: number;
  };
  capacity: CapacityInput[];
  /** What the scan could not cover — printed so silence is never mistaken for "no problems". */
  limits: string[];
}
