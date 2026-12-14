import {
  ExecutionHistoryStatus,
  ExecutionSteerStatus,
  type ExecutionSteerEntry,
} from "@agboss/core";
import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { PostgresExecutionHistoryRepository } from "../../src/index.js";
import { steersMerged } from "../../src/stores/history/history-steers.js";
import { onSchema, testDatabase } from "../support/database.js";
import { blockedBy } from "../support/held-write.js";
import { recordOf } from "../support/history-records.js";
import { connectionTo } from "../support/stores.js";

/**
 * An execution's directives in its history row on PostgreSQL (agbossjs/agboss#1529) beyond the published cases: a save
 * keeps the row's directives AND the ids of their actors in the GIN-indexed `actor_ids` (an anonymisation finds the row by
 * them after a save that did not carry them), a merge under the row's lock, the tenant in its statements, NUL-safe ids,
 * and the merge's rule itself.
 */
const database = testDatabase();
/** One small pool per test, ended after it: the file's stores share it (agbossjs/agboss#978's connection bound). */
let shared: ReturnType<typeof connectionTo> | undefined;
afterEach(() => {
  shared = undefined;
});
const connection = () => (shared ??= connectionTo(database.url(), 2));
const historyOn = () => new PostgresExecutionHistoryRepository(connection());
const sql = async (text: string, values: unknown[] = []): Promise<Record<string, unknown>[]> =>
  (await onSchema(database.url(), text, values)).rows as Record<string, unknown>[];
const steer = (
  steerId: string,
  fields: Partial<ExecutionSteerEntry> = {},
): ExecutionSteerEntry => ({
  steerId,
  status: ExecutionSteerStatus.Pending,
  actor: { id: "ann", orgId: "org-1" },
  createdAt: "2026-01-05T09:00:01.000Z",
  ...fields,
});
const actorIdsOf = async (tenantId: string, executionId: string) =>
  (
    await sql(
      "SELECT actor_ids FROM agboss_execution_history WHERE tenant_id = $1 AND execution_id = $2",
      [tenantId, executionId],
    )
  ).map((row) => row.actor_ids);

describe("a save and the row's directives", () => {
  it("a save that carries no directives keeps the row's, and the ids of their actors stay in actor_ids beside the record's own", async () => {
    const history = historyOn();
    const running = recordOf("hs-1", { tenantId: "hs-a", status: ExecutionHistoryStatus.Running });
    await history.save(running);
    await history.recordSteer("hs-a", "hs-1", steer("s-1"));
    await history.recordSteer("hs-a", "hs-1", steer("s-2", { actor: { id: "bob" } }));

    await history.save(recordOf("hs-1", { tenantId: "hs-a" }));

    const kept = await history.findByTenantIdAndExecutionId("hs-a", "hs-1");
    expect(kept?.status).toBe(ExecutionHistoryStatus.Finished);
    expect(kept?.steers?.map((one) => one.steerId)).toEqual(["s-1", "s-2"]);
    expect(await actorIdsOf("hs-a", "hs-1")).toEqual([["ann", "bob"]]);
  });

  it("a row with no directives takes those the saved record carries; its actor ids are the record's", async () => {
    const history = historyOn();
    await history.save(recordOf("hs-2", { tenantId: "hs-a" }));

    await history.save(recordOf("hs-2", { tenantId: "hs-a", steers: [steer("s-1")] }));

    expect(
      (await history.findByTenantIdAndExecutionId("hs-a", "hs-2"))?.steers?.map(
        (one) => one.steerId,
      ),
    ).toEqual(["s-1"]);
    expect(await actorIdsOf("hs-a", "hs-2")).toEqual([["ann"]]);
  });

  it("an actor id holding U+0000 is kept escaped in actor_ids, once, after a save and a merge", async () => {
    const history = historyOn();
    await history.save(recordOf("hs-3", { tenantId: "hs-a" }));
    await history.recordSteer("hs-a", "hs-3", steer("s-1", { actor: { id: "a\u0000b" } }));
    await history.recordSteer(
      "hs-a",
      "hs-3",
      steer("s-1", { status: ExecutionSteerStatus.Consumed, actor: undefined }),
    );

    await history.save(recordOf("hs-3", { tenantId: "hs-a" }));

    expect(await actorIdsOf("hs-a", "hs-3")).toEqual([["a0b"]]);
    expect(
      (await history.findByTenantIdAndExecutionId("hs-a", "hs-3"))?.steers?.[0]?.actor?.id,
    ).toBe("a\u0000b");
  });

  it("a compaction keeps the directives", async () => {
    const history = historyOn();
    await history.save(recordOf("hs-4", { tenantId: "hs-c" }));
    await history.recordSteer("hs-c", "hs-4", steer("s-1"));

    // the file's other ended records are compacted too: this one among them
    expect(
      await history.compactPayloadsBefore(new Date("2027-01-01T00:00:00.000Z")),
    ).toBeGreaterThan(0);

    const compacted = await history.findByTenantIdAndExecutionId("hs-c", "hs-4");
    expect(compacted?.payloadCompacted).toBe(true);
    expect(compacted?.steers).toEqual([steer("s-1")]);
  });
});

