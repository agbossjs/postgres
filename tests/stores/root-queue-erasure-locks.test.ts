/**
 * agbossjs/agboss#1628 — an erasure and a withdrawal of one thread lock the same queued roots. The erasure writes the roots with no business key
 * first and the keyed ones after them, the withdrawal goes by its own order: with no order of locks between them the two could
 * each hold a row the other waits for. Here the first row of the withdrawal's order is held, and the erasure must wait for it
 * with none of the others locked.
 */
import {
  ErasureKind,
  ExecutionRecordStatus,
  type ErasureTarget,
  type QueuedRootExecution,
} from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { inPoolTransaction } from "../../src/connection/transaction.js";
import { PostgresRootExecutionQueueRepository } from "../../src/index.js";
import { TestApplicationContext } from "../support/application-context.js";
import { testDatabase } from "../support/database.js";
import { blockedBy, heldWrite } from "../support/held-write.js";
import { RecordingLogger } from "../support/recording-logger.js";
import { connectionTo } from "../support/stores.js";

const database = testDatabase();

const rootOf = (
  executionId: string,
  fields: Partial<QueuedRootExecution>,
): QueuedRootExecution => ({
  tenantId: "default",
  executionId,
  threadId: "thread-1",
  workflow: "w",
  start: "s",
  status: ExecutionRecordStatus.Queued,
  payload: "secret",
  tenantWeight: 1,
  queuedAt: new Date("2026-01-05T09:00:00.000Z"),
  ...fields,
});
const KEYED = {
  idempotencyKeyDigest: "digest-1",
  fingerprint: "print-1",
  idempotencyExpiresAt: new Date("2099-01-01T00:00:00.000Z"),
};
const THREAD: ErasureTarget = {
  scope: { kind: ErasureKind.Thread, tenantId: "default", threadId: "thread-1" },
  keys: () => Promise.resolve({ roots: [], threads: [] }),
};

describe("an erasure beside a withdrawal of the same thread", () => {
  it("waits for the first root of the common order and holds no other meanwhile", async () => {
    const queue = new PostgresRootExecutionQueueRepository(
      connectionTo(database.url()),
      new VirtualClock(),
      new TestApplicationContext(),
      new RecordingLogger(),
    );
    await queue.enqueue(rootOf("a-keyed", KEYED));
    await queue.enqueue(rootOf("b-plain", {}));
    const held = heldWrite();

    const result = await inPoolTransaction(connectionTo(database.url(), 1).pool, async (client) => {
      await client.query(
        "SELECT 1 AS one FROM agboss_root_execution_queue WHERE execution_id = 'a-keyed' FOR UPDATE",
      );
      await held.entered(client);
      const erasure = queue.eraseData(THREAD);
      const isBlocked = await blockedBy(database.url(), await held.pid, erasure);
      const other = await client.query(
        "SELECT 1 AS one FROM agboss_root_execution_queue WHERE execution_id = 'b-plain' FOR UPDATE SKIP LOCKED",
      );
      return { erasure, isBlocked, free: other.rowCount };
    }).then(async ({ erasure, ...seen }) => ({ ...seen, report: await erasure }));

    expect(result).toMatchObject({
      isBlocked: true,
      free: 1,
      report: {
        erased: { agboss_root_execution_queue: 1 },
        tombstoned: { agboss_root_execution_queue: 1 },
      },
    });
  });
});
