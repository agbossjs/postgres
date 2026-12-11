import {
  ErasureInProgressError,
  ErasureKind,
  ExecutionError,
  StoreClock,
  StoreTimeSource,
} from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { PostgresExecutionLeaseRepository } from "../../src/index.js";
import { assertNotBlocked } from "../../src/stores/erasure/erasure-claim.js";
import { inPoolTransaction } from "../../src/connection/transaction.js";
import { blockedBy } from "../support/erasure-block.js";
import { TestApplicationContext } from "../support/application-context.js";
import { onSchema, testDatabase } from "../support/database.js";
import { connectionTo } from "../support/stores.js";
import { recordedConnection } from "./recorded-pool.js";

/**
 * The claim of an execution id past the erasure state's own cases (agbossjs/agboss#1471, D25): the thread table's owner
 * is the authority on whose thread it is, the tree's fence row keeps the keys of its start and is read by a later claim
 * of a child, an erased tree names the claim it refused, and the write guard `assertNotBlocked` refuses what an open erasure
 * names and nothing else.
 */
const database = testDatabase();

const leasesOn = (connection = connectionTo(database.url())) =>
  new PostgresExecutionLeaseRepository(
    connection,
    new StoreClock(StoreTimeSource.Test, new VirtualClock()),
    new TestApplicationContext("claimer"),
  );
const leases = {
  claimExecutionId: (
    identity: Parameters<PostgresExecutionLeaseRepository["claimExecutionId"]>[0],
  ) => leasesOn().claimExecutionId(identity),
};

const sql = async (text: string, values: unknown[] = []): Promise<Record<string, unknown>[]> =>
  (await onSchema(database.url(), text, values)).rows as Record<string, unknown>[];

const threadOf = (tenantId: string, id: string, owner: string | null) =>
  sql(
    `INSERT INTO agboss_threads (tenant_id, id, workflow, owner, created_at, last_active_at)
     VALUES ($1, $2, 'w', $3, now(), now())`,
    [tenantId, id, owner],
  );
const fencesOf = (tenantId: string) =>
  sql(
    "SELECT root_execution_id, owner_id, thread_id FROM agboss_tree_fences WHERE tenant_id = $1 ORDER BY root_execution_id",
    [tenantId],
  );

describe("whose thread a claim names", () => {
  it("another owner's thread is refused, naming the thread, and the id of the refused claim is not kept", async () => {
    await threadOf("ct-1", "th-ann", "ann");

    const refused = leases.claimExecutionId({
      executionId: "x-bob",
      tenantId: "ct-1",
      ownerId: "bob",
      threadId: "th-ann",
    });

    await expect(refused).rejects.toBeInstanceOf(ExecutionError.ThreadOwnerMismatch);
    await expect(refused).rejects.toThrow('Thread "th-ann" belongs to another owner');
    expect(await sql("SELECT 1 FROM agboss_execution_ids WHERE execution_id = 'x-bob'")).toEqual(
      [],
    );
  });

  it("its own owner, a thread with no owner, a thread of no row, a claim without an owner or without a thread are not refused", async () => {
    await threadOf("ct-2", "th-ann", "ann");
    await threadOf("ct-2", "th-free", null);
    const claim = (executionId: string, ownerId?: string, threadId?: string) =>
      leases.claimExecutionId({
        executionId,
        tenantId: "ct-2",
        ...(ownerId === undefined ? {} : { ownerId }),
        ...(threadId === undefined ? {} : { threadId }),
      });

    expect(await claim("a-own", "ann", "th-ann")).toBe(true);
    expect(await claim("a-free", "bob", "th-free")).toBe(true);
    expect(await claim("a-none", "bob", "th-nobody")).toBe(true);
    expect(await claim("a-no-owner", undefined, "th-ann")).toBe(true);
    expect(await claim("a-no-thread", "bob", undefined)).toBe(true);
  });

  it("the thread of another tenant with the same id is not this tenant's", async () => {
    await threadOf("ct-3", "th-shared", "ann");

    expect(
      await leases.claimExecutionId({
        executionId: "x-3",
        tenantId: "ct-4",
        ownerId: "bob",
        threadId: "th-shared",
      }),
    ).toBe(true);
  });
});

