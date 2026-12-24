import { ExecutionError, type SequencedExecutionEvent } from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { PostgresExecutionStreamRepository } from "../../src/index.js";
import { onSchema, testDatabase } from "../support/database.js";
import { RecordingLogger } from "../support/recording-logger.js";
import { connectionTo, connectionsScopedTo } from "../support/stores.js";

/**
 * The execution stream on a real PostgreSQL beyond the core's contract (agbossjs/agboss#1613): many writers of one tree on many
 * connections, a tree erased between its writes and its reads, a sweep with more kept trees than a look reads, the rows an
 * owner's or a thread's erasure selects by, and the probe of what the store still holds of a tree.
 */
const database = testDatabase();

const streamOf = (): PostgresExecutionStreamRepository =>
  new PostgresExecutionStreamRepository(
    connectionTo(database.url(), 3),
    new VirtualClock(),
    new RecordingLogger(),
  );

const sql = async (text: string, values: unknown[] = []): Promise<Record<string, unknown>[]> =>
  (await onSchema(database.url(), text, values)).rows as Record<string, unknown>[];

const tree = (root: string, extra: { tenantId?: string; ownerId?: string } = {}) => ({
  tenantId: extra.tenantId ?? "default",
  rootExecutionId: root,
  threadId: `thread-of-${root}`,
  ownerId: extra.ownerId,
});

const event = (
  root: string,
  text: string,
  tenantId = "default",
): Omit<SequencedExecutionEvent, "sequence"> => ({
  at: "2026-12-01T09:00:00.000Z",
  tenantId,
  rootExecutionId: root,
  executionId: root,
  workflow: "desk-workflow",
  event: {
    kind: "text-delta",
    step: { agent: "a", visit: 1, branch: "b", attempt: 1 },
    delta: text,
  },
});

const OPTIONS = { maxEventsPerTree: 1000 };
const keyOf = (found: { tenantId: string; rootExecutionId: string }) => ({
  tenantId: found.tenantId,
  rootExecutionId: found.rootExecutionId,
});

describe("PostgresExecutionStreamRepository: the head's lock", () => {
  it("eight connections appending to one tree at once: every batch lands whole and the sequences are 1..N with no gap", async () => {
    const lasts = await connectionsScopedTo(() =>
      Promise.all(
        Array.from({ length: 8 }, (_, writer) =>
          streamOf().appendBatch(
            tree("root-race"),
            [1, 2, 3].map((at) => event("root-race", `w${String(writer)}-${String(at)}`)),
            OPTIONS,
          ),
        ),
      ),
    );

    const slice = await streamOf().readAfter(keyOf(tree("root-race")), 0, 100);
    expect(slice?.events.map((one) => one.sequence)).toEqual(
      Array.from({ length: 24 }, (_, at) => at + 1),
    );
    expect([...lasts].sort((a, b) => a - b)).toEqual(
      Array.from({ length: 8 }, (_, at) => 3 * (at + 1)),
    );
    const texts = slice?.events.map((one) =>
      one.event.kind === "text-delta" ? one.event.delta : "",
    );
    for (let at = 0; at < 24; at += 3)
      expect(new Set(texts?.slice(at, at + 3).map((text) => text.split("-")[0])).size).toBe(1);
  });

  it("a ring of 5 under three writers at once keeps the newest 5 of the sequences 1..N, and begins after the rest", async () => {
    await connectionsScopedTo(() =>
      Promise.all(
        [0, 1, 2].map((writer) =>
          streamOf().appendBatch(
            tree("root-ring"),
            [1, 2, 3, 4].map((at) => event("root-ring", `r${String(writer)}-${String(at)}`)),
            { maxEventsPerTree: 5 },
          ),
        ),
      ),
    );

    const slice = await streamOf().readAfter(keyOf(tree("root-ring")), 0, 100);

    expect(slice?.lastSequence).toBe(12);
    expect(slice?.firstAvailableSequence).toBe(8);
    expect(slice?.events.map((one) => one.sequence)).toEqual([8, 9, 10, 11, 12]);
    const rows = await sql(
      "SELECT count(*)::int AS n FROM agboss_execution_stream_events WHERE root_execution_id = 'root-ring'",
    );
    expect(rows).toEqual([{ n: 5 }]);
  });
});

describe("the erased tree", () => {
  it("is neither written nor read once its fence says erased, and its rows are not touched", async () => {
    const stream = streamOf();
    await stream.appendBatch(tree("root-erased"), [event("root-erased", "before")], OPTIONS);
    await sql(
      `INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, erased_at) VALUES ('default', 'root-erased', now())
       ON CONFLICT (tenant_id, root_execution_id) DO UPDATE SET erased_at = now()`,
    );

    await expect(
      stream.appendBatch(tree("root-erased"), [event("root-erased", "late")], OPTIONS),
    ).rejects.toBeInstanceOf(ExecutionError.Erased);
    await expect(stream.readAfter(keyOf(tree("root-erased")), 0, 10)).rejects.toBeInstanceOf(
      ExecutionError.Erased,
    );

    const rows = await sql(
      "SELECT last_seq FROM agboss_execution_stream_heads WHERE root_execution_id = 'root-erased'",
    );
    expect(rows).toEqual([{ last_seq: 1 }]);
  });

  it("a read of a tree that has no fence row and no stream is none, and writes no row", async () => {
    expect(await streamOf().readAfter(keyOf(tree("root-unseen")), 0, 10)).toBeUndefined();

    expect(
      await sql("SELECT 1 FROM agboss_tree_fences WHERE root_execution_id = 'root-unseen'"),
    ).toEqual([]);
  });
});

