import {
  ComponentKind,
  ExecutionHistoryStatus,
  type ExecutionAnomalyMark,
  type ExecutionFeedbackEntry,
  type ExecutionHistoryRecord,
} from "@agboss/core";
import { CostCategory } from "@agboss/core/stores";
import { usd } from "@agboss/core/units";
import { describe, expect, it } from "vitest";
import { PostgresExecutionHistoryRepository } from "../../src/index.js";
import { onSchema, testDatabase } from "../support/database.js";
import { connectionTo } from "../support/stores.js";

/**
 * The history's edges beyond the contract: the same root saved twice keeps one row — its columns
 * moved with it, so a paused record that ended is swept —, ids of one start are ordered byte-wise,
 * a tenant's period is paged, a row that is not a record is refused, and a lost connection rejects.
 */
const database = testDatabase();

const historyOn = (url = database.url()) =>
  new PostgresExecutionHistoryRepository(connectionTo(url));

const NINE = "2026-01-05T09:00:00.000Z";

const recordOf = (
  executionId: string,
  fields: Partial<ExecutionHistoryRecord> = {},
): ExecutionHistoryRecord => ({
  path: ["desk-workflow-start", "desk-workflow-finish"],
  scope: [],
  outdatedValues: [],
  spend: {
    totalUsd: usd(0),
    calls: 0,
    unknownCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    byCaller: {},
    byCategory: Object.fromEntries(
      Object.values(CostCategory).map((category) => [category, usd(0)]),
    ) as Record<CostCategory, ReturnType<typeof usd>>,
    byModel: {},
    byProvider: {},
    trace: [],
  },
  children: [],
  pauses: [],
  compensations: [],
  toolCalls: [],
  retrievals: [],
  steps: [],
  executionId,
  rootExecutionId: executionId,
  threadId: "thread-1",
  tenantId: "acme",
  application: { name: "desk-application", version: "1.0.0", instanceId: "instance-1" },
  workflow: { name: "desk-workflow", version: "1.0.0", startedVersion: "1.0.0", configHash: "c" },
  status: ExecutionHistoryStatus.Finished,
  startedAt: NINE,
  // a record resting at a pause has not ended
  ...(fields.status === ExecutionHistoryStatus.Paused
    ? {}
    : { endedAt: "2026-01-05T09:00:05.000Z" }),
  start: {
    name: "desk-workflow-start",
    kind: ComponentKind.WorkflowStart,
    promptHash: "",
    schemaHash: "",
  },
  input: { text: "where is order 7?", count: 7, nested: [{ deep: true }] },
  contexts: { tenant: { tenantId: "acme" }, execution: {} },
  feedback: [],
  anomalies: [],
  ...fields,
});

const DAY = {
  from: new Date("2026-01-05T00:00:00.000Z"),
  to: new Date("2026-01-06T00:00:00.000Z"),
};

const FEEDBACK: ExecutionFeedbackEntry = { recordedAt: NINE, score: 1, kind: "thumbs", tags: [] };
const ANOMALY: ExecutionAnomalyMark = { code: "slow", markedAt: NINE };

const idsOf = (records: readonly ExecutionHistoryRecord[]): string[] =>
  records.map((record) => record.executionId);

