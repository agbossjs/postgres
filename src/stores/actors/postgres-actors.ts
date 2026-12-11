import type { ActorKeyring } from "@agboss/core";
import {
  ActorGuard,
  actorIdsOf,
  type ActorGuardKeys,
  type ActorShape,
  type RewriteBook,
  type RewriteRow,
} from "@agboss/core/stores";
import { z } from "zod";
import { firstRowOf, type Queryable } from "../../connection/query.js";
import { lockedSharedForActors } from "./actor-locks.js";
import { escapedText } from "../nul-escape.js";

/**
 * The actor machinery of one connection (agbossjs/agboss#1471, decisions 61, 118, 122): the key ring the application binds
 * when it starts, the write guard of the six actor-bearing tables and the rewrite table it reads. Every connection of the
 * pool carries it (`client.actors`, set by the pool's client class), so a write deep in another store's transaction finds
 * it without a pool in hand. A client without it is a test's hand-made one: nothing is guarded there.
 *
 * A write is guarded in its own transaction: it takes the tenant's actor lock SHARED, reads the tenant's rewrites (the
 * table, in the same transaction) and maps the value through the core's `ActorGuard`. An anonymisation records its
 * rewrite under the same lock held EXCLUSIVE — by a try-lock it retries, never a wait, so no lock queue forms behind it:
 * the exclusive lock is got only when every write that read the table before the rewrite has ended, so the drain that
 * follows finds each of their rows; a write that begins later reads the rewrite.
 */
export class PostgresActors {
  /** The key the guard works under; `undefined` until the application binds one (a tenant with rewrites then fails closed). */
  keyring: ActorKeyring | undefined;
}

/** The actor machinery of a transaction's connection; `undefined` for a client the pool did not make. */
export function actorsOfClient(client: Queryable): PostgresActors | undefined {
  const found: unknown = Reflect.get(client, "actors");
  return found instanceof PostgresActors ? found : undefined;
}

const BookRow = z.object({
  has_any: z.boolean(),
  has_unreadable: z.boolean(),
  rewrites: z.array(z.object({ hash: z.string(), pseudonym: z.string(), org: z.boolean() })),
});

/**
 * What the guard reads of the tenant's rewrites, in one statement: whether it has any, whether one was written under keys
 * none of which this instance holds, and the rewrites of the hashes the value's ids make (`lookup_hash` is the
 * primary key's second column).
 */
const BOOK = `SELECT
    EXISTS (SELECT 1 FROM agboss_actor_rewrites WHERE tenant_id = $1) AS has_any,
    EXISTS (SELECT 1 FROM agboss_actor_rewrites WHERE tenant_id = $1 AND NOT (key_checks && $2::text[])) AS has_unreadable,
    COALESCE((SELECT json_agg(json_build_object('hash', lookup_hash, 'pseudonym', pseudonym, 'org', anonymise_org_id))
      FROM agboss_actor_rewrites WHERE tenant_id = $1 AND lookup_hash = ANY($3::text[])), '[]'::json) AS rewrites`;

/** A value as the guard leaves it, and the actor ids it then names, as a column keeps them (NUL escaped). */
export interface GuardedActors<TValue> {
  readonly value: TValue;
  readonly ids: readonly string[];
}

/** The ids of a value, as the `actor_ids` column keeps them. */
export const storedIdsOf = (shape: ActorShape, value: unknown): readonly string[] =>
  actorIdsOf(shape, value).map(escapedText);

/** What a write's values are mapped by: each value by its own shape, its ids as the column keeps them. */
export type Guarding = (shape: ActorShape, value: unknown) => GuardedActors<unknown>;

/**
 * The write guard of one write: it reads the tenant's rewrites once, for the ids of every part. An anonymised actor never
 * comes back under its id; a tenant whose rewrites this instance cannot read refuses (`ActorKeyMismatchError`), and one
 * with rewrites and no key bound too (`ActorKeyMissingError`) — the core's rules.
 */
export async function guardingOf(
  client: Queryable,
  tenantId: string,
  parts: readonly (readonly [ActorShape, unknown])[],
): Promise<Guarding> {
  const actors = actorsOfClient(client);
  if (actors === undefined) return (shape, value) => ({ value, ids: storedIdsOf(shape, value) });
  await lockedSharedForActors(client, tenantId);
  const ring = actors.keyring;
  const hashes =
    ring === undefined
      ? []
      : [...new Set(parts.flatMap(([shape, value]) => actorIdsOf(shape, value)))].flatMap((id) => [
          ...ring.lookupHashesOf(tenantId, id),
        ]);
  const book = BookRow.parse(
    await firstRowOf(client, BOOK, [tenantId, ring?.keyChecks() ?? [], hashes]),
  );
  const guard = new ActorGuard(bookOf(book), (): ActorGuardKeys | undefined => ring);
  return (shape, value) => {
    const guarded = guard.value(tenantId, shape, value);
    return { value: guarded, ids: storedIdsOf(shape, guarded) };
  };
}

/** The values of one write mapped by the write guard, each by its own shape. */
export async function guardedWrite(
  client: Queryable,
  tenantId: string,
  parts: readonly (readonly [ActorShape, unknown])[],
): Promise<readonly GuardedActors<unknown>[]> {
  const guarding = await guardingOf(client, tenantId, parts);
  return parts.map(([shape, value]) => guarding(shape, value));
}

/** The one value of a write, guarded. */
export async function guardedValue<TValue>(
  client: Queryable,
  tenantId: string,
  shape: ActorShape,
  value: TValue,
): Promise<GuardedActors<TValue>> {
  const guarded = (await guardingOf(client, tenantId, [[shape, value]]))(shape, value);
  return { value: guarded.value as TValue, ids: guarded.ids };
}

/** The rewrite table's answers, read once, as the guard's synchronous book. */
function bookOf(row: z.infer<typeof BookRow>): RewriteBook {
  return {
    hasAny: () => row.has_any,
    hasUnreadable: () => row.has_unreadable,
    rewriteOf(_tenantId, lookupHashes): RewriteRow | undefined {
      // the first hash's row first: the current key's, then the previous one's
      const found = lookupHashes
        .map((hash) => row.rewrites.find((one) => one.hash === hash))
        .find((one) => one !== undefined);
      return found === undefined
        ? undefined
        : { pseudonym: found.pseudonym, anonymiseOrgId: found.org };
    },
  };
}
