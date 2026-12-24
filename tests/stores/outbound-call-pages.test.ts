import { OutboundCallStatus, StoreClock, StoreTimeSource } from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { effectKeyForTesting } from "@agboss/core/testing/contracts";
import { hours } from "@agboss/core/units";
import { describe, expect, it } from "vitest";
import {
  PostgresExecutionLeaseRepository,
  PostgresOutboundCallRepository,
} from "../../src/index.js";
import { TestApplicationContext } from "../support/application-context.js";
import { onSchema, testDatabase } from "../support/database.js";
import { connectionTo } from "../support/stores.js";

/**
 * The paged listing's arguments (agbossjs/agboss#825) checked before any statement: a cursor is
 * the text of a page's last id, a whole number from 1 — any other text is no cursor of this store.
 */
const database = testDatabase();

const callsOf = () =>
  new PostgresOutboundCallRepository(
    connectionTo(database.url()),
    new StoreClock(StoreTimeSource.Test, new VirtualClock()),
  );

describe("findAllByTenantIdAndStatus: the cursor", () => {
  it.each(["", "0", "01", "-1", "1.5", "abc", "1 ", "12345678901234567890"])(
    "%j is no cursor of this store: a RangeError naming what to pass",
    async (cursor) => {
      const page = callsOf().findAllByTenantIdAndStatus({
        tenantId: "default",
        status: OutboundCallStatus.Pending,
        limit: 10,
        cursor,
      });

      await expect(page).rejects.toThrow(
        new RangeError("the cursor is not one this store gave: pass the next of one of its pages"),
      );
    },
  );

  it("a cursor of this store's form lists the calls after it", async () => {
    const page = await callsOf().findAllByTenantIdAndStatus({
      tenantId: "default",
      status: OutboundCallStatus.Pending,
      limit: 10,
      cursor: "9223372036854775807",
    });

    expect(page).toEqual({ items: [] });
  });

  it.each([0, 1.5, Number.NaN, -1])(
    "#1367: a limit of %j is a RangeError that says what a limit is",
    async (limit) => {
      const page = callsOf().findAllByTenantIdAndStatus({
        tenantId: "default",
        status: OutboundCallStatus.Pending,
        limit,
      });

      await expect(page).rejects.toThrow(
        new RangeError(`a page's limit is a whole number of calls from 1, got ${String(limit)}`),
      );
    },
  );
});

describe("findAllByTenantIdAndStatus: the pages", () => {
  it("#1628: ids that cross a power of ten are still walked in the order of their numbers, each call once", async () => {
    const lease = await new PostgresExecutionLeaseRepository(
      connectionTo(database.url()),
      new StoreClock(StoreTimeSource.Test, new VirtualClock()),
      new TestApplicationContext("instance-1"),
    ).acquire("default", "root-paged", hours(1));
    if (lease === undefined) throw new Error("the lease of root-paged is held");
    await onSchema(
      database.url(),
      "ALTER TABLE agboss_outbound_calls ALTER COLUMN id RESTART WITH 98",
    );
    const calls = callsOf();
    const names = ["at-98", "at-99", "at-100", "at-101", "at-102"];
    for (const name of names) {
      const key = effectKeyForTesting({
        scopeKey: "default:root-paged",
        tenantId: "default",
        leaseExecutionId: "root-paged",
        token: lease.token,
        idempotencyKey: `root-paged:${name}:1`,
        name,
      });
      const saved = await calls.saveIfAbsent(key, {
        rootExecutionId: "root-paged",
        executionId: "root-paged",
        workflow: "charge-workflow",
        target: "payments",
        operation: name,
        idempotencyKey: `root-paged:${name}`,
        request: "{}",
        attempt: 1,
        attemptOwner: "owner-1",
        step: { nodeId: "charge-action", visitNumber: 1 },
      });
      expect(saved).toBe(true);
    }

    const walked: string[][] = [];
    let cursor: string | undefined;
    do {
      const page = await calls.findAllByTenantIdAndStatus({
        tenantId: "default",
        status: OutboundCallStatus.Pending,
        limit: 2,
        ...(cursor === undefined ? {} : { cursor }),
      });
      walked.push(page.items.map((call) => call.operation));
      cursor = page.nextCursor;
    } while (cursor !== undefined);

    expect(walked).toEqual([["at-98", "at-99"], ["at-100", "at-101"], ["at-102"]]);
  });
});
