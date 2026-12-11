import { ActorKeyring } from "@agboss/core";
import { ActorKeyMismatchError, ActorKeyMissingError, ActorShape } from "@agboss/core/stores";
import { describe, expect, it } from "vitest";
import { guardedValue } from "../../src/stores/actors/postgres-actors.js";
import { guardedPause } from "../../src/stores/actors/pause-actors.js";
import {
  lockedExclusiveForActors,
  lockedSharedForActors,
} from "../../src/stores/actors/actor-locks.js";
import {
  ANONYMISE_BATCH,
  ANSWERS_ACTORS,
  anonymisedActor,
  PAUSES_ACTORS,
  NOTICES_ACTORS,
} from "../../src/stores/actors/anonymise.js";
import { guardedWrite, PostgresActors } from "../../src/stores/actors/postgres-actors.js";
import { pauseOf } from "../support/assumed.js";
import { scriptedPool, type Respond, type Sent } from "./recorded-pool.js";

/**
 * The actor machinery with no database (agbossjs/agboss#1471): the statements a pool that answers what each test scripts is
 * sent. The write guard reads the tenant's rewrites in the write's own transaction under the tenant's shared actor lock; the
 * anonymisation records the rewrite under the exclusive one, then rewrites the rows the `actor_ids` index names, a mailbox's
 * recipient with them.
 */
const TENANT = "acme";
const ring = new ActorKeyring({ key: "test-root-key" });
const [HASH = ""] = ring.lookupHashesOf(TENANT, "ann");

const BOOK = (rows: { has_any: boolean; has_unreadable?: boolean; rewrites?: object[] }) => [
  { has_unreadable: false, rewrites: [], ...rows },
];
const isBook = (sql: string): boolean => sql.includes("AS has_any");

async function clientOn(respond: Respond, isBound = true) {
  const { pool, sent } = scriptedPool(respond);
  const client = await pool.connect();
  const actors = new PostgresActors();
  if (isBound) actors.keyring = ring;
  Reflect.set(client, "actors", actors);
  return { client, sent, pool };
}

