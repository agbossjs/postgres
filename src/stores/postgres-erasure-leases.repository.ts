import {
  type ActorRewriteRecord,
  type ErasureCancelOutcome,
  type ErasureJob,
  type ErasureOpen,
  type ErasureScope,
  type ErasureStatus,
  type ScopedTreePage,
  type TreeKeys,
} from "@agboss/core";
import type { ExecutionTree } from "@agboss/core/stores";
import type { Milliseconds } from "@agboss/core/units";
import { inPoolTransaction } from "../connection/transaction.js";
import { claimedWithKeys } from "./erasure/erasure-claim.js";
import {
  cancelledErasure,
  claimedJob,
  erasureJobById,
  finishedJob,
  openedErasure,
  savedJobState,
  unfinishedJobs,
} from "./erasure/erasure-jobs.js";
import { markedErased, scopedTrees } from "./erasure/erasure-trees.js";
import { PostgresLeaseMarks } from "./postgres-lease-marks.repository.js";

/**
 * The erasure state of the lease store (agbossjs/agboss#1471, ADR-0037): the jobs and blocks of an erasure, the claim of
 * an execution id that refuses a blocked or erased tree, the trees a scope reaches and `erased_at` of a tree's fence row
 * (`erasure/`). The base of `PostgresExecutionLeaseRepository`.
 *
 * TODO(postgres#92): an actor's anonymisation (`actorRewriteOf`, an actor request's rewrite and seal) is not written yet:
 * `openErasure` refuses an actor request before anything is written, and no rewrite is ever found.
 */
export abstract class PostgresErasureLeases extends PostgresLeaseMarks {
  async claimExecutionId(
    identity: Parameters<PostgresLeaseMarks["claimExecutionId"]>[0],
  ): Promise<boolean> {
    return inPoolTransaction(this.connection.pool, (client) => claimedWithKeys(client, identity));
  }

  openErasure(request: ErasureOpen): Promise<ErasureJob> {
    const now = this.clock.now().getTime();
    return inPoolTransaction(this.connection.pool, (client) => openedErasure(client, request, now));
  }

  actorRewriteOf(): Promise<ActorRewriteRecord | undefined> {
    return Promise.resolve(undefined);
  }

  erasureJobOf(jobId: string): Promise<ErasureJob | undefined> {
    return erasureJobById(this.connection.pool, jobId);
  }

  unfinishedErasures(limit: number): Promise<readonly ErasureJob[]> {
    return unfinishedJobs(this.connection.pool, limit);
  }

  claimErasure(jobId: string, duration: Milliseconds): Promise<ErasureJob | undefined> {
    const now = this.clock.now().getTime();
    return claimedJob(this.connection.pool, jobId, { now, duration });
  }

  saveErasureState(
    job: ErasureJob,
    next: { readonly status: ErasureStatus; readonly state: string },
    duration: Milliseconds,
  ): Promise<boolean> {
    const now = this.clock.now().getTime();
    return savedJobState(this.connection.pool, job, next, { now, duration });
  }

  finishErasure(job: ErasureJob, report: string): Promise<boolean> {
    return inPoolTransaction(this.connection.pool, (client) => finishedJob(client, job, report));
  }

  cancelErasure(jobId: string): Promise<ErasureCancelOutcome> {
    return inPoolTransaction(this.connection.pool, (client) => cancelledErasure(client, jobId));
  }

  treesOfScope(
    scope: ErasureScope,
    page: { readonly after?: string | undefined; readonly limit: number },
  ): Promise<ScopedTreePage> {
    return scopedTrees(this.connection.pool, scope, page);
  }

  markErased(tree: ExecutionTree & Pick<TreeKeys, "ownerId" | "threadId">): Promise<boolean> {
    return inPoolTransaction(this.connection.pool, (client) => markedErased(client, tree));
  }
}
