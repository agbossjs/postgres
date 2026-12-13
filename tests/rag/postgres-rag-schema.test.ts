import { SchemaSetup } from "@agboss/core/stores";
import pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PostgresConnection } from "../../src/index.js";
import {
  migratePostgresRag,
  PostgresHybridRagSource,
  PostgresInvalidDimensionsError,
  PostgresRagSchemaError,
  PostgresVectorExtensionMissingError,
} from "../../src/rag/index.js";
import { checkedShape, isHalfvec, migratedRagSchema } from "../../src/rag/rag-schema.js";
import { onSchema } from "../support/database.js";
import { scriptedPool } from "../stores/recorded-pool.js";
import { vectorDatabase } from "./vector-database.js";

/**
 * The opt-in schema of `@agboss/postgres/rag` (agbossjs/postgres#153): its shape checked before any DDL, made
 * idempotently and once under concurrent starts, refused for another vector length or configuration, the extension's
 * absence named (`PostgresVectorExtensionMissingError`), and a source's start following its connection's
 * `SchemaSetup`: checked by default, made under `MigrateOnStart`.
 */
const database = vectorDatabase();
const shape = (fields: Partial<Parameters<typeof checkedShape>[0]> = {}) => ({
  tableName: "agboss_rag_chunks",
  dimensions: 8,
  textSearchConfig: "simple",
  ...fields,
});

describe("the table's shape", () => {
  it("takes 1 to 4000 dimensions, a halfvec index past 2000; anything else is PostgresInvalidDimensionsError", () => {
    for (const dimensions of [1, 2000, 2001, 4000])
      expect(checkedShape(shape({ dimensions })).dimensions).toBe(dimensions);
    for (const dimensions of [0, -1, 4001, 1.5, Number.NaN])
      expect(() => checkedShape(shape({ dimensions }))).toThrow(PostgresInvalidDimensionsError);
    expect([2000, 2001].map(isHalfvec)).toEqual([false, true]);
  });

  it("refuses a table or configuration that is no plain lowercase identifier of at most 48 characters", () => {
    for (const tableName of ["Upper", "a-b", "x; DROP TABLE y", "1abc", "a".repeat(49), ""])
      expect(() => checkedShape(shape({ tableName }))).toThrow(
        /tableName is not a lowercase identifier/u,
      );
    expect(() => checkedShape(shape({ textSearchConfig: "english'" }))).toThrow(
      /textSearchConfig/u,
    );
    expect(checkedShape(shape({ tableName: "a".repeat(48) })).tableName).toHaveLength(48);
  });
});

