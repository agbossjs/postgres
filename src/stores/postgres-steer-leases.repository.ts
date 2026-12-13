import type {
  ExecutionTree,
  PendingSteer,
  SteerClaim,
  SteerRecorded,
  SteerRecording,
} from "@agboss/core";
import { inPoolTransaction } from "../connection/transaction.js";
import { PostgresErasureLeases } from "./postgres-erasure-leases.repository.js";
import { claimedSteer, clearedSteer, pendingSteerOn, recordedSteer } from "./steer-fence.js";

/**
 * An operator's pending directive on the tree's fence row (agbossjs/agboss#1529, `steer-fence.ts`): each write one
 * transaction with its checks under the row's lock, the base of `PostgresExecutionLeaseRepository`.
 */
export abstract class PostgresSteerLeases extends PostgresErasureLeases {
  recordSteer(tree: ExecutionTree, recording: SteerRecording): Promise<SteerRecorded> {
    const at = this.clock.now();
    return inPoolTransaction(this.connection.pool, (client) =>
      recordedSteer(client, tree, recording, at),
    );
  }

  pendingSteerOf(tree: ExecutionTree): Promise<PendingSteer | undefined> {
    return pendingSteerOn(this.connection.pool, tree);
  }

  claimSteer(
    tree: ExecutionTree,
    steerId: string,
    claimKey: string,
  ): Promise<SteerClaim | undefined> {
    return inPoolTransaction(this.connection.pool, (client) =>
      claimedSteer(client, tree, steerId, claimKey),
    );
  }

  clearSteer(tree: ExecutionTree, steerId: string): Promise<PendingSteer | undefined> {
    return inPoolTransaction(this.connection.pool, (client) => clearedSteer(client, tree, steerId));
  }
}
