import type { ResolvedRagRetrievalPolicy } from "@agboss/core/rag";
import { usd } from "@agboss/core/units";
import type pg from "pg";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  migratePostgresRag,
  PostgresHybridRagSource,
  PostgresInvalidDimensionsError,
} from "../../src/rag/index.js";
import type { RagDocument } from "../../src/rag/rag-documents.js";
import { onSchema } from "../support/database.js";
import { connectionTo } from "../support/stores.js";
import { vectorDatabase } from "./vector-database.js";

/**
 * A build's and a retrieval's edges (agbossjs/postgres#153): the signal checked before any statement and between the
 * build's reads, its embedding and its writes; only the columns that changed rewritten; a document cut into fewer
 * chunks loses the rest; the shared corpus's key; a result's optional fields only when it has them; the HNSW scan told to
 * iterate; the default chunk length in the fingerprint.
 */
const database = vectorDatabase();
const signal = new AbortController().signal;
const scope = { tenantId: "t", scopeId: "t" };

class Probe extends PostgresHybridRagSource {
  documents: readonly RagDocument[] = [];
  documentsAsked = 0;
  onDocuments: () => void = () => undefined;
  run(query: string, options: Parameters<PostgresHybridRagSource["retrieve"]>[1]) {
    return this.retrieve(query, options);
  }
  build(options: Parameters<PostgresHybridRagSource["index"]>[0]) {
    return this.index(options);
  }
  protected override documentsOf(): Promise<readonly RagDocument[]> {
    this.documentsAsked += 1;
    this.onDocuments();
    return Promise.resolve(this.documents);
  }
}

/** An embedder counting its calls; `then` runs inside it. */
function embedder(then: () => void = () => undefined) {
  const calls: (readonly string[])[] = [];
  const embedDocuments = (texts: readonly string[]) => {
    calls.push(texts);
    then();
    return Promise.resolve({
      vectors: texts.map(() => Float32Array.from([1, 0, 0])),
      tokens: 0,
      costUsd: usd(0),
      usage: [],
    });
  };
  return { calls, embedDocuments };
}

const probe = (fields: { readonly maxChunkLength?: number } = {}) =>
  new Probe(connectionTo(database.url(), 2), { dimensions: 3, ...fields });
const rowsNow = async (): Promise<Record<string, unknown>[]> =>
  (
    await onSchema(
      database.url(),
      "SELECT tenant_id, scope_id, source_id, chunk_index, title, url, metadata IS NULL AS no_metadata FROM agboss_rag_chunks ORDER BY source_id, chunk_index",
    )
  ).rows as Record<string, unknown>[];

beforeAll(async () => {
  await migratePostgresRag({ url: database.url(), dimensions: 3 });
});
beforeEach(async () => {
  await onSchema(database.url(), "DELETE FROM agboss_rag_chunks");
});

describe("the signal", () => {
  it("an aborted retrieval or build sends no statement and reads no document", async () => {
    const source = probe();
    const reason = new Error("stopped");
    const aborted = new AbortController();
    aborted.abort(reason);
    const pool: pg.Pool = Reflect.get(source, "connection").pool;
    let used = 0;
    const connect = pool.connect.bind(pool);
    Reflect.set(pool, "connect", (...args: []) => {
      used += 1;
      return connect(...args);
    });

    await expect(source.run("words", { ...scope, signal: aborted.signal, topK: 1 })).rejects.toBe(
      reason,
    );
    await expect(source.build({ ...scope, signal: aborted.signal })).rejects.toBe(reason);

    expect({ used, documents: source.documentsAsked }).toEqual({ used: 0, documents: 0 });
  });

  it("aborted while the documents are read: nothing embedded; aborted while embedding: nothing written", async () => {
    const source = probe();
    source.documents = [{ source: "a.md", text: "Alpha." }];
    const first = new AbortController();
    source.onDocuments = () => {
      first.abort(new Error("first"));
    };
    const quiet = embedder();
    await expect(
      source.build({ ...scope, signal: first.signal, embedDocuments: quiet.embedDocuments }),
    ).rejects.toThrow("first");
    expect(quiet.calls).toEqual([]);

    source.onDocuments = () => undefined;
    const second = new AbortController();
    const noisy = embedder(() => {
      second.abort(new Error("second"));
    });
    await expect(
      source.build({ ...scope, signal: second.signal, embedDocuments: noisy.embedDocuments }),
    ).rejects.toThrow("second");
    expect(noisy.calls).toEqual([["Alpha."]]);
    expect(await rowsNow()).toEqual([]);
  });
});

