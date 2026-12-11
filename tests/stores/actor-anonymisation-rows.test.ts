import { ActorKeyring, type ActorAnonymisation } from "@agboss/core";
import { describe, expect, it, beforeAll, afterAll, beforeEach } from "vitest";
import pg from "pg";
import { PostgresConnection } from "../../src/index.js";
import { assertRewritesReadable } from "../../src/stores/actors/actor-rewrites.js";
import {
  anonymising,
  bindingKeyring,
  openingPauses,
} from "../../src/stores/actors/actor-members.js";
import {
  ANONYMISE_BATCH,
  ANSWERS_ACTORS,
  anonymisedActor,
  HISTORY_ACTORS,
  NOTICES_ACTORS,
  PAUSED_RUNS_ACTORS,
  PAUSES_ACTORS,
  readOf,
  storedOf,
  TRANSITIONS_ACTORS,
} from "../../src/stores/actors/anonymise.js";
import { escapedText } from "../../src/stores/nul-escape.js";
import { onSchema, testDatabase, truncateAll } from "../support/database.js";

/**
 * The anonymisation on a real database (agbossjs/agboss#1471): every actor-bearing table with rows written as the stores
 * write them (the `actor_ids` index by hand), the actor's rows rewritten in batches, the others kept, each column read and
 * written as the table keeps it, the actor ids of a row made again from what its columns name now.
 */
const TENANT = "acme";
const NUL_ID = "a\u0000b";
const ESC = escapedText(NUL_ID);
const ring = new ActorKeyring({ key: "rows-root-key" });
const [HASH = ""] = ring.lookupHashesOf(TENANT, "ann");
const ALL = [
  PAUSES_ACTORS,
  PAUSED_RUNS_ACTORS,
  NOTICES_ACTORS,
  ANSWERS_ACTORS,
  TRANSITIONS_ACTORS,
  HISTORY_ACTORS,
];

const requestOf = (anonymiseOrgId = false, actorId = "ann"): ActorAnonymisation => ({
  tenantId: TENANT,
  actorId,
  keyring: ring,
  rewrite: {
    lookupHash: HASH,
    pseudonym: "anon:1",
    anonymiseOrgId,
    keyChecks: ring.keyChecks(),
  },
});

const database = testDatabase();
let pool: pg.Pool;
let connection: PostgresConnection;

beforeAll(() => {
  connection = new PostgresConnection({ url: database.url() });
  pool = connection.pool;
});
afterAll(async () => {
  await pool.end();
});
beforeEach(async () => {
  await truncateAll(database.url());
});

const sql = async (text: string, values: unknown[] = []): Promise<Record<string, unknown>[]> =>
  (await onSchema(database.url(), text, values)).rows as Record<string, unknown>[];

const pauseRow = (id: string, record: unknown, ids: string[], tenant = TENANT) =>
  sql(
    `INSERT INTO agboss_pauses (tenant_id, pause_id, step_key, root_execution_id, status, record, actor_ids)
     VALUES ($1, $2, $2, $2, 'pending', $3::jsonb, $4::text[])`,
    [tenant, id, JSON.stringify(record), ids],
  );
const recordOf = async (table: string, key: string, id: string) =>
  (await sql(`SELECT * FROM ${table} WHERE ${key} = $1`, [id]))[0] ?? {};

describe("readOf and storedOf: a column as the walkers read it and as the table keeps it", () => {
  const jsonb = PAUSES_ACTORS.columns[0] ?? never();
  const jsonText = PAUSED_RUNS_ACTORS.columns[0] ?? never();
  const idText = TRANSITIONS_ACTORS.columns[0] ?? never();

  it("a null or an absent column reads as undefined, in each of the three storages", () => {
    for (const column of [jsonb, jsonText, idText]) {
      expect(readOf(column, null)).toBeUndefined();
      expect(readOf(column, undefined)).toBeUndefined();
    }
  });

  it("jsonb is the escaped JSON, json-text the JSON as written, id-text one escaped id", () => {
    expect(readOf(jsonb, { assignees: [ESC] })).toEqual({ assignees: [NUL_ID] });
    expect(readOf(jsonText, '{"pending":["x\\u0000y"]}')).toEqual({ pending: ["x\u0000y"] });
    expect(readOf(idText, ESC)).toBe(NUL_ID);
    expect(() => readOf(jsonText, 5)).toThrow();
    expect(() => readOf(idText, 5)).toThrow();
    expect(() => readOf(jsonText, "{not json")).toThrow();
  });

  it("a value is stored as its table keeps it", () => {
    expect(storedOf(jsonb, { assignees: [NUL_ID] })).toBe(JSON.stringify({ assignees: [ESC] }));
    expect(storedOf(jsonText, { pending: ["x\u0000y"] })).toBe('{"pending":["x\\u0000y"]}');
    expect(storedOf(idText, NUL_ID)).toBe(ESC);
    expect(() => storedOf(idText, 5)).toThrow();
  });
});

