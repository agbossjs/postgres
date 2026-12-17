---
section: Added
issue: 1533
---

**`@agboss/postgres/rag`: an opt-in hybrid knowledge base on PostgreSQL** (agbossjs/agboss#1533, #1551,
agbossjs/postgres#153). `PostgresHybridRagSource` serves full-text search (`tsvector`, `ts_rank_cd`) and pgvector HNSW
cosine similarity from one chunk table, fused natively in one CTE by RRF or a weighted sum exactly as the core's
`fuseRetrievals` (`static capabilities`: full-text, cosine up to 4000 dimensions — a `halfvec` index past 2000 —,
`rrf` and `weighted`, a metadata filter). Every arm is keyed on (corpus, tenant, scope id) byte-wise; ids are
`${source}#${chunkIndex}`; `index()` embeds only the chunks whose text changed (an unchanged re-index costs `$0`);
`deleteScope` erases one scope or every scope of a tenant by an index range, never the shared corpus. The schema is
opt-in: `migratePostgresRag` or `agboss-postgres migrate --rag --dimensions <n>`, or the source's start under
`SchemaSetup.MigrateOnStart`; the store migrations never need the `vector` extension
(`PostgresVectorExtensionMissingError` names its absence).
