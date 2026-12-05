import {
  ApplicationContext,
  Injectable,
  StoreClock,
  type ExecutionIdentity,
  type ExecutionLease,
  type StoreDescriptor,
} from "@agboss/core";
import type { Milliseconds } from "@agboss/core/units";
import { z } from "zod";
import { PostgresConnection } from "../connection/postgres-connection.js";
import { changesOf, firstRowOf, type Parameters } from "../connection/query.js";
import { inPoolTransaction } from "../connection/transaction.js";
import { inheritFence } from "./tree-fence.js";
import { PostgresErasureLeases } from "./postgres-erasure-leases.repository.js";
import { remainingSql, storeNow, storeNowOf } from "./store-time.js";

/**
 * The lock of the take's read of the lease before it: a take racing a release, a close or another
 * take waits for it and reads what it wrote — without it the read is the statement's snapshot, and
 * a lease released meanwhile would be named as taken over (agbossjs/agboss#1302). A constant of its
 * own, so the mutation shard drops it.
 */
const PREVIOUS_LOCK = "FOR UPDATE";

/**
 * A take starts the lease clean: not yielded, not superseded, whatever the lease before it was. A
 * constant of its own, so the mutation shard drops it (agbossjs/agboss#1327).
 */
const CLEAN = ", yielded = false, superseded = false";

/**
 * Takes the tree's lease unless another holder's is valid, in one statement: a new key is
 * inserted with token 1; an existing row is taken over — token + 1 — only when it was released or
 * expired (`expires_at <= now`: valid while `expires_at > now`, as every core store). `RETURNING`
 * gives a row only when this call took the lease, with the row it replaced: `previous` is read and
 * locked first (`MATERIALIZED`, joined into the insert's source so it is evaluated before the
 * upsert changes the row; `FOR UPDATE`, so a concurrent take is waited for and its result read),
 * and an expired — not released — one is the lease's `takenOverFrom` (agbossjs/agboss#501), and so
 * is one an outbound call's check closed as expired (`superseded`, agbossjs/agboss#508). A finished
 * row (agbossjs/agboss#520) is refused by the same `WHERE`: PostgreSQL evaluates it on the row's
 * latest committed version, after waiting for a concurrent `retire`, so no take passes a finish.
 * Its time is the database's (agbossjs/agboss#533, `$5` null; a test's clock otherwise): the new
 * expiry is that time plus the lease (`$4`, ms), and `remaining` what the lease has left by it.
 */
const ACQUIRE = `WITH previous AS MATERIALIZED (
    SELECT holder_instance_id, token, NOT released OR superseded AS expired
    FROM agboss_execution_leases
    WHERE tenant_id = $1 AND root_execution_id = $2 ${PREVIOUS_LOCK}
  )
  INSERT INTO agboss_execution_leases AS lease
    (tenant_id, root_execution_id, holder_instance_id, token, expires_at, released, yielded,
      superseded)
  SELECT $1::text, $2::text, $3::text, 1,
      ${storeNow(5)} + $4::float8 * interval '1 millisecond', false, false, false
    FROM (SELECT 1) AS one LEFT JOIN previous ON true
  ON CONFLICT (tenant_id, root_execution_id) DO UPDATE SET
    holder_instance_id = EXCLUDED.holder_instance_id,
    token = lease.token + 1,
    expires_at = EXCLUDED.expires_at,
    released = false ${CLEAN}
  WHERE NOT lease.finished AND (lease.released OR lease.expires_at <= ${storeNow(5)})
  RETURNING lease.token, lease.expires_at,
    ${remainingSql("lease.expires_at", storeNow(5))} AS remaining,
    (SELECT holder_instance_id FROM previous WHERE expired) AS previous_holder,
    (SELECT token FROM previous WHERE expired) AS previous_token`;

/**
 * Extends the caller's own lease: its holder and token, not released, still live — `expires_at >
 * now`, the one boundary of every lease check (agbossjs/agboss#534): at the very moment it ends it
 * is over for its holder too, so a lease already over is not revived and a renewal racing another
 * instance's takeover never wins it. By the database's time (agbossjs/agboss#533, `$6` null),
 * read after the row's lock; it answers the time the lease has left.
 */
const RENEW = `UPDATE agboss_execution_leases
  SET expires_at = ${storeNow(6)} + $1::float8 * interval '1 millisecond'
  WHERE tenant_id = $2 AND root_execution_id = $3 AND holder_instance_id = $4
    AND token = $5 AND NOT released AND expires_at > ${storeNow(6)}
  RETURNING ${remainingSql("expires_at", storeNow(6))} AS remaining`;

/**
 * Marks the caller's own lease yielded (agbossjs/agboss#516): its holder waits for children on any
 * instance. Matched as `renew` matches it — its holder and token, not released, not over — and
 * nothing else changes: `acquire` still finds it valid, `renew` keeps extending it. It answers the
 * time the lease has left, by the same time (not extended: a yield is no renewal).
 */
