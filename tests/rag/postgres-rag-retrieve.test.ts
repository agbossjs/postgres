import type { ResolvedRagRetrievalPolicy } from "@agboss/core/rag";
import { usd } from "@agboss/core/units";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  migratePostgresRag,
  PostgresHybridRagSource,
  PostgresInvalidDimensionsError,
} from "../../src/rag/index.js";
import type { RagDocument, RagScopeKey } from "../../src/rag/rag-documents.js";
import { onSchema } from "../support/database.js";
import { connectionTo } from "../support/stores.js";
import { DocumentFolders, vectorDatabase } from "./vector-database.js";

/**
 * The edges of a `PostgresHybridRagSource` retrieval and build (agbossjs/postgres#153): what a policy the table cannot
 * serve is refused as (another language, similarity or vector length), a scope of one part, a query of no words, the
 * filter on a document's metadata, the free text NUL-safe, the embedder's answer checked, the fingerprint.
 */
const database = vectorDatabase();
const folders = new DocumentFolders();
const signal = new AbortController().signal;
const embedDocuments = (texts: readonly string[]) =>
  Promise.resolve({
    vectors: texts.map(() => Float32Array.from([1, 0, 0])),
    tokens: 0,
    costUsd: usd(0),
    usage: [],
  });
const lexical: ResolvedRagRetrievalPolicy = { mode: "lexical", lexical: { language: "simple" } };
const dense: ResolvedRagRetrievalPolicy = {
  mode: "dense",
  dense: { embeddingModel: "m", dimensions: 3, similarity: "cosine" },
};

class Probe extends PostgresHybridRagSource {
  documents: readonly RagDocument[] | undefined;
  run(query: string, options: Parameters<PostgresHybridRagSource["retrieve"]>[1]) {
    return this.retrieve(query, options);
  }
  build(options: Parameters<PostgresHybridRagSource["index"]>[0]) {
    return this.index(options);
  }
  protected override documentsOf(key: RagScopeKey, abort: AbortSignal) {
    return this.documents === undefined
      ? super.documentsOf(key, abort)
      : Promise.resolve(this.documents);
  }
}

const probe = (fields: { readonly directory?: boolean } = {}) =>
  new Probe(connectionTo(database.url()), {
    dimensions: 3,
    ...(fields.directory === false ? {} : { directory: folders.directory }),
  });
const scope = { tenantId: "t", scopeId: "t", signal };

beforeAll(async () => {
  await migratePostgresRag({ url: database.url(), dimensions: 3 });
});
beforeEach(async () => {
  folders.clear();
  await onSchema(database.url(), "DELETE FROM agboss_rag_chunks");
});

describe("a policy the table cannot serve", () => {
  it("another lexical language, a similarity other than cosine, a query vector of another length: refused", async () => {
    const source = probe();
    const vector = Float32Array.from([1, 0, 0]);

    await expect(
      source.run("x", {
        ...scope,
        topK: 1,
        retrieval: { mode: "lexical", lexical: { language: "english" } },
      }),
    ).rejects.toThrow(/lexical language "english".*"simple"/u);
    await expect(
      source.run("x", {
        ...scope,
        topK: 1,
        queryVector: vector,
        retrieval: { mode: "dense", dense: { ...dense.dense, similarity: "dot" } },
      }),
    ).rejects.toThrow(/by cosine, not dot/u);
    await expect(source.run("x", { ...scope, topK: 1, retrieval: dense })).rejects.toThrow(
      /0 dimensions/u,
    );
    await expect(
      source.run("x", {
        ...scope,
        topK: 1,
        queryVector: Float32Array.from([1, 0]),
        retrieval: dense,
      }),
    ).rejects.toThrow(/2 dimensions, the table holds 3/u);
    await expect(
      source.run("x", {
        ...scope,
        topK: 1,
        queryVector: vector,
        retrieval: { mode: "dense", dense: { ...dense.dense, dimensions: 4 } },
      }),
    ).rejects.toThrow(/the table holds 3/u);
  });

  it("a scope of one part, or an empty id, is refused; neither part is the shared corpus", async () => {
    const source = probe();
    for (const key of [
      { tenantId: "t" },
      { scopeId: "t" },
      { tenantId: "", scopeId: "x" },
      { tenantId: "t", scopeId: "" },
    ])
      await expect(source.run("x", { ...key, signal, topK: 1 })).rejects.toThrow(
        /its tenant and its id/u,
      );
  });
});

