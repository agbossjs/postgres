import { LogLevel, type Clock, type Logger } from "@agboss/core";
import type pg from "pg";
import { z } from "zod";
import { changesOf, rowsOf, type Queryable } from "../../connection/query.js";
import { inPoolTransaction } from "../../connection/transaction.js";
import { ROOT_EXECUTION_QUEUE_DATA_MAP } from "../data-maps/service-maps.js";
import { erasedRows } from "./erase-by-map.js";

/**
 * What an erasure run by an instance of an older version left behind (agbossjs/agboss#1628). That instance does not know the
 * tables of this version: during a rollout its erasure marks the tree, reports that it is done, and leaves the tree's rows
 * here. The mark is irreversible, so a sweep of this version finds them and finishes the erasure, whatever their time: a
 * clean-up of erased data depends on no retention. Every find is logged as a count, with no key of a person: an
 * earlier report came too early, or the erasure is still running and this sweep was first.
 */

const ROOT_QUEUE = "agboss_root_execution_queue";
const STREAM_HEADS = "agboss_execution_stream_heads";
const STREAM_EVENTS = "agboss_execution_stream_events";

/** How many trees one transaction finishes. */
const BATCH = 200;

/** A row another transaction holds is passed over, never waited for: the next sweep finds it again. */
const ROW_LOCK = "SKIP LOCKED";

/** The rows of `table` whose tree is erased, locked: `root` is the column that names the tree, `left` the rows not erased yet. */
const leftOf = (table: string, root: string, left: string): string =>
  `SELECT kept.tenant_id, kept.${root} AS root FROM ${table} kept
   JOIN agboss_tree_fences fence ON fence.tenant_id = kept.tenant_id AND fence.root_execution_id = kept.${root}
   WHERE fence.erased_at IS NOT NULL${left}
   ORDER BY kept.tenant_id, kept.${root} LIMIT ${String(BATCH)} FOR UPDATE OF kept ${ROW_LOCK}`;

/** The rows of the trees a batch locked: their tenants and roots, two lists of one length. */
const ofTrees = (root: string): string =>
  `(tenant_id, ${root}) IN (SELECT * FROM unnest($1::text[], $2::text[]))`;

const Left = z.object({ tenant_id: z.string(), root: z.string() });

/** Batches of `select`, each finished by `erase` in the transaction that locked it, until none is left; how much was erased. */
async function inBatches(
  pool: pg.Pool,
  select: string,
  erase: (client: Queryable, trees: readonly (readonly string[])[]) => Promise<number>,
): Promise<number> {
  let total = 0;
  for (;;) {
    const count = await inPoolTransaction(pool, async (client) => {
      const trees = (await rowsOf(client, select, [])).map((row) => Left.parse(row));
      if (trees.length === 0) return 0;
      return erase(client, [trees.map((tree) => tree.tenant_id), trees.map((tree) => tree.root)]);
    });
    if (count === 0) return total;
    total += count;
  }
}

/** What a sweep found of erased trees, and where. */
interface Found {
  readonly code: string;
  readonly table: string;
  /** What is counted: rows of the table, or streams of it. */
  readonly unit: "rows" | "streams";
  readonly count: number;
}

/** Says how much was left behind, when anything was; the count, for the sweep's own. */
function told(logger: Logger, clock: Clock, found: Found): number {
  const { code, table, unit, count } = found;
  if (count > 0)
    logger.write({
      level: LogLevel.Warn,
      code,
      message:
        `${String(count)} ${unit} of ${table} belonged to erased trees and were erased now: their erasure had not removed them ` +
        "(an instance of an older version ran it, or it is still running)",
      time: clock.now(),
      attributes: { table, rows: count },
    });
  return count;
}

/** Erases what is left of erased trees in the root queue: a keyed row is tombstoned, any other deleted; how many. */
export async function finishedRootQueue(
  pool: pg.Pool,
  logger: Logger,
  clock: Clock,
): Promise<number> {
  const count = await inBatches(
    pool,
    leftOf(ROOT_QUEUE, "execution_id", " AND NOT kept.erased"),
    (client, trees) =>
      erasedRows(client, ROOT_EXECUTION_QUEUE_DATA_MAP, ROOT_QUEUE, {
        sql: ofTrees("execution_id"),
        values: trees,
      }),
  );
  return told(logger, clock, {
    code: "root-queue.erasure-finished",
    table: ROOT_QUEUE,
    unit: "rows",
    count,
  });
}

/** Deletes the streams of erased trees, the events before their head; how many streams. */
export async function finishedStreams(
  pool: pg.Pool,
  logger: Logger,
  clock: Clock,
): Promise<number> {
  const where = ofTrees("root_execution_id");
  const count = await inBatches(
    pool,
    leftOf(STREAM_HEADS, "root_execution_id", ""),
    async (client, trees) => {
      await changesOf(client, `DELETE FROM ${STREAM_EVENTS} WHERE ${where}`, trees);
      return changesOf(client, `DELETE FROM ${STREAM_HEADS} WHERE ${where}`, trees);
    },
  );
  return told(logger, clock, {
    code: "execution-stream.erasure-finished",
    table: STREAM_HEADS,
    unit: "streams",
    count,
  });
}
