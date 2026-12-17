import type { MigratePostgresRagOptions } from "./rag/migrate-rag.js";

/**
 * `agboss-postgres migrate --rag` (agbossjs/postgres#153): the opt-in schema of `@agboss/postgres/rag` — the `vector`
 * extension and one chunk table — for a Kubernetes init Job; the store migrations never make it.
 */

/** The switch, and the flags with a value it takes. */
export const RAG = "--rag";
export const RAG_FLAGS: readonly string[] = ["--table", "--dimensions", "--text-search-config"];

/** What `migrate --rag` asks for; a string → a usage problem. */
export function ragTargetOf(
  flags: ReadonlyMap<string, string>,
  base: { readonly url: string; readonly schema?: string },
): MigratePostgresRagOptions | string {
  const dimensions = Number(flags.get("--dimensions"));
  if (!Number.isInteger(dimensions)) return "--rag needs --dimensions <n>, a whole number";
  const tableName = flags.get("--table");
  const textSearchConfig = flags.get("--text-search-config");
  return {
    ...base,
    dimensions,
    ...(tableName === undefined ? {} : { tableName }),
    ...(textSearchConfig === undefined ? {} : { textSearchConfig }),
  };
}

/** The line a `--rag` run prints. */
export const ragLineOf = (target: MigratePostgresRagOptions): string =>
  `rag table ${target.tableName ?? "agboss_rag_chunks"} ready: vector(${String(target.dimensions)})${target.schema === undefined ? "" : ` (${target.schema})`}`;
