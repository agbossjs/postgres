import { ActorKeyring, ErasureKind } from "@agboss/core";
import { describe, expect, it } from "vitest";
import { PostgresConnection } from "../../src/index.js";
import { onSchema, testDatabase } from "../support/database.js";
import { recordsOn } from "../support/stores.js";

/**
 * The members the record store hands the application (agbossjs/agboss#1471): the erasure of a tenant's threads and
 * records through its own pool, the key the write guard works under, the anonymisation of an actor in the pause answers
 * and the thread status history.
 */
const database = testDatabase();
const sql = async (text: string, values: unknown[] = []): Promise<Record<string, unknown>[]> =>
  (await onSchema(database.url(), text, values)).rows as Record<string, unknown>[];

describe("the members of the record store", () => {
  it("eraseData erases the tenant's threads through the store's pool and keeps another's", async () => {
    const records = recordsOn(database.url());
    await records.createThread({ tenantId: "rec-erase", workflow: "w" });
    await records.createThread({ tenantId: "rec-keep", workflow: "w" });

    await records.eraseData({
      scope: { kind: ErasureKind.Tenant, tenantId: "rec-erase" },
    } as Parameters<typeof records.eraseData>[0]);

    expect(
      await sql(
        "SELECT tenant_id FROM agboss_threads WHERE tenant_id IN ('rec-erase', 'rec-keep')",
      ),
    ).toEqual([{ tenant_id: "rec-keep" }]);
  });

  it("anonymiseActor rewrites the actor of the thread status history and counts the rows", async () => {
    const records = recordsOn(database.url());
    const ring = new ActorKeyring({ key: "record-key" });
    const [lookupHash = ""] = ring.lookupHashesOf("rec-anon", "ann");
    await sql(
      `INSERT INTO agboss_thread_status_transitions (tenant_id, thread_id, seq, to_status, trigger, actor, at, actor_ids)
       VALUES ('rec-anon', 'th', 1, 's', 't', 'ann', now(), '{ann}')`,
    );

    const counts = await records.anonymiseActor({
      tenantId: "rec-anon",
      actorId: "ann",
      keyring: ring,
      rewrite: {
        lookupHash,
        pseudonym: "anon:3",
        anonymiseOrgId: false,
        keyChecks: ring.keyChecks(),
      },
    });

    expect(counts).toEqual({
      agboss_pause_answers: 0,
      agboss_thread_status_transitions: 1,
    });
    expect(await sql("SELECT actor FROM agboss_thread_status_transitions")).toEqual([
      { actor: "anon:3" },
    ]);
  });

  it("bindActorKeyring binds the key on the store's connection", () => {
    const records = recordsOn(database.url());
    const ring = new ActorKeyring({ key: "record-key" });

    records.bindActorKeyring(ring);

    const connection = Reflect.get(records, "connection") as PostgresConnection;
    expect(connection.actors.keyring).toBe(ring);
  });
});
