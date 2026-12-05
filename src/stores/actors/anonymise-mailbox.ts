import type { ActorMap } from "@agboss/core/stores";
import { changesOf, firstRowOf, type Queryable } from "../../connection/query.js";
import { escapedJsonOf, escapedText, unescapedJson, unescapedText } from "../nul-escape.js";
import { z } from "zod";
import { NOTICES_ACTORS } from "./actor-tables.js";

/**
 * A mailbox of an anonymised actor (agbossjs/agboss#1471, decision 118): the recipient of a mailbox is an actor id too (the
 * core's SQLite store leaves it raw: reported), so the row moves to the pseudonym's — its notices mapped by the walkers and
 * its recipient by the map — and when the pseudonym already has a mailbox of the pause the two merge in the transaction and
 * the raw row goes: never a refusal, which would block the erasure. A merge keeps every notice, the delivered ones of each
 * first (they are not delivered again), the undelivered ones after, numbered from 1.
 */

const Stored = z.object({
  recipient: z.string(),
  pause_id: z.string(),
  notices: z.unknown(),
  delivered: z.coerce.number(),
});
const Target = z.object({
  notices: z.unknown(),
  delivered: z.coerce.number(),
  actor_ids: z.array(z.string()),
});

const arrayOf = (value: unknown): readonly Record<string, unknown>[] =>
  Array.isArray(value) ? (value as Record<string, unknown>[]) : [];

const UPDATE_RECIPIENT = `UPDATE agboss_pause_notices SET recipient = $4, notices = $5::jsonb,
    actor_ids = $6::text[] WHERE tenant_id = $1 AND pause_id = $2 AND recipient = $3`;

const LOCK_TARGET = `SELECT notices, delivered, actor_ids FROM agboss_pause_notices
  WHERE tenant_id = $1 AND pause_id = $2 AND recipient = $3 FOR UPDATE`;

const MERGE = `UPDATE agboss_pause_notices SET notices = $4::jsonb, delivered = $5::integer,
    actor_ids = ARRAY(SELECT DISTINCT unnest(actor_ids || $6::text[]))
  WHERE tenant_id = $1 AND pause_id = $2 AND recipient = $3`;

/**
 * Moves or merges the mailbox when its recipient is the anonymised actor; `false` when it is not (the caller rewrites the
 * notices in place). The row is locked by the batch that read it.
 */
export async function rewrittenMailbox(
  client: Queryable,
  tenantId: string,
  row: Readonly<Record<string, unknown>>,
  map: ActorMap,
): Promise<boolean> {
  const stored = Stored.parse(row);
  const recipient = unescapedText(stored.recipient);
  const moved = map.id(recipient);
  if (moved === recipient) return false;
  const walked = NOTICES_ACTORS.columns[0]?.walk(unescapedJson(stored.notices), map);
  const notices = arrayOf(walked);
  const ids = [
    ...new Set([
      ...(NOTICES_ACTORS.columns[0]?.ids(walked) ?? []).map(escapedText),
      escapedText(moved),
    ]),
  ];
  const target = await firstRowOf(client, LOCK_TARGET, [
    tenantId,
    stored.pause_id,
    escapedText(moved),
  ]);
  if (target === undefined) {
    await changesOf(client, UPDATE_RECIPIENT, [
      ...[tenantId, stored.pause_id, stored.recipient, escapedText(moved)],
      ...[escapedJsonOf(notices), ids],
    ]);
    return true;
  }
  const kept = Target.parse(target);
  const there = arrayOf(unescapedJson(kept.notices));
  const merged = [
    ...there.slice(0, kept.delivered),
    ...notices.slice(0, stored.delivered),
    ...there.slice(kept.delivered),
    ...notices.slice(stored.delivered),
  ].map((notice, index) => ({ ...notice, seq: index + 1 }));
  await changesOf(client, MERGE, [
    ...[tenantId, stored.pause_id, escapedText(moved), escapedJsonOf(merged)],
    ...[kept.delivered + stored.delivered, ids],
  ]);
  await changesOf(
    client,
    "DELETE FROM agboss_pause_notices WHERE tenant_id = $1 AND pause_id = $2 AND recipient = $3",
    [tenantId, stored.pause_id, stored.recipient],
  );
  return true;
}
