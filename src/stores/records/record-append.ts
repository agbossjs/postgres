import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { StatusContext } from "@agboss/core/stores";
import type { NewTurn, Turn } from "@agboss/core";
import { changesOf } from "../../connection/query.js";
import { inPoolTransaction } from "../../connection/transaction.js";
import { escapedJsonOf, escapedText } from "../nul-escape.js";
import { appendRecordStatus } from "../status-log.js";
import { recordByRunIdOf } from "./record-reads.js";
import { lockedRun } from "./record-run-lock.js";
import { TOUCH } from "./record-writes.js";

/** The appended record: its thread's activity, its row and its status-history row in one transaction. */

/**
 * Appends a record in one transaction with its thread's activity and its status-history row
 * (#1341d): a new id, the `Clock`'s time; its order is the table's sequence. A swept thread (#1303c)
 * takes no record until its owner creates it again.
 */
export async function appendRecord(
  pool: pg.Pool,
  record: NewTurn,
  write: RecordWrite,
): Promise<Turn> {
  const stored = storedOf(record, write.now);
  await inPoolTransaction(pool, (client) => insertRecord(client, stored, write));
  return stored;
}

/** The instant and the command's context of a write. */
interface RecordWrite {
  readonly now: Date;
  readonly context?: StatusContext | undefined;
}

/** The record as stored: a new id, the `Clock`'s time. */
const storedOf = (record: NewTurn, now: Date): Turn => ({
  ...record,
  id: randomUUID(),
  createdAt: now.toISOString(),
});

/** The thread's activity, the record and its status-history row, in the caller's transaction. */
async function insertRecord(
  client: pg.PoolClient,
  stored: Turn,
  write: RecordWrite,
): Promise<void> {
  const touched = await changesOf(client, TOUCH, [write.now, stored.tenantId, stored.threadId]);
  if (touched !== 1)
    throw new Error("the thread was swept: its owner restarts it by creating it again");
  await changesOf(client, INSERT, [
    ...[stored.id, stored.runId, stored.tenantId, stored.threadId, stored.workflow, write.now],
    ...[escapedText(stored.task), escapedText(stored.replyWith), stored.status],
    ...[escapedText(stored.stopReason), escapedJsonOf(stored.route), escapedJsonOf(stored.steps)],
    ...[stored.costUsd, stored.promptVersion, stored.modelVersion, stored.replayOf],
    ...[stored.configVersion, stored.configHash],
  ]);
  await appendRecordStatus(client, stored, {
    status: stored.status,
    context: write.context,
    at: write.now,
  });
}

/**
 * Appends the record only while its run has none yet (agbossjs/agboss#1614, ADR-0045): the run's lock, the look for the
 * run's record and the insert are one transaction, so of two instances exactly one inserts and the other reads the
 * first's record (`isNew: false`) and writes nothing. A record of no run is always new.
 */
export async function appendRecordIfRunAbsent(
  pool: pg.Pool,
  record: NewTurn,
  write: RecordWrite,
): Promise<{ readonly turn: Turn; readonly isNew: boolean }> {
  return inPoolTransaction(pool, async (client) => {
    if (record.runId !== null) {
      await lockedRun(client, { tenantId: record.tenantId, runId: record.runId });
      const found = await recordByRunIdOf(client, record.tenantId, record.runId);
      if (found !== undefined) return { turn: found, isNew: false };
    }
    const stored = storedOf(record, write.now);
    await insertRecord(client, stored, write);
    return { turn: stored, isNew: true };
  });
}

const INSERT = `INSERT INTO agboss_execution_records (id, run_id, tenant_id, thread_id, workflow,
    created_at, task, reply_with, status, stop_reason, route, steps, cost_usd, prompt_version,
    model_version, replay_of, config_version, config_hash)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12::jsonb, $13, $14, $15, $16,
    $17, $18)`;
