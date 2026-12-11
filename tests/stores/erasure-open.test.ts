import {
  ActorKeyring,
  ErasureKind,
  ErasureStatus,
  StoreClock,
  StoreTimeSource,
} from "@agboss/core";
import { ActorKeyMismatchError } from "@agboss/core/stores";
import { VirtualClock } from "@agboss/core/testing";
import { seconds } from "@agboss/core/units";
import type { PoolClient } from "pg";
import { describe, expect, it } from "vitest";
import { PostgresExecutionLeaseRepository } from "../../src/index.js";
import { inPoolTransaction } from "../../src/connection/transaction.js";
import { actorRewriteById } from "../../src/stores/erasure/erasure-actors.js";
import { lockedForClaim, openedErasure } from "../../src/stores/erasure/erasure-jobs.js";
import { jobOf } from "../../src/stores/erasure/erasure-job-rows.js";
import { keysOf } from "../../src/stores/erasure/erasure-keys.js";
import { TestApplicationContext } from "../support/application-context.js";
import { onSchema, testDatabase } from "../support/database.js";
import { connectionTo } from "../support/stores.js";
import { scriptedPool } from "./recorded-pool.js";

/**
 * How an erasure request is opened (agbossjs/agboss#1471, ADR-0037): the job, its block and its keys per selector, an actor
 * request's seal and rewrites in the same transaction and found again under any key of a rotation, a tenant's erasure ending
 * the tenant's actor requests once, an unreadable rewrite refused; the rows of a job read back, and the keys of a selector.
 */
const database = testDatabase();
const clock = new VirtualClock();
const leasesOn = () =>
  new PostgresExecutionLeaseRepository(
    connectionTo(database.url()),
    new StoreClock(StoreTimeSource.Test, clock),
    new TestApplicationContext("opener"),
  );
const sql = async (text: string, values: unknown[] = []): Promise<Record<string, unknown>[]> =>
  (await onSchema(database.url(), text, values)).rows as Record<string, unknown>[];

const ring = new ActorKeyring({ key: "open-key", previousKey: "open-old-key" });
const actorOpen = (tenantId: string, actorId: string, pseudonym = "anon:9") => {
  const rewrites = ring.rewritesOf(tenantId, actorId, { pseudonym, anonymiseOrgId: false });
  const [first] = rewrites;
  return {
    selector: { kind: ErasureKind.Actor as const, tenantId, lookupHash: first.lookupHash },
    actor: { sealedActorId: `sealed-${actorId}`, rewrites: [first, ...rewrites.slice(1)] as const },
  };
};

