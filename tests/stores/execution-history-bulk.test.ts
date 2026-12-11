import { ActorKeyring, ErasureKind, ExecutionError } from "@agboss/core";
import { describe, expect, it } from "vitest";
import { PostgresExecutionHistoryRepository } from "../../src/index.js";
import { onSchema, testDatabase } from "../support/database.js";
import { historyPausesOf } from "../support/assumed.js";
import { recordOf } from "../support/history-records.js";
import { connectionTo } from "../support/stores.js";
import { recordedConnection } from "./recorded-pool.js";

/**
 * The history's edges a mutation shard asks of it (agbossjs/agboss#865, #1471): a compaction bounded by a limit of more than
 * one batch and unbounded over more than one, the columns a save writes (the compacted flag, the actor ids), the members the
 * store hands the application (erasure, the key, an anonymisation) and the refusal of an erased tree.
 */
const database = testDatabase();
const connection = () => connectionTo(database.url());
const BATCH = 200;
const sql = async (text: string, values: unknown[] = []) =>
  (await onSchema(database.url(), text, values)).rows as Record<string, unknown>[];

describe("compactPayloadsBefore over more than a batch", () => {
  const seed = async (tenant: string, count: number) => {
    const history = new PostgresExecutionHistoryRepository(connection());
    await history.save(
      recordOf("seed", {
        tenantId: tenant,
        startedAt: "2024-03-01T09:00:00.000Z",
        endedAt: "2024-03-01T09:00:05.000Z",
      }),
    );
    await sql(
      `INSERT INTO agboss_execution_history (tenant_id, execution_id, thread_id, started_at, started_ms, ended_at, workflow, route, status, record, actor_ids)
       SELECT tenant_id, 'bulk-' || i, thread_id, started_at, started_ms, ended_at, workflow, route, status,
         jsonb_set(record, '{executionId}', to_jsonb('bulk-' || i)), actor_ids
       FROM agboss_execution_history, generate_series(1, $2::int) AS i WHERE tenant_id = $1 AND execution_id = 'seed'`,
      [tenant, count],
    );
    return history;
  };
  const compactedIn = async (tenant: string): Promise<number> =>
    Number(
      (
        await sql(
          "SELECT count(*) AS n FROM agboss_execution_history WHERE tenant_id = $1 AND payload_compacted",
          [tenant],
        )
      )[0]?.n,
    );
  const cutoff = new Date("2024-04-01T00:00:00.000Z");

  it("a limit of more than a batch strips exactly that many: a batch, then what the limit leaves", async () => {
    const history = await seed("bulk-limit", BATCH * 2 + 50);

    expect(await history.compactPayloadsBefore(cutoff, BATCH + 50)).toBe(BATCH + 50);
    expect(await compactedIn("bulk-limit")).toBe(BATCH + 50);
    expect(await history.compactPayloadsBefore(cutoff, BATCH * 3)).toBe(BATCH + 1);
    expect(await compactedIn("bulk-limit")).toBe(BATCH * 2 + 51);
  });

  it("no limit strips every row, batch after batch, however many", async () => {
    const history = await seed("bulk-all", BATCH * 2 + 50);

    expect(await history.compactPayloadsBefore(cutoff)).toBe(BATCH * 2 + 51);
    expect(await compactedIn("bulk-all")).toBe(BATCH * 2 + 51);
    expect(await history.compactPayloadsBefore(cutoff)).toBe(0);
  });

  it("exactly a batch of rows is stripped and the look after it finds none", async () => {
    const history = await seed("bulk-exact", BATCH - 1);

    expect(await history.compactPayloadsBefore(cutoff)).toBe(BATCH);
    expect(await history.compactPayloadsBefore(cutoff)).toBe(0);
  });
});

describe("what a save writes", () => {
  it("the compacted flag of the record and the actor ids its pauses name", async () => {
    const history = new PostgresExecutionHistoryRepository(connection());
    const pauses = historyPausesOf([{ assignees: ["ann", "bob"], trail: [] }]);
    await history.save(recordOf("flagged", { tenantId: "cols", payloadCompacted: true, pauses }));
    await history.save(recordOf("plain", { tenantId: "cols" }));

    expect(
      await sql(
        "SELECT execution_id, payload_compacted, actor_ids FROM agboss_execution_history WHERE tenant_id = 'cols' ORDER BY execution_id",
      ),
    ).toEqual([
      { execution_id: "flagged", payload_compacted: true, actor_ids: ["ann", "bob"] },
      { execution_id: "plain", payload_compacted: false, actor_ids: [] },
    ]);
  });

  it("an erased tree refuses the save, naming it", async () => {
    const history = new PostgresExecutionHistoryRepository(connection());
    await history.save(recordOf("gone", { tenantId: "erased" }));
    await sql(
      "UPDATE agboss_tree_fences SET erased_at = now() WHERE tenant_id = 'erased' AND root_execution_id = 'gone'",
    );

    const refused = history.save(recordOf("gone", { tenantId: "erased" }));

    await expect(refused).rejects.toBeInstanceOf(ExecutionError.Erased);
    await expect(refused).rejects.toThrow(/saveExecutionHistory/u);
  });
});

describe("the members of the store", () => {
  it("eraseData erases the tenant's records through the store's pool", async () => {
    const history = new PostgresExecutionHistoryRepository(connection());
    await history.save(recordOf("e-1", { tenantId: "t-erase" }));
    await history.save(recordOf("e-2", { tenantId: "t-keep" }));

    await history.eraseData({
      scope: { kind: ErasureKind.Tenant, tenantId: "t-erase" },
    } as Parameters<typeof history.eraseData>[0]);

    expect(
      await sql(
        "SELECT tenant_id FROM agboss_execution_history WHERE tenant_id IN ('t-erase', 't-keep')",
      ),
    ).toEqual([{ tenant_id: "t-keep" }]);
  });

  it("bindActorKeyring binds the connection's key and anonymiseActor rewrites the actor in the records", async () => {
    const shared = connection();
    const history = new PostgresExecutionHistoryRepository(shared);
    const ring = new ActorKeyring({ key: "history-key" });
    const [lookupHash = ""] = ring.lookupHashesOf("anon-t", "ann");
    const pauses = historyPausesOf([{ assignees: ["ann"], trail: [] }]);
    await history.save(recordOf("a-1", { tenantId: "anon-t", pauses }));

    history.bindActorKeyring(ring);
    const counts = await history.anonymiseActor({
      tenantId: "anon-t",
      actorId: "ann",
      keyring: ring,
      rewrite: {
        lookupHash,
        pseudonym: "anon:7",
        anonymiseOrgId: false,
        keyChecks: ring.keyChecks(),
      },
    });

    expect(shared.actors.keyring).toBe(ring);
    expect(counts).toEqual({ agboss_execution_history: 1 });
    expect(
      await sql("SELECT actor_ids FROM agboss_execution_history WHERE tenant_id = 'anon-t'"),
    ).toEqual([{ actor_ids: ["anon:7"] }]);
  });
});

describe("a record whose start is no instant", () => {
  it("is refused before any statement, not even a transaction's own", async () => {
    const { connection: recorded, sent } = recordedConnection();
    const history = new PostgresExecutionHistoryRepository(recorded);

    await expect(history.save(recordOf("bad-start", { startedAt: "not a time" }))).rejects.toThrow(
      RangeError,
    );
    expect(sent).toEqual([]);
  });
});