function never(): never {
  throw new Error("a table without its column");
}

describe("anonymisedActor, every table", () => {
  it("rewrites the actor in each table's column, makes its ids again, keeps the other rows and the other tenant's", async () => {
    await pauseRow(
      "p-1",
      {
        assignees: ["ann", "bob"],
        trail: [{ actor: { id: "ann", orgId: "o-1" }, assignees: ["ann"] }],
        answer: { actor: { id: "ann", orgId: "o-1" }, decision: "ann" },
      },
      ["ann", "bob"],
    );
    await pauseRow("p-2", { assignees: ["bob"], trail: [] }, ["bob"]);
    await pauseRow("p-3", { assignees: ["ann"], trail: [] }, ["ann"], "other");
    await pauseRow("p-null", null, ["ann"]);
    await sql(
      `INSERT INTO agboss_paused_executions (tenant_id, thread_id, run_id, run, workflow_version, config_hash, paused_at, actor_ids)
       VALUES ($1, 't-1', 'r', $2, 'v', 'h', now(), '{ann,bob}'), ($1, 't-2', 'r', $3, 'v', 'h', now(), '{bob}')`,
      [
        TENANT,
        JSON.stringify({ pending: [{ assignees: ["ann", "bob"], trail: [] }] }),
        JSON.stringify({ pending: [{ assignees: ["bob"], trail: [] }] }),
      ],
    );
    await sql(
      `INSERT INTO agboss_pause_answers (tenant_id, root_execution_id, step_key, asked_at, record, actor_ids)
       VALUES ($1, 'root-1', 's-1', 'x', $2, '{ann}'), ($1, 'root-1', 's-2', 'x', $3, '{bob}')`,
      [
        TENANT,
        JSON.stringify({ actor: { id: "ann" }, assignees: ["ann", "bob"], trail: [] }),
        JSON.stringify({ actor: { id: "bob" }, assignees: [], trail: [] }),
      ],
    );
    await sql(
      `INSERT INTO agboss_thread_status_transitions (tenant_id, thread_id, seq, to_status, trigger, actor, at, actor_ids)
       VALUES ($1, 'th', 1, 's', 't', 'ann', now(), '{ann}'), ($1, 'th', 2, 's', 't', NULL, now(), '{ann}'),
              ($1, 'th', 3, 's', 't', 'bob', now(), '{bob}')`,
      [TENANT],
    );
    await sql(
      `INSERT INTO agboss_execution_history (tenant_id, execution_id, thread_id, started_at, started_ms, workflow, route, status, record, actor_ids)
       VALUES ($1, 'e-1', 'th', now(), 1, 'w', 'r', 's', $2::jsonb, '{ann}')`,
      [
        TENANT,
        JSON.stringify({
          pauses: [{ actor: { id: "ann" } }],
          children: [{ pauses: [{ assignees: ["ann"] }] }],
        }),
      ],
    );
    await sql(
      `INSERT INTO agboss_pause_notices (tenant_id, pause_id, recipient, notices, delivered, attempts, next_attempt_at, is_dead, actor_ids)
       VALUES ($1, 'p-1', 'bob', $2::jsonb, 0, 0, now(), false, '{bob,ann}'),
              ($1, 'p-2', 'ann', $3::jsonb, 0, 0, now(), false, '{ann}')`,
      [
        TENANT,
        JSON.stringify([
          { kind: "k", seq: 1, assignees: ["ann"], previousAssignees: ["ann", "bob"] },
        ]),
        JSON.stringify([{ kind: "k", seq: 1 }]),
      ],
    );

    const counts = await anonymisedActor(pool, ALL, requestOf());

    expect(counts).toEqual({
      agboss_pauses: 2,
      agboss_paused_executions: 1,
      agboss_pause_notices: 2,
      agboss_pause_answers: 1,
      agboss_thread_status_transitions: 2,
      agboss_execution_history: 1,
    });
    const p1 = await recordOf("agboss_pauses", "pause_id", "p-1");
    expect(p1.record).toEqual({
      assignees: ["anon:1", "bob"],
      trail: [{ actor: { id: "anon:1", orgId: "o-1" }, assignees: ["anon:1"] }],
      answer: { actor: { id: "anon:1", orgId: "o-1" }, decision: "ann" },
    });
    expect(p1.actor_ids).toEqual(["anon:1", "bob"]);
    expect((await recordOf("agboss_pauses", "pause_id", "p-null")).record).toBeNull();
    expect((await recordOf("agboss_pauses", "pause_id", "p-null")).actor_ids).toEqual([]);
    expect(await recordOf("agboss_pauses", "pause_id", "p-2")).toMatchObject({
      record: { assignees: ["bob"], trail: [] },
      actor_ids: ["bob"],
    });
    expect(await recordOf("agboss_pauses", "pause_id", "p-3")).toMatchObject({
      record: { assignees: ["ann"], trail: [] },
      actor_ids: ["ann"],
    });
    const run = await recordOf("agboss_paused_executions", "thread_id", "t-1");
    expect(JSON.parse(String(run.run))).toEqual({
      pending: [{ assignees: ["anon:1", "bob"], trail: [] }],
    });
    expect(run.actor_ids).toEqual(["anon:1", "bob"]);
    expect((await recordOf("agboss_paused_executions", "thread_id", "t-2")).actor_ids).toEqual([
      "bob",
    ]);
    const answer = await recordOf("agboss_pause_answers", "step_key", "s-1");
    expect(JSON.parse(String(answer.record))).toEqual({
      actor: { id: "anon:1" },
      assignees: ["anon:1", "bob"],
      trail: [],
    });
    expect(answer.actor_ids).toEqual(["anon:1", "bob"]);
    expect((await recordOf("agboss_pause_answers", "step_key", "s-2")).actor_ids).toEqual(["bob"]);
    const moves = await sql(
      "SELECT seq, actor, actor_ids FROM agboss_thread_status_transitions ORDER BY seq",
    );
    expect(moves).toEqual([
      { seq: 1, actor: "anon:1", actor_ids: ["anon:1"] },
      { seq: 2, actor: null, actor_ids: [] },
      { seq: 3, actor: "bob", actor_ids: ["bob"] },
    ]);
    const history = await recordOf("agboss_execution_history", "execution_id", "e-1");
    expect(history.record).toEqual({
      pauses: [{ actor: { id: "anon:1" } }],
      children: [{ pauses: [{ assignees: ["anon:1"] }] }],
    });
    expect(history.actor_ids).toEqual(["anon:1"]);
    const mailboxes = await sql(
      "SELECT pause_id, recipient, notices, actor_ids FROM agboss_pause_notices ORDER BY pause_id",
    );
    expect(mailboxes).toEqual([
      {
        pause_id: "p-1",
        recipient: "bob",
        notices: [
          { kind: "k", seq: 1, assignees: ["anon:1"], previousAssignees: ["anon:1", "bob"] },
        ],
        actor_ids: ["anon:1", "bob"],
      },
      {
        pause_id: "p-2",
        recipient: "anon:1",
        notices: [{ kind: "k", seq: 1 }],
        actor_ids: ["anon:1"],
      },
    ]);
    expect(
      (
        await sql("SELECT count(*)::int AS n FROM agboss_actor_rewrites WHERE pseudonym = 'anon:1'")
      )[0],
    ).toEqual({ n: 1 });
  });

  it("an actor whose id has a NUL is found and rewritten by its escaped form", async () => {
    await sql(
      `INSERT INTO agboss_thread_status_transitions (tenant_id, thread_id, seq, to_status, trigger, actor, at, actor_ids)
       VALUES ($1, 'th', 1, 's', 't', $2, now(), $3::text[])`,
      [TENANT, ESC, [ESC]],
    );

    const counts = await anonymisedActor(pool, [TRANSITIONS_ACTORS], requestOf(false, NUL_ID));

    expect(counts).toEqual({ agboss_thread_status_transitions: 1 });
    expect(await sql("SELECT actor, actor_ids FROM agboss_thread_status_transitions")).toEqual([
      { actor: "anon:1", actor_ids: ["anon:1"] },
    ]);
  });
});

