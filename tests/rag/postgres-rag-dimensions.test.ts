import type { ResolvedRagRetrievalPolicy } from "@agboss/core/rag";
import { usd } from "@agboss/core/units";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { migratePostgresRag, PostgresHybridRagSource } from "../../src/rag/index.js";
import { onSchema } from "../support/database.js";
import { connectionTo } from "../support/stores.js";
import { DocumentFolders, vectorDatabase } from "./vector-database.js";

/**
 * AC1 of agbossjs/postgres#153 at production lengths: 1536 dimensions on a `vector` HNSW index and 3072 (past pgvector's
 * 2000 for `vector`) on a `halfvec` expression index — the exact code found by its words, the paraphrase by its meaning,
 * both by the hybrid retrieval, and the dense arm read through the HNSW index.
 */
const database = vectorDatabase();
const folders = new DocumentFolders();
const signal = new AbortController().signal;

const DOCS = [
  { source: "errors.md", text: "Error E_LEASE_909 means the lease expired before renewal." },
  { source: "tyres.md", text: "Every automobile needs new tyres each winter." },
  { source: "soup.md", text: "The cafeteria serves soup on Fridays." },
];
/** The meaning of a text: one concept per document, the query near the tyres' one. */
const CONCEPT: Readonly<Record<string, number>> = { errors: 0, tyres: 1, soup: 2 };

const vectorOf = (dimensions: number, concept: number): Float32Array =>
  Float32Array.from({ length: dimensions }, (_v, at) => (at === concept ? 1 : at === 3 ? 0.05 : 0));

class Probe extends PostgresHybridRagSource {
  run(query: string, options: Parameters<PostgresHybridRagSource["retrieve"]>[1]) {
    return this.retrieve(query, options);
  }
  build(options: Parameters<PostgresHybridRagSource["index"]>[0]) {
    return this.index(options);
  }
}

async function planOf(sql: string): Promise<string> {
  const client = new pg.Client({ connectionString: database.url() });
  await client.connect();
  try {
    await client.query("SET enable_seqscan = off");
    return (await client.query(`EXPLAIN ${sql}`)).rows
      .map((row: Record<string, string>) => row["QUERY PLAN"])
      .join("\n");
  } finally {
    await client.end();
  }
}

for (const dimensions of [1536, 3072])
  describe(`${String(dimensions)} dimensions`, () => {
    const tableName = `rag_${String(dimensions)}`;
    const dense = { embeddingModel: "m", dimensions, similarity: "cosine" as const };
    const lexical = { language: "simple" };

    it("passes ragSource retrieval by words, by meaning and hybrid, the dense arm on the HNSW index", async () => {
      await migratePostgresRag({ url: database.url(), dimensions, tableName });
      const source = new Probe(connectionTo(database.url()), {
        dimensions,
        tableName,
        directory: folders.directory,
      });
      folders.write({ tenantId: "t", scopeId: "t" }, DOCS);
      await source.build({
        tenantId: "t",
        scopeId: "t",
        signal,
        embedDocuments: (texts) =>
          Promise.resolve({
            vectors: texts.map((text) =>
              vectorOf(
                dimensions,
                DOCS.findIndex((d) => d.text === text),
              ),
            ),
            tokens: 0,
            costUsd: usd(0),
            usage: [],
          }),
      });
      const base = {
        tenantId: "t",
        scopeId: "t",
        signal,
        topK: 2,
        queryVector: vectorOf(dimensions, CONCEPT.tyres ?? 1),
      };
      const query = "what does E_LEASE_909 mean for my car";
      const hybrid: ResolvedRagRetrievalPolicy = {
        mode: "hybrid",
        lexical,
        dense,
        fusion: { strategy: "rrf", k: 60, weights: { lexical: 1, dense: 1 } },
        candidatesPerArm: 40,
      };

      const words = await source.run(query, { ...base, retrieval: { mode: "lexical", lexical } });
      const meaning = await source.run(query, { ...base, retrieval: { mode: "dense", dense } });
      const both = await source.run(query, { ...base, retrieval: hybrid });

      expect(words.results.map((r) => r.id)).toEqual(["errors.md#0"]);
      expect(meaning.results[0]?.id).toBe("tyres.md#0");
      expect(both.results.map((r) => r.id).sort()).toEqual(["errors.md#0", "tyres.md#0"]);
      const index = (
        await onSchema(database.url(), "SELECT indexdef FROM pg_indexes WHERE indexname = $1", [
          `${tableName}_hnsw`,
        ])
      ).rows[0] as { indexdef: string };
      expect(index.indexdef).toContain(
        dimensions > 2000 ? "halfvec_cosine_ops" : "vector_cosine_ops",
      );
      const cast = dimensions > 2000 ? `::public.halfvec(${String(dimensions)})` : "";
      const vector = `'[${Array.from(vectorOf(dimensions, 1)).join(",")}]'::public.${dimensions > 2000 ? "halfvec" : "vector"}(${String(dimensions)})`;
      const plan = await planOf(
        `SELECT source_id FROM ${tableName} ORDER BY (embedding${cast}) OPERATOR(public.<=>) ${vector} LIMIT 5`,
      );
      expect(plan, plan).toContain(`${tableName}_hnsw`);
    });
  });
