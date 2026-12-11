import { DataKey, DataKind, ErasureAction, ErasureKind } from "@agboss/core";
import { describe, expect, it } from "vitest";
import { erasedByMap } from "../../src/stores/erasure/erase-by-map.js";
import {
  A2A_TASK_DATA_MAP,
  FENCED_EFFECT_DATA_MAP,
  OUTBOUND_CALL_DATA_MAP,
} from "../../src/stores/data-maps/service-maps.js";
import { EXECUTION_RECORD_DATA_MAP } from "../../src/stores/data-maps/record-maps.js";
import { PAUSED_EXECUTION_DATA_MAP } from "../../src/stores/data-maps/pause-maps.js";
import { recordedPool, squeezed } from "./recorded-pool.js";

/**
 * What an erasure is made of, with no database (agbossjs/agboss#1471, D139): which statements run in which order, with which
 * keys. What the database does with them is the erasure contract's.
 */
const statements = async (
  map: Parameters<typeof erasedByMap>[1],
  scope: Parameters<typeof erasedByMap>[2],
) => {
  const { pool, sent } = recordedPool();
  const result = await erasedByMap(pool, map, scope);
  return { sent: sent.map((one) => ({ ...one, sql: squeezed(one.sql) })), result };
};

describe("an erasure by the data map", () => {
  it("a tenant is erased by its tenant key alone, a kept collection is left, a tombstone only touches rows it has not", async () => {
    const { sent } = await statements(OUTBOUND_CALL_DATA_MAP, {
      kind: ErasureKind.Tenant,
      tenantId: "acme",
    });

    expect(sent).toHaveLength(1);
    expect(sent[0]?.sql).toMatch(
      /^UPDATE agboss_outbound_calls SET erased = true, record = CASE WHEN record \? 'failure'/u,
    );
    expect(sent[0]?.sql).toContain("WHERE tenant_id = $1 AND NOT erased");
    expect(sent[0]?.values).toEqual(["acme"]);
  });

  it("an owner reads its trees and threads once, first — the fence rows' and the records' threads together (D116)", async () => {
    const { sent } = await statements(EXECUTION_RECORD_DATA_MAP, {
      kind: ErasureKind.Owner,
      tenantId: "acme",
      ownerId: "ann",
    });

    expect(sent[0]?.sql).toContain(
      "FROM agboss_tree_fences WHERE tenant_id = $1 AND owner_id = $2",
    );
    expect(sent[1]?.sql).toContain("FROM agboss_execution_ids");
    expect(sent[2]?.sql).toContain(
      "UNION SELECT id AS t FROM agboss_threads WHERE tenant_id = $1 AND owner = $2",
    );
    // the records go before their thread: no foreign key is met; the thread rows go last
    const deletes = sent
      .filter(({ sql }) => sql.startsWith("DELETE"))
      .map(({ sql }) => sql.split(" ")[2]);
    expect(deletes.at(-1)).toBe("agboss_threads");
    expect(deletes.indexOf("agboss_execution_records")).toBeLessThan(
      deletes.indexOf("agboss_threads"),
    );
  });

  it("the notices of an owner's or a thread's pauses go through their pause, by (tenant_id, pause_id), before the pauses (D139)", async () => {
    for (const scope of [
      { kind: ErasureKind.Owner as const, tenantId: "acme", ownerId: "ann" },
      { kind: ErasureKind.Thread as const, tenantId: "acme", threadId: "t-1" },
    ]) {
      const { sent } = await statements(PAUSED_EXECUTION_DATA_MAP, scope);

      const deletes = sent.filter(({ sql }) => sql.startsWith("DELETE"));
      const notices = deletes.findIndex(({ sql }) =>
        sql.startsWith("DELETE FROM agboss_pause_notices"),
      );
      const pauses = deletes.findIndex(({ sql }) => sql.startsWith("DELETE FROM agboss_pauses"));
      expect(notices).toBeGreaterThanOrEqual(0);
      expect(notices).toBeLessThan(pauses);
      expect(deletes[notices]?.sql).toContain(
        "(tenant_id, pause_id) IN (SELECT tenant_id, pause_id FROM agboss_pauses WHERE",
      );
    }
  });

  it("a thread erases the tasks of its context and their messages through the task, by (tenant_id, task_id) (D139)", async () => {
    const { sent } = await statements(A2A_TASK_DATA_MAP, {
      kind: ErasureKind.Thread,
      tenantId: "acme",
      threadId: "t-1",
    });

    const messages = sent.find(({ sql }) => sql.startsWith("DELETE FROM agboss_a2a_messages"));
    expect(messages?.sql).toContain(
      "(tenant_id, task_id) IN (SELECT tenant_id, task_id FROM agboss_a2a_tasks WHERE",
    );
    expect(sent.find(({ sql }) => sql.startsWith("DELETE FROM agboss_a2a_tasks"))?.sql).toContain(
      "context_id = $",
    );
  });

  it("an owner's erasure keeps a tenant's anonymised actors; a tenant's deletes them", async () => {
    const owner = await statements(PAUSED_EXECUTION_DATA_MAP, {
      kind: ErasureKind.Owner,
      tenantId: "acme",
      ownerId: "ann",
    });
    const tenant = await statements(PAUSED_EXECUTION_DATA_MAP, {
      kind: ErasureKind.Tenant,
      tenantId: "acme",
    });

    expect(owner.sent.some(({ sql }) => sql.includes("agboss_actor_rewrites"))).toBe(false);
    expect(tenant.sent.some(({ sql }) => sql.startsWith("DELETE FROM agboss_actor_rewrites"))).toBe(
      true,
    );
  });

  it("every key is compared exactly: a pattern or a prefix in an id is a parameter, never part of the statement", async () => {
    const { sent } = await statements(FENCED_EFFECT_DATA_MAP, {
      kind: ErasureKind.Owner,
      tenantId: "acme%",
      ownerId: "ann_%'; DROP",
    });

    expect(sent.every(({ sql }) => !sql.includes("ann_%") && !sql.includes("LIKE"))).toBe(true);
    expect(sent.some(({ values }) => values.includes("ann_%'; DROP"))).toBe(true);
  });
});