describe("anonymisedActor, in batches", () => {
  const many = (n: number) => n + ANONYMISE_BATCH;

  it("a table with more rows than a batch: every row is rewritten, the count is all of them", async () => {
    const total = many(1);
    await sql(
      `INSERT INTO agboss_pause_answers (tenant_id, root_execution_id, step_key, asked_at, record, actor_ids)
       SELECT $1, 'root-' || (i % 7), 'step-' || i, 'x', '{"actor":{"id":"ann"},"assignees":[],"trail":[]}', '{ann}'
       FROM generate_series(1, $2::int) AS i`,
      [TENANT, total],
    );

    const counts = await anonymisedActor(pool, [ANSWERS_ACTORS], requestOf());

    expect(counts).toEqual({ agboss_pause_answers: total });
    expect(
      await sql("SELECT count(*)::int AS n FROM agboss_pause_answers WHERE 'ann' = ANY(actor_ids)"),
    ).toEqual([{ n: 0 }]);
    expect(
      await sql(
        "SELECT count(*)::int AS n FROM agboss_pause_answers WHERE record::jsonb -> 'actor' ->> 'id' = 'anon:1'",
      ),
    ).toEqual([{ n: total }]);
  });

  it("exactly a batch of rows: the table is drained and the count is exact", async () => {
    await sql(
      `INSERT INTO agboss_pause_answers (tenant_id, root_execution_id, step_key, asked_at, record, actor_ids)
       SELECT $1, 'root', 'step-' || i, 'x', '{"actor":{"id":"ann"},"assignees":[],"trail":[]}', '{ann}'
       FROM generate_series(1, $2::int) AS i`,
      [TENANT, ANONYMISE_BATCH],
    );

    const counts = await anonymisedActor(pool, [ANSWERS_ACTORS], requestOf());

    expect(counts).toEqual({ agboss_pause_answers: ANONYMISE_BATCH });
  });

  it("the organisation asked for: the pseudonym's rows are walked once through by key, every batch after the last key", async () => {
    const total = many(1);
    await sql(
      `INSERT INTO agboss_pause_answers (tenant_id, root_execution_id, step_key, asked_at, record, actor_ids)
       SELECT $1, 'root-' || (i % 5), 'step-' || i, 'x',
         '{"actor":{"id":"anon:1","orgId":"o-1"},"assignees":[],"trail":[]}', '{anon:1}'
       FROM generate_series(1, $2::int) AS i`,
      [TENANT, total],
    );

    const counts = await anonymisedActor(pool, [ANSWERS_ACTORS], requestOf(true));

    expect(counts).toEqual({ agboss_pause_answers: 0 });
    const orgs = await sql(
      "SELECT DISTINCT record::jsonb -> 'actor' ->> 'orgId' AS org FROM agboss_pause_answers",
    );
    expect(orgs).toHaveLength(1);
    expect(orgs[0]?.org).not.toBe("o-1");
  });

  it("the organisation asked for: the raw id's rows are drained, then the pseudonym's rows (an earlier request's) are walked", async () => {
    await sql(
      `INSERT INTO agboss_pause_answers (tenant_id, root_execution_id, step_key, asked_at, record, actor_ids)
       VALUES ($1, 'r', 'a', 'x', '{"actor":{"id":"ann","orgId":"o-1"},"assignees":[],"trail":[]}', '{ann}'),
              ($1, 'r', 'b', 'x', '{"actor":{"id":"anon:1","orgId":"o-2"},"assignees":[],"trail":[]}', '{anon:1}')`,
      [TENANT],
    );

    const counts = await anonymisedActor(pool, [ANSWERS_ACTORS], requestOf(true));

    expect(counts).toEqual({ agboss_pause_answers: 1 });
    const orgs = await sql(
      "SELECT step_key, record::jsonb -> 'actor' ->> 'orgId' AS org FROM agboss_pause_answers ORDER BY step_key",
    );
    expect(orgs[0]?.org).not.toBe("o-1");
    expect(orgs[1]?.org).not.toBe("o-2");
  });
});

