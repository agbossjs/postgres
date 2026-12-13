import type { ResolvedRagFusionPolicy } from "@agboss/core/rag";
import { isHalfvec, quoted, type RagTableShape } from "./rag-schema.js";

/**
 * The retrieval statements of `PostgresHybridRagSource` (agbossjs/postgres#153, agbossjs/agboss#1551): each one
 * parameterized statement keyed on (corpus, tenant, scope id) in every arm. The lexical arm ranks `tsv @@ query` by
 * `ts_rank_cd`, the dense arm by cosine distance on the HNSW index (its own `ORDER BY … LIMIT`, re-ordered after); each
 * arm's order is score, then (source, chunk) byte-wise. A hybrid statement fuses both arms in one CTE as the core's
 * `fuseRetrievals` does: RRF `w_lex / (k + rank_lex) + w_dense / (k + rank_dense)`, or the weighted sum of each arm
 * normalized to [0, 1] (`min-max`, all equal → 1; or `rank`: `1 − (rank − 1) / count`) over the weights' sum — then
 * ordered by the fused score, the best rank in either arm, the dense rank.
 */

/** A query's words as a `to_tsquery` text: its distinct words (2+ letters or digits), quoted, OR-ed; none → `undefined`. */
export function tsQueryOf(query: string): string | undefined {
  const terms = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])]
    .filter((term) => term.length >= 2)
    .slice(0, 12);
  // a term is letters and digits only: nothing in it can break out of its quotes
  return terms.length === 0 ? undefined : terms.map((term) => `'${term}'`).join(" | ");
}

/** A vector as pgvector's text input. */
export const vectorTextOf = (vector: Float32Array): string => `[${Array.from(vector).join(",")}]`;

/** What one statement is built from: the table and the extension's schema. */
export interface QueryShape {
  readonly table: RagTableShape;
  readonly ext: string;
}

/**
 * The scope's key — $1 corpus, $2 tenant, $3 scope id, each compared as given — and $5 the metadata filter (`NULL`:
 * none). Each a constant of its own, so the mutation shard drops it; $4 is the per-arm limit.
 */
const CORPUS = "corpus_name = $1";
const TENANT = "AND tenant_id = $2";
const SCOPE = "AND scope_id = $3";
const FILTER = "AND ($5::jsonb IS NULL OR metadata @> $5::jsonb)";
const COLUMNS = "source_id, chunk_index, text, title, url, metadata";

const KEYED = `${CORPUS} ${TENANT} ${SCOPE} ${FILTER}`;

/** Every arm's order, and the rank it gives: the score, then (source, chunk) byte-wise (`COLLATE "C"` columns). */
const ARM_ORDER = "score DESC, source_id, chunk_index";

/** The lexical arm over parameter `$at` (the `to_tsquery` text): rows of the scope its words match, best first. */
function lexicalArm(shape: QueryShape, at: number): string {
  const { tableName: t, textSearchConfig: cfg } = shape.table;
  return `SELECT ${COLUMNS}, ts_rank_cd(tsv, q)::float8 AS score
    FROM ${t}, to_tsquery('${cfg}'::regconfig, $${String(at)}) AS q
    WHERE ${KEYED} AND tsv @@ q
    ORDER BY ${ARM_ORDER} LIMIT $4`;
}

/** The cosine distance of a row to parameter `$at` (the query's vector), on the expression the HNSW index has. */
function distanceOf(shape: QueryShape, at: number): string {
  const { dimensions } = shape.table;
  const ext = quoted(shape.ext);
  const type = isHalfvec(dimensions)
    ? `${ext}.halfvec(${String(dimensions)})`
    : `${ext}.vector(${String(dimensions)})`;
  const column = isHalfvec(dimensions) ? `(embedding::${type})` : "embedding";
  return `${column} OPERATOR(${ext}.<=>) $${String(at)}::${type}`;
}