describe("openErasure", () => {
  it("an owner's, a thread's and a tenant's job are Blocked, each with its block's keys, empty where it has none", async () => {
    const leases = leasesOn();
    const owner = await leases.openErasure({
      jobId: "o-1-1",
      selector: { kind: ErasureKind.Owner, tenantId: "op-1", ownerId: "ann" },
      options: '{"a":1}',
    });
    await leases.openErasure({
      jobId: "t-1-1",
      selector: { kind: ErasureKind.Thread, tenantId: "op-1", threadId: "th" },
      options: "{}",
    });
    await leases.openErasure({
      jobId: "n-1-1",
      selector: { kind: ErasureKind.Tenant, tenantId: "op-2" },
      options: "{}",
    });

    expect(owner).toMatchObject({
      jobId: "o-1-1",
      status: ErasureStatus.Blocked,
      options: '{"a":1}',
      state: "{}",
      epoch: 0,
      selector: { kind: ErasureKind.Owner, tenantId: "op-1", ownerId: "ann" },
    });
    expect(owner).not.toHaveProperty("sealedActorId");
    expect(owner.createdAt).toBe(clock.now().getTime());
    expect(
      await sql(
        "SELECT job_id, tenant_id, kind, owner_id, thread_id FROM agboss_erasure_blocks ORDER BY job_id",
      ),
    ).toEqual([
      { job_id: "n-1-1", tenant_id: "op-2", kind: "tenant", owner_id: "", thread_id: "" },
      { job_id: "o-1-1", tenant_id: "op-1", kind: "owner", owner_id: "ann", thread_id: "" },
      { job_id: "t-1-1", tenant_id: "op-1", kind: "thread", owner_id: "", thread_id: "th" },
    ]);
  });

  it("an actor's job starts in phase 2 with its seal, blocks nothing, and writes its rewrites", async () => {
    const leases = leasesOn();
    const request = actorOpen("op-3", "ann");

    const job = await leases.openErasure({ jobId: "a-1-2", options: "{}", ...request });

    expect(job).toMatchObject({
      status: ErasureStatus.Erasing,
      sealedActorId: "sealed-ann",
      selector: request.selector,
    });
    expect(await sql("SELECT 1 FROM agboss_erasure_blocks WHERE job_id = 'a-1-2'")).toEqual([]);
    const rows = await sql(
      "SELECT lookup_hash, pseudonym FROM agboss_actor_rewrites WHERE tenant_id = 'op-3' ORDER BY lookup_hash",
    );
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.pseudonym === "anon:9")).toBe(true);
  });

  it("an unfinished actor job opened under the previous key is found again by a request of the rotated ring, and no second job is made", async () => {
    const leases = leasesOn();
    const oldOnly = new ActorKeyring({ key: "open-old-key" });
    const [old] = oldOnly.rewritesOf("op-4", "ann", { pseudonym: "anon:9", anonymiseOrgId: false });
    await leases.openErasure({
      jobId: "a-1-3",
      options: "{}",
      selector: { kind: ErasureKind.Actor, tenantId: "op-4", lookupHash: old.lookupHash },
      actor: { sealedActorId: "sealed-old", rewrites: [old] },
    });

    const again = await leases.openErasure({
      jobId: "a-2-3",
      options: "{}",
      ...actorOpen("op-4", "ann"),
    });
    const other = await leases.openErasure({
      jobId: "a-3-3",
      options: "{}",
      ...actorOpen("op-4", "bob", "anon:10"),
    });

    expect(again.jobId).toBe("a-1-3");
    expect(other.jobId).toBe("a-3-3");
    expect(
      await sql("SELECT job_id FROM agboss_erasure_jobs WHERE tenant_id = 'op-4' ORDER BY 1"),
    ).toEqual([{ job_id: "a-1-3" }, { job_id: "a-3-3" }]);
  });

  it("a tenant's erasure ends the tenant's actor jobs once, and no other tenant's", async () => {
    const leases = leasesOn();
    await leases.openErasure({ jobId: "a-1-4", options: "{}", ...actorOpen("op-5", "ann") });
    await leases.openErasure({ jobId: "x-1-4", options: "{}", ...actorOpen("op-6", "ann") });

    await leases.openErasure({
      jobId: "t-1-4",
      selector: { kind: ErasureKind.Tenant, tenantId: "op-5" },
      options: "{}",
    });
    const later = await leases.openErasure({
      jobId: "a-2-4",
      options: "{}",
      ...actorOpen("op-5", "bob", "anon:11"),
    });
    await leases.openErasure({
      jobId: "t-2-4",
      selector: { kind: ErasureKind.Tenant, tenantId: "op-5" },
      options: "{}",
    });

    const jobs = await sql(
      "SELECT job_id, status, epoch, lease_until::float8 AS lease, sealed_actor_id FROM agboss_erasure_jobs WHERE kind = 'actor' AND tenant_id IN ('op-5', 'op-6') ORDER BY job_id",
    );
    expect(jobs).toEqual([
      { job_id: "a-1-4", status: "cancelled", epoch: 1, lease: 0, sealed_actor_id: null },
      { job_id: "a-2-4", status: "erasing", epoch: 0, lease: 0, sealed_actor_id: "sealed-bob" },
      { job_id: "x-1-4", status: "erasing", epoch: 0, lease: 0, sealed_actor_id: "sealed-ann" },
    ]);
    expect(later.status).toBe(ErasureStatus.Erasing);
  });

  it("a tenant whose rewrites no held key reads refuses a new actor request, fail closed", async () => {
    await sql(
      `INSERT INTO agboss_actor_rewrites (tenant_id, lookup_hash, pseudonym, anonymise_org_id, key_checks)
       VALUES ('op-7', 'h', 'p', false, '{some-other-key}')`,
    );

    await expect(
      leasesOn().openErasure({ jobId: "a-1-5", options: "{}", ...actorOpen("op-7", "ann") }),
    ).rejects.toBeInstanceOf(ActorKeyMismatchError);
  });
});

