import { DataKey, ErasureAction, type DataMap, type DataMapCollection } from "@agboss/core";
import type pg from "pg";
import { firstRowOf } from "../../connection/query.js";

/**
 * Whether a store still holds data of a tree (agbossjs/agboss#1689, the probe the GC of ended trees' fence rows asks before a
 * row goes), derived from the store's data map as the core's SQLite stores derive theirs (`probingOn`): for each collection an
 * erasure acts on, one `SELECT 1 … LIMIT 1` of a row of the tree's tenant whose `Root` column is the tree's root, whose
 * `Execution` column is one of its executions, or — when the probe is asked with a thread — whose `Thread` column is the
 * thread. A collection with no tenant key cannot be selected by an erasure of an owner or a thread, so it is never the tree's
 * data. The tree is the core's `ProbedTree`, which this package's core pin may not export yet.
 */
export interface ProbedTree {
  readonly tenantId: string;
  readonly rootExecutionId: string;
  readonly executionIds: readonly string[];
  readonly threadId?: string | undefined;
}

/** The condition that reaches the tree and its values (`$1` the tenant); `undefined` when the collection's keys reach no tree. */
function reachOf(
  collection: DataMapCollection,
  tree: ProbedTree,
): { readonly sql: string; readonly values: readonly unknown[] } | undefined {
  const { keys } = collection;
  const tenant = keys[DataKey.Tenant];
  if (tenant === undefined || collection.erasure === ErasureAction.Keep) return undefined;
  const values: unknown[] = [tree.tenantId];
  const alternatives: string[] = [];
  const at = (value: unknown): string => {
    values.push(value);
    return `$${String(values.length)}`;
  };
  const root = keys[DataKey.Root];
  if (root !== undefined) alternatives.push(`${root} = ${at(tree.rootExecutionId)}`);
  const execution = keys[DataKey.Execution];
  if (execution !== undefined)
    alternatives.push(
      `${execution} = ANY(${at([tree.rootExecutionId, ...tree.executionIds])}::text[])`,
    );
  const thread = keys[DataKey.Thread];
  if (thread !== undefined && tree.threadId !== undefined)
    alternatives.push(`${thread} = ${at(tree.threadId)}`);
  if (alternatives.length === 0) return undefined;
  return { sql: `${tenant} = $1 AND (${alternatives.join(" OR ")})`, values };
}

/** A store's `holdsDataOf` over its pool: one read per collection of the map the tree's keys reach. */
export const holdingOn =
  (pool: () => pg.Pool, map: DataMap) =>
  async (tree: ProbedTree): Promise<boolean> => {
    for (const [name, collection] of Object.entries(map.collections)) {
      const reach = reachOf(collection, tree);
      if (reach === undefined) continue;
      const found = await firstRowOf(
        pool(),
        `SELECT 1 AS found FROM ${name} WHERE ${reach.sql} LIMIT 1`,
        reach.values,
      );
      if (found !== undefined) return true;
    }
    return false;
  };
