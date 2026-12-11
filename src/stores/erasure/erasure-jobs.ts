import {
  ErasureKind,
  ErasureStatus,
  type ErasureCancelOutcome,
  type ErasureJob,
  type ErasureOpen,
} from "@agboss/core";
import type { PoolClient } from "pg";
import { changesOf, firstRowOf, rowsOf, type Queryable } from "../../connection/query.js";
import { COLUMNS, jobOf } from "./erasure-job-rows.js";
import { ActorKeyMismatchError, lookupHashesOfOpen, selectorKeyOf } from "@agboss/core/stores";
import { lockedExclusiveForActors } from "../actors/actor-locks.js";
import { assertRewritesReadable, recordedRewrites } from "../actors/actor-rewrites.js";
import { keysOf } from "./erasure-keys.js";

/**
 * The jobs and blocks of an erasure on PostgreSQL (agbossjs/agboss#1471, ADR-0037), each function in the caller's
 * transaction at `READ COMMITTED`: a job is claimed, saved, finished and cancelled by one conditional `UPDATE` — the
 * runner's epoch and lease, or the status, in its `WHERE` — so of two runners, or of a cancel and a runner moving the
 * job to phase 2, exactly one wins. One unfinished job per selector is a unique partial index: of two instances
 * opening one selector at once the second's insert waits for the first and fails on it, and it reads the first's job.
 */

const UNFINISHED = "status NOT IN ('completed', 'cancelled')";

/** The unfinished job of the request's selector (an actor's: under any of its lookup hashes, the key may have rotated). */
async function unfinishedOf(
  database: Queryable,
  request: ErasureOpen,
): Promise<ErasureJob | undefined> {
  const hashes = request.actor === undefined ? undefined : lookupHashesOfOpen(request.actor);
  const row =
    hashes === undefined
      ? await firstRowOf(
          database,
          `SELECT ${COLUMNS} FROM agboss_erasure_jobs WHERE selector_key = $1 AND ${UNFINISHED}`,
          [selectorKeyOf(request.selector)],
        )
      : await firstRowOf(
          database,
          `SELECT ${COLUMNS} FROM agboss_erasure_jobs WHERE tenant_id = $1 AND kind = 'actor'
             AND actor_hash = ANY($2::text[]) AND ${UNFINISHED}`,
          [request.selector.tenantId, [...hashes]],
        );
  return row === undefined ? undefined : jobOf(row);
}

/** Ends the actor requests of a tenant: `Cancelled`, the seal wiped, the epoch raised so a runner still going is refused. */
const ENDED_ACTOR_JOBS = `UPDATE agboss_erasure_jobs SET status = 'cancelled', epoch = epoch + 1, lease_until = 0,
    sealed_actor_id = NULL
  WHERE tenant_id = $1 AND kind = 'actor' AND ${UNFINISHED}`;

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
    actor_hash, sealed_actor_id, status, options, state, created_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, '{}', $11::bigint)
  ON CONFLICT DO NOTHING`;

const INSERT_BLOCK = `INSERT INTO agboss_erasure_blocks (job_id, tenant_id, kind, owner_id, thread_id)
  VALUES ($1, $2, $3, $4, $5)`;

/**
 * Opens the request: its job and, for a scope, its block in one transaction under the tenant's exclusive lock — which waits
 * for every claim in flight, so a tree started a moment before is committed and found by the phase 1 that follows — or the
 * unfinished job of the same selector. An actor request writes its rewrite (what the write guard replaces the actor with)
 * and the sealed actor id in the same transaction, and starts in phase 2: it blocks nothing and drains nothing. A tenant's
 * erasure ends the tenant's actor requests in its transaction; a tenant whose rewrites this instance's keys cannot read
 * refuses a new actor request (fail closed).
 */
export async function openedErasure(
  client: PoolClient,
  request: ErasureOpen,
  now: number,
): Promise<ErasureJob> {
  const { selector, actor } = request;
  await lockedTenant(client, selector.tenantId, "");
  await checkedActorSide(client, request);
  const found = await unfinishedOf(client, request);
  if (found !== undefined) return found;
  const isActor = selector.kind === ErasureKind.Actor;
  const { owner, thread, actor: hash } = keysOf(selector);
  await changesOf(client, INSERT_JOB, [
    ...[request.jobId, selector.tenantId, selector.kind, selectorKeyOf(selector)],
    ...[owner, thread, hash, actor?.sealedActorId ?? null],
    ...[isActor ? ErasureStatus.Erasing : ErasureStatus.Blocked, request.options, now],
  ]);
  if (actor !== undefined) await recordedActor(client, selector.tenantId, actor.rewrites);
  if (!isActor)
    await changesOf(client, INSERT_BLOCK, [
      request.jobId,
      selector.tenantId,
      selector.kind,
      owner ?? "",
      thread ?? "",
    ]);
  const job = await erasureJobById(client, request.jobId);
  if (job === undefined) throw new Error("the erasure job just opened is not on its row");
  return job;
}

/** Before a request opens: a tenant's erasure ends the tenant's actor jobs, and an actor request needs rewrites this instance can read. */
async function checkedActorSide(client: PoolClient, request: ErasureOpen): Promise<void> {
  const { selector, actor } = request;
  if (selector.kind === ErasureKind.Tenant && (await unfinishedOf(client, request)) === undefined)
    await changesOf(client, ENDED_ACTOR_JOBS, [selector.tenantId]);
  if (actor !== undefined)
    await assertRewritesReadable(
      client,
      selector.tenantId,
      actor.rewrites[0].keyChecks,
      () => new ActorKeyMismatchError(),
    );
}

/** The actor request's rewrite, recorded under the tenant's actor lock (exclusive: writes in flight have ended). */
async function recordedActor(
  client: PoolClient,
  tenantId: string,
  rewrites: NonNullable<ErasureOpen["actor"]>["rewrites"],
): Promise<void> {
  if (!(await lockedExclusiveForActors(client, tenantId)))
    throw new Error(
      "the actor lock of the tenant stayed taken by writes in flight: the request is retried",
    );
  await recordedRewrites(client, tenantId, rewrites);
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
