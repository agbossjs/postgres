import type { ActorAnonymisation, ActorKeyring } from "@agboss/core";
import { z } from "zod";
import type { PostgresConnection } from "../../connection/postgres-connection.js";
import { rowsOf } from "../../connection/query.js";
import { escapedText } from "../nul-escape.js";
import { anonymisedActor, type ActorTable } from "./anonymise.js";

/** The actor members of the stores that name actors (agbossjs/agboss#1471), over their connection: bound once, as members of each store. */

type Connection = () => PostgresConnection;

/** `bindActorKeyring` of a store: the key its write guard works under, the one of the connection every store of the pool shares. */
export const bindingKeyring =
  (connection: Connection) =>
  (keyring: ActorKeyring | undefined): void => {
    connection().actors.keyring = keyring;
  };

/** `anonymiseActor` of a store over its tables. */
export const anonymising =
  (connection: Connection, tables: readonly ActorTable[]) =>
  (request: ActorAnonymisation): Promise<Readonly<Record<string, number>>> =>
    anonymisedActor(connection().pool, tables, request);

const OpenPause = z.object({ pause_id: z.string(), is_sole: z.boolean() });

/**
 * The pending pauses assigned to the actor, found by the `actor_ids` index: whether it is the one assignee (nobody else may
 * answer the pause). The assignees of a record are a JSON array of ids.
 */
const OPEN_PAUSES = `SELECT pause_id,
    COALESCE(jsonb_typeof(record -> 'assignees') = 'array' AND jsonb_array_length(record -> 'assignees') = 1, false) AS is_sole
  FROM agboss_pauses
  WHERE tenant_id = $1 AND status = 'pending' AND actor_ids @> ARRAY[$2]::text[]
    AND jsonb_typeof(record -> 'assignees') = 'array' AND record -> 'assignees' ? $2
  ORDER BY seq`;

/** `openPausesOf` of the pause store. */
export const openingPauses =
  (connection: Connection) =>
  async (
    tenantId: string,
    actorId: string,
  ): Promise<readonly { readonly pauseId: string; readonly isSoleAssignee: boolean }[]> => {
    const rows = await rowsOf(connection().pool, OPEN_PAUSES, [tenantId, escapedText(actorId)]);
    return rows.map((row) => {
      const found = OpenPause.parse(row);
      return { pauseId: found.pause_id, isSoleAssignee: found.is_sole };
    });
  };
