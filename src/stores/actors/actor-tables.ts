import { actorIdsOf, ActorShape, rewrittenActors, type ActorMap } from "@agboss/core/stores";

/** The tables that name actors (agbossjs/agboss#1471, decision 118) and how each column is stored and walked. */

/** One column that names actors: how it is stored and read, and the walk over it. */
export interface ActorColumn {
  readonly name: string;
  /** `jsonb` with escaped strings, a `text` holding JSON as written, or a `text` that is one escaped actor id. */
  readonly stored: "jsonb" | "json-text" | "id-text";
  readonly walk: (value: unknown, map: ActorMap) => unknown;
  readonly ids: (value: unknown) => readonly string[];
}

/** A table that names actors, keyed by its tenant and `keys`. */
export interface ActorTable {
  readonly name: string;
  readonly keys: readonly string[];
  readonly columns: readonly ActorColumn[];
  /** A pause's mailboxes: the key `recipient` names an actor, and rows of two recipients merge into one. */
  readonly isMailbox?: true;
}

const shaped = (shape: ActorShape): Pick<ActorColumn, "walk" | "ids"> => ({
  walk: (value, map) => rewrittenActors(shape, value, map),
  ids: (value) => actorIdsOf(shape, value),
});

const answerOf = (value: unknown): unknown =>
  (value as { readonly answer?: unknown } | null)?.answer;

/** A pause's record: its own shape, and its answer's `actor` by the answer's. */
const PAUSE_RECORD: Pick<ActorColumn, "walk" | "ids"> = {
  walk: (value, map) => {
    const walked = rewrittenActors(ActorShape.Pause, value, map);
    const answer = answerOf(value);
    return answer === undefined
      ? walked
      : { ...(walked as object), answer: rewrittenActors(ActorShape.PauseAnswer, answer, map) };
  },
  ids: (value) => {
    const answer = answerOf(value);
    return [
      ...new Set([
        ...actorIdsOf(ActorShape.Pause, value),
        ...(answer === undefined ? [] : actorIdsOf(ActorShape.PauseAnswer, answer)),
      ]),
    ];
  },
};

export const PAUSES_ACTORS: ActorTable = {
  name: "agboss_pauses",
  keys: ["pause_id"],
  columns: [{ name: "record", stored: "jsonb", ...PAUSE_RECORD }],
};
export const PAUSED_RUNS_ACTORS: ActorTable = {
  name: "agboss_paused_executions",
  keys: ["thread_id"],
  columns: [{ name: "run", stored: "json-text", ...shaped(ActorShape.PausedRun) }],
};
/** The notices of a mailbox: the column a rewrite and a merge walk. */
export const NOTICES_COLUMN: ActorColumn = {
  name: "notices",
  stored: "jsonb",
  ...shaped(ActorShape.Notices),
};
/** A pause's mailboxes: one row per recipient, its notices the column. */
export const NOTICES_ACTORS: ActorTable = {
  name: "agboss_pause_notices",
  keys: ["pause_id", "recipient"],
  columns: [NOTICES_COLUMN],
  // the recipient is an actor id too (a mailbox of an anonymised actor moves to its pseudonym), and `delivered` is read with the row
  isMailbox: true,
};
export const ANSWERS_ACTORS: ActorTable = {
  name: "agboss_pause_answers",
  keys: ["root_execution_id", "step_key"],
  columns: [{ name: "record", stored: "json-text", ...shaped(ActorShape.AnswerRecord) }],
};
export const TRANSITIONS_ACTORS: ActorTable = {
  name: "agboss_thread_status_transitions",
  keys: ["thread_id", "seq"],
  columns: [{ name: "actor", stored: "id-text", ...shaped(ActorShape.Transition) }],
};
export const HISTORY_ACTORS: ActorTable = {
  name: "agboss_execution_history",
  keys: ["execution_id"],
  columns: [{ name: "record", stored: "jsonb", ...shaped(ActorShape.History) }],
};
