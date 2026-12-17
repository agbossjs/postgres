import { isDeepStrictEqual } from "node:util";
import type { EmbeddedBatch } from "@agboss/core/rag";
import type pg from "pg";
import { z } from "zod";
import { rowsOf, type Queryable } from "../connection/query.js";
import { inPoolTransaction } from "../connection/transaction.js";
import { escapedText } from "../stores/nul-escape.js";
import { chunkMarkdown, sha256Of, type RagDocument } from "./rag-documents.js";
import { PostgresInvalidDimensionsError } from "./rag-errors.js";
import { vectorTextOf } from "./rag-query.js";
import { quoted, type RagTableShape } from "./rag-schema.js";

/**
 * One scope's index build of `PostgresHybridRagSource` (agbossjs/postgres#153): the documents cut into chunks, each
 * compared with the row it has — only a chunk whose text changed (its SHA-256) is embedded, through the pipeline's
 * `embedDocuments` (charged once, by the core), so an unchanged re-index costs `$0` — then, in ONE transaction under the
 * scope's advisory lock, the changed rows upserted and the rows of chunks no document has any more deleted: a reader
 * sees the scope before or after the build, never half of it.
 */

/** A scope's rows: (corpus, tenant, scope id); `''` and `''` are the shared corpus. */
export interface ScopeRows {
  readonly corpus: string;
  readonly tenantId: string;
  readonly scopeId: string;
}

/** One chunk as the table keeps it. */
interface Chunk {
  readonly source: string;
  readonly index: number;
  readonly text: string;
  readonly sha: string;
  readonly title: string | null;
  readonly url: string | null;
  readonly metadata: unknown;
}

const StoredRow = z.object({
  source_id: z.string(),
  chunk_index: z.number(),
  content_sha256: z.string(),
  title: z.string().nullable(),
  url: z.string().nullable(),
  metadata: z.unknown(),
});

const keyOfChunk = (source: string, index: number): string => JSON.stringify([source, index]);

/** Every document's chunks, numbered from 0 per document. */
function chunksOf(documents: readonly RagDocument[], max: number): readonly Chunk[] {
  return documents.flatMap((document) =>
    chunkMarkdown(document.text, max).map((text, index) => ({
      source: document.source,
      index,
      text: escapedText(text),
      sha: sha256Of(text),
      title: document.title === undefined ? null : escapedText(document.title),
      url: document.url ?? null,
      metadata: document.metadata ?? null,
    })),
  );
}

/** The scope's rows as stored, by chunk. */
async function storedOf(database: Queryable, table: string, rows: ScopeRows) {
  const found = await rowsOf(
    database,
    `SELECT source_id, chunk_index, content_sha256, title, url, metadata FROM ${table}
     WHERE corpus_name = $1 AND tenant_id = $2 AND scope_id = $3`,
    [rows.corpus, rows.tenantId, rows.scopeId],
  );
  return new Map(
    found.map((row) => {
      const stored = StoredRow.parse(row);
      return [keyOfChunk(stored.source_id, stored.chunk_index), stored] as const;
    }),
  );
}

/** The vectors of `texts`, each checked: one per text, of the table's length, finite. */
async function vectorsOf(
  texts: readonly string[],
  dimensions: number,
  embed: ((texts: readonly string[]) => Promise<EmbeddedBatch>) | undefined,
): Promise<readonly Float32Array[]> {
  // Stryker disable next-line ArrayDeclaration: equivalent: no chunk to embed, the vectors are read per chunk embedded (none)
  if (texts.length === 0) return [];
  if (embed === undefined)
    throw new TypeError(
      "PostgresHybridRagSource: the index holds vectors — give the @Rag an embeddingModel (or a dense or hybrid retrieval) so the pipeline embeds the chunks",
    );
  const { vectors } = await embed(texts);
  if (vectors.length !== texts.length)
    throw new TypeError(
      `PostgresHybridRagSource: ${String(texts.length)} chunks were embedded into ${String(vectors.length)} vectors`,
    );
  for (const vector of vectors)
    if (vector.length !== dimensions || !vector.every((value) => Number.isFinite(value)))
      throw new PostgresInvalidDimensionsError(vector.length, "an embedded vector's length");
  return vectors;
}

/** What a build is asked for: its documents, chunk length, the embedder and the signal. */
export interface IndexBuild {
  readonly documents: readonly RagDocument[];
  readonly maxChunkLength: number;
  readonly embed: ((texts: readonly string[]) => Promise<EmbeddedBatch>) | undefined;
  readonly signal: AbortSignal;
}

/** The scope's builds serialize on its key's hash (a key of this package's own). */
const LOCK = "SELECT pg_advisory_xact_lock(hashtextextended($1::text, 1153))";

/** The changed chunks of a build: new text (with its vector), or the same text with other title, url or metadata. */
interface Writes {
  readonly chunks: readonly Chunk[];
  readonly embedded: readonly (Chunk & { readonly vector: string })[];
  readonly touched: readonly Chunk[];
}

