import { ActorKeyring, ErasureKind, type PauseRecord } from "@agboss/core";
import { PauseNoticeKind } from "@agboss/core/stores";
import { describe, expect, it } from "vitest";
import { onSchema, testDatabase } from "../support/database.js";
import {
  APPROVED,
  LATER,
  NINE,
  RECIPIENTS,
  expiringPauseOf,
  instanceOn,
  pauseOf,
  seenNowOf,
} from "./pause-fixtures.js";
import { pausedRun } from "./stored-rows.fixtures.js";

/**
 * The `actor_ids` column of every row a pause store writes (agbossjs/agboss#1471, decision 118): the index an anonymisation
 * finds the rows by. Each write path of a pause, its mailboxes and its paused run leaves the ids its columns name now, so
 * no row an actor is named in is missed.
 */
const database = testDatabase();
const store = () => instanceOn(database.url());
const sql = async (text: string, values: unknown[] = []): Promise<Record<string, unknown>[]> =>
  (await onSchema(database.url(), text, values)).rows as Record<string, unknown>[];
const idsOfPause = async (pauseId: string) =>
  (await sql("SELECT actor_ids FROM agboss_pauses WHERE pause_id = $1", [pauseId]))[0]?.actor_ids;
const assigned = (pauseId: string, assignees: string[]): PauseRecord => ({
  ...expiringPauseOf(pauseId),
  assignees,
});

describe("a pause's actor ids", () => {
  it("are those of its assignees when it is opened, and again after each change of it", async () => {
    const pauses = store();
    await pauses.findOrCreateByStepKey(assigned("ids-open", ["ann", "bob"]));
    expect(await idsOfPause("ids-open")).toEqual(["ann", "bob"]);

    await pauses.markSentByTenantIdAndPauseId("default", "ids-open", RECIPIENTS);
    expect(await idsOfPause("ids-open")).toEqual(["ann", "bob"]);
    await pauses.remindByTenantIdAndPauseId("default", "ids-open", NINE, RECIPIENTS);
    expect(await idsOfPause("ids-open")).toEqual(["ann", "bob"]);
  });

  it("are the assignees' and the answering actor's once resolved", async () => {
    const pauses = store();
    await pauses.findOrCreateByStepKey(assigned("ids-resolved", ["ann"]));

    await pauses.resolveByTenantIdAndPauseId("default", "ids-resolved", APPROVED, NINE, RECIPIENTS);

    expect(((await idsOfPause("ids-resolved")) as string[]).slice().sort()).toEqual([
      "ann",
      "manager-17",
    ]);
  });

  it("a pause that names nobody has none", async () => {
    await store().findOrCreateByStepKey(pauseOf("ids-none"));

    expect(await idsOfPause("ids-none")).toEqual([]);
  });
});

describe("a mailbox's actor ids", () => {
  it("are its recipient, whatever its notices name, for each recipient the pause is sent to", async () => {
    const pauses = store();
    await pauses.findOrCreateByStepKey(assigned("ids-mail", ["ann"]));

    await pauses.markSentByTenantIdAndPauseId("default", "ids-mail", RECIPIENTS);

    const rows = await sql(
      "SELECT recipient, actor_ids FROM agboss_pause_notices WHERE pause_id = 'ids-mail' ORDER BY recipient",
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.actor_ids).toContain(row.recipient);
  });
});

describe("a paused run's actor ids", () => {
  it("are those its pending pauses name", async () => {
    const pauses = store();
    const run = {
      ...pausedRun,
      tenantId: "ids-run",
      threadId: "ids-thread",
      runId: "run-1",
      pending: [
        { ...(pausedRun.pending as Record<string, unknown>[])[0], assignees: ["ann", "cat"] },
      ],
    };
    await sql(
      `INSERT INTO agboss_paused_executions (tenant_id, thread_id, run_id, run, workflow_version, config_hash, paused_at)
       VALUES ('ids-run', 'ids-thread', 'run-1', $1, '1.0.0', 'h', now())`,
      [JSON.stringify(run)],
    );
    const found = await pauses.findByTenantIdAndThreadId("ids-run", "ids-thread");
    if (found === undefined) throw new Error("the run was not stored");

    await pauses.save({ run: found.run, workflowVersion: "1.0.0", configHash: "h" });

    expect(
      (
        await sql("SELECT actor_ids FROM agboss_paused_executions WHERE thread_id = 'ids-thread'")
      )[0]?.actor_ids,
    ).toEqual(["ann", "cat"]);
  });
});

