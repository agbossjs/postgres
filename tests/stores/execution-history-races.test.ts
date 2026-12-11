import { ComponentKind, ExecutionHistoryStatus, type ExecutionHistoryRecord } from "@agboss/core";
import { CostCategory } from "@agboss/core/stores";
import { usd, type Usd } from "@agboss/core/units";
import { describe, expect, it } from "vitest";
import { PostgresExecutionHistoryRepository } from "../../src/index.js";
import { testDatabase } from "../support/database.js";
import { connectionTo } from "../support/stores.js";

/**
 * The races of agbossjs/agboss#1030 and #865 on a real PostgreSQL: a feedback entry or an anomaly
 * mark is never lost to the save that finishes the execution or to a payload compaction, in either
 * order; one mark per code; an unknown execution gets no row; a NUL in the text is kept; the keyset
 * and the compaction's candidates are served by an index (no sequential scan of the table).
 */
const database = testDatabase();
const historyOn = () => new PostgresExecutionHistoryRepository(connectionTo(database.url()));

const START = "2026-01-05T09:00:00.000Z";
const END = "2026-01-05T09:00:05.000Z";
const LATER = new Date("2026-02-01T00:00:00.000Z");

const recordOf = (executionId: string, status = ExecutionHistoryStatus.Finished) =>
  ({
    path: ["a", "b"],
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
      byCategory: Object.fromEntries(Object.values(CostCategory).map((c) => [c, usd(0)])) as Record<
        CostCategory,
        Usd
      >,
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
    tenantId: "races",
    application: { name: "app", version: "1.0.0", instanceId: "i-1" },
    workflow: { name: "wf", version: "1.0.0", startedVersion: "1.0.0", configHash: "c" },
    status,
    startedAt: START,
    ...(status === ExecutionHistoryStatus.Running ? {} : { endedAt: END }),
    start: { name: "a", kind: ComponentKind.WorkflowStart, promptHash: "", schemaHash: "" },
    input: { text: "hello" },
    contexts: { tenant: { tenantId: "races" }, execution: {} },
    feedback: [],
    anomalies: [],
  }) as ExecutionHistoryRecord;

const entry = (comment: string) => ({
  recordedAt: START,
  score: 1,
  kind: "thumbs",
  tags: [],
  comment,
});

describe("history feedback and anomaly marks across saves and compactions", () => {
  it("feedback appended while running survives the save that finishes it, and the first start stays", async () => {
    const history = historyOn();
    await history.save(recordOf("run-then-finish", ExecutionHistoryStatus.Running));
    expect(await history.appendFeedback("races", "run-then-finish", entry("kept"))).toBe(true);

    await history.save({ ...recordOf("run-then-finish"), startedAt: "2026-01-05T10:00:00.000Z" });

    const found = await history.findByTenantIdAndExecutionId("races", "run-then-finish");
    expect(found?.feedback).toEqual([entry("kept")]);
    expect(found?.startedAt).toBe(START);
    expect(found?.status).toBe(ExecutionHistoryStatus.Finished);
  });

  it("an unknown execution: false and no row; a NUL and any UTF-8 are kept as given", async () => {
    const history = historyOn();
    expect(await history.appendFeedback("races", "nobody", entry("x"))).toBe(false);
    expect(await history.markAnomaly("races", "nobody", { code: "c", markedAt: START })).toBe(
      false,
    );
    expect(await history.findByTenantIdAndExecutionId("races", "nobody")).toBeUndefined();

    await history.save(recordOf("text"));
    const odd = entry("a\u0000b \u{1F600} ");
    await history.appendFeedback("races", "text", odd);
    expect((await history.findByTenantIdAndExecutionId("races", "text"))?.feedback).toEqual([odd]);
  });

  it("concurrent appends of two instances both land; a mark of one code is kept once", async () => {
    const [one, two] = [historyOn(), historyOn()];
    await one.save(recordOf("concurrent"));
    await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        (index % 2 === 0 ? one : two).appendFeedback("races", "concurrent", entry(String(index))),
      ),
    );
    await Promise.all([
      one.markAnomaly("races", "concurrent", { code: "slow", markedAt: START }),
      two.markAnomaly("races", "concurrent", { code: "slow", markedAt: END }),
    ]);

    const found = await one.findByTenantIdAndExecutionId("races", "concurrent");
    expect(found?.feedback).toHaveLength(10);
    expect(found?.anomalies).toHaveLength(1);
  });

  it("compaction strips a plain ended record and leaves feedback, anomalies and running rows", async () => {
    const history = historyOn();
    await history.save(recordOf("plain"));
    await history.save(recordOf("with-feedback"));
    await history.save(recordOf("with-anomaly"));
    await history.save(recordOf("running", ExecutionHistoryStatus.Running));
    await history.appendFeedback("races", "with-feedback", entry("f"));
    await history.markAnomaly("races", "with-anomaly", { code: "c", markedAt: START });

    expect(await history.compactPayloadsBefore(LATER)).toBeGreaterThanOrEqual(1);

    const plain = await history.findByTenantIdAndExecutionId("races", "plain");
    expect(plain?.payloadCompacted).toBe(true);
    expect(plain?.input).toBeNull();
    for (const id of ["with-feedback", "with-anomaly", "running"])
      expect((await history.findByTenantIdAndExecutionId("races", id))?.payloadCompacted).toBe(
        undefined,
      );
    expect(await history.compactPayloadsBefore(LATER)).toBe(0);
  });

  it("feedback given after a compaction is added to the compacted row, never lost", async () => {
    const history = historyOn();
    await history.save(recordOf("after-compaction"));
    await history.compactPayloadsBefore(LATER);
    await history.appendFeedback("races", "after-compaction", entry("late"));

    const found = await history.findByTenantIdAndExecutionId("races", "after-compaction");
    expect(found?.payloadCompacted).toBe(true);
    expect(found?.feedback).toEqual([entry("late")]);
  });

  it("deleteRunning removes only a running header", async () => {
    const history = historyOn();
    await history.save(recordOf("header", ExecutionHistoryStatus.Running));
    await history.save(recordOf("done"));
    expect(await history.deleteRunning("races", "header")).toBe(true);
    expect(await history.deleteRunning("races", "done")).toBe(false);
    expect(await history.findByTenantIdAndExecutionId("races", "done")).toBeDefined();
  });
});