describe("what an erasure does to each kind of collection and says of it", () => {
  const map = {
    collections: {
      agboss_a: {
        erasure: ErasureAction.Delete,
        keys: { [DataKey.Tenant]: "tenant_id" },
        columns: { tenant_id: DataKind.None, body: DataKind.Payload },
      },
      agboss_b: {
        erasure: ErasureAction.PayloadTombstone,
        keys: { [DataKey.Tenant]: "tenant_id" },
        columns: { tenant_id: DataKind.None, body: DataKind.Payload },
      },
      agboss_c: {
        erasure: ErasureAction.ClearField,
        keys: { [DataKey.Tenant]: "tenant_id" },
        columns: {
          tenant_id: DataKind.None,
          first: DataKind.Payload,
          second: DataKind.Payload,
          who: DataKind.Identity,
          kept: DataKind.None,
        },
      },
      agboss_d: {
        erasure: ErasureAction.Keep,
        keys: { [DataKey.Tenant]: "tenant_id" },
        columns: { tenant_id: DataKind.None },
      },
    },
  };

  it("a delete deletes, a tombstone marks the rows it has not marked, a clear nulls the payload columns only of the rows that have one; each is counted under its own heading", async () => {
    const { pool, sent } = recordedPool([[{}, {}, {}], [{}, {}], [{}]]);

    const result = await erasedByMap(pool, map, { kind: ErasureKind.Tenant, tenantId: "acme" });

    expect(sent.map(({ sql, values }) => [squeezed(sql), values])).toEqual([
      ["DELETE FROM agboss_a WHERE tenant_id = $1", ["acme"]],
      ["UPDATE agboss_b SET erased = true WHERE tenant_id = $1 AND NOT erased", ["acme"]],
      [
        "UPDATE agboss_c SET first = NULL, second = NULL WHERE tenant_id = $1 AND (first IS NOT NULL OR second IS NOT NULL)",
        ["acme"],
      ],
    ]);
    expect(result).toEqual({
      erased: { agboss_a: 3 },
      tombstoned: { agboss_b: 2 },
      cleared: { agboss_c: 1 },
      notSelected: [],
    });
  });

  it("a collection the scope's keys cannot select is said, not touched", async () => {
    const { pool, sent } = recordedPool();

    const result = await erasedByMap(pool, map, {
      kind: ErasureKind.Owner,
      tenantId: "acme",
      ownerId: "ann",
    });

    expect(sent.filter(({ sql }) => !sql.startsWith("SELECT"))).toEqual([]);
    expect(result.notSelected).toEqual(["agboss_a", "agboss_b", "agboss_c"]);
    expect(result).toMatchObject({ erased: {}, tombstoned: {}, cleared: {} });
  });
});

describe("an owner's erasure and the tenant's own collections", () => {
  it("leaves a tenant's anonymised actors alone without saying it cannot select them", async () => {
    const { pool } = recordedPool();

    const result = await erasedByMap(pool, PAUSED_EXECUTION_DATA_MAP, {
      kind: ErasureKind.Owner,
      tenantId: "acme",
      ownerId: "ann",
    });

    expect(result.notSelected).not.toContain("agboss_actor_rewrites");
    expect(Object.keys(result.erased)).not.toContain("agboss_actor_rewrites");
  });
});
