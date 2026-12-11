import type { ActorRewriteRecord } from "@agboss/core";
import { z } from "zod";
import { rowsOf, type Queryable } from "../../connection/query.js";

/** The rewrite of an actor of a tenant under one of the lookup hashes: the first hash's row first (agbossjs/agboss#1471). */

const RewriteRow = z.object({
  lookup_hash: z.string(),
  pseudonym: z.string(),
  anonymise_org_id: z.boolean(),
  key_checks: z.array(z.string()),
});

export async function actorRewriteById(
  database: Queryable,
  tenantId: string,
  lookupHashes: readonly string[],
): Promise<ActorRewriteRecord | undefined> {
  const rows = (
    await rowsOf(
      database,
      `SELECT lookup_hash, pseudonym, anonymise_org_id, key_checks FROM agboss_actor_rewrites
       WHERE tenant_id = $1 AND lookup_hash = ANY($2::text[])`,
      [tenantId, [...lookupHashes]],
    )
  ).map((row) => RewriteRow.parse(row));
  const found = lookupHashes
    .map((hash) => rows.find((one) => one.lookup_hash === hash))
    .find((one) => one !== undefined);
  return found === undefined
    ? undefined
    : {
        lookupHash: found.lookup_hash,
        pseudonym: found.pseudonym,
        anonymiseOrgId: found.anonymise_org_id,
        keyChecks: found.key_checks,
      };
}