describe("a retrieval", () => {
  it("a query of no words finds nothing by words, sending no statement for it; an aborted signal rejects", async () => {
    const source = probe();
    folders.write({ tenantId: "t", scopeId: "t" }, [{ source: "a.md", text: "Some text." }]);
    await source.build({ ...scope, embedDocuments });

    expect(await source.run("? ! a", { ...scope, topK: 3, retrieval: lexical })).toEqual({
      results: [],
      costUsd: 0,
    });
    const aborted = new AbortController();
    aborted.abort(new Error("stopped"));
    await expect(source.run("text", { ...scope, signal: aborted.signal, topK: 1 })).rejects.toThrow(
      "stopped",
    );
    await expect(
      source.build({ ...scope, signal: aborted.signal, embedDocuments }),
    ).rejects.toThrow("stopped");
  });

  it("filters on a document's metadata, keeps its title and url, and reads free text with U+0000 back as given", async () => {
    const source = probe();
    source.documents = [
      {
        source: "en.md",
        text: "Refund policy\u0000 text.",
        title: "Refunds",
        url: "https://x/en",
        metadata: { lang: "en" },
      },
      { source: "de.md", text: "Refund policy German.", metadata: { lang: "de" } },
    ];
    await source.build({ ...scope, embedDocuments });

    const { results } = await source.run("refund policy", {
      ...scope,
      topK: 5,
      filter: { lang: "en" },
    });

    expect(results).toEqual([
      expect.objectContaining({
        id: "en.md#0",
        text: "Refund policy\u0000 text.",
        title: "Refunds",
        url: "https://x/en",
        metadata: { lang: "en" },
      }),
    ]);
    // the metadata changed, the text not: the row is updated, the text never embedded again
    source.documents = [
      { source: "en.md", text: "Refund policy\u0000 text.", metadata: { lang: "fr" } },
    ];
    const embedded: string[] = [];
    await source.build({
      ...scope,
      embedDocuments: (texts) => {
        embedded.push(...texts);
        return embedDocuments(texts);
      },
    });
    expect(embedded).toEqual([]);
    expect(
      (await source.run("refund", { ...scope, topK: 5, filter: { lang: "fr" } })).results,
    ).toHaveLength(1);
  });
});

describe("a build", () => {
  it("with no directory and no documentsOf, or no embedder for chunks to embed: refused, nothing written", async () => {
    await expect(probe({ directory: false }).build({ ...scope, embedDocuments })).rejects.toThrow(
      /options.directory/u,
    );
    folders.write({ tenantId: "t", scopeId: "t" }, [{ source: "a.md", text: "Text." }]);
    await expect(probe().build(scope)).rejects.toThrow(/give the @Rag an embeddingModel/u);
    expect((await onSchema(database.url(), "SELECT 1 FROM agboss_rag_chunks")).rows).toEqual([]);
  });

  it("an embedder's answer of the wrong count, length or a non-finite value is refused", async () => {
    folders.write({ tenantId: "t", scopeId: "t" }, [{ source: "a.md", text: "Text." }]);
    const answering = (vectors: Float32Array[]) => () =>
      Promise.resolve({ vectors, tokens: 0, costUsd: usd(0), usage: [] });

    await expect(probe().build({ ...scope, embedDocuments: answering([]) })).rejects.toThrow(
      /into 0 vectors/u,
    );
    await expect(
      probe().build({ ...scope, embedDocuments: answering([Float32Array.from([1, 0])]) }),
    ).rejects.toBeInstanceOf(PostgresInvalidDimensionsError);
    await expect(
      probe().build({
        ...scope,
        embedDocuments: answering([Float32Array.from([1, Number.NaN, 0])]),
      }),
    ).rejects.toBeInstanceOf(PostgresInvalidDimensionsError);
  });

  it("a directory callback keyed on the scope id alone is refused (two tenants' owners in one folder)", async () => {
    const source = new Probe(connectionTo(database.url()), {
      dimensions: 3,
      directory: () => "/same",
    });
    await expect(
      source.build({ tenantId: "t", scopeId: "ann", signal, embedDocuments }),
    ).rejects.toThrow(/directory-not-tenant-keyed/u);
  });

  it("the fingerprint is stable while the passages are, and changes with them", async () => {
    const source = probe();
    folders.write({ tenantId: "t", scopeId: "t" }, [{ source: "a.md", text: "One." }]);
    await source.build({ ...scope, embedDocuments });
    const first = await source.fingerprint();
    await source.build({ ...scope, embedDocuments });
    const again = await source.fingerprint();
    folders.write({ tenantId: "t", scopeId: "t" }, [{ source: "a.md", text: "Two." }]);
    await source.build({ ...scope, embedDocuments });

    expect(again).toBe(first);
    expect(await source.fingerprint()).not.toBe(first);
    expect(first).toMatch(/^[0-9a-f]{64}$/u);
  });
});