describe("a build", () => {
  it("rewrites a title or a url that changed without embedding again; no metadata is SQL NULL", async () => {
    const source = probe();
    const { calls, embedDocuments } = embedder();
    source.documents = [{ source: "a.md", text: "Alpha.", title: "One", url: "https://x/1" }];
    await source.build({ ...scope, signal, embedDocuments });
    source.documents = [{ source: "a.md", text: "Alpha.", title: "Two", url: "https://x/1" }];
    await source.build({ ...scope, signal, embedDocuments });
    expect(await rowsNow()).toEqual([
      expect.objectContaining({ title: "Two", url: "https://x/1", no_metadata: true }),
    ]);
    source.documents = [{ source: "a.md", text: "Alpha.", title: "Two", url: "https://x/2" }];
    await source.build({ ...scope, signal, embedDocuments });

    expect(await rowsNow()).toEqual([
      expect.objectContaining({ title: "Two", url: "https://x/2" }),
    ]);
    expect(calls).toEqual([["Alpha."]]);
  });

  it("a document cut into fewer chunks loses the rest, and is no skipped document", async () => {
    const source = probe({ maxChunkLength: 6 });
    const { embedDocuments } = embedder();
    source.documents = [{ source: "a.md", text: "aaaa\n\nbbbb\n\ncccc" }];
    await source.build({ ...scope, signal, embedDocuments });
    source.documents = [{ source: "a.md", text: "aaaa" }];

    const report = await source.build({ ...scope, signal, embedDocuments });

    expect(report).toMatchObject({ documents: 1, chunks: 1, skipped: 0 });
    expect((await rowsNow()).map((row) => [row.source_id, row.chunk_index])).toEqual([["a.md", 0]]);
  });

  it("the shared corpus is kept under the empty tenant and scope id", async () => {
    const source = probe();
    source.documents = [{ source: "a.md", text: "Alpha." }];
    await source.build({ signal, embedDocuments: embedder().embedDocuments });

    expect(await rowsNow()).toEqual([expect.objectContaining({ tenant_id: "", scope_id: "" })]);
  });

  it("an embedded vector of another length is named as such", async () => {
    const source = probe();
    source.documents = [{ source: "a.md", text: "Alpha." }];
    const wrong = () =>
      Promise.resolve({ vectors: [Float32Array.from([1])], tokens: 0, costUsd: usd(0), usage: [] });

    const refusal = await source
      .build({ ...scope, signal, embedDocuments: wrong })
      .catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(PostgresInvalidDimensionsError);
    expect(String(refusal)).toContain("an embedded vector's length is 1");
  });

  it("the fingerprint counts the default chunk length as given", async () => {
    expect(await probe().fingerprint()).toBe(await probe({ maxChunkLength: 800 }).fingerprint());
    expect(await probe().fingerprint()).not.toBe(
      await probe({ maxChunkLength: 400 }).fingerprint(),
    );
  });
});

describe("a retrieval", () => {
  it("a result has a title, url or metadata only when its row does", async () => {
    const source = probe();
    source.documents = [{ source: "a.md", text: "Alpha words." }];
    await source.build({ ...scope, signal, embedDocuments: embedder().embedDocuments });

    const { results } = await source.run("alpha", { ...scope, signal, topK: 1 });

    expect(results).toStrictEqual([
      { id: "a.md#0", source: "a.md", text: "Alpha words.", score: results[0]?.score },
    ]);
  });

  it("a query of no words opens no connection; a dense one tells the HNSW scan to iterate, at least the candidates deep", async () => {
    const source = probe();
    const pool: pg.Pool = Reflect.get(source, "connection").pool;
    const sent: { readonly sql: string; readonly values: readonly unknown[] }[] = [];
    let connects = 0;
    const connect = pool.connect.bind(pool);
    Reflect.set(pool, "connect", async () => {
      connects += 1;
      const client = await connect();
      const query = client.query.bind(client) as (
        sql: string,
        values?: unknown[],
      ) => Promise<unknown>;
      Reflect.set(client, "query", (sql: string, values?: unknown[]) => {
        sent.push({ sql, values: values ?? [] });
        return query(sql, values);
      });
      return client;
    });
    expect(await source.run("a ?", { ...scope, signal, topK: 2 })).toEqual({
      results: [],
      costUsd: 0,
    });
    expect(connects).toBe(0);

    const dense: ResolvedRagRetrievalPolicy = {
      mode: "hybrid",
      lexical: { language: "simple" },
      dense: { embeddingModel: "m", dimensions: 3, similarity: "cosine" },
      fusion: { strategy: "rrf", k: 60, weights: { lexical: 1, dense: 1 } },
      candidatesPerArm: 77,
    };
    await source.run("alpha", {
      ...scope,
      signal,
      topK: 2,
      retrieval: dense,
      queryVector: Float32Array.from([1, 0, 0]),
    });

    const settings =
      /set_config\('hnsw\.iterative_scan', 'strict_order', true\)[\s\S]*hnsw\.ef_search/u;
    expect(sent.filter((one) => settings.test(one.sql)).map((one) => one.values)).toEqual([[77]]);
  });
});
