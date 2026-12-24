import { ExecutionRecordStatus } from "@agboss/core";
import type { RootExecutionQueueCounts, RunningRootPage } from "@agboss/core";
import type { CodecBlocked, RootClaimCodecs } from "@agboss/core/stores";
import type pg from "pg";
import { z } from "zod";
import { firstRowOf, rowsOf } from "../../connection/query.js";
import { rootOf, skippedOf, unreadOf } from "./root-queue-rows.js";

/** What the root queue reads of its rows without changing them (agbossjs/agboss#1614). */

/**
 * The cursor of a page of claimed roots: the last row's tenant and id around a NUL, which an id never holds. A cursor with
 * no NUL (never given by a page) is read as a tenant alone — the rows after every row of that tenant's lowest ids — so a
 * cursor that is none still pages, never throws.
 */
const SEPARATOR = "\u0000";

const splitCursor = (cursor: string | undefined): readonly [string, string] => {
  const at = (cursor ?? "").indexOf(SEPARATOR);
  return at < 0 ? [cursor ?? "", ""] : [cursor?.slice(0, at) ?? "", cursor?.slice(at + 1) ?? ""];
};

/** The `Running` roots, a page at a time in key order (the tenant and the execution id, by the bytes of their text). */
export async function runningPageOf(
  pool: pg.Pool,
  limit: number,
  after?: string,
): Promise<RunningRootPage> {
  const [tenant, execution] = splitCursor(after);
  const rows = (
    await rowsOf(
      pool,
      `SELECT * FROM agboss_root_execution_queue WHERE status = 'running'
         AND (tenant_id, execution_id) > ($1::text COLLATE "C", $2::text COLLATE "C")
       ORDER BY tenant_id COLLATE "C", execution_id COLLATE "C" LIMIT $3`,
      [tenant, execution, limit + 1],
    )
  ).map(rootOf);
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return {
    items,
    ...(rows.length > limit && last !== undefined
      ? { nextCursor: `${last.tenantId}${SEPARATOR}${last.executionId}` }
      : {}),
  };
}

const CountRow = z.object({
  queued: z.number(),
  running: z.number(),
  oldest: z.date().nullable(),
});

/** One aggregate over the queued and the running rows only: the depth of the queue, a moment of it (`READ COMMITTED`). */
export async function countsOf(pool: pg.Pool): Promise<RootExecutionQueueCounts> {
  const { queued, running, oldest } = CountRow.parse(
    await firstRowOf(
      pool,
      `SELECT count(*) FILTER (WHERE status = 'queued')::int AS queued,
         count(*) FILTER (WHERE status = 'running')::int AS running,
         min(queued_at) FILTER (WHERE status = 'queued') AS oldest
       FROM agboss_root_execution_queue WHERE status IN ('queued', 'running')`,
    ),
  );
  return { queued, running, oldestQueuedAt: oldest ?? undefined };
}

/** What a claim with `codecs` skips (#1689): how many `Queued` roots, and the oldest `limit` unread ones. */
export async function codecBlockedOf(
  pool: pg.Pool,
  codecs: RootClaimCodecs,
  limit: number,
): Promise<CodecBlocked> {
  const skipped = skippedOf(codecs, 2);
  const counted = await firstRowOf(
    pool,
    `SELECT count(*)::int AS n FROM agboss_root_execution_queue q
     WHERE q.status = $1 AND NOT q.erased AND ${skipped.sql}`,
    [ExecutionRecordStatus.Queued, ...skipped.parameters],
  );
  const unread = unreadOf(codecs, 3);
  const rows = await rowsOf(
    pool,
    `SELECT * FROM agboss_root_execution_queue q WHERE q.status = $1 AND NOT q.erased AND ${unread.sql}
     ORDER BY q.queued_at, q.execution_id COLLATE "C" LIMIT $2`,
    [ExecutionRecordStatus.Queued, limit, ...unread.parameters],
  );
  return { count: z.object({ n: z.number() }).parse(counted).n, rows: rows.map(rootOf) };
}