describe("the members of the pause store", () => {
  it("eraseData erases the tenant's pauses, openPausesOf finds the pending pauses naming an actor, the key and the anonymisation are the connection's", async () => {
    const pauses = store();
    await pauses.findOrCreateByStepKey({ ...assigned("mem-1", ["ann"]), tenantId: "mem-erase" });
    await pauses.findOrCreateByStepKey({
      ...assigned("mem-2", ["ann", "bob"]),
      tenantId: "mem-keep",
    });
    expect(await pauses.openPausesOf("mem-keep", "ann")).toEqual([
      { pauseId: "mem-2", isSoleAssignee: false },
    ]);
    const ring = new ActorKeyring({ key: "pause-key" });
    const [lookupHash = ""] = ring.lookupHashesOf("mem-keep", "ann");

    pauses.bindActorKeyring(ring);
    const counts = await pauses.anonymiseActor({
      tenantId: "mem-keep",
      actorId: "ann",
      keyring: ring,
      rewrite: {
        lookupHash,
        pseudonym: "anon:5",
        anonymiseOrgId: false,
        keyChecks: ring.keyChecks(),
      },
    });
    await pauses.eraseData({
      scope: { kind: ErasureKind.Tenant, tenantId: "mem-erase" },
    } as Parameters<typeof pauses.eraseData>[0]);

    expect(counts).toMatchObject({ agboss_pauses: 1 });
    expect(
      await sql(
        "SELECT tenant_id, actor_ids FROM agboss_pauses WHERE pause_id IN ('mem-1', 'mem-2')",
      ),
    ).toEqual([{ tenant_id: "mem-keep", actor_ids: ["anon:5", "bob"] }]);
  });
});

describe("the poll columns of a pause row", () => {
  it("keep what the record holds of its poll through a change of it, and are NULL where it holds none", async () => {
    const pauses = store();
    const polled: PauseRecord = {
      ...pauseOf("poll-1"),
      nextPollAt: new Date("2026-01-05T09:10:00.000Z"),
      pollClaimedUntil: new Date("2026-01-05T09:20:00.000Z"),
      pollClaimToken: "tok-1",
      pollAttempts: 2,
      pollConsecutiveFailures: 1,
      lastPolledAt: new Date("2026-01-05T09:05:00.000Z"),
    };
    await pauses.findOrCreateByStepKey(polled);
    await pauses.findOrCreateByStepKey(pauseOf("poll-2"));

    await pauses.markSentByTenantIdAndPauseId("default", "poll-1", RECIPIENTS);
    await pauses.markSentByTenantIdAndPauseId("default", "poll-2", RECIPIENTS);

    expect(
      await sql(
        `SELECT pause_id, next_poll_at, poll_claimed_until, poll_claim_token, poll_attempts,
           poll_consecutive_failures, last_polled_at FROM agboss_pauses WHERE pause_id LIKE 'poll-%' ORDER BY pause_id`,
      ),
    ).toEqual([
      {
        pause_id: "poll-1",
        next_poll_at: new Date("2026-01-05T09:10:00.000Z"),
        poll_claimed_until: new Date("2026-01-05T09:20:00.000Z"),
        poll_claim_token: "tok-1",
        poll_attempts: 2,
        poll_consecutive_failures: 1,
        last_polled_at: new Date("2026-01-05T09:05:00.000Z"),
      },
      {
        pause_id: "poll-2",
        next_poll_at: null,
        poll_claimed_until: null,
        poll_claim_token: null,
        poll_attempts: null,
        poll_consecutive_failures: null,
        last_polled_at: null,
      },
    ]);
  });
});

