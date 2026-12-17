import { RagScope } from "@agboss/core/rag";
import { usd } from "@agboss/core/units";
import pg from "pg";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migratePostgresRag, PostgresHybridRagSource } from "../../src/rag/index.js";
import { onSchema } from "../support/database.js";
import { blockedBy } from "../support/held-write.js";
import { connectionTo } from "../support/stores.js";
import { DocumentFolders, vectorDatabase } from "./vector-database.js";

/**
 * AC2 of agbossjs/postgres#153: a second `index()` of unchanged documents makes no embedding call, a changed or removed
 * document is replaced in one transaction; `deleteScope` erases one scope, or every `Tenant` / `Owner` / `Custom`
 * passage of a tenant, never the shared corpus nor another tenant — by an index range of `(tenant_id, scope_id)` or the
 * primary key, never a scan of the table.
 */
const database = vectorDatabase();
const folders = new DocumentFolders();
const signal = new AbortController().signal;

class Probe extends PostgresHybridRagSource {
  build(options: Parameters<PostgresHybridRagSource["index"]>[0]) {
    return this.index(options);
  }
  erase(options: Parameters<PostgresHybridRagSource["deleteScope"]>[0]) {
    return this.deleteScope(options);
  }
}

/** An embedder that records every text it is asked to embed. */
function recordingEmbedder() {
  const texts: string[] = [];
  const embedDocuments = (asked: readonly string[]) => {
    texts.push(...asked);
    return Promise.resolve({
      vectors: asked.map((_text, at) => Float32Array.from([1, at + 1, 2])),
      tokens: asked.length,
      costUsd: usd(0.01),
      usage: [],
    });
  };
  return { texts, embedDocuments };
}

const sourceOf = (corpus = "erasure") =>
  new Probe(connectionTo(database.url()), { dimensions: 3, corpus, directory: folders.directory });

const countOf = async (where: string): Promise<number> => {
  const { rows } = await onSchema(
    database.url(),
    `SELECT count(*)::int AS n FROM agboss_rag_chunks WHERE ${where}`,
  );
  return (rows[0] as { n: number }).n;
};

beforeAll(async () => {
  await migratePostgresRag({ url: database.url(), dimensions: 3 });
});
beforeEach(async () => {
  folders.clear();
  await onSchema(database.url(), "DELETE FROM agboss_rag_chunks");
});

describe("an incremental index", () => {
  it("skips unchanged embeddings & re-embeds only what changed; a removed document goes; the spend is never reported", async () => {
    const source = sourceOf();
    const embedder = recordingEmbedder();
    const scope = {
      tenantId: "t1",
      scopeId: "t1",
      signal,
      embedDocuments: embedder.embedDocuments,
    };
    folders.write(scope, [
      { source: "a.md", text: "Alpha one.\n\nAlpha two." },
      { source: "b.md", text: "Beta." },
    ]);

    const first = await source.build(scope);
    const second = await source.build(scope);
    folders.write(scope, [{ source: "a.md", text: "Alpha one.\n\nAlpha changed." }]);
    const third = await source.build(scope);

    expect(first).toEqual({ documents: 2, chunks: 2, skipped: 0, costUsd: 0 });
    expect(second).toEqual({ documents: 2, chunks: 2, skipped: 2, costUsd: 0 });
    expect(third).toEqual({ documents: 1, chunks: 1, skipped: 0, costUsd: 0 });
    expect(embedder.texts).toEqual([
      "Alpha one.\n\nAlpha two.",
      "Beta.",
      "Alpha one.\n\nAlpha changed.",
    ]);
    expect(await countOf("tenant_id = 't1'")).toBe(1);
  });

  it("a build is one transaction: a reader during it sees the scope before or after, never half", async () => {
    const source = sourceOf();
    const scope = {
      tenantId: "t2",
      scopeId: "t2",
      signal,
      embedDocuments: recordingEmbedder().embedDocuments,
    };
    folders.write(scope, [{ source: "a.md", text: "Old." }]);
    await source.build(scope);
    const holder = new pg.Client({ connectionString: database.url() });
    await holder.connect();
    try {
      // the build's lock is held by another transaction: the build waits after its reads, before its writes
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 1153))", [
        JSON.stringify(["agboss_rag_chunks", "erasure", "t2", "t2"]),
      ]);
      folders.write(scope, [
        { source: "b.md", text: "New one." },
        { source: "c.md", text: "New two." },
      ]);
      const build = source.build(scope);
      const { rows } = await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      expect(await blockedBy(database.url(), rows[0]?.pid ?? -1, build)).toBe(true);
      expect(await countOf("tenant_id = 't2' AND source_id = 'a.md'")).toBe(1);
      await holder.query("COMMIT");
      await build;
    } finally {
      await holder.end();
    }
    expect(await countOf("tenant_id = 't2' AND source_id = 'a.md'")).toBe(0);
    expect(await countOf("tenant_id = 't2'")).toBe(2);
  });
});