const YIELD = `UPDATE agboss_execution_leases SET yielded = true
  WHERE tenant_id = $1 AND root_execution_id = $2 AND holder_instance_id = $3
    AND token = $4 AND NOT released AND expires_at > ${storeNow(5)}
  RETURNING ${remainingSql("expires_at", storeNow(5))} AS remaining`;

/**
 * The holder takes its own lease back at the next token (agbossjs/agboss#516), held again — matched
 * as `renew` matches it, so a lease already over or taken over is not reclaimed. Under an
 * `Immediate` external pause or a framework hold (agbossjs/agboss#1458) the new token inherits the fence in the same
 * transaction (`inheritFence`: `GREATEST(itself, token + 1)` on the tree's fence row, agbossjs/agboss#1341c, #1336): the holder's first
 * write is refused and it parks; under an `AfterStep` pause or after `unpause` the fence stays.
 */
const RECLAIM = `UPDATE agboss_execution_leases
  SET token = token + 1, yielded = false,
    expires_at = ${storeNow(6)} + $1::float8 * interval '1 millisecond'
  WHERE tenant_id = $2 AND root_execution_id = $3 AND holder_instance_id = $4
    AND token = $5 AND NOT released AND expires_at > ${storeNow(6)}
  RETURNING token, expires_at, ${remainingSql("expires_at", storeNow(6))} AS remaining`;

/**
 * Gives the caller's own lease up; another holder's row is not matched. A lease an outbound call's
 * check closed stays `superseded`: its holder releasing it late does not make it a hand-over; a
 * finished one stays `finished` (the column is not written).
 */
const RELEASE = `UPDATE agboss_execution_leases SET released = true
  WHERE tenant_id = $1 AND root_execution_id = $2 AND holder_instance_id = $3
    AND token = $4`;

/**
 * Gives the caller's own lease up for good (agbossjs/agboss#520): released and `finished`, so no
 * `acquire` passes it again. Matched as `release` matches — its holder and token, also past its end
 * or already released — so a lease another instance took meanwhile (a later token) is kept.
 */
const RETIRE = `UPDATE agboss_execution_leases SET released = true, finished = true, yielded = false
  WHERE tenant_id = $1 AND root_execution_id = $2 AND holder_instance_id = $3
    AND token = $4`;

/** The key, holder and token of `lease`, as the statements above match them. */
const heldBy = (lease: ExecutionLease): readonly [string, string, string, number] => [
  lease.tenantId,
  lease.rootExecutionId,
  lease.holderInstanceId,
  lease.token,
];

/** The lock of `LOCK_ROW`: a constant of its own, so the mutation shard drops it (agbossjs/agboss#1302). */
const ROW_LOCK = "FOR UPDATE";

/**
 * The lease's row, locked first (agbossjs/agboss#533 review M1): an UPDATE computes its `WHERE`
 * and `SET` before it waits for a row another transaction locked `FOR UPDATE` (a fenced write, a
 * `leaseStateOf`) and does not compute them again after — so a renewal, a yield or a reclaim locks
 * the row, then reads the database's time in its own statement, after the wait.
 */
const LOCK_ROW = `SELECT 1 FROM agboss_execution_leases
  WHERE tenant_id = $1 AND root_execution_id = $2 ${ROW_LOCK}`;

const ReclaimedRow = z.object({
  token: z.number(),
  expires_at: z.date(),
  remaining: z.number(),
});

const RenewedRow = z.object({ remaining: z.number() });

/**
 * Keeps a new execution's id (agbossjs/agboss#591): one insert-if-absent on the id's primary key —
 * of concurrent inserts of one id, on any connection, exactly one makes the row (the others wait for
 * it and do nothing); a row is never removed.
 */
/**
 * The only conflict the insert ignores is the id's own: a violation of another unique key is an
 * error, not an id claimed by no one. A constant of its own, so the mutation shard drops it
 * (agbossjs/agboss#1327).
 */
const ID_KEY = "(execution_id)";

const SAVE_EXECUTION_ID = `INSERT INTO agboss_execution_ids (execution_id, tenant_id)
  VALUES ($1, $2) ON CONFLICT ${ID_KEY} DO NOTHING`;

/** A lease's time left as the store answered it (never below 0). */
const remainingOf = (value: number): Milliseconds => Math.max(0, value) as Milliseconds;

const TakenRow = z
  .object({
    token: z.number(),
    expires_at: z.date(),
    remaining: z.number(),
  })
  .and(
    // both from the one previous row, or both null (none, or not taken over)
    z.union([
      z.object({ previous_holder: z.null(), previous_token: z.null() }),
      z.object({ previous_holder: z.string(), previous_token: z.number() }),
    ]),
  );

