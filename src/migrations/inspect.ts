import type { StorageSchemaReport } from "@agboss/core/stores";
import pg from "pg";
import { z } from "zod";
import { connectTimeoutOf } from "../connection/connect-timeout.js";
import { checkedSchemaOf } from "../connection/settings.js";
import { onConnectOf } from "../connection/utc-session.js";
import { migrationsIn, type MigrationFile } from "./files.js";
import type { AppliedMigration } from "./history.js";
import { liveLeasesOf } from "./live-leases.js";
import { schemaReportOf, type SchemaFacts } from "./schema-report.js";

/**
 * `agboss db status | check` on PostgreSQL (agbossjs/agboss#1624, ADR-0044): the schema read and never changed — no schema
 * is created, no history table, the session `READ ONLY`. A schema that does not exist, or has none of the package's tables,
 * is `uninitialized`.
 */

/**
 * How long an instance's last beat counts as live: the core's default `deployment.livenessTtl` (150 s). The driver does
 * not know the application's own; a longer one only means an instance that beat 3 minutes ago reads as gone here.
 */
const LIVENESS_WINDOW_MS = 150_000;

const Found = z.object({ found: z.boolean() });
const Count = z.object({ count: z.coerce.number() });
const SchemaRow = z.object({ schema: z.string().nullable() });
const AppliedRow = z.object({ version: z.number(), name: z.string(), checksum: z.string() });

/** What `inspectedPostgresSchema` is given: the database and the schema (unset: the URL's `search_path`). */
export interface InspectPostgresOptions {
  readonly url: string;
  readonly schema?: string | undefined;
}

const existsOn = async (client: pg.ClientBase, table: string): Promise<boolean> =>
  Found.parse((await client.query("SELECT to_regclass($1) IS NOT NULL AS found", [table])).rows[0])
    .found;

/** The history, when the table is there. */
async function historyOn(client: pg.ClientBase): Promise<readonly AppliedMigration[]> {
  if (!(await existsOn(client, "agboss_schema_migrations"))) return [];
  const { rows } = await client.query(
    "SELECT version, name, checksum FROM agboss_schema_migrations ORDER BY version",
  );
  return rows.map((row) => AppliedRow.parse(row));
}

/** The facts of the schema the session works in, read in one read-only transaction. */
async function factsOf(client: pg.ClientBase): Promise<SchemaFacts> {
  const applied = await historyOn(client);
  const hasLeases = await existsOn(client, "agboss_execution_leases");
  const hasTables = hasLeases || (await existsOn(client, "agboss_execution_records"));
  const liveLeases = hasLeases ? (await liveLeasesOf(client)).count : 0;
  const liveInstances = (await existsOn(client, "agboss_build_instances"))
    ? Count.parse(
        (
          await client.query(
            `SELECT count(*) AS count FROM agboss_build_instances
             WHERE beat_at >= (extract(epoch FROM clock_timestamp()) * 1000)::bigint - $1::bigint`,
            [LIVENESS_WINDOW_MS],
          )
        ).rows[0],
      ).count
    : 0;
  return { applied, hasTables, liveLeases, liveInstances };
}

const EMPTY: SchemaFacts = { applied: [], hasTables: false, liveLeases: 0, liveInstances: 0 };

/** The report of the database `options` name, judged against the package's migrations. */
export const inspectedPostgresSchema = (
  options: InspectPostgresOptions,
): Promise<StorageSchemaReport> => inspectedSchemaOf(options, migrationsIn());

/** The report of the database `options` name, judged against `files` (a test's folder). */
export async function inspectedSchemaOf(
  options: InspectPostgresOptions,
  files: readonly MigrationFile[],
): Promise<StorageSchemaReport> {
  const schema = checkedSchemaOf(options.schema);
  const pool = new pg.Pool({
    connectionString: options.url,
    max: 1,
    connectionTimeoutMillis: connectTimeoutOf(options.url),
    onConnect: onConnectOf(schema),
  });
  try {
    const client = await pool.connect();
    client.on("error", () => undefined);
    try {
      await client.query("BEGIN READ ONLY");
      try {
        const { schema: current } = SchemaRow.parse(
          (await client.query("SELECT current_schema() AS schema")).rows[0],
        );
        // no schema on the search_path, or the named one is not there: nothing is migrated yet
        const facts = current === null ? EMPTY : await factsOf(client);
        return schemaReportOf(`postgres (schema ${schema ?? current ?? "none"})`, files, facts);
      } finally {
        await client.query("ROLLBACK").catch(() => undefined);
      }
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}
