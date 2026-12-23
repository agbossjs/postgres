import { ExecutionRecordStatus, ThreadStatus } from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { minutes } from "@agboss/core/units";
import { describe, expect, it } from "vitest";
import { onSchema, testDatabase } from "../support/database.js";
import { recordOf, recordsOn } from "../support/stores.js";

/**
 * What the core's contract does not say of the two record writes of 0.1.4, on PostgreSQL: `appendIfRunAbsent`
 * (agbossjs/agboss#1614) of a record with no run and of a swept thread, and `pruneThreadTurns` (#1661, #1689) asked for a
 * window that is not one, and the status history it cuts.
 */
const database = testDatabase();
const { Answered, Failed, Queued } = ExecutionRecordStatus;

describe("appendIfRunAbsent", () => {
  it("a record of no run is always new, a record of a run once; another tenant's run is its own", async () => {
    const records = recordsOn(database.url());
    const threadId = await records.createThread({ workflow: "desk-workflow", tenantId: "default" });
    const other = await records.createThread({ workflow: "desk-workflow", tenantId: "other" });

    const runless = await Promise.all([
      records.appendIfRunAbsent(recordOf(threadId, Queued, { runId: null })),
      records.appendIfRunAbsent(recordOf(threadId, Queued, { runId: null })),
    ]);
    const first = await records.appendIfRunAbsent(recordOf(threadId, Queued, { runId: "run-1" }));
    const again = await records.appendIfRunAbsent(recordOf(threadId, Queued, { runId: "run-1" }));
    const elsewhere = await records.appendIfRunAbsent(
      recordOf(other, Queued, { runId: "run-1", tenantId: "other" }),
    );

    expect(runless.map((one) => one.isNew)).toEqual([true, true]);
    expect([first.isNew, again.isNew, elsewhere.isNew]).toEqual([true, false, true]);
    expect(again.turn).toEqual(first.turn);
    expect(await records.lastTurns("default", threadId, 10)).toHaveLength(3);
  });

  it("the record and its status row are one transaction: a swept thread takes none and writes no row", async () => {
    const records = recordsOn(database.url());
    const threadId = await records.createThread({
      workflow: "desk-workflow",
      tenantId: "default",
      ownerId: "alice",
    });
    await onSchema(
      database.url(),
      "UPDATE agboss_threads SET is_swept = true WHERE tenant_id = 'default' AND id = $1",
      [threadId],
    );

    await expect(
      records.appendIfRunAbsent(recordOf(threadId, Queued, { runId: "run-swept" })),
    ).rejects.toThrow(/swept/);

    expect(await records.findByTenantIdAndRunId("default", "run-swept")).toBeUndefined();
  });
});

describe("pruneThreadTurns", () => {
  it("a window of none, of a fraction or of a count that is not a number is refused before anything is read", async () => {
    const records = recordsOn(database.url());
    const threadId = await records.createThread({ workflow: "desk-workflow", tenantId: "default" });

    for (const keepLatest of [0, -1, 1.5, Number.NaN])
      await expect(records.pruneThreadTurns("default", threadId, keepLatest)).rejects.toThrow(
        /whole number from 1/,
      );
  });

  it("a thread with fewer records than the window loses none, and its status history stays whole", async () => {
    const records = recordsOn(database.url());
    const threadId = await records.createThread({ workflow: "desk-workflow", tenantId: "default" });
    await records.append(recordOf(threadId, Answered, { runId: "run-1" }));

    expect(await records.pruneThreadTurns("default", threadId, 5)).toBe(0);

    expect(await records.statusHistory("default", threadId)).toHaveLength(1);
  });

  it("the status history is cut at the oldest record kept, and the transition into the state it was in then stays", async () => {
    const clock = new VirtualClock(new Date("2026-03-01T12:00:00.000Z"));
    const records = recordsOn(database.url(), clock);
    const threadId = await records.createThread({ workflow: "desk-workflow", tenantId: "default" });
    // finished, failed, finished: three changes of the thread's status, a minute apart
    for (const [run, status] of [
      ["run-1", Answered],
      ["run-2", Failed],
      ["run-3", Answered],
    ] as const) {
      await records.append(recordOf(threadId, status, { runId: run }));
      await clock.advance(minutes(1));
    }

    expect(await records.pruneThreadTurns("default", threadId, 1)).toBe(2);

    // the oldest record kept started at the third minute: the first change goes, the second — into the state it was in — stays
    expect(
      (await records.statusHistory("default", threadId)).map((row) => [row.seq, row.toStatus]),
    ).toEqual([
      [2, ThreadStatus.Failed],
      [3, ThreadStatus.Finished],
    ]);
  });
});
