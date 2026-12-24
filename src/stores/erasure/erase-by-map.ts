import {
  DataKind,
  ErasureAction,
  ErasureKind,
  type DataMap,
  type DataMapCollection,
  type ErasureScope,
  type ErasureTarget,
  type StoreErasure,
} from "@agboss/core";
import { changesOf, rowsOf, type Queryable } from "../../connection/query.js";
import { inLongTransaction } from "../../connection/transaction.js";
import type pg from "pg";
import { CHILDREN, reachOf, wheresOf, type Reach } from "./erase-select.js";

/**
 * A store's erasure on PostgreSQL (agbossjs/agboss#1471, ADR-0037), driven by its own data map: each collection is selected
 * by every key the scope reaches and treated as its `ErasureAction` says — rows deleted, payload columns nulled and
 * `erased` raised for a tombstone, free-text columns nulled for a clear. The trees and threads of an owner or a thread are
 * read once, first, from the tree-fence rows (which an erasure keeps: a crashed erasure finds the same rows again) and
 * the records' thread owners. One transaction; rows that hang on others go first (a child before its parent, the records
 * before their thread) so no foreign key is met.
 */

/**
 * What a payload tombstone sets on the root queue (agbossjs/agboss#1614): a root still queued or running when its scope is erased
 * ends here — no claim takes it, no worker's end reaches it — so it never counts as waiting or running, and its ended row is
 * cleaned up with its key's time. Written with the tombstones above, but a row with no business key is deleted outright first.
 */
const ROOT_QUEUE_TOMBSTONE = `payload = NULL, erased = true,
    ended_at = CASE WHEN status IN ('queued', 'running') THEN COALESCE(ended_at, queued_at) ELSE ended_at END,
    status = CASE WHEN status IN ('queued', 'running') THEN 'cancelled' ELSE status END`;

/**
 * What a payload tombstone sets: the key, the mark and the row stay, every payload goes and `erased` is raised, so a replay of
 * the key is refused (`EffectErasedError`) before anything is compared. An outbound call's record is one JSON object whose
 * other fields (status, attempt, owner) are what its readers and the double-charge protection need: its request, result and
 * failure text are cleared in it.
 */
const TOMBSTONES: Readonly<Record<string, string>> = {
  agboss_fenced_effect_results: "result = NULL, erased = true",
  agboss_fenced_effect_business_results:
    "result = NULL, origin = NULL, fingerprint = NULL, erased = true",
  agboss_root_execution_queue: ROOT_QUEUE_TOMBSTONE,
  agboss_outbound_calls: `erased = true, record = CASE WHEN record ? 'failure'
    THEN jsonb_set(jsonb_set(record - 'result', '{request}', '""'), '{failure,message}', '""')
    ELSE jsonb_set(record - 'result', '{request}', '""') END`,
};

/**
 * The rows of a tombstoned collection that are deleted all the same: a queued root with no business key has nothing a replay
 * would be refused by, so it goes outright; one with a key is tombstoned.
 */
const DELETED_ANYWAY: Readonly<Record<string, string>> = {
  agboss_root_execution_queue: "idempotency_key_digest IS NULL",
};

/** Collections of a tenant that an owner's or a thread's erasure leaves alone without saying it cannot select them. */
const TENANT_WIDE: ReadonlySet<string> = new Set(["agboss_actor_rewrites"]);

const payloadsOf = (collection: DataMapCollection): readonly string[] =>
  Object.entries(collection.columns).flatMap(([name, kind]) =>
    kind === DataKind.Payload ? [name] : [],
  );

/** The assignments of an update: a tombstone's own, else every payload column nulled. */
const setOf = (name: string, collection: DataMapCollection): string =>
  collection.erasure === ErasureAction.PayloadTombstone
    ? (TOMBSTONES[name] ?? "erased = true")
    : payloadsOf(collection)
        .map((column) => `${column} = NULL`)
        .join(", ");

/**
 * The rows an update has not done yet — a tombstone's unmarked ones, a clear's with a payload column left: counted once,
 * and never rewritten (an erasure asked again writes no tuple, so no row moves).
 */
const untouched = (collection: DataMapCollection): string =>
  collection.erasure === ErasureAction.PayloadTombstone
    ? " AND NOT erased"
    : ` AND (${payloadsOf(collection)
        .map((column) => `${column} IS NOT NULL`)
        .join(" OR ")})`;

/**
 * The rows of a collection two of the package's transactions lock several of, locked before they are written, in the one order
 * both use (`root-queue-withdraw.ts`): an erasure and a withdrawal of one thread wait for each other and never deadlock. An order
 * within each write is not enough: the roots with no business key are deleted in one pass and the keyed ones tombstoned in the next.
 * The retention's delete and the release of an experiment's roots do not follow this order yet: one of them may still end in a
 * deadlock with an erasure, which rolls one of the two back and loses nothing.
 */
