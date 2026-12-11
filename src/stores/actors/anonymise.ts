import type { ActorAnonymisation } from "@agboss/core";
import { anonymisingMap, type ActorMap } from "@agboss/core/stores";
import type pg from "pg";
import { z } from "zod";
import { changesOf, rowsOf, type Queryable } from "../../connection/query.js";
import { inPoolTransaction } from "../../connection/transaction.js";
import { escapedJsonOf, escapedText, unescapedJson, unescapedText } from "../nul-escape.js";
import { type ActorColumn, type ActorTable } from "./actor-tables.js";
import { rewrittenMailbox } from "./anonymise-mailbox.js";
import { lockedExclusiveForActors } from "./actor-locks.js";
import { recordedRewrites } from "./actor-rewrites.js";

/**
 * The anonymisation of one actor in the tables of PostgreSQL (agbossjs/agboss#1471, decisions 61, 118, 122), the rows the
 * GIN-indexed `actor_ids` column names, rewritten in batches of one transaction each, the pool free between them — so a big
 * anonymisation never holds a lock for its length. A row is locked, read, its columns mapped by their shapes (the core's
 * walkers: only `actor` and `assignees`, never a payload), written back and its `actor_ids` re-made. The same semantics as
 * the core's SQLite store: the rewrite is recorded first, the raw id is drained until nothing names it, and when the
 * organisation is asked for, the pseudonym goes once through (a request made earlier may have left its organisation).
 */

export * from "./actor-tables.js";

/** How many rows one transaction rewrites. */
export const ANONYMISE_BATCH = 200;

/** What a pass looks for: the actor's raw id (drained: the rows leave the index) or its pseudonym (once through, by key). */
interface Pass {
  readonly id: string;
  readonly isDrain: boolean;
}

export type Row = Readonly<Record<string, unknown>>;

/** The value of a column as the walkers read it; `undefined` for a null. */
export function readOf(column: ActorColumn, raw: unknown): unknown {
  if (raw === null || raw === undefined) return undefined;
  switch (column.stored) {
    case "jsonb":
      return unescapedJson(raw);
    case "json-text":
      return JSON.parse(z.string().parse(raw)) as unknown;
    case "id-text":
      return unescapedText(z.string().parse(raw));
  }
}

/** The value of a column as the table keeps it. */
export function storedOf(column: ActorColumn, value: unknown): string {
  switch (column.stored) {
    case "jsonb":
      return escapedJsonOf(value);
    case "json-text":
      return JSON.stringify(value);
    case "id-text":
      return escapedText(z.string().parse(value));
  }
}

/** One row rewritten in place: its columns mapped, its `actor_ids` made again from what they name now. */
async function rewrittenRow(
  client: Queryable,
  table: ActorTable,
  tenantId: string,
  row: Row,
  map: ActorMap,
): Promise<void> {
  if (table.isMailbox && (await rewrittenMailbox(client, tenantId, row, map))) return;
  // the key values are $2.., then each column's new value, then the ids
  const first = table.keys.length + 2;
  const sets: string[] = [];
  const values: unknown[] = [];
  const ids = new Set<string>();
  for (const column of table.columns) {
    const read = readOf(column, row[column.name]);
    if (read === undefined) continue;
    const next = column.walk(read, map);
    for (const id of column.ids(next)) ids.add(escapedText(id));
    values.push(storedOf(column, next));
    // the parameter takes the type of the column it is assigned to (jsonb or text): no cast
    sets.push(`${column.name} = $${String(first + values.length - 1)}`);
  }
  // a mailbox's recipient is an actor id too: it stays in the ids the row is found by, the notices rewritten or not
  if (table.isMailbox) ids.add(z.string().parse(row.recipient));
  values.push([...ids]);
  sets.push(`actor_ids = $${String(first + values.length - 1)}::text[]`);
  const where = [
    "tenant_id = $1",
    ...table.keys.map((key, index) => `${key} = $${String(index + 2)}`),
  ];
  const changed = await changesOf(
    client,
    `UPDATE ${table.name} SET ${sets.join(", ")} WHERE ${where.join(" AND ")}`,
    [tenantId, ...table.keys.map((key) => row[key]), ...values],
  );
  if (changed !== 1)
    throw new Error(`the ${table.name} row of an anonymised actor could not be written`);
}