describe("deleteScope", () => {
  async function seeded(source: Probe) {
    const embedDocuments = recordingEmbedder().embedDocuments;
    for (const key of [
      { tenantId: "acme", scopeId: "acme" },
      { tenantId: "acme", scopeId: "ann" },
      { tenantId: "acme", scopeId: "dept-7" },
      { tenantId: "ACME", scopeId: "ann" },
      { tenantId: "other", scopeId: "ann" },
      {},
    ]) {
      folders.write(key, [{ source: "doc.md", text: `About ${JSON.stringify(key)}.` }]);
      await source.build({ ...key, signal, embedDocuments });
    }
  }

  it("of one scope erases its passages only — the tenant's other scopes, a near-identical tenant and the shared corpus stay", async () => {
    const source = sourceOf();
    await seeded(source);

    expect(await source.erase({ tenantId: "acme", scopeId: "ann", scope: RagScope.Owner })).toBe(1);

    expect(await countOf("tenant_id = 'acme'")).toBe(2);
    expect(await countOf("tenant_id = 'ACME'")).toBe(1);
    expect(await countOf("tenant_id = ''")).toBe(1);
  });

  it("with no scope id erases every Tenant, Owner and Custom passage of the tenant, never the shared corpus nor another tenant's", async () => {
    const source = sourceOf();
    await seeded(source);
    await sourceOf("another-corpus").build({
      tenantId: "acme",
      scopeId: "acme",
      signal,
      embedDocuments: recordingEmbedder().embedDocuments,
    });

    expect(await source.erase({ tenantId: "acme", scope: RagScope.Tenant })).toBe(3);

    expect(await countOf("tenant_id = 'acme' AND corpus_name = 'erasure'")).toBe(0);
    expect(await countOf("tenant_id = 'ACME'")).toBe(1);
    expect(await countOf("tenant_id = 'other'")).toBe(1);
    expect(await countOf("tenant_id = ''")).toBe(1);
  });

  it("a tenant id that is empty or one part of a scope alone is refused, nothing erased", async () => {
    const source = sourceOf();
    await seeded(source);

    await expect(source.erase({ tenantId: "", scope: RagScope.Tenant })).rejects.toThrow(TypeError);
    expect(await countOf("true")).toBe(6);
  });

  it("is an index range, never a scan of the table (O(log N))", async () => {
    const client = new pg.Client({ connectionString: database.url() });
    await client.connect();
    try {
      await client.query("SET enable_seqscan = off");
      for (const [sql, values] of [
        [
          "DELETE FROM agboss_rag_chunks WHERE corpus_name = $1 AND tenant_id = $2 AND tenant_id <> '' AND ($3::text IS NULL OR scope_id = $3::text)",
          ["c", "acme", null],
        ],
        [
          "DELETE FROM agboss_rag_chunks WHERE corpus_name = $1 AND tenant_id = $2 AND tenant_id <> '' AND ($3::text IS NULL OR scope_id = $3::text)",
          ["c", "acme", "ann"],
        ],
      ] as const) {
        const plan = (await client.query(`EXPLAIN ${sql}`, [...values])).rows
          .map((row: Record<string, string>) => row["QUERY PLAN"])
          .join("\n");
        expect(plan, plan).not.toMatch(/Seq Scan/u);
      }
    } finally {
      await client.end();
    }
  });
});
