import type { SequencedExecutionEvent } from "@agboss/core";
import { z } from "zod";

/** The rows of the execution stream's two tables (agbossjs/agboss#1613) as they are read, and an event row as the event it holds. */

/** A whole number of `least` or more (the core's `checkedCount`, whose messages the contract reads). */
export function checkedCount(name: string, value: number, least: number): number {
  if (!Number.isSafeInteger(value) || value < least)
    throw new RangeError(`${name} is a whole number of ${String(least)} or more`);
  return value;
}

/** The ring buffer's cap, checked: a whole number of 1 or more. */
export function checkedMaxEvents(max: number): number {
  if (!Number.isSafeInteger(max) || max < 1)
    throw new RangeError("maxEventsPerTree is a whole number of 1 or more");
  return max;
}

/** What a stored event has at least: an object that says what happened. */
const EventRecord = z.looseObject({ kind: z.string() });

/** The head of a tree's stream and, left-joined to it, an event row when the page has one. */
export const SliceRow = z.object({
  first_seq: z.number(),
  last_seq: z.number(),
  is_terminal: z.boolean(),
  seq: z.number().nullable(),
  at: z.string().nullable(),
  execution_id: z.string().nullable(),
  parent_execution_id: z.string().nullable(),
  workflow: z.string().nullable(),
  event: z.string().nullable(),
});

/** An event row of a slice as the event the store was given, with the sequence the row has; `undefined` for the row of no event. */
export function eventOf(
  tree: { readonly tenantId: string; readonly rootExecutionId: string },
  row: z.infer<typeof SliceRow>,
): SequencedExecutionEvent | undefined {
  const { seq, at, execution_id: executionId, workflow, event } = row;
  if (seq === null || at === null || executionId === null || workflow === null || event === null)
    return undefined;
  return {
    sequence: seq,
    at,
    tenantId: tree.tenantId,
    rootExecutionId: tree.rootExecutionId,
    executionId,
    ...(row.parent_execution_id === null ? {} : { parentExecutionId: row.parent_execution_id }),
    workflow,
    // the column holds exactly what `appendBatch` wrote, an object that names its kind (checked)
    event: EventRecord.parse(JSON.parse(event)) as unknown as SequencedExecutionEvent["event"],
  };
}

/** The rows `deleteExpired` looks at: the trees whose time is before the cutoff. */
export const ExpiredRow = z.object({
  tenant_id: z.string(),
  root_execution_id: z.string(),
  expires_at: z.date(),
});
