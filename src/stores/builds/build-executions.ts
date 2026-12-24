import type {
  BuildStamp,
  BuildStore,
  ExecutionBuild,
  RestingRootPage,
  StampOutcome,
  StrandedQuery,
} from "@agboss/core";
import type pg from "pg";
import { z } from "zod";
import { changesOf, firstRowOf, rowsOf, type Queryable } from "../../connection/query.js";
import { inPoolTransaction } from "../../connection/transaction.js";
import { lockedOn } from "./build-registration.js";
import { countOfRow, executionOfRow, restingRootOfRow } from "./build-rows.js";

/**
 * The build each root execution rests under (agbossjs/agboss#1465): the stamp is a compare-and-set on the rank (of two
 * builds racing for one execution the lower never replaces the higher), the stranded and resting reads are keyset or
 * grouped over the join with the execution records, and the sweep runs under the application's lock.
 */

const STAMP_ROW = `INSERT INTO agboss_execution_builds (tenant_id, root_execution_id, application_name,
    started_build_id, started_snapshot_hash, started_build_sequence,
    latest_build_id, latest_snapshot_hash, latest_build_sequence, unattested_reason)
  VALUES ($1, $2, $3, $4, $5, $6, $4, $5, $6, $7) ON CONFLICT DO NOTHING`;

/** The rank moves up only: `latest_build_sequence <= $5`, in the statement itself. */
const STAMP_MOVE = `WITH moved AS (UPDATE agboss_execution_builds SET latest_build_id = $3, latest_snapshot_hash = $4, latest_build_sequence = $5
    WHERE tenant_id = $1 AND root_execution_id = $2 AND latest_build_sequence <= $5::integer RETURNING 1)
  SELECT count(*)::integer AS moved FROM moved`;

const MovedRow = z.object({ moved: z.number() });

const EXECUTION_OF =
  "SELECT * FROM agboss_execution_builds WHERE tenant_id = $1 AND root_execution_id = $2";

const executionBuildOn = async (
  database: Queryable,
  tenantId: string,
  rootExecutionId: string,
): Promise<ExecutionBuild | undefined> => {
  const row = await firstRowOf(database, EXECUTION_OF, [tenantId, rootExecutionId]);
  return row === undefined ? undefined : executionOfRow(row);
};

async function stamped(client: pg.PoolClient, stamp: BuildStamp): Promise<StampOutcome> {
  const { build } = stamp;
  await changesOf(client, STAMP_ROW, [
    ...[stamp.tenantId, stamp.rootExecutionId, stamp.application],
    ...[build.buildId, build.snapshotHash, build.buildSequence, stamp.unattestedReason ?? null],
  ]);
  const moved = MovedRow.parse(
    await firstRowOf(client, STAMP_MOVE, [
      ...[stamp.tenantId, stamp.rootExecutionId],
      ...[build.buildId, build.snapshotHash, build.buildSequence],
    ]),
  ).moved;
  // the row was inserted or kept above: read back, its latest build is the rank that won
  const row = await firstRowOf(client, EXECUTION_OF, [stamp.tenantId, stamp.rootExecutionId]);
  return { isStamped: moved > 0, latest: executionOfRow(row).latest };
}

/** The keyset of a stranded page: `["tenant", "root"]` of the last item of the page before. */
const Keyset = z.tuple([z.string(), z.string()]);

function keysetOf(after: string | undefined): readonly [string, string] | undefined {
  if (after === undefined) return undefined;
  try {
    return Keyset.parse(JSON.parse(after));
  } catch (error) {
    throw new RangeError("the cursor is not one a stranded-roots page gave", { cause: error });
  }
}

const STRANDED = `SELECT b.tenant_id, b.root_execution_id, b.latest_build_id, b.latest_snapshot_hash, b.latest_build_sequence
  FROM agboss_execution_builds b JOIN agboss_execution_records r
    ON r.tenant_id = b.tenant_id AND r.run_id = b.root_execution_id AND r.status = 'paused'
  WHERE b.application_name = $1
    AND (b.latest_snapshot_hash <> ALL($2::text[]) OR b.latest_build_sequence > $3::integer)
    AND ($4::text IS NULL OR (b.tenant_id, b.root_execution_id) > ($4::text COLLATE "C", $5::text COLLATE "C"))
  ORDER BY b.tenant_id, b.root_execution_id LIMIT $6`;

