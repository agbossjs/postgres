import {
  StatusTrigger,
  ThreadStatus,
  type NewStatusTransition,
  type ThreadStatusTransition,
} from "@agboss/core";
import { ActorShape, transitionOf, type StatusContext } from "@agboss/core/stores";
import { guardedValue } from "./actors/postgres-actors.js";
import type { PoolClient } from "pg";
import { z } from "zod";
import { changesOf, firstRowOf, rowsOf } from "../connection/query.js";
import { escapedText, unescapedText } from "./nul-escape.js";

/**
 * The status history of a thread (agbossjs/agboss#1341d) on PostgreSQL: one row of
 * `agboss_thread_status_transitions` per change of the thread's status, written in the very
 * transaction of the change — a lease's mark or a record's status write — so a crash between the
 * change and its row is impossible by construction. The rules that say which write is a change
 * (`transitionOf`, `recordTransitionOf`) are the core's, restated here from its public enums.
 */

interface Thread {
  readonly tenantId: string;
  readonly threadId: string;
}

/**
 * The lock that orders the history's writers of one thread: two transactions of one thread would
 * otherwise read the same last row and both write its next `seq`. A transaction-scoped advisory lock
 * on the thread's identity (a hash collision only orders two threads more). A constant of its own,
 * so the mutation shard drops it.
 */
const LOCK_THREAD = "SELECT pg_advisory_xact_lock(hashtextextended($1, 1341))";

const TransitionRow = z.object({
  tenant_id: z.string(),
  thread_id: z.string(),
  seq: z.number(),
  from_status: z.enum(ThreadStatus).nullable(),
  to_status: z.enum(ThreadStatus),
  trigger: z.enum(StatusTrigger),
  reason: z.string().nullable(),
  actor: z.string().nullable(),
  lease_token: z.number().nullable(),
  at: z.date(),
});

/** A stored row → a transition; the free text of a reason and an actor is read as it was kept. */
export function transitionOfRow(row: unknown): ThreadStatusTransition {
  const r = TransitionRow.parse(row);
  return {
    tenantId: r.tenant_id,
    threadId: r.thread_id,
    seq: r.seq,
    fromStatus: r.from_status,
    toStatus: r.to_status,
    trigger: r.trigger,
    ...(r.reason === null ? {} : { reason: unescapedText(r.reason) }),
    ...(r.actor === null ? {} : { actor: unescapedText(r.actor) }),
    ...(r.lease_token === null ? {} : { leaseToken: r.lease_token }),
    at: r.at,
  };
}

/** The reason, actor and lease token of a command's context, those it gave. */
const detailsOf = (context: StatusContext | undefined) => ({
  ...(context?.reason === undefined ? {} : { reason: context.reason }),
  ...(context?.actor === undefined ? {} : { actor: context.actor }),
  ...(context?.leaseToken === undefined ? {} : { leaseToken: context.leaseToken }),
});

/**
 * The row a status change writes, or `undefined` when it changes nothing: the core's rule (a repeated command, a write
 * that leaves the status as it was — never a steer's, whose row is the event itself, agbossjs/agboss#1529 —, a stop or
 * cancel under way moving its record through `running`).
 */
export { transitionOf };

/** The thread status each record status makes, and what made it when no command says so. */
const RECORD_STATUS: Readonly<
  Record<string, { readonly status: ThreadStatus; readonly trigger: StatusTrigger } | undefined>
> = {
  running: { status: ThreadStatus.Running, trigger: StatusTrigger.Start },
  paused: { status: ThreadStatus.Paused, trigger: StatusTrigger.Ask },
  answered: { status: ThreadStatus.Finished, trigger: StatusTrigger.Finish },
  guarded: { status: ThreadStatus.Finished, trigger: StatusTrigger.Finish },
  failed: { status: ThreadStatus.Failed, trigger: StatusTrigger.Fail },
  stopped: { status: ThreadStatus.Stopped, trigger: StatusTrigger.Stop },
  cancelled: { status: ThreadStatus.Cancelled, trigger: StatusTrigger.Cancel },
};

/**
 * The transition a record's status write makes, from the statuses alone (a command's context
 * overrides the trigger): `undefined` for a status that is no thread status (`queued`, `written`).
 */
export function recordTransitionOf(
  thread: Thread,
  recordStatus: string,
  last: ThreadStatusTransition | undefined,
  context: StatusContext | undefined,
): NewStatusTransition | undefined {
  const made = RECORD_STATUS[recordStatus];
  if (made === undefined) return undefined;
  return {
    ...thread,
    toStatus: context?.toStatus ?? made.status,
    trigger: context?.trigger ?? triggerOf(made, last),
    ...detailsOf(context),
  };
}

