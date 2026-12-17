import {
  ExecutionError,
  HoldReason,
  InterruptMode,
  StatusTrigger,
  StoreClock,
  StoreTimeSource,
  ThreadStatus,
} from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { PostgresExecutionLeaseRepository } from "../../src/index.js";
import { TestApplicationContext } from "../support/application-context.js";
import { onSchema, testDatabase } from "../support/database.js";
import { blockedBy } from "../support/held-write.js";
import { connectionTo } from "../support/stores.js";

/**
 * The tombstone of an erased tree on PostgreSQL (agbossjs/agboss#1604, #1471 decision 25) beyond the published cases: each of
 * the eight writes of a tree's marks waits for a `markErased` in flight on the fence row's lock and is then refused with
 * `ExecutionError.Erased` naming its writer, nothing written — no mark, no reason, no history row; a pause in flight is
 * waited for by `markErased`, which clears what it wrote; and `markErased` clears a hold left on a row already erased.
 */
const database = testDatabase();
let shared: ReturnType<typeof connectionTo> | undefined;
afterEach(() => {
  shared = undefined;
});
const leasesOn = () =>
  new PostgresExecutionLeaseRepository(
    (shared ??= connectionTo(database.url(), 2)),
    new StoreClock(StoreTimeSource.Test, new VirtualClock()),
    new TestApplicationContext(),
  );
const sql = async (text: string, values: unknown[] = []): Promise<Record<string, unknown>[]> =>
  (await onSchema(database.url(), text, values)).rows as Record<string, unknown>[];
const tree = (tenantId: string) => ({ tenantId, rootExecutionId: "r1" });
const transition = (tenantId: string) => ({
  tenantId,
  threadId: "th",
  toStatus: ThreadStatus.Paused,
  trigger: StatusTrigger.Pause,
  actor: "ops",
});

/** The eight writers, each with the call that writes a tree's marks. */
const WRITERS: readonly (readonly [
  string,
  (leases: PostgresExecutionLeaseRepository, tenant: string) => Promise<unknown>,
])[] = [
  [
    "requestPause",
    (l, t) =>
      l.requestPause(
        tree(t),
        { mode: InterruptMode.Immediate, reason: "card 4242" },
        transition(t),
      ),
  ],
  ["requestCancel", (l, t) => l.requestCancel(tree(t), transition(t))],
  ["requestCancel", (l, t) => l.requestCancel(tree(t), transition(t), { expectedHoldEpoch: 1 })],
  ["requestStop", (l, t) => l.requestStop(tree(t), InterruptMode.Immediate, transition(t))],
  ["unpause", (l, t) => l.unpause(tree(t), transition(t))],
  [
    "raiseFrameworkHold",
    (l, t) =>
      l.raiseFrameworkHold(tree(t), { reason: HoldReason.NoCompatibleBuild }, transition(t)),
  ],
  ["latchHoldLift", (l, t) => l.latchHoldLift(tree(t))],
  ["clearFrameworkHold", (l, t) => l.clearFrameworkHold(tree(t), transition(t))],
  ["clearSteer", (l, t) => l.clearSteer(tree(t), "s-1")],
];

const rowOf = async (tenantId: string) =>
  sql(
    `SELECT cancel_requested_at IS NULL AS no_cancel, stop_mode, is_externally_paused, external_pause_reason,
       hold_reason, held_at IS NULL AS no_held_at, lift_at IS NULL AS no_lift, pending_steer
     FROM agboss_tree_fences WHERE tenant_id = $1`,
    [tenantId],
  );

