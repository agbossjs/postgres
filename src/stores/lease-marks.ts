import {
  InterruptMode,
  type NewStatusTransition,
  type PauseMarks,
  type PauseRequest,
  type StopMark,
  type TreeMarks,
} from "@agboss/core";
import type { PoolClient } from "pg";
import { z } from "zod";
import { changesOf, firstRowOf } from "../connection/query.js";
import { escapedText, unescapedText } from "./nul-escape.js";
import { HOLD_COLUMNS, HoldColumns, holdOfRow } from "./framework-hold.js";
import { appendStatus } from "./status-log.js";
import { storeNow } from "./store-time.js";
import {
  refusedIfErased,
  ROOT_TOKEN,
  seededLiveFence,
  WRITE_LOCK,
  type Tree,
} from "./tree-fence.js";

/**
 * The stop and pause marks of a tree on PostgreSQL (agbossjs/agboss#1341b, #1341c, #1336): columns of the
 * tree's own fence row (`agboss_tree_fences`) (`stop_requested_at`, `stop_mode`, `is_externally_paused`,
 * `external_pause_reason`, `external_pause_mode`, `fenced_through_token`), written with the
 * thread's history row in ONE transaction (the DB row is the authority). A tree with no row gets a
 * seed row (token 0, released, never held), written BEFORE the locking read so `FOR UPDATE` always
 * locks a row. Every upsert is monotonic in the SQL itself: a stop and a pause mode only escalate to
 * `immediate`, `fenced_through_token` only rises (`GREATEST`) and is never cleared, the cancel is
 * never cleared, a request's time keeps the first (`COALESCE`).
 */

/** The time a mark is written at: the database's, or the test's clock (`$3`). */
const NOW = storeNow(3);

/** The row the marks of a tree read, locked for the write that follows. */
const ROW_LOCK = WRITE_LOCK;

const MarksRow = HoldColumns.extend({
  is_cancelled: z.boolean(),
  stop_mode: z.enum(InterruptMode).nullable(),
  is_externally_paused: z.boolean(),
  external_pause_reason: z.string().nullable(),
  external_pause_mode: z.string().nullable(),
  fenced_through_token: z.number().nullable(),
});

const MARK_COLUMNS = `cancel_requested_at IS NOT NULL AS is_cancelled, stop_mode, is_externally_paused,
  external_pause_reason, external_pause_mode, fenced_through_token, ${HOLD_COLUMNS}`;

const readMarks = async (database: Pick<PoolClient, "query">, tree: Tree, lock: string) => {
  const row = await firstRowOf(
    database as PoolClient,
    `SELECT ${MARK_COLUMNS} FROM agboss_tree_fences
     WHERE tenant_id = $1 AND root_execution_id = $2 ${lock}`,
    [tree.tenantId, tree.rootExecutionId],
  );
  return row === undefined ? undefined : MarksRow.parse(row);
};

const pauseOf = (row: z.infer<typeof MarksRow>): PauseMarks => ({
  ...(holdOfRow(row) === undefined ? {} : { hold: holdOfRow(row) }),
  ...(row.is_externally_paused
    ? {
        pause: {
          ...(row.external_pause_reason === null
            ? {}
            : { reason: unescapedText(row.external_pause_reason) }),
          mode:
            row.external_pause_mode === InterruptMode.Immediate
              ? InterruptMode.Immediate
              : InterruptMode.AfterStep,
        },
      }
    : {}),
  ...(row.fenced_through_token === null ? {} : { fencedThroughToken: row.fenced_through_token }),
});

/** Both marks and the pause of the tree's lease row, in one read. */
export async function marksOf(database: Pick<PoolClient, "query">, tree: Tree): Promise<TreeMarks> {
  const row = await readMarks(database, tree, "");
  if (row === undefined) return { isCancelRequested: false };
  return {
    isCancelRequested: row.is_cancelled,
    ...(row.stop_mode === null ? {} : { stop: { mode: row.stop_mode } }),
    ...pauseOf(row),
  };
}

/** The tree's stop mark; `undefined` for a tree never stopped. */
export async function stopOf(
  database: Pick<PoolClient, "query">,
  tree: Tree,
): Promise<StopMark | undefined> {
  return (await marksOf(database, tree)).stop;
}

