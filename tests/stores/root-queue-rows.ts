import { ExecutionRecordStatus, type QueuedRootExecution } from "@agboss/core";

/** A root queued at the suite's start on thread `thread-1` (the core's contract fixture, which no public entry exports). */
export const queuedRoot = (
  executionId: string,
  fields: Partial<QueuedRootExecution> = {},
): QueuedRootExecution => ({
  tenantId: "default",
  executionId,
  threadId: "thread-1",
  workflow: "items-workflow",
  start: "items-start",
  status: ExecutionRecordStatus.Queued,
  payload: '{"input":{}}',
  tenantWeight: 1,
  queuedAt: new Date("2026-01-05T09:00:00Z"),
  ...fields,
});
