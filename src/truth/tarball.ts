/**
 * Fetch a GitHub repository as a gzipped tarball and keep only the files the
 * scanner reads. Streams: nothing but kept files is held in memory.
 *
 * Public repos use codeload.github.com (one request, no REST API quota).
 * With a token, the REST tarball endpoint is used so private repos work.
 * The archive's top directory is `<repo>-<sha>`, which gives the exact commit.
 */

import { Readable } from 'stream';
import zlib from 'zlib';

export interface RepoArchive {
  owner: string;
  repo: string;
  sha: string | null;
  files: Array<{ path: string; content: string }>;
  bytesDownloaded: number;
}

export class RepoFetchError extends Error {
  constructor(message: string, public status: number) { super(message); }
}

export interface TarballOptions {
  ref?: string;
  token?: string;
  keep: (path: string, size: number) => boolean;
  maxDownloadBytes?: number;
  timeoutMs?: number;
}

export async function fetchRepoTarball(owner: string, repo: string, opts: TarballOptions): Promise<RepoArchive> {
  if (!/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(repo)) throw new RepoFetchError(`Invalid repository ${owner}/${repo}`, 400);
  const ref = opts.ref ? encodeURIComponent(opts.ref) : 'HEAD';
  const url = opts.token
    ? `https://api.github.com/repos/${owner}/${repo}/tarball/${opts.ref ? ref : ''}`
    : `https://codeload.github.com/${owner}/${repo}/tar.gz/${ref}`;
  const headers: Record<string, string> = { 'User-Agent': 'gitstress' };
  if (opts.token) {
    headers.Authorization = `Bearer ${opts.token}`;
    headers.Accept = 'application/vnd.github+json';
  }

  const res = await fetch(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(opts.timeoutMs ?? 120_000) });
  if (res.status === 404) throw new RepoFetchError(`${owner}/${repo} was not found${opts.token ? '' : ' (or it is private)'}.`, 404);
  if (res.status === 401 || res.status === 403) throw new RepoFetchError(`GitHub refused access to ${owner}/${repo} (HTTP ${res.status}).`, res.status);
  if (!res.ok || !res.body) throw new RepoFetchError(`GitHub returned HTTP ${res.status} for ${owner}/${repo}.`, 502);

  const maxDownload = opts.maxDownloadBytes ?? 250 * 1024 * 1024;
  let downloaded = 0;
  const source = Readable.fromWeb(res.body as any);
  source.on('data', (chunk: Buffer) => {
    downloaded += chunk.length;
    if (downloaded > maxDownload) source.destroy(new RepoFetchError(`Repository archive is larger than ${Math.round(maxDownload / 1048576)} MB.`, 413));
  });

  const parser = await parseTarGz(source, opts.keep);
  return { owner, repo, sha: parser.sha, files: parser.files, bytesDownloaded: downloaded };
}

/** Stream a .tar.gz and collect the entries `keep` accepts. */
export async function parseTarGz(source: Readable, keep: (path: string, size: number) => boolean): Promise<{ sha: string | null; files: Array<{ path: string; content: string }> }> {
  const parser = new TarParser(keep);
  const gunzip = zlib.createGunzip();
  await new Promise<void>((resolve, reject) => {
    source.on('error', reject);
    gunzip.on('error', reject);
    gunzip.on('data', (chunk: Buffer) => parser.push(chunk));
    gunzip.on('end', () => resolve());
    source.pipe(gunzip);
  });
  return { sha: parser.sha, files: parser.files };
}

/** Minimal streaming ustar/pax/GNU tar reader. */
class TarParser {
  files: Array<{ path: string; content: string }> = [];
  sha: string | null = null;
  private buf: Buffer = Buffer.alloc(0);
  private inEntry = false;
  /** Bytes of the current entry still to read, including block padding. */
  private toConsume = 0;
  /** Of those, data bytes still to capture (0 when skipping). */
  private toKeep = 0;
  private current: { path: string; chunks: Buffer[]; kind: 'file' | 'pax' | 'longname' } | null = null;
  private nextPath: string | null = null;

