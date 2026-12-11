import { erasingOn } from "./erasure/erase-by-map.js";
import type { DataMap } from "@agboss/core";
import { OUTBOUND_CALL_DATA_MAP } from "./data-maps/service-maps.js";
import { Injectable, StoreClock } from "@agboss/core";
import {
  OutboundCallRepository,
  OutboundCallStatus,
  pendingOutboundCallOf,
  type EffectKey,
  type OutboundCallClaim,
  type OutboundCallFailure,
  type OutboundCallIntent,
  type OutboundCallLease,
  type OutboundCallLeaseState,
  type OutboundCallRecord,
  type OutboundCallState,
  type OutboundCallStatusQuery,
  type Page,
  type StoreDescriptor,
} from "@agboss/core/stores";
import type { PoolClient } from "pg";
import { PostgresConnection } from "../connection/postgres-connection.js";
import { changesOf, rowsOf } from "../connection/query.js";
import { inLongTransaction, inPoolTransaction } from "../connection/transaction.js";
import { checkCancel, checkNotErased } from "./cancel-fence.js";
import { checkFence } from "./fence.js";
import { storeNowOf } from "./store-time.js";
import { escapedText } from "./nul-escape.js";
import { foundRowOf } from "./outbound-calls/outbound-call-lookup.js";
import { leaseStateIn } from "./outbound-calls/lease-state.js";
import {
  callRecordOf,
  storedJsonOf,
  whereOf,
  type AsRead,
  type Change,
  type ChangeAt,
  CHANGED_RECORD,
  SAVE,
  saveValuesOf,
} from "./outbound-calls/outbound-call-rows.js";
import { callsPageOf } from "./outbound-call-pages.js";
import { assertKeyAtEntry } from "./key-entry.js";

/**
 * `OutboundCallRepository` on PostgreSQL (agbossjs/agboss#505, #508): one row per intent in
 * `agboss_outbound_calls`, beside `agboss_execution_leases` and the scopes' marks of the fenced
 * effects. Every fenced method is one transaction at `READ COMMITTED`: the key's name, its lease
 * row `SELECT … FOR UPDATE` (held at its token, not released, not expired — else
 * `ExecutionFencedError`) and the scope's mark raised, then one statement. `saveIfAbsent` is an
 * `INSERT … ON CONFLICT DO NOTHING` on the unique index of the key's identity (by step, or by
 * tenant, name and business key), so of two savers exactly one records; every move is one
 * `UPDATE … WHERE` the row's status, attempt and attempt owner are as the caller read them — a
 * compare-and-set the row lock and PostgreSQL's re-check of the `WHERE` make atomic, also for one
 * business key moved under two leases that no lease lock serializes. `leaseStateOf` locks the
 * lease row and closes an expired one in the same transaction. Listed with
 * `PostgresExecutionLeaseRepository`, whose leases it reads.
 */
@Injectable({ deps: [PostgresConnection, StoreClock], effect: "writes-db" })
export class PostgresOutboundCallRepository extends OutboundCallRepository {
  /** What the store keeps of a person (agbossjs/agboss#1470, ADR-0037). */
  static readonly dataMap: DataMap = OUTBOUND_CALL_DATA_MAP;

  /** Executes the data map's erasure for the scope (agbossjs/agboss#1471, ADR-0037). */
  readonly eraseData = erasingOn(() => this.connection.pool, OUTBOUND_CALL_DATA_MAP);

  /** One transactional backend with the other PostgreSQL stores (agbossjs/agboss#526). */
  static override readonly store: StoreDescriptor = { backend: "postgres" };

  constructor(
    private readonly connection: PostgresConnection,
    private readonly clock: StoreClock,
  ) {
    super();
  }

  ping(): Promise<void> {
    return this.connection.ping();
  }

