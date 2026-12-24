import type { EffectKey } from "@agboss/core/stores";
import type { PoolClient } from "pg";
import { changesOf } from "../../connection/query.js";
import { escapedText } from "../nul-escape.js";
import { identitiesOf } from "./outbound-call-lookup.js";
import {
  CHANGED_RECORD,
  storedJsonOf,
  whereOf,
  type AsRead,
  type Change,
} from "./outbound-call-rows.js";

/** The change, written only while the row is as it was read; `where` says which row, from parameter `$5` on. */
const moveOf = (where: string): string =>
  `UPDATE agboss_outbound_calls SET record = ${CHANGED_RECORD}, status = $2,
     attempt = COALESCE($3::integer, attempt), attempt_owner = COALESCE($4::text, attempt_owner),
     expires_at = $8::timestamptz
   WHERE ${where} AND status = $9 AND ($10::integer IS NULL OR attempt = $10)
     AND attempt_owner = $11 AND NOT erased`;

/**
 * The compare-and-set of `key`'s row, in the caller's fenced transaction: `change` over a row still `from`, `true` when it
 * changed one. While a secret is replaced the row may be under the previous digest (agbossjs/agboss#1628): that one is
 * tried when the current one has no such row, and its state and attempt owner say it is the row the caller read.
 */
export async function isMoved(
  client: PoolClient,
  key: EffectKey,
  from: AsRead,
  change: Change,
): Promise<boolean> {
  const fields = { ...change.fields, token: key.token, leaseExecutionId: key.leaseExecutionId };
  for (const identity of identitiesOf(key)) {
    const [where, values] = whereOf(identity, 5);
    const changed = await changesOf(client, moveOf(where), [
      storedJsonOf(fields),
      change.status,
      change.attempt ?? null,
      change.attemptOwner === undefined ? null : escapedText(change.attemptOwner),
      ...values,
      change.expiresAt ?? null,
      from.status,
      from.attempt ?? null,
      escapedText(from.attemptOwner),
    ]);
    if (changed === 1) return true;
  }
  return false;
}
