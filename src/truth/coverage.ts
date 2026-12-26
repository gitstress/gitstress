/**
 * What a scan could and could not judge in this repository.
 *
 * Without it, "no findings" means two very different things: the code was checked and is fine, or the part
 * that usually breaks first (the database) is written in a way no rule can read.
 */

import { frameworksOf } from './frameworks';
import { usesMongoose } from './mongoose';
import { isNonServingPath, lineAt, type SourceFile } from './source';
import type { SupabaseCoverage } from './supabase';
import type { Coverage } from './types';

/** SQL written by hand. Upper case only: "select a file from the list" is a sentence. */
const SQL = /["'`]\s*(?:SELECT\s[\s\S]{1,600}?\sFROM\s|INSERT\s+(?:IGNORE\s+)?INTO\s|REPLACE\s+INTO\s|UPDATE\s+[\w."`$\\{}]+\s+SET\s|DELETE\s+FROM\s)/g;

/** Database libraries whose models and queries no rule reads. */
const UNREAD: Array<[name: string, lang: SourceFile['lang'], pattern: RegExp]> = [
  ...([['Sequelize', 'sequelize'], ['Knex', 'knex'], ['Kysely', 'kysely'], ['MikroORM', '@mikro-orm/core'], ['Objection', 'objection'], ['MongoDB', 'mongodb'], ['Firestore', 'firebase/firestore'], ['Firestore', 'firebase-admin/firestore']] as const)
    .map(([name, module]): [string, SourceFile['lang'], RegExp] => [name, 'ts', new RegExp(`(?:from\\s+|require\\(\\s*)['"]${module}['"]`)]),
  ['ent', 'go', /"entgo\.io\/ent"/], ['Bun', 'go', /"github\.com\/uptrace\/bun"/],
  ['MyBatis', 'java', /import\s+(?:org\.apache\.ibatis|com\.baomidou\.mybatisplus)\./], ['Dapper', 'cs', /using\s+Dapper\b/], ['Doctrine', 'php', /use\s+Doctrine\\ORM/],
  ['MongoDB', 'py', /^\s*(?:from|import)\s+(?:pymongo|motor)\b/m], ['Peewee', 'py', /^\s*(?:from|import)\s+peewee\b/m], ['Tortoise ORM', 'py', /^\s*(?:from|import)\s+tortoise\b/m], ['MongoEngine', 'py', /^\s*(?:from|import)\s+mongoengine\b/m]
];

const LANGUAGES: Record<string, string> = { kt: 'Kotlin', scala: 'Scala', groovy: 'Groovy', clj: 'Clojure', rs: 'Rust', fs: 'F#', vb: 'Visual Basic', ex: 'Elixir', exs: 'Elixir', erl: 'Erlang', c: 'C', cc: 'C++', cpp: 'C++', cxx: 'C++', swift: 'Swift', dart: 'Dart', zig: 'Zig', hs: 'Haskell', lua: 'Lua', pl: 'Perl', cr: 'Crystal', ml: 'OCaml', nim: 'Nim' };
/** The language of a source file that no rule reads, or null. */
export const unreadLanguage = (path: string): string | null => LANGUAGES[/\.(\w+)$/.exec(path)?.[1].toLowerCase() ?? ''] ?? null;

/** Why the database was not checked, as a sentence. */
export function uncheckedReason(c: Coverage): string {
  const lost = c.unreadLibraries.includes('Supabase') ? c.unknownTables ?? [] : [], other = c.unreadLibraries.filter(l => l !== 'Supabase' || !lost.length);
  const unread = [other.join(', '), c.sqlStatements ? `${c.sqlStatements} handwritten SQL ${c.sqlStatements === 1 ? 'query' : 'queries'}` : ''].filter(Boolean).join(' and ');
  return [lost.length ? `the SQL that creates its Supabase tables is not in the repository (${lost.slice(0, 3).join(', ')}${lost.length > 3 ? ', …' : ''})` : '', unread ? `no rule could read its ${unread}` : ''].filter(Boolean).join(', and ');
}

export function coverageOf(files: SourceFile[], schemas: string[], rules: string[], unreadFiles: Map<string, number> = new Map(), supabase: SupabaseCoverage | null = null): Coverage {
  const langs = new Set(files.map(f => f.lang));
  const applies = (id: string): boolean => {
    const [family] = id.split('/');
    if (family === 'prisma' || family === 'drizzle' || family === 'django' || family === 'sqlalchemy' || family === 'supabase' || family === 'mongoose' || id.endsWith('/unindexed-filter')) return schemas.some(s => s.toLowerCase() === family);
    return langs.has(({ js: 'ts', node: 'ts', go: 'go', python: 'py', spring: 'java', jpa: 'java', dotnet: 'cs', efcore: 'cs', php: 'php', laravel: 'php', rails: 'rb' } as Record<string, SourceFile['lang']>)[family]);
  };

  let sqlStatements = 0;
  let sqlExample: Coverage['sqlExample'] = null;
  const unread = new Set<string>();
  for (const f of files) {
    if (isNonServingPath(f.path)) continue;
    for (const [name, lang, pattern] of UNREAD) if (f.lang === lang && !unread.has(name) && pattern.test(f.code)) unread.add(name);
    for (const m of f.code.matchAll(SQL)) {
      sqlStatements++;
      sqlExample ??= { file: f.path, line: lineAt(f.code, (m.index ?? 0) + m[0].search(/[A-Z]/)) };
    }
  }
  // in use, but its tables were not found: then nothing was checked
  const frameworks = frameworksOf(files);
  if (supabase) frameworks.push('Supabase');
  if (files.some(f => usesMongoose(f) && !isNonServingPath(f.path))) frameworks.push('Mongoose');
  for (const [name, schema] of [['GORM', 'GORM'], ['TypeORM', 'TypeORM'], ['Mongoose', 'Mongoose'], ['Supabase', 'Supabase'], ['JPA', 'JPA'], ['Entity Framework', 'EFCore'], ['Laravel', 'Laravel'], ['Rails', 'Rails']]) if (frameworks.includes(name) && !schemas.includes(schema)) unread.add(name === 'Laravel' ? 'Eloquent' : name === 'Rails' ? 'ActiveRecord' : name);
  const unreadLanguages = [...unreadFiles].map(([name, n]) => ({ name, files: n })).sort((a, b) => b.files - a.files), readable = files.filter(f => f.lang !== 'other' && f.lang !== 'prisma').length;
  return {
    frameworks,
    unreadLanguages,
    mostlyUnread: unreadLanguages.reduce((n, l) => n + l.files, 0) > readable,
    rulesApplied: rules.filter(applies),
    schemas,
    sqlStatements,
    sqlExample,
    unreadLibraries: [...unread],
    ...(supabase?.unknown.length && { unknownTables: supabase.unknown }),
    // a handful of statements next to a schema we read is normal; without one, the queries went unchecked
    databaseUnchecked: schemas.length === 0 && (sqlStatements >= 5 || unread.size > 0)
  };
}
