import { SchemaSetup } from "@agboss/core/stores";
import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { PostgresConnection } from "../../src/index.js";
import { migratePostgresRag, PostgresHybridRagSource } from "../../src/rag/index.js";
import { bareVectorDatabase } from "./vector-database.js";

/**
 * A database where pgvector is available but not installed (agbossjs/postgres#153): every way in names it — a start
 * under `SchemaSetup.Check`, a retrieval, an index build — until `migratePostgresRag` installs the extension itself, and
 * the run then ends its pool.
 */
const database = bareVectorDatabase();
const opened: PostgresConnection[] = [];
afterEach(async () => {
  for (const connection of opened.splice(0)) await connection.onDestroy();
});

class Probe extends PostgresHybridRagSource {
  run(query: string, options: Parameters<PostgresHybridRagSource["retrieve"]>[1]) {
    return this.retrieve(query, options);
  }
  build(options: Parameters<PostgresHybridRagSource["index"]>[0]) {
    return this.index(options);
  }
}

const probeOn = (schemaSetup = SchemaSetup.Check) => {
  const connection = new PostgresConnection({ url: database.url(), schemaSetup, poolSize: 1 });
  opened.push(connection);
  return new Probe(connection, { dimensions: 3, directory: () => undefined });
};
const signal = new AbortController().signal;

describe("a database without the vector extension", () => {
  it("is named by the start's check, a retrieval and an index build", async () => {
    const source = probeOn();
    const missing = /the vector extension is not installed/u;

    await expect(source.onInit()).rejects.toThrow(missing);
    await expect(source.run("words", { signal, topK: 1 })).rejects.toThrow(missing);
    await expect(source.build({ signal })).rejects.toThrow(missing);
  });

  it("migratePostgresRag installs the extension and makes the table, ending its own pool", async () => {
    const named = new URL(database.url());
    named.searchParams.set("application_name", "rag-migrate-run");

    await migratePostgresRag({ url: named.toString(), dimensions: 3 });

    const client = new pg.Client({ connectionString: database.url() });
    await client.connect();
    try {
      const { rows } = await client.query(
        `SELECT (SELECT count(*)::int FROM pg_extension WHERE extname = 'vector') AS extensions,
           to_regclass('agboss_rag_chunks') IS NOT NULL AS made,
           (SELECT count(*)::int FROM pg_stat_activity WHERE application_name = 'rag-migrate-run') AS sessions`,
      );
      expect(rows).toEqual([{ extensions: 1, made: true, sessions: 0 }]);
    } finally {
      await client.end();
    }
    await expect(probeOn().onInit()).resolves.toBeUndefined();
  });
});
