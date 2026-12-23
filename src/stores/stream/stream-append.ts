import type {
  ExecutionStreamAppendOptions,
  ExecutionStreamTreeKey,
  SequencedExecutionEvent,
} from "@agboss/core";
import type pg from "pg";
import { z } from "zod";
import { changesOf, firstRowOf } from "../../connection/query.js";
import { inPoolTransaction } from "../../connection/transaction.js";
import { checkTreeNotErased } from "../cancel-fence.js";
import { checkedMaxEvents } from "./stream-rows.js";

/**
 * `appendBatch` (agbossjs/agboss#1613) on PostgreSQL: the erased check, the head, the inserts and the trim are one transaction.
 * The head is upserted in the first statement, which locks it: of two writers of one tree the second waits for the first's
 * commit and reads its last sequence, so they never get one sequence and a batch lands whole. The tree's fence row is read
 * `FOR SHARE` (the markers of an erasure take it `FOR UPDATE`), so a tree erased in between is never written to.
 */

const Head = z.object({ first_seq: z.number(), last_seq: z.number() });

/** The head of the tree: made when it has none, locked either way, and its sequences read after any writer before this one. */
const HEAD = `INSERT INTO agboss_execution_stream_heads AS head (tenant_id, root_execution_id, thread_id, owner_id,
    first_seq, last_seq, is_terminal, updated_at)
  VALUES ($1, $2, $3, $4, 1, 0, false, to_timestamp(0))
  ON CONFLICT (tenant_id, root_execution_id) DO UPDATE SET owner_id = COALESCE(head.owner_id, EXCLUDED.owner_id)
  RETURNING first_seq, last_seq`;

/** The events of the batch, each with the sequence after the head's last (`$5`), in the order given. */
const INSERT = `INSERT INTO agboss_execution_stream_events (tenant_id, root_execution_id, thread_id, owner_id, seq,
    execution_id, parent_execution_id, workflow, at, event)
  SELECT $1, $2, $3, $4, $5::integer + batch.ordinal::integer, batch.execution_id, batch.parent_execution_id,
    batch.workflow, batch.at, batch.event
  FROM unnest($6::text[], $7::text[], $8::text[], $9::text[], $10::text[])
    WITH ORDINALITY AS batch (execution_id, parent_execution_id, workflow, at, event, ordinal)`;

/** The ring buffer: the rows up to `$3` go. */
const TRIM = `DELETE FROM agboss_execution_stream_events WHERE tenant_id = $1 AND root_execution_id = $2 AND seq <= $3::integer`;

/** The head after the batch: the first sequence never moves back, the end is the batch's, a time given stays when a later batch gives none. */
const HEAD_WRITTEN = `UPDATE agboss_execution_stream_heads SET first_seq = GREATEST(first_seq, $3::integer),
    last_seq = $4::integer, is_terminal = $5, updated_at = GREATEST(updated_at, $6::timestamptz),
    expires_at = COALESCE($7::timestamptz, expires_at)
  WHERE tenant_id = $1 AND root_execution_id = $2`;

type NewEvent = Omit<SequencedExecutionEvent, "sequence">;

/** The latest instant of the batch's events (the epoch for none): when the stream last moved. */
const latestOf = (events: readonly NewEvent[]): Date =>
  new Date(Math.max(0, ...events.map((event) => Date.parse(event.at) || 0)));

/** The batch in `tree`'s stream, in the caller's transaction; the new last sequence. */
async function appendedIn(
  client: pg.PoolClient,
  tree: ExecutionStreamTreeKey,
  events: readonly NewEvent[],
  write: { readonly max: number; readonly options: ExecutionStreamAppendOptions },
): Promise<number> {
  const { max, options } = write;
  await checkTreeNotErased(client, tree, "appendExecutionStream");
  const key = [tree.tenantId, tree.rootExecutionId];
  const { last_seq: previous, first_seq: first } = Head.parse(
    await firstRowOf(client, HEAD, [...key, tree.threadId, tree.ownerId ?? null]),
  );
  const last = previous + events.length;
  if (events.length > 0)
    await changesOf(client, INSERT, [
      ...[...key, tree.threadId, tree.ownerId ?? null, previous],
      events.map((event) => event.executionId),
      events.map((event) => event.parentExecutionId ?? null),
      events.map((event) => event.workflow),
      events.map((event) => event.at),
      events.map((event) => JSON.stringify(event.event)),
    ]);
  const kept = Math.max(0, last - max);
  if (kept > first - 1) await changesOf(client, TRIM, [...key, kept]);
  await changesOf(client, HEAD_WRITTEN, [
    ...key,
    ...[kept + 1, last, options.isTerminal === true, latestOf(events), options.expiresAt ?? null],
  ]);
  return last;
}

/** `appendBatch`: a cap that is none rejects (never throws at the call) before anything is read or written. */
export async function appendedBatch(
  pool: pg.Pool,
  tree: ExecutionStreamTreeKey,
  events: readonly NewEvent[],
  options: ExecutionStreamAppendOptions,
): Promise<number> {
  const max = checkedMaxEvents(options.maxEventsPerTree);
  return inPoolTransaction(pool, (client) => appendedIn(client, tree, events, { max, options }));
}