describe("a mailbox", () => {
  const mailbox = (
    pause: string,
    recipient: string,
    notices: unknown[],
    delivered: number,
    ids: string[],
  ) =>
    sql(
      `INSERT INTO agboss_pause_notices (tenant_id, pause_id, recipient, notices, delivered, attempts, next_attempt_at, is_dead, actor_ids)
       VALUES ($1, $2, $3, $4::jsonb, $5, 0, now(), false, $6::text[])`,
      [TENANT, pause, recipient, JSON.stringify(notices), delivered, ids],
    );

  it("moves to the pseudonym's recipient with its notices mapped and the recipient among the row's ids", async () => {
    await mailbox("p-1", "ann", [{ kind: "k", seq: 1, actor: { id: "ann" } }], 1, ["ann"]);

    await anonymisedActor(pool, [NOTICES_ACTORS], requestOf());

    expect(
      await sql("SELECT recipient, notices, delivered, actor_ids FROM agboss_pause_notices"),
    ).toEqual([
      {
        recipient: "anon:1",
        notices: [{ kind: "k", seq: 1, actor: { id: "anon:1" } }],
        delivered: 1,
        actor_ids: ["anon:1"],
      },
    ]);
  });

  it("merges into the pseudonym's mailbox of the pause: delivered first, renumbered, the delivered counts added, ids joined, the raw row gone", async () => {
    await mailbox(
      "p-1",
      "ann",
      [
        { kind: "ann-sent", seq: 1 },
        { kind: "ann-wait", seq: 2 },
      ],
      1,
      ["ann"],
    );
    await mailbox(
      "p-1",
      "anon:1",
      [
        { kind: "anon-sent", seq: 1 },
        { kind: "anon-wait", seq: 2 },
      ],
      1,
      ["x", "anon:1"],
    );

    await anonymisedActor(pool, [NOTICES_ACTORS], requestOf());

    const rows = await sql(
      "SELECT recipient, notices, delivered, actor_ids FROM agboss_pause_notices ORDER BY recipient",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ recipient: "anon:1", delivered: 2 });
    expect(rows[0]?.notices).toEqual([
      { kind: "anon-sent", seq: 1 },
      { kind: "ann-sent", seq: 2 },
      { kind: "anon-wait", seq: 3 },
      { kind: "ann-wait", seq: 4 },
    ]);
    expect((rows[0]?.actor_ids as string[]).slice().sort()).toEqual(["anon:1", "x"]);
  });

  it("a mailbox of another recipient naming the actor in its notices is rewritten in place, its recipient kept among the ids", async () => {
    await mailbox("p-1", "bob", [{ kind: "k", seq: 1, assignees: ["ann"] }], 0, ["bob", "ann"]);

    await anonymisedActor(pool, [NOTICES_ACTORS], requestOf());

    expect(await sql("SELECT recipient, notices, actor_ids FROM agboss_pause_notices")).toEqual([
      {
        recipient: "bob",
        notices: [{ kind: "k", seq: 1, assignees: ["anon:1"] }],
        actor_ids: ["anon:1", "bob"],
      },
    ]);
  });

  it("notices that are no list are no notices: a moved mailbox holds none, and a merge of two of them none", async () => {
    await mailbox("p-1", "ann", { kind: "k" } as never, 0, ["ann"]);
    await mailbox("p-2", "ann", [{ kind: "k", seq: 1 }], 0, ["ann"]);
    await mailbox("p-2", "anon:1", { kind: "k" } as never, 0, ["anon:1"]);

    await anonymisedActor(pool, [NOTICES_ACTORS], requestOf());

    expect(
      await sql("SELECT pause_id, recipient, notices FROM agboss_pause_notices ORDER BY pause_id"),
    ).toEqual([
      { pause_id: "p-1", recipient: "anon:1", notices: [] },
      { pause_id: "p-2", recipient: "anon:1", notices: [{ kind: "k", seq: 1 }] },
    ]);
  });

  it("an actor whose id has a NUL: the mailbox moves, the recipient kept escaped", async () => {
    await mailbox("p-1", ESC, [{ kind: "k", seq: 1 }], 0, [ESC]);

    await anonymisedActor(pool, [NOTICES_ACTORS], requestOf(false, NUL_ID));

    expect(await sql("SELECT recipient, actor_ids FROM agboss_pause_notices")).toEqual([
      { recipient: "anon:1", actor_ids: ["anon:1"] },
    ]);
  });
});