describe("the write guard", () => {
  it("a tenant with no rewrite: the value as it is, read under the shared lock, its ids as the column keeps them", async () => {
    const { client, sent } = await clientOn((sql) =>
      isBook(sql) ? BOOK({ has_any: false }) : undefined,
    );

    const [written] = await guardedWrite(client, TENANT, [[ActorShape.Transition, "a\u0000b"]]);

    expect(written).toEqual({ value: "a\u0000b", ids: ["a0b"] });
    expect(sent[0]?.sql).toContain("pg_advisory_xact_lock_shared");
    expect(sent[1]?.values).toEqual([
      TENANT,
      ring.keyChecks(),
      [...ring.lookupHashesOf(TENANT, "a\u0000b")],
    ]);
  });

  it("an anonymised actor never comes back under its id: the pseudonym is written and named", async () => {
    const { client } = await clientOn((sql) =>
      isBook(sql)
        ? BOOK({ has_any: true, rewrites: [{ hash: HASH, pseudonym: "anon:1", org: false }] })
        : undefined,
    );
    const pause = { assignees: ["ann", "bob"], trail: [] };

    const [written] = await guardedWrite(client, TENANT, [[ActorShape.Pause, pause]]);

    expect(written?.value).toEqual({ assignees: ["anon:1", "bob"], trail: [] });
    expect(written?.ids).toEqual(["anon:1", "bob"]);
  });

  it("a tenant whose rewrites no key of this instance reads fails closed, and so does one with rewrites and no key bound", async () => {
    const unreadable = await clientOn((sql) =>
      isBook(sql) ? BOOK({ has_any: true, has_unreadable: true }) : undefined,
    );
    const unbound = await clientOn(
      (sql) => (isBook(sql) ? BOOK({ has_any: true }) : undefined),
      false,
    );

    await expect(
      guardedWrite(unreadable.client, TENANT, [[ActorShape.Transition, "x"]]),
    ).rejects.toBeInstanceOf(ActorKeyMismatchError);
    await expect(
      guardedWrite(unbound.client, TENANT, [[ActorShape.Transition, "x"]]),
    ).rejects.toBeInstanceOf(ActorKeyMissingError);
  });

  it("a client the pool did not make is not guarded and asks nothing", async () => {
    const { pool, sent } = scriptedPool(() => undefined);
    const client = await pool.connect();

    const [written] = await guardedWrite(client, TENANT, [[ActorShape.Transition, "ann"]]);

    expect(written).toEqual({ value: "ann", ids: ["ann"] });
    expect(sent).toEqual([]);
  });

  it("the exclusive actor lock is a try-lock that gives up after its tries, sleeping in the database between them", async () => {
    const { client, sent } = await clientOn((sql) =>
      sql.includes("pg_try_advisory") ? [{ got: false }] : undefined,
    );

    expect(await lockedExclusiveForActors(client, TENANT, 3)).toBe(false);

    expect(sent.filter(({ sql }) => sql.includes("pg_try_advisory_xact_lock"))).toHaveLength(3);
    expect(sent.filter(({ sql }) => sql.includes("pg_sleep"))).toHaveLength(3);
    for (const { values } of sent.filter(({ sql }) => sql.includes("pg_try_advisory_xact_lock")))
      expect(values).toEqual([TENANT]);
    for (const { values } of sent.filter(({ sql }) => sql.includes("pg_sleep")))
      expect(values).toEqual([50]);
  });

  it("the exclusive lock is got on the first try without a sleep, and the shared one is asked for the tenant", async () => {
    const { client, sent } = await clientOn((sql) =>
      sql.includes("pg_try_advisory") ? [{ got: true }] : undefined,
    );

    expect(await lockedExclusiveForActors(client, TENANT, 1)).toBe(true);
    expect(await lockedExclusiveForActors(client, TENANT, 0)).toBe(false);
    await lockedSharedForActors(client, TENANT);

    expect(sent.filter(({ sql }) => sql.includes("pg_sleep"))).toHaveLength(0);
    expect(sent.filter(({ sql }) => sql.includes("pg_try_advisory"))).toHaveLength(1);
    expect(sent.at(-1)?.values).toEqual([TENANT]);
  });

  it("a key not bound asks the rewrites with no key checks and no hashes", async () => {
    const { client, sent } = await clientOn(
      (sql) => (isBook(sql) ? BOOK({ has_any: false }) : undefined),
      false,
    );

    await guardedWrite(client, TENANT, [[ActorShape.Transition, "ann"]]);

    expect(sent.find(({ sql }) => isBook(sql))?.values).toEqual([TENANT, [], []]);
  });

  it("a rotated key: the previous key's rewrite is found when the current key's hash has none", async () => {
    const rotated = new ActorKeyring({ key: "new-root", previousKey: "test-root-key" });
    const { client } = await clientOn((sql) =>
      isBook(sql)
        ? BOOK({ has_any: true, rewrites: [{ hash: HASH, pseudonym: "anon:old", org: true }] })
        : undefined,
    );
    Reflect.get(client, "actors").keyring = rotated;

    const [written] = await guardedWrite(client, TENANT, [[ActorShape.Transition, "ann"]]);

    expect(written).toEqual({ value: "anon:old", ids: ["anon:old"] });
  });
});

const REQUEST = {
  tenantId: TENANT,
  actorId: "ann",
  keyring: ring,
  rewrite: {
    lookupHash: HASH,
    pseudonym: "anon:1",
    anonymiseOrgId: false,
    keyChecks: ring.keyChecks(),
  },
};

const rewritten = (sent: readonly Sent[], table: string): Sent[] =>
  sent.filter(({ sql }) => sql.startsWith(`UPDATE ${table}`));