/**
 * `ExecutionLeaseRepository` on PostgreSQL (#265, #482): one row per tree with its latest lease.
 * Every operation is one statement at `READ COMMITTED` — `acquire` an `INSERT … ON CONFLICT DO
 * UPDATE … WHERE released OR expired`, so of two instances exactly one takes a free lease (the
 * other's conflicting insert waits for the row and finds it held); `renew` and `release` an
 * `UPDATE` matching the holder and the token (0 rows: the lease was lost; a renewal also needs
 * the lease not over yet), and so are `yield` and `reclaim` (agbossjs/agboss#516: `yielded`, the
 * next token), and `retire` (agbossjs/agboss#520: `released` and `finished`, refused by every later
 * `acquire`); `claimExecutionId` (agbossjs/agboss#591) one insert into
 * `agboss_execution_ids`. Times are the database's (agbossjs/agboss#533: `clock_timestamp()` inside each
 * statement, `StoreClock`; a test's clock when one is injected), and every take and renewal answers
 * the time the lease has left. Listed in `@Application({ providers })` with `PostgresConnection`'s
 * `postgresUrl`; a lost connection rejects the call, and the core's holder hands the tree over.
 */
@Injectable({ deps: [PostgresConnection, StoreClock, ApplicationContext] })
export class PostgresExecutionLeaseRepository extends PostgresErasureLeases {
  /** One transactional backend with the other PostgreSQL stores (agbossjs/agboss#526). */
  static override readonly store: StoreDescriptor = { backend: "postgres" };
  constructor(
    connection: PostgresConnection,
    clock: StoreClock,
    private readonly applicationContext: ApplicationContext,
  ) {
    super(connection, clock);
  }

  ping(): Promise<void> {
    return this.connection.ping();
  }

  async claimExecutionId(identity: ExecutionIdentity): Promise<boolean> {
    const parameters = [identity.executionId, identity.tenantId];
    return (await changesOf(this.connection.pool, SAVE_EXECUTION_ID, parameters)) === 1;
  }

  async acquire(
    tenantId: string,
    rootExecutionId: string,
    duration: Milliseconds,
  ): Promise<ExecutionLease | undefined> {
    const holderInstanceId = this.applicationContext.instanceId;
    const taken = await firstRowOf(this.connection.pool, ACQUIRE, [
      ...[tenantId, rootExecutionId, holderInstanceId, duration],
      storeNowOf(this.clock),
    ]);
    if (taken === undefined) return undefined;
    const row = TakenRow.parse(taken);
    const held = {
      ...{ tenantId, rootExecutionId, holderInstanceId, token: row.token },
      ...{ expiresAt: row.expires_at, remaining: remainingOf(row.remaining) },
    };
    return row.previous_holder === null
      ? held
      : {
          ...held,
          takenOverFrom: { holderInstanceId: row.previous_holder, token: row.previous_token },
        };
  }

  async renew(held: ExecutionLease, duration: Milliseconds): Promise<Milliseconds | undefined> {
    const renewed = await this.#locked(held, RENEW, [
      ...[duration, held.tenantId, held.rootExecutionId, held.holderInstanceId, held.token],
      storeNowOf(this.clock),
    ]);
    return renewed === undefined ? undefined : remainingOf(RenewedRow.parse(renewed).remaining);
  }

  async release(held: ExecutionLease): Promise<void> {
    await changesOf(this.connection.pool, RELEASE, heldBy(held));
  }

  async retire(held: ExecutionLease): Promise<void> {
    await changesOf(this.connection.pool, RETIRE, heldBy(held));
  }

  async yield(held: ExecutionLease): Promise<Milliseconds | undefined> {
    const yielded = await this.#locked(held, YIELD, [...heldBy(held), storeNowOf(this.clock)]);
    return yielded === undefined ? undefined : remainingOf(RenewedRow.parse(yielded).remaining);
  }

  async reclaim(held: ExecutionLease, duration: Milliseconds): Promise<ExecutionLease | undefined> {
    const parameters = [...[duration, ...heldBy(held)], storeNowOf(this.clock)];
    // one transaction: the lease row locked and written, then — the lock order of agbossjs/agboss#1336 — the fence row,
    // so the new token inherits an `Immediate` pause's or a hold's fence before any other transaction sees it
    const reclaimed = await inPoolTransaction(this.connection.pool, async (client) => {
      await client.query(LOCK_ROW, [held.tenantId, held.rootExecutionId]);
      const row = await firstRowOf(client, RECLAIM, parameters);
      if (row !== undefined) await inheritFence(client, held, ReclaimedRow.parse(row).token);
      return row;
    });
    if (reclaimed === undefined) return undefined;
    const { tenantId, rootExecutionId, holderInstanceId } = held;
    const row = ReclaimedRow.parse(reclaimed);
    return {
      ...{ tenantId, rootExecutionId, holderInstanceId, token: row.token },
      ...{ expiresAt: row.expires_at, remaining: remainingOf(row.remaining) },
    };
  }

  /** `sql`'s first row, run after `lease`'s row is locked, in one transaction (review M1). */
  #locked(lease: ExecutionLease, sql: string, parameters: Parameters): Promise<unknown> {
    return inPoolTransaction(this.connection.pool, async (client) => {
      await client.query(LOCK_ROW, [lease.tenantId, lease.rootExecutionId]);
      return firstRowOf(client, sql, parameters);
    });
  }
}