/** One batch: the rows the actor is named in (after the cursor, in key order), locked and rewritten; their keys. */
async function anonymisedBatch(
  client: Queryable,
  table: ActorTable,
  request: ActorAnonymisation,
  pass: Pass,
  after: readonly unknown[] | undefined,
): Promise<readonly (readonly unknown[])[]> {
  const keys = table.keys.join(", ");
  const columns = [
    ...table.columns.map((column) => column.name),
    ...(table.isMailbox ? ["delivered"] : []),
  ].join(", ");
  const cursor =
    after === undefined
      ? ""
      : `AND (${keys}) > (${after.map((_value, index) => `$${String(index + 3)}`).join(", ")})`;
  const rows = await rowsOf(
    client,
    `SELECT ${keys}, ${columns} FROM ${table.name}
     WHERE tenant_id = $1 AND actor_ids @> ARRAY[$2]::text[] ${cursor}
     ORDER BY ${keys} LIMIT ${String(ANONYMISE_BATCH)} FOR UPDATE`,
    [request.tenantId, escapedText(pass.id), ...(after ?? [])],
  );
  const map = anonymisingMap(request.keyring, request.tenantId, {
    id: request.actorId,
    pseudonym: request.rewrite.pseudonym,
    anonymiseOrgId: request.rewrite.anonymiseOrgId,
  });
  const found: (readonly unknown[])[] = [];
  for (const row of rows as readonly Row[]) {
    found.push(table.keys.map((key) => row[key]));
    await rewrittenRow(client, table, request.tenantId, row, map);
  }
  return found;
}

/** The passes of a request: the raw id, drained; then — when the organisation is asked for — the pseudonym, once through. */
const passesOf = (request: ActorAnonymisation): readonly Pass[] => {
  const raw = { id: request.actorId, isDrain: true };
  return request.rewrite.anonymiseOrgId
    ? [raw, { id: request.rewrite.pseudonym, isDrain: false }]
    : [raw];
};

/**
 * A store's `anonymiseActor` on its pool: the rewrite recorded (under the tenant's actor lock, exclusive: every write that
 * read the rewrite table before it has ended), then each table in batches. The rows rewritten by collection.
 */
export async function anonymisedActor(
  pool: pg.Pool,
  tables: readonly ActorTable[],
  request: ActorAnonymisation,
): Promise<Readonly<Record<string, number>>> {
  await inPoolTransaction(pool, async (client) => {
    if (!(await lockedExclusiveForActors(client, request.tenantId)))
      throw new Error(
        "the actor lock of the tenant stayed taken by writes in flight: the anonymisation is retried",
      );
    await recordedRewrites(
      client,
      request.tenantId,
      request.keyring.rewritesOf(request.tenantId, request.actorId, request.rewrite),
    );
  });
  const counts: Record<string, number> = {};
  for (const table of tables) {
    counts[table.name] = 0;
    for (const pass of passesOf(request)) {
      let after: readonly unknown[] | undefined;
      for (;;) {
        const found = await inPoolTransaction(pool, (client) =>
          anonymisedBatch(client, table, request, pass, after),
        );
        if (pass.isDrain) counts[table.name] = (counts[table.name] ?? 0) + found.length;
        // the raw id's rows leave the index as they are rewritten: the next batch starts over; the pseudonym's stay: by key
        after = pass.isDrain ? undefined : found.at(-1);
        if (found.length < ANONYMISE_BATCH) break;
      }
    }
  }
  return counts;
}
