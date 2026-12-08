import { ErasureKind, StoreClock, StoreTimeSource } from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { PostgresExecutionLeaseRepository } from "../../src/index.js";
import { TestApplicationContext } from "./application-context.js";
import { connectionTo } from "./stores.js";

/** An unfinished erasure of `scope`'s keys opened on the test's schema: what blocks a tenant's, an owner's or a thread's writes. */
export async function blockedBy(
  url: string,
  selector:
    | { readonly tenantId: string }
    | { readonly tenantId: string; readonly ownerId: string }
    | { readonly tenantId: string; readonly threadId: string },
): Promise<void> {
  const leases = new PostgresExecutionLeaseRepository(
    connectionTo(url),
    new StoreClock(StoreTimeSource.Test, new VirtualClock()),
    new TestApplicationContext("blocker"),
  );
  const kind =
    "ownerId" in selector
      ? ErasureKind.Owner
      : "threadId" in selector
        ? ErasureKind.Thread
        : ErasureKind.Tenant;
  await leases.openErasure({
    jobId: `job-${JSON.stringify(selector)}`,
    selector: { kind, ...selector } as Parameters<typeof leases.openErasure>[0]["selector"],
    options: "{}",
  });
}
