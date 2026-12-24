import type { EffectKey } from "@agboss/core/stores";
import type { PoolClient } from "pg";
import { firstRowOf } from "../connection/query.js";

/**
 * The two digests of one business key while an application's `idempotencySecret` is replaced (agbossjs/agboss#1317d, #1628):
 * under the current secret and under the previous one. Two instances in different steps of the rollout hold the same pair
 * the other way round, so what is unique under one digest is not unique for the key: its writers take a lock on each of its
 * digests, look both up and only then write.
 */

/** The digests of `key`, the current one first; none for a step's key. */
export const digestsOf = (
  key: Pick<EffectKey, "businessKey" | "previousBusinessKey">,
): readonly string[] =>
  key.businessKey === undefined
    ? []
    : [...new Set([key.businessKey, key.previousBusinessKey ?? key.businessKey])];

/**
 * Takes `lock` (a transaction-scoped advisory lock on `$1`) on each digest of `key`, in one order whichever of them is the
 * current one, so two instances never wait for each other. The text is the one of a key with a single digest: an instance
 * that does not know the other secret yet is ordered with them by the digest they share.
 */
export async function lockDigests(client: PoolClient, key: EffectKey, lock: string): Promise<void> {
  for (const digest of [...digestsOf(key)].sort())
    await firstRowOf(client, lock, [JSON.stringify([key.tenantId, key.name, digest])]);
}
