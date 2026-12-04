import type {
  BuildDrift,
  BuildRegistration,
  BuildStore,
  ExecutionBuild,
  RestingRootPage,
  StrandedQuery,
} from "@agboss/core";
import { z } from "zod";
import { changesOf, firstRowOf, rowsOf, type Queryable } from "../../connection/query.js";
import { inPoolTransaction } from "../../connection/transaction.js";
import type pg from "pg";
import { escapedJsonOf, escapedText } from "../nul-escape.js";
import {
  countOfRow,
  executionOfRow,
  listedOfRow,
  liveOfRow,
  refOfRow,
  restingRootOfRow,
  snapshotOfRow,
} from "./build-rows.js";

/**
 * The build and snapshot store on PostgreSQL (agbossjs/agboss#1465, ADR-0043). Every statement that
 * assigns or moves a rank, and the snapshot sweep, runs in one transaction under the same
 * per-application advisory lock (`pg_advisory_xact_lock`, released at the transaction's end), so two
 * instances registering at once take two ranks, never one, and a sweep never removes a snapshot a
 * registration is saving. A stamp is a compare-and-set on the rank (`WHERE latest_build_sequence <=
 * $rank`): of two builds racing for one execution the lower never replaces the higher.
 */

/** The lock every rank-changing call and the sweep take, keyed by the application (a constant of its own for the mutation shard). */
const APPLICATION_LOCK = `SELECT pg_advisory_xact_lock(hashtextextended('agboss_builds:' || $1::text, 0))`;

const lockedOn = (database: Queryable, application: string): Promise<unknown> =>
  firstRowOf(database, APPLICATION_LOCK, [application]);

const MaxRow = z.object({ top: z.number() });

const maxSequence = async (database: Queryable, application: string): Promise<number> =>
  MaxRow.parse(
    await firstRowOf(
      database,
      "SELECT COALESCE(MAX(build_sequence), 0)::integer AS top FROM agboss_builds WHERE application_name = $1",
      [application],
    ),
  ).top;

const BUILD_OF =
  "SELECT build_id, snapshot_hash, build_sequence FROM agboss_builds WHERE application_name = $1 AND build_id = $2";

/** The workflows of the registration whose version another build registered with another config hash. */
async function driftOf(
  database: Queryable,
  registration: BuildRegistration,
): Promise<readonly BuildDrift[]> {
  const drifted: BuildDrift[] = [];
  for (const [workflow, config] of Object.entries(registration.workflowConfigs)) {
    const other = await firstRowOf(
      database,
      `SELECT 1 FROM agboss_builds b, jsonb_each(b.workflow_configs) AS w
       WHERE b.application_name = $1 AND b.build_id <> $2 AND w.key = $3
         AND w.value ->> 'version' = $4 AND w.value ->> 'configHash' <> $5 LIMIT 1`,
      [
        registration.application,
        registration.buildId,
        escapedText(workflow),
        escapedText(config.version),
        escapedText(config.configHash),
      ],
    );
    if (other !== undefined) drifted.push({ workflow, ...config });
  }
  return drifted;
}

