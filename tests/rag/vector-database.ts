import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll } from "vitest";
import type { RagDirectoryKey } from "../../src/rag/index.js";
import { DROP_BOUND_MS, dropOnServer } from "../support/drop-schemas.js";
import { newSchemaName, urlOnSchema } from "../support/database.js";

/**
 * The pgvector server of the RAG tests (agbossjs/postgres#153): `AGBOSS_POSTGRES_VECTOR_TEST_URL` names it — a
 * `pgvector/pgvector:pg16` — and every test of `tests/rag/` fails without it, never skips. The store suites stay on
 * `AGBOSS_POSTGRES_TEST_URL`, a stock PostgreSQL with no pgvector (AC3). The extension is made once in `public` (a
 * test schema dropped with an extension in it would take every other file's vectors with it).
 */
export function vectorServerUrl(): string {
  const url = process.env.AGBOSS_POSTGRES_VECTOR_TEST_URL;
  if (url === undefined || url === "")
    throw new Error(
      "AGBOSS_POSTGRES_VECTOR_TEST_URL is not set: the RAG tests need a pgvector server — docker run -d -e POSTGRES_PASSWORD=pw -p 5433:5432 pgvector/pgvector:pg16",
    );
  return url;
}

async function onVectorServer(sql: string): Promise<void> {
  const client = new pg.Client({ connectionString: vectorServerUrl() });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

/** The file's schema on the vector server, its URL after `beforeAll`; dropped after the file. */
export function vectorDatabase(): { readonly url: () => string } {
  let schema: string | undefined;
  beforeAll(async () => {
    // two files at once: one makes it, the other's IF NOT EXISTS (or unique violation) finds it made
    await onVectorServer("CREATE EXTENSION IF NOT EXISTS vector SCHEMA public").catch(
      () => undefined,
    );
    schema = newSchemaName();
    await onVectorServer(`CREATE SCHEMA ${schema}`);
  });
  afterAll(async () => {
    if (schema !== undefined) await dropOnServer(vectorServerUrl())(schema, DROP_BOUND_MS);
  });
  return {
    url: () => {
      if (schema === undefined) throw new Error("the vector database is created in beforeAll");
      return urlOnSchema(vectorServerUrl(), schema);
    },
  };
}

/**
 * A database of its own on the vector server, with no extension installed (pgvector available, not created): what a
 * first start or a first `migrate --rag` meets. Dropped after the file.
 */
export function bareVectorDatabase(): { readonly url: () => string } {
  const name = `${newSchemaName()}_db`;
  beforeAll(async () => {
    await onVectorServer(`CREATE DATABASE ${name}`);
  });
  afterAll(async () => {
    await onVectorServer(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  });
  return {
    url: () => {
      const url = new URL(vectorServerUrl());
      url.pathname = `/${name}`;
      return url.toString();
    },
  };
}

/** Folders of documents, one per scope key, written by a test and read by the source's `directory` callback. */
export class DocumentFolders {
  readonly #root = mkdtempSync(join(tmpdir(), "agboss-rag-"));
  readonly #folders = new Map<string, string>();
  #made = 0;

  /** The folder of a scope key, `undefined` when the test wrote none. */
  readonly directory = (key: RagDirectoryKey): string | undefined =>
    this.#folders.get(JSON.stringify([key.tenantId ?? null, key.scopeId ?? null]));

  /** Makes `documents` the whole folder of the scope key. */
  write(
    key: { readonly tenantId?: string | undefined; readonly scopeId?: string | undefined },
    documents: readonly { readonly source: string; readonly text: string }[],
  ): void {
    const name = JSON.stringify([key.tenantId ?? null, key.scopeId ?? null]);
    this.#made += 1;
    const folder = join(this.#root, String(this.#made));
    rmSync(this.#folders.get(name) ?? join(this.#root, "none"), { recursive: true, force: true });
    mkdirSync(folder, { recursive: true });
    for (const document of documents) {
      mkdirSync(dirname(join(folder, document.source)), { recursive: true });
      writeFileSync(join(folder, document.source), document.text);
    }
    this.#folders.set(name, folder);
  }

  clear(): void {
    this.#folders.clear();
  }
}
