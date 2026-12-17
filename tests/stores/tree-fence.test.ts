import { InterruptMode, StoreClock, StoreTimeSource } from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { seconds } from "@agboss/core/units";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { PostgresExecutionLeaseRepository } from "../../src/index.js";
import { onSchema, testDatabase } from "../support/database.js";
import { TestApplicationContext } from "../support/application-context.js";
import { blockedBy } from "../support/held-write.js";
import { connectionTo } from "../support/stores.js";

/**
 * The tree's fence row on a real PostgreSQL (agbossjs/agboss#1336): the marks are on `agboss_tree_fences`, not on the
 * root's lease row, so a pause's fence follows the root lease's token whichever of the two writes comes first — an
 * `Immediate` pause raises it to the token as it is, a lease taken back under the pause inherits it in its own
 * transaction, and the two racing in either order never leave the new token unfenced.
 */
const database = testDatabase();
const tree = (root: string) => ({ tenantId: "acme", rootExecutionId: root });

const leasesOn = (instanceId: string) =>
  new PostgresExecutionLeaseRepository(
    connectionTo(database.url()),
    new StoreClock(StoreTimeSource.Test, new VirtualClock()),
    new TestApplicationContext(instanceId),
  );

const fenceOf = async (root: string) =>
  (
    await onSchema(
      database.url(),
      "SELECT fenced_through_token, is_externally_paused FROM agboss_tree_fences WHERE tenant_id = 'acme' AND root_execution_id = $1",
      [root],
    )
  ).rows[0] as { fenced_through_token: number | null; is_externally_paused: boolean } | undefined;

describe("the fence of a pause follows the root lease's token", () => {
  it("a pause fences the token the root holds; a reclaim under it inherits the fence at the new token", async () => {
    const leases = leasesOn("instance-1");
    const held = await leases.acquire("acme", "fence-1", seconds(60));
    await leases.requestPause(tree("fence-1"), { mode: InterruptMode.Immediate });
    expect((await fenceOf("fence-1"))?.fenced_through_token).toBe(held?.token);

    const reclaimed = held === undefined ? undefined : await leases.reclaim(held, seconds(60));

    expect(reclaimed?.token).toBe((held?.token ?? 0) + 1);
    expect((await fenceOf("fence-1"))?.fenced_through_token).toBe(reclaimed?.token);
  });

  it("an after-step pause fences nothing, and a reclaim does not raise a fence there is none of", async () => {
    const leases = leasesOn("instance-1");
    const held = await leases.acquire("acme", "fence-2", seconds(60));
    await leases.requestPause(tree("fence-2"), { mode: InterruptMode.AfterStep });
    if (held !== undefined) await leases.reclaim(held, seconds(60));

    expect((await fenceOf("fence-2"))?.fenced_through_token).toBeNull();
  });

  it("a pause racing a reclaim, in either order, leaves the reclaimed token fenced", async () => {
    for (let round = 0; round < 10; round += 1) {
      const root = `fence-race-${String(round)}`;
      const leases = leasesOn("instance-1");
      const held = await leases.acquire("acme", root, seconds(60));
      if (held === undefined) throw new Error("the lease was not taken");
      const [, reclaimed] = await Promise.all([
        leasesOn("instance-2").requestPause(tree(root), { mode: InterruptMode.Immediate }),
        leases.reclaim(held, seconds(60)),
      ]);

      expect((await fenceOf(root))?.fenced_through_token).toBeGreaterThanOrEqual(
        reclaimed?.token ?? held.token,
      );
    }
  });

  it("a reclaim waits for a pause still seeding the tree's first fence row, and inherits its fence (no row before either)", async () => {
    const leases = leasesOn("instance-1");
    const held = await leases.acquire("acme", "fence-seed", seconds(60));
    if (held === undefined) throw new Error("the lease was not taken");
    const pause = new pg.Client({ connectionString: database.url() });
    await pause.connect();
    try {
      // the pause as it stands mid-transaction: its seed written, its fence at the token it read, not committed
      await pause.query("BEGIN");
      await pause.query(
        `INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, is_externally_paused, external_pause_mode,
           fenced_through_token) VALUES ('acme', 'fence-seed', true, 'immediate', $1)`,
        [held.token],
      );
      const { rows } = await pause.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      const reclaim = leases.reclaim(held, seconds(60));

      expect(await blockedBy(database.url(), rows[0]?.pid ?? -1, reclaim)).toBe(true);
      await pause.query("COMMIT");
      const reclaimed = await reclaim;

      expect((await fenceOf("fence-seed"))?.fenced_through_token).toBe(reclaimed?.token);
    } finally {
      await pause.end();
    }
  });

  it("a cancel before the first take seeds the fence row only: the first take is token 1, no takeover", async () => {
    const leases = leasesOn("instance-1");
    await leases.requestCancel(tree("fence-3"));

    const taken = await leases.acquire("acme", "fence-3", seconds(60));

    expect(taken?.token).toBe(1);
    expect(taken?.takenOverFrom).toBeUndefined();
    expect(await leases.isCancelRequested(tree("fence-3"))).toBe(true);
  });
});
