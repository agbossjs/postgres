import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RagScope } from "@agboss/core/rag";
import { describe, expect, it } from "vitest";
import { PostgresHybridRagSource } from "../../src/rag/index.js";
import {
  chunkMarkdown,
  documentsIn,
  folderOf,
  type RagDirectoryKey,
} from "../../src/rag/rag-documents.js";
import { tsQueryOf } from "../../src/rag/rag-query.js";
import { installedVector, quoted } from "../../src/rag/rag-schema.js";
import { scriptedPool } from "../stores/recorded-pool.js";

/**
 * The pure rules of `@agboss/postgres/rag` (agbossjs/postgres#153): the chunker the core's `SqliteFtsRagSource` uses
 * (restated, so `${source}#${chunkIndex}` ids name the same chunks), a scope's folder and its documents, a query's
 * words, and what the source declares it serves.
 */
const signal = new AbortController().signal;

describe("chunkMarkdown", () => {
  it("splits at headings of one to six #, never at a line that is no heading", () => {
    expect(chunkMarkdown("# A\ntext\n## B\nmore", 800)).toEqual(["# A\ntext", "## B\nmore"]);
    expect(chunkMarkdown("intro\n\n## B", 800)).toEqual(["intro", "## B"]);
    expect(chunkMarkdown("line one\nline two", 800)).toEqual(["line one\nline two"]);
    expect(chunkMarkdown("first\n\nsee # note", 800)).toEqual(["first\n\nsee # note"]);
    expect(chunkMarkdown("a\n####### b", 800)).toEqual(["a\n####### b"]);
  });

  it("merges paragraphs split by blank lines (spaces in them too) up to the length, the separator counted", () => {
    expect(chunkMarkdown("a\n\nb", 800)).toEqual(["a\n\nb"]);
    expect(chunkMarkdown("a\n \t \nb", 800)).toEqual(["a\n\nb"]);
    expect(chunkMarkdown("aaa\n\nbbb", 8)).toEqual(["aaa\n\nbbb"]);
    expect(chunkMarkdown("aaa\n\nbbb", 7)).toEqual(["aaa", "bbb"]);
    expect(chunkMarkdown("aaaaa\n\nb", 7)).toEqual(["aaaaa", "b"]);
  });

  it("trims each paragraph, drops empty ones, and an empty text has no chunk", () => {
    expect(chunkMarkdown("  a  \n\n b ", 800)).toEqual(["a\n\nb"]);
    expect(chunkMarkdown("a\n\n  ", 800)).toEqual(["a"]);
    expect(chunkMarkdown("# A", 800)).toEqual(["# A"]);
    expect(chunkMarkdown("", 800)).toEqual([]);
  });

  it("cuts a paragraph longer than a chunk every `max` code units", () => {
    expect(chunkMarkdown("x".repeat(10), 4)).toEqual(["xxxx", "xxxx", "xx"]);
    expect(chunkMarkdown("x".repeat(8), 4)).toEqual(["xxxx", "xxxx"]);
    expect(chunkMarkdown("😀😀😀", 4)).toEqual(["😀😀", "😀"]);
  });
});

