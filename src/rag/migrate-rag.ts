import pg from "pg";
import { connectTimeoutOf } from "../connection/connect-timeout.js";
import { checkedSchemaOf } from "../connection/settings.js";
import { onConnectOf } from "../connection/utc-session.js";
import { createSchema } from "../migrations/migrate.js";
import { migratedRagSchema, DEFAULT_RAG_TABLE, DEFAULT_TEXT_SEARCH_CONFIG } from "./rag-schema.js";

/** What `migratePostgresRag` makes: the database, its schema, the table's shape. */
export interface MigratePostgresRagOptions {
  /** The database (`postgres://…`). */
  readonly url: string;
  /** The schema of the table (created when missing); default the URL's `search_path`. */
  readonly schema?: string;
  /** The table (default `agboss_rag_chunks`). */
  readonly tableName?: string;
  /** The vectors' length, 1 to 4000. */
  readonly dimensions: number;
  /** The text search configuration of its `tsv` (default `"simple"`). */
  readonly textSearchConfig?: string;
}

/**
 * Makes the opt-in schema of `@agboss/postgres/rag` (agbossjs/postgres#153): the `vector` extension when the server has
 * it (`PostgresVectorExtensionMissingError` when it does not), then the chunk table and its full-text, tenant and HNSW
 * indexes, idempotently, under an advisory lock — what a Kubernetes init Job runs (`agboss-postgres migrate --rag`). The
 * store migrations (`migratePostgres`) never touch it.
 */
export async function migratePostgresRag(options: MigratePostgresRagOptions): Promise<void> {
  const schema = checkedSchemaOf(options.schema);
  // the run's own pool of one, in `schema` (its search_path, set on every connection) when one is given
  const pool = new pg.Pool({
    connectionString: options.url,
    max: 1,
    connectionTimeoutMillis: connectTimeoutOf(options.url),
    onConnect: onConnectOf(schema),
  });
  // an idle connection that drops emits "error", which would throw with no listener: the run's own statement rejects
  pool.on("error", () => undefined);
  try {
    if (schema !== undefined) await createSchema(pool, schema);
    await migratedRagSchema(pool, {
      tableName: options.tableName ?? DEFAULT_RAG_TABLE,
      dimensions: options.dimensions,
      textSearchConfig: options.textSearchConfig ?? DEFAULT_TEXT_SEARCH_CONFIG,
    });
  } finally {
    await pool.end();
  }
}
