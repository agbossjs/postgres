import { describe, expect, it } from "vitest";
import { migratePostgres } from "../../src/index.js";
import { migrationsIn } from "../../src/migrations/files.js";
import { freshSchema, onSchema } from "../support/database.js";

/**
 * AC3 of agbossjs/postgres#153: the store migrations never need pgvector — no migration names the extension or a vector
 * type, and on the test server (a stock `postgres:16` in CI, no pgvector) they make the whole store schema with no
 * vector column; the RAG table is opt-in (`migratePostgresRag`), its absence of pgvector its own error (tests/rag).
 */
describe("the store migrations without pgvector", () => {
  it("store migrations succeed on stock postgres without vector: no extension, no vector column", async () => {
    for (const file of migrationsIn())
      expect({
        file: file.name,
        mentions: /\bvector\b|halfvec|CREATE EXTENSION/iu.test(file.sql),
      }).toEqual({
        file: file.name,
        mentions: false,
      });
    const url = await freshSchema();

    await migratePostgres({ url });

    const { rows } = await onSchema(
      url,
      `SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema = current_schema() AND udt_name IN ('vector', 'halfvec', 'sparsevec')`,
    );
    expect(rows).toEqual([]);
  });
});