describe("folderOf", () => {
  const recorded = (answer: (key: RagDirectoryKey) => string | undefined) => {
    const calls: RagDirectoryKey[] = [];
    const directory = (key: RagDirectoryKey) => {
      calls.push(key);
      return answer(key);
    };
    return { calls, directory };
  };

  it("one folder is every scope's; a callback of a shared scope is asked once, without a probe", () => {
    expect(folderOf("/docs", { tenantId: "t", scopeId: "s" })).toBe("/docs");
    const { calls, directory } = recorded(() => "/shared");
    expect(folderOf(directory, {})).toBe("/shared");
    expect(calls).toEqual([{ tenantId: undefined, scopeId: undefined, scope: RagScope.Shared }]);
  });

  it("asks a tenant's scope again for another tenant: its declared scope, else custom; no folder → no probe", () => {
    const { calls, directory } = recorded(
      (key) => `/f/${String(key.tenantId)}/${String(key.scopeId)}`,
    );
    expect(folderOf(directory, { tenantId: "t", scopeId: "s" })).toBe("/f/t/s");
    expect(folderOf(directory, { tenantId: "t", scopeId: "s", scope: RagScope.Owner })).toBe(
      "/f/t/s",
    );
    expect(calls).toEqual([
      { tenantId: "t", scopeId: "s", scope: RagScope.Custom },
      { tenantId: "t\u0000another-tenant", scopeId: "s", scope: RagScope.Custom },
      { tenantId: "t", scopeId: "s", scope: RagScope.Owner },
      { tenantId: "t\u0000another-tenant", scopeId: "s", scope: RagScope.Owner },
    ]);
    const none = recorded(() => undefined);
    expect(folderOf(none.directory, { tenantId: "t", scopeId: "s" })).toBeUndefined();
    expect(none.calls).toHaveLength(1);
  });

  it("refuses a callback that answers one folder for a scope id in two tenants", () => {
    expect(() =>
      folderOf((key) => `/f/${String(key.scopeId)}`, { tenantId: "t", scopeId: "s" }),
    ).toThrow(/directory-not-tenant-keyed/u);
  });
});

describe("documentsIn", () => {
  it("reads the folder's Markdown and text, nested, sorted by path, any case of extension; others ignored", async () => {
    const folder = await mkdtemp(join(tmpdir(), "rag-docs-"));
    mkdirSync(join(folder, "sub"));
    const files: readonly (readonly [string, string])[] = [
      ["b.md", "B"],
      ["a.markdown", "A"],
      ["sub/c.txt", "C"],
      ["d.MD", "D"],
      ["e.json", "{}"],
    ];
    for (const [name, text] of files) writeFileSync(join(folder, name), text);

    expect(await documentsIn(folder, signal)).toEqual([
      { source: "a.markdown", text: "A" },
      { source: "b.md", text: "B" },
      { source: "d.MD", text: "D" },
      { source: join("sub", "c.txt"), text: "C" },
    ]);
    expect(await documentsIn(undefined, signal)).toEqual([]);
  });

  it("an aborted signal rejects with its own reason", async () => {
    const folder = await mkdtemp(join(tmpdir(), "rag-docs-"));
    writeFileSync(join(folder, "a.md"), "A");
    const reason = new Error("stopped");
    const aborted = new AbortController();
    aborted.abort(reason);

    await expect(documentsIn(folder, aborted.signal)).rejects.toBe(reason);
  });
});

describe("tsQueryOf", () => {
  it("the distinct words of two letters or digits and more, lowercased, quoted, OR-ed — at most twelve", () => {
    expect(tsQueryOf("Zx41 a car CAR")).toBe("'zx41' | 'car'");
    expect(tsQueryOf("bb")).toBe("'bb'");
    expect(tsQueryOf("a")).toBeUndefined();
    expect(tsQueryOf("?! —")).toBeUndefined();
    const many = Array.from({ length: 14 }, (_v, at) => `w${String(at)}`).join(" ");
    expect(tsQueryOf(many)?.split(" | ")).toHaveLength(12);
  });
});

describe("what the source declares", () => {
  it("full text, cosine vectors up to 4000, native rrf and weighted fusion, a metadata filter", () => {
    expect(PostgresHybridRagSource.capabilities).toStrictEqual({
      lexical: ["full-text"],
      dense: { maxDimensions: 4000, similarities: ["cosine"] },
      nativeFusion: ["rrf", "weighted"],
      metadataFilter: true,
    });
  });
});

describe("quoted", () => {
  it("quotes an identifier, doubling a quote in it", () => {
    expect(quoted('we"ird')).toBe('"we""ird"');
  });
});

describe("installedVector", () => {
  it("an extension already installed is read, nothing else sent", async () => {
    const { pool, sent } = scriptedPool((sql) =>
      sql.includes("pg_extension") ? [{ schema: "ext" }] : undefined,
    );

    expect(await installedVector(pool)).toBe("ext");
    expect(sent).toHaveLength(1);
  });
});
