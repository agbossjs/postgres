/**
 * agbossjs/agboss#1628 — a role or a database may set `default_transaction_isolation` to a stricter level. The stores wait for locks and
 * read what is there after the wait, so they run at `READ COMMITTED` whatever that default is.
 */
import pg from "pg";
import { describe, expect, it } from "vitest";
import { inPoolTransaction, inTransaction } from "../../src/connection/transaction.js";
import { inSession } from "../../src/connection/utc-session.js";
import { testDatabase } from "../support/database.js";

const database = testDatabase();

const levelOn = async (client: pg.ClientBase): Promise<unknown> =>
  (await client.query("SHOW transaction_isolation")).rows;

const READ_COMMITTED = [{ transaction_isolation: "read committed" }];

/** `work` with a pool of one whose session has the stricter default. */
async function onStrictSession(work: (pool: pg.Pool) => Promise<void>): Promise<void> {
  const pool = new pg.Pool({ connectionString: database.url(), max: 1 });
  try {
    await pool.query("SET default_transaction_isolation TO 'repeatable read'");
    expect((await pool.query("SHOW transaction_isolation")).rows).toEqual([
      { transaction_isolation: "repeatable read" },
    ]);
    await work(pool);
  } finally {
    await pool.end();
  }
}

describe("the isolation level", () => {
  it("of a transaction is read committed though the session's default is stricter", async () => {
    await onStrictSession(async (pool) => {
      expect(await inPoolTransaction(pool, levelOn)).toEqual(READ_COMMITTED);
      const client = await pool.connect();
      try {
        expect(await inTransaction(client, () => levelOn(client))).toEqual(READ_COMMITTED);
      } finally {
        client.release();
      }
    });
  });

  it("of a single statement is read committed once the connection is set up", async () => {
    await onStrictSession(async (pool) => {
      const client = await pool.connect();
      try {
        await inSession(client, undefined);
        expect(await levelOn(client)).toEqual(READ_COMMITTED);
      } finally {
        client.release();
      }
    });
  });
});