describe("the fence row a claim leaves", () => {
  it("is born by a claim that carries an owner or a thread, with them, and by no claim that carries neither", async () => {
    const claim = (executionId: string, extra: Record<string, string>) =>
      leases.claimExecutionId({ executionId, tenantId: "ct-5", ...extra });

    await claim("only-owner", { ownerId: "ann" });
    await claim("only-thread", { threadId: "th-1" });
    await claim("both", { ownerId: "bob", threadId: "th-2" });
    await claim("neither", {});

    expect(await fencesOf("ct-5")).toEqual([
      { root_execution_id: "both", owner_id: "bob", thread_id: "th-2" },
      { root_execution_id: "only-owner", owner_id: "ann", thread_id: null },
      { root_execution_id: "only-thread", owner_id: null, thread_id: "th-1" },
    ]);
  });

  it("a child's keys go on its root's row where the row has none, and never over the ones it has", async () => {
    await leases.claimExecutionId({ executionId: "root", tenantId: "ct-6", ownerId: "ann" });
    await leases.claimExecutionId({
      executionId: "child",
      rootExecutionId: "root",
      tenantId: "ct-6",
      ownerId: "other",
      threadId: "th-9",
    });

    expect(await fencesOf("ct-6")).toEqual([
      { root_execution_id: "root", owner_id: "ann", thread_id: "th-9" },
    ]);
  });

  it("a child is refused for the owner or the thread its root was started for", async () => {
    await leases.claimExecutionId({
      executionId: "kept-root",
      tenantId: "ct-7",
      ownerId: "ann",
      threadId: "th-root",
    });
    await blockedBy(database.url(), { tenantId: "ct-7", threadId: "th-root" });
    const child = (executionId: string) =>
      leases.claimExecutionId({ executionId, rootExecutionId: "kept-root", tenantId: "ct-7" });

    await expect(child("c-1")).rejects.toBeInstanceOf(ErasureInProgressError);

    await leases.claimExecutionId({
      executionId: "owned-root",
      tenantId: "ct-8",
      ownerId: "ann",
    });
    await blockedBy(database.url(), { tenantId: "ct-8", ownerId: "ann" });
    await expect(
      leases.claimExecutionId({
        executionId: "c-2",
        rootExecutionId: "owned-root",
        tenantId: "ct-8",
      }),
    ).rejects.toBeInstanceOf(ErasureInProgressError);
  });

  it("an erased tree refuses a claim, naming it", async () => {
    await leases.claimExecutionId({ executionId: "gone-root", tenantId: "ct-9", ownerId: "ann" });
    await sql(
      "UPDATE agboss_tree_fences SET erased_at = now() WHERE tenant_id = 'ct-9' AND root_execution_id = 'gone-root'",
    );

    const refused = leases.claimExecutionId({
      executionId: "gone-child",
      rootExecutionId: "gone-root",
      tenantId: "ct-9",
    });

    await expect(refused).rejects.toBeInstanceOf(ExecutionError.Erased);
    await expect(refused).rejects.toThrow(/claimExecutionId/u);
  });
});

describe("assertNotBlocked", () => {
  const check = (start: { tenantId: string; ownerId?: string; threadId?: string }) =>
    inPoolTransaction(connectionTo(database.url()).pool, (client) =>
      assertNotBlocked(client, start),
    );

  it("refuses what an open erasure's keys name, exactly, and nothing else", async () => {
    await blockedBy(database.url(), { tenantId: "ab-1", ownerId: "ann" });
    await blockedBy(database.url(), { tenantId: "ab-1", threadId: "th-1" });
    await blockedBy(database.url(), { tenantId: "ab-2" });

    await expect(check({ tenantId: "ab-1", ownerId: "ann" })).rejects.toBeInstanceOf(
      ErasureInProgressError,
    );
    await expect(check({ tenantId: "ab-1", threadId: "th-1" })).rejects.toBeInstanceOf(
      ErasureInProgressError,
    );
    await expect(check({ tenantId: "ab-2" })).rejects.toBeInstanceOf(ErasureInProgressError);
    await expect(check({ tenantId: "ab-1" })).resolves.toBeUndefined();
    await expect(
      check({ tenantId: "ab-1", ownerId: "bob", threadId: "th-2" }),
    ).resolves.toBeUndefined();
    await expect(
      check({ tenantId: "ab-3", ownerId: "ann", threadId: "th-1" }),
    ).resolves.toBeUndefined();
    expect(ErasureKind.Owner).toBeDefined();
  });
});

describe("what a refused claim says and what a claim reads", () => {
  it("another owner's thread is refused naming the thread in the details, an erased tree naming the claim", async () => {
    await threadOf("ck-1", "th-ann", "ann");
    await leases.claimExecutionId({ executionId: "ck-root", tenantId: "ck-1", ownerId: "ann" });
    await sql(
      "UPDATE agboss_tree_fences SET erased_at = now() WHERE tenant_id = 'ck-1' AND root_execution_id = 'ck-root'",
    );

    await expect(
      leases.claimExecutionId({
        executionId: "ck-x",
        tenantId: "ck-1",
        ownerId: "bob",
        threadId: "th-ann",
      }),
    ).rejects.toMatchObject({ details: { thread: "th-ann" } });
    await expect(
      leases.claimExecutionId({
        executionId: "ck-child",
        rootExecutionId: "ck-root",
        tenantId: "ck-1",
      }),
    ).rejects.toMatchObject({
      details: {
        scopeKey: "claim",
        tenantId: "ck-1",
        leaseExecutionId: "ck-child",
        rootExecutionId: "ck-root",
        token: 0,
        effect: "claimExecutionId",
      },
    });
  });

  it("the thread table is read only when the claim names an owner and a thread", async () => {
    const { connection, sent } = recordedConnection();
    const recorded = new PostgresExecutionLeaseRepository(
      connection,
      new StoreClock(StoreTimeSource.Test, new VirtualClock()),
      new TestApplicationContext("recorded"),
    );
    const threadReads = () => sent.filter(({ sql }) => sql.includes("FROM agboss_threads")).length;

    await recorded.claimExecutionId({ executionId: "a", tenantId: "t", ownerId: "ann" });
    await recorded.claimExecutionId({ executionId: "b", tenantId: "t", threadId: "th" });
    expect(threadReads()).toBe(0);
    await recorded.claimExecutionId({
      executionId: "c",
      tenantId: "t",
      ownerId: "ann",
      threadId: "th",
    });
    expect(threadReads()).toBe(1);
  });
});
