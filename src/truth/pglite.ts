/** Starts PostgreSQL in memory. It is 27 MB, so it is not a dependency: `prove` says how to get it. */

import type { Postgres } from './prove';

const PACKAGE = '@electric-sql/pglite';
const EXTENSIONS = ['btree_gin', 'btree_gist', 'citext', 'cube', 'earthdistance', 'fuzzystrmatch', 'hstore', 'intarray', 'ltree', 'moddatetime', 'pg_trgm', 'pgcrypto', 'tablefunc', 'unaccent', 'uuid_ossp'];

/** Opens an empty database each time it is called, or is null when the package is not installed. */
export async function loadPostgres(): Promise<(() => Promise<Postgres>) | null> {
  // the name is in a variable, so that a bundler leaves it alone
  let main: { PGlite: { create(o: { extensions: Record<string, unknown> }): Promise<Postgres> } };
  try { main = await import(PACKAGE); } catch { return null; }
  const extensions: Record<string, unknown> = {};
  for (const e of EXTENSIONS) try { extensions[e] = (await import(`${PACKAGE}/contrib/${e}`))[e]; } catch { /* this version does not have it */ }
  return () => main.PGlite.create({ extensions });
}
