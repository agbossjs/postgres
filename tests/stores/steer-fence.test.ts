import {
  ErasureInProgressError,
  ErasureKind,
  ExecutionError,
  HoldReason,
  InterruptMode,
  StatusTrigger,
  StoreClock,
  StoreTimeSource,
  ThreadStatus,
  type SteerRecording,
} from "@agboss/core";
import { StoreError } from "@agboss/core/stores";
import { VirtualClock } from "@agboss/core/testing";
import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { PostgresExecutionLeaseRepository } from "../../src/index.js";
import { TestApplicationContext } from "../support/application-context.js";
import { onSchema, testDatabase } from "../support/database.js";
import { blockedBy } from "../support/held-write.js";
import { connectionTo } from "../support/stores.js";

/**
 * An operator's pending directive on PostgreSQL (agbossjs/agboss#1529) beyond the published cases: the fence row's lock
 * that orders a steer with a cancel and with phase 2 of an erasure, the tenant in every statement, the status-history row
 * a steer writes (the thread's status kept, the actor indexed), the column read back canonical-only and NUL-safe, and
 * `markErased` clearing a directive on a row already erased.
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
const recordingOf = (tenantId: string, steerId: string, text = "be brief"): SteerRecording => ({
  steer: { steerId, maskedInstruction: text, createdAt: "2026-12-13T10:00:00.000Z" },
  ownerId: "owner-1",
  transition: { tenantId, threadId: "thread-1", actor: "ops-lead", reason: `steer ${steerId}` },
});
const steerColumnOf = (tenantId: string) =>
  sql("SELECT pending_steer FROM agboss_tree_fences WHERE tenant_id = $1", [tenantId]);

/** `statement` run in a transaction left open on another connection; the steer started meanwhile waits for it. */
async function steerWaitingFor(
  statement: string,
  steer: () => Promise<unknown>,
): Promise<PromiseSettledResult<unknown>> {
  const other = new pg.Client({ connectionString: database.url() });
  await other.connect();
  try {
    await other.query("BEGIN");
    await other.query(statement);
    const { rows } = await other.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    const call = steer();
    const settled = Promise.allSettled([call]).then(([one]) => one);
    expect(await blockedBy(database.url(), rows[0]?.pid ?? -1, settled)).toBe(true);
    await other.query("COMMIT");
    return await settled;
  } finally {
    await other.end();
  }
}

describe("a steer and the fence row's lock", () => {
  it("a steer waits for phase 2 of an erasure in flight and reads it: ExecutionError.Erased, no directive on the erased row", async () => {
    await sql(
      "INSERT INTO agboss_tree_fences (tenant_id, root_execution_id) VALUES ('sf-1', 'r1')",
    );

    const settled = await steerWaitingFor(
      "UPDATE agboss_tree_fences SET erased_at = clock_timestamp() WHERE tenant_id = 'sf-1'",
      () => leasesOn().recordSteer(tree("sf-1"), recordingOf("sf-1", "s-1")),
    );

    expect(settled.status === "rejected" && settled.reason).toBeInstanceOf(ExecutionError.Erased);
    expect(await steerColumnOf("sf-1")).toEqual([{ pending_steer: null }]);
  });

  it("a steer waits for a cancel in flight and reads it: ExecutionError.AlreadyTerminal, nothing written", async () => {
    await sql(
      "INSERT INTO agboss_tree_fences (tenant_id, root_execution_id) VALUES ('sf-2', 'r1')",
    );

    const settled = await steerWaitingFor(
      "UPDATE agboss_tree_fences SET cancel_requested_at = clock_timestamp() WHERE tenant_id = 'sf-2'",
      () => leasesOn().recordSteer(tree("sf-2"), recordingOf("sf-2", "s-1")),
    );

    expect(settled.status === "rejected" && settled.reason).toBeInstanceOf(
      ExecutionError.AlreadyTerminal,
    );
    expect(await steerColumnOf("sf-2")).toEqual([{ pending_steer: null }]);
    expect(
      await sql("SELECT 1 FROM agboss_thread_status_transitions WHERE tenant_id = 'sf-2'"),
    ).toEqual([]);
  });

  it("a claim waits for a clear in flight and reads it: nothing claimed, nothing written back", async () => {
    const leases = leasesOn();
    await leases.recordSteer(tree("sf-3"), recordingOf("sf-3", "s-1"));

    const settled = await steerWaitingFor(
      "UPDATE agboss_tree_fences SET pending_steer = NULL WHERE tenant_id = 'sf-3'",
      () => leasesOn().claimSteer(tree("sf-3"), "s-1", "call-a"),
    );

    expect(settled).toEqual({ status: "fulfilled", value: undefined });
    expect(await steerColumnOf("sf-3")).toEqual([{ pending_steer: null }]);
  });

  it("a clear waits for a claim in flight and clears the claimed directive it reads", async () => {
    const leases = leasesOn();
    await leases.recordSteer(tree("sf-4"), recordingOf("sf-4", "s-1"));

    const settled = await steerWaitingFor(
      `UPDATE agboss_tree_fences SET pending_steer = pending_steer || '{"claimKey": "call-a"}'::jsonb
       WHERE tenant_id = 'sf-4'`,
      () => leasesOn().clearSteer(tree("sf-4"), "s-1"),
    );

    expect(settled).toEqual({
      status: "fulfilled",
      value: { ...recordingOf("sf-4", "s-1").steer, claimKey: "call-a" },
    });
  });
});

