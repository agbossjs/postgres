import {
  MigrationSafety,
  type MigrationStepInfo,
  type SchemaRolloutState,
  type StorageSchemaReport,
} from "@agboss/core/stores";
import {
  PostgresMigrationChangedError,
  PostgresSchemaIncompatibleError,
  PostgresSchemaTooNewError,
} from "../errors.js";
import { newestVersionOf, type MigrationFile } from "./files.js";
import { pendingMigrations, type AppliedMigration } from "./history.js";

/**
 * What a PostgreSQL schema is against this package's migrations (agbossjs/agboss#1624, ADR-0044), judged from facts alone:
 * the history, whether the database holds tables of the package, and what is live. The rules are the core's SQLite report's
 * (`sqlite-schema-report.ts`): current, `uninitialized` (no history and none of the package's tables), `too-new`,
 * `incompatible` (another release's baseline, a changed file, or tables without a history), and — the steps that stand
 * between — `online-safe` when every pending step is, else `stop-required`. A migration is transactional per file, so a
 * schema is never `incomplete`.
 */

/** What the database says, read once. */
export interface SchemaFacts {
  /** The history, oldest first (none: no history table or an empty one). */
  readonly applied: readonly AppliedMigration[];
  /** Whether the database holds tables of the package (a schema with tables and no history is no schema this package made). */
  readonly hasTables: boolean;
  /** The execution leases live on the database's clock. */
  readonly liveLeases: number;
  /** The instances that beat within the liveness window. */
  readonly liveInstances: number;
}

const stepOf = (file: MigrationFile): MigrationStepInfo => ({
  version: file.version,
  name: file.name,
  safety: file.safety,
  minReaderVersion: file.minReaderVersion,
});

/** The step of every applied file that is still the package's (an applied one the package changed or lacks is left out). */
function appliedStepsOf(
  files: readonly MigrationFile[],
  applied: readonly AppliedMigration[],
): readonly MigrationStepInfo[] {
  return applied.flatMap((done) => {
    const file = files[done.version - 1];
    return file?.name === done.name ? [stepOf(file)] : [];
  });
}

/** Where the history stands against the files: the rollout and the steps that stand between. */
function standingOf(
  files: readonly MigrationFile[],
  facts: Pick<SchemaFacts, "applied" | "hasTables">,
): { readonly rollout: SchemaRolloutState; readonly pending: readonly MigrationFile[] } {
  if (facts.applied.length === 0)
    return facts.hasTables
      ? { rollout: "incompatible", pending: [] }
      : { rollout: "uninitialized", pending: files };
  try {
    const pending = pendingMigrations(files, facts.applied);
    if (pending.length === 0) return { rollout: "current", pending };
    const isOnline = pending.every((file) => file.safety === MigrationSafety.OnlineSafe);
    return { rollout: isOnline ? "online-safe" : "stop-required", pending };
  } catch (error) {
    if (error instanceof PostgresSchemaTooNewError) return { rollout: "too-new", pending: [] };
    if (
      error instanceof PostgresSchemaIncompatibleError ||
      error instanceof PostgresMigrationChangedError
    )
      return { rollout: "incompatible", pending: [] };
    throw error;
  }
}

/** The report of a database whose schema `target` names, against `files`. */
export function schemaReportOf(
  target: string,
  files: readonly MigrationFile[],
  facts: SchemaFacts,
): StorageSchemaReport {
  const { rollout, pending } = standingOf(files, facts);
  return {
    backend: "postgres",
    target,
    ...(files[0] === undefined ? {} : { baseline: files[0].name }),
    appliedVersion: facts.applied.at(-1)?.version ?? 0,
    expectedVersion: newestVersionOf(files),
    applied: appliedStepsOf(files, facts.applied),
    pending: pending.map(stepOf),
    liveLeases: facts.liveLeases,
    liveInstances: facts.liveInstances,
    rollout,
  };
}
