import pg from "pg";
import { z } from "zod";
import { migrationsIn, newestVersionOf, type MigrationFile } from "./files.js";
import { appliedMigrationsOf, HISTORY_TABLE, pendingMigrations } from "./history.js";
import { refuseLiveLeases } from "./live-leases.js";
import { MigrationSafety } from "@agboss/core/stores";
import { PostgresStopRequiredError } from "../errors.js";
import { inTransaction } from "../connection/transaction.js";
import { onConnectOf } from "../connection/utc-session.js";
import { checkedSchemaOf, quotedIdentifier } from "../connection/settings.js";
import { connectTimeoutOf } from "../connection/connect-timeout.js";

/**
 * What `migratePostgres` takes: the database, the schema, and a signal that stops the run between
 * migrations.
 */
export interface MigratePostgresOptions {
  /** `postgres://user:password@host:5432/database`. */
  readonly url: string;
  /**
   * The schema to migrate (agbossjs/agboss#891), created when missing — the application's
   * `postgresSchema`. Unset → the URL's `search_path` (`DEFAULT_SCHEMA` by default), which must exist.
   */
  readonly schema?: string;
  /** Aborted → the run stops before its next migration (one already begun commits or rolls back). */
  readonly signal?: AbortSignal;
  /**
   * Migrate although an execution lease is live (agbossjs/agboss#1104). Unset → a run that would
   * apply a migration to a database already migrated refuses (`PostgresLiveLeasesError`): a schema
   * upgrade is stop the old instances → migrate → deploy.
   */
  readonly allowLiveLeases?: boolean;
  /**
   * Apply only what the previous version survives (agbossjs/agboss#1617, ADR-0044): a database already migrated with a
   * pending step that is not annotated `online-safe` is refused (`PostgresStopRequiredError`) before any step is applied.
   * A new database is never refused: nobody reads an old schema there.
   */
  readonly onlineOnly?: boolean;
}

/**
 * What `migrateWith' takes: `MigratePostgresOptions`, its schema possibly unset by name (the start
 * check passes the connection's, which may be unset).
 */
export interface MigrationRunOptions extends Omit<MigratePostgresOptions, "schema"> {
  readonly schema?: string | undefined;
}

/** One migration a run applied. */
export interface AppliedMigrationReport {
  readonly version: number;
  readonly name: string;
}

/** What one run did: a second run on the same database reports `applied: []`. */
export interface MigrationReport {
  /** The schema migrated: `schema`, else the first existing one of the URL's `search_path`. */
  readonly schema: string;
  /** The package's migrations this run applied, in order. */
  readonly applied: readonly AppliedMigrationReport[];
  /** The newest migration applied to the database now. */
  readonly version: number;
}

/**
 * The key of the advisory lock every run takes (with the schema's hash as its second half): of two
 * runs on one schema one waits for the other, then finds nothing left to apply.
 */
export const MIGRATION_LOCK_KEY = 0x41474253;

const SchemaRow = z.object({ schema: z.string().nullable() });

/**
 * Applies this package's migrations (`migrations/NNNN_<name>.sql`) not yet applied to the
 * database, each in its own transaction, all under one advisory lock — so concurrent runs
 * serialize, and a run after them applies nothing. The checkpoint tables are among them
 * (agbossjs/agboss#1471): no other library makes a table. An applied migration whose file changed fails the run before
 * anything is applied (`PostgresMigrationChangedError`); a database a newer package migrated fails
 * it too (`PostgresSchemaTooNewError`). The command `agboss-postgres migrate` runs it.
 */
export function migratePostgres(options: MigratePostgresOptions): Promise<MigrationReport> {
  return migrateWith(options, migrationsIn());
}

