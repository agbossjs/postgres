import { z } from "zod";
import { firstRowOf, type Queryable } from "../../connection/query.js";

/** The tenant's actor lock (agbossjs/agboss#1471): writes hold it shared, an anonymisation's rewrite exclusive by a try-lock. */

const LOCK_NAME = "agboss_actors:";

/** The tenant's actor lock, shared: held to the end of the transaction. */
export const lockedSharedForActors = (client: Queryable, tenantId: string): Promise<unknown> =>
  firstRowOf(
    client,
    `SELECT pg_advisory_xact_lock_shared(hashtextextended('${LOCK_NAME}' || $1::text, 0))`,
    [tenantId],
  );

/** How long an anonymisation waits for the writes in flight before it gives up (it is retried by the recovery sweep). */
export const ACTOR_LOCK_TRIES = 600;
export const ACTOR_LOCK_PAUSE_MS = 50;

/** The tenant's actor lock, exclusive, by try-lock: `true` once got, `false` after `tries` refusals. */
export async function lockedExclusiveForActors(
  client: Queryable,
  tenantId: string,
  tries = ACTOR_LOCK_TRIES,
): Promise<boolean> {
  for (let attempt = 0; attempt < tries; attempt += 1) {
    const row = LockedRow.parse(
      await firstRowOf(
        client,
        `SELECT pg_try_advisory_xact_lock(hashtextextended('${LOCK_NAME}' || $1::text, 0)) AS got`,
        [tenantId],
      ),
    );
    if (row.got) return true;
    // the wait is the database's: no timer of the process (the clock is the application's)
    await firstRowOf(client, "SELECT pg_sleep($1::double precision / 1000)", [ACTOR_LOCK_PAUSE_MS]);
  }
  return false;
}

const LockedRow = z.object({ got: z.boolean() });
