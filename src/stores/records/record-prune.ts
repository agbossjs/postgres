import type pg from "pg";
import { z } from "zod";
import type { PinnedRun } from "@agboss/core/stores";
import { changesOf, firstRowOf, rowsOf } from "../../connection/query.js";
import { inPoolTransaction } from "../../connection/transaction.js";
import { trimmedStatus } from "../status-log.js";
import { lockedRun } from "./record-run-lock.js";

/**
 * The sliding window of an active thread (agbossjs/agboss#1661, `pruneThreadTurns`) on PostgreSQL: a thread that never goes
 * idle (a symbol's, one bar a minute) is never reached by the idle sweep, so its ended records are pruned where they are
 * written. What hangs on a pruned record goes with it (#1689): the pause answers of its run, and the thread's status
 * history from before the oldest record kept — but the transition into the state the thread was in then. A record's
 * position is its `seq`, a number: an `ORDER BY` names it by its table, since a bare `seq` is the select's text of the same
 * name, whose order is 1, 10, 9.
 */

/** The statuses of a record that ended: only these are ever removed; a `running`, `paused` or `queued` one is left. */
const ENDED_STATUSES = ["answered", "failed", "cancelled", "stopped", "guarded"];

const PositionRow = z.object({ seq: z.string() });
const CoveredRow = z.object({ covered: z.string() });
const DueRow = z.object({ seq: z.string(), run_id: z.string().nullable() });
const StartedRow = z.object({ created_at: z.date() });

/** The position at or below which a record is older than the newest `keepLatest` of the thread; 0 when there are not so many. */
async function olderThanNewest(
  pool: pg.Pool,
  thread: { readonly tenantId: string; readonly threadId: string },
  keepLatest: number,
): Promise<bigint> {
  const row = await firstRowOf(
    pool,
    `SELECT seq::text AS seq FROM agboss_execution_records WHERE tenant_id = $1 AND thread_id = $2
     ORDER BY agboss_execution_records.seq DESC LIMIT 1 OFFSET $3`,
    [thread.tenantId, thread.threadId, keepLatest],
  );
  return row === undefined ? 0n : BigInt(PositionRow.parse(row).seq);
}

/**
 * The position of the newest record each named compaction's summaries cover, 0 for one that summarised none: a record past
 * it is still to be read by that compaction.
 */
async function coveredBy(
  pool: pg.Pool,
  thread: { readonly tenantId: string; readonly threadId: string },
  compactions: readonly string[],
): Promise<readonly bigint[]> {
  if (compactions.length === 0) return [];
  const rows = await rowsOf(
    pool,
    `SELECT COALESCE(MAX(s.to_seq), 0)::text AS covered
     FROM unnest($3::text[]) AS m(memory) LEFT JOIN agboss_execution_summaries s
       ON s.tenant_id = $1 AND s.thread_id = $2 AND s.memory = m.memory
     GROUP BY m.memory`,
    [thread.tenantId, thread.threadId, [...compactions]],
  );
  return rows.map((row) => BigInt(CoveredRow.parse(row).covered));
}

/** The ended records of the thread at or below `limit`, oldest first: what a prune may remove. */
async function dueOf(
  pool: pg.Pool,
  thread: { readonly tenantId: string; readonly threadId: string },
  limit: bigint,
): Promise<readonly { readonly seq: string; readonly runId: string | null }[]> {
  const rows = await rowsOf(
    pool,
    `SELECT seq::text AS seq, run_id FROM agboss_execution_records
     WHERE tenant_id = $1 AND thread_id = $2 AND seq <= $3::bigint AND status = ANY($4::text[])
     ORDER BY agboss_execution_records.seq`,
    [thread.tenantId, thread.threadId, limit.toString(), ENDED_STATUSES],
  );
  return rows.map((row) => {
    const due = DueRow.parse(row);
    return { seq: due.seq, runId: due.run_id };
  });
}

/**
 * Removes the record at `seq` if it is still ended (one that moved since is left) and, with it, the pause answers of its run
 * unless another record of that run stays: one transaction under the run's lock, so an answer never outlives its record nor
 * goes while the record stays. How many records went, 0 or 1.
 */
async function removed(
  pool: pg.Pool,
  thread: { readonly tenantId: string; readonly threadId: string },
  due: { readonly seq: string; readonly runId: string | null },
): Promise<number> {
  return inPoolTransaction(pool, async (client) => {
    if (due.runId !== null)
      await lockedRun(client, { tenantId: thread.tenantId, runId: due.runId });
    const changes = await changesOf(
      client,
      `DELETE FROM agboss_execution_records WHERE tenant_id = $1 AND thread_id = $2 AND seq = $3::bigint
       AND status = ANY($4::text[])`,
      [thread.tenantId, thread.threadId, due.seq, ENDED_STATUSES],
    );
    // no condition on what the record's delete did: while a record of the run stays (this one moved, or another of the
    // run) the `NOT EXISTS` keeps the answers, and a record of no run names no root
    if (due.runId !== null)
      await changesOf(
        client,
        `DELETE FROM agboss_pause_answers WHERE tenant_id = $1 AND root_execution_id = $2
         AND NOT EXISTS (SELECT 1 FROM agboss_execution_records WHERE tenant_id = $1 AND run_id = $2)`,
        [thread.tenantId, due.runId],
      );
    return changes;
  });
}

/** When the oldest record the thread still holds started; `undefined` when it holds none. */
async function oldestStart(
  pool: pg.Pool,
  thread: { readonly tenantId: string; readonly threadId: string },
): Promise<Date | undefined> {
  const row = await firstRowOf(
    pool,
    `SELECT created_at FROM agboss_execution_records WHERE tenant_id = $1 AND thread_id = $2
     ORDER BY seq LIMIT 1`,
    [thread.tenantId, thread.threadId],
  );
  return row === undefined ? undefined : StartedRow.parse(row).created_at;
}

/** `pruneThreadTurns`: the number of records removed. */
export async function pruneThreadRecords(
  pool: pg.Pool,
  thread: { readonly tenantId: string; readonly threadId: string },
  window: {
    readonly keepLatest: number;
    readonly compactions: readonly string[];
    readonly isPinned: PinnedRun | undefined;
  },
): Promise<number> {
  if (!Number.isInteger(window.keepLatest) || window.keepLatest < 1)
    throw new RangeError("keepLatest is a whole number from 1");
  // a record a compaction has not summarised yet is still to be read by it: never removed
  const limit = [
    await olderThanNewest(pool, thread, window.keepLatest),
    ...(await coveredBy(pool, thread, window.compactions)),
  ].reduce((least, next) => (next < least ? next : least));
  let total = 0;
  for (const due of await dueOf(pool, thread, limit)) {
    // a record something else still reads its outcome from (an A2A task not settled) is kept
    if (
      due.runId !== null &&
      (await window.isPinned?.({ tenantId: thread.tenantId, rootExecutionId: due.runId }))
    )
      continue;
    total += await removed(pool, thread, due);
  }
  // the status history of an active thread grows by two rows a run: it keeps what the records kept reach back to, and the
  // transition into the state it was in then, so its last row is never removed
  const since = await oldestStart(pool, thread);
  if (since !== undefined) await trimmedStatus(pool, thread, since);
  return total;
}
