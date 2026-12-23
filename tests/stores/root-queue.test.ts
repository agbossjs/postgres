import { ErasureKind, ExecutionRecordStatus, type ErasureTarget } from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { PostgresRootExecutionQueueRepository } from "../../src/index.js";
import { TestApplicationContext } from "../support/application-context.js";
import { RecordingLogger } from "../support/recording-logger.js";
import { onSchema, testDatabase } from "../support/database.js";
import { connectionTo, connectionsScopedTo } from "../support/stores.js";
import { queuedRoot } from "./root-queue-rows.js";

/**
 * The root queue on a real PostgreSQL beyond the core's contract (agbossjs/agboss#1614): many claimers over many roots, a
 * business key queued by many instances at once, one id queued twice at once, the erasure of a scope (a keyed root tombstoned,
 * any other deleted, a live one ended) and the probe of what the store still holds of a tree.
 */
const database = testDatabase();

const queueOf = (instanceId: string, clock = new VirtualClock()) =>
  new PostgresRootExecutionQueueRepository(
    connectionTo(database.url(), 3),
    clock,
    new TestApplicationContext(instanceId),
    new RecordingLogger(),
  );

const sql = async (text: string, values: unknown[] = []): Promise<Record<string, unknown>[]> =>
  (await onSchema(database.url(), text, values)).rows as Record<string, unknown>[];

const tenantErasure = (tenantId: string): ErasureTarget => ({
  scope: { kind: ErasureKind.Tenant, tenantId },
  keys: () => Promise.resolve({ roots: [], threads: [] }),
});

describe("PostgresRootExecutionQueueRepository: FOR UPDATE SKIP LOCKED", () => {
  it("three instances, three claims each in flight: every root claimed exactly once, in no instance's own order", async () => {
    const queues = ["instance-a", "instance-b", "instance-c"].map((id) => queueOf(id));
    const [writer] = queues;
    if (writer === undefined) throw new Error("no queue");
    const roots = Array.from({ length: 36 }, (_, index) =>
      queuedRoot(`r-${String(index).padStart(2, "0")}`, {
        threadId: `thread-${String(index % 4)}`,
        queuedAt: new Date(Date.UTC(2026, 0, 5, 9, 0, index)),
      }),
    );
    await Promise.all(roots.map((root) => writer.enqueue(root)));

    const claimed = await Promise.all(
      queues.map(async (queue) => {
        const mine: string[] = [];
        for (;;) {
          const batch = await Promise.all([1, 2, 3].map(() => queue.claimNextQueued()));
          const found = batch.filter((one) => one !== undefined);
          mine.push(...found.map((one) => one.executionId));
          if (found.length === 0) return mine;
        }
      }),
    );

    const all = claimed.flat().sort();
    expect(all).toEqual(roots.map((root) => root.executionId).sort());
    expect(new Set(all).size).toBe(36);
    expect(await writer.countByStatus()).toMatchObject({ queued: 0, running: 36 });
  });
});

describe("the business key and the id of a queued root", () => {
  it("one key queued by many instances at once is enqueued once and replayed by the others — never an error", async () => {
    const outcomes = await connectionsScopedTo(() =>
      Promise.all(
        Array.from({ length: 8 }, (_, index) =>
          queueOf(`instance-${String(index)}`).enqueue(
            queuedRoot(`r-key-${String(index)}`, {
              idempotencyKeyDigest: "key-race",
              fingerprint: "print-1",
              idempotencyExpiresAt: new Date("2026-01-06T09:00:00Z"),
            }),
          ),
        ),
      ),
    );

    expect(outcomes.filter((outcome) => outcome.kind === "enqueued")).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.kind === "replayed")).toHaveLength(7);
    const rows = await sql(
      "SELECT execution_id FROM agboss_root_execution_queue WHERE idempotency_key_digest = 'key-race'",
    );
    expect(rows).toHaveLength(1);
  });

  it("one key queued under the previous secret's digest and the current one at once is still one root", async () => {
    const [byOld, byNew] = await connectionsScopedTo(() =>
      Promise.all([
        queueOf("instance-old").enqueue(
          queuedRoot("r-old", { idempotencyKeyDigest: "old-digest", fingerprint: "print-r" }),
        ),
        queueOf("instance-new").enqueue(
          queuedRoot("r-new", {
            idempotencyKeyDigest: "new-digest",
            previousKeyDigest: "old-digest",
            fingerprint: "print-r",
          }),
        ),
      ]),
    );

    expect([byOld.kind, byNew.kind].sort()).toEqual(["enqueued", "replayed"]);
  });

  it("one id queued twice at once is one row: the second is a replay of the first", async () => {
    const outcomes = await connectionsScopedTo(() =>
      Promise.all(
        [1, 2, 3, 4].map((at) => queueOf(`instance-${String(at)}`).enqueue(queuedRoot("r-same"))),
      ),
    );

    expect(outcomes.map((outcome) => outcome.kind).sort()).toEqual([
      "enqueued",
      "replayed",
      "replayed",
      "replayed",
    ]);
  });
});

