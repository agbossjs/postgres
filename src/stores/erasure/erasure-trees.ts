import { ErasureKind, type ErasureScope, type ScopedTreePage } from "@agboss/core";
import type { PoolClient } from "pg";
import { z } from "zod";
import { changesOf, firstRowOf, rowsOf, type Queryable } from "../../connection/query.js";

/** The trees a scope reaches and their `erased_at` on PostgreSQL (agbossjs/agboss#1471, ADR-0037). */

const TreeRow = z.object({
  tenant_id: z.string(),
  root_execution_id: z.string(),
  owner_id: z.string().nullable(),
  thread_id: z.string().nullable(),
  is_cancelled: z.boolean(),
  is_erased: z.boolean(),
});

/** The fence rows that carry the scope's key (a tenant's: all of them) and, for a tenant, the roots no fence row names. */
function sourceOf(scope: ErasureScope): { readonly sql: string; readonly parameters: string[] } {
  const key =
    scope.kind === ErasureKind.Owner
      ? { clause: "owner_id = $2", values: [scope.ownerId] }
      : scope.kind === ErasureKind.Thread
        ? { clause: "thread_id = $2", values: [scope.threadId] }
        : { clause: "true", values: [] };
  const fences = `SELECT tenant_id, root_execution_id, owner_id, thread_id,
      cancel_requested_at IS NOT NULL AS is_cancelled, erased_at IS NOT NULL AS is_erased
    FROM agboss_tree_fences WHERE tenant_id = $1 AND ${key.clause}`;
  // a tenant's trees are also the roots of `agboss_execution_ids` that no fence row names: a claim carried no key (its
  // thread was minted afterwards and the crash came before the claim that names it), so nothing else knows them
  const unkeyed = `SELECT e.tenant_id, e.root_execution_id, NULL::text AS owner_id, NULL::text AS thread_id,
      false AS is_cancelled, false AS is_erased
    FROM agboss_execution_ids e WHERE e.tenant_id = $1 AND NOT EXISTS (
      SELECT 1 FROM agboss_tree_fences f WHERE f.tenant_id = e.tenant_id AND f.root_execution_id = e.root_execution_id)
    GROUP BY e.tenant_id, e.root_execution_id`;
  return {
    sql: scope.kind === ErasureKind.Tenant ? `${fences} UNION ALL ${unkeyed}` : fences,
    parameters: [scope.tenantId, ...key.values],
  };
}

/** One page of the trees a scope reaches, by root execution id (byte order), after the cursor. */
export async function scopedTrees(
  database: Queryable,
  scope: ErasureScope,
  page: { readonly after?: string | undefined; readonly limit: number },
): Promise<ScopedTreePage> {
  const source = sourceOf(scope);
  const at = source.parameters.length;
  const rows = (
    await rowsOf(
      database,
      `SELECT * FROM (${source.sql}) t WHERE root_execution_id COLLATE "C" > $${String(at + 1)}::text COLLATE "C"
       ORDER BY root_execution_id COLLATE "C" LIMIT $${String(at + 2)}`,
      [...source.parameters, page.after ?? "", page.limit + 1],
    )
  ).map((row) => TreeRow.parse(row));
  const shown = rows.slice(0, page.limit);
  const items = shown.map((row) => ({
    tenantId: row.tenant_id,
    rootExecutionId: row.root_execution_id,
    ...(row.owner_id === null ? {} : { ownerId: row.owner_id }),
    ...(row.thread_id === null ? {} : { threadId: row.thread_id }),
    isCancelRequested: row.is_cancelled,
    isErased: row.is_erased,
  }));
  const last = shown.at(-1);
  return rows.length > page.limit && last !== undefined
    ? { items, next: last.root_execution_id }
    : { items };
}

const WAS_ERASED = `SELECT erased_at IS NOT NULL AS is_erased FROM agboss_tree_fences
  WHERE tenant_id = $1 AND root_execution_id = $2 FOR UPDATE`;

const MARK_ERASED = `INSERT INTO agboss_tree_fences AS f (tenant_id, root_execution_id, erased_at, owner_id, thread_id)
  VALUES ($1, $2, clock_timestamp(), $3, $4)
  ON CONFLICT (tenant_id, root_execution_id) DO UPDATE SET
    erased_at = COALESCE(f.erased_at, EXCLUDED.erased_at),
    owner_id = COALESCE(f.owner_id, EXCLUDED.owner_id),
    thread_id = COALESCE(f.thread_id, EXCLUDED.thread_id),
    external_pause_reason = NULL, pending_steer = NULL,
    hold_reason = NULL, hold_build = NULL, held_at = NULL, lift_at = NULL
  WHERE f.erased_at IS NULL OR f.external_pause_reason IS NOT NULL OR f.pending_steer IS NOT NULL
    OR f.hold_reason IS NOT NULL
    OR (f.owner_id IS NULL AND EXCLUDED.owner_id IS NOT NULL)
    OR (f.thread_id IS NULL AND EXCLUDED.thread_id IS NOT NULL)`;

const WasErased = z.object({ is_erased: z.boolean() });

/**
 * `erased_at` on the tree's fence row (once) and its free text cleared — the pause's reason and the pending directive
 * (agbossjs/agboss#1529) — and the framework's hold (#1604: its reason, build and instants; `hold_epoch` and the fence
 * stay, they only rise; an erased tree is held by nobody): a transaction of that row alone —
 * a row with nothing left to set (erased, no reason, no key to fill) is not written again, so an erasure asked again
 * rewrites no tuple —
 * it takes no lease, mark or thread lock, so it can neither deadlock with a renewal nor wait for a fenced write beyond
 * the row's own lock. `true` when this call set it.
 */
export async function markedErased(
  client: PoolClient,
  tree: {
    readonly tenantId: string;
    readonly rootExecutionId: string;
    readonly ownerId?: string | undefined;
    readonly threadId?: string | undefined;
  },
): Promise<boolean> {
  const row = await firstRowOf(client, WAS_ERASED, [tree.tenantId, tree.rootExecutionId]);
  const was = row !== undefined && WasErased.parse(row).is_erased;
  await changesOf(client, MARK_ERASED, [
    tree.tenantId,
    tree.rootExecutionId,
    tree.ownerId ?? null,
    tree.threadId ?? null,
  ]);
  return !was;
}
