import type pg from "pg";
import type { PostgresConnection } from "../../src/index.js";
import { inPoolTransaction } from "../../src/connection/transaction.js";
import { sweptSnapshots } from "../../src/stores/builds/build-executions.js";
import { blockedBy } from "./held-write.js";

/** The seams of the `ensureSnapshot` tests (agbossjs/agboss#1628): the server's lock graph says who waits, no timer. */

/** A sweep of the snapshots held open: it has read the queues and removed what nothing named, and is not committed. */
export interface HeldSnapshotSweep {
  /** Resolves once another call waits for the sweep's lock; never when the sweep commits first. */
  readonly blocked: () => Promise<void>;
  /** Commits the sweep; resolves when it has. */
  readonly commit: () => Promise<void>;
}

/** `work` in a transaction of `connection`, its transaction held open once the work is done, until `commit`. */
export async function heldOpen(
  connection: PostgresConnection,
  url: string,
  work: (client: pg.PoolClient) => Promise<unknown>,
): Promise<HeldSnapshotSweep> {
  let commit = (): void => undefined;
  const committed = new Promise<void>((resolve) => {
    commit = resolve;
  });
  let entered: (id: number) => void = () => undefined;
  const session = new Promise<number>((resolve) => {
    entered = resolve;
  });
  const over = inPoolTransaction(connection.pool, async (client) => {
    await work(client);
    const { rows } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    entered(rows[0]?.pid ?? -1);
    await committed;
  });
  const id = await Promise.race([
    session,
    over.then(() => {
      throw new Error("the transaction ended before it was held");
    }),
  ]);
  return {
    blocked: async () => {
      if (!(await blockedBy(url, id, committed))) await new Promise(() => undefined);
    },
    commit: async () => {
      commit();
      await over;
    },
  };
}

/** The store's own sweep of `application`, held open. */
export const holdSnapshotSweep = (
  connection: PostgresConnection,
  url: string,
  application: string,
  since: number,
): Promise<HeldSnapshotSweep> =>
  heldOpen(connection, url, (client) => sweptSnapshots(client, application, since));