const UPSERT = (
  t: string,
  vector: string,
): string => `INSERT INTO ${t} (corpus_name, tenant_id, scope_id, source_id,
    chunk_index, content_sha256, text, title, url, metadata, embedding)
  SELECT $1, $2, $3, s, i, h, x, ti, u, m::jsonb, e::${vector}
  FROM unnest($4::text[], $5::int[], $6::text[], $7::text[], $8::text[], $9::text[], $10::text[], $11::text[])
    AS put(s, i, h, x, ti, u, m, e)
  ON CONFLICT (corpus_name, tenant_id, scope_id, source_id, chunk_index) DO UPDATE SET
    content_sha256 = EXCLUDED.content_sha256, text = EXCLUDED.text, title = EXCLUDED.title, url = EXCLUDED.url,
    metadata = EXCLUDED.metadata, embedding = EXCLUDED.embedding`;

const TOUCH = (
  t: string,
): string => `UPDATE ${t} AS c SET title = put.ti, url = put.u, metadata = put.m::jsonb
  FROM unnest($4::text[], $5::int[], $6::text[], $7::text[], $8::text[]) AS put(s, i, ti, u, m)
  WHERE c.corpus_name = $1 AND c.tenant_id = $2 AND c.scope_id = $3 AND c.source_id = put.s AND c.chunk_index = put.i`;

const metadataTextOf = (c: Chunk): string | null =>
  c.metadata === null ? null : JSON.stringify(c.metadata);

/** The build's writes in one transaction, under the scope's lock: upserts, touches, the gone chunks deleted. */
async function written(
  pool: pg.Pool,
  shape: RagTableShape & { readonly ext: string },
  rows: ScopeRows,
  write: Writes,
): Promise<void> {
  const t = shape.tableName;
  const vector = `${quoted(shape.ext)}.vector(${String(shape.dimensions)})`;
  const key = [rows.corpus, rows.tenantId, rows.scopeId];
  const { embedded: e, touched } = write;
  await inPoolTransaction(pool, async (client) => {
    await client.query(LOCK, [JSON.stringify([t, ...key])]);
    await client.query(UPSERT(t, vector), [
      ...key,
      ...[e.map((c) => c.source), e.map((c) => c.index), e.map((c) => c.sha)],
      ...[e.map((c) => c.text), e.map((c) => c.title), e.map((c) => c.url)],
      ...[e.map(metadataTextOf), e.map((c) => c.vector)],
    ]);
    await client.query(TOUCH(t), [
      ...key,
      ...[touched.map((c) => c.source), touched.map((c) => c.index)],
      ...[touched.map((c) => c.title), touched.map((c) => c.url), touched.map(metadataTextOf)],
    ]);
    await client.query(
      `DELETE FROM ${t} WHERE corpus_name = $1 AND tenant_id = $2 AND scope_id = $3
         AND (source_id, chunk_index) NOT IN (SELECT * FROM unnest($4::text[], $5::int[]))`,
      [...key, write.chunks.map((c) => c.source), write.chunks.map((c) => c.index)],
    );
  });
}

/** One build: the documents and chunks it has, and the documents it left as they were. */
export async function builtScope(
  pool: pg.Pool,
  shape: RagTableShape & { readonly ext: string },
  rows: ScopeRows,
  build: IndexBuild,
): Promise<{ readonly documents: number; readonly chunks: number; readonly skipped: number }> {
  const chunks = chunksOf(build.documents, build.maxChunkLength);
  const stored = await storedOf(pool, shape.tableName, rows);
  const rowOf = (c: Chunk) => stored.get(keyOfChunk(c.source, c.index));
  const toEmbed = chunks.filter((c) => rowOf(c)?.content_sha256 !== c.sha);
  const touched = chunks.filter((c) => {
    const row = rowOf(c);
    return (
      row?.content_sha256 === c.sha &&
      (row.title !== c.title || row.url !== c.url || !isDeepStrictEqual(row.metadata, c.metadata))
    );
  });
  build.signal.throwIfAborted();
  const vectors = await vectorsOf(
    toEmbed.map((c) => c.text),
    shape.dimensions,
    build.embed,
  );
  build.signal.throwIfAborted();
  const embedded = toEmbed.map((c, at) => ({
    ...c,
    vector: vectorTextOf(vectors[at] ?? new Float32Array()),
  }));
  await written(pool, shape, rows, { chunks, embedded, touched });
  const kept = new Map<string, number>();
  for (const row of stored.values()) kept.set(row.source_id, (kept.get(row.source_id) ?? 0) + 1);
  const counted = new Map<string, number>();
  for (const c of chunks) counted.set(c.source, (counted.get(c.source) ?? 0) + 1);
  const changed = new Set([...toEmbed, ...touched].map((c) => c.source));
  const skipped = build.documents.filter(
    (d) => !changed.has(d.source) && kept.get(d.source) === counted.get(d.source),
  ).length;
  return { documents: build.documents.length, chunks: chunks.length, skipped };
}
