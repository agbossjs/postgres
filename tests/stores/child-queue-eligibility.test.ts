import { describe, expect, it } from "vitest";
import { claimOf, eligibleOf } from "../../src/stores/child-queue/child-queue-sql.js";

/**
 * The clause that makes a child's claim by build one atomic step (agbossjs/agboss#1465): its text and
 * parameters, as the statements place them. What it does on rows is the core's contract cases
 * (`child-execution-queue-build.cases.ts`, run by the store conformance) and tests/stores/child-queue.
 */
describe("the build eligibility of a child claim", () => {
  it("no eligibility: no clause and no parameter", () => {
    expect(eligibleOf(undefined, 4)).toEqual({ sql: "", parameters: [] });
  });

  it("a rank and the allowlist as two parallel arrays, placed after the given placeholder", () => {
    const eligible = eligibleOf(
      {
        buildSequence: 3,
        entries: [
          { snapshotHash: "h1", entryKey: "root:parent:node" },
          { snapshotHash: "h2", entryKey: "root:parent:other" },
        ],
      },
      4,
    );

    expect(eligible.parameters).toEqual([
      3,
      ["h1", "h2"],
      ["root:parent:node", "root:parent:other"],
    ]);
    expect(eligible.sql).toContain("build_sequence <= $4::integer");
    expect(eligible.sql).toContain("unnest($5::text[], $6::text[])");
    expect(eligible.sql).toContain("snapshot_hash IS NULL");
    // a NULL rank or entry never passes
    expect(eligible.sql).toContain("build_sequence IS NOT NULL AND entry_key IS NOT NULL");
  });

  it("the general claim carries the clause inside its locked choice", () => {
    const statement = claimOf(eligibleOf({ buildSequence: 1, entries: [] }, 4).sql);

    expect(statement.indexOf("$4::integer")).toBeGreaterThan(statement.indexOf("WITH first"));
    expect(statement.indexOf("$4::integer")).toBeLessThan(
      statement.indexOf("FOR UPDATE SKIP LOCKED"),
    );
  });
});
