/**
 * Minimal, precise Prisma schema reader: models, scalar fields, relations and
 * which columns lead an index. Supports multi-file schemas (all *.prisma merged).
 */

import { lineAt, type SourceFile } from './source';

export interface PrismaField {
  name: string;
  /** Column name in the database (`@map`), used to match indexes created in SQL migrations. */
  dbName: string;
  type: string;
  isRelation: boolean;
  isId: boolean;
  isUnique: boolean;
  /** Enum or Boolean column: only a few distinct values. */
  lowCardinality: boolean;
  /** For relation fields: the scalar FK columns from @relation(fields: [...]). */
  relationFields: string[];
}

export interface PrismaModel {
  name: string;
  /** Client accessor, e.g. model BookingSeat → prisma.bookingSeat */
  accessor: string;
  dbName: string;
  file: string;
  line: number;
  fields: Map<string, PrismaField>;
  /** Column lists of every @@index / @@unique / @@id. */
  indexes: string[][];
}

export interface PrismaSchema {
  provider: string | null;
  relationMode: string | null;
  models: Map<string, PrismaModel>; // keyed by accessor
}

const SCALARS = new Set(['String', 'Int', 'BigInt', 'Float', 'Decimal', 'Boolean', 'DateTime', 'Json', 'Bytes']);

export function parsePrismaSchema(files: SourceFile[]): PrismaSchema | null {
  const schemaFiles = files.filter(f => f.lang === 'prisma');
  if (!schemaFiles.length) return null;

  const schema: PrismaSchema = { provider: null, relationMode: null, models: new Map() };
  const enums = new Set<string>();
  const modelNames = new Set<string>();

  for (const f of schemaFiles) {
    for (const m of f.code.matchAll(/^\s*enum\s+(\w+)\s*\{/gm)) enums.add(m[1]);
    for (const m of f.code.matchAll(/^\s*(?:model|view)\s+(\w+)\s*\{/gm)) modelNames.add(m[1]);
  }

  for (const f of schemaFiles) {
    const ds = f.code.match(/datasource\s+\w+\s*\{([\s\S]*?)\}/);
    if (ds) {
      schema.provider = ds[1].match(/provider\s*=\s*"(\w+)"/)?.[1] ?? schema.provider;
      schema.relationMode = ds[1].match(/relationMode\s*=\s*"(\w+)"/)?.[1] ?? schema.relationMode;
    }

    for (const m of f.code.matchAll(/^\s*(?:model|view)\s+(\w+)\s*\{([\s\S]*?)^\s*\}/gm)) {
      const name = m[1];
      const body = m[2];
      const model: PrismaModel = {
        name,
        accessor: name.charAt(0).toLowerCase() + name.slice(1),
        dbName: body.match(/@@map\(\s*"([^"]+)"/)?.[1] ?? name,
        file: f.path,
        line: lineAt(f.code, m.index ?? 0),
        fields: new Map(),
        indexes: []
      };

      for (const raw of body.split('\n')) {
        const line = raw.trim();
        if (!line) continue;
        if (line.startsWith('@@')) {
          // @@index([a, b]), @@index(fields: [a]), and the bracket-less single-field form @@index(a) / @@index(a(sort: Desc))
          const idx = line.match(/^@@(index|unique|id)\s*\(\s*(?:fields\s*:\s*)?(?:\[([^\]]*)\]|([A-Za-z_]\w*))/);
          if (idx) {
            const cols = idx[2] !== undefined
              ? idx[2].split(',').map(c => c.trim().replace(/\(.*$/, '')).filter(Boolean)
              : [idx[3]];
            if (cols.length) model.indexes.push(cols);
          }
          continue;
        }
        const fm = line.match(/^(\w+)\s+(\w+)(\[\])?(\?)?\s*(.*)$/);
        if (!fm) continue;
        const [, fname, ftype, isList, , attrs] = fm;
        const isRelation = modelNames.has(ftype) && !SCALARS.has(ftype) && !enums.has(ftype);
        const relFields = attrs.match(/@relation\([^)]*fields\s*:\s*\[([^\]]*)\]/)?.[1]
          ?.split(',').map(s => s.trim()).filter(Boolean) ?? [];
        model.fields.set(fname, {
          name: fname,
          dbName: attrs.match(/@map\(\s*"([^"]+)"/)?.[1] ?? fname,
          type: ftype + (isList ? '[]' : ''),
          isRelation,
          isId: /@id\b/.test(attrs),
          isUnique: /@unique\b/.test(attrs),
          lowCardinality: enums.has(ftype) || ftype === 'Boolean',
          relationFields: relFields
        });
      }
      schema.models.set(model.accessor, model);
    }
  }
  return schema;
}

/**
 * Whether a lookup on `column` can use an index: it is @id/@unique, leads a
 * composite index, or is a MySQL foreign key (InnoDB creates those indexes).
 */
export function columnLeadsIndex(schema: PrismaSchema, model: PrismaModel, column: string): boolean {
  const f = model.fields.get(column);
  if (f && (f.isId || f.isUnique)) return true;
  if (model.indexes.some(cols => cols[0] === column)) return true;
  if (schema.provider === 'mysql' && schema.relationMode !== 'prisma') {
    for (const rel of model.fields.values()) {
      if (rel.isRelation && rel.relationFields[0] === column) return true;
    }
  }
  return false;
}

export function isForeignKey(model: PrismaModel, column: string): boolean {
  for (const rel of model.fields.values()) if (rel.relationFields.includes(column)) return true;
  return false;
}