describe("recordSteer of the history", () => {
  it("the tenant is in its statements: another tenant's record of the same execution id is untouched, an unknown one false", async () => {
    const history = historyOn();
    await history.save(recordOf("hs-5", { tenantId: "hs-x" }));
    await history.save(recordOf("hs-5", { tenantId: "hs-y" }));

    expect(await history.recordSteer("hs-x", "hs-5", steer("s-1"))).toBe(true);
    expect(await actorIdsOf("hs-x", "hs-5")).toEqual([["ann"]]);
    expect(await history.recordSteer("hs-z", "hs-5", steer("s-1"))).toBe(false);

    expect((await history.findByTenantIdAndExecutionId("hs-y", "hs-5"))?.steers).toBeUndefined();
    expect(await actorIdsOf("hs-y", "hs-5")).toEqual([[]]);
    expect(await sql("SELECT 1 FROM agboss_execution_history WHERE tenant_id = 'hs-z'")).toEqual(
      [],
    );
  });

  it("a merge waits for a write of the row in flight and merges into what it wrote: no directive lost", async () => {
    const history = historyOn();
    await history.save(recordOf("hs-6", { tenantId: "hs-a" }));
    await history.recordSteer("hs-a", "hs-6", steer("s-1"));
    const other = new pg.Client({ connectionString: database.url() });
    await other.connect();
    try {
      await other.query("BEGIN");
      await other.query(
        `UPDATE agboss_execution_history SET record = jsonb_set(record, '{steers}',
           (record -> 'steers') || '[{"steerId": "s-2", "status": "pending"}]'::jsonb)
         WHERE tenant_id = 'hs-a' AND execution_id = 'hs-6'`,
      );
      const { rows } = await other.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      const merge = history.recordSteer("hs-a", "hs-6", steer("s-3"));

      expect(await blockedBy(database.url(), rows[0]?.pid ?? -1, merge)).toBe(true);
      await other.query("COMMIT");
      expect(await merge).toBe(true);
    } finally {
      await other.end();
    }

    expect(
      (await history.findByTenantIdAndExecutionId("hs-a", "hs-6"))?.steers?.map(
        (one) => one.steerId,
      ),
    ).toEqual(["s-1", "s-2", "s-3"]);
  });
});

describe("steersMerged", () => {
  it("appends a new directive and keeps the others in their order", () => {
    expect(steersMerged([steer("s-1")], steer("s-2"))).toEqual([steer("s-1"), steer("s-2")]);
  });

  it("a pending directive takes the incoming write's defined fields; an undefined field never blanks the stored one", () => {
    const consumed = steer("s-1", {
      status: ExecutionSteerStatus.Consumed,
      actor: undefined,
      consumedBy: "writer",
      settledAt: "t",
    });

    expect(steersMerged([steer("s-1"), steer("s-2")], consumed)).toEqual([
      {
        ...steer("s-1"),
        status: ExecutionSteerStatus.Consumed,
        consumedBy: "writer",
        settledAt: "t",
      },
      steer("s-2"),
    ]);
  });

  it("a settled directive never moves again: it takes only the recording's fields it lacks, never another settlement", () => {
    const settled = {
      steerId: "s-1",
      status: ExecutionSteerStatus.Consumed,
      consumedBy: "writer",
    };

    expect(
      steersMerged(
        [settled],
        steer("s-1", {
          status: ExecutionSteerStatus.MissedTargetAgent,
          targetAgent: "agent-a",
          consumedBy: "other",
          settledAt: "late",
        }),
      ),
    ).toEqual([
      {
        ...settled,
        actor: { id: "ann", orgId: "org-1" },
        targetAgent: "agent-a",
        createdAt: "2026-01-05T09:00:01.000Z",
      },
    ]);
    expect(
      steersMerged([settled], { steerId: "s-1", status: ExecutionSteerStatus.Pending }),
    ).toStrictEqual([settled]);
  });
});