const LOCKED_FIRST: Readonly<Record<string, string>> = {
  agboss_root_execution_queue: `ORDER BY queued_at, execution_id COLLATE "C" FOR UPDATE`,
};

/** Locks the rows `wheres` select in the collection's order, when it has one. */
async function lockedInOrder(
  database: Queryable,
  name: string,
  wheres: readonly { readonly sql: string; readonly values: readonly unknown[] }[],
): Promise<void> {
  const order = LOCKED_FIRST[name];
  if (order === undefined) return;
  for (const where of wheres)
    await rowsOf(database, `SELECT 1 FROM ${name} WHERE ${where.sql} ${order}`, where.values);
}

/** Applies one collection's action to the rows `where` selects; the number of rows it touched. */
function applied(
  database: Queryable,
  action: { readonly name: string; readonly collection: DataMapCollection },
  where: { readonly sql: string; readonly values: readonly unknown[] },
): Promise<number> {
  const { name, collection } = action;
  const sql =
    collection.erasure === ErasureAction.Delete
      ? `DELETE FROM ${name} WHERE ${where.sql}`
      : `UPDATE ${name} SET ${setOf(name, collection)} WHERE ${where.sql}${untouched(collection)}`;
  return changesOf(database, sql, where.values);
}

/** The rank a collection is erased in: the rows that hang on others first, the thread last. */
const rankOf = (name: string): number => (name in CHILDREN ? 0 : name === "agboss_threads" ? 2 : 1);

/** The rows `wheres` select that the collection deletes though it tombstones the rest, counted into `erased`. */
async function deletedAnyway(
  database: Queryable,
  name: string,
  wheres: readonly { readonly sql: string; readonly values: readonly unknown[] }[],
  erased: Record<string, number>,
): Promise<void> {
  const condition = DELETED_ANYWAY[name];
  if (condition === undefined) return;
  let gone = 0;
  for (const where of wheres)
    gone += await changesOf(
      database,
      `DELETE FROM ${name} WHERE (${where.sql}) AND ${condition}`,
      where.values,
    );
  if (gone > 0) erased[name] = gone;
}

/** One collection's action on the rows `where` selects, whatever the scope they were left by (`erase-late.ts`): how many went or changed. */
export async function erasedRows(
  database: Queryable,
  map: DataMap,
  name: string,
  where: { readonly sql: string; readonly values: readonly unknown[] },
): Promise<number> {
  const collection = map.collections[name];
  if (collection === undefined) return 0;
  const erased: Record<string, number> = {};
  await deletedAnyway(database, name, [where], erased);
  return (erased[name] ?? 0) + (await applied(database, { name, collection }, where));
}

/** Executes the map's actions for the scope in the caller's transaction. */
export async function erasedByMap(
  database: Queryable,
  map: DataMap,
  scope: ErasureScope,
): Promise<StoreErasure> {
  const erased: Record<string, number> = {};
  const tombstoned: Record<string, number> = {};
  const cleared: Record<string, number> = {};
  const notSelected: string[] = [];
  const reach: Reach | undefined =
    scope.kind === ErasureKind.Tenant ? undefined : await reachOf(database, scope);
  const ordered = Object.entries(map.collections).sort(([a], [b]) => rankOf(a) - rankOf(b));
  for (const [name, collection] of ordered) {
    if (collection.erasure === ErasureAction.Keep) continue;
    if (TENANT_WIDE.has(name) && scope.kind !== ErasureKind.Tenant) continue;
    const wheres = wheresOf(name, map, scope, reach);
    if (wheres === undefined) {
      notSelected.push(name);
      continue;
    }
    await lockedInOrder(database, name, wheres);
    await deletedAnyway(database, name, wheres, erased);
    let count = 0;
    for (const where of wheres) count += await applied(database, { name, collection }, where);
    const into =
      collection.erasure === ErasureAction.Delete
        ? erased
        : collection.erasure === ErasureAction.PayloadTombstone
          ? tombstoned
          : cleared;
    into[name] = count;
  }
  return { erased, tombstoned, cleared, notSelected };
}

/** A store's `eraseData` over its connection's pool: the map's actions for the target's scope, in one transaction. */
export const erasingOn =
  (pool: () => pg.Pool, map: DataMap) =>
  (target: ErasureTarget): Promise<StoreErasure> =>
    inLongTransaction(pool(), (client) => erasedByMap(client, map, target.scope));