/** `migratePostgres` with the migrations given (a test's folder). */
export async function migrateWith(
  options: MigrationRunOptions,
  files: readonly MigrationFile[],
): Promise<MigrationReport> {
  options.signal?.throwIfAborted();
  const schema = checkedSchemaOf(options.schema);
  // the lock's session, in `schema` (its search_path, set on every connection by `onConnect`) when one is given
  const pool = new pg.Pool({
    connectionString: options.url,
    max: 1,
    // agbossjs/agboss#989: a database that never answers the start fails the run, never hangs it
    connectionTimeoutMillis: connectTimeoutOf(options.url),
    onConnect: onConnectOf(schema),
  });
  try {
    const client = await pool.connect();
    // a dropped session rejects its statement in flight (and emits "error", which would throw with
    // no listener); the pool, and the listener with it, is ended below either way
    client.on("error", () => undefined);
    try {
      if (schema !== undefined) await createSchema(client, schema);
      const run = {
        client,
        files,
        schema,
        signal: options.signal,
        allowLiveLeases: options.allowLiveLeases,
        onlineOnly: options.onlineOnly,
      };
      return await underLock(client, () => migrateLocked(run));
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

/**
 * PostgreSQL's codes when a concurrent `CREATE SCHEMA IF NOT EXISTS` made it first: `unique_violation`
 * when the other's insert was not committed yet at the existence check, `duplicate_schema` when it
 * committed between that check and the insert.
 */
const SCHEMA_RACE_CODES: ReadonlySet<unknown> = new Set(["23505", "42P06"]);

/** What `createSchema` needs of a session. */
export interface SchemaStatements {
  query(sql: string): Promise<unknown>;
}

/** `schema` made unless it exists — another run creating it at the same moment is fine. */
export async function createSchema(client: SchemaStatements, schema: string): Promise<void> {
  try {
    await client.query(`CREATE SCHEMA IF NOT EXISTS ${quotedIdentifier(schema)}`);
  } catch (error) {
    if (!(error instanceof Error && SCHEMA_RACE_CODES.has(Reflect.get(error, "code")))) throw error;
  }
}

/** `work` while this session holds the schema's migration lock. */
async function underLock<TResult>(
  client: pg.PoolClient,
  work: () => Promise<TResult>,
): Promise<TResult> {
  await client.query("SELECT pg_advisory_lock($1, hashtext(current_schema()))", [
    MIGRATION_LOCK_KEY,
  ]);
  // a failed run keeps the lock until its session ends, right after (the run's pool is ended)
  const result = await work();
  // Stryker disable next-line StringLiteral: equivalent: the run's own pool is ended right after (the session's end releases the lock); the unlock only keeps the lock's life as short as its work
  await client.query("SELECT pg_advisory_unlock($1, hashtext(current_schema()))", [
    MIGRATION_LOCK_KEY,
  ]);
  return result;
}

/** One run: its lock session, the files, the schema it was given, its signal. */
interface MigrationRun {
  readonly client: pg.PoolClient;
  readonly files: readonly MigrationFile[];
  readonly schema: string | undefined;
  readonly signal: AbortSignal | undefined;
  readonly allowLiveLeases: boolean | undefined;
  readonly onlineOnly: boolean | undefined;
}

/**
 * A database migrated before is an upgrade: with a step that stops the readers its leases are guarded (and `onlineOnly`
 * refuses it); an online-safe step never waits for what is live — the previous version is meant to keep running.
 */
async function guardedUpgrade(
  run: MigrationRun,
  upgrade: { readonly isUpgrade: boolean; readonly pending: readonly MigrationFile[] },
): Promise<void> {
  const stopping = upgrade.pending.filter((file) => file.safety !== MigrationSafety.OnlineSafe);
  if (!upgrade.isUpgrade || stopping.length === 0) return;
  if (run.onlineOnly === true)
    throw new PostgresStopRequiredError({ steps: stopping.map((file) => file.name) });
  if (run.allowLiveLeases !== true) await refuseLiveLeases(run.client);
}

async function migrateLocked(run: MigrationRun): Promise<MigrationReport> {
  const { client, files, signal } = run;
  signal?.throwIfAborted();
  const schema = await currentSchemaOf(client);
  // the file's statements run in the schema whatever they set themselves (#891): the files are
  // unchanged, so their checksums are
  const setSearchPath =
    run.schema === undefined
      ? undefined
      : `SET LOCAL search_path TO ${quotedIdentifier(run.schema)}`;
  await client.query(HISTORY_TABLE);
  const done = await appliedMigrationsOf(client);
  const pending = pendingMigrations(files, done);
  await guardedUpgrade(run, { isUpgrade: done.length > 0, pending });
  const applied: AppliedMigrationReport[] = [];
  for (const file of pending) {
    signal?.throwIfAborted();
    await inTransaction(client, async () => {
      if (setSearchPath !== undefined) await client.query(setSearchPath);
      await client.query(file.sql);
      await client.query(
        "INSERT INTO agboss_schema_migrations (version, name, checksum) VALUES ($1, $2, $3)",
        [file.version, file.name, file.checksum],
      );
    });
    applied.push({ version: file.version, name: file.name });
  }
  return { schema, applied, version: newestVersionOf(files) };
}

/** The schema the connection creates its tables in; none (an empty `search_path`) fails the run. */
async function currentSchemaOf(client: pg.PoolClient): Promise<string> {
  const { rows } = await client.query("SELECT current_schema() AS schema");
  const { schema } = SchemaRow.parse(rows[0]);
  if (schema === null)
    throw new Error("the connection's search_path names no existing schema: create it first");
  return schema;
}
