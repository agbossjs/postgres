import {
  HoldReason,
  type FrameworkHold,
  type FrameworkHoldRequest,
  type HeldTree,
  type HeldTreePage,
  type HeldTreeQuery,
  type NewStatusTransition,
} from "@agboss/core";
import type { ExecutionTree } from "@agboss/core/stores";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { changesOf, firstRowOf, rowsOf } from "../connection/query.js";
import { seedTreeRow } from "./cancel-fence.js";
import { appendStatus } from "./status-log.js";
import { storeNow } from "./store-time.js";

/**
 * The framework's hold of a tree on PostgreSQL (agbossjs/agboss#1458, ADR-0040): its own slot on the
 * tree's lease row — `hold_reason`, `hold_build`, `held_at`, `lift_at`, `hold_epoch` — beside the
 * operator's pause, so neither overwrites the other. Each call is one transaction with the thread's
 * history row: the row is seeded when there is none, then locked (`FOR UPDATE`), then written, so two
 * instances raising or lifting at once act in turn. A hold is raised while `hold_reason IS NULL`,
 * `hold_epoch` only ever rises, and a raised hold fences the root's lease at its current token in the
 * same statement (`fenced_through_token = GREATEST(itself, token)`: a stale step in flight is refused
 * and a `reclaim` inherits the fence). A lift latches its start once (`lift_at = COALESCE(lift_at, now)`)
 * so a retried lift reads the very same time.
 */

type Tree = Pick<ExecutionTree, "tenantId" | "rootExecutionId">;

interface Write {
  /** The statement time: the database's (`null`) or the test's clock. */
  readonly now: Date | null;
  readonly at: Date;
  readonly transition?: NewStatusTransition | undefined;
}

/** The columns a hold is read from; times in whole milliseconds. */
export const HOLD_COLUMNS = `hold_reason, hold_build, floor(extract(epoch FROM held_at) * 1000)::float8 AS held_ms,
  floor(extract(epoch FROM lift_at) * 1000)::float8 AS lift_ms, hold_epoch`;

export const HoldColumns = z.object({
  hold_reason: z.enum(HoldReason).nullable(),
  hold_build: z.string().nullable(),
  held_ms: z.number().nullable(),
  lift_ms: z.number().nullable(),
  hold_epoch: z.number(),
});

/** The hold a row carries; `undefined` when the tree is not held. */
export function holdOfRow(row: z.infer<typeof HoldColumns>): FrameworkHold | undefined {
  if (row.hold_reason === null || row.held_ms === null) return undefined;
  return {
    reason: row.hold_reason,
    ...(row.hold_build === null ? {} : { heldByBuildId: row.hold_build }),
    heldAt: row.held_ms,
    liftAt: row.lift_ms,
    holdEpoch: row.hold_epoch,
  };
}

const LOCKED = `SELECT ${HOLD_COLUMNS} FROM agboss_execution_leases
  WHERE tenant_id = $1 AND root_execution_id = $2 FOR UPDATE`;

const readHold = async (client: PoolClient, tree: Tree): Promise<FrameworkHold | undefined> => {
  const row = await firstRowOf(client, LOCKED, [tree.tenantId, tree.rootExecutionId]);
  return row === undefined ? undefined : holdOfRow(HoldColumns.parse(row));
};

/**
 * Raises the hold: only while none is set the reason, build and `held_at` are written, `lift_at` is
 * cleared and `hold_epoch` rises by one; a repeat on a held tree changes nothing (the first reason
 * stays). The fence rises to the root lease's token in the same statement.
 */
export const RAISE = `INSERT INTO agboss_execution_leases AS lease (tenant_id, root_execution_id,
    holder_instance_id, token, expires_at, released, hold_reason, hold_build, held_at, lift_at,
    hold_epoch, fenced_through_token)
  VALUES ($1, $2, '', 0, ${storeNow(3)}, true, $4, $5, ${storeNow(3)}, NULL, 1, 0)
  ON CONFLICT (tenant_id, root_execution_id) DO UPDATE SET
    hold_build = CASE WHEN lease.hold_reason IS NULL THEN EXCLUDED.hold_build ELSE lease.hold_build END,
    held_at = CASE WHEN lease.hold_reason IS NULL THEN EXCLUDED.held_at ELSE lease.held_at END,
    lift_at = CASE WHEN lease.hold_reason IS NULL THEN NULL ELSE lease.lift_at END,
    hold_epoch = CASE WHEN lease.hold_reason IS NULL THEN lease.hold_epoch + 1 ELSE lease.hold_epoch END,
    hold_reason = COALESCE(lease.hold_reason, EXCLUDED.hold_reason),
    fenced_through_token = GREATEST(COALESCE(lease.fenced_through_token, 0), lease.token)`;

