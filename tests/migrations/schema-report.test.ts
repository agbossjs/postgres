import { MigrationSafety } from "@agboss/core/stores";
import { describe, expect, it } from "vitest";
import type { MigrationFile } from "../../src/migrations/files.js";
import { schemaReportOf, type SchemaFacts } from "../../src/migrations/schema-report.js";

/**
 * The rollout a schema is in, judged from the history and what the database holds (agbossjs/agboss#1624): the core's SQLite
 * report's rules on PostgreSQL's migrations — no database is read.
 */
const step = (
  version: number,
  name: string,
  safety = MigrationSafety.StopRequired,
  checksum = `sum-${String(version)}`,
): MigrationFile => ({ version, name, sql: "", checksum, safety, minReaderVersion: version - 1 });

const FILES = [
  step(1, "baseline"),
  step(2, "steer"),
  step(3, "workers", MigrationSafety.OnlineSafe),
  step(4, "contract"),
];
const only = <T>(value: T | undefined): T => {
  if (value === undefined) throw new Error("no such step");
  return value;
};
const appliedTo = (version: number) =>
  FILES.slice(0, version).map(({ version: at, name, checksum }) => ({
    version: at,
    name,
    checksum,
  }));
const facts = (applied: SchemaFacts["applied"], more: Partial<SchemaFacts> = {}): SchemaFacts => ({
  applied,
  hasTables: applied.length > 0,
  liveLeases: 0,
  liveInstances: 0,
  ...more,
});
const report = (applied: SchemaFacts["applied"], more: Partial<SchemaFacts> = {}) =>
  schemaReportOf("postgres (schema t)", FILES, facts(applied, more));

describe("the report of a schema", () => {
  it("a schema at the newest step is current, with nothing pending", () => {
    expect(report(appliedTo(4))).toMatchObject({
      backend: "postgres",
      target: "postgres (schema t)",
      baseline: "baseline",
      appliedVersion: 4,
      expectedVersion: 4,
      pending: [],
      rollout: "current",
    });
    expect(report(appliedTo(4)).applied.map((one) => one.name)).toEqual([
      "baseline",
      "steer",
      "workers",
      "contract",
    ]);
  });

  it("no history and none of the package's tables is a new database: every step is pending", () => {
    const fresh = report([], { hasTables: false });

    expect(fresh).toMatchObject({ appliedVersion: 0, rollout: "uninitialized", applied: [] });
    expect(fresh.pending.map((one) => one.name)).toEqual([
      "baseline",
      "steer",
      "workers",
      "contract",
    ]);
  });

  it("tables with no history are no schema this package made: incompatible, nothing pending", () => {
    expect(report([], { hasTables: true })).toMatchObject({ rollout: "incompatible", pending: [] });
  });

  it("only online-safe steps pending is online-safe; one that stops the readers among them is stop-required", () => {
    expect(report(appliedTo(2))).toMatchObject({ rollout: "stop-required" });
    const online = schemaReportOf("t", FILES.slice(0, 3), facts(appliedTo(2)));

    expect(online.rollout).toBe("online-safe");
    expect(online.pending).toEqual([
      { version: 3, name: "workers", safety: MigrationSafety.OnlineSafe, minReaderVersion: 2 },
    ]);
  });

  it("a schema a newer package migrated is too-new, another release's baseline and a changed file are incompatible", () => {
    const newer = [...appliedTo(4), { version: 5, name: "later", checksum: "x" }];
    const otherBaseline = [{ ...only(appliedTo(1)[0]), name: "baseline_0_1_1" }];
    const changed = [only(appliedTo(1)[0]), { ...only(appliedTo(2)[1]), checksum: "edited" }];

    expect(report(newer)).toMatchObject({ rollout: "too-new", appliedVersion: 5, pending: [] });
    expect(report(otherBaseline)).toMatchObject({ rollout: "incompatible", pending: [] });
    expect(report(changed)).toMatchObject({ rollout: "incompatible", pending: [] });
  });

  it("what is live is told as counted", () => {
    expect(report(appliedTo(2), { liveLeases: 3, liveInstances: 2 })).toMatchObject({
      liveLeases: 3,
      liveInstances: 2,
    });
  });

  it("an applied step the package lacks or renamed is not listed among the applied", () => {
    const renamed = [only(appliedTo(1)[0]), { ...only(appliedTo(2)[1]), name: "other" }];

    expect(report(renamed).applied.map((one) => one.name)).toEqual(["baseline"]);
  });

  it("a package with no migrations has no baseline to name", () => {
    expect(schemaReportOf("t", [], facts([], { hasTables: false }))).not.toHaveProperty("baseline");
  });
});
