import {
  ExecutionSteerStatus,
  type ExecutionHistoryRecord,
  type ExecutionSteerEntry,
} from "@agboss/core";
import { ActorShape } from "@agboss/core/stores";
import type { PoolClient } from "pg";
import { z } from "zod";
import { changesOf, firstRowOf } from "../../connection/query.js";
import { guardedValue } from "../actors/postgres-actors.js";
import { escapedJsonOf, unescapedJson } from "../nul-escape.js";

/**
 * An execution's operators' directives in its history row (agbossjs/agboss#1529): `record -> 'steers'`, merged by
 * `steerId` under the row's lock — the core's `steeredRecordOf`, restated (its public entries carry the entry's type, not
 * the merge) — and their actors guarded and added to the row's GIN-indexed `actor_ids`, so an anonymisation finds them.
 */

const StoredSteer = z.object({
  steerId: z.string(),
  status: z.enum(ExecutionSteerStatus),
  actor: z.object({ id: z.string(), orgId: z.string().optional() }).optional(),
  targetAgent: z.string().optional(),
  createdAt: z.string().optional(),
  settledAt: z.string().optional(),
  consumedBy: z.string().optional(),
  consumedByExecutionId: z.string().optional(),
});

const LockedRow = z.object({ steers: z.unknown() });
const StoredSteers = z.array(StoredSteer);

/** Whether a directive's status is settled: anything but `Pending` never moves again. */
const isSettled = (entry: ExecutionSteerEntry): boolean =>
  entry.status !== ExecutionSteerStatus.Pending;

/** The fields of a directive's recording: who, for which agent and when — never what settled it. */
const recordingOf = (entry: ExecutionSteerEntry): Partial<ExecutionSteerEntry> => ({
  ...(entry.actor === undefined ? {} : { actor: entry.actor }),
  ...(entry.targetAgent === undefined ? {} : { targetAgent: entry.targetAgent }),
  ...(entry.createdAt === undefined ? {} : { createdAt: entry.createdAt }),
});

/** The defined fields of an entry: a write never blanks what another wrote. */
const definedOf = (entry: ExecutionSteerEntry): Partial<ExecutionSteerEntry> =>
  Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== undefined));

/**
 * The directives with `entry` merged by its `steerId`: appended when new; else the recording's fields kept from whichever
 * write had them, and the status and what settled it taken from the incoming write only while the stored one is `Pending`
 * — a settled directive is never moved again, so a consumption that lands before its recording is not undone by it.
 */
export function steersMerged(
  steers: readonly ExecutionSteerEntry[],
  entry: ExecutionSteerEntry,
): readonly ExecutionSteerEntry[] {
  const found = steers.find((one) => one.steerId === entry.steerId);
  if (found === undefined) return [...steers, entry];
  const merged: ExecutionSteerEntry = isSettled(found)
    ? { ...recordingOf(entry), ...definedOf(found), steerId: found.steerId, status: found.status }
    : { ...found, ...definedOf(entry) };
  return steers.map((one) => (one.steerId === entry.steerId ? merged : one));
}

/** The lock of the merge's read: a constant of its own, so the mutation shard drops it (agbossjs/agboss#1302). */
const ROW_LOCK = "FOR UPDATE";

/** The row's directives, locked for the merge; `undefined` when the store has no such record. */
const LOCKED = `SELECT record -> 'steers' AS steers FROM agboss_execution_history
  WHERE tenant_id = $1 AND execution_id = $2 ${ROW_LOCK}`;

/** The merged directives written back; the ids their actors name added to the row's own. */
const WRITE = `UPDATE agboss_execution_history SET
    record = jsonb_set(record, '{steers}', $3::jsonb),
    actor_ids = actor_ids || ARRAY(SELECT id FROM unnest($4::text[]) AS id WHERE NOT id = ANY(actor_ids))
  WHERE tenant_id = $1 AND execution_id = $2`;

/** `recordSteer` in the caller's transaction: `false`, nothing written, without a record. */
export async function recordedHistorySteer(
  client: PoolClient,
  record: Pick<ExecutionHistoryRecord, "tenantId" | "executionId">,
  entry: ExecutionSteerEntry,
): Promise<boolean> {
  const key = [record.tenantId, record.executionId];
  const row = await firstRowOf(client, LOCKED, key);
  if (row === undefined) return false;
  const { steers: kept } = LockedRow.parse(row);
  const stored = kept === null ? [] : StoredSteers.parse(unescapedJson(kept));
  // the entry as the write guard keeps it: an anonymised actor never comes back under its id (agbossjs/agboss#1471)
  const one: { readonly steers: readonly [ExecutionSteerEntry] } = { steers: [entry] };
  const guarded = await guardedValue(client, record.tenantId, ActorShape.History, one);
  const steers = steersMerged(stored, guarded.value.steers[0]);
  await changesOf(client, WRITE, [...key, escapedJsonOf(steers), [...guarded.ids]]);
  return true;
}