async function strandedPage(pool: pg.Pool, query: StrandedQuery): Promise<RestingRootPage> {
  const after = keysetOf(query.after);
  const rows = (
    await rowsOf(pool, STRANDED, [
      ...[query.application, [...query.liveSnapshotHashes], query.highestLiveSequence],
      ...[after?.[0] ?? null, after?.[1] ?? null, query.limit + 1],
    ])
  ).map(restingRootOfRow);
  const items = rows.slice(0, query.limit);
  const last = items.at(-1);
  return {
    items,
    ...(rows.length > query.limit && last !== undefined
      ? { next: JSON.stringify([last.tenantId, last.rootExecutionId]) }
      : {}),
  };
}

const COUNTS = `SELECT b.latest_snapshot_hash AS snapshot_hash, r.status AS status, COUNT(*)::integer AS count
  FROM agboss_execution_builds b JOIN agboss_execution_records r
    ON r.tenant_id = b.tenant_id AND r.run_id = b.root_execution_id
  WHERE b.application_name = $1 AND r.status IN ('paused', 'running')
  GROUP BY b.latest_snapshot_hash, r.status ORDER BY b.latest_snapshot_hash, r.status`;

/**
 * The snapshots nothing names: no instance alive since `$2`, no resting (`paused`, `running`) execution's latest
 * build, no queued or running child or root (a build proves itself fit for a waiting root by that snapshot).
 */
const SWEEP = `DELETE FROM agboss_snapshots WHERE application_name = $1
  AND snapshot_hash NOT IN (SELECT snapshot_hash FROM agboss_build_instances WHERE application_name = $1 AND beat_at >= $2::bigint)
  AND snapshot_hash NOT IN (SELECT b.latest_snapshot_hash FROM agboss_execution_builds b JOIN agboss_execution_records r
    ON r.tenant_id = b.tenant_id AND r.run_id = b.root_execution_id
    WHERE b.application_name = $1 AND r.status IN ('paused', 'running'))
  AND snapshot_hash NOT IN (SELECT q.snapshot_hash FROM agboss_child_execution_queue q
    WHERE q.snapshot_hash IS NOT NULL AND q.status IN ('queued', 'running'))
  AND snapshot_hash NOT IN (SELECT w.snapshot_hash FROM agboss_root_execution_queue w
    WHERE w.snapshot_hash IS NOT NULL AND w.status IN ('queued', 'running'))`;

/** The identity of ended trees, removed with them (agbossjs/agboss#1661): the rows of the named `(tenant, root)` pairs. */
const FORGET = `DELETE FROM agboss_execution_builds b USING unnest($1::text[], $2::text[]) AS t(tenant_id, root_execution_id)
  WHERE b.tenant_id = t.tenant_id AND b.root_execution_id = t.root_execution_id`;

/** The sweep, in the caller's transaction: the application's lock first, the reads after it, both held to the commit. */
export async function sweptSnapshots(
  client: Queryable,
  application: string,
  since: number,
): Promise<number> {
  await lockedOn(client, application);
  return changesOf(client, SWEEP, [application, since]);
}

/** The stamps, the resting reads, the sweep and the forgetting of ended trees. */
export const executionsOf = (
  pool: () => pg.Pool,
): Pick<
  BuildStore,
  | "stampExecution"
  | "executionBuild"
  | "strandedRoots"
  | "restingCounts"
  | "sweepSnapshots"
  | "forgetExecutionBuilds"
> => ({
  stampExecution: (stamp) => inPoolTransaction(pool(), (client) => stamped(client, stamp)),
  executionBuild: (tenantId, rootExecutionId) =>
    executionBuildOn(pool(), tenantId, rootExecutionId),
  strandedRoots: (query) => strandedPage(pool(), query),
  restingCounts: async (application) =>
    (await rowsOf(pool(), COUNTS, [application])).map(countOfRow),
  forgetExecutionBuilds: (trees) =>
    trees.length === 0
      ? Promise.resolve(0)
      : changesOf(pool(), FORGET, [
          trees.map((tree) => tree.tenantId),
          trees.map((tree) => tree.rootExecutionId),
        ]),
  sweepSnapshots: (application, since) =>
    inPoolTransaction(pool(), (client) => sweptSnapshots(client, application, since)),
});
