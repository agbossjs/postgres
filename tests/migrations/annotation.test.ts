import { MigrationSafety } from "@agboss/core/stores";
import { describe, expect, it } from "vitest";
import { annotationOf } from "../../src/migrations/annotation.js";
import { migrationsIn } from "../../src/migrations/files.js";

/**
 * The comment lines that open a migration file (ADR-0044, agbossjs/agboss#1617): `agboss:safety` and `agboss:min-reader`.
 * A file with none is `stop-required` (fail-closed); a malformed one fails the load with the file's name.
 */
const file = (sql: string, version = 4) => ({ version, name: "a_step", sql });

describe("a migration's annotation", () => {
  it("a file with no annotation is stop-required, its own version the least reader", () => {
    expect(annotationOf(file("CREATE TABLE a (id integer);"))).toEqual({
      safety: MigrationSafety.StopRequired,
      minReaderVersion: 4,
    });
  });

  it("an online-safe step lets the version before it read, unless it says otherwise", () => {
    const online = "-- agboss:safety online-safe\nALTER TABLE a ADD COLUMN b integer;";

    expect(annotationOf(file(online))).toEqual({
      safety: MigrationSafety.OnlineSafe,
      minReaderVersion: 3,
    });
    expect(annotationOf(file(`-- agboss:min-reader 1\n${online}`))).toEqual({
      safety: MigrationSafety.OnlineSafe,
      minReaderVersion: 1,
    });
  });

  it("the directives are read from the leading comment block only, with blank lines and CRLF between", () => {
    const sql =
      "-- agboss:safety online-safe\r\n\r\n-- a note\r\n-- agboss:min-reader 2\r\nSELECT 1;";
    const later = "SELECT 1;\n-- agboss:safety online-safe\n";

    expect(annotationOf(file(sql))).toEqual({
      safety: MigrationSafety.OnlineSafe,
      minReaderVersion: 2,
    });
    expect(annotationOf(file(later)).safety).toBe(MigrationSafety.StopRequired);
  });

  it.each([
    [
      "an unknown directive",
      "-- agboss:safty online-safe\nSELECT 1;",
      /unknown directive "agboss:safty"/,
    ],
    [
      "a safety that is neither",
      "-- agboss:safety maybe\nSELECT 1;",
      /"agboss:safety maybe" is not/,
    ],
    [
      "a safety twice",
      "-- agboss:safety online-safe\n-- agboss:safety online-safe\n",
      /given twice/,
    ],
    ["a reader without a safety", "-- agboss:min-reader 2\nSELECT 1;", /without "agboss:safety"/],
    [
      "a reader that is no number",
      "-- agboss:safety online-safe\n-- agboss:min-reader x\n",
      /not a whole schema version/,
    ],
    [
      "a reader that is empty",
      "-- agboss:safety online-safe\n-- agboss:min-reader\n",
      /not a whole schema version/,
    ],
    [
      "a reader above the step",
      "-- agboss:safety online-safe\n-- agboss:min-reader 5\n",
      /from 0 to 4/,
    ],
  ])("%s fails the load, naming the file", (_name, sql, message) => {
    expect(() => annotationOf(file(sql))).toThrow(message);
    expect(() => annotationOf(file(sql))).toThrow(/migration a_step/);
  });
});

describe("the package's own migrations", () => {
  it("the two released ones are stop-required as they are; the 0.1.4 build workers column is online-safe from schema 2", () => {
    const [baseline, steer, workers] = migrationsIn();

    expect(baseline).toMatchObject({ safety: MigrationSafety.StopRequired, minReaderVersion: 1 });
    expect(steer).toMatchObject({ safety: MigrationSafety.StopRequired, minReaderVersion: 2 });
    expect(workers).toMatchObject({ safety: MigrationSafety.OnlineSafe, minReaderVersion: 2 });
  });

  it("the root queue and the execution streams are stop-required: a 0.1.3 instance beside them would erase neither", () => {
    const [, , , rootQueue, streams] = migrationsIn();

    expect(rootQueue).toMatchObject({ safety: MigrationSafety.StopRequired, minReaderVersion: 4 });
    expect(streams).toMatchObject({ safety: MigrationSafety.StopRequired, minReaderVersion: 5 });
  });
});
