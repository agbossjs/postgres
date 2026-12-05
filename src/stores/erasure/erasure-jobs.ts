import {
  ErasureKind,
  ErasureStatus,
  type ErasureCancelOutcome,
  type ErasureJob,
  type ErasureOpen,
  type ErasureScope,
} from "@agboss/core";
import type { PoolClient } from "pg";
import { changesOf, firstRowOf, rowsOf, type Queryable } from "../../connection/query.js";
import { COLUMNS, jobOf } from "./erasure-job-rows.js";
import { selectorKeyOf } from "@agboss/core/stores";
import { keysOf } from "./erasure-keys.js";

/**
 * The jobs and blocks of an erasure on PostgreSQL (agbossjs/agboss#1471, ADR-0037), each function in the caller's
 * transaction at `READ COMMITTED`: a job is claimed, saved, finished and cancelled by one conditional `UPDATE` — the
 * runner's epoch and lease, or the status, in its `WHERE` — so of two runners, or of a cancel and a runner moving the
 * job to phase 2, exactly one wins. One unfinished job per selector is a unique partial index: of two instances
 * opening one selector at once the second's insert waits for the first and fails on it, and it reads the first's job.
 */

const UNFINISHED = "status NOT IN ('completed', 'cancelled')";

/** An actor request is not served yet: it fails closed, before anything is written. */
function assertScope(request: ErasureOpen): ErasureScope {
  const { selector } = request;
  if (selector.kind === ErasureKind.Actor || request.actor !== undefined)
    throw new Error(
      "anonymising an actor is not supported by this version of @agboss/postgres (agbossjs/postgres#92)",
    );
  return selector;
}

/** The unfinished job of a selector's key. */
async function unfinishedOf(database: Queryable, key: string): Promise<ErasureJob | undefined> {
  const row = await firstRowOf(
    database,
    `SELECT ${COLUMNS} FROM agboss_erasure_jobs WHERE selector_key = $1 AND ${UNFINISHED}`,
    [key],
  );
  return row === undefined ? undefined : jobOf(row);
}

/** The tenant lock of a claim (shared) and an opening erasure (exclusive): they never miss each other. */
const TENANT_LOCK = "agboss_erasure:";

const lockedTenant = (
  client: PoolClient,
  tenantId: string,
  mode: "" | "_shared",
): Promise<unknown> =>
  firstRowOf(
    client,
    `SELECT pg_advisory_xact_lock${mode}(hashtextextended('${TENANT_LOCK}' || $1::text, 0))`,
    [tenantId],
  );

/** The claim's side of the tenant lock: shared, claims wait only for an opening erasure. */
export const lockedForClaim = (client: PoolClient, tenantId: string): Promise<unknown> =>
  lockedTenant(client, tenantId, "_shared");

const INSERT_JOB = `INSERT INTO agboss_erasure_jobs (job_id, tenant_id, kind, selector_key, owner_id, thread_id,
    status, options, state, created_at)
  VALUES ($1, $2, $3, $4, $5, $6, 'blocked', $7, '{}', $8::bigint)
  ON CONFLICT DO NOTHING`;

const INSERT_BLOCK = `INSERT INTO agboss_erasure_blocks (job_id, tenant_id, kind, owner_id, thread_id)
  VALUES ($1, $2, $3, $4, $5)`;

/**
 * Opens the request: its job and its block in one transaction under the tenant's exclusive lock — which waits for every
 * claim in flight, so a tree started a moment before is committed and found by the phase 1 that follows — or the
 * unfinished job of the same selector.
 */
export async function openedErasure(
  client: PoolClient,
  request: ErasureOpen,
  now: number,
): Promise<ErasureJob> {
  const scope = assertScope(request);
  await lockedTenant(client, scope.tenantId, "");
  const key = selectorKeyOf(scope);
  const found = await unfinishedOf(client, key);
  if (found !== undefined) return found;
  const { owner, thread } = keysOf(scope);
  await changesOf(client, INSERT_JOB, [
    ...[request.jobId, scope.tenantId, scope.kind, key],
    ...[owner, thread, request.options, now],
  ]);
  await changesOf(client, INSERT_BLOCK, [
    request.jobId,
    scope.tenantId,
    scope.kind,
    owner ?? "",
    thread ?? "",
  ]);
  const job = await erasureJobById(client, request.jobId);
  if (job === undefined) throw new Error("the erasure job just opened is not on its row");
  return job;
}

