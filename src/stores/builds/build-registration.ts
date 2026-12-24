import type {
  BuildDrift,
  BuildRef,
  BuildRegistration,
  BuildWorkflowConfig,
  RegisteredBuild,
} from "@agboss/core";
import { z } from "zod";
import { changesOf, firstRowOf, type Queryable } from "../../connection/query.js";
import { escapedJsonOf, escapedText } from "../nul-escape.js";
import { refOfRow } from "./build-rows.js";

/**
 * Registering a build and moving its rank (agbossjs/agboss#1465, ADR-0043). Both run in one transaction under the
 * per-application advisory lock the sweep takes too (`pg_advisory_xact_lock`, released at the transaction's end), so two
 * instances registering at once take two ranks, never one, and a sweep never removes a snapshot a registration is
 * saving. The rank is `MAX + 1` read under that lock; the unique key on `(application_name, build_sequence)` is the
 * backstop.
 */

/** The lock every rank-changing call and the sweep take, keyed by the application. */
const APPLICATION_LOCK = `SELECT pg_advisory_xact_lock(hashtextextended('agboss_builds:' || $1::text, 0))`;

export const lockedOn = (database: Queryable, application: string): Promise<unknown> =>
  firstRowOf(database, APPLICATION_LOCK, [application]);

/**
 * The same lock shared, for `ensureSnapshot`: calls of it never wait for each other, only for a sweep (or a registration), and
 * a sweep waits for them. `FOR SHARE` on the snapshot's row would not do: a sweep that has read the queues has not locked it yet.
 */
const APPLICATION_LOCK_SHARED = `SELECT pg_advisory_xact_lock_shared(hashtextextended('agboss_builds:' || $1::text, 0))`;

export const BUILD_OF =
  "SELECT build_id, snapshot_hash, build_sequence FROM agboss_builds WHERE application_name = $1 AND build_id = $2";

const MaxRow = z.object({ top: z.number() });

const maxSequence = async (database: Queryable, application: string): Promise<number> =>
  MaxRow.parse(
    await firstRowOf(
      database,
      "SELECT COALESCE(MAX(build_sequence), 0)::integer AS top FROM agboss_builds WHERE application_name = $1",
      [application],
    ),
  ).top;

/** Whether another build registered the workflow's version with another config hash. */
async function isDrift(
  database: Queryable,
  registration: BuildRegistration,
  workflow: string,
  config: BuildWorkflowConfig,
): Promise<boolean> {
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
  return other !== undefined;
}

/** The workflows of the registration whose version another build registered with another config hash. */
async function driftOf(
  database: Queryable,
  registration: BuildRegistration,
): Promise<readonly BuildDrift[]> {
  const drifted: BuildDrift[] = [];
  for (const [workflow, config] of Object.entries(registration.workflowConfigs))
    if (await isDrift(database, registration, workflow, config))
      drifted.push({ workflow, ...config });
  return drifted;
}

const SNAPSHOT = `INSERT INTO agboss_snapshots (application_name, snapshot_hash, snapshot_format_version, payload_json, created_at)
  VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`;

const BUILD = `INSERT INTO agboss_builds (application_name, build_id, snapshot_hash, build_sequence,
    snapshot_format_version, registered_at, workflow_configs)
  VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`;

/** The snapshot of a build that registered before, as `ensureSnapshot` saves it again. */
export type SnapshotRegistration = Pick<
  BuildRegistration,
  "application" | "snapshotHash" | "snapshotFormatVersion" | "payload"
>;

/** The part of the build store the core calls once a row it queued is committed (agbossjs/agboss#1628). */
export interface SnapshotEnsurer {
  readonly ensureSnapshot: (snapshot: SnapshotRegistration) => Promise<void>;
}

const savedSnapshot = (
  database: Queryable,
  snapshot: SnapshotRegistration,
  now: Date,
): Promise<number> =>
  changesOf(database, SNAPSHOT, [
    ...[snapshot.application, snapshot.snapshotHash, snapshot.snapshotFormatVersion],
    ...[snapshot.payload, now],
  ]);

/**
 * Saves a snapshot a queued row names when it is gone (agbossjs/agboss#1628), moving no rank. Called after that row is committed: a sweep
 * that read the queues before it has ended once the lock is ours, and one that starts later finds the row and keeps the snapshot.
 */
export async function ensureSnapshot(
  database: Queryable,
  snapshot: SnapshotRegistration,
  now: Date,
): Promise<void> {
  await firstRowOf(database, APPLICATION_LOCK_SHARED, [snapshot.application]);
  await savedSnapshot(database, snapshot, now);
}

/** Saves the snapshot once and gives the build its rank; the same build again keeps its rank. */
export async function registerBuild(
  database: Queryable,
  registration: BuildRegistration,
  now: Date,
): Promise<RegisteredBuild> {
  const { application, buildId, snapshotHash } = registration;
  await lockedOn(database, application);
  await savedSnapshot(database, registration, now);
  const known = await firstRowOf(database, BUILD_OF, [application, buildId]);
  if (known !== undefined)
    return { ...refOfRow(known), isNew: false, drift: await driftOf(database, registration) };
  const buildSequence = (await maxSequence(database, application)) + 1;
  await changesOf(database, BUILD, [
    ...[application, buildId, snapshotHash, buildSequence],
    ...[registration.snapshotFormatVersion, now, escapedJsonOf(registration.workflowConfigs)],
  ]);
  return {
    ...{ buildId, snapshotHash, buildSequence, isNew: true },
    drift: await driftOf(database, registration),
  };
}

/** A rollback: the build takes `MAX + 1`; `undefined` when it is not registered. */
export async function activateBuild(
  database: Queryable,
  application: string,
  buildId: string,
): Promise<BuildRef | undefined> {
  await lockedOn(database, application);
  const row = await firstRowOf(
    database,
    `UPDATE agboss_builds SET build_sequence = (SELECT COALESCE(MAX(build_sequence), 0) + 1 FROM agboss_builds WHERE application_name = $1)
     WHERE application_name = $1 AND build_id = $2
     RETURNING build_id, snapshot_hash, build_sequence`,
    [application, buildId],
  );
  return row === undefined ? undefined : refOfRow(row);
}
