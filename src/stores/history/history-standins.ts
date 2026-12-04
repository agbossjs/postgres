import { ExecutionHistoryStatus, type ExecutionHistoryRecord } from "@agboss/core";

/**
 * TODO(core export): `compactedRecordOf` and `endedStatuses` of `@agboss/core/stores` (agbossjs/agboss#865).
 * The core keeps them in `infrastructure/execution-history-compaction.ts` and does not export them to a store
 * yet; these stand-ins have the same names and signatures and are the core's text. Delete this file and
 * import them when the export lands.
 */

/** The ended statuses, for a store's own query. */
export const endedStatuses = (): readonly ExecutionHistoryStatus[] => [
  ExecutionHistoryStatus.Finished,
  ExecutionHistoryStatus.Failed,
  ExecutionHistoryStatus.Stopped,
  ExecutionHistoryStatus.Cancelled,
];

/** The record with its heavy payloads stripped: what a score, a cluster or a cost report reads stays. */
export const compactedRecordOf = (record: ExecutionHistoryRecord): ExecutionHistoryRecord => {
  const kept = { ...record };
  delete kept.output;
  delete kept.auditLog;
  delete kept.outboundCalls;
  return {
    ...kept,
    input: null,
    scope: [],
    outdatedValues: [],
    children: [],
    pauses: [],
    compensations: [],
    toolCalls: [],
    retrievals: [],
    steps: [],
    contexts: { tenant: {}, execution: {} },
    payloadCompacted: true,
  };
};
