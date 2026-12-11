import { z } from "zod";
import { changesOf, firstRowOf, type Queryable } from "../../connection/query.js";

/** The rewrite table of the anonymised actors of a tenant (agbossjs/agboss#1471): what is recorded and what is refused. */

/** One actor's rewrite as the table keeps it (`ActorRewriteRecord`'s fields). */
export interface RewriteInsert {
  readonly lookupHash: string;
  readonly pseudonym: string;
  readonly anonymiseOrgId: boolean;
  readonly keyChecks: readonly string[];
}

/**
 * Records an actor's rewrite under every key the writer holds: a pseudonym once given is kept, the organisation's flag
 * only ever rises, the key checks are the writer's latest. The caller holds the actor lock exclusive.
 */
export async function recordedRewrites(
  client: Queryable,
  tenantId: string,
  rewrites: readonly RewriteInsert[],
): Promise<void> {
  for (const rewrite of rewrites)
    await changesOf(
      client,
      `INSERT INTO agboss_actor_rewrites (tenant_id, lookup_hash, pseudonym, anonymise_org_id, key_checks)
       VALUES ($1, $2, $3, $4, $5::text[])
       ON CONFLICT (tenant_id, lookup_hash) DO UPDATE SET
         anonymise_org_id = agboss_actor_rewrites.anonymise_org_id OR EXCLUDED.anonymise_org_id,
         key_checks = EXCLUDED.key_checks`,
      [
        tenantId,
        rewrite.lookupHash,
        rewrite.pseudonym,
        rewrite.anonymiseOrgId,
        [...rewrite.keyChecks],
      ],
    );
}

/**
 * Refuses (fail closed) a tenant that has a rewrite none of this key ring's keys can read: an actor request opened under
 * a key that matches none would mint a second pseudonym for an actor already anonymised.
 */
export async function assertRewritesReadable(
  client: Queryable,
  tenantId: string,
  keyChecks: readonly string[],
  fail: () => Error,
): Promise<void> {
  const row = await firstRowOf(
    client,
    `SELECT EXISTS (SELECT 1 FROM agboss_actor_rewrites WHERE tenant_id = $1
       AND NOT (key_checks && $2::text[])) AS unreadable`,
    [tenantId, [...keyChecks]],
  );
  if (z.object({ unreadable: z.boolean() }).parse(row).unreadable) throw fail();
}
