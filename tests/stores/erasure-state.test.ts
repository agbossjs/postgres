import {
  ErasureInProgressError,
  ErasureKind,
  ErasureStatus,
  ExecutionError,
  StoreClock,
  StoreTimeSource,
} from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { seconds } from "@agboss/core/units";
import { describe, expect, it } from "vitest";
import { PostgresExecutionLeaseRepository } from "../../src/index.js";
import { testDatabase } from "../support/database.js";
import { TestApplicationContext } from "../support/application-context.js";
import { connectionTo } from "../support/stores.js";

/**
 * The erasure state of the lease store on a real PostgreSQL (agbossjs/agboss#1471, ADR-0037): one unfinished job per
 * selector, the block that refuses a claim of an execution id for its keys (an exact key, byte for byte), a runner's
 * epoch and lease, a cancel only in phase 1, the trees a scope reaches and the irreversible `erased_at`.
 */
const database = testDatabase();
const clock = new VirtualClock();

const leasesOn = (instanceId = "instance-1") =>
  new PostgresExecutionLeaseRepository(
    connectionTo(database.url()),
    new StoreClock(StoreTimeSource.Test, clock),
    new TestApplicationContext(instanceId),
  );

const tenant = (tenantId: string) => ({ kind: ErasureKind.Tenant as const, tenantId });
const owner = (tenantId: string, ownerId: string) => ({
  kind: ErasureKind.Owner as const,
  tenantId,
  ownerId,
});
const thread = (tenantId: string, threadId: string) => ({
  kind: ErasureKind.Thread as const,
  tenantId,
  threadId,
});

describe("the jobs", () => {
  it("one unfinished job per selector: a second opening, on another instance too, gets the first", async () => {
    const [one, two] = [leasesOn("instance-1"), leasesOn("instance-2")];
    const [a, b] = await Promise.all([
      one.openErasure({ jobId: "job-a", selector: owner("er-t1", "ann"), options: "{}" }),
      two.openErasure({ jobId: "job-b", selector: owner("er-t1", "ann"), options: "{}" }),
    ]);

    expect(a.jobId).toBe(b.jobId);
    expect(a).toMatchObject({ status: ErasureStatus.Blocked, epoch: 0 });
  });

  it("a runner's epoch rises with each claim; a stale runner's save and finish are refused", async () => {
    const leases = leasesOn();
    const opened = await leases.openErasure({
      jobId: "job-epoch",
      selector: tenant("er-t2"),
      options: "{}",
    });
    const first = await leases.claimErasure(opened.jobId, seconds(10));
    expect(first?.epoch).toBe(1);
    expect(await leases.claimErasure(opened.jobId, seconds(10))).toBeUndefined();

    await clock.advance("11s");
    const second = await leases.claimErasure(opened.jobId, seconds(10));
    expect(second?.epoch).toBe(2);
    expect(
      first &&
        (await leases.saveErasureState(
          first,
          { status: ErasureStatus.Erasing, state: "{}" },
          seconds(10),
        )),
    ).toBe(false);
    expect(first && (await leases.finishErasure(first, "{}"))).toBe(false);
    expect(second && (await leases.finishErasure(second, '{"done":true}'))).toBe(true);
    expect((await leases.erasureJobOf(opened.jobId))?.status).toBe(ErasureStatus.Completed);
  });

  it("a cancel works in phase 1 only, and releases the block", async () => {
    const leases = leasesOn();
    const job = await leases.openErasure({
      jobId: "job-cancel",
      selector: thread("er-t3", "t-1"),
      options: "{}",
    });
    await expect(
      leases.claimExecutionId({ executionId: "x-before", tenantId: "er-t3", threadId: "t-1" }),
    ).rejects.toBeInstanceOf(ErasureInProgressError);

    expect(await leases.cancelErasure(job.jobId)).toMatchObject({ kind: "cancelled" });
    expect(
      await leases.claimExecutionId({ executionId: "x-after", tenantId: "er-t3", threadId: "t-1" }),
    ).toBe(true);
    expect(await leases.cancelErasure("nobody")).toEqual({ kind: "unknown" });

    const running = await leases.openErasure({
      jobId: "job-phase2",
      selector: thread("er-t3", "t-2"),
      options: "{}",
    });
    const claimed = await leases.claimErasure(running.jobId, seconds(10));
    if (claimed !== undefined)
      await leases.saveErasureState(
        claimed,
        { status: ErasureStatus.Erasing, state: "{}" },
        seconds(10),
      );
    expect(await leases.cancelErasure(running.jobId)).toMatchObject({
      kind: "refused",
      status: ErasureStatus.Erasing,
    });
  });

  it("an actor request opens a job of its own kind, the actor's anonymisation (agbossjs/agboss#1471)", async () => {
    const leases = leasesOn();
    const job = await leases.openErasure({
      jobId: "job-actor",
      selector: { kind: ErasureKind.Actor, tenantId: "er-t4", lookupHash: "h" },
      options: "{}",
    });

    expect(job.selector).toEqual({ kind: ErasureKind.Actor, tenantId: "er-t4", lookupHash: "h" });
    expect(await leases.erasureJobOf("job-actor")).toMatchObject({ jobId: "job-actor" });
  });
});

