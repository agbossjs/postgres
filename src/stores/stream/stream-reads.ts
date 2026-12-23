import { erasedWriteOf } from "@agboss/core/stores";
import type { EndedTree, ExecutionStreamSlice, ExecutionTree } from "@agboss/core";
import type pg from "pg";
import { z } from "zod";
import { changesOf, firstRowOf, rowsOf } from "../../connection/query.js";
import { inPoolTransaction } from "../../connection/transaction.js";
import { checkedCount, eventOf, ExpiredRow, SliceRow } from "./stream-rows.js";

/** What the execution stream reads and sweeps (agbossjs/agboss#1613) on PostgreSQL. */

const ErasedRow = z.object({ is_erased: z.boolean() });

/** The stream of an erased tree is never read: its fence row says so (`ExecutionError.Erased`). */
async function refusedIfErased(pool: pg.Pool, tree: ExecutionTree): Promise<void> {
  const row = await firstRowOf(
    pool,
    `SELECT erased_at IS NOT NULL AS is_erased FROM agboss_tree_fences WHERE tenant_id = $1 AND root_execution_id = $2`,
    [tree.tenantId, tree.rootExecutionId],
  );
  if (row !== undefined && ErasedRow.parse(row).is_erased)
    throw erasedWriteOf(tree, "readExecutionStream");
}

/**
 * The head and the page of events in one statement, so they are read at one moment and agree: the head's row, once for each
 * event after the cursor (once, with no event, when there is none).
 */
const SLICE = `SELECT head.first_seq, head.last_seq, head.is_terminal, page.seq, page.at, page.execution_id,
    page.parent_execution_id, page.workflow, page.event
  FROM agboss_execution_stream_heads head
  LEFT JOIN LATERAL (SELECT event.seq, event.at, event.execution_id, event.parent_execution_id, event.workflow, event.event
    FROM agboss_execution_stream_events event
    WHERE event.tenant_id = head.tenant_id AND event.root_execution_id = head.root_execution_id AND event.seq > $3::integer
    ORDER BY event.seq LIMIT $4::integer) page ON true
  WHERE head.tenant_id = $1 AND head.root_execution_id = $2
  ORDER BY page.seq`;

/** `readAfter`: the events after `afterSequence`, at most `limit`, with the stream's first and last sequence and its end. */
export async function sliceOf(
  pool: pg.Pool,
  tree: ExecutionTree,
  after: { readonly afterSequence: number; readonly limit: number },
): Promise<ExecutionStreamSlice | undefined> {
  checkedCount("afterSequence", after.afterSequence, 0);
  checkedCount("limit", after.limit, 1);
  await refusedIfErased(pool, tree);
  const rows = (
    await rowsOf(pool, SLICE, [
      tree.tenantId,
      tree.rootExecutionId,
      after.afterSequence,
      after.limit,
    ])
  ).map((row) => SliceRow.parse(row));
  const [head] = rows;
  if (head === undefined) return undefined;
  return {
    events: rows.flatMap((row) => eventOf(tree, row) ?? []),
    firstAvailableSequence: head.first_seq,
    lastSequence: head.last_seq,
    isTerminal: head.is_terminal,
  };
}

/** How many expired heads one look reads: the next look goes on from where this one stopped. */
const PAGE = 200;

/** The heads whose time is before the cutoff, after the cursor, in the order of their index. */
const EXPIRED = `SELECT tenant_id, root_execution_id, expires_at FROM agboss_execution_stream_heads
  WHERE expires_at IS NOT NULL AND expires_at < $1
    AND ($2::timestamptz IS NULL OR (expires_at, tenant_id, root_execution_id) > ($2::timestamptz, $3::text COLLATE "C", $4::text COLLATE "C"))
  ORDER BY expires_at, tenant_id, root_execution_id LIMIT ${String(PAGE)}`;

/** One stream's rows removed, when its time is still before the cutoff: the heads that went. */
async function removed(
  pool: pg.Pool,
  tree: { readonly tenantId: string; readonly rootExecutionId: string },
  cutoff: Date,
): Promise<number> {
  const key = [tree.tenantId, tree.rootExecutionId];
  return inPoolTransaction(pool, async (client) => {
    const found = await firstRowOf(
      client,
      `SELECT 1 AS found FROM agboss_execution_stream_heads
       WHERE tenant_id = $1 AND root_execution_id = $2 AND expires_at IS NOT NULL AND expires_at < $3 FOR UPDATE`,
      [...key, cutoff],
    );
    if (found === undefined) return 0;
    await changesOf(
      client,
      "DELETE FROM agboss_execution_stream_events WHERE tenant_id = $1 AND root_execution_id = $2",
      key,
    );
    return changesOf(
      client,
      "DELETE FROM agboss_execution_stream_heads WHERE tenant_id = $1 AND root_execution_id = $2",
      key,
    );
  });
}

/** The page of expired heads after `after`. */
async function expiredAfter(
  pool: pg.Pool,
  cutoff: Date,
  after: z.infer<typeof ExpiredRow> | undefined,
): Promise<readonly z.infer<typeof ExpiredRow>[]> {
  const rows = await rowsOf(pool, EXPIRED, [
    cutoff,
    after?.expires_at ?? null,
    after?.tenant_id ?? null,
    after?.root_execution_id ?? null,
  ]);
  return rows.map((row) => ExpiredRow.parse(row));
}

/**
 * `deleteExpired`: the streams whose time is before the cutoff and whose tree ended — asked before its rows go, a tree that
 * has not ended is never removed, whatever its time. Looked at a page at a time, by the index, so the trees that are kept
 * never hide the ones behind them.
 */
export async function deletedExpired(
  pool: pg.Pool,
  cutoff: Date,
  isEnded: EndedTree,
): Promise<number> {
  let count = 0;
  let page = await expiredAfter(pool, cutoff, undefined);
  for (;;) {
    for (const head of page) {
      const tree = { tenantId: head.tenant_id, rootExecutionId: head.root_execution_id };
      if (await isEnded(tree)) count += await removed(pool, tree, cutoff);
    }
    const last = page.at(-1);
    if (page.length < PAGE || last === undefined) return count;
    page = await expiredAfter(pool, cutoff, last);
  }
}
