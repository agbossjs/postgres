import type { BuildBeat, BuildStore } from "@agboss/core";
import type pg from "pg";
import { changesOf, firstRowOf, rowsOf } from "../../connection/query.js";
import { inPoolTransaction } from "../../connection/transaction.js";
import { BUILD_OF } from "./build-registration.js";
import { listedOfRow, liveOfRow, refOfRow, snapshotOfRow } from "./build-rows.js";

/** The liveness rows, the ranks and the snapshots of the build store (agbossjs/agboss#1465): reads and one upsert. */

const BEAT = `INSERT INTO agboss_build_instances (application_name, instance_id, build_id, snapshot_hash, beat_at, is_worker)
  VALUES ($1, $2, $3, $4, $5::bigint, $6)
  ON CONFLICT (application_name, instance_id) DO UPDATE SET
    build_id = EXCLUDED.build_id, snapshot_hash = EXCLUDED.snapshot_hash, beat_at = EXCLUDED.beat_at,
    is_worker = EXCLUDED.is_worker`;

const LIVE = `SELECT b.build_id, b.snapshot_hash, b.build_sequence, COUNT(*)::integer AS instances
  FROM agboss_build_instances i JOIN agboss_builds b
    ON b.application_name = i.application_name AND b.build_id = i.build_id
  WHERE i.application_name = $1 AND i.beat_at >= $2::bigint AND i.is_worker
  GROUP BY b.build_id, b.snapshot_hash, b.build_sequence ORDER BY b.build_sequence`;

const SNAPSHOT_COLUMNS = "snapshot_hash, snapshot_format_version, payload_json";

/** The instance's beat, and the builds alive since an instant. */
export const livenessOf = (
  pool: () => pg.Pool,
): Pick<BuildStore, "heartbeatBuild" | "retireInstance" | "liveBuilds"> => ({
  heartbeatBuild: (beat: BuildBeat) =>
    inPoolTransaction(pool(), async (client) => {
      const own = await firstRowOf(client, BUILD_OF, [beat.application, beat.buildId]);
      if (own === undefined) throw new Error("a build beats only after it registered");
      await changesOf(client, BEAT, [
        ...[beat.application, beat.instanceId, beat.buildId, beat.snapshotHash, beat.at],
        beat.isWorker !== false,
      ]);
      return refOfRow(own).buildSequence;
    }),
  retireInstance: async (application, instanceId) => {
    await changesOf(
      pool(),
      "DELETE FROM agboss_build_instances WHERE application_name = $1 AND instance_id = $2",
      [application, instanceId],
    );
  },
  liveBuilds: async (application, since) =>
    (await rowsOf(pool(), LIVE, [application, since])).map(liveOfRow),
});

/** The ranks and the snapshots, read. */
export const readsOf = (
  pool: () => pg.Pool,
): Pick<BuildStore, "listBuilds" | "buildSequenceOf" | "findSnapshot" | "listSnapshots"> => ({
  listBuilds: async (application) =>
    (
      await rowsOf(
        pool(),
        `SELECT build_id, snapshot_hash, build_sequence, registered_at FROM agboss_builds
         WHERE application_name = $1 ORDER BY build_sequence`,
        [application],
      )
    ).map(listedOfRow),
  buildSequenceOf: async (application, buildId) => {
    const row = await firstRowOf(pool(), BUILD_OF, [application, buildId]);
    return row === undefined ? undefined : refOfRow(row).buildSequence;
  },
  findSnapshot: async (application, snapshotHash) => {
    const row = await firstRowOf(
      pool(),
      `SELECT ${SNAPSHOT_COLUMNS} FROM agboss_snapshots WHERE application_name = $1 AND snapshot_hash = $2`,
      [application, snapshotHash],
    );
    return row === undefined ? undefined : snapshotOfRow(row);
  },
  listSnapshots: async (application) =>
    (
      await rowsOf(
        pool(),
        `SELECT ${SNAPSHOT_COLUMNS} FROM agboss_snapshots WHERE application_name = $1 ORDER BY snapshot_hash`,
        [application],
      )
    ).map(snapshotOfRow),
});