/** The dense arm: the scope's nearest rows by the index, then ordered by distance and (source, chunk). */
function denseArm(shape: QueryShape, at: number): string {
  const { tableName: t } = shape.table;
  return `SELECT ${COLUMNS}, 1 - distance AS score FROM (
      SELECT ${COLUMNS}, ${distanceOf(shape, at)} AS distance FROM ${t}
      WHERE ${KEYED} ORDER BY distance LIMIT $4) AS nearest
    ORDER BY ${ARM_ORDER}`;
}

/** The lexical arm alone, `$6` its `to_tsquery` text. */
export const lexicalStatement = (shape: QueryShape): string => lexicalArm(shape, 6);

/** The dense arm alone, `$6` the query's vector. */
export const denseStatement = (shape: QueryShape): string => denseArm(shape, 6);

/** Each arm's part of the fused score: $8 the lexical weight, $9 the dense weight, $11 RRF's k (rrf only). */
function partsOf(fusion: ResolvedRagFusionPolicy): {
  readonly lex: string;
  readonly dense: string;
} {
  if (fusion.strategy === "rrf")
    return {
      lex: "COALESCE($8::float8 / ($11::float8 + l.rank), 0)",
      dense: "COALESCE($9::float8 / ($11::float8 + d.rank), 0)",
    };
  const normalized = (a: string): string =>
    fusion.normalization === "rank"
      ? `CASE WHEN ${a}.rank IS NULL THEN 0 ELSE 1 - (${a}.rank - 1) / ${a}.n END`
      : `CASE WHEN ${a}.rank IS NULL THEN 0 WHEN ${a}.hi = ${a}.lo THEN 1 ELSE (${a}.score - ${a}.lo) / (${a}.hi - ${a}.lo) END`;
  return { lex: `$8::float8 * ${normalized("l")}`, dense: `$9::float8 * ${normalized("d")}` };
}

/** The fused score of a row: RRF's sum, or the weighted sum over the weights' sum. */
function fusedScoreOf(fusion: ResolvedRagFusionPolicy): string {
  const { lex, dense } = partsOf(fusion);
  return fusion.strategy === "rrf"
    ? `${lex} + ${dense}`
    : `(${lex} + ${dense}) / ($8::float8 + $9::float8)`;
}

/** An arm ranked from 1 in its own order, with its count and its scores' range. */
const ranked = (arm: string): string => `SELECT source_id, chunk_index, score,
    row_number() OVER (ORDER BY ${ARM_ORDER})::float8 AS rank, count(*) OVER ()::float8 AS n,
    min(score) OVER () AS lo, max(score) OVER () AS hi
  FROM (${arm}) AS arm`;

/**
 * The hybrid statement: `$6` the `to_tsquery` text (`NULL`: no words, the lexical arm empty), `$7` the query's vector,
 * `$8` and `$9` the weights, `$10` how many fused rows, `$11` RRF's k (an rrf fusion only).
 */
export function hybridStatement(shape: QueryShape, fusion: ResolvedRagFusionPolicy): string {
  const { tableName: t } = shape.table;
  // no words: `to_tsquery(NULL)` is NULL and the lexical arm matches nothing
  return `WITH lex AS (${ranked(lexicalArm(shape, 6))}),
    dense AS (${ranked(denseArm(shape, 7))}),
    fused AS (
      SELECT COALESCE(l.source_id, d.source_id) AS source_id, COALESCE(l.chunk_index, d.chunk_index) AS chunk_index,
        ${fusedScoreOf(fusion)} AS score, LEAST(COALESCE(l.rank, 'Infinity'), COALESCE(d.rank, 'Infinity')) AS best,
        COALESCE(d.rank, 'Infinity'::float8) AS dense_rank
      FROM lex l FULL JOIN dense d ON l.source_id = d.source_id AND l.chunk_index = d.chunk_index)
    SELECT c.source_id, c.chunk_index, c.text, c.title, c.url, c.metadata, f.score
    FROM fused f JOIN ${t} c ON c.corpus_name = $1 AND c.tenant_id = $2 AND c.scope_id = $3
      AND c.source_id = f.source_id AND c.chunk_index = f.chunk_index
    ORDER BY f.score DESC, f.best, f.dense_rank, f.source_id, f.chunk_index LIMIT $10`;
}
