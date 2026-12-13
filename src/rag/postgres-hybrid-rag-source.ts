import { createHash } from "node:crypto";
import { SchemaSetup } from "@agboss/core/stores";
import {
  RagSource,
  type RagCapabilities,
  type RagDeleteOptions,
  type RagIndexOptions,
  type RagIndexReport,
  type RagRetrieval,
  type RagRetrieveOptions,
} from "@agboss/core/rag";
import { usd } from "@agboss/core/units";
import { z } from "zod";
import { schemaSetupOf, type PostgresConnection } from "../connection/postgres-connection.js";
import { firstRowOf } from "../connection/query.js";
import { RAG_DATA_MAP } from "./rag-data-map.js";
import {
  documentsIn,
  folderOf,
  type RagDirectory,
  type RagDocument,
  type RagScopeKey,
} from "./rag-documents.js";
import { PostgresRagSchemaError } from "./rag-errors.js";
import { builtScope, type ScopeRows } from "./rag-index.js";
import { retrieved } from "./rag-retrieve.js";
import {
  checkedRagSchema,
  checkedShape,
  DEFAULT_RAG_TABLE,
  DEFAULT_TEXT_SEARCH_CONFIG,
  migratedRagSchema,
  vectorSchemaOf,
  type RagTableShape,
} from "./rag-schema.js";

/** How a `PostgresHybridRagSource` keeps and finds its passages. */
export interface PostgresHybridRagOptions {
  /** The vectors' length (1 to 4000): the `@Rag`'s `dimensions`, the table's `vector(<dimensions>)`. */
  readonly dimensions: number;
  /** The corpus its rows are kept under, so several `@Rag`s share one table (default: the class's name). */
  readonly corpus?: string;
  /** The table, a lowercase identifier (default `agboss_rag_chunks`). */
  readonly tableName?: string;
  /** The text search configuration of the table's `tsv` (default `"simple"`, safe for every language). */
  readonly textSearchConfig?: string;
  /** Where `index()` reads a scope's Markdown: one folder, or a scope's own by its whole key. */
  readonly directory?: RagDirectory;
  /** Upper bound of a chunk, in characters (default 800). */
  readonly maxChunkLength?: number;
}

const DEFAULT_CHUNK_LENGTH = 800;

/** The rows of a scope: the pair (tenant, scope id) as given, or the shared corpus; one part alone is no scope. */
function rowsOf(corpus: string, key: RagScopeKey): ScopeRows {
  const { tenantId, scopeId } = key;
  if (tenantId === undefined && scopeId === undefined) return { corpus, tenantId: "", scopeId: "" };
  if (tenantId === undefined || scopeId === undefined || tenantId === "" || scopeId === "")
    throw new TypeError(
      "PostgresHybridRagSource: a scope names its tenant and its id (non-empty), or neither (shared)",
    );
  return { corpus, tenantId, scopeId };
}

const Digest = z.object({ digest: z.string() });

/**
 * A knowledge base on PostgreSQL (agbossjs/postgres#153, agbossjs/agboss#1533, #1551): full-text search (`tsvector`,
 * `ts_rank_cd`) and pgvector HNSW cosine similarity over one chunk table, fused natively in one CTE by reciprocal rank
 * fusion or a weighted sum, as the core's `fuseRetrievals`. Every statement is keyed on (corpus, tenant, scope id) as
 * given; a passage's id is `${source}#${chunkIndex}`. `index()` embeds only the chunks whose text changed, through the
 * pipeline's `embedDocuments`; `deleteScope` erases one scope or the whole tenant, vectors included. Its schema is
 * opt-in (`migratePostgresRag`): made at start under `SchemaSetup.MigrateOnStart`, checked under `SchemaSetup.Check`.
 *
 * `@Rag({ name: "docs", scope: RagScope.Tenant, topK: 5, retrieval: { mode: "hybrid", dense: { embeddingModel, dimensions: 1536 } }, deps: [PostgresConnection] })`
 * on `class Docs extends PostgresHybridRagSource { constructor(c: PostgresConnection) { super(c, { dimensions: 1536, directory }) } }`.
 */
export class PostgresHybridRagSource<
  TFilter = Readonly<Record<string, string | number | boolean | null>>,
