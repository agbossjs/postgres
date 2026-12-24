import {
  migratePostgres,
  type MigratePostgresOptions,
  type MigrationReport,
} from "./migrations/migrate.js";
import { withoutPasswords } from "./redaction.js";
import { RAG, RAG_FLAGS, ragLineOf, ragTargetOf } from "./cli-rag.js";
import { migratePostgresRag, type MigratePostgresRagOptions } from "./rag/migrate-rag.js";

/**
 * `agboss-postgres` — the package's command: `migrate [--url <url>] [--schema <name>]` applies the
 * migrations not yet applied and lists them; a second run lists none. Without `--url` it reads
 * `POSTGRES_URL`, else `DATABASE_URL` (agbossjs/agboss#891: read for one more release, then gone). Usable as a Kubernetes Job:
 * exit code 0 when the schema is current, 1 when the run failed, 2 for a wrong command line.
 */

/** Where the command reads its environment and writes its lines. */
export interface CommandIo {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

/** How the command ended. */
export enum ExitCode {
  Ok = 0,
  Failed = 1,
  Usage = 2,
}

export const USAGE = `usage: agboss-postgres migrate [--schema <name>] [--url <postgres-url>] [--allow-live-leases]
  Applies the @agboss/postgres migrations not yet applied to the schema (created when missing;
  without --schema: the URL's search_path, public by default). The database is POSTGRES_URL
  (DATABASE_URL is still read when POSTGRES_URL is unset, for this release only); --url puts the
  URL, its password included, in the process list and the shell history — prefer the variable.
  A schema upgrade is: stop every instance of the old version, migrate, start the new version
  (ADR-0034). When a pending migration stops the readers (one not annotated online-safe, ADR-0044) and
  an execution lease is live, the run refuses and applies nothing (postgres.live-leases);
  --allow-live-leases migrates anyway. An online-safe step never waits for a lease. An idle old
  instance holds no lease: the check does not see it.
  With --rag --dimensions <n> [--table <name>] [--text-search-config <name>] it makes the opt-in schema of
  @agboss/postgres/rag instead (the vector extension and the chunk table, agbossjs/postgres#153).
  The flags: --schema, --url, --allow-live-leases, --rag, --table, --dimensions, --text-search-config, --help (-h).`;

/** The flags `migrate` takes, each with a value. */
const FLAGS: ReadonlySet<string> = new Set(["--url", "--schema", ...RAG_FLAGS]);

/** The flag that takes no value (agbossjs/agboss#1104): migrate although an execution lease is live. */
const ALLOW_LIVE_LEASES = "--allow-live-leases";

/** Every flag a usage error may name: the command's own, never what was typed. */
const PRINTABLE_FLAGS: ReadonlySet<string> = new Set([
  ...FLAGS,
  ALLOW_LIVE_LEASES,
  RAG,
  "--help",
  "-h",
]);

/** The flags that take no value. */
const SWITCHES: ReadonlySet<string> = new Set([ALLOW_LIVE_LEASES, RAG]);

/** The flags among `rest`: a known one by its name, any other as `<flag>` — never a value. */
const flagNamesOf = (rest: readonly string[]): string =>
  rest
    .filter((arg) => arg.startsWith("-"))
    .map((arg) => arg.split("=", 1)[0] ?? "") // `--flag=value`: the value is never named
    .map((name) => (PRINTABLE_FLAGS.has(name) ? name : "<flag>"))
    .join(" ") || "none";

/** An unknown command, never echoed: it may be a URL or a secret typed in the wrong place. */
const UNKNOWN_COMMAND = "unknown command (the commands: migrate)";

/** One flag and its value: `--flag=value` or `--flag value`; `next` is where the next one starts. */
function flagAt(
  rest: readonly string[],
  at: number,
): { readonly flag: string; readonly value: string | undefined; readonly next: number } {
  const arg = rest[at] ?? "";
  const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
  return equals < 0
    ? { flag: arg, value: rest[at + 1], next: at + 2 }
    : { flag: arg.slice(0, equals), value: arg.slice(equals + 1), next: at + 1 };
}

/** Each `--flag value` or `--flag=value` of `rest` (`--allow-live-leases` alone: `"true"`); a string → a usage problem. */
function flagsOf(rest: readonly string[]): ReadonlyMap<string, string> | string {
  const flags = new Map<string, string>();
  for (let at = 0; at < rest.length;) {
    const word = rest[at] ?? "";
    if (SWITCHES.has(word) && !flags.has(word)) {
      flags.set(word, "true");
      at += 1;
      continue;
    }
    const { flag, value, next } = flagAt(rest, at);
    if (!FLAGS.has(flag) || flags.has(flag) || value === undefined || value === "")
      return `unexpected arguments (flags: ${flagNamesOf(rest)})`;
    flags.set(flag, value);
    at = next;
  }
  return flags;
}

/** The URL when no `--url` is given: `POSTGRES_URL`, else (this release only) `DATABASE_URL`. */
const urlOfEnv = (env: CommandIo["env"]): string | undefined =>
  [env.POSTGRES_URL, env.DATABASE_URL].find((url) => url !== undefined && url !== "");

/** What `migrate`'s arguments ask for: the store migrations, or (`--rag`) the RAG schema; a string → a usage problem. */
function targetOf(
  args: readonly string[],
  env: CommandIo["env"],
): MigratePostgresOptions | { readonly rag: MigratePostgresRagOptions } | string {
  const flags = flagsOf(args.slice(1));
  if (typeof flags === "string") return flags;
  const url = flags.get("--url") ?? urlOfEnv(env);
  if (url === undefined) return "no --url and no POSTGRES_URL";
  const schema = flags.get("--schema");
  const base = { url, ...(schema === undefined ? {} : { schema }) };
  if (flags.has(RAG)) {
    const rag = ragTargetOf(flags, base);
    return typeof rag === "string" ? rag : { rag };
  }
  if (RAG_FLAGS.some((flag) => flags.has(flag))) return `${RAG_FLAGS.join(", ")} go with --rag`;
  const allowLiveLeases = flags.has(ALLOW_LIVE_LEASES);
  return {
    url,
    ...(schema === undefined ? {} : { schema }),
    ...(allowLiveLeases ? { allowLiveLeases } : {}),
  };
}

/** The lines a run prints: what it applied, or that nothing was left. */
function reportLines(report: MigrationReport): readonly string[] {
  const lines = report.applied.map(
    (migration) =>
      `applied ${String(migration.version).padStart(4, "0")}_${migration.name} (${report.schema})`,
  );
  if (lines.length === 0)
    lines.push(`nothing to apply: ${report.schema} is at migration ${String(report.version)}`);
  return lines;
}

/** Runs the command line `args` (without the program name); its exit code. */
export async function runCommand(args: readonly string[], io: CommandIo): Promise<ExitCode> {
  if (args[0] === "--help" || args[0] === "-h") {
    io.out(USAGE);
    return ExitCode.Ok;
  }
  const target = args[0] === "migrate" ? targetOf(args, io.env) : UNKNOWN_COMMAND;
  if (typeof target === "string") {
    io.err(withoutPasswords(`agboss-postgres: ${target}\n${USAGE}`));
    return ExitCode.Usage;
  }
  try {
    if ("rag" in target) {
      await migratePostgresRag(target.rag);
      io.out(ragLineOf(target.rag));
      return ExitCode.Ok;
    }
    for (const line of reportLines(await migratePostgres(target))) io.out(line);
    return ExitCode.Ok;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    io.err(`agboss-postgres: the migration failed — ${withoutPasswords(reason)}`);
    return ExitCode.Failed;
  }
}
