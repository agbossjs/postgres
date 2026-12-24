import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assertPeakUnder, PEAK_BOUND, sampleConnections } from "./connection-peak.js";
import { newSchemaName, onServer, serverUrl } from "./database.js";

/**
 * agbossjs/agboss#978 AC1 — the suite's connection bound is enforced by the global setup, so the
 * sampler it uses is held to what it promises: it sees connections opened while it samples, it
 * reports the most at once (not the last count), and the bound refuses a peak over it by name. The sampler counts one
 * database, so the test has one of its own: on the suite's, the other files' connections opened and closed while it counted.
 */
describe("agbossjs/agboss#978 AC1: the suite's peak of connections is counted and bounded", () => {
  const clients: pg.Client[] = [];
  const database = newSchemaName();
  const url = (): string => {
    const own = new URL(serverUrl());
    own.pathname = `/${database}`;
    return own.toString();
  };
  beforeAll(() => onServer(`CREATE DATABASE ${database}`));
  afterAll(async () => {
    await Promise.all(clients.map((client) => client.end().catch(() => undefined)));
    await onServer(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
  });

  const open = async (count: number): Promise<void> => {
    for (let index = 0; index < count; index += 1) {
      const client = new pg.Client({ connectionString: url() });
      clients.push(client);
      await client.connect();
    }
  };
  const closeAll = async (): Promise<void> => {
    await Promise.all(clients.splice(0).map((client) => client.end()));
  };

  it("AC1: reports the most connections held at once, after they closed again", async () => {
    const sampler = await sampleConnections(url());
    await open(7);
    // held until a turn of the sampler saw them and itself, whenever it comes: the server paces the looks
    while (sampler.peak() < 8) await onServer("SELECT pg_sleep(0.02)");
    await closeAll();

    const peak = await sampler.stop();

    expect(peak).toBe(8); // the seven and the sampler, nobody else has this database
    expect(peak).toBe(sampler.peak());
  });

  it("AC1: a peak over the bound is refused naming both numbers; one at it is not", () => {
    expect(() => {
      assertPeakUnder(PEAK_BOUND, PEAK_BOUND);
    }).not.toThrow();
    expect(() => {
      assertPeakUnder(PEAK_BOUND + 1, PEAK_BOUND);
    }).toThrow(
      new RegExp(`${String(PEAK_BOUND + 1)} connections.*bound of ${String(PEAK_BOUND)}`, "u"),
    );
  });

  it("AC1: the bound leaves CI's max_connections (100) a margin", () => {
    expect(PEAK_BOUND).toBeLessThanOrEqual(64);
  });
});