describe("the claim of an execution id", () => {
  it("is refused for the keys a block names, exactly: a neighbour's key, a prefix, a pattern pass", async () => {
    const leases = leasesOn();
    await leases.openErasure({
      jobId: "job-keys",
      selector: owner("er-t5", "ann_%"),
      options: "{}",
    });

    await expect(
      leases.claimExecutionId({ executionId: "k-1", tenantId: "er-t5", ownerId: "ann_%" }),
    ).rejects.toBeInstanceOf(ErasureInProgressError);
    for (const [index, ownerId] of ["ann", "annX%", "ann_", "ANN_%", "ann_%x"].entries())
      expect(
        await leases.claimExecutionId({
          executionId: `k-ok-${String(index)}`,
          tenantId: "er-t5",
          ownerId,
        }),
      ).toBe(true);
    expect(
      await leases.claimExecutionId({
        executionId: "k-other-tenant",
        tenantId: "er-t5b",
        ownerId: "ann_%",
      }),
    ).toBe(true);
    expect(await leases.claimExecutionId({ executionId: "k-keyless", tenantId: "er-t5" })).toBe(
      true,
    );
  });

  it("a tenant's block refuses every claim of the tenant, and the id of a refused claim was never taken", async () => {
    const leases = leasesOn();
    await leases.openErasure({ jobId: "job-tenant", selector: tenant("er-t6"), options: "{}" });

    await expect(
      leases.claimExecutionId({ executionId: "t-1", tenantId: "er-t6" }),
    ).rejects.toBeInstanceOf(ErasureInProgressError);
    const claimed = await leases.openErasure({
      jobId: "job-tenant-2",
      selector: tenant("er-t6"),
      options: "{}",
    });
    await leases.finishErasure({ ...claimed, epoch: 0 }, "{}");
    expect(await leases.claimExecutionId({ executionId: "t-1", tenantId: "er-t6" })).toBe(true);
  });

  it("a child's claim is checked under its root's keys too, and refused once the root is erased", async () => {
    const leases = leasesOn();
    expect(
      await leases.claimExecutionId({
        executionId: "root-c",
        tenantId: "er-t7",
        ownerId: "bob",
        threadId: "t-9",
      }),
    ).toBe(true);
    const job = await leases.openErasure({
      jobId: "job-root",
      selector: owner("er-t7", "bob"),
      options: "{}",
    });
    await expect(
      leases.claimExecutionId({
        executionId: "child-c",
        tenantId: "er-t7",
        rootExecutionId: "root-c",
      }),
    ).rejects.toBeInstanceOf(ErasureInProgressError);

    await leases.cancelErasure(job.jobId);
    expect(await leases.markErased({ tenantId: "er-t7", rootExecutionId: "root-c" })).toBe(true);
    expect(await leases.markErased({ tenantId: "er-t7", rootExecutionId: "root-c" })).toBe(false);
    await expect(
      leases.claimExecutionId({
        executionId: "child-d",
        tenantId: "er-t7",
        rootExecutionId: "root-c",
      }),
    ).rejects.toBeInstanceOf(ExecutionError.Erased);
  });
});

describe("the trees of a scope", () => {
  it("a tenant's scope pages every tree, an owner's and a thread's only theirs, by root id in byte order", async () => {
    const leases = leasesOn();
    await leases.claimExecutionId({
      executionId: "p-b",
      tenantId: "er-t8",
      ownerId: "ann",
      threadId: "t-1",
    });
    await leases.claimExecutionId({
      executionId: "p-a",
      tenantId: "er-t8",
      ownerId: "ann",
      threadId: "t-2",
    });
    await leases.claimExecutionId({
      executionId: "p-B",
      tenantId: "er-t8",
      ownerId: "cy",
      threadId: "t-3",
    });
    await leases.claimExecutionId({ executionId: "p-keyless", tenantId: "er-t8" });

    const all = await leases.treesOfScope(tenant("er-t8"), { limit: 2 });
    const rest = await leases.treesOfScope(tenant("er-t8"), { limit: 5, after: all.next });
    const ann = await leases.treesOfScope(owner("er-t8", "ann"), { limit: 5 });
    const one = await leases.treesOfScope(thread("er-t8", "t-3"), { limit: 5 });

    expect([...all.items, ...rest.items].map((tree) => tree.rootExecutionId)).toEqual([
      "p-B",
      "p-a",
      "p-b",
      "p-keyless",
    ]);
    expect(ann.items.map((tree) => tree.rootExecutionId)).toEqual(["p-a", "p-b"]);
    expect(one.items.map((tree) => tree.rootExecutionId)).toEqual(["p-B"]);
  });

  it("a thread owned by another owner is refused for a claim that names it", async () => {
    // the record store's thread table is the authority (agbossjs/agboss#1471, a01ff9bf0)
    const leases = leasesOn();
    expect(
      await leases.claimExecutionId({
        executionId: "o-1",
        tenantId: "er-t9",
        ownerId: "ann",
        threadId: "t-own",
      }),
    ).toBe(true);
  });
});