describe("anonymiseActor", () => {
  it("records the rewrite under the exclusive lock first, then rewrites the rows the index names and re-makes their ids", async () => {
    const { pool, sent } = scriptedPool((sql) => {
      if (sql.includes("pg_try_advisory_xact_lock")) return [{ got: true }];
      if (sql.startsWith("SELECT pause_id, record FROM agboss_pauses"))
        return [{ pause_id: "p-1", record: { assignees: ["ann", "bob"], trail: [] } }];
      if (sql.startsWith("UPDATE")) return [{}];
      return undefined;
    });

    const counts = await anonymisedActor(pool, [PAUSES_ACTORS], REQUEST);

    expect(counts).toEqual({ agboss_pauses: 1 });
    const recorded = sent.findIndex(({ sql }) =>
      sql.startsWith("INSERT INTO agboss_actor_rewrites"),
    );
    const selected = sent.findIndex(({ sql }) => sql.startsWith("SELECT pause_id, record"));
    expect(recorded).toBeGreaterThan(0);
    expect(selected).toBeGreaterThan(recorded);
    expect(sent[recorded]?.values).toEqual([TENANT, HASH, "anon:1", false, ring.keyChecks()]);
    expect(sent[selected]?.sql).toMatch(/actor_ids @> ARRAY\[\$2\]::text\[\][\s\S]*FOR UPDATE$/u);
    expect(sent[selected]?.values).toEqual([TENANT, "ann"]);
    const [update] = rewritten(sent, "agboss_pauses");
    expect(JSON.parse(String(update?.values[2]))).toEqual({
      assignees: ["anon:1", "bob"],
      trail: [],
    });
    expect(update?.values[3]).toEqual(["anon:1", "bob"]);
  });

  it("a mailbox of the actor moves to its pseudonym: no raw id stays in the recipient", async () => {
    const { pool, sent } = scriptedPool((sql) => {
      if (sql.includes("pg_try_advisory_xact_lock")) return [{ got: true }];
      if (sql.startsWith("SELECT pause_id, recipient, notices, delivered"))
        return [
          {
            pause_id: "p-1",
            recipient: "ann",
            notices: [{ kind: "opened", seq: 1 }],
            delivered: 0,
          },
        ];
      if (sql.startsWith("UPDATE")) return [{}];
      return undefined;
    });

    await anonymisedActor(pool, [NOTICES_ACTORS], REQUEST);

    const [moved] = rewritten(sent, "agboss_pause_notices");
    expect(moved?.values.slice(0, 4)).toEqual([TENANT, "p-1", "ann", "anon:1"]);
    expect(moved?.values[5]).toEqual(["anon:1"]);
    expect(sent.some(({ sql }) => sql.startsWith("DELETE FROM agboss_pause_notices"))).toBe(false);
  });

  it("a mailbox under the pseudonym already: the two merge, every notice kept, the delivered ones first, the raw row gone", async () => {
    const { pool, sent } = scriptedPool((sql) => {
      if (sql.includes("pg_try_advisory_xact_lock")) return [{ got: true }];
      if (sql.startsWith("SELECT pause_id, recipient, notices, delivered"))
        return [
          {
            pause_id: "p-1",
            recipient: "ann",
            notices: [
              { kind: "raw-sent", seq: 1 },
              { kind: "raw-waiting", seq: 2 },
            ],
            delivered: 1,
          },
        ];
      if (
        sql.includes("FROM agboss_pause_notices") &&
        sql.includes("FOR UPDATE") &&
        !sql.startsWith("SELECT pause_id")
      )
        return [
          {
            notices: [
              { kind: "there-sent", seq: 1 },
              { kind: "there-waiting", seq: 2 },
            ],
            delivered: 1,
            actor_ids: [],
          },
        ];
      if (sql.startsWith("UPDATE") || sql.startsWith("DELETE")) return [{}];
      return undefined;
    });

    await anonymisedActor(pool, [NOTICES_ACTORS], REQUEST);

    const [merge] = rewritten(sent, "agboss_pause_notices");
    expect(merge?.values.slice(0, 3)).toEqual([TENANT, "p-1", "anon:1"]);
    expect(
      JSON.parse(String(merge?.values[3])).map((notice: { kind: string }) => notice.kind),
    ).toEqual(["there-sent", "raw-sent", "there-waiting", "raw-waiting"]);
    expect(
      JSON.parse(String(merge?.values[3])).map((notice: { seq: number }) => notice.seq),
    ).toEqual([1, 2, 3, 4]);
    expect(merge?.values[4]).toBe(2);
    const deleted = sent.find(({ sql }) => sql.startsWith("DELETE FROM agboss_pause_notices"));
    expect(deleted?.values).toEqual([TENANT, "p-1", "ann"]);
  });
});