describe("a steer's rows", () => {
  it("the tenant is in every statement: a tree of another tenant under the same ids is neither steered, claimed, cleared nor refused by this one", async () => {
    const leases = leasesOn();
    await leases.recordSteer(tree("sf-5a"), recordingOf("sf-5a", "s-1"));
    await leases.requestCancel(tree("sf-5b"));

    await leases.recordSteer(tree("sf-5c"), recordingOf("sf-5c", "s-1"));
    expect(await leases.claimSteer(tree("sf-5b"), "s-1", "call-a")).toBeUndefined();
    expect(await leases.clearSteer(tree("sf-5b"), "s-1")).toBeUndefined();

    expect((await leases.pendingSteerOf(tree("sf-5a")))?.claimKey).toBeUndefined();
    expect((await leases.pendingSteerOf(tree("sf-5c")))?.steerId).toBe("s-1");
    expect(await leases.pendingSteerOf(tree("sf-5b"))).toBeUndefined();
    expect(await leases.pendingSteerOf(tree("sf-5a", "r2"))).toBeUndefined();
  });

  it("a steer writes one status row: the thread's last status kept, the trigger steer, its actor indexed", async () => {
    const leases = leasesOn();
    await leases.requestPause(
      tree("sf-6"),
      { mode: InterruptMode.AfterStep },
      {
        tenantId: "sf-6",
        threadId: "thread-1",
        toStatus: ThreadStatus.Paused,
        trigger: StatusTrigger.Pause,
      },
    );

    await leases.recordSteer(tree("sf-6"), recordingOf("sf-6", "s-1"));
    await leases.recordSteer(tree("sf-6"), recordingOf("sf-6", "s-2"));

    expect(
      await sql(
        "SELECT seq, to_status, trigger, actor, reason, actor_ids FROM agboss_thread_status_transitions WHERE tenant_id = 'sf-6' ORDER BY seq",
      ),
    ).toEqual([
      { seq: 1, to_status: "paused", trigger: "pause", actor: null, reason: null, actor_ids: [] },
      ...[2, 3].map((seq) => ({
        seq,
        to_status: "paused",
        trigger: "steer",
        actor: "ops-lead",
        reason: `steer s-${String(seq - 1)}`,
        actor_ids: ["ops-lead"],
      })),
    ]);
  });

  it("a thread with no status yet is running for its steer's row", async () => {
    await leasesOn().recordSteer(tree("sf-7"), recordingOf("sf-7", "s-1"));

    expect(
      await sql(
        "SELECT to_status, from_status FROM agboss_thread_status_transitions WHERE tenant_id = 'sf-7'",
      ),
    ).toEqual([{ to_status: "running", from_status: null }]);
  });

  it("an instruction holding U+0000 and the escape character is kept and read back as given", async () => {
    const text = "a\u0000bc";
    const leases = leasesOn();
    await leases.recordSteer(tree("sf-8"), recordingOf("sf-8", "s-1", text));

    expect((await leasesOn().pendingSteerOf(tree("sf-8")))?.maskedInstruction).toBe(text);
    expect((await leases.clearSteer(tree("sf-8"), "s-1"))?.maskedInstruction).toBe(text);
  });

  it("a column this version did not write is StoreError.UnreadableRecord naming the tree, never half-read", async () => {
    await sql(
      `INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, pending_steer)
       VALUES ('sf-9', 'r1', '{"steerId": "s-1", "maskedInstruction": "x", "createdAt": "t", "actor": "ops"}')`,
    );

    const refusal = await leasesOn()
      .pendingSteerOf(tree("sf-9"))
      .catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(StoreError.UnreadableRecord);
    expect(String(refusal)).toContain("sf-9");
    expect(String(refusal)).toContain("pending steer");
  });

  it("markErased clears a directive left on a row already erased (and an erased row with nothing to clear is not rewritten)", async () => {
    await sql(
      `INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, erased_at, pending_steer)
       VALUES ('sf-10', 'r1', clock_timestamp(), '{"steerId": "s-1", "maskedInstruction": "x", "createdAt": "t"}')`,
    );

    expect(await leasesOn().markErased(tree("sf-10"))).toBe(false);

    expect(await steerColumnOf("sf-10")).toEqual([{ pending_steer: null }]);
  });

  it("a clear leaves the column SQL NULL, never a JSON null", async () => {
    const leases = leasesOn();
    await leases.recordSteer(tree("sf-11"), recordingOf("sf-11", "s-1"));
    await leases.clearSteer(tree("sf-11"), "s-1");

    expect(
      await sql(
        "SELECT pending_steer IS NULL AS cleared FROM agboss_tree_fences WHERE tenant_id = 'sf-11'",
      ),
    ).toEqual([{ cleared: true }]);
  });
});

