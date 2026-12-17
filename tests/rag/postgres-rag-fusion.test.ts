import { fuseRetrievals, type ResolvedRagRetrievalPolicy } from "@agboss/core/rag";
import { usd } from "@agboss/core/units";
import fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";
import { migratePostgresRag, PostgresHybridRagSource } from "../../src/rag/index.js";
import { onSchema } from "../support/database.js";
import { connectionTo } from "../support/stores.js";
import { DocumentFolders, vectorDatabase } from "./vector-database.js";

/**
 * The native fusion is the core's (agbossjs/agboss#1551): for any corpus, query, vectors and weights, the one-CTE hybrid
 * retrieval returns exactly what `fuseRetrievals` makes of the source's own two arms — the same passages, in the same
 * order, with the same scores — under RRF and under the weighted sum (`min-max` and `rank`), ties included.
 */
const database = vectorDatabase();
const folders = new DocumentFolders();
const WORDS = ["vault", "door", "code", "tyre", "soup", "key", "lock", "red"] as const;
const signal = new AbortController().signal;

/** A source whose protected methods a test reaches. */
class Probe extends PostgresHybridRagSource {
  run(query: string, options: Parameters<PostgresHybridRagSource["retrieve"]>[1]) {
    return this.retrieve(query, options);
  }
  build(options: Parameters<PostgresHybridRagSource["index"]>[0]) {
    return this.index(options);
  }
}

beforeAll(async () => {
  await migratePostgresRag({ url: database.url(), dimensions: 3 });
});

const docArb = fc.array(
  fc.record({
    words: fc.array(fc.constantFrom(...WORDS), { minLength: 1, maxLength: 4 }),
    vector: fc.array(fc.integer({ min: -3, max: 3 }), { minLength: 3, maxLength: 3 }),
  }),
  { minLength: 1, maxLength: 9 },
);
const fusionArb = fc.oneof(
  fc.record({
    strategy: fc.constant("rrf" as const),
    k: fc.integer({ min: 1, max: 80 }),
    weights: fc.record({
      lexical: fc.constantFrom(0, 0.5, 1, 2),
      dense: fc.constantFrom(0.5, 1, 3),
    }),
  }),
  fc.record({
    strategy: fc.constant("weighted" as const),
    normalization: fc.constantFrom("min-max" as const, "rank" as const),
    weights: fc.record({
      lexical: fc.constantFrom(0, 0.5, 1, 2),
      dense: fc.constantFrom(0.5, 1, 3),
    }),
  }),
);

const lexicalOf = { language: "simple" };
const denseOf = { embeddingModel: "m", dimensions: 3, similarity: "cosine" as const };

