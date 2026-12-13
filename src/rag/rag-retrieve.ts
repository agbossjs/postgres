import type {
  RagRetrieveOptions,
  RagSearchResultDto,
  ResolvedRagRetrievalPolicy,
} from "@agboss/core/rag";
import type pg from "pg";
import { z } from "zod";
import { rowsOf } from "../connection/query.js";
import { inPoolTransaction } from "../connection/transaction.js";
import { unescapedText } from "../stores/nul-escape.js";
import { armStatement, hybridStatement, tsQueryOf, vectorTextOf } from "./rag-query.js";
import { vectorSchemaOf, type RagTableShape } from "./rag-schema.js";
import { PostgresRagSchemaError } from "./rag-errors.js";
import type { ScopeRows } from "./rag-index.js";

/**
 * One retrieval of `PostgresHybridRagSource` (agbossjs/postgres#153, agbossjs/agboss#1551): the policy checked against
 * the table (its text search configuration, its vector length, cosine), then one statement in one transaction whose
 * HNSW scan is told to iterate (`hnsw.iterative_scan = strict_order`, `ef_search` at least the candidates): a scope's
 * filter never starves the index's candidates, and the arm's order stays exact.
 */

const Hit = z.object({
  source_id: z.string(),
  chunk_index: z.number(),
  text: z.string(),
  title: z.string().nullable(),
  url: z.string().nullable(),
  metadata: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
    .nullable(),
  score: z.number(),
});

/** A row as a result: its id `${source}#${chunkIndex}`, the source it cites, its text, its score. */
function resultOf(row: unknown): RagSearchResultDto {
  const hit = Hit.parse(row);
  return {
    id: `${hit.source_id}#${String(hit.chunk_index)}`,
    source: hit.source_id,
    text: unescapedText(hit.text),
    score: hit.score,
    ...(hit.title === null ? {} : { title: unescapedText(hit.title) }),
    ...(hit.url === null ? {} : { url: hit.url }),
    ...(hit.metadata === null ? {} : { metadata: hit.metadata }),
  };
}

/** The lexical language a policy asks: the table's own configuration only (its `tsv` is made with it). */
function assertLanguage(policy: ResolvedRagRetrievalPolicy, shape: RagTableShape): void {
  if (policy.mode === "dense" || policy.lexical.language === shape.textSearchConfig) return;
  throw new TypeError(
    `PostgresHybridRagSource: the @Rag asks the lexical language "${policy.lexical.language}", the table is searched with "${shape.textSearchConfig}" (textSearchConfig)`,
  );
}

/** The query's vector checked against the table: present, of its length, compared by cosine. */
function vectorOf(
  policy: ResolvedRagRetrievalPolicy,
  shape: RagTableShape,
  vector: Float32Array | undefined,
): string {
  if (policy.mode === "lexical") return "";
  const { dense } = policy;
  if (dense.similarity !== "cosine")
    throw new TypeError(
      `PostgresHybridRagSource: it compares vectors by cosine, not ${dense.similarity}`,
    );
  if (
    vector?.length !== shape.dimensions ||
    (dense.dimensions ?? shape.dimensions) !== shape.dimensions
  )
    throw new TypeError(
      `PostgresHybridRagSource: the query's vector has ${String(vector?.length ?? 0)} dimensions, the table holds ${String(shape.dimensions)}`,
    );
  return vectorTextOf(vector);
}

/** The statement and parameters of a retrieval; `undefined` when it can match nothing (a lexical query of no words). */
function statementOf(
  shape: RagTableShape & { readonly ext: string },
  rows: ScopeRows,
  options: RagRetrieveOptions<unknown> & { readonly policy: ResolvedRagRetrievalPolicy },
  words: string | undefined,
): { readonly sql: string; readonly values: readonly unknown[] } | undefined {
  const { policy, topK } = options;
  const query = { table: shape, ext: shape.ext };
  const key = [rows.corpus, rows.tenantId, rows.scopeId];
  const filter = options.filter === undefined ? null : JSON.stringify(options.filter);
  const vector = vectorOf(policy, shape, options.queryVector);
  if (policy.mode === "lexical")
    return words === undefined
      ? undefined
      : { sql: armStatement(query, "lexical"), values: [...key, topK, filter, words] };
  if (policy.mode === "dense")
    return { sql: armStatement(query, "dense"), values: [...key, topK, filter, vector] };
  const { fusion } = policy;
  const perArm = Math.max(policy.candidatesPerArm, topK);
  const { lexical: wl, dense: wd } = fusion.weights;
  const values = [...key, perArm, filter, words ?? null, vector, wl, wd, topK];
  return {
    sql: hybridStatement(query, fusion),
    values: fusion.strategy === "rrf" ? [...values, fusion.k] : values,
  };
}

/** The HNSW scan's settings of the retrieval's transaction: iterate past filtered-out rows, keep the order exact. */
const HNSW = `SELECT set_config('hnsw.iterative_scan', 'strict_order', true),
  set_config('hnsw.ef_search', LEAST(GREATEST($1::int, 40), 1000)::text, true)`;

/** The results of a retrieval, best first. */
export async function retrieved(
  pool: pg.Pool,
  shape: RagTableShape,
  rows: ScopeRows,
  query: string,
  options: RagRetrieveOptions<unknown> & { readonly policy: ResolvedRagRetrievalPolicy },
): Promise<readonly RagSearchResultDto[]> {
  assertLanguage(options.policy, shape);
  return inPoolTransaction(pool, async (client) => {
    const ext = await vectorSchemaOf(client);
    if (ext === undefined)
      throw new PostgresRagSchemaError("the vector extension is not installed");
    const statement = statementOf({ ...shape, ext }, rows, options, tsQueryOf(query));
    if (statement === undefined) return [];
    await client.query(HNSW, [statement.values[3]]);
    return (await rowsOf(client, statement.sql, statement.values)).map(resultOf);
  });
}
