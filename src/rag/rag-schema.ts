import { z } from "zod";
import { firstRowOf, type Queryable } from "../connection/query.js";
import { inPoolTransaction } from "../connection/transaction.js";
import type pg from "pg";
import {
  PostgresInvalidDimensionsError,
  PostgresRagSchemaError,
  PostgresVectorExtensionMissingError,
} from "./rag-errors.js";

/**
 * The opt-in schema of `@agboss/postgres/rag` (agbossjs/postgres#153): the `vector` extension and one chunk table, made
 * only by `migratePostgresRag` (a `PostgresHybridRagSource` at start under `SchemaSetup.MigrateOnStart`, or
 * `agboss-postgres migrate --rag`) — never by the store migrations, so a server without pgvector runs every store.
 * The table is keyed by (corpus, tenant, scope id, source, chunk index): `tenant_id = ''` and `scope_id = ''` are the
 * shared corpus; text columns compare byte-wise (`COLLATE "C"`). The vector index is HNSW by cosine: on the `vector`
 * column up to 2000 dimensions, on its `halfvec` cast up to 4000 (pgvector indexes no longer `vector`).
 */

/** The table's shape: its name, the vectors' length, the text search configuration of its `tsv`. */
export interface RagTableShape {
  readonly tableName: string;
  readonly dimensions: number;
  readonly textSearchConfig: string;
}

export const DEFAULT_RAG_TABLE = "agboss_rag_chunks";
export const DEFAULT_TEXT_SEARCH_CONFIG = "simple";
/** The longest `vector` an HNSW index takes; up to `MAX_HALFVEC_DIMENSIONS` the index is on the `halfvec` cast. */
export const MAX_VECTOR_DIMENSIONS = 2000;
export const MAX_HALFVEC_DIMENSIONS = 4000;

/** A plain lowercase identifier, short enough for its index names: the table's and the configuration's. */
const IDENTIFIER = /^[a-z_][a-z0-9_]{0,47}$/u;

/** The shape checked: identifiers safe to write into DDL, a vector length an HNSW index serves. */
export function checkedShape(shape: RagTableShape): RagTableShape {
  for (const [what, name] of [
    ["tableName", shape.tableName],
    ["textSearchConfig", shape.textSearchConfig],
  ] as const)
    if (!IDENTIFIER.test(name))
      throw new TypeError(
        `PostgresHybridRagSource: ${what} is not a lowercase identifier of at most 48 characters ([a-z_][a-z0-9_]*)`,
      );
  const { dimensions } = shape;
  if (!Number.isInteger(dimensions) || dimensions < 1 || dimensions > MAX_HALFVEC_DIMENSIONS)
    throw new PostgresInvalidDimensionsError(dimensions);
  return shape;
}

/** Whether the vectors are indexed through their `halfvec` cast (2001 to 4000 dimensions). */
export const isHalfvec = (dimensions: number): boolean => dimensions > MAX_VECTOR_DIMENSIONS;

/** The extension's schema as a quoted identifier: every vector type and operator is qualified by it. */
export const quoted = (name: string): string => `"${name.replaceAll('"', '""')}"`;

const ExtensionRow = z.object({ schema: z.string() });

/** The schema the `vector` extension is installed in; `undefined` when it is not installed. */
export async function vectorSchemaOf(database: Queryable): Promise<string | undefined> {
  const row = await firstRowOf(
    database,
    `SELECT n.nspname AS schema FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
     WHERE e.extname = 'vector'`,
    [],
  );
  return row === undefined ? undefined : ExtensionRow.parse(row).schema;
}

/** The extension installed when the server has it; `PostgresVectorExtensionMissingError` when it does not. */
export async function installedVector(pool: pg.Pool): Promise<string> {
  const found = await vectorSchemaOf(pool);
  if (found !== undefined) return found;
  const available = await firstRowOf(
    pool,
    "SELECT 1 AS found FROM pg_available_extensions WHERE name = 'vector'",
    [],
  );
  if (available === undefined) throw new PostgresVectorExtensionMissingError(undefined);
  // two starts at once: one creates it, the other's IF NOT EXISTS (or its unique violation) finds it made; any other
  // failure (no right to create it) is the error as the server said it
  const failure = await pool.query("CREATE EXTENSION IF NOT EXISTS vector").then(
    () => undefined,
    (error: unknown) => error,
  );
  const made = await vectorSchemaOf(pool);
  if (made !== undefined) return made;
  throw failure instanceof Error ? failure : new PostgresVectorExtensionMissingError(failure);
}