describe("an erased tree's marks on PostgreSQL", () => {
  it("each of the eight writes waits for a markErased in flight on the row's lock, then is refused naming its writer, nothing written", async () => {
    for (const [at, [writer, write]] of WRITERS.entries()) {
      const tenant = `em-${String(at)}`;
      await sql("INSERT INTO agboss_tree_fences (tenant_id, root_execution_id) VALUES ($1, 'r1')", [
        tenant,
      ]);
      const erasure = new pg.Client({ connectionString: database.url() });
      await erasure.connect();
      try {
        await erasure.query("BEGIN");
        await erasure.query(
          "UPDATE agboss_tree_fences SET erased_at = clock_timestamp() WHERE tenant_id = $1",
          [tenant],
        );
        const { rows } = await erasure.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
        const late = write(leasesOn(), tenant).catch((error: unknown) => error);

        expect({
          writer,
          waited: await blockedBy(database.url(), rows[0]?.pid ?? -1, late),
        }).toEqual({
          writer,
          waited: true,
        });
        await erasure.query("COMMIT");
        const refusal = await late;

        expect(refusal).toBeInstanceOf(ExecutionError.Erased);
        expect(refusal).toMatchObject({
          details: { scopeKey: "write", tenantId: tenant, effect: writer },
        });
        expect(String(refusal)).not.toContain("card 4242");
      } finally {
        await erasure.end();
      }
      expect(await rowOf(tenant)).toEqual([
        {
          no_cancel: true,
          stop_mode: null,
          is_externally_paused: false,
          external_pause_reason: null,
          hold_reason: null,
          no_held_at: true,
          no_lift: true,
          pending_steer: null,
        },
      ]);
      expect(
        await sql("SELECT 1 FROM agboss_thread_status_transitions WHERE tenant_id = $1", [tenant]),
      ).toEqual([]);
    }
  });

  it("a markErased waits for a pause in flight and clears its reason, its hold too; the epoch and the fence stay", async () => {
    const leases = leasesOn();
    await leases.raiseFrameworkHold(tree("em-p"), { reason: HoldReason.NoCompatibleBuild });
    const pause = new pg.Client({ connectionString: database.url() });
    await pause.connect();
    try {
      await pause.query("BEGIN");
      await pause.query(
        `UPDATE agboss_tree_fences SET is_externally_paused = true, external_pause_reason = 'card 4242',
           external_pause_mode = 'immediate', fenced_through_token = 7 WHERE tenant_id = 'em-p'`,
      );
      const { rows } = await pause.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      const erased = leasesOn().markErased(tree("em-p"));

      expect(await blockedBy(database.url(), rows[0]?.pid ?? -1, erased)).toBe(true);
      await pause.query("COMMIT");
      expect(await erased).toBe(true);
    } finally {
      await pause.end();
    }
    expect(
      await sql(
        `SELECT external_pause_reason, hold_reason, hold_build, held_at, lift_at, hold_epoch, fenced_through_token
         FROM agboss_tree_fences WHERE tenant_id = 'em-p'`,
      ),
    ).toEqual([
      {
        external_pause_reason: null,
        hold_reason: null,
        hold_build: null,
        held_at: null,
        lift_at: null,
        hold_epoch: 1,
        fenced_through_token: 7,
      },
    ]);
  });

  it("markErased clears a hold left on a row already erased (a repeat still clears it); an erased row with nothing left is not rewritten", async () => {
    await sql(
      `INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, erased_at, hold_reason, hold_build, held_at,
         lift_at, hold_epoch) VALUES ('em-h', 'r1', clock_timestamp(), 'no-compatible-build', 'b-1',
         clock_timestamp(), clock_timestamp(), 2)`,
    );

    expect(await leasesOn().markErased(tree("em-h"))).toBe(false);
    const [before] = await sql(
      "SELECT xmin::text AS version FROM agboss_tree_fences WHERE tenant_id = 'em-h'",
    );
    expect(await leasesOn().markErased(tree("em-h"))).toBe(false);

    expect(
      await sql(
        "SELECT hold_reason, hold_build, held_at, lift_at, hold_epoch, xmin::text AS version FROM agboss_tree_fences WHERE tenant_id = 'em-h'",
      ),
    ).toEqual([
      {
        hold_reason: null,
        hold_build: null,
        held_at: null,
        lift_at: null,
        hold_epoch: 2,
        version: before?.version,
      },
    ]);
  });
});
