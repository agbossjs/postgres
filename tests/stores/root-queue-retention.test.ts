/**
 * agbossjs/agboss#1628 — the retention of the root queue removes its whole backlog in one statement. Under the bound of a command a
 * large one is cancelled, rolled back whole and larger the next time, so it has the long bound of a retention.
 */
import { ExecutionRecordStatus } from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { LONG_COMMAND_TIMEOUT } from "../../src/connection/settings.js";
import { PostgresRootExecutionQueueRepository } from "../../src/index.js";
import { TestApplicationContext } from "../support/application-context.js";
import { onSchema, testDatabase } from "../support/database.js";
import { RecordingLogger } from "../support/recording-logger.js";
import { connectionTo } from "../support/stores.js";

const database = testDatabase();
const sql = async (text: string, values: unknown[] = []): Promise<unknown[]> =>
  (await onSchema(database.url(), text, values)).rows as unknown[];

describe("the retention of the root queue", () => {
  it("deletes under the long bound, read by the server while it deletes", async () => {
    const queue = new PostgresRootExecutionQueueRepository(
      connectionTo(database.url()),
      new VirtualClock(),
      new TestApplicationContext(),
      new RecordingLogger(),
    );
    await sql(
      `INSERT INTO agboss_root_execution_queue
         (tenant_id, execution_id, thread_id, workflow, start_name, status, tenant_weight, queued_at, ended_at)
       VALUES ('default', 'old', 't', 'w', 's', $1, 1, now(), now())`,
      [ExecutionRecordStatus.Answered],
    );
    await sql("CREATE TABLE seen_bounds (milliseconds integer)");
    await sql(`CREATE FUNCTION see_bound() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO seen_bounds SELECT setting::integer FROM pg_settings WHERE name = 'statement_timeout';
        RETURN OLD;
      END $$`);
    await sql(`CREATE TRIGGER see_bound BEFORE DELETE ON agboss_root_execution_queue
      FOR EACH ROW EXECUTE FUNCTION see_bound()`);

    expect(await queue.deleteExpiredBefore(new Date("2100-01-01T00:00:00.000Z"))).toBe(1);

    expect(await sql("SELECT milliseconds FROM seen_bounds")).toEqual([
      { milliseconds: LONG_COMMAND_TIMEOUT },
    ]);
  });
});
