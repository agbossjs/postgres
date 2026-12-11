import {
  ErasureKind,
  HoldReason,
  InterruptMode,
  StatusTrigger,
  StoreClock,
  StoreTimeSource,
  ThreadStatus,
} from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { seconds } from "@agboss/core/units";
import { describe, expect, it } from "vitest";
import { PostgresExecutionLeaseRepository } from "../../src/index.js";
import { effectKeyForTesting } from "@agboss/core/testing/contracts";
import type { PoolClient } from "pg";
import { checkNotErased, checkTreeNotErased } from "../../src/stores/cancel-fence.js";
import { holdOfRow } from "../../src/stores/framework-hold.js";
import { inPoolTransaction } from "../../src/connection/transaction.js";
import { TestApplicationContext } from "../support/application-context.js";
import { onSchema, testDatabase } from "../support/database.js";
import { connectionTo } from "../support/stores.js";

/**
 * The edges of the framework hold and of the history rows it writes (agbossjs/agboss#1458, #1471): the hold a row carries,
 * its raise and clear writing the thread's status once, a page of held trees ending where the limit does, the status row's
 * actor and its ids, and the refusal of a write on an erased tree.
 */
const database = testDatabase();
const connection = () => connectionTo(database.url());
const leasesOn = (conn = connection()) =>
  new PostgresExecutionLeaseRepository(
    conn,
    new StoreClock(StoreTimeSource.Test, new VirtualClock()),
    new TestApplicationContext(),
  );
const sql = async (text: string, values: unknown[] = []): Promise<Record<string, unknown>[]> =>
  (await onSchema(database.url(), text, values)).rows as Record<string, unknown>[];
const tree = (tenantId: string, root: string) => ({ tenantId, rootExecutionId: root });
const transitionsOf = (tenantId: string) =>
  sql(
    "SELECT seq, to_status, trigger, actor, actor_ids FROM agboss_thread_status_transitions WHERE tenant_id = $1 ORDER BY thread_id, seq",
    [tenantId],
  );

describe("holdOfRow", () => {
  const row = {
    hold_reason: HoldReason.NoCompatibleBuild,
    hold_build: "b-1",
    held_ms: 5,
    lift_ms: 9,
    hold_epoch: 2,
  };

  it("a row with a reason and a time is a hold, its build named only when it has one", () => {
    expect(holdOfRow(row)).toEqual({
      reason: HoldReason.NoCompatibleBuild,
      heldByBuildId: "b-1",
      heldAt: 5,
      liftAt: 9,
      holdEpoch: 2,
    });
    expect(holdOfRow({ ...row, hold_build: null })).toEqual({
      reason: HoldReason.NoCompatibleBuild,
      heldAt: 5,
      liftAt: 9,
      holdEpoch: 2,
    });
  });

  it("a row lacking either its reason or its time is no hold", () => {
    expect(holdOfRow({ ...row, hold_reason: null })).toBeUndefined();
    expect(holdOfRow({ ...row, held_ms: null })).toBeUndefined();
    expect(holdOfRow({ ...row, hold_reason: null, held_ms: null })).toBeUndefined();
  });
});

describe("a hold and the thread's status", () => {
  const status = (
    tenantId: string,
    thread: string,
    toStatus: ThreadStatus,
    trigger: StatusTrigger,
  ) => ({
    tenantId,
    threadId: thread,
    toStatus,
    trigger,
    actor: "ann",
  });

  it("a raise writes its transition once, a raise on a held tree none, a clear writes its own once and a clear of nothing none", async () => {
    const leases = leasesOn();
    const held = tree("fh-1", "r1");
    const hold = (reason: HoldReason) => ({ reason });

    await leases.raiseFrameworkHold(
      held,
      hold(HoldReason.NoCompatibleBuild),
      status("fh-1", "th", ThreadStatus.Running, StatusTrigger.Start),
    );
    await leases.raiseFrameworkHold(
      held,
      hold(HoldReason.NoCompatibleBuild),
      status("fh-1", "th", ThreadStatus.Held, StatusTrigger.Hold),
    );
    await leases.clearFrameworkHold(
      held,
      status("fh-1", "th", ThreadStatus.Paused, StatusTrigger.LiftHold),
    );
    await leases.clearFrameworkHold(
      held,
      status("fh-1", "th", ThreadStatus.Finished, StatusTrigger.Finish),
    );
    await leases.clearFrameworkHold(
      tree("fh-1", "never"),
      status("fh-1", "th2", ThreadStatus.Running, StatusTrigger.Start),
    );

    expect(
      (await transitionsOf("fh-1")).map((one) => [one.seq, one.to_status, one.trigger]),
    ).toEqual([
      [1, "running", "start"],
      [2, "paused", "lift-hold"],
    ]);
    expect(
      await sql(
        "SELECT hold_reason FROM agboss_tree_fences WHERE tenant_id = 'fh-1' AND root_execution_id = 'r1'",
      ),
    ).toEqual([{ hold_reason: null }]);
  });

  it("a hold cleared with no transition writes none, and a transition with an actor keeps it and its ids, one without keeps none", async () => {
    const leases = leasesOn();
    await leases.raiseFrameworkHold(tree("fh-2", "r1"), { reason: HoldReason.NoCompatibleBuild });
    await leases.clearFrameworkHold(tree("fh-2", "r1"));
    await leases.raiseFrameworkHold(
      tree("fh-2", "r2"),
      { reason: HoldReason.NoCompatibleBuild },
      status("fh-2", "th-a", ThreadStatus.Running, StatusTrigger.Start),
    );
    await leases.raiseFrameworkHold(
      tree("fh-2", "r3"),
      { reason: HoldReason.NoCompatibleBuild },
      {
        tenantId: "fh-2",
        threadId: "th-b",
        toStatus: ThreadStatus.Running,
        trigger: StatusTrigger.Start,
      },
    );

    expect(
      (await transitionsOf("fh-2")).map((one) => [one.to_status, one.actor, one.actor_ids]),
    ).toEqual([
      ["running", "ann", ["ann"]],
      ["running", null, []],
    ]);
  });
});