/** `raiseFrameworkHold` in the caller's transaction. */
export async function raiseHold(
  client: PoolClient,
  tree: Tree,
  raise: Write & { readonly request: FrameworkHoldRequest },
): Promise<FrameworkHold> {
  await seedTreeRow(client, tree, raise.now);
  const wasHeld = (await readHold(client, tree)) !== undefined;
  await changesOf(client, RAISE, [
    tree.tenantId,
    tree.rootExecutionId,
    raise.now,
    raise.request.reason,
    raise.request.heldByBuildId ?? null,
  ]);
  if (!wasHeld && raise.transition !== undefined)
    await appendStatus(client, raise.transition, raise.at);
  const held = await readHold(client, tree);
  // the upsert above leaves a hold on the row: finding none is damage, never a state
  if (held === undefined) throw new Error("the hold just raised is not on its lease row");
  return held;
}

/** Latches the lift's start once; the hold with its `liftAt`, `undefined` for a tree not held. */
export async function latchHoldLift(
  client: PoolClient,
  tree: Tree,
  now: Date | null,
): Promise<FrameworkHold | undefined> {
  await changesOf(
    client,
    `UPDATE agboss_execution_leases SET lift_at = COALESCE(lift_at, ${storeNow(3)})
     WHERE tenant_id = $1 AND root_execution_id = $2 AND hold_reason IS NOT NULL`,
    [tree.tenantId, tree.rootExecutionId, now],
  );
  return readHold(client, tree);
}

/** Clears the hold (the epoch and the fence stay) with the history row once; a tree not held is a no-op. */
export async function clearHold(client: PoolClient, tree: Tree, clear: Write): Promise<void> {
  if ((await readHold(client, tree)) === undefined) return;
  await changesOf(
    client,
    `UPDATE agboss_execution_leases SET hold_reason = NULL, hold_build = NULL, held_at = NULL, lift_at = NULL
     WHERE tenant_id = $1 AND root_execution_id = $2`,
    [tree.tenantId, tree.rootExecutionId],
  );
  if (clear.transition !== undefined) await appendStatus(client, clear.transition, clear.at);
}

/**
 * The cursor of a held tree: the keyset the listing is ordered by.
 * TODO(core export): `heldCursorOf` / `heldCursorParsed` of the core's `execution-hold.ts`; same text.
 */
const heldCursorOf = (tree: Tree): string => JSON.stringify([tree.tenantId, tree.rootExecutionId]);

const Cursor = z.tuple([z.string(), z.string()]);

/** The tenant and root a cursor names; an unreadable one is none (the listing starts over, as the core's). */
function cursorParsed(cursor: string | undefined): readonly [string, string] | undefined {
  if (cursor === undefined) return undefined;
  try {
    const parsed = Cursor.safeParse(JSON.parse(cursor));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

const HeldRow = HoldColumns.extend({ tenant_id: z.string(), root_execution_id: z.string() });

/** One page of the held trees, keyset-ordered by `(tenant_id, root_execution_id)` byte-wise on the partial index. */
export async function heldTreesOf(pool: Pool, query: HeldTreeQuery): Promise<HeldTreePage> {
  const values: unknown[] = [];
  const clauses = ["hold_reason IS NOT NULL"];
  const add = (clause: (placeholder: string) => string, value: unknown): void => {
    values.push(value);
    clauses.push(clause(`$${String(values.length)}`));
  };
  if (query.tenantId !== undefined) add((at) => `tenant_id = ${at}::text`, query.tenantId);
  if (query.reason !== undefined) add((at) => `hold_reason = ${at}::text`, query.reason);
  if (query.heldByBuildId !== undefined)
    add((at) => `hold_build = ${at}::text`, query.heldByBuildId);
  const after = cursorParsed(query.after);
  if (after !== undefined) {
    values.push(after[0], after[1]);
    clauses.push(
      `(tenant_id COLLATE "C", root_execution_id COLLATE "C") > ($${String(values.length - 1)}::text COLLATE "C", $${String(values.length)}::text COLLATE "C")`,
    );
  }
  values.push(query.limit + 1);
  const rows = (
    await rowsOf(
      pool,
      `SELECT tenant_id, root_execution_id, ${HOLD_COLUMNS} FROM agboss_execution_leases
       WHERE ${clauses.join(" AND ")}
       ORDER BY tenant_id COLLATE "C", root_execution_id COLLATE "C" LIMIT $${String(values.length)}`,
      values,
    )
  ).map((row) => HeldRow.parse(row));
  const items = rows.slice(0, query.limit).map((row): HeldTree => {
    const hold = holdOfRow(row);
    // the statement selects held rows only: a row with no hold is damage
    if (hold === undefined) throw new Error("a listed tree has no hold");
    return { tenantId: row.tenant_id, rootExecutionId: row.root_execution_id, hold };
  });
  const last = items.at(-1);
  return {
    items,
    ...(rows.length > query.limit && last !== undefined ? { next: heldCursorOf(last) } : {}),
  };
}
