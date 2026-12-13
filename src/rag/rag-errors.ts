import { AGBossError } from "@agboss/core";

/** The errors of `@agboss/postgres/rag` (agbossjs/postgres#153): each an `AGBossError` with a stable `code`. */

/** The command that migrates the RAG table, as the errors name it (a Kubernetes init Job). */
export const RAG_MIGRATE_COMMAND =
  "npx agboss-postgres migrate --rag --table <name> --dimensions <n>";

/**
 * The database has no `pgvector` to install (`CREATE EXTENSION vector` found no extension): a `PostgresHybridRagSource`
 * needs it — use an image that ships it (`pgvector/pgvector:pg16`, a managed PostgreSQL with `vector`). The stores of
 * `@agboss/postgres` never need it.
 */
export class PostgresVectorExtensionMissingError extends AGBossError {
  static override readonly code = "postgres.vector-extension-missing" as const;
  declare readonly code: typeof PostgresVectorExtensionMissingError.code;
  override name = "PostgresVectorExtensionMissingError";

  constructor(cause: unknown) {
    super(
      "the PostgreSQL server has no pgvector extension (CREATE EXTENSION vector failed): PostgresHybridRagSource needs it — use a server that ships it (pgvector/pgvector:pg16, or a managed PostgreSQL with the vector extension); the stores of @agboss/postgres never need it",
      { cause },
    );
  }
}

/**
 * The vectors' length is no whole number from 1 to 4000: up to 2000 a `vector` HNSW index serves it, up to 4000 a
 * `halfvec` expression index; pgvector indexes nothing longer.
 */
export class PostgresInvalidDimensionsError extends AGBossError {
  static override readonly code = "postgres.invalid-dimensions" as const;
  declare readonly code: typeof PostgresInvalidDimensionsError.code;
  override name = "PostgresInvalidDimensionsError";
  readonly dimensions: number;

  constructor(dimensions: number, what = "dimensions") {
    super(
      `PostgresHybridRagSource: ${what} is ${String(dimensions)}, not a whole number from 1 to 4000 (vector HNSW up to 2000, halfvec HNSW up to 4000)`,
    );
    this.dimensions = dimensions;
  }
}

/**
 * The RAG table is missing, or was made for another vector length or text search configuration, and the connection's
 * setup is `SchemaSetup.Check`: migrate it (`RAG_MIGRATE_COMMAND`, `migratePostgresRag`) or give `PostgresDriver`
 * `schemaSetup: SchemaSetup.MigrateOnStart`.
 */
export class PostgresRagSchemaError extends AGBossError {
  static override readonly code = "postgres.rag-schema" as const;
  declare readonly code: typeof PostgresRagSchemaError.code;
  override name = "PostgresRagSchemaError";

  constructor(problem: string) {
    super(
      `PostgresHybridRagSource: ${problem} — run \`${RAG_MIGRATE_COMMAND}\` (or migratePostgresRag), or give PostgresDriver schemaSetup: SchemaSetup.MigrateOnStart`,
    );
  }
}
