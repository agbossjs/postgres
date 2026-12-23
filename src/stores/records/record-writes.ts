import type pg from "pg";
import { ActorShape, assertPauseAnswerInstants } from "@agboss/core/stores";
import { guardedValue } from "../actors/postgres-actors.js";
import { inPoolTransaction } from "../../connection/transaction.js";
import type { NewThread, PauseAnswerRecord } from "@agboss/core";
import { z } from "zod";
import { changesOf, firstRowOf, rowsOf, type Queryable } from "../../connection/query.js";
import { pauseAnswerOfJson } from "../framework-json.js";

/** Threads, appended records, their completion (unconditional or compare-and-set) and the pause log. */

const OwnerRow = z.object({ owner: z.string().nullable(), is_swept: z.boolean() });
const PauseAnswerRow = z.object({ record: z.string() });

/**
 * A new thread: `true` when this insert made it, `false` when the tenant has the id already. A
 * caller's own thread id may be created twice at once: the first insert keeps it (and its owner).
 */
export async function createThread(
  database: Queryable,
  thread: NewThread,
  id: string,
  now: Date,
): Promise<boolean> {
  const changes = await changesOf(
    database,
    `INSERT INTO agboss_threads (tenant_id, id, workflow, owner, created_at, last_active_at)
     VALUES ($1, $2, $3, $4, $5, $5) ON CONFLICT (tenant_id, id) DO NOTHING`,
    [thread.tenantId, id, thread.workflow, thread.ownerId ?? null, now],
  );
  return changes === 1;
}

/**
 * A caller's own id the tenant already has: kept as it is — except a swept thread (#1303c), fail
 * closed: a different caller, or one naming no owner, is refused; its owner restarts it (the one
 * place the tombstone is cleared).
 */
export async function claimExisting(
  pool: pg.Pool,
  claim: {
    readonly tenantId: string;
    readonly threadId: string;
    readonly ownerId?: string | undefined;
  },
  now: Date,
): Promise<void> {
  await inPoolTransaction(pool, async (client) => {
    const row = await firstRowOf(
      client,
      `SELECT owner, is_swept FROM agboss_threads WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
      [claim.tenantId, claim.threadId],
    );
    if (row === undefined) return;
    const { owner, is_swept: isSwept } = OwnerRow.parse(row);
    if (!isSwept) return;
    if ((owner ?? undefined) !== claim.ownerId)
      throw new Error("the thread belongs to another owner: it is not created again");
    await changesOf(
      client,
      "UPDATE agboss_threads SET is_swept = false, last_active_at = $3 WHERE tenant_id = $1 AND id = $2",
      [claim.tenantId, claim.threadId, now],
    );
  });
}

/**
 * A caller's own thread id: created, or — the tenant has it already — kept as it is, except a swept
 * one (#1303c), which only its owner restarts.
 */
export async function createOwnThread(
  pool: pg.Pool,
  thread: NewThread,
  id: string,
  now: Date,
): Promise<void> {
  if (await createThread(pool, thread, id, now)) return;
  await claimExisting(
    pool,
    { tenantId: thread.tenantId, threadId: id, ownerId: thread.ownerId },
    now,
  );
}

/** The thread's owner (`owner: undefined`: created without one); `undefined` when there is no such thread. */
export async function threadOwnerOf(
  database: Queryable,
  workflow: string,
  tenantId: string,
  threadId: string,
): Promise<{ readonly owner: string | undefined; readonly isSwept?: true } | undefined> {
  const row = await firstRowOf(
    database,
    `SELECT owner, is_swept FROM agboss_threads WHERE tenant_id = $1 AND id = $2 AND workflow = $3`,
    [tenantId, threadId, workflow],
  );
  if (row === undefined) return undefined;
  const { owner, is_swept: isSwept } = OwnerRow.parse(row);
  // a swept thread is the owner's emptied tombstone: only its owner may restart it
  return { owner: owner ?? undefined, ...(isSwept ? { isSwept: true as const } : {}) };
}

/** A write to a thread's record is its activity: what a memory's `ttl` counts from (#1303). */
export const TOUCH = `UPDATE agboss_threads SET last_active_at = $1
  WHERE tenant_id = $2 AND id = $3 AND NOT is_swept`;

/** Keeps a resolved pause once per tenant and step key (a second save is ignored). */
export async function savePauseAnswer(
  pool: pg.Pool,
  tenantId: string,
  rootExecutionId: string,
  answer: PauseAnswerRecord,
): Promise<void> {
  assertPauseAnswerInstants(answer);
  // one transaction: the write guard reads the tenant's rewrites in it (agbossjs/agboss#1471)
  await inPoolTransaction(pool, async (client) => {
    const guarded = await guardedValue(client, tenantId, ActorShape.AnswerRecord, answer);
    await changesOf(
      client,
      `INSERT INTO agboss_pause_answers (tenant_id, root_execution_id, step_key, asked_at, record, actor_ids)
       VALUES ($1, $2, $3, $4, $5, $6::text[])
       ON CONFLICT (tenant_id, root_execution_id, step_key) DO NOTHING`,
      [
        ...[tenantId, rootExecutionId, answer.step.idempotencyKey, answer.askedAt.toISOString()],
        ...[JSON.stringify(guarded.value), [...guarded.ids]],
      ],
    );
  });
}

/**
 * Keeps that a pause's answer was not taken (I12): over the entry of the same step key, which keeps
 * its `seq` and `asked_at` — its place in the order — or as a new entry; a `savePauseAnswer` after
 * it is ignored, so in either order the entry says *not taken*.
 */
export async function markPauseAnswerNotTaken(
  pool: pg.Pool,
  tenantId: string,
  rootExecutionId: string,
  answer: PauseAnswerRecord,
): Promise<void> {
  assertPauseAnswerInstants(answer);
  await inPoolTransaction(pool, async (client) => {
    const guarded = await guardedValue(client, tenantId, ActorShape.AnswerRecord, answer);
    await changesOf(
      client,
      `INSERT INTO agboss_pause_answers (tenant_id, root_execution_id, step_key, asked_at, record, actor_ids)
       VALUES ($1, $2, $3, $4, $5, $6::text[]) ON CONFLICT (tenant_id, root_execution_id, step_key)
       DO UPDATE SET record = EXCLUDED.record, actor_ids = EXCLUDED.actor_ids`,
      [
        ...[tenantId, rootExecutionId, answer.step.idempotencyKey, answer.askedAt.toISOString()],
        ...[JSON.stringify(guarded.value), [...guarded.ids]],
      ],
    );
  });
}

/** The stored JSON of a tree's resolved pauses, in the order asked (ties in the order kept). */
export async function pauseAnswerTextsOf(
  database: Queryable,
  tenantId: string,
  rootExecutionId: string,
): Promise<readonly string[]> {
  const rows = await rowsOf(
    database,
    `SELECT record FROM agboss_pause_answers WHERE tenant_id = $1 AND root_execution_id = $2
     ORDER BY asked_at, seq`,
    [tenantId, rootExecutionId],
  );
  return rows.map((row) => PauseAnswerRow.parse(row).record);
}

/** A tree's resolved pauses as the core's records, in the order asked. */
export async function pauseAnswersOf(
  database: Queryable,
  tenantId: string,
  rootExecutionId: string,
): Promise<PauseAnswerRecord[]> {
  const texts = await pauseAnswerTextsOf(database, tenantId, rootExecutionId);
  return texts.map(pauseAnswerOfJson);
}
