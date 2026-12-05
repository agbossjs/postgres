import type { PauseRecord } from "@agboss/core";
import { ActorShape } from "@agboss/core/stores";
import type { Queryable } from "../../connection/query.js";
import { guardedWrite } from "./postgres-actors.js";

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
  const [main, answer] = await guardedWrite(client, pause.tenantId, parts);
  const record = main?.value as PauseRecord;
  return {
    pause:
      answer === undefined ? record : { ...record, answer: answer.value as PauseRecord["answer"] },
    ids: [...new Set([...(main?.ids ?? []), ...(answer?.ids ?? [])])],
  };
}