describe("the native fusion and fuseRetrievals", () => {
  it("give the same passages, order and scores for any corpus, query, vectors and policy", async () => {
    await fc.assert(
      fc.asyncProperty(
        docArb,
        fc.array(fc.constantFrom(...WORDS), { minLength: 1, maxLength: 3 }),
        fc.array(fc.integer({ min: -3, max: 3 }), { minLength: 3, maxLength: 3 }),
        fusionArb,
        fc.integer({ min: 1, max: 6 }),
        async (docs, queryWords, queryVector, fusion, topK) => {
          await onSchema(database.url(), "DELETE FROM agboss_rag_chunks");
          const vectors = new Map(
            docs.map((d, at) => [`${d.words.join(" ")} n${String(at)}`, d.vector]),
          );
          folders.write(
            { tenantId: "t", scopeId: "t" },
            [...vectors.keys()].map((text, at) => ({ source: `d${String(at)}.md`, text })),
          );
          const source = new Probe(connectionTo(database.url()), {
            dimensions: 3,
            directory: folders.directory,
          });
          await source.build({
            tenantId: "t",
            scopeId: "t",
            signal,
            embedDocuments: (texts) =>
              Promise.resolve({
                vectors: texts.map((text) =>
                  Float32Array.from(vectors.get(text) ?? [0, 0, 1], (v) => v + 0.25),
                ),
                tokens: 0,
                costUsd: usd(0),
                usage: [],
              }),
          });
          const query = queryWords.join(" ");
          const qv = Float32Array.from(queryVector, (v) => v + 0.5);
          const perArm = 4;
          const base = { tenantId: "t", scopeId: "t", signal, queryVector: qv };
          const hybrid: ResolvedRagRetrievalPolicy = {
            mode: "hybrid",
            lexical: lexicalOf,
            dense: denseOf,
            fusion,
            candidatesPerArm: perArm,
          };
          const native = await source.run(query, { ...base, topK, retrieval: hybrid });
          const lexical = await source.run(query, {
            ...base,
            topK: Math.max(perArm, topK),
            retrieval: { mode: "lexical", lexical: lexicalOf },
          });
          const dense = await source.run(query, {
            ...base,
            topK: Math.max(perArm, topK),
            retrieval: { mode: "dense", dense: denseOf },
          });
          const fused = fuseRetrievals(
            { lexical: lexical.results, dense: dense.results },
            fusion,
            topK,
          );
          expect(native.results.map((r) => [r.id, r.score])).toEqual(
            fused.map((r) => [r.id, r.score]),
          );
        },
      ),
      { numRuns: 60 },
    );
  });

  it("a three-way tie on the fused score is broken by the best rank in either arm, then by the dense rank", async () => {
    await onSchema(database.url(), "DELETE FROM agboss_rag_chunks");
    const vectors: Readonly<Record<string, readonly number[]>> = {
      "zeta zeta zeta zeta": [1, 0.6, 0],
      "zeta zeta zeta": [1, 0.3, 0],
      "zeta zeta": [1, 0, 0],
      zeta: [0, 1, 0],
    };
    folders.write(
      { tenantId: "ties", scopeId: "ties" },
      Object.keys(vectors).map((text, at) => ({ source: `${"abcd"[at] ?? "x"}.md`, text })),
    );
    const source = new Probe(connectionTo(database.url()), {
      dimensions: 3,
      directory: folders.directory,
    });
    const scope = { tenantId: "ties", scopeId: "ties", signal };
    await source.build({
      ...scope,
      embedDocuments: (texts) =>
        Promise.resolve({
          vectors: texts.map((text) => Float32Array.from(vectors[text] ?? [0, 0, 1])),
          tokens: 0,
          costUsd: usd(0),
          usage: [],
        }),
    });
    const fusion = {
      strategy: "weighted" as const,
      normalization: "rank" as const,
      weights: { lexical: 1, dense: 1 },
    };
    const base = { ...scope, queryVector: Float32Array.from([1, 0, 0]) };

    const native = await source.run("zeta", {
      ...base,
      topK: 4,
      retrieval: {
        mode: "hybrid",
        lexical: lexicalOf,
        dense: denseOf,
        fusion,
        candidatesPerArm: 4,
      },
    });
    const lexical = await source.run("zeta", {
      ...base,
      topK: 4,
      retrieval: { mode: "lexical", lexical: lexicalOf },
    });
    const dense = await source.run("zeta", {
      ...base,
      topK: 4,
      retrieval: { mode: "dense", dense: denseOf },
    });

    expect(lexical.results.map((r) => r.source)).toEqual(["a.md", "b.md", "c.md", "d.md"]);
    expect(dense.results.map((r) => r.source)).toEqual(["c.md", "b.md", "a.md", "d.md"]);
    expect(native.results.map((r) => r.source)).toEqual(["c.md", "a.md", "b.md", "d.md"]);
    expect(
      fuseRetrievals({ lexical: lexical.results, dense: dense.results }, fusion, 4).map(
        (r) => r.source,
      ),
    ).toEqual(native.results.map((r) => r.source));
  });
});
