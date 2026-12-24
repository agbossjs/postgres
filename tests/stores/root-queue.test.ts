import {
  ErasureKind,
  ExecutionRecordStatus,
  StoreClock,
  StoreTimeSource,
  type ErasureTarget,
} from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import {
  PostgresExecutionLeaseRepository,
  PostgresRootExecutionQueueRepository,
} from "../../src/index.js";
import { TestApplicationContext } from "../support/application-context.js";
import { RecordingLogger } from "../support/recording-logger.js";
import { onSchema, testDatabase } from "../support/database.js";
import { connectionTo, connectionsScopedTo } from "../support/stores.js";
import { blockedBefore, openTransaction, pidOf, waiterOf } from "./pause-locks.js";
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

  it("a rotation: an instance on the current secret waits for one still queueing the key under the previous secret, and replays its root", async () => {
    const writes = await openTransaction(database.url());
    try {
      // reads go on, an insert waits: the first enqueue holds its key's lock and stops before its row is written
      await writes.query("LOCK TABLE agboss_root_execution_queue IN SHARE MODE");
      const byOld = queueOf("instance-old").enqueue(
        queuedRoot("r-old", { idempotencyKeyDigest: "old-digest", fingerprint: "print-r" }),
      );
      const writer = await waiterOf(database.url(), await pidOf(writes));
      const byNew = queueOf("instance-new").enqueue(
        queuedRoot("r-new", {
          idempotencyKeyDigest: "new-digest",
          previousKeyDigest: "old-digest",
          fingerprint: "print-r",
        }),
      );

      expect(await blockedBefore(database.url(), writer, byNew)).toBe(true);
      await writes.query("COMMIT");

      expect((await byOld).kind).toBe("enqueued");
      expect(await byNew).toMatchObject({ kind: "replayed", row: { executionId: "r-old" } });
    } finally {
      await writes.end();
    }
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

const leasesOn = () =>
  new PostgresExecutionLeaseRepository(
    connectionTo(database.url(), 2),
    new StoreClock(StoreTimeSource.Test, new VirtualClock()),
    new TestApplicationContext("instance-eraser"),
  );

describe("an enqueue racing the erasure of its tree, which has no fence row yet", () => {
  it("an erasure waits for an enqueue stopped between its check and its insert, then erases the root", async () => {
    const queue = queueOf("instance-1");
    const tree = { tenantId: "race-1", rootExecutionId: "r-race" };
    const stopped = await openTransaction(database.url());
    try {
      // the enqueue checked the fence and now waits for its business key, which this session holds
      await stopped.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 1614))", [
        JSON.stringify(["root-key", "race-1", "key-race"]),
      ]);
      const enqueued = queue.enqueue(
        queuedRoot("r-race", {
          tenantId: "race-1",
          idempotencyKeyDigest: "key-race",
          fingerprint: "print-1",
        }),
      );
      const writer = await waiterOf(database.url(), await pidOf(stopped));
      const marked = leasesOn().markErased(tree);

      expect(await blockedBefore(database.url(), writer, marked)).toBe(true);
      await stopped.query("COMMIT");

      expect((await enqueued).kind).toBe("enqueued");
      expect(await marked).toBe(true);
    } finally {
      await stopped.end();
    }
    await queue.eraseData(tenantErasure("race-1"));
    expect(await queue.findByTenantIdAndExecutionId("race-1", "r-race")).toMatchObject({
      payload: null,
      erased: true,
    });
  });

  it("an enqueue waits for an erasure still marking the tree, then is refused and writes nothing", async () => {
    const queue = queueOf("instance-1");
    const erasure = await openTransaction(database.url());
    try {
      await erasure.query(
        "INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, erased_at) VALUES ('race-2', 'r-race', now())",
      );
      const enqueued = queue.enqueue(queuedRoot("r-race", { tenantId: "race-2" }));

      expect(await blockedBefore(database.url(), await pidOf(erasure), enqueued)).toBe(true);
      await erasure.query("COMMIT");

      expect(await enqueued).toEqual({ kind: "erased" });
    } finally {
      await erasure.end();
    }
    expect(await queue.findByTenantIdAndExecutionId("race-2", "r-race")).toBeUndefined();
  });

  it("an enqueue leaves no fence row of a tree that never ran, and keeps one that was there", async () => {
    const queue = queueOf("instance-1");
    await sql(
      "INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, owner_id) VALUES ('race-3', 'r-claimed', 'ann')",
    );
    await queue.enqueue(queuedRoot("r-new", { tenantId: "race-3" }));
    await queue.enqueue(queuedRoot("r-claimed", { tenantId: "race-3" }));

    expect(
      await sql(
        "SELECT root_execution_id, owner_id FROM agboss_tree_fences WHERE tenant_id = 'race-3'",
      ),
    ).toEqual([{ root_execution_id: "r-claimed", owner_id: "ann" }]);
  });
});

describe("an owner's erasure and the rows that name no owner", () => {
  it("takes one in a thread the owner holds, and leaves another owner's there and any in a thread it does not hold", async () => {
    const queue = queueOf("instance-1");
    const tenantId = "ownerless";
    await sql(
      `INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, owner_id, thread_id)
       VALUES ('ownerless', 'r-ann', 'ann', 'thread-ann')`,
    );
    const rows = {
      "r-unnamed": { threadId: "thread-ann" },
      "r-empty": { threadId: "thread-ann", ownerId: "" },
      "r-bob": { threadId: "thread-ann", ownerId: "bob" },
      "r-elsewhere": { threadId: "thread-other" },
    };
    for (const [id, fields] of Object.entries(rows))
      await queue.enqueue(queuedRoot(id, { tenantId, ...fields }));

    await queue.eraseData({
      scope: { kind: ErasureKind.Owner, tenantId, ownerId: "ann" },
      keys: () => Promise.resolve({ roots: [], threads: [] }),
    });

    expect(
      await sql(
        `SELECT execution_id FROM agboss_root_execution_queue WHERE tenant_id = 'ownerless' ORDER BY execution_id`,
      ),
    ).toEqual([{ execution_id: "r-bob" }, { execution_id: "r-elsewhere" }]);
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
    // the queue keeps a root under its own id only: another execution of a tree names no row of it
    expect(
      await queue.holdsDataOf({ ...tree, rootExecutionId: "r-none", executionIds: ["r-held"] }),
    ).toBe(false);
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