describe("actorRewriteById", () => {
  it("answers the first hash's rewrite first, then the next one's, and none for another tenant's or an unknown hash", async () => {
    await sql(
      `INSERT INTO agboss_actor_rewrites (tenant_id, lookup_hash, pseudonym, anonymise_org_id, key_checks)
       VALUES ('ar-1', 'h-new', 'p-new', true, '{k1,k2}'), ('ar-1', 'h-old', 'p-old', false, '{k3}'),
              ('ar-2', 'h-new', 'p-other', false, '{}')`,
    );
    const pool = connectionTo(database.url()).pool;

    expect(await actorRewriteById(pool, "ar-1", ["h-new", "h-old"])).toEqual({
      lookupHash: "h-new",
      pseudonym: "p-new",
      anonymiseOrgId: true,
      keyChecks: ["k1", "k2"],
    });
    expect(await actorRewriteById(pool, "ar-1", ["h-old", "h-new"])).toMatchObject({
      lookupHash: "h-old",
    });
    expect(await actorRewriteById(pool, "ar-1", ["h-none", "h-old"])).toEqual({
      lookupHash: "h-old",
      pseudonym: "p-old",
      anonymiseOrgId: false,
      keyChecks: ["k3"],
    });
    expect(await actorRewriteById(pool, "ar-1", ["h-none"])).toBeUndefined();
    expect(await actorRewriteById(pool, "ar-3", ["h-new"])).toBeUndefined();
  });
});

describe("the keys and rows of a job", () => {
  it("keysOf names the owner, the thread or the actor hash of a selector, and null for the rest", () => {
    expect(keysOf({ kind: ErasureKind.Owner, tenantId: "t", ownerId: "o" })).toEqual({
      owner: "o",
      thread: null,
      actor: null,
    });
    expect(keysOf({ kind: ErasureKind.Thread, tenantId: "t", threadId: "h" })).toEqual({
      owner: null,
      thread: "h",
      actor: null,
    });
    expect(keysOf({ kind: ErasureKind.Actor, tenantId: "t", lookupHash: "x" })).toEqual({
      owner: null,
      thread: null,
      actor: "x",
    });
    expect(keysOf({ kind: ErasureKind.Tenant, tenantId: "t" })).toEqual({
      owner: null,
      thread: null,
      actor: null,
    });
  });

  const row = (fields: Record<string, unknown>) => ({
    job_id: "j",
    tenant_id: "t",
    kind: "tenant",
    owner_id: null,
    thread_id: null,
    actor_hash: null,
    sealed_actor_id: null,
    status: "blocked",
    options: "{}",
    state: "{}",
    created_at: 5,
    epoch: 2,
    lease_until: 9,
    ...fields,
  });

  it("a job row is read as the job its kind names, its seal kept when it has one, and a row lacking its key is refused", () => {
    expect(jobOf(row({}))).toEqual({
      jobId: "j",
      selector: { kind: "tenant", tenantId: "t" },
      status: "blocked",
      options: "{}",
      state: "{}",
      createdAt: 5,
      epoch: 2,
    });
    expect(jobOf(row({ kind: "owner", owner_id: "o" })).selector).toEqual({
      kind: "owner",
      tenantId: "t",
      ownerId: "o",
    });
    expect(jobOf(row({ kind: "thread", thread_id: "h" })).selector).toEqual({
      kind: "thread",
      tenantId: "t",
      threadId: "h",
    });
    expect(jobOf(row({ kind: "actor", actor_hash: "x", sealed_actor_id: "s" }))).toMatchObject({
      selector: { kind: "actor", tenantId: "t", lookupHash: "x" },
      sealedActorId: "s",
    });
    for (const kind of ["owner", "thread", "actor"])
      expect(() => jobOf(row({ kind }))).toThrow("an erasure job row lacks the key its kind names");
  });
});

