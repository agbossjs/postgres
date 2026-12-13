/**
 * `@agboss/postgres/rag` (agbossjs/postgres#153): an opt-in hybrid knowledge base on PostgreSQL — full text and pgvector
 * fused in one query. Importing `@agboss/postgres` alone never needs the `vector` extension.
 */
export {
  PostgresHybridRagSource,
  type PostgresHybridRagOptions,
} from "./postgres-hybrid-rag-source.js";
export { migratePostgresRag, type MigratePostgresRagOptions } from "./migrate-rag.js";
export type { RagDirectory, RagDirectoryKey, RagDocument } from "./rag-documents.js";
export {
  PostgresInvalidDimensionsError,
  PostgresRagSchemaError,
  PostgresVectorExtensionMissingError,
  RAG_MIGRATE_COMMAND,
} from "./rag-errors.js";
export type { RagScopeKey } from "./rag-documents.js";
export type { RagTableShape } from "./rag-schema.js";
// the connection a source is built on: the one `@agboss/postgres` exports (a type here, never a second class)
export type { PostgresActors, PostgresConnection, PostgresConnectionSettings } from "../index.js";