describe("guardedPause", () => {
  const base = { tenantId: TENANT, assignees: ["ann", "bob"], trail: [] };

  it("a pause with an answer: the answer guarded by its own shape, the ids of both joined once", async () => {
    const { client } = await clientOn((sql) =>
      isBook(sql) ? BOOK({ has_any: false }) : undefined,
    );
    const pause = pauseOf({
      ...base,
      answer: { actor: { id: "ann" }, decision: "ok" },
    });

    const guarded = await guardedPause(client, pause);

    expect(guarded.pause).toEqual(pause);
    expect(guarded.ids).toEqual(["ann", "bob"]);
  });

  it("an anonymised answering actor is written under its pseudonym", async () => {
    const { client } = await clientOn((sql) =>
      isBook(sql)
        ? BOOK({ has_any: true, rewrites: [{ hash: HASH, pseudonym: "anon:1", org: false }] })
        : undefined,
    );
    const pause = pauseOf({
      ...base,
      answer: { actor: { id: "ann" }, decision: "ok" },
    });

    const guarded = await guardedPause(client, pause);

    expect(guarded.pause.answer).toEqual({ actor: { id: "anon:1" }, decision: "ok" });
    expect(guarded.pause.assignees).toEqual(["anon:1", "bob"]);
    expect(guarded.ids).toEqual(["anon:1", "bob"]);
  });

  it("a pause with no answer has none after the guard", async () => {
    const { client } = await clientOn((sql) =>
      isBook(sql) ? BOOK({ has_any: false }) : undefined,
    );

    const guarded = await guardedPause(client, pauseOf(base));

    expect("answer" in guarded.pause).toBe(false);
    expect(guarded.ids).toEqual(["ann", "bob"]);
  });
});