describe("what an opening refuses and what it leaves alone", () => {
  const owner = (tenantId: string, ownerId: string) => ({
    kind: ErasureKind.Owner as const,
    tenantId,
    ownerId,
  });

  it("an owner's erasure ends no actor request of its tenant, a tenant's does", async () => {
    const leases = leasesOn();
    await leases.openErasure({ jobId: "a-1-8", options: "{}", ...actorOpen("op-8", "ann") });

    await leases.openErasure({ jobId: "o-1-8", selector: owner("op-8", "bob"), options: "{}" });

    expect(
      await sql("SELECT status, epoch FROM agboss_erasure_jobs WHERE job_id = 'a-1-8'"),
    ).toEqual([{ status: "erasing", epoch: 0 }]);
  });

  it("a cancel the job is past refuses and keeps its block: claims stay refused", async () => {
    const leases = leasesOn();
    const job = await leases.openErasure({
      jobId: "o-2-9",
      selector: owner("op-9", "ann"),
      options: "{}",
    });
    await leases.claimErasure(job.jobId, seconds(10));
    await sql("UPDATE agboss_erasure_jobs SET status = 'erasing' WHERE job_id = 'o-2-9'");

    expect(await leases.cancelErasure(job.jobId)).toMatchObject({ kind: "refused" });

    expect(await sql("SELECT job_id FROM agboss_erasure_blocks WHERE job_id = 'o-2-9'")).toEqual([
      { job_id: "o-2-9" },
    ]);
  });

  it("a job that is not on its row after it was written is damage, said so", async () => {
    const { pool } = scriptedPool(() => undefined);

    await expect(
      inPoolTransaction(pool, (client) =>
        openedErasure(client, { jobId: "gone", selector: owner("op-10", "ann"), options: "{}" }, 0),
      ),
    ).rejects.toThrow("the erasure job just opened is not on its row");
  });

  it("an actor request whose tenant's lock stays taken is refused, to be retried", async () => {
    const { pool } = scriptedPool((sql) => {
      if (sql.includes("unreadable")) return [{ unreadable: false }];
      if (sql.includes("pg_try_advisory_xact_lock")) return [{ got: false }];
      return undefined;
    });
    const request = { jobId: "locked", options: "{}", ...actorOpen("op-11", "ann") };

    await expect(
      inPoolTransaction(pool, (client) => openedErasure(client, request, 0)),
    ).rejects.toThrow(
      "the actor lock of the tenant stayed taken by writes in flight: the request is retried",
    );
  });

  it("the claim's lock of the tenant is a shared one, the opening's an exclusive one", async () => {
    const pool = connectionTo(database.url()).pool;
    const modeOf = async (take: (client: PoolClient) => Promise<unknown>): Promise<unknown> => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await take(client);
        const { rows } = await client.query<{ mode: string }>(
          "SELECT mode FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()",
        );
        return rows.map((row) => row.mode);
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    };

    expect(await modeOf((client) => lockedForClaim(client, "op-12"))).toEqual(["ShareLock"]);
    expect(
      await modeOf((client) =>
        openedErasure(
          client,
          { jobId: "lock-mode", selector: owner("op-12", "ann"), options: "{}" },
          0,
        ),
      ),
    ).toContain("ExclusiveLock");
  });

  it("the claim's lock and the opening's are one named lock of the tenant", async () => {
    const { pool, sent } = scriptedPool(() => undefined);

    await inPoolTransaction(pool, (client) => lockedForClaim(client, "op-14"));

    expect(sent.find(({ sql }) => sql.includes("advisory"))).toMatchObject({
      sql: expect.stringContaining("'agboss_erasure:' || $1::text") as string,
      values: ["op-14"],
    });
  });

  it("the store hands out an actor's rewrite by the hashes it is given", async () => {
    await sql(
      `INSERT INTO agboss_actor_rewrites (tenant_id, lookup_hash, pseudonym, anonymise_org_id, key_checks)
       VALUES ('op-13', 'h-1', 'p-1', false, '{k}')`,
    );

    expect(await leasesOn().actorRewriteOf("op-13", ["h-0", "h-1"])).toEqual({
      lookupHash: "h-1",
      pseudonym: "p-1",
      anonymiseOrgId: false,
      keyChecks: ["k"],
    });
  });
});