describe("PostgresExecutionHistoryRepository", () => {
  it("the same root saved twice is one row, the last save's: its thread, its end and its record", async () => {
    const [first, second] = [historyOn(), historyOn()];
    const paused = recordOf("twice", { status: ExecutionHistoryStatus.Paused });
    await first.save(paused);
    await second.save(recordOf("twice", { threadId: "thread-9" }));

    const rows = await onSchema(
      database.url(),
      "SELECT thread_id, ended_at FROM agboss_execution_history WHERE execution_id = 'twice'",
    );
    expect(rows.rows).toEqual([
      { thread_id: "thread-9", ended_at: new Date("2026-01-05T09:00:05.000Z") },
    ]);
    expect(await first.findByTenantIdAndExecutionId("acme", "twice")).toEqual(
      recordOf("twice", { threadId: "thread-9" }),
    );
    expect(await first.findAllByTenantIdAndThreadId("acme", "thread-1")).toEqual([]);
  });

  it("a paused record that ended later is swept once its end is before the cutoff", async () => {
    const history = historyOn();
    const paused = recordOf("ended-later", { status: ExecutionHistoryStatus.Paused });
    await history.save(paused);
    await history.deleteExpired(new Date("2026-02-01T00:00:00.000Z"));
    expect(await history.findAllByExecutionId("ended-later")).toHaveLength(1);

    await history.save(recordOf("ended-later"));
    await history.deleteExpired(new Date("2026-02-01T00:00:00.000Z"));

    expect(await history.findAllByExecutionId("ended-later")).toEqual([]);
  });

  it("records of one start are ordered by id byte-wise, whatever the database's collation", async () => {
    const history = historyOn();
    for (const id of ["order-b", "order-a", "order-B"])
      await history.save(recordOf(id, { tenantId: "collation", threadId: "thread-c" }));

    expect(idsOf(await history.findAllByTenantIdAndThreadId("collation", "thread-c"))).toEqual([
      "order-B",
      "order-a",
      "order-b",
    ]);
  });

  it("a tenant's period in pages by the keyset: no offset, a start at its end is out, a foreign cursor is a RangeError", async () => {
    const history = historyOn();
    const at = (hour: string) => `2026-01-05T${hour}:00:00.000Z`;
    for (const [id, hour] of [
      ["page-1", "01"],
      ["page-2", "02"],
      ["page-3", "03"],
    ] as const)
      await history.save(recordOf(id, { tenantId: "paged", startedAt: at(hour) }));
    await history.save(
      recordOf("page-next-day", { tenantId: "paged", startedAt: DAY.to.toISOString() }),
    );

    const page = (cursor: string | undefined, limit: number) =>
      history.query({
        tenantId: "paged",
        from: DAY.from,
        to: DAY.to,
        limit,
        ...(cursor === undefined ? {} : { cursor }),
      });

    const first = await page(undefined, 2);
    expect(idsOf(first.items)).toEqual(["page-1", "page-2"]);
    expect(first.nextCursor).toBeDefined();
    const last = await page(first.nextCursor, 2);
    expect(idsOf(last.items)).toEqual(["page-3"]);
    expect(last.nextCursor).toBeUndefined();
    await expect(page("x", 2)).rejects.toThrow(RangeError);
    await expect(page(undefined, 0)).rejects.toThrow(RangeError);
  });

  it("compactPayloadsBefore with a limit strips at most that many, nothing at 0 or below, the rest on the next look (agbossjs/agboss#865)", async () => {
    const history = historyOn();
    // ended in 2025: no other test's record is before this cutoff
    const cutoff = new Date("2025-04-01T00:00:00.000Z");
    for (const [index, id] of ["limit-1", "limit-2", "limit-3"].entries())
      await history.save(
        recordOf(id, {
          tenantId: "limited",
          startedAt: `2025-03-01T09:00:0${String(index)}.000Z`,
          endedAt: `2025-03-01T09:00:0${String(index + 1)}.000Z`,
        }),
      );
    const compactedOf = async (): Promise<number> =>
      (
        await Promise.all(
          ["limit-1", "limit-2", "limit-3"].map((id) =>
            history.findByTenantIdAndExecutionId("limited", id),
          ),
        )
      ).filter((found) => found?.payloadCompacted === true).length;

    expect(await history.compactPayloadsBefore(cutoff, 0)).toBe(0);
    expect(await history.compactPayloadsBefore(cutoff, -2)).toBe(0);
    expect(await compactedOf()).toBe(0);
    expect(await history.compactPayloadsBefore(cutoff, 2)).toBe(2);
    expect(await compactedOf()).toBe(2);
    expect(await history.compactPayloadsBefore(cutoff, 2)).toBe(1);
    expect(await compactedOf()).toBe(3);
    expect(await history.compactPayloadsBefore(cutoff, 2)).toBe(0);
  });

  it("a row that is not a history record is refused when read, never handed to the framework", async () => {
    const history = historyOn();
    await onSchema(
      database.url(),
      `INSERT INTO agboss_execution_history
         (tenant_id, execution_id, thread_id, started_at, started_ms, workflow, route, status, record)
       VALUES ('acme', 'bad', 'thread-bad', now(), 0, 'w', 'r', 'lost', $1::jsonb)`,
      [JSON.stringify({ ...recordOf("bad"), status: "lost" })],
    );

    await expect(history.findByTenantIdAndExecutionId("acme", "bad")).rejects.toThrow(
      /not readable/u,
    );
    await expect(history.findAllByExecutionId("bad")).rejects.toThrow(/not readable/u);
  });

  it("a lost connection rejects ping, the save, every read and the sweep", async () => {
    const down = historyOn("postgres://postgres:pw@127.0.0.1:1/postgres");

    await expect(down.ping()).rejects.toThrow();
    await expect(down.save(recordOf("down"))).rejects.toThrow();
    await expect(down.findByTenantIdAndExecutionId("acme", "down")).rejects.toThrow();
    await expect(down.findAllByExecutionId("down")).rejects.toThrow();
    await expect(down.findAllByTenantIdAndThreadId("acme", "t")).rejects.toThrow();
    await expect(down.query({ tenantId: "acme", from: DAY.from, to: DAY.to })).rejects.toThrow();
    await expect(down.appendFeedback("acme", "down", FEEDBACK)).rejects.toThrow();
    await expect(down.markAnomaly("acme", "down", ANOMALY)).rejects.toThrow();
    await expect(down.compactPayloadsBefore(DAY.to)).rejects.toThrow();
    await expect(down.deleteRunning("acme", "down")).rejects.toThrow();
    await expect(down.deleteExpired(DAY.to)).rejects.toThrow();
  });
});
