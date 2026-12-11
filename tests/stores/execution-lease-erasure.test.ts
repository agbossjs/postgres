import { ErasureKind, StoreClock, StoreTimeSource } from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { hours } from "@agboss/core/units";
import { describe, expect, it } from "vitest";
import { PostgresExecutionLeaseRepository } from "../../src/index.js";
import { TestApplicationContext } from "../support/application-context.js";
import { onSchema, testDatabase } from "../support/database.js";
import { connectionTo } from "../support/stores.js";

/**
 * The lease store's `eraseData` (agbossjs/agboss#1471, ADR-0037): it runs the lease data map's erasure through the
 * store's own pool. Leases are kept; the free-text pause reason on a tenant's tree-fence rows is cleared, another
 * tenant's is left alone.
 */
const database = testDatabase();

const leasesOn = () =>
  new PostgresExecutionLeaseRepository(
    connectionTo(database.url()),
    new StoreClock(StoreTimeSource.Test, new VirtualClock()),
    new TestApplicationContext(),
  );

describe("the lease store's eraseData", () => {
  it("clears the tenant's pause reasons through the store's pool, keeps its leases and another tenant's reasons", async () => {
    const leases = leasesOn();
    await leases.acquire("lease-erase", "root-1", hours(1));
    await leases.acquire("lease-keep", "root-1", hours(1));
    for (const tenant of ["lease-erase", "lease-keep"])
      await onSchema(
        database.url(),
        `INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, is_externally_paused, external_pause_reason)
         VALUES ($1, 'root-1', true, 'card 4242 declined for Alice')
         ON CONFLICT (tenant_id, root_execution_id) DO UPDATE SET
           is_externally_paused = true, external_pause_reason = 'card 4242 declined for Alice'`,
        [tenant],
      );

    const erasure = await leases.eraseData({
      scope: { kind: ErasureKind.Tenant, tenantId: "lease-erase" },
    } as Parameters<typeof leases.eraseData>[0]);

    const reasons = await onSchema(
      database.url(),
      "SELECT tenant_id, external_pause_reason FROM agboss_tree_fences WHERE tenant_id LIKE 'lease-%' ORDER BY tenant_id",
    );
    expect(reasons.rows).toEqual([
      { tenant_id: "lease-erase", external_pause_reason: null },
      { tenant_id: "lease-keep", external_pause_reason: "card 4242 declined for Alice" },
    ]);
    expect(erasure.cleared).toMatchObject({ agboss_tree_fences: 1 });
    const kept = await onSchema(
      database.url(),
      "SELECT tenant_id FROM agboss_execution_leases WHERE tenant_id LIKE 'lease-%' ORDER BY tenant_id",
    );
    expect(kept.rows).toEqual([{ tenant_id: "lease-erase" }, { tenant_id: "lease-keep" }]);
  });
});