/** The DDL of the table and its indexes, in the connection's schema, the vector types qualified by `ext`. */
export function ddlOf(shape: RagTableShape, ext: string): readonly string[] {
  const { tableName: t, dimensions: d, textSearchConfig: cfg } = shape;
  const vector = `${quoted(ext)}.vector(${String(d)})`;
  const halfvec = `${quoted(ext)}.halfvec(${String(d)})`;
  const hnsw = isHalfvec(d)
    ? `((embedding::${halfvec}) ${quoted(ext)}.halfvec_cosine_ops)`
    : `(embedding ${quoted(ext)}.vector_cosine_ops)`;
  return [
    `CREATE TABLE IF NOT EXISTS ${t} (
      corpus_name text COLLATE "C" NOT NULL,
      tenant_id text COLLATE "C" NOT NULL,
      scope_id text COLLATE "C" NOT NULL,
      source_id text COLLATE "C" NOT NULL,
      chunk_index integer NOT NULL CHECK (chunk_index >= 0),
      content_sha256 char(64) NOT NULL,
      text text NOT NULL,
      title text,
      url text,
      metadata jsonb,
      tsv tsvector GENERATED ALWAYS AS (to_tsvector('${cfg}'::regconfig, coalesce(title, '') || ' ' || text)) STORED,
      embedding ${vector} NOT NULL,
      PRIMARY KEY (corpus_name, tenant_id, scope_id, source_id, chunk_index))`,
    `CREATE INDEX IF NOT EXISTS ${t}_tsv ON ${t} USING gin (tsv)`,
    `CREATE INDEX IF NOT EXISTS ${t}_by_tenant ON ${t} (tenant_id, scope_id)`,
    `CREATE INDEX IF NOT EXISTS ${t}_hnsw ON ${t} USING hnsw ${hnsw}`,
  ];
}

const ColumnRow = z.object({ embedding: z.string().nullable(), tsv: z.string().nullable() });

/** What is wrong with the table for `shape`: missing, another vector length or configuration; `undefined` when it fits. */
export async function tableProblemOf(
  database: Queryable,
  shape: RagTableShape,
): Promise<string | undefined> {
  const row = ColumnRow.parse(
    await firstRowOf(
      database,
      `SELECT
         (SELECT format_type(atttypid, atttypmod) FROM pg_attribute
           WHERE attrelid = to_regclass($1) AND attname = 'embedding' AND NOT attisdropped) AS embedding,
         (SELECT pg_get_expr(d.adbin, d.adrelid) FROM pg_attrdef d JOIN pg_attribute a
           ON a.attrelid = d.adrelid AND a.attnum = d.adnum
           WHERE d.adrelid = to_regclass($1) AND a.attname = 'tsv') AS tsv`,
      [shape.tableName],
    ),
  );
  if (row.embedding === null) return `the table ${shape.tableName} is missing`;
  if (!row.embedding.endsWith(`vector(${String(shape.dimensions)})`))
    return `the table ${shape.tableName} holds ${row.embedding}, not vector(${String(shape.dimensions)})`;
  if (row.tsv?.includes(`'${shape.textSearchConfig}'::regconfig`) !== true)
    return `the table ${shape.tableName} is not searched with the text search configuration ${shape.textSearchConfig}`;
  return undefined;
}

/** The lock two migrations of one table serialize on (its name's hash, a key of this package's own). */
const LOCK = "SELECT pg_advisory_xact_lock(hashtextextended('agboss_rag:' || $1::text, 153))";

/**
 * Makes the RAG schema for `shape` on the pool's schema, idempotently: the `vector` extension when the server has it,
 * then — under an advisory lock, in one transaction — the table and its indexes. A table made for another shape is
 * `PostgresRagSchemaError` (a vector length is never changed in place: migrate a new table).
 */
export async function migratedRagSchema(pool: pg.Pool, given: RagTableShape): Promise<void> {
  const shape = checkedShape(given);
  const ext = await installedVector(pool);
  await inPoolTransaction(pool, async (client) => {
    await client.query(LOCK, [shape.tableName]);
    for (const statement of ddlOf(shape, ext)) await client.query(statement);
    const problem = await tableProblemOf(client, shape);
    if (problem !== undefined) throw new PostgresRagSchemaError(problem);
  });
}

/** The start's check under `SchemaSetup.Check`: the extension and a table of this shape, else `PostgresRagSchemaError`. */
export async function checkedRagSchema(pool: pg.Pool, given: RagTableShape): Promise<void> {
  const shape = checkedShape(given);
  if ((await vectorSchemaOf(pool)) === undefined)
    throw new PostgresRagSchemaError("the vector extension is not installed");
  const problem = await tableProblemOf(pool, shape);
  if (problem !== undefined) throw new PostgresRagSchemaError(problem);
}
