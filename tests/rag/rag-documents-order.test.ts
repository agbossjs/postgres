import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { documentsIn } from "../../src/rag/rag-documents.js";

/**
 * The folder's listing order is the file system's (APFS sorts by name, ext4 by hash): a scope's documents — and so its
 * chunks and their ids — come in path order whatever it is. Here the listing comes back reversed.
 */
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    readdir: async (folder: string, options: { readonly recursive: boolean }) =>
      (await fs.readdir(folder, options)).reverse(),
  };
});

describe("a scope's documents, listed out of order", () => {
  it("are read in path order, not in the order the folder lists them", async () => {
    const folder = await mkdtemp(join(tmpdir(), "rag-order-"));
    for (const name of ["a.md", "b.md", "c.md"]) await writeFile(join(folder, name), name);

    const documents = await documentsIn(folder, new AbortController().signal);

    expect(documents.map((document) => document.source)).toEqual(["a.md", "b.md", "c.md"]);
  });
});
