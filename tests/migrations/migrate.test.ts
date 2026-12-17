import { describe, expect, it } from "vitest";
import {
  migratePostgres,
  PostgresMigrationChangedError,
  PostgresSchemaIncompatibleError,
  PostgresSchemaTooNewError,
} from "../../src/index.js";
import { migrationsIn } from "../../src/migrations/files.js";
import { MIGRATION_LOCK_KEY, migrateWith } from "../../src/migrations/migrate.js";
import { freshSchema, onSchema, serverUrl, urlOnSchema } from "../support/database.js";
import { migrationsFolder } from "../support/migration-folders.js";
import { historyOf, schemaDumpOf, tablesOf } from "../support/schema-dump.js";

const PACKAGE_MIGRATIONS = ["1:baseline_0_1_2", "2:0_1_3_steer_fence"];

/** Two later releases' migrations: the package's newest is 0002, so the next ones are 0003 and 0004. */
const LATER = {
  "0003_second_release.sql": "CREATE TABLE second_release (id integer);",
  "0004_third_release.sql": "CREATE TABLE third_release (id integer);",
};

const rejectionOf = async (call: Promise<unknown>): Promise<unknown> =>
  call.then(
    () => {
      throw new Error("resolved: it should have failed");
    },
    (error: unknown) => error,
  );

