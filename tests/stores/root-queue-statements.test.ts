import { describe, expect, it } from "vitest";
import {
  claimOf,
  eligibleOf,
  skippedOf,
  unreadOf,
  valuesOf,
} from "../../src/stores/root-queue/root-queue-rows.js";
import { queuedRoot } from "./root-queue-rows.js";

/**
 * The statements of the root queue's claim (agbossjs/agboss#1614): the placeholders each clause numbers from, so the claim's
 * parameters, the build's and the codecs', line up in the one statement — a pure look, no database.
 */
const GIVE_UP = new Date("2026-01-05T09:00:00Z");

describe("the claim's clauses", () => {
  it("no eligibility takes unpinned roots only and binds nothing", () => {
    expect(eligibleOf(undefined, 3)).toEqual({
      sql: "AND q.target_build_id IS NULL",
      parameters: [],
    });
  });

  it("an eligibility binds the build, its rank and the two arrays at the placeholders it is given, in that order", () => {
    const eligible = eligibleOf(
      {
        selfBuildId: "v2",
        buildSequence: 4,
        entries: [
          { snapshotHash: "h1", entryKey: "w:a" },
          { snapshotHash: "h2", entryKey: "w:b" },
        ],
      },
      5,
    );

    expect(eligible.parameters).toEqual(["v2", 4, ["h1", "h2"], ["w:a", "w:b"]]);
    expect(eligible.sql).toContain("q.target_build_id = $5::text");
    expect(eligible.sql).toContain("q.build_sequence <= $6::integer");
    expect(eligible.sql).toContain("unnest($7::text[], $8::text[])");
  });

  it("a build that names no id of its own binds NULL: it claims no pinned root", () => {
    expect(eligibleOf({ buildSequence: 1, entries: [] }, 3).parameters[0]).toBeNull();
  });

  it("the codec clauses bind the instant and the known ids at the placeholders they are given", () => {
    const codecs = { known: ["zstd"], giveUpBefore: GIVE_UP };

    const skipped = skippedOf(codecs, 7);
    const unread = unreadOf(codecs, 3);

    expect(skipped.parameters).toEqual([GIVE_UP, ["zstd"]]);
    expect(skipped.sql).toContain("q.queued_at >= $7::timestamptz");
    expect(skipped.sql).toContain("head.queued_at >= $7::timestamptz");
    expect(skipped.sql).toContain("NOT (q.payload_codec = ANY($8::text[]))");
    expect(unread.parameters).toEqual([GIVE_UP, ["zstd"]]);
    expect(unread.sql).toContain("q.queued_at >= $3::timestamptz");
  });

  it("the claim locks one row and skips what another claimer holds", () => {
    const sql = claimOf("AND q.target_build_id IS NULL");

    expect(sql).toContain("FOR UPDATE SKIP LOCKED");
    expect(sql).toContain("LIMIT 1");
    expect(sql).toContain('ORDER BY q.queued_at, q.execution_id COLLATE "C"');
    expect(sql).toContain("AND q.target_build_id IS NULL");
  });
});

describe("a root's columns", () => {
  it("are as many as the insert's placeholders, an absent field a NULL", () => {
    const values = valuesOf(queuedRoot("r-1"));

    expect(values).toHaveLength(22);
    expect(values.slice(0, 9)).toEqual([
      "default",
      "r-1",
      "thread-1",
      null,
      "items-workflow",
      "items-start",
      '{"input":{}}',
      1,
      new Date("2026-01-05T09:00:00Z"),
    ]);
    expect(values.slice(9)).toEqual(Array.from({ length: 13 }, () => null));
  });

  it("keep a false flag as false, and a payload that is gone as NULL", () => {
    const values = valuesOf({ ...queuedRoot("r-1"), isShadowDryRun: false, payload: null });

    expect(values[6]).toBeNull();
    expect(values[20]).toBe(false);
  });
});