describe("a replacement, the poll scan and an erased tree", () => {
  it("the pause that replaces a reassigned one has its new assignees' ids", async () => {
    const pauses = store();
    await pauses.findOrCreateByStepKey(assigned("re-old", ["ann"]));

    await pauses.reassignByTenantIdAndPauseId(
      "default",
      "re-old",
      {
        pauseId: "re-new",
        assignees: ["bob", "cat"],
        seen: await seenNowOf(pauses, "default", "re-old"),
      },
      NINE,
      RECIPIENTS,
    );

    expect(await idsOfPause("re-new")).toEqual(["bob", "cat"]);
  });

  it("the due polls go on past the last pause of a page through pauses due at one instant, and refuse a time that is none", async () => {
    const pauses = store();
    const due = new Date("2026-01-05T09:30:00.000Z");
    const start = { at: new Date("2026-01-05T09:20:00.000Z"), tenantId: "", pauseId: "" };
    for (const id of ["sc-1", "sc-2", "sc-3"]) {
      await pauses.findOrCreateByStepKey({ ...pauseOf(id), tenantId: "scan" });
      await pauses.markSentByTenantIdAndPauseId("scan", id, RECIPIENTS, "ref", due);
    }

    const first = await pauses.findDuePolls(LATER, 2, start);
    const next = await pauses.findDuePolls(LATER, 2, {
      at: due,
      tenantId: "scan",
      pauseId: first[1]?.pauseId ?? "",
    });

    expect(first.map((one) => one.pauseId)).toEqual(["sc-1", "sc-2"]);
    expect(next.map((one) => one.pauseId)).toEqual(["sc-3"]);
    await expect(pauses.findDuePolls(new Date(Number.NaN), 2)).rejects.toThrow(
      /an Invalid Date was given for at of a pause scan/u,
    );
    await expect(
      pauses.findDuePolls(LATER, 2, { at: new Date(Number.NaN), tenantId: "scan", pauseId: "x" }),
    ).rejects.toThrow(/an Invalid Date was given for after of a pause scan/u);
  });

  it("an erased tree refuses a pause, naming the write", async () => {
    const pauses = store();
    await pauses.findOrCreateByStepKey({ ...pauseOf("er-1"), tenantId: "er-pause" });
    await sql(
      "UPDATE agboss_tree_fences SET erased_at = now() WHERE tenant_id = 'er-pause' AND root_execution_id = 'run-1'",
    );

    await expect(
      pauses.findOrCreateByStepKey({ ...pauseOf("er-2"), tenantId: "er-pause" }),
    ).rejects.toThrow(/openPause/u);
  });
});

describe("the notices of a mailbox and an actor anonymised meanwhile", () => {
  it("name the pseudonym of an actor in their assignees, never its id, and index it", async () => {
    const pauses = store();
    const ring = new ActorKeyring({ key: "notice-key" });
    pauses.bindActorKeyring(ring);
    await pauses.findOrCreateByStepKey({ ...pauseOf("g-1"), tenantId: "guard" });
    await pauses.markSentByTenantIdAndPauseId("guard", "g-1", RECIPIENTS);
    await sql(
      `INSERT INTO agboss_actor_rewrites (tenant_id, lookup_hash, pseudonym, anonymise_org_id, key_checks)
       VALUES ('guard', $1, 'anon:7', false, $2::text[])`,
      [ring.lookupHashesOf("guard", "ann")[0], [...ring.keyChecks()]],
    );

    await pauses.noticeOnceByTenantIdAndPauseId(
      "guard",
      "g-1",
      PauseNoticeKind.JoinFailed,
      { assignees: ["ann", "bob"] },
      NINE,
      RECIPIENTS,
    );

    const mailboxes = await sql(
      "SELECT notices::text AS notices, actor_ids FROM agboss_pause_notices WHERE pause_id = 'g-1'",
    );
    expect(mailboxes.length).toBeGreaterThan(0);
    for (const mailbox of mailboxes) {
      expect(String(mailbox.notices)).not.toContain('"ann"');
      expect(String(mailbox.notices)).toContain('["anon:7", "bob"]');
      expect(mailbox.actor_ids).toEqual(expect.arrayContaining(["anon:7", "bob"]));
      expect(mailbox.actor_ids).not.toContain("ann");
    }
  });
});
