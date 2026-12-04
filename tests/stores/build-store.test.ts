import { describe, expect, it } from "vitest";
import { testDatabase } from "../support/database.js";
import { recordsOn } from "../support/stores.js";

/**
 * The build and snapshot store on a real PostgreSQL (agbossjs/agboss#1465): ranks are assigned one
 * per build even when two instances register at once, a stamp of a lower rank never replaces a
 * higher one however the two race, the sweep keeps what a live instance names, and the workflow
 * drift of a version is read from the builds' own configs.
 */
const database = testDatabase();

const registration = (application: string, buildId: string, snapshotHash = `hash-${buildId}`) => ({
  application,
  buildId,
  snapshotHash,
  snapshotFormatVersion: 2,
  payload: `{"build":"${buildId}"}`,
  workflowConfigs: { desk: { version: "1.0.0", configHash: `config-${buildId}` } },
});

describe("the build store", () => {
  it("two instances registering at once take two ranks, the same build twice keeps its rank", async () => {
    const [one, two] = [recordsOn(database.url()).builds, recordsOn(database.url()).builds];
    const [a, b] = await Promise.all([
      one.registerBuild(registration("race-ranks", "build-a")),
      two.registerBuild(registration("race-ranks", "build-b")),
    ]);

    expect(new Set([a.buildSequence, b.buildSequence])).toEqual(new Set([1, 2]));
    const again = await one.registerBuild(registration("race-ranks", "build-a"));
    expect(again).toMatchObject({ buildSequence: a.buildSequence, isNew: false });
  });

  it("a stamp of a lower rank never replaces a higher one, in either order", async () => {
    const builds = recordsOn(database.url()).builds;
    const low = await builds.registerBuild(registration("race-stamp", "low"));
    const high = await builds.registerBuild(registration("race-stamp", "high"));
    const stamp = (build: typeof low) => ({
      tenantId: "acme",
      rootExecutionId: "root-1",
      application: "race-stamp",
      build,
    });

    const outcomes = await Promise.all([
      builds.stampExecution(stamp(low)),
      builds.stampExecution(stamp(high)),
    ]);

    expect((await builds.executionBuild("acme", "root-1"))?.latest.buildId).toBe("high");
    expect(outcomes.find((outcome) => !outcome.isStamped)?.latest.buildId ?? "high").toBe("high");
  });

  it("activate moves a build to MAX + 1; the drift of a version with another config hash is reported", async () => {
    const builds = recordsOn(database.url()).builds;
    await builds.registerBuild(registration("rollback", "one"));
    await builds.registerBuild(registration("rollback", "two"));

    const activated = await builds.activateBuild("rollback", "one");
    const drifted = await builds.registerBuild(registration("rollback", "three"));

    expect(activated?.buildSequence).toBe(3);
    expect(drifted.drift).toEqual([
      { workflow: "desk", version: "1.0.0", configHash: "config-three" },
    ]);
    expect(await builds.activateBuild("rollback", "nobody")).toBeUndefined();
  });

  it("the sweep keeps the snapshot a live instance names and removes the rest", async () => {
    const builds = recordsOn(database.url()).builds;
    await builds.registerBuild(registration("sweeping", "live"));
    await builds.registerBuild(registration("sweeping", "dead"));
    await builds.heartbeatBuild({
      application: "sweeping",
      instanceId: "i-1",
      buildId: "live",
      snapshotHash: "hash-live",
      at: 1000,
    });

    expect(await builds.sweepSnapshots("sweeping", 500)).toBe(1);
    expect((await builds.listSnapshots("sweeping")).map((one) => one.snapshotHash)).toEqual([
      "hash-live",
    ]);
  });
});