describe("the members of a store", () => {
  it("bindingKeyring sets the key of the connection's actors and unbinds it", () => {
    const bind = bindingKeyring(() => connection);

    bind(ring);
    expect(connection.actors.keyring).toBe(ring);
    bind(undefined);
    expect(connection.actors.keyring).toBeUndefined();
  });

  it("anonymising runs the anonymisation on the connection's pool", async () => {
    await sql(
      `INSERT INTO agboss_thread_status_transitions (tenant_id, thread_id, seq, to_status, trigger, actor, at, actor_ids)
       VALUES ($1, 'th', 1, 's', 't', 'ann', now(), '{ann}')`,
      [TENANT],
    );

    const counts = await anonymising(() => connection, [TRANSITIONS_ACTORS])(requestOf());

    expect(counts).toEqual({ agboss_thread_status_transitions: 1 });
  });

  it("openingPauses: the pending pauses naming the actor in their assignees, whether it is the only one, in order", async () => {
    await pauseRow("p-1", { assignees: ["ann"], trail: [] }, ["ann"]);
    await pauseRow("p-2", { assignees: ["ann", "bob"], trail: [] }, ["ann", "bob"]);
    await pauseRow("p-3", { assignees: ["bob"], trail: [] }, ["bob"]);
    await pauseRow("p-4", { assignees: "ann", trail: [] }, ["ann"]);
    await pauseRow("p-5", { assignees: ["ann"], trail: [] }, ["ann"], "other");
    await sql("UPDATE agboss_pauses SET status = 'resolved' WHERE pause_id = 'p-4'");
    await pauseRow("p-6", { trail: [] }, ["ann"]);
    await pauseRow("p-7", { assignees: [ESC], trail: [] }, [ESC]);

    const found = await openingPauses(() => connection)(TENANT, "ann");

    expect(found).toEqual([
      { pauseId: "p-1", isSoleAssignee: true },
      { pauseId: "p-2", isSoleAssignee: false },
    ]);
    expect(await openingPauses(() => connection)(TENANT, NUL_ID)).toEqual([
      { pauseId: "p-7", isSoleAssignee: true },
    ]);
  });
});