describe("a page of held trees", () => {
  it("names the next page only when more are held than the limit, and sends no limit's worth of trees twice", async () => {
    const leases = leasesOn();
    for (const root of ["p1", "p2", "p3"])
      await leases.raiseFrameworkHold(tree("fh-3", root), { reason: HoldReason.NoCompatibleBuild });

    const exact = await leases.listFrameworkHolds({ tenantId: "fh-3", limit: 3 });
    const short = await leases.listFrameworkHolds({ tenantId: "fh-3", limit: 4 });
    const first = await leases.listFrameworkHolds({ tenantId: "fh-3", limit: 2 });

    expect(exact.items).toHaveLength(3);
    expect(exact).not.toHaveProperty("next");
    expect(short.items).toHaveLength(3);
    expect(short).not.toHaveProperty("next");
    expect(first.items.map((one) => one.rootExecutionId)).toEqual(["p1", "p2"]);
    expect(first.next).toBeDefined();
  });
});

describe("a write on an erased tree", () => {
  it("is refused with the tree's keys, its token 0 and the writer's name", async () => {
    await leasesOn().raiseFrameworkHold(tree("fh-4", "gone"), {
      reason: HoldReason.NoCompatibleBuild,
    });
    await sql("UPDATE agboss_tree_fences SET erased_at = now() WHERE tenant_id = 'fh-4'");

    const refused = inPoolTransaction(connection().pool, (client) =>
      checkTreeNotErased(client, tree("fh-4", "gone"), "someWrite"),
    );

    await expect(refused).rejects.toMatchObject({
      message: expect.stringContaining("someWrite") as string,
    });
    await expect(refused).rejects.toMatchObject({
      details: {
        scopeKey: "write",
        tenantId: "fh-4",
        leaseExecutionId: "gone",
        rootExecutionId: "gone",
        token: 0,
        effect: "someWrite",
      },
    });
    expect(ErasureKind.Tenant).toBeDefined();
  });
});

describe("the marks of a tree that is not held", () => {
  it("name no hold at all, not even an absent one", async () => {
    const leases = leasesOn();
    await leases.acquire("fh-5", "plain", seconds(60));
    await leases.requestPause(tree("fh-5", "plain"), { mode: InterruptMode.AfterStep });

    expect(Object.keys(await leases.pauseOf(tree("fh-5", "plain")))).toEqual(["pause"]);
    await leases.raiseFrameworkHold(tree("fh-5", "plain"), {
      reason: HoldReason.NoCompatibleBuild,
    });
    expect(Object.keys(await leases.pauseOf(tree("fh-5", "plain")))).toContain("hold");
  });
});

describe("held trees by the page, and a write on an erased tree by its effect key", () => {
  it("the cursor of a page is its last tree whatever the page's size, and a page of none names none", async () => {
    const leases = leasesOn();
    for (const root of ["q1", "q2", "q3", "q4"])
      await leases.raiseFrameworkHold(tree("fh-6", root), { reason: HoldReason.NoCompatibleBuild });

    const first = await leases.listFrameworkHolds({ tenantId: "fh-6", limit: 3 });
    const second = await leases.listFrameworkHolds({
      tenantId: "fh-6",
      limit: 3,
      after: first.next,
    });

    expect(first.items.map((one) => one.rootExecutionId)).toEqual(["q1", "q2", "q3"]);
    expect(second.items.map((one) => one.rootExecutionId)).toEqual(["q4"]);
    expect(await leases.listFrameworkHolds({ tenantId: "fh-6", limit: 0 })).toEqual({ items: [] });
  });

  it("checkNotErased refuses an erased tree with the key's own names, and lets a live one by", async () => {
    const live = effectKeyForTesting(BASE, {
      scopeKey: "fh-7:r1",
      tenantId: "fh-7",
      leaseExecutionId: "r1",
    });
    await leasesOn().acquire("fh-7", "r1", seconds(60));
    const check = (client: PoolClient) => checkNotErased(client, live);
    await expect(inPoolTransaction(connection().pool, check)).resolves.toBeUndefined();
    await sql("UPDATE agboss_tree_fences SET erased_at = now() WHERE tenant_id = 'fh-7'");

    const refused = inPoolTransaction(connection().pool, check);

    await expect(refused).rejects.toMatchObject({
      details: {
        tenantId: "fh-7",
        leaseExecutionId: "r1",
        rootExecutionId: "r1",
        effect: BASE.name,
      },
    });
  });
});

const BASE = {
  scopeKey: "default:run-1",
  tenantId: "default",
  leaseExecutionId: "run-1",
  token: 1,
  idempotencyKey: "run-1:charge:1",
  name: "charge",
};