describe("migratePostgres (AC5)", () => {
  it("AC5: a second run changes nothing", async () => {
    const url = await freshSchema();

    const first = await migratePostgres({ url });
    const dumped = await schemaDumpOf(url);
    const second = await migratePostgres({ url });

    expect(first.applied.map((m) => `${String(m.version)}:${m.name}`)).toEqual(PACKAGE_MIGRATIONS);
    expect(first.version).toBe(2);
    expect(second).toEqual({ ...first, applied: [] });
    expect(await schemaDumpOf(url)).toBe(dumped);
    expect(await historyOf(url)).toEqual(PACKAGE_MIGRATIONS);
  });

  it("creates every store's tables, the checkpoint tables among them, in the URL's schema", async () => {
    const url = await freshSchema();

    const report = await migratePostgres({ url });

    expect(report.schema).toMatch(/^t_[0-9a-f]{12}$/);
    expect(await tablesOf(url)).toEqual([
      "agboss_a2a_direct_messages",
      "agboss_a2a_messages",
      "agboss_a2a_tasks",
      "agboss_actor_rewrites",
      "agboss_build_instances",
      "agboss_builds",
      "agboss_checkpoint_writes",
      "agboss_checkpoints",
      "agboss_child_execution_queue",
      "agboss_cost_counters",
      "agboss_cost_entries",
      "agboss_cost_entries_pruned",
      "agboss_cost_max_spend",
      "agboss_erasure_blocks",
      "agboss_erasure_jobs",
      "agboss_execution_builds",
      "agboss_execution_history",
      "agboss_execution_ids",
      "agboss_execution_lease_events",
      "agboss_execution_leases",
      "agboss_execution_records",
      "agboss_execution_summaries",
      "agboss_execution_tree_keys",
      "agboss_fenced_effect_business_results",
      "agboss_fenced_effect_marks",
      "agboss_fenced_effect_results",
      "agboss_mesh_requests",
      "agboss_outbound_calls",
      "agboss_pause_answers",
      "agboss_pause_notices",
      "agboss_paused_executions",
      "agboss_pauses",
      "agboss_rate_limit_keys",
      "agboss_rate_limit_pauses",
      "agboss_rate_limit_slots",
      "agboss_rate_limit_window_buckets",
      "agboss_schema_migrations",
      "agboss_snapshots",
      "agboss_thread_status_transitions",
      "agboss_threads",
      "agboss_tree_fences",
    ]);
  });

  it("concurrent runs serialize: one applies every migration, the others nothing", async () => {
    const url = await freshSchema();

    const reports = await Promise.all([1, 2, 3].map(() => migratePostgres({ url })));

    const applied = reports.map((report) => report.applied.length).sort();
    expect(applied).toEqual([0, 0, PACKAGE_MIGRATIONS.length]);
    expect(await historyOf(url)).toEqual(PACKAGE_MIGRATIONS);
  });

  it("a run waits for another one holding the schema's lock", async () => {
    const url = await freshSchema();
    const pg = await import("pg");
    const holder = new pg.default.Client({ connectionString: url });
    await holder.connect();
    await holder.query("SELECT pg_advisory_lock($1, hashtext(current_schema()))", [
      MIGRATION_LOCK_KEY,
    ]);
    let isDone = false;

    const run = migratePostgres({ url }).then((report) => {
      isDone = true;
      return report;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const doneWhileLocked = isDone;
    await holder.query("SELECT pg_advisory_unlock($1, hashtext(current_schema()))", [
      MIGRATION_LOCK_KEY,
    ]);
    await holder.end();

    expect(doneWhileLocked).toBe(false);
    expect((await run).applied).toHaveLength(PACKAGE_MIGRATIONS.length);
  });

  it("a migration changed after it was applied fails the run, and nothing more is applied", async () => {
    const url = await freshSchema();
    await migratePostgres({ url });
    const changed = migrationsFolder({
      "0001_baseline_0_1_2.sql": "CREATE TABLE edited_after_release (id integer);",
      "0003_after_it.sql": "CREATE TABLE after_it (id integer);",
    });

    const error = await rejectionOf(migrateWith({ url }, migrationsIn(changed)));

    expect(error).toBeInstanceOf(PostgresMigrationChangedError);
    expect(error).toMatchObject({
      code: "postgres.migration-changed",
      version: 1,
      migration: "baseline_0_1_2",
    });
    expect(await historyOf(url)).toEqual(PACKAGE_MIGRATIONS);
    expect(await tablesOf(url)).not.toContain("after_it");
  });

  it("an applied migration renamed in the package fails the run", async () => {
    const url = await freshSchema();
    await migrateWith(
      { url },
      migrationsIn(
        migrationsFolder({ "0003_second_release.sql": LATER["0003_second_release.sql"] }),
      ),
    );
    const renamed = migrationsFolder({ "0003_second.sql": LATER["0003_second_release.sql"] });

    await expect(migrateWith({ url }, migrationsIn(renamed))).rejects.toBeInstanceOf(
      PostgresMigrationChangedError,
    );
  });

  it("the baseline renamed in the package is another release's schema: PostgresSchemaIncompatibleError", async () => {
    const url = await freshSchema();
    await migratePostgres({ url });
    const sql = migrationsIn()[0]?.sql ?? "";
    const renamed = migrationsFolder({
      "0001_baseline_0_1_2.sql": null,
      "0001_baseline.sql": sql,
    });

    await expect(migrateWith({ url }, migrationsIn(renamed))).rejects.toBeInstanceOf(
      PostgresSchemaIncompatibleError,
    );
  });

  it("a database a newer package migrated fails the run: PostgresSchemaTooNewError", async () => {
    const url = await freshSchema();
    const newer = migrationsFolder({
      "0003_later_feature.sql": "CREATE TABLE later (id integer);",
    });
    await migrateWith({ url }, migrationsIn(newer));

    const error = await rejectionOf(migratePostgres({ url }));

    expect(error).toBeInstanceOf(PostgresSchemaTooNewError);
    expect(error).toMatchObject({ code: "postgres.schema-too-new", applied: 3, expected: 2 });
  });

  it("a failing migration is rolled back alone: the baseline before it stays applied", async () => {
    const url = await freshSchema();
    const broken = migrationsFolder({
      "0003_broken.sql": "CREATE TABLE half_made (id integer); SELECT no_such_function();",
    });

    await expect(migrateWith({ url }, migrationsIn(broken))).rejects.toThrow(/no_such_function/);

    expect(await historyOf(url)).toEqual(PACKAGE_MIGRATIONS);
    expect(await tablesOf(url)).not.toContain("half_made");
  });

  it("the migrations of a run are applied after the ones already there", async () => {
    const url = await freshSchema();
    await migratePostgres({ url });

    const report = await migrateWith({ url }, migrationsIn(migrationsFolder(LATER)));

    expect(report.applied).toEqual([
      { version: 3, name: "second_release" },
      { version: 4, name: "third_release" },
    ]);
  });

  it("an aborted signal stops the run before it connects", async () => {
    const url = await freshSchema();
    const controller = new AbortController();
    controller.abort(new Error("the Job was stopped"));

    await expect(migratePostgres({ url, signal: controller.signal })).rejects.toThrow(
      "the Job was stopped",
    );
    expect(await tablesOf(url)).toEqual([]);
  });

  it("a signal aborted during the run stops it before its next migration", async () => {
    const url = await freshSchema();
    const controller = new AbortController();
    let checks = 0;
    // the run checks its signal before it connects, under the lock, then before each migration
    Object.defineProperty(controller.signal, "throwIfAborted", {
      value: () => {
        checks += 1;
        if (checks === 6) throw new Error("stopped after three migrations");
      },
    });

    await expect(
      migrateWith({ url, signal: controller.signal }, migrationsIn(migrationsFolder(LATER))),
    ).rejects.toThrow("stopped after three migrations");
    expect(await historyOf(url)).toEqual([...PACKAGE_MIGRATIONS, "3:second_release"]);
  });

  it("a search_path naming no existing schema fails the run, saying so", async () => {
    const url = urlOnSchema(serverUrl(), "t_no_such_schema");

    await expect(migratePostgres({ url })).rejects.toThrow(
      "the connection's search_path names no existing schema",
    );
  });

  it("an unreachable database rejects the run", async () => {
    await expect(
      migratePostgres({ url: "postgres://postgres:pw@127.0.0.1:1/postgres" }),
    ).rejects.toThrow();
  });

  it("the history is the package's: every version, name and checksum", async () => {
    const url = await freshSchema();
    await migratePostgres({ url });

    const { rows } = await onSchema(
      url,
      "SELECT version, name, checksum FROM agboss_schema_migrations ORDER BY version",
    );

    expect(rows).toEqual(
      migrationsIn().map(({ version, name, checksum }) => ({ version, name, checksum })),
    );
  });
});
