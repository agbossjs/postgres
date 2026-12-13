import { HoldReason, StatusTrigger, StoreClock, StoreTimeSource, ThreadStatus } from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { PostgresExecutionLeaseRepository } from "../../src/index.js";
import { TestApplicationContext } from "../support/application-context.js";
import { onSchema, testDatabase } from "../support/database.js";
import { blockedBy } from "../support/held-write.js";
import { connectionTo } from "../support/stores.js";

/**
 * The bound cancel of a held tree (agbossjs/agboss#1552, `app.cancelHeld` and the hold policy's `ttl`): the mark is set
 * only while, under the fence row's lock, the tree is held at exactly the expected epoch with no lift latched — each of
 * the three guards, the tenant and the lock proven by a case that fails without it — and otherwise nothing is written:
 * no seed row, no mark, no history row.
 */
const database = testDatabase();
/** One small pool per test, ended after it: the file's stores share it (agbossjs/agboss#978's connection bound). */
let shared: ReturnType<typeof connectionTo> | undefined;
afterEach(() => {
  shared = undefined;
});
const connection = () => (shared ??= connectionTo(database.url(), 2));
const leasesOn = () =>
  new PostgresExecutionLeaseRepository(
    connection(),
    new StoreClock(StoreTimeSource.Test, new VirtualClock()),
    new TestApplicationContext(),
  );
const sql = async (text: string, values: unknown[] = []): Promise<Record<string, unknown>[]> =>
  (await onSchema(database.url(), text, values)).rows as Record<string, unknown>[];
const tree = (tenantId: string, root = "r1") => ({ tenantId, rootExecutionId: root });
const cancelling = (tenantId: string) => ({
  tenantId,
  threadId: "th",
  toStatus: ThreadStatus.Cancelling,
  trigger: StatusTrigger.Cancel,
  actor: "ops",
});
const bound = (epoch: number) => ({ expectedHoldEpoch: epoch });
const fenceOf = (tenantId: string) =>
  sql(
    "SELECT cancel_requested_at IS NOT NULL AS marked FROM agboss_tree_fences WHERE tenant_id = $1",
    [tenantId],
  );
const transitionsOf = (tenantId: string) =>
  sql("SELECT trigger FROM agboss_thread_status_transitions WHERE tenant_id = $1", [tenantId]);
const held = async (tenantId: string) => {
  const leases = leasesOn();
  return leases.raiseFrameworkHold(tree(tenantId), { reason: HoldReason.NoCompatibleBuild });
};

describe("requestCancel bound to a hold epoch", () => {
  it("marks a tree held at the epoch with no lift: true, its history row once; a repeat is true and writes none", async () => {
    const hold = await held("bc-1");
    const leases = leasesOn();

    expect(
      await leases.requestCancel(tree("bc-1"), cancelling("bc-1"), bound(hold.holdEpoch)),
    ).toBe(true);
    expect(
      await leases.requestCancel(tree("bc-1"), cancelling("bc-1"), bound(hold.holdEpoch)),
    ).toBe(true);

    expect(await fenceOf("bc-1")).toEqual([{ marked: true }]);
    expect(await transitionsOf("bc-1")).toEqual([{ trigger: "cancel" }]);
  });

  it("a tree with no fence row is not held: false, and not even a seed row is written", async () => {
    const leases = leasesOn();

    expect(await leases.requestCancel(tree("bc-2"), cancelling("bc-2"), bound(0))).toBe(false);

    expect(await fenceOf("bc-2")).toEqual([]);
    expect(await transitionsOf("bc-2")).toEqual([]);
  });

  it("a hold cleared at that epoch (the epoch stays) is no hold: false, nothing written", async () => {
    const hold = await held("bc-3");
    await leasesOn().clearFrameworkHold(tree("bc-3"));

    expect(
      await leasesOn().requestCancel(tree("bc-3"), cancelling("bc-3"), bound(hold.holdEpoch)),
    ).toBe(false);

    expect(await fenceOf("bc-3")).toEqual([{ marked: false }]);
    expect(await transitionsOf("bc-3")).toEqual([]);
  });

  it("a hold whose lift is latched: false, nothing written", async () => {
    const hold = await held("bc-4");
    await leasesOn().latchHoldLift(tree("bc-4"));

    expect(
      await leasesOn().requestCancel(tree("bc-4"), cancelling("bc-4"), bound(hold.holdEpoch)),
    ).toBe(false);

    expect(await fenceOf("bc-4")).toEqual([{ marked: false }]);
  });

  it("a hold at another epoch (raised again since): false, nothing written", async () => {
    const first = await held("bc-5");
    await leasesOn().clearFrameworkHold(tree("bc-5"));
    const second = await held("bc-5");

    expect(second.holdEpoch).toBe(first.holdEpoch + 1);
    expect(
      await leasesOn().requestCancel(tree("bc-5"), cancelling("bc-5"), bound(first.holdEpoch)),
    ).toBe(false);
    expect(await fenceOf("bc-5")).toEqual([{ marked: false }]);
    expect(
      await leasesOn().requestCancel(tree("bc-5"), cancelling("bc-5"), bound(second.holdEpoch)),
    ).toBe(true);
  });

  it("the tenant is part of the guard: another tenant's tree held under the same ids is not this one", async () => {
    const hold = await held("bc-6a");

    expect(await leasesOn().requestCancel(tree("bc-6b"), undefined, bound(hold.holdEpoch))).toBe(
      false,
    );
    expect(
      await leasesOn().requestCancel(tree("bc-6a", "r2"), undefined, bound(hold.holdEpoch)),
    ).toBe(false);

    expect(await fenceOf("bc-6a")).toEqual([{ marked: false }]);
    expect(await fenceOf("bc-6b")).toEqual([]);
  });

  it("with no epoch the cancel is unbound: a tree never held is marked, true", async () => {
    expect(await leasesOn().requestCancel(tree("bc-7"))).toBe(true);
    expect(await fenceOf("bc-7")).toEqual([{ marked: true }]);
  });

  it("decided under the row's lock: a lift latched by a transaction in flight is waited for and read — false, no mark", async () => {
    const hold = await held("bc-8");
    const other = new pg.Client({ connectionString: database.url() });
    await other.connect();
    try {
      await other.query("BEGIN");
      await other.query(
        "UPDATE agboss_tree_fences SET lift_at = clock_timestamp() WHERE tenant_id = 'bc-8'",
      );
      const { rows } = await other.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      const cancel = leasesOn().requestCancel(
        tree("bc-8"),
        cancelling("bc-8"),
        bound(hold.holdEpoch),
      );

      expect(await blockedBy(database.url(), rows[0]?.pid ?? -1, cancel)).toBe(true);
      await other.query("COMMIT");

      expect(await cancel).toBe(false);
    } finally {
      await other.end();
    }
    expect(await fenceOf("bc-8")).toEqual([{ marked: false }]);
    expect(await transitionsOf("bc-8")).toEqual([]);
  });
});
