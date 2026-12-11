import type { ExecutionHistoryRecord, PauseRecord } from "@agboss/core";

/** Values a test builds with only the fields a store looks at, in the type the store takes. */
export const pauseOf = (value: unknown): PauseRecord => value as PauseRecord;
export const historyPausesOf = (value: unknown): ExecutionHistoryRecord["pauses"] =>
  value as ExecutionHistoryRecord["pauses"];
