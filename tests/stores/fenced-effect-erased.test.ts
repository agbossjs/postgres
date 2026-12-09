import { effectKeyForTesting } from "@agboss/core/testing/contracts";
import {
  EffectErasedError,
  ExecutionError,
  IdempotencyRunStatus,
  OutboundCallStatus,
  StoreClock,
  StoreTimeSource,
} from "@agboss/core";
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
 * What a fenced effect and an outbound call do with an erased row or tree (agbossjs/agboss#1471, D25): a replay of a key whose
 * row was tombstoned is refused before anything is compared, an erased tree refuses the completion or the failure of a call
 * it holds, and a row that holds no payload is no result.
 */
const database = testDatabase();
const sql = async (text: string, values: unknown[] = []): Promise<Record<string, unknown>[]> =>
  (await onSchema(database.url(), text, values)).rows as Record<string, unknown>[];

function storesOn() {
  const connection = connectionTo(database.url());
  const clock = new StoreClock(StoreTimeSource.Test, new VirtualClock());
  return {
    effects: new PostgresFencedEffectRepository(connection, clock),
    calls: new PostgresOutboundCallRepository(connection, clock),
    leases: new PostgresExecutionLeaseRepository(connection, clock, new TestApplicationContext()),
  };
}

const keyOf = (tenant: string, name: string, businessKey?: string) =>
  effectKeyForTesting({
    scopeKey: `${tenant}:root-1`,
    tenantId: tenant,
    leaseExecutionId: "root-1",
    token: 1,
    idempotencyKey: `root-1:${name}-action:1`,
    name,
    ...(businessKey === undefined
      ? {}
      : {
          businessKey,
          fingerprint: "f",
          origin: { executionId: "root-1", nodeId: `${name}-action`, visitNumber: 1 },
        }),
  });

describe("the replay of an erased effect", () => {
  it("a step's key whose row was erased, or whose row holds no payload, is refused; a live one replays", async () => {
    const { effects, leases } = storesOn();
    await leases.acquire("er-fx-1", "root-1", hours(1));
    const key = keyOf("er-fx-1", "charge");
    await effects.runOnce(key, () => ({ receipt: "a" }));
    const replay = () => effects.runOnce(key, () => ({ receipt: "again" }));

    expect(await replay()).toMatchObject({ status: IdempotencyRunStatus.Replayed });
    await sql("UPDATE agboss_fenced_effect_results SET erased = true WHERE tenant_id = 'er-fx-1'");
    await expect(replay()).rejects.toBeInstanceOf(EffectErasedError);
    await sql(
      "UPDATE agboss_fenced_effect_results SET erased = false, result = NULL WHERE tenant_id = 'er-fx-1'",
    );
    await expect(replay()).rejects.toBeInstanceOf(EffectErasedError);
  });

  it("a business key whose row was erased is refused before its fingerprint is compared", async () => {
    const { effects, leases } = storesOn();
    await leases.acquire("er-fx-2", "root-1", hours(1));
    const key = keyOf("er-fx-2", "charge", "order:1");
    await effects.runOnce(key, () => ({ receipt: "a" }));
    await sql(
      "UPDATE agboss_fenced_effect_business_results SET erased = true, result = NULL WHERE tenant_id = 'er-fx-2'",
    );

    await expect(
      effects.runOnce(keyOf("er-fx-2", "charge", "order:1"), () => ({ receipt: "b" })),
    ).rejects.toBeInstanceOf(EffectErasedError);
  });
});

describe("an outbound call and an erased tree or row", () => {
  const intentOf = (key: ReturnType<typeof keyOf>) => ({
    rootExecutionId: key.leaseExecutionId,
    executionId: key.leaseExecutionId,
    workflow: "charge-workflow",
    target: "payments",
    operation: "charge",
    idempotencyKey: `${key.idempotencyKey}:${key.name}`,
    request: "{}",
    attempt: 1,
    attemptOwner: "owner-1",
    step: { nodeId: "charge-action", visitNumber: 1 },
  });
  const failure = { name: "Boom", code: "x", message: "boom" };

  it("the completion and the failure of a call of an erased tree are refused, the call left as it was", async () => {
    const { calls, leases } = storesOn();
    await leases.acquire("er-oc-1", "root-1", hours(1));
    const key = keyOf("er-oc-1", "charge");
    expect(await calls.saveIfAbsent(key, intentOf(key))).toBe(true);
    await sql(
      "UPDATE agboss_tree_fences SET erased_at = now() WHERE tenant_id = 'er-oc-1' AND root_execution_id = 'root-1'",
    );

    await expect(calls.markCompleted(key, "owner-1", '"done"', null)).rejects.toBeInstanceOf(
      ExecutionError.Erased,
    );
    await expect(calls.markFailed(key, "owner-1", failure, null)).rejects.toBeInstanceOf(
      ExecutionError.Erased,
    );
    expect((await calls.findByKey(key))?.status).toBe(OutboundCallStatus.Pending);
  });

  it("the call of an erased business key is refused when it is read", async () => {
    const { calls, leases } = storesOn();
    await leases.acquire("er-oc-2", "root-1", hours(1));
    const key = keyOf("er-oc-2", "charge", "order:2");
    expect(await calls.saveIfAbsent(key, intentOf(key))).toBe(true);
    await sql("UPDATE agboss_outbound_calls SET erased = true WHERE tenant_id = 'er-oc-2'");

    await expect(calls.findByKey(key)).rejects.toBeInstanceOf(EffectErasedError);
  });
});