describe("the erasure of a scope", () => {
  it("deletes a root with no key, tombstones a keyed one and ends the live ones, and tells which was which", async () => {
    const queue = queueOf("instance-1");
    await queue.enqueue(queuedRoot("r-plain", { tenantId: "erased-tenant" }));
    await queue.enqueue(
      queuedRoot("r-keyed", {
        tenantId: "erased-tenant",
        idempotencyKeyDigest: "key-a",
        fingerprint: "print-1",
        idempotencyExpiresAt: new Date("2026-01-06T09:00:00Z"),
        payload: "secret",
      }),
    );
    await queue.enqueue(queuedRoot("r-other-tenant", { tenantId: "kept-tenant" }));

    const erased = await queue.eraseData(tenantErasure("erased-tenant"));

    expect(erased.erased).toEqual({ agboss_root_execution_queue: 1 });
    expect(erased.tombstoned).toEqual({ agboss_root_execution_queue: 1 });
    expect(await queue.findByTenantIdAndExecutionId("erased-tenant", "r-plain")).toBeUndefined();
    expect(await queue.findByTenantIdAndExecutionId("erased-tenant", "r-keyed")).toMatchObject({
      payload: null,
      erased: true,
      status: ExecutionRecordStatus.Cancelled,
      endedAt: new Date("2026-01-05T09:00:00Z"),
    });
    expect(await queue.findByTenantIdAndExecutionId("kept-tenant", "r-other-tenant")).toMatchObject(
      { status: ExecutionRecordStatus.Queued },
    );
    // asked again, it touches nothing more
    expect((await queue.eraseData(tenantErasure("erased-tenant"))).tombstoned).toEqual({
      agboss_root_execution_queue: 0,
    });
  });
});

describe("holdsDataOf", () => {
  it("is true while a row of the tree's root, of its tenant, or of the thread asked is there", async () => {
    const queue = queueOf("instance-1");
    await queue.enqueue(queuedRoot("r-held", { tenantId: "probe", threadId: "thread-held" }));
    const tree = { tenantId: "probe", rootExecutionId: "r-held", executionIds: [] };

    expect(await queue.holdsDataOf(tree)).toBe(true);
    expect(await queue.holdsDataOf({ ...tree, tenantId: "other" })).toBe(false);
    expect(await queue.holdsDataOf({ ...tree, rootExecutionId: "r-none" })).toBe(false);
    expect(
      await queue.holdsDataOf({ ...tree, rootExecutionId: "r-none", threadId: "thread-held" }),
    ).toBe(true);
    expect(
      await queue.holdsDataOf({ ...tree, rootExecutionId: "r-none", executionIds: ["r-held"] }),
    ).toBe(true);
    await queue.withdrawQueuedByExecutionId("probe", "r-held");
    expect(await queue.holdsDataOf(tree)).toBe(false);
  });
});

describe("the schema of the queue", () => {
  it("refuses a second business key of a tenant at the database, whatever the store's own check", async () => {
    const queue = queueOf("instance-1");
    await queue.enqueue(
      queuedRoot("r-1", { tenantId: "unique", idempotencyKeyDigest: "key-u", fingerprint: "p" }),
    );

    await expect(
      sql(
        `INSERT INTO agboss_root_execution_queue (tenant_id, execution_id, thread_id, workflow, start_name, status,
           tenant_weight, queued_at, idempotency_key_digest) VALUES ('unique', 'r-2', 't', 'w', 's', 'queued', 1, now(), 'key-u')`,
      ),
    ).rejects.toThrow(/agboss_root_execution_queue_key/);
  });
});