/** What made the change when no command says: a record running again after a pause is a resume. */
function triggerOf(
  made: { readonly status: ThreadStatus; readonly trigger: StatusTrigger },
  last: ThreadStatusTransition | undefined,
): StatusTrigger {
  const wasPaused =
    last?.toStatus === ThreadStatus.Paused || last?.toStatus === ThreadStatus.DualPaused;
  return made.status === ThreadStatus.Running && wasPaused ? StatusTrigger.Resume : made.trigger;
}

/** The thread's last row, read inside the caller's transaction. */
export async function lastStatusOf(
  client: PoolClient,
  thread: Thread,
): Promise<ThreadStatusTransition | undefined> {
  const row = await firstRowOf(
    client,
    `SELECT * FROM agboss_thread_status_transitions WHERE tenant_id = $1 AND thread_id = $2
     ORDER BY seq DESC LIMIT 1`,
    [thread.tenantId, thread.threadId],
  );
  return row === undefined ? undefined : transitionOfRow(row);
}

/** The thread's history lock, taken in the caller's transaction (held to its end; taken again, it is held already). */
export async function lockedThread(client: PoolClient, thread: Thread): Promise<void> {
  await firstRowOf(client, LOCK_THREAD, [JSON.stringify([thread.tenantId, thread.threadId])]);
}

/**
 * Appends `next` to the thread's history in the caller's transaction, unless it changes nothing.
 * The thread's writers are ordered by an advisory lock first.
 */
export async function appendStatus(
  client: PoolClient,
  next: NewStatusTransition,
  at: Date,
): Promise<void> {
  await lockedThread(client, next);
  const written = transitionOf(next, await lastStatusOf(client, next), at);
  if (written === undefined) return;
  // the actor of the change as the write guard keeps it: an anonymised actor never comes back under its id (#1471)
  const actor =
    written.actor === undefined
      ? undefined
      : await guardedValue(client, written.tenantId, ActorShape.Transition, written.actor);
  await changesOf(
    client,
    `INSERT INTO agboss_thread_status_transitions (tenant_id, thread_id, seq, from_status,
       to_status, trigger, reason, actor, lease_token, at, actor_ids)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::text[])`,
    [
      ...[written.tenantId, written.threadId, written.seq, written.fromStatus],
      ...[written.toStatus, written.trigger],
      written.reason === undefined ? null : escapedText(written.reason),
      actor === undefined ? null : escapedText(actor.value),
      written.leaseToken ?? null,
      written.at,
      [...(actor?.ids ?? [])],
    ],
  );
}

/**
 * The status change a write of record status `recordStatus` makes, appended in the write's own
 * transaction: a crash between the status and its row is impossible.
 */
export async function appendRecordStatus(
  client: PoolClient,
  thread: Thread,
  write: {
    readonly status: string;
    readonly context: StatusContext | undefined;
    readonly at: Date;
  },
): Promise<void> {
  await firstRowOf(client, LOCK_THREAD, [JSON.stringify([thread.tenantId, thread.threadId])]);
  const next = recordTransitionOf(
    thread,
    write.status,
    await lastStatusOf(client, thread),
    write.context,
  );
  if (next !== undefined) await appendStatus(client, next, write.at);
}

/** The thread's history, oldest first. */
export async function historyOf(
  client: Pick<PoolClient, "query">,
  thread: Thread,
): Promise<readonly ThreadStatusTransition[]> {
  const rows = await rowsOf(
    client as PoolClient,
    `SELECT * FROM agboss_thread_status_transitions WHERE tenant_id = $1 AND thread_id = $2
     ORDER BY seq`,
    [thread.tenantId, thread.threadId],
  );
  return rows.map(transitionOfRow);
}

/** Removes the thread's rows (its history's keep-time ran out, or its tree was forgotten). */
export async function forgottenStatus(
  database: Pick<PoolClient, "query">,
  thread: Thread,
): Promise<void> {
  await changesOf(
    database as PoolClient,
    "DELETE FROM agboss_thread_status_transitions WHERE tenant_id = $1 AND thread_id = $2",
    [thread.tenantId, thread.threadId],
  );
}

/**
 * Trims the history of an active thread (agbossjs/agboss#1661, #1689): the rows from before `since` go, but the last of
 * them — the transition into the state the thread was in then — stays, so the history's last row is never removed. One
 * statement: the row the cut keeps is read and the rows below it removed together, whoever appends beside it (an append
 * only adds a higher `seq`). The number of rows removed.
 */
export async function trimmedStatus(
  database: Pick<PoolClient, "query">,
  thread: Thread,
  since: Date,
): Promise<number> {
  return changesOf(
    database as PoolClient,
    `DELETE FROM agboss_thread_status_transitions WHERE tenant_id = $1 AND thread_id = $2 AND seq <
       (SELECT MAX(seq) FROM agboss_thread_status_transitions WHERE tenant_id = $1 AND thread_id = $2 AND at < $3)`,
    [thread.tenantId, thread.threadId, since],
  );
}