type ErasureSelector =
  | { readonly kind: ErasureKind.Owner; readonly ownerId: string }
  | { readonly kind: ErasureKind.Thread; readonly threadId: string };

describe("a steer's refusals", () => {
  it("an erasure blocking the owner the steer names refuses it, nothing written; the row's own keys are kept", async () => {
    const leases = leasesOn();
    await leases.recordSteer(tree("sf-12", "r0"), recordingOf("sf-12", "s-0"));
    expect(
      await sql("SELECT owner_id, thread_id FROM agboss_tree_fences WHERE tenant_id = 'sf-12'"),
    ).toEqual([{ owner_id: "owner-1", thread_id: "thread-1" }]);
    await leases.recordSteer(tree("sf-12", "r0"), {
      ...recordingOf("sf-12", "s-1"),
      ownerId: "owner-2",
      transition: {
        tenantId: "sf-12",
        threadId: "thread-2",
        actor: "ops-lead",
        reason: "steer s-1",
      },
    });
    expect(
      await sql("SELECT owner_id, thread_id FROM agboss_tree_fences WHERE tenant_id = 'sf-12'"),
    ).toEqual([{ owner_id: "owner-1", thread_id: "thread-1" }]);
    await leases.openErasure({
      jobId: "job-sf-12",
      selector: { kind: ErasureKind.Owner, tenantId: "sf-12", ownerId: "owner-9" },
      options: "{}",
    });

    await expect(
      leases.recordSteer(tree("sf-12", "r1"), {
        ...recordingOf("sf-12", "s-2"),
        ownerId: "owner-9",
      }),
    ).rejects.toBeInstanceOf(ErasureInProgressError);
    expect(await leases.pendingSteerOf(tree("sf-12", "r1"))).toBeUndefined();
  });

  it("each refusal says what it is: erased (naming recordSteer), being cancelled, being stopped, held", async () => {
    const leases = leasesOn();
    const refusalOf = (root: string) =>
      leases
        .recordSteer(tree("sf-13", root), recordingOf("sf-13", "s-1"))
        .catch((error: unknown) => error);
    await leases.markErased(tree("sf-13", "erased"));
    await leases.requestCancel(tree("sf-13", "cancelled"));
    await leases.requestStop(tree("sf-13", "stopped"), InterruptMode.AfterStep);
    await leases.raiseFrameworkHold(tree("sf-13", "held"), {
      reason: HoldReason.NoCompatibleBuild,
    });

    expect(await refusalOf("erased")).toMatchObject({
      details: {
        scopeKey: "steer",
        tenantId: "sf-13",
        leaseExecutionId: "erased",
        rootExecutionId: "erased",
        token: 0,
        effect: "recordSteer",
      },
    });
    expect(String(await refusalOf("cancelled"))).toContain(
      "the execution is being cancelled: it takes no directive",
    );
    expect(String(await refusalOf("stopped"))).toContain(
      "the execution is being stopped: it takes no directive",
    );
    expect(String(await refusalOf("held"))).toContain(
      "the execution is held by the framework: lift the hold before steering it",
    );
  });

  it("an erasure blocks a steer by the owner or thread it names, and by the owner or thread its row keeps", async () => {
    const leases = leasesOn();
    // the rows keep owner-1 / thread-1 (the recording's keys); each case erases one key in its own tenant
    const cases: readonly (readonly [string, ErasureSelector, Partial<SteerRecording>])[] = [
      ["sf-14a", { kind: ErasureKind.Owner, ownerId: "owner-1" }, { ownerId: "owner-x" }],
      ["sf-14b", { kind: ErasureKind.Thread, threadId: "thread-1" }, { ownerId: "owner-x" }],
      ["sf-14c", { kind: ErasureKind.Thread, threadId: "thread-z" }, {}],
    ];
    for (const [tenant, selector, fields] of cases) {
      await leases.recordSteer(tree(tenant), recordingOf(tenant, "s-0"));
      await leases.openErasure({
        jobId: `job-${tenant}`,
        selector: { ...selector, tenantId: tenant },
        options: "{}",
      });
      const recording = recordingOf(tenant, "s-1");
      // sf-14b names another thread, so only the row's own thread blocks it; sf-14c names the erased one
      const thread =
        tenant === "sf-14a" ? "thread-1" : tenant === "sf-14b" ? "thread-y" : "thread-z";
      const given = {
        ...recording,
        ...fields,
        transition: { ...recording.transition, threadId: thread },
      };

      await expect(leases.recordSteer(tree(tenant), given)).rejects.toBeInstanceOf(
        ErasureInProgressError,
      );
      expect((await leases.pendingSteerOf(tree(tenant)))?.steerId).toBe("s-0");
    }
  });
});