  findByKey(key: EffectKey): Promise<OutboundCallRecord | undefined> {
    return this.#fenced(key, {}, async (client, now) => {
      const row = await foundRowOf(client, key);
      return row === undefined ? undefined : { ...callRecordOf(row), readAt: now.toISOString() };
    });
  }

  saveIfAbsent(key: EffectKey, intent: OutboundCallIntent): Promise<boolean> {
    // a new intent is a new send (agbossjs/agboss#909): refused after the tree's cancel
    return this.#fenced(key, { isSend: true }, async (client, now) => {
      const startedAt = now.toISOString();
      const record = {
        ...pendingOutboundCallOf(key, intent, this.clock.now()),
        attemptStartedAt: startedAt,
        firstAttemptStartedAt: startedAt,
      };
      const saved = await changesOf(
        client,
        SAVE,
        saveValuesOf(key, record, intent.rootExecutionId),
      );
      return saved === 1;
    });
  }

  markPending(
    key: EffectKey,
    expected: OutboundCallState,
    claim: OutboundCallClaim,
  ): Promise<boolean> {
    const status = OutboundCallStatus.Pending;
    const claimed = (now: Date): Change => ({
      status,
      ...claim,
      fields: { status, ...claim, attemptStartedAt: now.toISOString() },
    });
    return this.#moved(key, expected, claimed, { isSend: true });
  }

  markCompleted(
    key: EffectKey,
    attemptOwner: string,
    result: string,
    expiresAt: Date | null,
  ): Promise<boolean> {
    const status = OutboundCallStatus.Completed;
    const endedAt = this.clock.now().toISOString();
    return this.#moved(
      key,
      { status: OutboundCallStatus.Pending, attemptOwner },
      () => ({ status, expiresAt, fields: { status, result, endedAt } }),
      { isPayload: true },
    );
  }

  markFailed(
    key: EffectKey,
    attemptOwner: string,
    failure: OutboundCallFailure,
    expiresAt: Date | null,
  ): Promise<boolean> {
    const status = OutboundCallStatus.Failed;
    const endedAt = this.clock.now().toISOString();
    const { name, code, message } = failure;
    return this.#moved(
      key,
      { status: OutboundCallStatus.Pending, attemptOwner },
      () => ({ status, expiresAt, fields: { status, failure: { name, code, message }, endedAt } }),
      { isPayload: true },
    );
  }

  async findAllByTenantIdAndRootExecutionId(
    tenantId: string,
    rootExecutionId: string,
  ): Promise<readonly OutboundCallRecord[]> {
    const rows = await rowsOf(
      this.connection.pool,
      "SELECT record FROM agboss_outbound_calls WHERE tenant_id = $1 AND root_execution_id = $2 ORDER BY id",
      [tenantId, rootExecutionId],
    );
    return rows.map(callRecordOf);
  }

  /** A page of a tenant's calls in `status` (agbossjs/agboss#825): keyset on the identity `id`. */
  findAllByTenantIdAndStatus(query: OutboundCallStatusQuery): Promise<Page<OutboundCallRecord>> {
    return callsPageOf(this.connection.pool, query);
  }

  /**
   * Removes the ended calls whose `expires_at` has come (`<= now`); a call with none (`Ttl.Forever`,
   * or still pending) is never removed. How many went.
   */
  deleteExpired(now: Date): Promise<number> {
    return inLongTransaction(this.connection.pool, (client) =>
      changesOf(
        client,
        "DELETE FROM agboss_outbound_calls WHERE expires_at IS NOT NULL AND expires_at <= $1",
        [now],
      ),
    );
  }

  leaseStateOf(lease: OutboundCallLease): Promise<OutboundCallLeaseState> {
    return inPoolTransaction(this.connection.pool, (client) =>
      leaseStateIn(client, lease, storeNowOf(this.clock)),
    );
  }

  /**
   * The compare-and-set of `key`'s row, fenced: `changeAt(now)` — `now` the store's time the fence
   * decided by — written under the key's lease and token only while the row is still `from`; one
   * statement, `true` when it changed the row.
   */
  #moved(
    key: EffectKey,
    from: AsRead,
    changeAt: ChangeAt,
    kind: { readonly isSend?: boolean; readonly isPayload?: boolean } = {},
  ): Promise<boolean> {
    return this.#fenced(key, kind, async (client, now) => {
      const change = changeAt(now);
      const fields = { ...change.fields, token: key.token, leaseExecutionId: key.leaseExecutionId };
      const [where, values] = whereOf(key, 5);
      const changed = await changesOf(
        client,
        `UPDATE agboss_outbound_calls SET record = ${CHANGED_RECORD}, status = $2,
           attempt = COALESCE($3::integer, attempt), attempt_owner = COALESCE($4::text, attempt_owner),
           expires_at = $8::timestamptz
         WHERE ${where} AND status = $9 AND ($10::integer IS NULL OR attempt = $10)
           AND attempt_owner = $11 AND NOT erased`,
        [
          storedJsonOf(fields),
          change.status,
          change.attempt ?? null,
          change.attemptOwner === undefined ? null : escapedText(change.attemptOwner),
          ...values,
          change.expiresAt ?? null,
          from.status,
          from.attempt ?? null,
          escapedText(from.attemptOwner),
        ],
      );
      return changed === 1;
    });
  }

  /**
   * `work` after the fencing checks (the lease row locked, the mark raised) and, for a method that
   * starts a send (`isSend`), the tree's cancel (agbossjs/agboss#909), in one transaction.
   */
  async #fenced<TValue>(
    key: EffectKey,
    kind: { readonly isSend?: boolean; readonly isPayload?: boolean },
    work: (client: PoolClient, now: Date) => Promise<TValue>,
  ): Promise<TValue> {
    assertKeyAtEntry(key);
    return inPoolTransaction(this.connection.pool, async (client) => {
      const now = await checkFence(client, key, storeNowOf(this.clock));
      if (kind.isSend === true) await checkCancel(client, key);
      else if (kind.isPayload === true) await checkNotErased(client, key);
      return work(client, now);
    });
  }
}
