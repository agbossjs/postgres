import { RagScope } from "@agboss/core/rag";
import { dataMapContract, ragSourceContract } from "@agboss/core/testing/contracts";
import { beforeAll } from "vitest";
import { migratePostgresRag, PostgresHybridRagSource } from "../../src/rag/index.js";
import { onSchema } from "../support/database.js";
import { connectionTo } from "../support/stores.js";
import { DocumentFolders, vectorDatabase } from "./vector-database.js";

/**
 * AC1 of agbossjs/postgres#153: `PostgresHybridRagSource` passes the core's `ragSourceContract` — the lexical cases and,
 * with its `static capabilities` declared, the dense and hybrid ones (RRF and weighted, natively) on the suite's
 * 5-dimension concept vectors — under every scope: Tenant, Owner, Custom and Shared, each on its own corpus of one table;
 * and the core's `dataMapContract` on its table.
 */
const database = vectorDatabase();
const folders = new DocumentFolders();

beforeAll(async () => {
  await migratePostgresRag({ url: database.url(), dimensions: 5 });
});

for (const scope of [RagScope.Tenant, RagScope.Owner, RagScope.Custom, RagScope.Shared])
  ragSourceContract({
    name: `PostgreSQL hybrid, ${scope}`,
    scope,
    source: () =>
      new PostgresHybridRagSource(connectionTo(database.url()), {
        dimensions: 5,
        corpus: `contract-${scope}`,
        directory: folders.directory,
      }),
    documents: (_source, scopeId, documents, tenantId) => {
      folders.write(scope === RagScope.Shared ? {} : { tenantId, scopeId }, documents);
      return Promise.resolve();
    },
    reset: async () => {
      folders.clear();
      await onSchema(database.url(), "DELETE FROM agboss_rag_chunks");
    },
  });

/** The data map is the table, 1 to 1 (agbossjs/agboss#1470): every column declared, every declared one real. */
dataMapContract({
  name: "PostgreSQL hybrid RAG",
  stores: [PostgresHybridRagSource],
  schema: async () => {
    const { rows } = await onSchema(
      database.url(),
      `SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema = current_schema() ORDER BY table_name, ordinal_position`,
    );
    const columns = new Map<string, string[]>();
    for (const row of rows as { table_name: string; column_name: string }[])
      columns.set(row.table_name, [...(columns.get(row.table_name) ?? []), row.column_name]);
    return columns;
  },
});
