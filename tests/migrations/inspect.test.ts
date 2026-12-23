import { MigrationSafety, type StorageSchemaReport } from "@agboss/core/stores";
import { describe, expect, it } from "vitest";
import { inspectedPostgresSchema, migratePostgres } from "../../src/index.js";
import { inspectedSchemaOf } from "../../src/migrations/inspect.js";
import { migrationsIn } from "../../src/migrations/files.js";
import { migrateWith } from "../../src/migrations/migrate.js";
import { freshSchema, onSchema, serverUrl, newSchemaName } from "../support/database.js";
import { laterFile, migrationsFolder, NEWEST_VERSION } from "../support/migration-folders.js";
import { historyOf, tablesOf } from "../support/schema-dump.js";

/**
 * `agboss db status | check` on PostgreSQL (agbossjs/agboss#1624, ADR-0044): the schema read, never changed — what is applied
 * and pending, whether the pending steps are online-safe, and what is live. A read creates nothing: no schema, no history.
 */
const PACKAGE = migrationsIn();

/** The package's migrations up to `version` (a database of an older release). */
const upTo = (version: number) => PACKAGE.filter((file) => file.version <= version);

const inspect = (url: string, files = PACKAGE): Promise<StorageSchemaReport> =>
  inspectedSchemaOf({ url }, files);

describe("inspectedPostgresSchema", () => {
  it("an empty schema is uninitialized, every step pending, and the read creates nothing", async () => {
    const url = await freshSchema();

    const report = await inspect(url);

    expect(report).toMatchObject({
      backend: "postgres",
      baseline: PACKAGE[0]?.name,
      appliedVersion: 0,
      expectedVersion: NEWEST_VERSION,
      rollout: "uninitialized",
      liveLeases: 0,
      liveInstances: 0,
      applied: [],
    });
    expect(report.pending.map((step) => step.name)).toEqual(PACKAGE.map((file) => file.name));
    expect(report.target).toMatch(/^postgres \(schema t_[0-9a-f]{12}\)$/);
    expect(await tablesOf(url)).toEqual([]);
  });

  it("a migrated schema is current; its steps carry the safety and the reader the files annotate", async () => {
    const url = await freshSchema();
    await migratePostgres({ url });

    const report = await inspect(url);

    expect(report).toMatchObject({
      appliedVersion: NEWEST_VERSION,
      rollout: "current",
      pending: [],
    });
    expect(report.applied.at(-1)).toMatchObject({
      version: NEWEST_VERSION,
      safety: PACKAGE.at(-1)?.safety,
      minReaderVersion: PACKAGE.at(-1)?.minReaderVersion,
    });
  });

  it("a database of the release before has the 0.1.4 steps pending, the first of them online-safe", async () => {
    const url = await freshSchema();
    await migrateWith({ url }, upTo(2));

    const report = await inspect(url);

    expect(report).toMatchObject({ appliedVersion: 2, expectedVersion: NEWEST_VERSION });
    expect(report.applied.map((step) => step.version)).toEqual([1, 2]);
    expect(report.pending[0]).toMatchObject({
      version: 3,
      safety: MigrationSafety.OnlineSafe,
      minReaderVersion: 2,
    });
    expect(await historyOf(url)).toHaveLength(2);
  });

  it("online-safe while every pending step is, stop-required once one stops the readers", async () => {
    const url = await freshSchema();
    await migratePostgres({ url });
    const expand = { [laterFile(1, "expand")]: "-- agboss:safety online-safe\nSELECT 1;" };
    const contract = { [laterFile(2, "contract")]: "SELECT 1;" };

    const online = await inspect(url, migrationsIn(migrationsFolder(expand)));
    const stopping = await inspect(url, migrationsIn(migrationsFolder({ ...expand, ...contract })));

    expect(online.rollout).toBe("online-safe");
    expect(online.pending.map((step) => step.name)).toEqual(["expand"]);
    expect(stopping.rollout).toBe("stop-required");
    expect(stopping.pending.map((step) => step.safety)).toEqual([
      MigrationSafety.OnlineSafe,
      MigrationSafety.StopRequired,
    ]);
  });

  it("a schema a newer package migrated is too-new; another release's baseline and tables with no history are incompatible", async () => {
    const newer = await freshSchema();
    await migrateWith(
      { url: newer },
      migrationsIn(migrationsFolder({ [laterFile(1, "later")]: "SELECT 1;" })),
    );
    const other = await freshSchema();
    await migratePostgres({ url: other });
    await onSchema(
      other,
      "UPDATE agboss_schema_migrations SET name = 'baseline_0_1_1' WHERE version = 1",
    );
    const orphan = await freshSchema();
    await onSchema(orphan, "CREATE TABLE agboss_execution_records (id text)");

    expect(await inspect(newer)).toMatchObject({
      rollout: "too-new",
      appliedVersion: NEWEST_VERSION + 1,
    });
    expect(await inspect(other)).toMatchObject({ rollout: "incompatible" });
    expect(await inspect(orphan)).toMatchObject({
      rollout: "incompatible",
      appliedVersion: 0,
      pending: [],
    });
  });

  it("the live leases and the instances that beat lately are counted, on the database's clock", async () => {
    const url = await freshSchema();
    await migratePostgres({ url });
    await onSchema(
      url,
      `INSERT INTO agboss_execution_leases
         (tenant_id, root_execution_id, holder_instance_id, token, expires_at, released, finished, superseded)
       VALUES ('default', 'run-1', 'pod-a', 1, clock_timestamp() + interval '1 hour', false, false, false),
              ('default', 'run-2', 'pod-b', 1, clock_timestamp() - interval '1 hour', false, false, false)`,
    );
    await onSchema(
      url,
      `INSERT INTO agboss_build_instances (application_name, instance_id, build_id, snapshot_hash, beat_at)
       VALUES ('app', 'live', 'b', 'h', (extract(epoch FROM clock_timestamp()) * 1000)::bigint),
              ('app', 'gone', 'b', 'h', (extract(epoch FROM clock_timestamp()) * 1000)::bigint - 3600000)`,
    );

    expect(await inspect(url)).toMatchObject({ liveLeases: 1, liveInstances: 1 });
  });

  it("a schema the URL names that is not there, and one the driver is given by name, are uninitialized and stay not there", async () => {
    const url = await freshSchema();
    const named = newSchemaName();

    const report = await inspectedPostgresSchema({ url: serverUrl(), schema: named });

    expect(report).toMatchObject({ rollout: "uninitialized", appliedVersion: 0 });
    expect(report.target).toBe(`postgres (schema ${named})`);
    const { rows } = await onSchema(url, "SELECT 1 FROM pg_namespace WHERE nspname = $1", [named]);
    expect(rows).toEqual([]);
  });
});
