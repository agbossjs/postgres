import type { PauseRecord } from "@agboss/core";
import { ActorShape } from "@agboss/core/stores";
import type { Queryable } from "../../connection/query.js";
import { guardingOf } from "./postgres-actors.js";

/**
 * A pause as a write keeps it (agbossjs/agboss#1471): the record's `assignees` and trail guarded by the pause's shape and
 * its answer's `actor` by the answer's — SQLite keeps them in two columns, PostgreSQL in one `record` — and the actor ids
 * it names, for the `actor_ids` column the anonymisation finds the row by.
 */
export async function guardedPause(
  client: Queryable,
  pause: PauseRecord,
): Promise<{ readonly pause: PauseRecord; readonly ids: readonly string[] }> {
  const parts: [ActorShape, unknown][] = [[ActorShape.Pause, pause]];
  if (pause.answer !== undefined) parts.push([ActorShape.PauseAnswer, pause.answer]);
  const guarding = await guardingOf(client, pause.tenantId, parts);
  const record = guarding(ActorShape.Pause, pause);
  const ids = new Set(record.ids);
  if (pause.answer === undefined) return { pause: record.value as PauseRecord, ids: [...ids] };
  const answer = guarding(ActorShape.PauseAnswer, pause.answer);
  for (const id of answer.ids) ids.add(id);
  return {
    pause: { ...(record.value as PauseRecord), answer: answer.value as PauseRecord["answer"] },
    ids: [...ids],
  };
}
