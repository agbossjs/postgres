import { emptyCheckpoint, type CheckpointMetadata } from "@langchain/langgraph-checkpoint";
import { describe, expect, it, vi } from "vitest";
import { PostgresCheckpointSaver } from "../../src/index.js";
import { GET_LATEST_BY_STEP } from "../../src/stores/checkpoints/checkpoint-rows.js";
import { onSchema, testDatabase } from "../support/database.js";
import { connectionTo } from "../support/stores.js";

/**
 * agbossjs/agboss#962: `latestByStep` — the newest checkpoint of a thread's namespace by
 * `(step, id)` — is two statements and no list, on 10 000 checkpoints; the index it walks is made
 * by the baseline migration, the step is stored in the row `put` writes, and its answer is the scan's.
 */
const database = testDatabase();
const at = (thread: string, namespace = "") => ({
  configurable: { thread_id: thread, checkpoint_ns: namespace },
});

/** Puts a checkpoint through the saver (one statement of its own: the step is in the row). */
const put = (
  saver: PostgresCheckpointSaver,
  where: ReturnType<typeof at>,
  id: string,
  step: number | undefined,
  version = (step ?? 0) + 1,
) =>
  saver.put(
    where,
    {
      ...emptyCheckpoint(),
      id,
      channel_values: { marker: `${id}@${String(step)}` },
      channel_versions: { marker: version },
    },
    // a checkpoint with no step: the metadata as an older writer left it
    step === undefined
      ? JSON.parse('{"source":"loop","parents":{}}')
      : ({ source: "loop", step, parents: {} } satisfies CheckpointMetadata),
    { marker: version },
  );

/** `count` checkpoints of `thread`, step = position, in one INSERT: the bytes are the JSON the saver's serde reads. */
const populate = (url: string, thread: string, count: number) =>
  onSchema(
    url,
    `INSERT INTO agboss_checkpoints (tenant_id, root_execution_id, thread_id, checkpoint_ns, checkpoint_id,
       checkpoint_type, checkpoint, metadata_type, metadata, step)
     SELECT 'default', $1, $1, '', 'id-' || lpad(n::text, 6, '0'), 'json',
            convert_to(jsonb_build_object('v', 4, 'id', 'id-' || lpad(n::text, 6, '0'), 'ts', '2026-01-01T00:00:00.000Z',
              'channel_values', '{}'::jsonb, 'channel_versions', '{}'::jsonb, 'versions_seen', '{}'::jsonb)::text, 'UTF8'),
            'json', convert_to(jsonb_build_object('source', 'loop', 'step', n, 'parents', '{}'::jsonb)::text, 'UTF8'), n
       FROM generate_series(0, $2::int - 1) AS n`,
    [thread, count],
  );

/** A step of a random history: now and then missing or fractional. */
function stepAt(next: () => number): number | undefined {
  if (next() < 0.15) return undefined;
  return next() < 0.15 ? 1.5 : Math.floor(next() * 6) - 1;
}

/** What the full scan answers: the newest by `(step, id by code unit)` of a listed namespace. */
async function scanned(saver: PostgresCheckpointSaver, place: ReturnType<typeof at>) {
  const listed = [];
  for await (const tuple of saver.list(place)) listed.push(tuple);
  const stepOf = (metadata: CheckpointMetadata | undefined): number =>
    typeof metadata?.step === "number" ? metadata.step : -2;
  const before = (a: string, b: string): number => (a < b ? 1 : a > b ? -1 : 0);
  listed.sort(
    (a, b) => stepOf(b.metadata) - stepOf(a.metadata) || before(a.checkpoint.id, b.checkpoint.id),
  );
  return listed[0]?.checkpoint.id;
}

