import type { ExecutionHistoryRecord } from "@agboss/core";
import { routeSignatureOf, startedMillisecondsOf } from "@agboss/core/stores";
import { escapedJsonOf } from "../nul-escape.js";

/**
 * The statements of `PostgresExecutionHistoryRepository` (agbossjs/agboss#1030, #865), each one
 * atomic by itself at `READ COMMITTED`. The races of a finishing save, an `appendFeedback`, a
 * `markAnomaly` and a compaction are settled by the row lock every one of them takes (an `UPDATE`,
 * or `INSERT … ON CONFLICT DO UPDATE`, locks the row it changes and re-reads it after waiting), so
 * a feedback entry is never lost in either order: the save keeps the stored row's `feedback`,
 * `anomalies` and first `startedAt` inside the statement, and the compaction's candidates are
 * locked and re-checked before the rewrite.
 */

/**
 * The operators' directives the row holds (agbossjs/agboss#1529): a save keeps them, as they are at the moment of the
 * update, when the row has any (a record that carries its own and a row with none: the record's stay). A constant of its
 * own, so the mutation shard drops it.
 */
const KEPT_STEERS = `CASE WHEN h.record ? 'steers' THEN jsonb_build_object('steers', h.record -> 'steers')
      ELSE '{}'::jsonb END`;

/**
 * The actor ids of the directives the row keeps (every `steers[].actor.id`, as the column keeps them: NUL-escaped): added
 * to the ids of the saved record, once each in the order met, so an anonymisation still finds the row by the actors of directives the save did not
 * carry. A constant of its own, so the mutation shard drops it.
 */
const STEER_ACTOR_IDS = `'$.steers[*].actor.id ? (@.type() == "string")'`;

/**
 * The save: a row not there yet is written as given; an existing row takes the record but keeps, as
 * the row holds them at the moment of the update, its `feedback`, its `anomalies`, its first
 * `startedAt` (and `started_at`, `started_ms`, the counts that mirror them) and its directives with their actors' ids
 * (agbossjs/agboss#1529) — so the keyset position
 * of a row never moves and feedback appended while the execution ran survives the save that ends it.
 */
export const SAVE = `INSERT INTO agboss_execution_history AS h
    (tenant_id, execution_id, thread_id, started_at, started_ms, ended_at, workflow, route, status,
     feedback_count, anomaly_count, payload_compacted, record, actor_ids)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9,
     jsonb_array_length($10::jsonb -> 'feedback'), jsonb_array_length($10::jsonb -> 'anomalies'),
     $11, $10::jsonb, $12::text[])
  ON CONFLICT (tenant_id, execution_id) DO UPDATE SET
    thread_id = EXCLUDED.thread_id,
    ended_at = EXCLUDED.ended_at,
    workflow = EXCLUDED.workflow,
    route = EXCLUDED.route,
    status = EXCLUDED.status,
    payload_compacted = EXCLUDED.payload_compacted,
    actor_ids = EXCLUDED.actor_ids || ARRAY(
      SELECT id FROM (
        SELECT kept #>> '{}' AS id, min(at) AS at
        FROM jsonb_path_query(h.record, ${STEER_ACTOR_IDS}) WITH ORDINALITY AS steer(kept, at) GROUP BY 1
      ) AS ids WHERE NOT id = ANY(EXCLUDED.actor_ids) ORDER BY at),
    record = EXCLUDED.record || jsonb_build_object(
      'startedAt', h.record -> 'startedAt',
      'feedback', h.record -> 'feedback',
      'anomalies', h.record -> 'anomalies')
      || ${KEPT_STEERS}`;

/** The save's parameters, in the order of `SAVE`: the record as the write guard keeps it, and the actor ids it names. */
export const saveParametersOf = (
  record: ExecutionHistoryRecord,
  actorIds: readonly string[],
): readonly unknown[] => [
  record.tenantId,
  record.executionId,
  record.threadId,
  new Date(record.startedAt),
  startedMillisecondsOf(record.startedAt),
  record.endedAt === undefined ? null : new Date(record.endedAt),
  record.workflow.name,
  routeSignatureOf(record.path),
  record.status,
  escapedJsonOf(record),
  record.payloadCompacted === true,
  [...actorIds],
];

/**
 * One piece of feedback appended to the row of any status in one statement; `RETURNING` tells a row
 * that was there from one that was not (`false`, and nothing written, for an unknown execution).
 */
export const APPEND_FEEDBACK = `UPDATE agboss_execution_history SET
    record = jsonb_set(record, '{feedback}', (record -> 'feedback') || jsonb_build_array($3::jsonb)),
    feedback_count = feedback_count + 1
  WHERE tenant_id = $1 AND execution_id = $2 RETURNING 1 AS found`;

/** The row of an execution, locked: what `markAnomaly` reads before it decides. */
export const LOCKED_ANOMALIES = `SELECT record -> 'anomalies' @> jsonb_build_array(
      jsonb_build_object('code', ($3::jsonb) -> 'code')) AS has_code
  FROM agboss_execution_history WHERE tenant_id = $1 AND execution_id = $2 FOR UPDATE`;

/** The mark added once the row is locked and does not hold its code (the first `markedAt` stays). */
export const APPEND_ANOMALY = `UPDATE agboss_execution_history SET
    record = jsonb_set(record, '{anomalies}', (record -> 'anomalies') || jsonb_build_array($3::jsonb)),
    anomaly_count = anomaly_count + 1
  WHERE tenant_id = $1 AND execution_id = $2`;

/**
 * The next batch of rows a compaction may strip: ended before the cutoff, no feedback, no anomaly,
 * not compacted — locked, skipping a row another transaction holds (a feedback
 * appended meanwhile makes it not compactable; it is seen on the next look). The conditions are
 * read from the locked row, so what is rewritten is what was checked.
 */
export const COMPACTABLE = `SELECT tenant_id, execution_id, record FROM agboss_execution_history
  WHERE ended_at IS NOT NULL AND ended_at < $1 AND status = ANY($2::text[])
    AND NOT payload_compacted AND feedback_count = 0 AND anomaly_count = 0
  ORDER BY ended_at, tenant_id, execution_id LIMIT $3
  FOR UPDATE SKIP LOCKED`;

/** One compacted row written back. */
export const WRITE_COMPACTED = `UPDATE agboss_execution_history SET record = $3::jsonb, payload_compacted = true
  WHERE tenant_id = $1 AND execution_id = $2`;

/** The header row of an execution still running, removed. */
export const DELETE_RUNNING = `DELETE FROM agboss_execution_history
  WHERE tenant_id = $1 AND execution_id = $2 AND status = 'running'`;
