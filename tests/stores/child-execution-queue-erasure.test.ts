import {
  ErasureKind,
  ExecutionError,
  ExecutionRecordStatus,
  type QueuedChildExecution,
} from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { PostgresChildExecutionQueueRepository } from "../../src/index.js";
import { TestApplicationContext } from "../support/application-context.js";
import { onSchema, testDatabase } from "../support/database.js";
import { RecordingLogger } from "../support/recording-logger.js";
import { connectionTo } from "../support/stores.js";

/** The queue's erasure (agbossjs/agboss#1471, decision 25): an erased tree refuses a child, naming the write; `eraseData` erases a tenant's queue. */
const database = testDatabase();

const queue = () =>
  new PostgresChildExecutionQueueRepository(
    connectionTo(database.url()),
    new VirtualClock(),
    new TestApplicationContext("q"),
    new RecordingLogger(),
  );
const child = (tenantId: string, executionId: string, root: string): QueuedChildExecution => ({
  tenantId,
  executionId,
  rootExecutionId: root,
  parentExecutionId: root,
  rootWorkflow: "w",
  workflow: "c",
  depth: 1,
  status: ExecutionRecordStatus.Queued,
  run: "{}",
  queuedAt: new Date("2026-01-05T09:00:00.000Z"),
});

describe("the queue and an erased tree", () => {
  it("an erased tree refuses a queued child, naming the write", async () => {
    const children = queue();
    expect(await children.saveIfAbsent(child("q-1", "c-1", "root"))).toBe(true);
    await onSchema(
      database.url(),
      "UPDATE agboss_tree_fences SET erased_at = now() WHERE tenant_id = 'q-1' AND root_execution_id = 'root'",
    );

    const refused = children.saveIfAbsent(child("q-1", "c-2", "root"));

    await expect(refused).rejects.toBeInstanceOf(ExecutionError.Erased);
    await expect(refused).rejects.toThrow(/saveQueuedChild/u);
  });

  it("eraseData erases the tenant's queue through the store's pool and keeps another's", async () => {
    const children = queue();
    await children.saveIfAbsent(child("q-erase", "c-1", "r"));
    await children.saveIfAbsent(child("q-keep", "c-2", "r"));

    await children.eraseData({
      scope: { kind: ErasureKind.Tenant, tenantId: "q-erase" },
    } as Parameters<typeof children.eraseData>[0]);

    const left = await onSchema(
      database.url(),
      "SELECT tenant_id FROM agboss_child_execution_queue WHERE tenant_id IN ('q-erase', 'q-keep')",
    );
    expect(left.rows).toEqual([{ tenant_id: "q-keep" }]);
  });
});