export async function erasureJobById(
  database: Queryable,
  jobId: string,
): Promise<ErasureJob | undefined> {
  const row = await firstRowOf(
    database,
    `SELECT ${COLUMNS} FROM agboss_erasure_jobs WHERE job_id = $1`,
    [jobId],
  );
  return row === undefined ? undefined : jobOf(row);
}

export async function unfinishedJobs(
  database: Queryable,
  limit: number,
): Promise<readonly ErasureJob[]> {
  const rows = await rowsOf(
    database,
    `SELECT ${COLUMNS} FROM agboss_erasure_jobs WHERE ${UNFINISHED} ORDER BY created_at, job_id LIMIT $1`,
    [limit],
  );
  return rows.map(jobOf);
}

/** Takes the runner's lease: the epoch rises when the previous lease is over. */
export async function claimedJob(
  database: Queryable,
  jobId: string,
  until: { readonly now: number; readonly duration: number },
): Promise<ErasureJob | undefined> {
  const row = await firstRowOf(
    database,
    `UPDATE agboss_erasure_jobs SET epoch = epoch + 1, lease_until = $2::bigint
     WHERE job_id = $1 AND ${UNFINISHED} AND lease_until <= $3::bigint RETURNING ${COLUMNS}`,
    [jobId, until.now + until.duration, until.now],
  );
  return row === undefined ? undefined : jobOf(row);
}

/** Saves the runner's progress when its epoch is the job's and its lease live. */
export async function savedJobState(
  database: Queryable,
  job: ErasureJob,
  next: { readonly status: ErasureStatus; readonly state: string },
  until: { readonly now: number; readonly duration: number },
): Promise<boolean> {
  const changed = await changesOf(
    database,
    `UPDATE agboss_erasure_jobs SET status = $2, state = $3, lease_until = $4::bigint
     WHERE job_id = $1 AND epoch = $5 AND ${UNFINISHED} AND lease_until > $6::bigint`,
    [job.jobId, next.status, next.state, until.now + until.duration, job.epoch, until.now],
  );
  return changed === 1;
}

/** Completes the job and releases its block, when the runner's epoch is current. */
export async function finishedJob(
  client: PoolClient,
  job: ErasureJob,
  report: string,
): Promise<boolean> {
  const changed = await changesOf(
    client,
    `UPDATE agboss_erasure_jobs SET status = 'completed', state = $3, lease_until = 0, sealed_actor_id = NULL
     WHERE job_id = $1 AND epoch = $2 AND ${UNFINISHED}`,
    [job.jobId, job.epoch, report],
  );
  if (changed !== 1) return false;
  await changesOf(client, "DELETE FROM agboss_erasure_blocks WHERE job_id = $1", [job.jobId]);
  return true;
}

/**
 * Calls a request off while it is in phase 1: one conditional `UPDATE … WHERE status = 'blocked'`, so of a cancel and a
 * runner that moves it to phase 2 exactly one wins; the block's row is deleted with it and the epoch raised.
 */
export async function cancelledErasure(
  client: PoolClient,
  jobId: string,
): Promise<ErasureCancelOutcome> {
  const changed = await changesOf(
    client,
    `UPDATE agboss_erasure_jobs SET status = 'cancelled', epoch = epoch + 1, lease_until = 0, sealed_actor_id = NULL
     WHERE job_id = $1 AND status = 'blocked'`,
    [jobId],
  );
  if (changed === 1)
    await changesOf(client, "DELETE FROM agboss_erasure_blocks WHERE job_id = $1", [jobId]);
  const job = await erasureJobById(client, jobId);
  if (job === undefined) return { kind: "unknown" };
  return job.status === ErasureStatus.Cancelled
    ? { kind: "cancelled", job }
    : { kind: "refused", status: job.status };
}
