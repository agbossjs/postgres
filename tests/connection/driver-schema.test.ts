import { secret } from "@agboss/core";
import { StorageRole, type ResolvedSettings } from "@agboss/core/stores";
import { describe, expect, it } from "vitest";
import { inspectSchemaWithDriver, migrateWithDriver, PostgresDriver } from "../../src/driver.js";
import { migratePostgres } from "../../src/index.js";
import { migrationsIn } from "../../src/migrations/files.js";
import { freshSchema } from "../support/database.js";
import { historyOf, tablesOf } from "../support/schema-dump.js";

/**
 * The driver's schema commands (agbossjs/agboss#1624, #1617): `inspectSchema` for `agboss db status | check`, and `migrate` with
 * `dryRun` (what would be applied, nothing applied) and `onlineOnly` — on the settings the application's driver resolved.
 */
const resolvedOf = (url: string): ResolvedSettings => ({
  kind: "postgres",
  url: { reveal: () => url },
});

describe("the PostgresDriver's schema commands", () => {
  it("the driver offers inspectSchema and migrate", () => {
    const driver = PostgresDriver({ url: secret("POSTGRES_URL") });

    expect(driver.role).toBe(StorageRole.Database);
    expect(driver.inspectSchema).toBe(inspectSchemaWithDriver);
    expect(driver.migrate).toBe(migrateWithDriver);
  });

  it("inspectSchema reads the resolved settings' database", async () => {
    const url = await freshSchema();

    expect(await inspectSchemaWithDriver(resolvedOf(url))).toMatchObject({
      backend: "postgres",
      rollout: "uninitialized",
    });
    await migratePostgres({ url });
    expect(await inspectSchemaWithDriver(resolvedOf(url))).toMatchObject({ rollout: "current" });
  });

  it("a dry run names the steps it would apply and applies none, not even the history table", async () => {
    const url = await freshSchema();

    const run = await migrateWithDriver(resolvedOf(url), { allowLiveLeases: false, dryRun: true });

    expect(run.applied).toEqual(migrationsIn().map((file) => file.name));
    expect(await tablesOf(url)).toEqual([]);
  });

  it("a run applies the steps by name, and onlineOnly on a new database applies them all", async () => {
    const url = await freshSchema();

    const run = await migrateWithDriver(resolvedOf(url), {
      allowLiveLeases: false,
      onlineOnly: true,
    });

    expect(run.applied).toEqual(migrationsIn().map((file) => file.name));
    expect(await historyOf(url)).toHaveLength(migrationsIn().length);
    expect(
      (await migrateWithDriver(resolvedOf(url), { allowLiveLeases: false, dryRun: true })).applied,
    ).toEqual([]);
  });
});