/** The tree's external pause and its fence. */
export async function pauseMarksOf(
  database: Pick<PoolClient, "query">,
  tree: Tree,
): Promise<PauseMarks> {
  const marks = await marksOf(database, tree);
  return {
    ...(marks.hold === undefined ? {} : { hold: marks.hold }),
    ...(marks.pause === undefined ? {} : { pause: marks.pause }),
    ...(marks.fencedThroughToken === undefined
      ? {}
      : { fencedThroughToken: marks.fencedThroughToken }),
  };
}

interface Write {
  readonly now: Date | null;
  readonly at: Date;
  readonly transition?: NewStatusTransition | undefined;
}

/** The status row of a mark, in the mark's transaction. */
const logged = async (client: PoolClient, write: Write): Promise<void> => {
  if (write.transition !== undefined) await appendStatus(client, write.transition, write.at);
};

/** The stop's write: `stop_mode` only escalates, decided in the statement itself, whatever was read before. */
export const STOP = `UPDATE agboss_tree_fences SET
    stop_requested_at = COALESCE(stop_requested_at, ${NOW}),
    stop_mode = CASE WHEN stop_mode = 'immediate' THEN 'immediate' ELSE $4 END
  WHERE tenant_id = $1 AND root_execution_id = $2`;

/**
 * Marks the stop in the caller's transaction: once, escalated from `after-step` to `immediate`,
 * never lowered; the history row only when this call set or escalated the mark.
 */
export async function markStop(
  client: PoolClient,
  tree: Tree,
  stop: Write & { readonly mode: InterruptMode },
): Promise<void> {
  // seeded, then locked: the read below always locks a row (a missing row locks nothing); an erased tree refused (#1604)
  await seededLiveFence(client, tree, "requestStop");
  const before = (await readMarks(client, tree, ROW_LOCK))?.stop_mode ?? undefined;
  const isEscalated = before === InterruptMode.AfterStep && stop.mode === InterruptMode.Immediate;
  if (before !== undefined && !isEscalated) return;
  await changesOf(client, STOP, [tree.tenantId, tree.rootExecutionId, stop.now, stop.mode]);
  await logged(client, stop);
}

/**
 * The pause's write: `external_pause_mode` only escalates and `fenced_through_token` only rises (`GREATEST`) to the
 * root lease's token as it is when the statement runs — a separate statement after the row's lock, so the token is read
 * after any lease write that preceded the lock (a lease taken back meanwhile inherits the fence itself).
 */
export const PAUSE = `UPDATE agboss_tree_fences SET
    is_externally_paused = true, external_pause_reason = $3,
    external_pause_mode = CASE WHEN is_externally_paused AND external_pause_mode = 'immediate'
      THEN 'immediate' ELSE $4 END,
    fenced_through_token = CASE WHEN $5::boolean THEN
      GREATEST(COALESCE(fenced_through_token, 0), ${ROOT_TOKEN}) ELSE fenced_through_token END
  WHERE tenant_id = $1 AND root_execution_id = $2`;

/** Marks the tree paused from outside, in the caller's transaction (`requestPause`). */
export async function markPause(
  client: PoolClient,
  tree: Tree,
  pause: Write & { readonly request: PauseRequest },
): Promise<void> {
  await seededLiveFence(client, tree, "requestPause");
  const wasPaused = (await readMarks(client, tree, ROW_LOCK))?.is_externally_paused === true;
  const { reason, mode } = pause.request;
  await changesOf(client, PAUSE, [
    ...[tree.tenantId, tree.rootExecutionId],
    reason === undefined ? null : escapedText(reason),
    mode,
    mode === InterruptMode.Immediate,
  ]);
  if (!wasPaused) await logged(client, pause);
}

/** Lifts the pause in the caller's transaction; the fence stays. */
export async function liftPause(client: PoolClient, tree: Tree, lift: Write): Promise<void> {
  await refusedIfErased(client, tree, "unpause");
  if ((await readMarks(client, tree, ROW_LOCK))?.is_externally_paused !== true) return;
  await changesOf(
    client,
    `UPDATE agboss_tree_fences SET is_externally_paused = false,
       external_pause_reason = NULL, external_pause_mode = NULL
     WHERE tenant_id = $1 AND root_execution_id = $2`,
    [tree.tenantId, tree.rootExecutionId],
  );
  await logged(client, lift);
}