describe("anonymiseActor, what refuses it and where its batches go on", () => {
  it("the tenant's lock never got: nothing is recorded and the retry is asked for, naming the lock", async () => {
    const { pool, sent } = scriptedPool((sql) =>
      sql.includes("pg_try_advisory_xact_lock") ? [{ got: false }] : undefined,
    );

    await expect(anonymisedActor(pool, [PAUSES_ACTORS], REQUEST)).rejects.toThrow(
      "the actor lock of the tenant stayed taken by writes in flight: the anonymisation is retried",
    );

    expect(sent.some(({ sql }) => sql.startsWith("INSERT INTO agboss_actor_rewrites"))).toBe(false);
    expect(sent.filter(({ sql }) => sql.includes("pg_try_advisory_xact_lock"))).toHaveLength(600);
    expect(sent.find(({ sql }) => sql.includes("pg_try_advisory_xact_lock"))?.sql).toContain(
      "'agboss_actors:'",
    );
  });

  it("a row the update did not change is refused, naming its table", async () => {
    const { pool } = scriptedPool((sql) => {
      if (sql.includes("pg_try_advisory_xact_lock")) return [{ got: true }];
      if (sql.startsWith("SELECT pause_id, record FROM agboss_pauses"))
        return [{ pause_id: "p-1", record: { assignees: ["ann"], trail: [] } }];
      return undefined;
    });

    await expect(anonymisedActor(pool, [PAUSES_ACTORS], REQUEST)).rejects.toThrow(
      "the agboss_pauses row of an anonymised actor could not be written",
    );
  });

  it("the pseudonym's rows are read after the last key of the batch before, a full batch asks for the next", async () => {
    const keys = (index: number) => ({
      root_execution_id: "root",
      step_key: `s-${String(index).padStart(4, "0")}`,
    });
    const full = Array.from({ length: ANONYMISE_BATCH }, (_, index) => ({
      ...keys(index),
      record: JSON.stringify({ actor: { id: "anon:1", orgId: "o" } }),
    }));
    const seen: (readonly unknown[])[] = [];
    const { pool } = scriptedPool((sql, values) => {
      if (sql.includes("pg_try_advisory_xact_lock")) return [{ got: true }];
      if (sql.startsWith("SELECT root_execution_id, step_key, record")) {
        seen.push(values);
        return values[1] === "anon:1" && values.length === 2 ? full : [];
      }
      if (sql.startsWith("UPDATE")) return [{}];
      return undefined;
    });

    await anonymisedActor(pool, [ANSWERS_ACTORS], {
      ...REQUEST,
      rewrite: { ...REQUEST.rewrite, anonymiseOrgId: true },
    });

    const lastKey = full.at(-1);
    expect(seen.map((values) => values.slice(1))).toEqual([
      ["ann"],
      ["anon:1"],
      ["anon:1", lastKey?.root_execution_id, lastKey?.step_key],
    ]);
  });
});

describe("the walkers of the pause record column", () => {
  const map = { id: (id: string) => id, org: (org: string) => org };
  const [column] = PAUSES_ACTORS.columns;

  it("a record that is no object, or has no answer, is walked and read for its ids without an answer", () => {
    expect(column?.walk(null, map)).toBeNull();
    expect(column?.ids(null)).toEqual([]);
    expect(column?.ids({ assignees: ["ann"], trail: [] })).toEqual(["ann"]);
    expect(column?.walk({ assignees: ["ann"], trail: [] }, map)).not.toHaveProperty("answer");
  });

  it("a record with an answer: its actor is walked by the answer's shape, and its id is named once with the others", () => {
    const record = { assignees: ["ann"], trail: [], answer: { actor: { id: "ann" } } };

    expect(column?.ids(record)).toEqual(["ann"]);
    expect(column?.ids({ ...record, answer: { actor: { id: "bob" } } })).toEqual(["ann", "bob"]);
    expect(column?.walk(record, { ...map, id: (id) => `<${id}>` })).toEqual({
      assignees: ["<ann>"],
      trail: [],
      answer: { actor: { id: "<ann>" } },
    });
  });
});

describe("the hashes a write asks the rewrites about", () => {
  it("are those of every id the write's values name, answer included, under each key of the ring", async () => {
    const rotated = new ActorKeyring({ key: "new-root", previousKey: "test-root-key" });
    const { client, sent } = await clientOn((sql) =>
      isBook(sql) ? BOOK({ has_any: false }) : undefined,
    );
    Reflect.get(client, "actors").keyring = rotated;
    const pause = pauseOf({
      tenantId: TENANT,
      assignees: ["ann", "bob"],
      trail: [],
      answer: { actor: { id: "cat" } },
    });

    const guarded = await guardedPause(client, pause);
    await guardedValue(client, TENANT, ActorShape.Transition, "dan");

    const asked = sent.filter(({ sql }) => isBook(sql)).map(({ values }) => values[2]);
    expect(asked).toEqual([
      ["ann", "bob", "cat"].flatMap((id) => [...rotated.lookupHashesOf(TENANT, id)]),
      [...rotated.lookupHashesOf(TENANT, "dan")],
    ]);
    expect(guarded.ids).toEqual(["ann", "bob", "cat"]);
  });
});
