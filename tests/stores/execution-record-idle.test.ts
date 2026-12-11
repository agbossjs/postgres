import { describe, expect, it } from "vitest";
import { deleteIdleThreads, newIdleCursors } from "../../src/stores/records/record-idle.js";
import { onSchema, testDatabase } from "../support/database.js";
import { connectionTo } from "../support/stores.js";

/**
 * The idle sweep over more threads than a look removes (agbossjs/agboss#1303c): a look removes a hundred of a workflow and
 * remembers where it stopped, the next one goes on from there, the last one reads the rest and forgets the cursor.
 */
const database = testDatabase();
const CUTOFF = new Date("2026-01-01T00:00:00.000Z");
const ended = () => Promise.resolve(true);
const threadsOf = async (workflow: string): Promise<number> =>
  Number(
    (
      await onSchema(
        database.url(),
        "SELECT count(*) AS n FROM agboss_threads WHERE workflow = $1",
        [workflow],
      )
    ).rows[0]?.n,
  );

describe("deleteIdleThreads over many threads", () => {
  it("a hundred a look, the cursor kept between looks and dropped by the last one", async () => {
    await onSchema(
      database.url(),
      `INSERT INTO agboss_threads (tenant_id, id, workflow, created_at, last_active_at)
       SELECT 'idle', 't-' || lpad(i::text, 4, '0'), 'idle-wf', '2025-01-01', '2025-06-01' FROM generate_series(1, 250) AS i`,
    );
    const pool = connectionTo(database.url()).pool;
    const cursors = newIdleCursors();
    const cutoffs = new Map([["idle-wf", CUTOFF]]);

    const firstLook = await deleteIdleThreads(pool, cutoffs, ended, cursors);
    expect(firstLook).toBe(100);
    expect(await threadsOf("idle-wf")).toBe(150);
    expect(cursors.has("idle-wf")).toBe(true);

    expect(await deleteIdleThreads(pool, cutoffs, ended, cursors)).toBe(100);
    expect(cursors.has("idle-wf")).toBe(true);

    expect(await deleteIdleThreads(pool, cutoffs, ended, cursors)).toBe(50);
    expect(cursors.has("idle-wf")).toBe(false);
    expect(await threadsOf("idle-wf")).toBe(0);
  });

  it("a look removes at most a hundred threads of a workflow however many are idle and the rest stay for the next", async () => {
    await onSchema(
      database.url(),
      `INSERT INTO agboss_threads (tenant_id, id, workflow, created_at, last_active_at)
       SELECT 'idle', 'k-' || lpad(i::text, 4, '0'), 'keep-wf', '2025-01-01', '2025-06-01' FROM generate_series(1, 150) AS i`,
    );
    const pool = connectionTo(database.url()).pool;
    const cursors = newIdleCursors();

    const removed = await deleteIdleThreads(pool, new Map([["keep-wf", CUTOFF]]), ended, cursors);

    expect(removed).toBe(100);
    expect(await threadsOf("keep-wf")).toBe(50);
  });
});