> extends RagSource<TFilter> {
  /** What its table keeps (agbossjs/agboss#1470): the default table's passages and vectors, deleted by an erasure. */
  static readonly dataMap = RAG_DATA_MAP;

  /** What it serves (agbossjs/agboss#1551): full text, cosine vectors up to 4000, RRF and weighted fusion, a metadata filter. */
  static readonly capabilities: RagCapabilities = {
    lexical: ["full-text"],
    dense: { maxDimensions: 4000, similarities: ["cosine"] },
    nativeFusion: ["rrf", "weighted"],
    metadataFilter: true,
  };

  protected readonly shape: RagTableShape;
  protected readonly corpus: string;

  constructor(
    protected readonly connection: PostgresConnection,
    protected readonly options: PostgresHybridRagOptions,
  ) {
    super();
    this.shape = checkedShape({
      tableName: options.tableName ?? DEFAULT_RAG_TABLE,
      dimensions: options.dimensions,
      textSearchConfig: options.textSearchConfig ?? DEFAULT_TEXT_SEARCH_CONFIG,
    });
    this.corpus = options.corpus ?? new.target.name;
  }

  /** The start (agbossjs/postgres#153): the table made under `SchemaSetup.MigrateOnStart`, else checked. */
  async onInit(): Promise<void> {
    const { pool } = this.connection;
    await (schemaSetupOf(this.connection) === SchemaSetup.MigrateOnStart
      ? migratedRagSchema(pool, this.shape)
      : checkedRagSchema(pool, this.shape));
  }

  protected override async retrieve(
    query: string,
    options: RagRetrieveOptions<TFilter>,
  ): Promise<RagRetrieval> {
    options.signal.throwIfAborted();
    const rows = rowsOf(this.corpus, options);
    const policy = options.retrieval ?? {
      mode: "lexical" as const,
      lexical: { language: this.shape.textSearchConfig },
    };
    const results = await retrieved(this.connection.pool, this.shape, rows, query, {
      ...options,
      policy,
    });
    options.signal.throwIfAborted();
    return { results, costUsd: usd(0) };
  }

  protected override async index(options: RagIndexOptions): Promise<RagIndexReport> {
    options.signal.throwIfAborted();
    const rows = rowsOf(this.corpus, options);
    const documents = await this.documentsOf(options, options.signal);
    const ext = await vectorSchemaOf(this.connection.pool);
    if (ext === undefined)
      throw new PostgresRagSchemaError("the vector extension is not installed");
    const report = await builtScope(this.connection.pool, { ...this.shape, ext }, rows, {
      documents,
      maxChunkLength: this.options.maxChunkLength ?? DEFAULT_CHUNK_LENGTH,
      embed: options.embedDocuments,
      signal: options.signal,
    });
    // the embeddings' spend is the pipeline's to charge, once: never added here
    return { ...report, costUsd: usd(0) };
  }

  /** Deletes one scope's passages, or every scope of the tenant (no `scopeId`), vectors included; how many went. */
  protected override async deleteScope(options: RagDeleteOptions): Promise<number> {
    const tenant = rowsOf(this.corpus, {
      tenantId: options.tenantId,
      scopeId: options.scopeId ?? "*",
    });
    const result = await this.connection.pool.query(
      `DELETE FROM ${this.shape.tableName} WHERE corpus_name = $1 AND tenant_id = $2 AND tenant_id <> ''
         AND ($3::text IS NULL OR scope_id = $3::text)`,
      [tenant.corpus, tenant.tenantId, options.scopeId ?? null],
    );
    return result.rowCount ?? 0;
  }

  /** The identity of what it serves (agbossjs/agboss#863): every chunk's key and text digest, the table's shape and chunk length. */
  override async fingerprint(): Promise<string> {
    const row = await firstRowOf(
      this.connection.pool,
      `SELECT COALESCE(encode(sha256(convert_to(string_agg(
         concat_ws(E'\\x1f', tenant_id, scope_id, source_id, chunk_index::text, content_sha256), E'\\x1e'
         ORDER BY tenant_id, scope_id, source_id, chunk_index), 'UTF8')), 'hex'), '') AS digest
       FROM ${this.shape.tableName} WHERE corpus_name = $1`,
      [this.corpus],
    );
    const { digest } = Digest.parse(row);
    const { dimensions, textSearchConfig } = this.shape;
    const chunk = this.options.maxChunkLength ?? DEFAULT_CHUNK_LENGTH;
    const identity = JSON.stringify([digest, dimensions, textSearchConfig, chunk]);
    return createHash("sha256").update(identity).digest("hex");
  }

  /** A scope's documents: its folder's Markdown (`options.directory`); a subclass reads them from elsewhere. */
  protected async documentsOf(
    key: RagScopeKey,
    signal: AbortSignal,
  ): Promise<readonly RagDocument[]> {
    const { directory } = this.options;
    if (directory === undefined)
      throw new TypeError(
        "PostgresHybridRagSource: index() reads a scope's documents from options.directory — give one, or override documentsOf",
      );
    return documentsIn(folderOf(directory, key), signal);
  }
}
