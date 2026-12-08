import { ErasureKind } from "@agboss/core";
import { describe, expect, it } from "vitest";
import { reachedRuns } from "../../src/stores/records/record-reach.js";
import { scriptedPool } from "./recorded-pool.js";

/**
 * The runs a scope reaches through the records' own tables (agbossjs/agboss#1471), with no database: an owner's by its
 * threads, a thread's by its records, a page by run id after a cursor, a run of no owner without one.
 */
const run = (id: string, owner?: string) => ({ run: id, thread: "thread-1", owner: owner ?? null });

describe("reachedRuns", () => {
  it("an owner's runs are read through the owner's threads, from the start, one more than the page asks for", async () => {
    const { pool, sent } = scriptedPool(() => [run("r-1", "ann")]);

    const page = await reachedRuns(
      pool,
      { kind: ErasureKind.Owner, tenantId: "acme", ownerId: "ann" },
      { limit: 10 },
    );

    expect(page).toEqual({ items: [{ runId: "r-1", threadId: "thread-1", ownerId: "ann" }] });
    expect(sent[0]?.sql).toContain("t.owner = $2");
    expect(sent[0]?.values).toEqual(["acme", "ann", "", 11]);
  });

  it("a thread's runs are read by the thread of its records; a run whose thread has no owner has none", async () => {
    const { pool, sent } = scriptedPool(() => [run("r-1")]);

    const page = await reachedRuns(
      pool,
      { kind: ErasureKind.Thread, tenantId: "acme", threadId: "thread-1" },
      { limit: 10, after: "r-0" },
    );

    expect(page.items).toEqual([{ runId: "r-1", threadId: "thread-1" }]);
    expect(sent[0]?.sql).toContain("r.thread_id = $2");
    expect(sent[0]?.values).toEqual(["acme", "thread-1", "r-0", 11]);
  });

  it("more runs than the page: the page, and the last run's id as the cursor of the next", async () => {
    const { pool } = scriptedPool(() => [run("r-1"), run("r-2"), run("r-3")]);

    const page = await reachedRuns(
      pool,
      { kind: ErasureKind.Thread, tenantId: "acme", threadId: "thread-1" },
      { limit: 2 },
    );

    expect(page.items.map((item) => item.runId)).toEqual(["r-1", "r-2"]);
    expect(page.next).toBe("r-2");
  });

  it("both statements order by run id by code point and never offset", async () => {
    const { pool, sent } = scriptedPool(() => []);

    for (const scope of [
      { kind: ErasureKind.Owner, tenantId: "acme", ownerId: "ann" } as const,
      { kind: ErasureKind.Thread, tenantId: "acme", threadId: "t" } as const,
    ])
      await reachedRuns(pool, scope, { limit: 1 });

    for (const { sql } of sent) {
      // the run id by code point, as the selected column: a SELECT DISTINCT orders by what it selects only
      expect(sql).toContain('SELECT DISTINCT r.run_id COLLATE "C" AS run');
      expect(sql).toContain("ORDER BY run LIMIT");
      expect(sql).not.toContain("OFFSET");
    }
  });
});