describe("migratePostgresRag", () => {
  it("is idempotent and serializes concurrent runs: three at once make one table", async () => {
    const tableName = "rag_concurrent";
    await Promise.all(
      [1, 2, 3].map(() => migratePostgresRag({ url: database.url(), dimensions: 4, tableName })),
    );
    await migratePostgresRag({ url: database.url(), dimensions: 4, tableName });

    const { rows } = await onSchema(
      database.url(),
      "SELECT indexname FROM pg_indexes WHERE tablename = $1 ORDER BY indexname",
      [tableName],
    );
    expect(rows.map((row: { indexname: string }) => row.indexname)).toEqual([
      "rag_concurrent_by_tenant",
      "rag_concurrent_hnsw",
      "rag_concurrent_pkey",
      "rag_concurrent_tsv",
    ]);
  });

  it("refuses a table made for another vector length or text search configuration", async () => {
    await migratePostgresRag({ url: database.url(), dimensions: 4, tableName: "rag_shaped" });

    await expect(
      migratePostgresRag({ url: database.url(), dimensions: 5, tableName: "rag_shaped" }),
    ).rejects.toThrow(/holds (public\.)?vector\(4\), not vector\(5\)/u);
    await expect(
      migratePostgresRag({
        url: database.url(),
        dimensions: 4,
        tableName: "rag_shaped",
        textSearchConfig: "english",
      }),
    ).rejects.toThrow(/not searched with the text search configuration english/u);
  });

  it("names a server without pgvector: PostgresVectorExtensionMissingError, no DDL sent", async () => {
    const { pool, sent } = scriptedPool(() => undefined);

    await expect(migratedRagSchema(pool, shape())).rejects.toBeInstanceOf(
      PostgresVectorExtensionMissingError,
    );
    expect(sent.some((statement) => /CREATE (EXTENSION|TABLE)/u.test(statement.sql))).toBe(false);
  });

  it("an extension the server has but the role cannot create is the server's own error", async () => {
    const refusal = new Error("permission denied to create extension");
    const { pool } = scriptedPool((sql) =>
      sql.includes("pg_available_extensions") ? [{ found: 1 }] : undefined,
    );
    const answer = pool.query.bind(pool);
    Reflect.set(pool, "query", (sql: string, values?: unknown[]) =>
      sql.startsWith("CREATE EXTENSION") ? Promise.reject(refusal) : answer(sql, values),
    );

    await expect(migratedRagSchema(pool, shape())).rejects.toBe(refusal);
  });

  it("creates the schema it is given", async () => {
    const schema = `${new URL(database.url()).searchParams.get("options")?.split("=")[1] ?? ""}_named`;
    await migratePostgresRag({ url: database.url(), schema, dimensions: 4 });

    const { rows } = await onSchema(database.url(), "SELECT to_regclass($1) IS NOT NULL AS made", [
      `${schema}.agboss_rag_chunks`,
    ]);
    expect(rows).toEqual([{ made: true }]);
    await onSchema(database.url(), `DROP SCHEMA ${schema} CASCADE`);
  });
});

describe("migratePostgresRag's own pool", () => {
  it("an idle connection of the run that drops is no crash: the run goes on", async () => {
    const query: unknown = Reflect.get(pg.Pool.prototype, "query");
    if (typeof query !== "function") throw new Error("pg.Pool has no query");
    let dropped = false;
    const spy = vi.spyOn(pg.Pool.prototype, "query").mockImplementation(function dropOnce(
      this: pg.Pool,
      ...args: unknown[]
    ): never {
      if (!dropped) {
        dropped = true;
        this.emit("error", new Error("an idle connection dropped"));
      }
      return Reflect.apply(query, this, args) as never;
    });
    try {
      await migratePostgresRag({ url: database.url(), dimensions: 4, tableName: "rag_dropped" });
    } finally {
      spy.mockRestore();
    }
    expect(dropped).toBe(true);
  });
});

describe("a source's start", () => {
  const opened: PostgresConnection[] = [];
  afterEach(async () => {
    for (const connection of opened.splice(0)) await connection.onDestroy();
  });
  const sourceOn = (schemaSetup: SchemaSetup, tableName: string) => {
    const connection = new PostgresConnection({ url: database.url(), schemaSetup, poolSize: 1 });
    opened.push(connection);
    return new PostgresHybridRagSource(connection, { dimensions: 6, tableName });
  };

  it("checks the table under SchemaSetup.Check (the default): missing → PostgresRagSchemaError naming the command", async () => {
    const source = sourceOn(SchemaSetup.Check, "rag_start");
    await expect(source.onInit()).rejects.toBeInstanceOf(PostgresRagSchemaError);
    await expect(source.onInit()).rejects.toThrow(
      /the table rag_start is missing — run `npx agboss-postgres migrate --rag/u,
    );
  });

  it("makes it under SchemaSetup.MigrateOnStart, after which the check passes", async () => {
    await sourceOn(SchemaSetup.MigrateOnStart, "rag_start2").onInit();

    await expect(sourceOn(SchemaSetup.Check, "rag_start2").onInit()).resolves.toBeUndefined();
  });

  it("a table with no tsv column (not one this package made) is refused by the check", async () => {
    await onSchema(database.url(), "CREATE TABLE rag_notsv (embedding public.vector(6))");

    await expect(sourceOn(SchemaSetup.Check, "rag_notsv").onInit()).rejects.toThrow(
      /rag_notsv is not searched with the text search configuration simple/u,
    );
  });
});
