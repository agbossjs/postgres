import { SchemaSetup } from "@agboss/core/stores";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import {
  migratePostgres,
  PostgresLiveLeasesError,
  PostgresStopRequiredError,
} from "../../src/index.js";
import { migrationsIn } from "../../src/migrations/files.js";
import { migrateWith } from "../../src/migrations/migrate.js";
import { checkSchema } from "../../src/migrations/schema-check.js";
import { freshSchema, onSchema } from "../support/database.js";
import { laterFile, migrationsFolder } from "../support/migration-folders.js";
import { historyOf, tablesOf } from "../support/schema-dump.js";

/**
 * The rollout of a step by its annotation (agbossjs/agboss#1617, ADR-0044): an online-safe step is applied with the previous
 * version's leases live and under `onlineOnly`; one that stops the readers is refused under `onlineOnly` before any step is
 * applied, and still waits for the leases. A new database is never refused: nobody reads an old schema there.
 */
const pools: pg.Pool[] = [];
afterAll(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.end()));
});

const EXPAND = {
  [laterFile(1, "expand")]: "-- agboss:safety online-safe\nCREATE TABLE expanded (id integer);",
};
/** The step that stops the readers, as the `offset`-th file after the package's newest. */
const contractAt = (offset: number) => ({
  [laterFile(offset, "contract")]: "CREATE TABLE contracted (id integer);",
});
const CONTRACT = contractAt(1);

const withFiles = (files: Record<string, string>) => migrationsIn(migrationsFolder(files));

/** A migrated schema with an execution lease live on the database's clock. */
async function schemaWithLiveLease(): Promise<string> {
  const url = await freshSchema();
  await migratePostgres({ url });
  await onSchema(
    url,
    `INSERT INTO agboss_execution_leases
       (tenant_id, root_execution_id, holder_instance_id, token, expires_at, released, finished, superseded)
     VALUES ('default', 'run-1', 'old-pod', 1, clock_timestamp() + interval '1 hour', false, false, false)`,
  );
  return url;
}

describe("an online-safe step", () => {
  it("is applied over a live lease: the previous version is meant to keep running", async () => {
    const url = await schemaWithLiveLease();

    const report = await migrateWith({ url }, withFiles(EXPAND));

    expect(report.applied.map((step) => step.name)).toEqual(["expand"]);
    expect(await tablesOf(url)).toContain("expanded");
  });

  it("is applied under onlineOnly", async () => {
    const url = await freshSchema();
    await migratePostgres({ url });

    const report = await migrateWith({ url, onlineOnly: true }, withFiles(EXPAND));

    expect(report.applied.map((step) => step.name)).toEqual(["expand"]);
  });

  it("a start that migrates does not wait for a live lease to lapse", async () => {
    const url = await schemaWithLiveLease();
    const pool = new pg.Pool({ connectionString: url, max: 1 });
    pools.push(pool);

    await checkSchema({
      url,
      pool,
      schemaSetup: SchemaSetup.MigrateOnStart,
      files: withFiles(EXPAND),
      leaseWait: { maxMs: 0, pollMs: 1 },
    });

    expect(await tablesOf(url)).toContain("expanded");
  });
});

describe("a step that stops the readers", () => {
  it("under onlineOnly refuses the run before any step is applied — not even an online one before it", async () => {
    const url = await freshSchema();
    await migratePostgres({ url });
    const before = await historyOf(url);

    const error = await migrateWith(
      { url, onlineOnly: true },
      withFiles({ ...EXPAND, ...contractAt(2) }),
    ).then(
      () => undefined,
      (reason: unknown) => reason,
    );

    expect(error).toBeInstanceOf(PostgresStopRequiredError);
    expect(error).toMatchObject({ code: "postgres.stop-required", steps: ["contract"] });
    expect(await historyOf(url)).toEqual(before);
    expect(await tablesOf(url)).not.toContain("expanded");
  });

  it("still waits for the leases: a live one refuses it, allowLiveLeases passes", async () => {
    const url = await schemaWithLiveLease();

    await expect(migrateWith({ url }, withFiles(CONTRACT))).rejects.toBeInstanceOf(
      PostgresLiveLeasesError,
    );
    const report = await migrateWith({ url, allowLiveLeases: true }, withFiles(CONTRACT));

    expect(report.applied.map((step) => step.name)).toEqual(["contract"]);
  });

  it("is applied to a new database even under onlineOnly: nobody reads an old schema there", async () => {
    const url = await freshSchema();

    const report = await migrateWith({ url, onlineOnly: true }, withFiles(CONTRACT));

    expect(report.applied).toHaveLength(migrationsIn().length + 1);
  });
});
