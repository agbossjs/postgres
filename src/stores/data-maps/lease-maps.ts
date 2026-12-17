import type { DataMap } from "@agboss/core";
import {
  ClearField,
  collection,
  Execution,
  Keep,
  None,
  Owner,
  Payload,
  Root,
  Tenant,
  Thread,
} from "./builders.js";

/** Leases, the tree-fence row, the erasure jobs and the minted execution ids: opaque ids, fence state and marks (`ExecutionLeaseRepository`). */
export const EXECUTION_LEASE_DATA_MAP: DataMap = {
  collections: {
    agboss_execution_leases: collection(
      Keep,
      { [Tenant]: "tenant_id", [Root]: "root_execution_id" },
      {
        [None]:
          "tenant_id, root_execution_id, holder_instance_id, token, expires_at, released, yielded, superseded, finished",
      },
    ),
    agboss_tree_fences: collection(
      ClearField,
      {
        [Tenant]: "tenant_id",
        [Root]: "root_execution_id",
        [Owner]: "owner_id",
        [Thread]: "thread_id",
      },
      {
        [Payload]: "external_pause_reason, pending_steer",
        [None]:
          "tenant_id, root_execution_id, cancel_requested_at, stop_requested_at, stop_mode, is_externally_paused, external_pause_mode, fenced_through_token, erased_at, held_at, lift_at, hold_epoch, hold_reason, hold_build, owner_id, thread_id",
      },
    ),
    agboss_erasure_jobs: collection(
      Keep,
      { [Tenant]: "tenant_id", [Owner]: "owner_id", [Thread]: "thread_id" },
      {
        // `sealed_actor_id`: the actor id of an actor job as AEAD ciphertext, NULL as soon as the job ends (#1453 decision 118)
        [None]:
          "job_id, tenant_id, kind, selector_key, owner_id, thread_id, actor_hash, sealed_actor_id, status, options, state, created_at, epoch, lease_until",
      },
    ),
    agboss_erasure_blocks: collection(
      Keep,
      { [Tenant]: "tenant_id", [Owner]: "owner_id", [Thread]: "thread_id" },
      { [None]: "job_id, tenant_id, kind, owner_id, thread_id" },
    ),
    agboss_execution_ids: collection(
      Keep,
      { [Tenant]: "tenant_id", [Execution]: "execution_id", [Root]: "root_execution_id" },
      { [None]: "execution_id, tenant_id, root_execution_id" },
    ),
  },
};
