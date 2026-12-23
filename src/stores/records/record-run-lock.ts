import type pg from "pg";
import { firstRowOf } from "../../connection/query.js";

/**
 * The lock that orders the writers of one run's record (agbossjs/agboss#1614, `appendIfRunAbsent`; #1661, the removal of a
 * pruned record and its pause answers): a transaction-scoped advisory lock on the run's identity. The `run_id` index is
 * not unique (and nullable), so a unique index would be a rebuild a running fleet cannot take (`StopRequired`); two writers
 * of one run take this lock instead — a hash collision only orders two runs more. A constant of its own, so the mutation
 * shard drops it.
 */
const LOCK_RUN = "SELECT pg_advisory_xact_lock(hashtextextended($1, 1614))";

/** The run's lock, taken in the caller's transaction (held to its end; taken again, it is held already). */
export async function lockedRun(
  client: pg.PoolClient,
  run: { readonly tenantId: string; readonly runId: string },
): Promise<void> {
  await firstRowOf(client, LOCK_RUN, [JSON.stringify([run.tenantId, run.runId])]);
}
