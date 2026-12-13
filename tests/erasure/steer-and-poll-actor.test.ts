import {
  ActorKeyring,
  ExecutionHistoryStatus,
  ExecutionSteerStatus,
  StoreClock,
  StoreTimeSource,
  type ActorAnonymisation,
} from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import {
  PostgresExecutionHistoryRepository,
  PostgresExecutionLeaseRepository,
  PostgresExecutionRecordRepository,
} from "../../src/index.js";
import { TestApplicationContext } from "../support/application-context.js";
import { onSchema, testDatabase } from "../support/database.js";
import { recordOf } from "../support/history-records.js";
import { connectionTo, CountingIdGenerator } from "../support/stores.js";

/**
 * AC2 of agbossjs/postgres#154 (agbossjs/agboss#1529, #1471): a steered execution names its actor in two places — the
 * thread's status row the steer writes and the directive in the execution history — and both are found by the GIN-indexed
 * `actor_ids` and anonymised, also after a save that did not carry the directive; a steer and a merge that come after the
 * anonymisation write the pseudonym, never the raw id. 0 raw ids are left in any row of the tenant. (The polled actor of
 * `resolveOnPollByTenantIdAndPauseId` is proven by the published erasure contract's poll cases in store-conformance.)
 */
const TENANT = "steer-erasure";
const RAW = "ann@example.com";
const ring = new ActorKeyring({ key: "steer-erasure-root-key" });
const [HASH = ""] = ring.lookupHashesOf(TENANT, RAW);
const request: ActorAnonymisation = {
  tenantId: TENANT,
  actorId: RAW,
  keyring: ring,
  rewrite: {
    lookupHash: HASH,
    pseudonym: "anon:7",
    anonymiseOrgId: false,
    keyChecks: ring.keyChecks(),
  },
};

const database = testDatabase();
const sql = async (text: string, values: unknown[] = []): Promise<Record<string, unknown>[]> =>
  (await onSchema(database.url(), text, values)).rows as Record<string, unknown>[];

function storesOn() {
  const connection = connectionTo(database.url(), 2);
  const clock = new StoreClock(StoreTimeSource.Test, new VirtualClock());
  const history = new PostgresExecutionHistoryRepository(connection);
  const records = new PostgresExecutionRecordRepository(
    connection,
    new VirtualClock(),
    new TestApplicationContext(),
    new CountingIdGenerator(),
  );
  history.bindActorKeyring(ring);
  return {
    history,
    records,
    leases: new PostgresExecutionLeaseRepository(connection, clock, new TestApplicationContext()),
  };
}

const steerOf = (steerId: string) => ({
  steer: { steerId, maskedInstruction: "be brief", createdAt: "2026-12-13T10:00:00.000Z" },
  ownerId: "owner-1",
  transition: { tenantId: TENANT, threadId: "thread-1", actor: RAW, reason: `steer ${steerId}` },
});
const entryOf = (steerId: string) => ({
  steerId,
  status: ExecutionSteerStatus.Pending,
  actor: { id: RAW },
  createdAt: "2026-12-13T10:00:00.000Z",
});

/** Every row of the tenant in the actor-bearing tables that still holds the raw id, as text, anywhere. */
const leakedRows = () =>
  sql(
    `SELECT 'history' AS t FROM agboss_execution_history WHERE tenant_id = $1 AND (record::text LIKE $2 OR $3 = ANY(actor_ids))
     UNION ALL SELECT 'transitions' FROM agboss_thread_status_transitions WHERE tenant_id = $1 AND (actor LIKE $2 OR $3 = ANY(actor_ids))`,
    [TENANT, `%${RAW}%`, RAW],
  );

describe("steered actors and the erasure (AC2)", () => {
  it("scrubs steered actors via GIN: the status row and the history directive, kept across a save — and a later steer writes the pseudonym", async () => {
    const { history, leases } = storesOn();
    const tree = { tenantId: TENANT, rootExecutionId: "exec-1" };
    await history.save(
      recordOf("exec-1", { tenantId: TENANT, status: ExecutionHistoryStatus.Running }),
    );
    await leases.recordSteer(tree, steerOf("s-1"));
    await history.recordSteer(TENANT, "exec-1", entryOf("s-1"));
    // the save that ends the execution carries no directive: the row's stay, and so do their actors' ids
    await history.save(recordOf("exec-1", { tenantId: TENANT }));
    expect((await leakedRows()).map((row) => row.t).sort()).toEqual(["history", "transitions"]);

    const scrubbed = {
      ...(await history.anonymiseActor(request)),
      ...(await storesOn().records.anonymiseActor(request)),
    };

    expect(scrubbed).toMatchObject({
      agboss_execution_history: 1,
      agboss_thread_status_transitions: 1,
    });
    expect(await leakedRows()).toEqual([]);
    const kept = await history.findByTenantIdAndExecutionId(TENANT, "exec-1");
    expect(kept?.steers).toEqual([{ ...entryOf("s-1"), actor: { id: "anon:7" } }]);

    // after the anonymisation every new write of that actor goes through the write guard
    await leases.recordSteer(tree, steerOf("s-2"));
    await history.recordSteer(TENANT, "exec-1", entryOf("s-2"));
    await history.save(recordOf("exec-1", { tenantId: TENANT }));
    expect(await leakedRows()).toEqual([]);
    expect(
      (await history.findByTenantIdAndExecutionId(TENANT, "exec-1"))?.steers?.map(
        (one) => one.actor?.id,
      ),
    ).toEqual(["anon:7", "anon:7"]);
  });
});
