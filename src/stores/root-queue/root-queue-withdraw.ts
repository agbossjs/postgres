import { ExecutionRecordStatus, type QueuedRootExecution } from "@agboss/core";
import type pg from "pg";
import { changesOf, rowsOf } from "../../connection/query.js";
import { inPoolTransaction } from "../../connection/transaction.js";
import { rootOf } from "./root-queue-rows.js";

/**
 * Withdrawing queued roots from `agboss_root_execution_queue` (agbossjs/agboss#1614): each in one transaction with the
 * locked read of the row, so a claim (which passes over a locked row) and a withdrawal of one row never both win.
 */

/** A queued row removed — or, with a business key, kept `Cancelled` with no payload (a replay finds it). */
async function withdrawn(
  client: pg.PoolClient,
  root: QueuedRootExecution,
  at: Date,
): Promise<void> {
  const key = [root.tenantId, root.executionId];
  if (root.idempotencyKeyDigest === undefined) {
    await changesOf(
      client,
      "DELETE FROM agboss_root_execution_queue WHERE tenant_id = $1 AND execution_id = $2",
      key,
    );
    return;
  }
  await changesOf(
    client,
    `UPDATE agboss_root_execution_queue SET status = $3, payload = NULL, ended_at = $4
     WHERE tenant_id = $1 AND execution_id = $2`,
    [...key, ExecutionRecordStatus.Cancelled, at],
  );
}

/** The queued roots `where` selects, locked, withdrawn; the rows as they were. */
async function withdrawnWhere(
  pool: pg.Pool,
  where: { readonly sql: string; readonly values: readonly unknown[] },
  at: Date,
): Promise<readonly QueuedRootExecution[]> {
  return inPoolTransaction(pool, async (client) => {
    const rows = (
      await rowsOf(
        client,
        `SELECT * FROM agboss_root_execution_queue WHERE ${where.sql} AND status = 'queued'
         ORDER BY queued_at, execution_id COLLATE "C" FOR UPDATE`,
        where.values,
      )
    ).map(rootOf);
    for (const row of rows) await withdrawn(client, row, at);
    return rows;
  });
}

/** The queued roots of a thread, withdrawn; the rows as they were. */
export const withdrawnOfThread = (
  pool: pg.Pool,
  at: Date,
  thread: { readonly tenantId: string; readonly threadId: string },
): Promise<readonly QueuedRootExecution[]> =>
  withdrawnWhere(
    pool,
    { sql: "tenant_id = $1 AND thread_id = $2", values: [thread.tenantId, thread.threadId] },
    at,
  );

/** One queued root, withdrawn; `true` when this call did. */
export const withdrawnRoot = async (
  pool: pg.Pool,
  at: Date,
  root: { readonly tenantId: string; readonly executionId: string },
): Promise<boolean> =>
  (
    await withdrawnWhere(
      pool,
      { sql: "tenant_id = $1 AND execution_id = $2", values: [root.tenantId, root.executionId] },
      at,
    )
  ).length === 1;
