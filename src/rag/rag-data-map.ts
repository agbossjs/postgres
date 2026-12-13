import type { DataMap } from "@agboss/core";
import { collection, Delete, None, Owner, Payload, Tenant } from "../stores/data-maps/builders.js";
import { DEFAULT_RAG_TABLE } from "./rag-schema.js";

/**
 * What `PostgresHybridRagSource` keeps (agbossjs/agboss#1470, ADR-0037), on its default table: the passages and their
 * vectors, deleted by an erasure (`deleteScope`, agbossjs/agboss#1471). `tenant_id` is a row's tenant (`''` for the shared
 * corpus, which no erasure selects); `scope_id` the scope's id within it — the owner's for `RagScope.Owner`, the
 * tenant's own for `RagScope.Tenant`. Both are indexed (`<table>_by_tenant`): an erasure is an index range, never a scan.
 */
export const RAG_DATA_MAP: DataMap = {
  collections: {
    [DEFAULT_RAG_TABLE]: {
      ...collection(
        Delete,
        { [Tenant]: "tenant_id", [Owner]: "scope_id" },
        {
          [None]: "corpus_name, tenant_id, scope_id, source_id, chunk_index, content_sha256",
          // the lexemes and the vector are the text's own: personal data as much as it is
          [Payload]: "text, title, url, metadata, tsv, embedding",
        },
      ),
      keyDescription:
        "tenant_id is the row's tenant ('' for the shared corpus); scope_id is the scope's id within it: the owner's for RagScope.Owner, the tenant's own id for RagScope.Tenant",
    },
  },
};