describe("assertRewritesReadable", () => {
  const rewrite = (tenant: string, hash: string, checks: string[]) =>
    sql(
      `INSERT INTO agboss_actor_rewrites (tenant_id, lookup_hash, pseudonym, anonymise_org_id, key_checks)
       VALUES ($1, $2, 'p', false, $3::text[])`,
      [tenant, hash, checks],
    );
  const client = async () => pool.connect();
  const failure = () => new Error("unreadable");

  it("passes for a tenant with no rewrite, and for one whose rewrites a held key reads", async () => {
    const c = await client();
    try {
      await expect(assertRewritesReadable(c, TENANT, ["k1"], failure)).resolves.toBeUndefined();
      await rewrite(TENANT, "h1", ["k1", "k0"]);
      await rewrite(TENANT, "h2", ["k2", "k1"]);
      await expect(assertRewritesReadable(c, TENANT, ["k1"], failure)).resolves.toBeUndefined();
    } finally {
      c.release();
    }
  });

  it("fails when one rewrite of the tenant is readable by none of the keys, and only the tenant's own", async () => {
    await rewrite(TENANT, "h1", ["k1"]);
    await rewrite(TENANT, "h2", ["k9"]);
    await rewrite("other", "h3", ["k9"]);
    const c = await client();
    try {
      await expect(assertRewritesReadable(c, TENANT, ["k1"], failure)).rejects.toThrow(
        "unreadable",
      );
      await expect(assertRewritesReadable(c, "third", ["k1"], failure)).resolves.toBeUndefined();
    } finally {
      c.release();
    }
  });
});
