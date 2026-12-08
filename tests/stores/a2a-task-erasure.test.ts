import { ErasureInProgressError, ErasureKind } from "@agboss/core";
import { A2ATaskSaveStatus, A2ATaskState, type NewA2ATask } from "@agboss/core/stores";
import { describe, expect, it } from "vitest";
import { PostgresA2ATaskRepository } from "../../src/index.js";
import { blockedBy } from "../support/erasure-block.js";
import { onSchema, testDatabase } from "../support/database.js";
import { connectionTo } from "../support/stores.js";

/**
 * The erasure of a scope on the A2A task store (agbossjs/agboss#1471): a task is refused for the tenant's, the owner's and the
 * thread's open erasure and for no other key, and `eraseData` erases a tenant's tasks through the store's pool.
 */
const database = testDatabase();
const NINE = new Date("2026-01-05T09:00:00.000Z");

const tasksOn = () => new PostgresA2ATaskRepository(connectionTo(database.url()));
const newTask = (
  tenantId: string,
  taskId: string,
  extra: Partial<NewA2ATask> = {},
): NewA2ATask => ({
  endpoint: "ep-1",
  tenantId,
  taskId,
  ownerId: "alice",
  contextId: "ctx-1",
  skill: "charge-workflow-start",
  status: { state: A2ATaskState.Submitted, pendingPauses: [] },
  acceptedAt: NINE,
  messageId: `m-${taskId}`,
  requestHash: "h-1",
  ...extra,
});

describe("the erasure of a scope", () => {
  it("a task is refused for the owner's, the thread's and the tenant's open erasure, and for no other key", async () => {
    const tasks = tasksOn();
    await blockedBy(database.url(), { tenantId: "er-task", ownerId: "blocked-owner" });
    await blockedBy(database.url(), { tenantId: "er-task", threadId: "blocked-ctx" });

    await expect(
      tasks.saveIfAbsent(newTask("er-task", "t-1", { ownerId: "blocked-owner" })),
    ).rejects.toBeInstanceOf(ErasureInProgressError);
    await expect(
      tasks.saveIfAbsent(newTask("er-task", "t-2", { contextId: "blocked-ctx" })),
    ).rejects.toBeInstanceOf(ErasureInProgressError);
    expect(
      (await tasks.saveIfAbsent(newTask("er-task", "t-3", { ownerId: "o", contextId: "c" })))
        .status,
    ).toBe(A2ATaskSaveStatus.Saved);
    await blockedBy(database.url(), { tenantId: "er-task" });
    await expect(tasks.saveIfAbsent(newTask("er-task", "t-4"))).rejects.toBeInstanceOf(
      ErasureInProgressError,
    );
  });

  it("eraseData erases the tenant's tasks through the store's pool and keeps another's", async () => {
    const tasks = tasksOn();
    await tasks.saveIfAbsent(newTask("task-erase", "e"));
    await tasks.saveIfAbsent(newTask("task-keep", "k"));

    await tasks.eraseData({
      scope: { kind: ErasureKind.Tenant, tenantId: "task-erase" },
    } as Parameters<typeof tasks.eraseData>[0]);

    const left = await onSchema(
      database.url(),
      "SELECT tenant_id FROM agboss_a2a_tasks WHERE tenant_id IN ('task-erase', 'task-keep')",
    );
    expect(left.rows).toEqual([{ tenant_id: "task-keep" }]);
  });
});