describe("agbossjs/agboss#962: PostgresCheckpointSaver.latestByStep", () => {
  it("AC1: 10 000 checkpoints — two statements, the first an index walk with no sort and no scan", async () => {
    await populate(database.url(), "busy", 10_000);
    await onSchema(database.url(), "ANALYZE agboss_checkpoints");
    const connection = connectionTo(database.url());
    const saver = new PostgresCheckpointSaver(connection);
    const query = vi.spyOn(connection.pool, "query");

    const latest = await saver.latestByStep(at("busy"));

    expect(latest?.config.configurable?.checkpoint_id).toBe("id-009999");
    const statements = query.mock.calls.map(([text]) => (typeof text === "string" ? text : ""));
    expect(statements).toHaveLength(2);
    expect(statements[0]).toBe(GET_LATEST_BY_STEP);
    const { rows } = await onSchema(
      database.url(),
      `EXPLAIN SELECT checkpoint_id FROM agboss_checkpoints WHERE tenant_id = 'default' AND thread_id = 'busy' AND checkpoint_ns = ''
       ORDER BY step DESC, checkpoint_id DESC LIMIT 1`,
    );
    const plan = rows.map((row: Record<string, string>) => row["QUERY PLAN"]).join("\n");
    expect(plan).toContain("agboss_checkpoints_latest_by_step");
    expect(plan).not.toMatch(/Sort|Seq Scan/);
  });

  it("AC1: it answers what the full scan answers on random histories — ties by code unit, a missing or fractional step", async () => {
    const saver = new PostgresCheckpointSaver(connectionTo(database.url()));
    const ids = ["a", "b", "B", "Z", "a-1", "A-1", "0f", "zz", "m"];
    const places = [at("random"), at("random", "child")];
    let seed = 962;
    const next = (): number => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
    for (let round = 0; round < 40; round += 1) {
      const where = places[Math.floor(next() * places.length)] ?? at("random");
      await put(saver, where, ids[Math.floor(next() * ids.length)] ?? "a", stepAt(next));
      for (const place of places)
        expect((await saver.latestByStep(place))?.checkpoint.id).toBe(await scanned(saver, place));
    }
    expect(await saver.latestByStep(at("nobody"))).toBeUndefined();
  });

  it("AC1: a read while another connection writes is a whole stored checkpoint, never going back", async () => {
    const writer = new PostgresCheckpointSaver(connectionTo(database.url()));
    const reader = new PostgresCheckpointSaver(connectionTo(database.url()));
    let written = 0;
    const writes = (async () => {
      for (let step = 0; step < 30; step += 1) {
        await put(writer, at("live"), `id-${String(step).padStart(3, "0")}`, step);
        written = step + 1;
      }
    })();
    let seen = -1;
    while (written < 30) {
      const tuple = await reader.latestByStep(at("live"));
      if (tuple === undefined) continue;
      const step = Number(tuple.checkpoint.id.slice(3));
      expect(tuple.checkpoint.channel_values).toEqual({
        marker: `${tuple.checkpoint.id}@${String(step)}`,
      });
      expect(step).toBeGreaterThanOrEqual(seen);
      seen = step;
    }
    await writes;
    expect((await reader.latestByStep(at("live")))?.checkpoint.id).toBe("id-029");
  });
});

describe("agbossjs/postgres#129: latestByStep reads only a config that names a thread", () => {
  const stored = async () => {
    const saver = new PostgresCheckpointSaver(connectionTo(database.url()));
    await put(saver, at("5"), "id-a", 1);
    await put(saver, at("5", "7"), "id-b", 1);
    await put(saver, at("6", "child"), "id-c", 1);
    return saver;
  };

  it("answers the namespace of the config, and the empty one when it names none", async () => {
    const saver = await stored();

    expect((await saver.latestByStep({ configurable: { thread_id: "5" } }))?.checkpoint.id).toBe(
      "id-a",
    );
    expect((await saver.latestByStep(at("5", "7")))?.checkpoint.id).toBe("id-b");
    // the thread has nothing in the empty namespace: the other's is not the answer
    expect(await saver.latestByStep({ configurable: { thread_id: "6" } })).toBeUndefined();
  });

  it("answers nothing, and asks the database nothing, for a config with no thread, or one that is not text", async () => {
    const connection = connectionTo(database.url());
    const saver = new PostgresCheckpointSaver(connection);
    await put(saver, at("5"), "id-a", 1);
    await put(saver, at("5", "7"), "id-b", 1);
    const query = vi.spyOn(connection.pool, "query");

    expect(await saver.latestByStep({})).toBeUndefined();
    expect(await saver.latestByStep({ configurable: {} })).toBeUndefined();
    expect(await saver.latestByStep({ configurable: { checkpoint_ns: "" } })).toBeUndefined();
    // a number the driver would send as the text of the thread, and of the namespace
    expect(await saver.latestByStep({ configurable: { thread_id: 5 } })).toBeUndefined();
    expect(
      await saver.latestByStep({ configurable: { thread_id: "5", checkpoint_ns: 7 } }),
    ).toBeUndefined();
    expect(query).not.toHaveBeenCalled();
  });

  it("ping asks the connection, and fails as it fails", async () => {
    const connection = connectionTo(database.url());
    const saver = new PostgresCheckpointSaver(connection);
    const ping = vi.spyOn(connection, "ping").mockRejectedValue(new Error("no answer"));

    await expect(saver.ping()).rejects.toThrow("no answer");

    expect(ping).toHaveBeenCalledTimes(1);
  });
});
