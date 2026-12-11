import { effectKeyForTesting } from "@agboss/core/testing/contracts";
import { ErasureKind, StoreClock, StoreTimeSource } from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { hours } from "@agboss/core/units";
import { describe, expect, it } from "vitest";
import {
  PostgresExecutionLeaseRepository,
  PostgresFencedEffectRepository,
  PostgresOutboundCallRepository,
} from "../../src/index.js";
import { TestApplicationContext } from "../support/application-context.js";
import { onSchema, testDatabase } from "../support/database.js";
import { connectionTo } from "../support/stores.js";

/**
 * The `eraseData` of the fenced-effect and outbound-call stores (agbossjs/agboss#1471, ADR-0037): each runs its data map's
 * erasure through its own pool — the tenant's results and records are tombstoned, another tenant's are left alone.
 */
const database = testDatabase();
const sql = async (text: string): Promise<Record<string, unknown>[]> =>
  (await onSchema(database.url(), text)).rows as Record<string, unknown>[];

function storesOn() {
  const connection = connectionTo(database.url());
  const clock = new StoreClock(StoreTimeSource.Test, new VirtualClock());
  return {
    effects: new PostgresFencedEffectRepository(connection, clock),
    calls: new PostgresOutboundCallRepository(connection, clock),
    leases: new PostgresExecutionLeaseRepository(connection, clock, new TestApplicationContext()),
  };
}

const keyOf = (tenant: string) =>
  effectKeyForTesting({
    scopeKey: `${tenant}:root-1`,
    tenantId: tenant,
    leaseExecutionId: "root-1",
    token: 1,
    idempotencyKey: "root-1:charge-action:1",
    name: "charge",
  });

const tenantScope = (tenantId: string) => ({ scope: { kind: ErasureKind.Tenant, tenantId } });

describe("the fenced-effect store's eraseData", () => {
  it("tombstones the tenant's results through the store's pool and keeps another tenant's", async () => {
    const { effects, leases } = storesOn();
    for (const tenant of ["fx-erase", "fx-keep"]) {
      await leases.acquire(tenant, "root-1", hours(1));
      await effects.runOnce(keyOf(tenant), () => ({ receipt: `card of ${tenant}` }));
    }

    const erasure = await effects.eraseData(
      tenantScope("fx-erase") as Parameters<typeof effects.eraseData>[0],
    );

    expect(
      await sql(
        "SELECT tenant_id, erased, result IS NULL AS no_result FROM agboss_fenced_effect_results WHERE tenant_id LIKE 'fx-%' ORDER BY tenant_id",
      ),
    ).toEqual([
      { tenant_id: "fx-erase", erased: true, no_result: true },
      { tenant_id: "fx-keep", erased: false, no_result: false },
    ]);
    expect(erasure.tombstoned).toMatchObject({ agboss_fenced_effect_results: 1 });
  });
});

describe("the outbound-call store's eraseData", () => {
  it("tombstones the tenant's calls through the store's pool and keeps another tenant's", async () => {
    const { calls, leases } = storesOn();
    for (const tenant of ["oc-erase", "oc-keep"]) {
      await leases.acquire(tenant, "root-1", hours(1));
      const key = keyOf(tenant);
      await calls.saveIfAbsent(key, {
        rootExecutionId: "root-1",
        executionId: "root-1",
        workflow: "charge-workflow",
        target: "payments",
        operation: "charge",
        idempotencyKey: `${key.idempotencyKey}:${key.name}`,
        request: `{"card":"4242 of ${tenant}"}`,
        attempt: 1,
        attemptOwner: "owner-1",
        step: { nodeId: "charge-action", visitNumber: 1 },
      });
    }

    const erasure = await calls.eraseData(
      tenantScope("oc-erase") as Parameters<typeof calls.eraseData>[0],
    );

    expect(
      await sql(
        "SELECT tenant_id, erased, record->>'request' AS request FROM agboss_outbound_calls WHERE tenant_id LIKE 'oc-%' ORDER BY tenant_id",
      ),
    ).toEqual([
      { tenant_id: "oc-erase", erased: true, request: "" },
      { tenant_id: "oc-keep", erased: false, request: '{"card":"4242 of oc-keep"}' },
    ]);
    expect(erasure.tombstoned).toMatchObject({ agboss_outbound_calls: 1 });
  });
});
