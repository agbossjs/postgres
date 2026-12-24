import { effectKeyForTesting } from "@agboss/core/testing/contracts";
import { describe, expect, it } from "vitest";
import { digestsOf, lockDigests } from "../../src/stores/business-key-digests.js";
import { recordedPool } from "./recorded-pool.js";

/** Which digests of a business key are looked up, and in which order they are locked, with no database (agbossjs/agboss#1628). */
const keyOf = (fields: object) =>
  effectKeyForTesting(
    {
      scopeKey: "default:run-1",
      tenantId: "default",
      leaseExecutionId: "run-1",
      token: 1,
      idempotencyKey: "run-1:charge:1",
      name: "charge",
    },
    fields,
  );

const lockedBy = async (fields: object): Promise<readonly unknown[]> => {
  const { pool, sent } = recordedPool();
  await lockDigests(await pool.connect(), keyOf(fields), "SELECT lock($1)");
  expect(sent.every(({ sql }) => sql === "SELECT lock($1)")).toBe(true);
  return sent.flatMap(({ values }) => values);
};

describe("digestsOf", () => {
  it("the current digest first, then the previous one; one of each; none for a step's key", () => {
    expect(digestsOf(keyOf({ businessKey: "b", previousBusinessKey: "a" }))).toEqual(["b", "a"]);
    expect(digestsOf(keyOf({ businessKey: "a", previousBusinessKey: "b" }))).toEqual(["a", "b"]);
    expect(digestsOf(keyOf({ businessKey: "a", previousBusinessKey: "a" }))).toEqual(["a"]);
    expect(digestsOf(keyOf({ businessKey: "a" }))).toEqual(["a"]);
    expect(digestsOf(keyOf({}))).toEqual([]);
  });
});

describe("lockDigests", () => {
  it("locks both digests in one order, whichever of them is the current one", async () => {
    const both = ['["default","charge","a"]', '["default","charge","b"]'];

    expect(await lockedBy({ businessKey: "a", previousBusinessKey: "b" })).toEqual(both);
    expect(await lockedBy({ businessKey: "b", previousBusinessKey: "a" })).toEqual(both);
  });

  it("a key with one digest takes one lock, a step's key none", async () => {
    expect(await lockedBy({ businessKey: "a" })).toEqual(['["default","charge","a"]']);
    expect(await lockedBy({})).toEqual([]);
  });
});