const registered = (database: Queryable, registration: BuildRegistration, now: Date) =>
  async function register() {
    await lockedOn(database, registration.application);
    await changesOf(
      database,
      `INSERT INTO agboss_snapshots (application_name, snapshot_hash, snapshot_format_version, payload_json, created_at)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
      [
        registration.application,
        registration.snapshotHash,
        registration.snapshotFormatVersion,
        registration.payload,
        now,
      ],
    );
    const known = await firstRowOf(database, BUILD_OF, [
      registration.application,
      registration.buildId,
    ]);
    if (known !== undefined)
      return { ...refOfRow(known), isNew: false, drift: await driftOf(database, registration) };
    const buildSequence = (await maxSequence(database, registration.application)) + 1;
    await changesOf(
      database,
      `INSERT INTO agboss_builds (application_name, build_id, snapshot_hash, build_sequence,
         snapshot_format_version, registered_at, workflow_configs)
       VALUES ($1, $2, $3, $4, $5, $7, $6::jsonb)`,
      [
        registration.application,
        registration.buildId,
        registration.snapshotHash,
        buildSequence,
        registration.snapshotFormatVersion,
        escapedJsonOf(registration.workflowConfigs),
        now,
      ],
    );
    return {
      buildId: registration.buildId,
      snapshotHash: registration.snapshotHash,
      buildSequence,
      isNew: true,
      drift: await driftOf(database, registration),
    };
  };

/** The keyset of a stranded page: `["tenant", "root"]` of the last item of the page before. */
const Keyset = z.tuple([z.string(), z.string()]);

function keysetOf(after: string | undefined): readonly [string, string] | undefined {
  if (after === undefined) return undefined;
  const parsed = Keyset.safeParse(safeJson(after));
  if (!parsed.success) throw new RangeError("the cursor is not one a stranded-roots page gave");
  return parsed.data;
}

const safeJson = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
};

const RESTING = `FROM agboss_execution_builds b JOIN agboss_execution_records r
  ON r.tenant_id = b.tenant_id AND r.run_id = b.root_execution_id AND r.status = 'paused'
  WHERE b.application_name = $1`;

async function strandedPage(pool: pg.Pool, query: StrandedQuery): Promise<RestingRootPage> {
  const after = keysetOf(query.after);
  const rows = (
    await rowsOf(
      pool,
      `SELECT b.tenant_id, b.root_execution_id, b.latest_build_id, b.latest_snapshot_hash, b.latest_build_sequence ${RESTING}
       AND (b.latest_snapshot_hash <> ALL($2::text[]) OR b.latest_build_sequence > $3::integer)
       AND ($4::text IS NULL OR (b.tenant_id, b.root_execution_id) > ($4::text COLLATE "C", $5::text COLLATE "C"))
       ORDER BY b.tenant_id, b.root_execution_id LIMIT $6`,
      [
        query.application,
        [...query.liveSnapshotHashes],
        query.highestLiveSequence,
        after?.[0] ?? null,
        after?.[1] ?? null,
        query.limit + 1,
      ],
    )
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

/**
 * The snapshots nothing names: no instance alive since `$2`, no resting (`paused`, `running`) execution's
 * latest build, no queued or running child, under the application's lock.
 */
const SWEEP = `DELETE FROM agboss_snapshots WHERE application_name = $1
  AND snapshot_hash NOT IN (SELECT snapshot_hash FROM agboss_build_instances WHERE application_name = $1 AND beat_at >= $2::bigint)
  AND snapshot_hash NOT IN (SELECT b.latest_snapshot_hash FROM agboss_execution_builds b JOIN agboss_execution_records r
    ON r.tenant_id = b.tenant_id AND r.run_id = b.root_execution_id
    WHERE b.application_name = $1 AND r.status IN ('paused', 'running'))
  AND snapshot_hash NOT IN (SELECT q.snapshot_hash FROM agboss_child_execution_queue q
    WHERE q.snapshot_hash IS NOT NULL AND q.status IN ('queued', 'running'))`;

const StampRow = z.object({ moved: z.number() });

/** The build store over `pool`; the instant of a registration is the `Clock`'s. */
export function postgresBuildStore(pool: pg.Pool, clock: { now(): Date }): BuildStore {
  const executionBuild = async (
    database: Queryable,
    tenantId: string,
    rootExecutionId: string,
  ): Promise<ExecutionBuild | undefined> => {
    const row = await firstRowOf(
      database,
      "SELECT * FROM agboss_execution_builds WHERE tenant_id = $1 AND root_execution_id = $2",
      [tenantId, rootExecutionId],
    );
    return row === undefined ? undefined : executionOfRow(row);
  };
  return {
    registerBuild: (registration) =>
      inPoolTransaction(pool, (client) => registered(client, registration, clock.now())()),
    activateBuild: (application, buildId) =>
      inPoolTransaction(pool, async (client) => {
        await lockedOn(client, application);
        const row = await firstRowOf(
          client,
          `UPDATE agboss_builds SET build_sequence = (SELECT COALESCE(MAX(build_sequence), 0) + 1 FROM agboss_builds WHERE application_name = $1)
           WHERE application_name = $1 AND build_id = $2
           RETURNING build_id, snapshot_hash, build_sequence`,
          [application, buildId],
        );
        return row === undefined ? undefined : refOfRow(row);
      }),
    heartbeatBuild: (beat) =>
      inPoolTransaction(pool, async (client) => {
        const own = await firstRowOf(client, BUILD_OF, [beat.application, beat.buildId]);
        if (own === undefined) throw new Error("a build beats only after it registered");
        await changesOf(
          client,
          `INSERT INTO agboss_build_instances (application_name, instance_id, build_id, snapshot_hash, beat_at)
           VALUES ($1, $2, $3, $4, $5::bigint)
           ON CONFLICT (application_name, instance_id) DO UPDATE SET
             build_id = EXCLUDED.build_id, snapshot_hash = EXCLUDED.snapshot_hash, beat_at = EXCLUDED.beat_at`,
          [beat.application, beat.instanceId, beat.buildId, beat.snapshotHash, beat.at],
        );
        return refOfRow(own).buildSequence;
      }),
    retireInstance: async (application, instanceId) => {
      await changesOf(
        pool,
        "DELETE FROM agboss_build_instances WHERE application_name = $1 AND instance_id = $2",
        [application, instanceId],
      );
    },
    liveBuilds: async (application, since) =>
      (
        await rowsOf(
          pool,
          `SELECT b.build_id, b.snapshot_hash, b.build_sequence, COUNT(*)::integer AS instances
           FROM agboss_build_instances i JOIN agboss_builds b
             ON b.application_name = i.application_name AND b.build_id = i.build_id
           WHERE i.application_name = $1 AND i.beat_at >= $2::bigint
           GROUP BY b.build_id, b.snapshot_hash, b.build_sequence ORDER BY b.build_sequence`,
          [application, since],
        )
      ).map(liveOfRow),
    listBuilds: async (application) =>
      (
        await rowsOf(
          pool,
          `SELECT build_id, snapshot_hash, build_sequence, registered_at FROM agboss_builds
           WHERE application_name = $1 ORDER BY build_sequence`,
          [application],
        )
      ).map(listedOfRow),
    buildSequenceOf: async (application, buildId) => {
      const row = await firstRowOf(pool, BUILD_OF, [application, buildId]);
      return row === undefined ? undefined : refOfRow(row).buildSequence;
    },
    findSnapshot: async (application, snapshotHash) => {
      const row = await firstRowOf(
        pool,
        "SELECT snapshot_hash, snapshot_format_version, payload_json FROM agboss_snapshots WHERE application_name = $1 AND snapshot_hash = $2",
        [application, snapshotHash],
      );
      return row === undefined ? undefined : snapshotOfRow(row);
    },
    listSnapshots: async (application) =>
      (
        await rowsOf(
          pool,
          `SELECT snapshot_hash, snapshot_format_version, payload_json FROM agboss_snapshots
           WHERE application_name = $1 ORDER BY snapshot_hash`,
          [application],
        )
      ).map(snapshotOfRow),
    stampExecution: (stamp) =>
      inPoolTransaction(pool, async (client) => {
        const { build } = stamp;
        await changesOf(
          client,
          `INSERT INTO agboss_execution_builds (tenant_id, root_execution_id, application_name,
             started_build_id, started_snapshot_hash, started_build_sequence,
             latest_build_id, latest_snapshot_hash, latest_build_sequence, unattested_reason)
           VALUES ($1, $2, $3, $4, $5, $6, $4, $5, $6, $7) ON CONFLICT DO NOTHING`,
          [
            stamp.tenantId,
            stamp.rootExecutionId,
            stamp.application,
            build.buildId,
            build.snapshotHash,
            build.buildSequence,
            stamp.unattestedReason ?? null,
          ],
        );
        const moved = StampRow.parse(
          await firstRowOf(
            client,
            `WITH moved AS (UPDATE agboss_execution_builds SET latest_build_id = $3, latest_snapshot_hash = $4, latest_build_sequence = $5
               WHERE tenant_id = $1 AND root_execution_id = $2 AND latest_build_sequence <= $5::integer RETURNING 1)
             SELECT count(*)::integer AS moved FROM moved`,
            [
              stamp.tenantId,
              stamp.rootExecutionId,
              build.buildId,
              build.snapshotHash,
              build.buildSequence,
            ],
          ),
        ).moved;
        const latest =
          (await executionBuild(client, stamp.tenantId, stamp.rootExecutionId))?.latest ?? build;
        return { isStamped: moved > 0, latest };
      }),
    executionBuild: (tenantId, rootExecutionId) => executionBuild(pool, tenantId, rootExecutionId),
    strandedRoots: (query) => strandedPage(pool, query),
    restingCounts: async (application) =>
      (
        await rowsOf(
          pool,
          `SELECT b.latest_snapshot_hash AS snapshot_hash, r.status AS status, COUNT(*)::integer AS count
           FROM agboss_execution_builds b JOIN agboss_execution_records r
             ON r.tenant_id = b.tenant_id AND r.run_id = b.root_execution_id
           WHERE b.application_name = $1 AND r.status IN ('paused', 'running')
           GROUP BY b.latest_snapshot_hash, r.status ORDER BY b.latest_snapshot_hash, r.status`,
          [application],
        )
      ).map(countOfRow),
    sweepSnapshots: (application, since) =>
      inPoolTransaction(pool, async (client) => {
        await lockedOn(client, application);
        return changesOf(client, SWEEP, [application, since]);
      }),
  };
}
