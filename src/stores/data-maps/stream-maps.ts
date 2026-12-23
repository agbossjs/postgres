import type { DataMap } from "@agboss/core";
import { collection, Delete, None, Owner, Payload, Root, Tenant, Thread } from "./builders.js";

/**
 * The execution streams (`ExecutionStreamRepository`, agbossjs/agboss#1613): a head per tree and its ring buffer of events. The
 * event is masked before it is kept (#1150) and carries no actor, so there is nothing to pseudonymise: an erasure deletes the rows.
 */
export const EXECUTION_STREAM_DATA_MAP: DataMap = {
  collections: {
    agboss_execution_stream_heads: collection(
      Delete,
      {
        [Tenant]: "tenant_id",
        [Root]: "root_execution_id",
        [Thread]: "thread_id",
        [Owner]: "owner_id",
      },
      {
        [None]:
          "tenant_id, root_execution_id, thread_id, owner_id, first_seq, last_seq, is_terminal, updated_at, expires_at",
      },
    ),
    agboss_execution_stream_events: collection(
      Delete,
      {
        [Tenant]: "tenant_id",
        [Root]: "root_execution_id",
        [Thread]: "thread_id",
        [Owner]: "owner_id",
      },
      {
        [Payload]: "event",
        [None]:
          "tenant_id, root_execution_id, thread_id, owner_id, seq, execution_id, parent_execution_id, workflow, at",
      },
    ),
  },
};
