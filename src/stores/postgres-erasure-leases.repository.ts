import type {
  ActorRewriteRecord,
  ErasureCancelOutcome,
  ErasureJob,
  ScopedTreePage,
} from "@agboss/core";
import { PostgresLeaseMarks } from "./postgres-lease-marks.repository.js";

/**
 * The erasure state of the lease store (agbossjs/agboss#1471, ADR-0037): jobs, blocks, the trees of a scope and
 * `erased_at`.
 *
 * TODO(postgres#92): not written yet. Until it is, every call refuses, so an erasure request fails closed before
 * anything changes: no job is opened, no block is set, nothing is marked erased. (A method with fewer parameters
 * than the contract's still satisfies it.)
 */
export abstract class PostgresErasureLeases extends PostgresLeaseMarks {
  openErasure(): Promise<ErasureJob> {
    return Promise.reject(erasureNotWritten());
  }

  actorRewriteOf(): Promise<ActorRewriteRecord | undefined> {
    return Promise.reject(erasureNotWritten());
  }

  erasureJobOf(): Promise<ErasureJob | undefined> {
    return Promise.reject(erasureNotWritten());
  }

  unfinishedErasures(): Promise<readonly ErasureJob[]> {
    return Promise.reject(erasureNotWritten());
  }

  claimErasure(): Promise<ErasureJob | undefined> {
    return Promise.reject(erasureNotWritten());
  }

  saveErasureState(): Promise<boolean> {
    return Promise.reject(erasureNotWritten());
  }

  finishErasure(): Promise<boolean> {
    return Promise.reject(erasureNotWritten());
  }

  cancelErasure(): Promise<ErasureCancelOutcome> {
    return Promise.reject(erasureNotWritten());
  }

  treesOfScope(): Promise<ScopedTreePage> {
    return Promise.reject(erasureNotWritten());
  }

  markErased(): Promise<boolean> {
    return Promise.reject(erasureNotWritten());
  }
}

/** The refusal of an erasure call: this store does not keep the erasure state yet. */
const erasureNotWritten = (): Error =>
  new Error("erasure is not supported by this version of @agboss/postgres (agbossjs/postgres#92)");