describe("the sweep", () => {
  it("looks past the trees it keeps: ended streams behind a page of live expired ones are still removed", async () => {
    // 250 expired streams of trees that have not ended, then one ended one that expired later: a look reads 200 at a time
    await sql(
      `INSERT INTO agboss_execution_stream_heads (tenant_id, root_execution_id, thread_id, first_seq, last_seq, is_terminal, updated_at, expires_at)
       SELECT 'sweep', 'live-' || n, 't', 1, 1, false, now(), timestamptz '2026-01-01' + n * interval '1 second'
       FROM generate_series(1, 250) AS n`,
    );
    await sql(
      `INSERT INTO agboss_execution_stream_heads (tenant_id, root_execution_id, thread_id, first_seq, last_seq, is_terminal, updated_at, expires_at)
       VALUES ('sweep', 'ended-last', 't', 1, 1, true, now(), timestamptz '2026-02-01')`,
    );
    // the sweep also finishes what an erasure left (`erase-late.ts`) and counts it: root-erased, of the case above
    expect(await streamOf().deleteExpired(new Date(0), () => Promise.resolve(false))).toBe(1);
    const asked: string[] = [];

    const removed = await streamOf().deleteExpired(new Date("2026-03-01T00:00:00Z"), (found) => {
      asked.push(found.rootExecutionId);
      return Promise.resolve(found.rootExecutionId === "ended-last");
    });

    expect(removed).toBe(1);
    expect(asked).toHaveLength(251);
    expect(asked.at(-1)).toBe("ended-last");
    expect(
      await sql(
        "SELECT count(*)::int AS n FROM agboss_execution_stream_heads WHERE tenant_id = 'sweep'",
      ),
    ).toEqual([{ n: 250 }]);
  });

  it("a stream that moved its time on after the look is kept: the removal checks the time again under the head's lock", async () => {
    // the live expired streams the case above kept are of no concern here
    await sql("DELETE FROM agboss_execution_stream_heads WHERE tenant_id = 'sweep'");
    const stream = streamOf();
    await stream.appendBatch(tree("root-moved"), [event("root-moved", "x")], {
      ...OPTIONS,
      isTerminal: true,
      expiresAt: new Date("2026-01-01T00:00:00Z"),
    });

    const removed = await stream.deleteExpired(new Date("2026-02-01T00:00:00Z"), async () => {
      await stream.appendBatch(tree("root-moved"), [], {
        ...OPTIONS,
        isTerminal: true,
        expiresAt: new Date("2026-06-01T00:00:00Z"),
      });
      return true;
    });

    expect(removed).toBe(0);
    expect((await stream.readAfter(keyOf(tree("root-moved")), 0, 10))?.events).toHaveLength(1);
  });
});

describe("the event's text and holdsDataOf", () => {
  it("keeps a model's NUL and an astral character as they were written", async () => {
    const stream = streamOf();
    await stream.appendBatch(
      tree("root-text"),
      [event("root-text", "a\u0000b \u{1F600}"), event("root-text", "\uD800")],
      OPTIONS,
    );

    const slice = await stream.readAfter(keyOf(tree("root-text")), 0, 10);

    expect(
      slice?.events.map((one) => (one.event.kind === "text-delta" ? one.event.delta : "")),
    ).toEqual(["a\u0000b \u{1F600}", "\uD800"]);
  });

  it("is true while a head or an event of the tree, of its tenant, or of the thread asked is there", async () => {
    const stream = streamOf();
    await stream.appendBatch(
      tree("root-held", { tenantId: "probe" }),
      [event("root-held", "x", "probe")],
      OPTIONS,
    );
    const probe = { tenantId: "probe", rootExecutionId: "root-held", executionIds: [] };

    expect(await stream.holdsDataOf(probe)).toBe(true);
    expect(await stream.holdsDataOf({ ...probe, tenantId: "other" })).toBe(false);
    expect(await stream.holdsDataOf({ ...probe, rootExecutionId: "root-none" })).toBe(false);
    expect(
      await stream.holdsDataOf({
        ...probe,
        rootExecutionId: "root-none",
        threadId: "thread-of-root-held",
      }),
    ).toBe(true);
  });

  it("the owner of a tree is kept from its first write: a later write with another owner does not replace it", async () => {
    const stream = streamOf();
    await stream.appendBatch(
      tree("root-owner", { ownerId: "first" }),
      [event("root-owner", "x")],
      OPTIONS,
    );
    await stream.appendBatch(
      tree("root-owner", { ownerId: "second" }),
      [event("root-owner", "y")],
      OPTIONS,
    );

    expect(
      await sql(
        "SELECT owner_id FROM agboss_execution_stream_heads WHERE root_execution_id = 'root-owner'",
      ),
    ).toEqual([{ owner_id: "first" }]);
  });
});
