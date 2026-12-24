import { StoreClock, StoreTimeSource } from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import {
  migratePostgres,
  PostgresExecutionLeaseRepository,
  PostgresLiveLeasesError,
} from "../../src/index.js";
import { migrationsIn } from "../../src/migrations/files.js";
import { migrateWith } from "../../src/migrations/migrate.js";
import { TestApplicationContext } from "../support/application-context.js";
import { freshSchema, onSchema } from "../support/database.js";
import { migrationsFolder } from "../support/migration-folders.js";
import { historyOf, schemaDumpOf } from "../support/schema-dump.js";
import { connectionTo } from "../support/stores.js";

/**
 * AC1 of agbossjs/postgres#154: a 0.1.2 database — `0001_baseline_0_1_2` applied, rows in it — upgraded by the package's
 * migrations applies `0002_0_1_3_steer_fence` alone: `pending_steer` on every fence row, NULL, the rows kept; the pause
 * id's index; a second run changes nothing; and the stores of 0.1.3 run on the upgraded schema as on a fresh one.
 */
const ONLY_BASELINE = {
  "0002_0_1_3_steer_fence.sql": null,
  "0003_0_1_4_build_workers.sql": null,
  "0004_0_1_4_root_queue.sql": null,
  "0005_0_1_4_execution_stream.sql": null,
};

const columnsOf = async (url: string, table: string): Promise<Record<string, unknown>[]> =>
  (
    await onSchema(
      url,
      `SELECT column_name, data_type, is_nullable FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = $1 AND column_name = 'pending_steer'`,
      [table],
    )
  ).rows as Record<string, unknown>[];

describe("upgrading a 0.1.2 database to 0.1.3", () => {
  it("applies 0002 alone over the baseline: pending_steer NULL on the kept rows, the pause id's index, a rerun changes nothing", async () => {
    const url = await freshSchema();
    await migrateWith({ url }, migrationsIn(migrationsFolder(ONLY_BASELINE)));
    await onSchema(
      url,
      `INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, external_pause_reason, owner_id)
       VALUES ('t', 'r1', 'look', 'o1')`,
    );
    expect(await historyOf(url)).toEqual(["1:baseline_0_1_2"]);

    const report = await migratePostgres({ url });
    const dumped = await schemaDumpOf(url);
    const again = await migratePostgres({ url });

    // the package has later migrations (0.1.4): they follow 0002 in the same run
    expect(report.applied.slice(0, 1)).toEqual([{ version: 2, name: "0_1_3_steer_fence" }]);
    expect(again.applied).toEqual([]);
    expect(await schemaDumpOf(url)).toBe(dumped);
    expect((await historyOf(url)).slice(0, 2)).toEqual(["1:baseline_0_1_2", "2:0_1_3_steer_fence"]);
    expect(await columnsOf(url, "agboss_tree_fences")).toEqual([
      { column_name: "pending_steer", data_type: "jsonb", is_nullable: "YES" },
    ]);
    expect(
      (
        await onSchema(
          url,
          "SELECT external_pause_reason, owner_id, pending_steer FROM agboss_tree_fences",
        )
      ).rows,
    ).toEqual([{ external_pause_reason: "look", owner_id: "o1", pending_steer: null }]);
    expect(
      (
        await onSchema(
          url,
          "SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'agboss_pauses_by_pause_id'",
        )
      ).rows.map((row: { indexdef: string }) => row.indexdef.replace(/^.* USING /, "")),
    ).toEqual(["btree (pause_id, seq)"]);
  });

  it("the upgraded schema is the fresh one, and a steer runs on it", async () => {
    const upgraded = await freshSchema();
    await migrateWith({ url: upgraded }, migrationsIn(migrationsFolder(ONLY_BASELINE)));
    await migratePostgres({ url: upgraded });
    const fresh = await freshSchema();
    await migratePostgres({ url: fresh });

    // the index definitions name their schema: each its own
    const shape = async (url: string) =>
      (await schemaDumpOf(url)).replaceAll(/t_[0-9a-f]{12}/g, "s");
    expect(await shape(upgraded)).toBe(await shape(fresh));
    const leases = new PostgresExecutionLeaseRepository(
      connectionTo(upgraded, 2),
      new StoreClock(StoreTimeSource.Test, new VirtualClock()),
      new TestApplicationContext(),
    );
    const tree = { tenantId: "t", rootExecutionId: "r1" };
    await leases.recordSteer(tree, {
      steer: {
        steerId: "s-1",
        maskedInstruction: "be brief",
        createdAt: "2026-12-13T10:00:00.000Z",
      },
      transition: { tenantId: "t", threadId: "th", actor: "ops", reason: "steer s-1" },
    });
    expect((await leases.pendingSteerOf(tree))?.steerId).toBe("s-1");
  });

  it("an instance of 0.1.2 still holding a lease: the upgrade is refused, 0002 not applied (ADR-0034)", async () => {
    // the database's only applied migration is its newest: a run over it is an upgrade, its leases guarded
    const url = await freshSchema();
    await migrateWith({ url }, migrationsIn(migrationsFolder(ONLY_BASELINE)));
    await onSchema(
      url,
      `INSERT INTO agboss_execution_leases
         (tenant_id, root_execution_id, holder_instance_id, token, expires_at, released, finished, superseded)
       VALUES ('default', 'run-1', 'pod-0-1-2', 1, clock_timestamp() + interval '1 hour', false, false, false)`,
    );

    const error = await migratePostgres({ url }).then(
      () => undefined,
      (reason: unknown) => reason,
    );

    expect(error).toBeInstanceOf(PostgresLiveLeasesError);
    expect(error).toMatchObject({ count: 1, holders: ["pod-0-1-2"] });
    expect(await historyOf(url)).toEqual(["1:baseline_0_1_2"]);
  });

  it("0002 reruns on a database that already has it (every statement IF NOT EXISTS)", async () => {
    const url = await freshSchema();
    await migratePostgres({ url });
    const [steerFence] = migrationsIn().filter((file) => file.version === 2);

    await onSchema(url, steerFence?.sql ?? "SELECT missing");

    expect(await columnsOf(url, "agboss_tree_fences")).toHaveLength(1);
  });
});
