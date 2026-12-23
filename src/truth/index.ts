/**
 * GitStress library API.
 *
 *   import { scanGitHubRepo, scanDirectory, measure } from 'gitstress';
 */

export { scanFiles, scanDirectory, scanGitHubRepo, collectDirectory, shouldKeep, fingerprint, RULES, VERSION } from './scan';
export type { ScanOptions } from './scan';
export { scanChanged, ChangedScanError } from './changed';
export { RULE_CATALOG } from './rules/catalog';
export type { RuleInfo } from './rules/catalog';
export { measure, isLocalTarget } from './measure';
export type { MeasureOptions, MeasureResult, Stage, StopReason } from './measure';
export { summarize as summarizeMeasurements, compare as compareMeasurements } from './measure_compare';
export type { SavedMeasurement, Comparison, RunSummary } from './measure_compare';
export { toSarif, toGithubAnnotations, toBaseline, readBaseline } from './report_formats';
export type { BaselineFile } from './report_formats';
export { fetchRepoTarball, parseTarGz, RepoFetchError } from './tarball';
export type { RepoArchive, TarballOptions } from './tarball';
export { renderScan, renderMeasure, renderStage } from './format';
export { renderBrief, type BriefOptions } from './format_brief';
export { proveIndexes, renderProofs } from './prove';
export type { Postgres, Proof, ProveResult, Verdict } from './prove';
export { loadPostgres } from './pglite';
export type { Finding, Evidence, Severity, CapacityInput, Coverage, ScanResult } from './types';
