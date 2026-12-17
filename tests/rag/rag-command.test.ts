import { describe, expect, it } from "vitest";
import { ExitCode, runCommand, type CommandIo } from "../../src/cli.js";
import { onSchema } from "../support/database.js";
import { vectorDatabase } from "./vector-database.js";

/**
 * `agboss-postgres migrate --rag` (agbossjs/postgres#153): the opt-in RAG schema from a Kubernetes init Job — the table
 * of the shape asked, a second run the same, a wrong command line a usage error that names flags, never values.
 */
const database = vectorDatabase();

function ioOf(
  env: CommandIo["env"] = {},
): CommandIo & { readonly lines: string[]; readonly errors: string[] } {
  const lines: string[] = [];
  const errors: string[] = [];
  return { env, lines, errors, out: (line) => lines.push(line), err: (line) => errors.push(line) };
}

describe("agboss-postgres migrate --rag", () => {
  it("makes the table of the shape asked, twice the same; the store migrations are not run", async () => {
    const args = [
      "migrate",
      "--rag",
      "--table",
      "rag_cli",
      "--dimensions=12",
      "--text-search-config",
      "english",
    ];
    const first = ioOf({ POSTGRES_URL: database.url() });
    const second = ioOf({ POSTGRES_URL: database.url() });

    expect(await runCommand(args, first)).toBe(ExitCode.Ok);
    expect(await runCommand(args, second)).toBe(ExitCode.Ok);

    expect(first.lines).toEqual(["rag table rag_cli ready: vector(12)"]);
    expect(second.lines).toEqual(first.lines);
    const { rows } = await onSchema(
      database.url(),
      "SELECT to_regclass('rag_cli') IS NOT NULL AS rag, to_regclass('agboss_schema_migrations') IS NOT NULL AS stores",
    );
    expect(rows).toEqual([{ rag: true, stores: false }]);
  });

  it("--rag without --dimensions, or a RAG flag without --rag, is a usage error; a refused shape a failed run", async () => {
    const io = ioOf({ POSTGRES_URL: database.url() });

    expect(await runCommand(["migrate", "--rag"], io)).toBe(ExitCode.Usage);
    expect(await runCommand(["migrate", "--dimensions", "3"], io)).toBe(ExitCode.Usage);
    expect(await runCommand(["migrate", "--rag", "--dimensions", "5000"], io)).toBe(
      ExitCode.Failed,
    );

    expect(io.errors[0]).toContain("--rag needs --dimensions <n>");
    expect(io.errors[1]).toContain("--table, --dimensions, --text-search-config go with --rag");
    expect(io.errors[2]).toContain("not a whole number from 1 to 4000");
  });
});