  constructor(private keep: (path: string, size: number) => boolean) {}

  push(chunk: Buffer) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      if (!this.inEntry) {
        if (this.buf.length < 512) return;
        const h = this.buf.subarray(0, 512);
        this.buf = this.buf.subarray(512);
        if (h.every(b => b === 0)) continue; // end-of-archive blocks
        this.readHeader(h);
        continue;
      }
      const take = Math.min(this.toConsume, this.buf.length);
      const keepNow = Math.min(take, this.toKeep);
      if (keepNow > 0 && this.current) this.current.chunks.push(Buffer.from(this.buf.subarray(0, keepNow)));
      this.toKeep -= keepNow;
      this.toConsume -= take;
      this.buf = this.buf.subarray(take);
      if (this.toConsume > 0) return;
      this.finishEntry();
    }
  }

  private readHeader(h: Buffer) {
    const str = (from: number, len: number) => h.subarray(from, from + len).toString('utf8').replace(/\0.*$/s, '');
    const size = parseInt(str(124, 12).trim() || '0', 8) || 0;
    const type = String.fromCharCode(h[156] || 48);
    const prefix = h.subarray(257, 262).toString() === 'ustar' ? str(345, 155) : '';
    const name = this.nextPath ?? (prefix ? `${prefix}/${str(0, 100)}` : str(0, 100));
    this.nextPath = null;
    this.inEntry = true;
    this.toConsume = size + ((512 - (size % 512)) % 512);
    this.toKeep = 0;
    this.current = null;

    if (type === 'g' || type === 'x' || type === 'L') {
      // pax headers ('g' global carries GitHub's commit SHA as "comment"; 'x' per-file path) / GNU long name
      this.current = { path: '', chunks: [], kind: type === 'L' ? 'longname' : 'pax' };
      this.toKeep = size;
    } else {
      const rel = name.split('/').slice(1).join('/'); // drop "<repo>-<sha>/"
      if (!this.sha) this.sha = name.split('/')[0].match(/-([0-9a-f]{7,40})$/)?.[1] ?? null;
      const isFile = type === '0' || type === '\0' || type === '7';
      if (isFile && rel && this.keep(rel, size)) {
        this.current = { path: rel, chunks: [], kind: 'file' };
        this.toKeep = size;
      }
    }
    if (this.toConsume === 0) this.finishEntry();
  }

  private finishEntry() {
    const cur = this.current;
    if (cur) {
      const data = Buffer.concat(cur.chunks);
      if (cur.kind === 'file') {
        if (!data.includes(0)) this.files.push({ path: cur.path, content: data.toString('utf8') }); // skip binaries
      } else if (cur.kind === 'longname') {
        this.nextPath = data.toString('utf8').replace(/\0.*$/s, '');
      } else {
        for (const rec of parsePax(data)) {
          if (rec.key === 'path') this.nextPath = rec.value;
          if (rec.key === 'comment' && /^[0-9a-f]{40}$/.test(rec.value)) this.sha = rec.value;
        }
      }
    }
    this.current = null;
    this.inEntry = false;
  }
}

function parsePax(data: Buffer): Array<{ key: string; value: string }> {
  const out: Array<{ key: string; value: string }> = [];
  let i = 0;
  while (i < data.length) {
    const sp = data.indexOf(0x20, i);
    if (sp < 0) break;
    const len = parseInt(data.subarray(i, sp).toString(), 10);
    if (!len) break;
    const rec = data.subarray(sp + 1, i + len - 1).toString('utf8');
    const eq = rec.indexOf('=');
    if (eq > 0) out.push({ key: rec.slice(0, eq), value: rec.slice(eq + 1) });
    i += len;
  }
  return out;
}
