import { MigrationSafety } from "@agboss/core/stores";

/**
 * What a migration file says of its own rollout (ADR-0044, agbossjs/agboss#1617): the comment lines that open the file,
 *
 *     -- agboss:safety online-safe
 *     -- agboss:min-reader 2
 *
 * `safety` is `online-safe` (an expand step: the previous build goes on reading and writing while it is applied) or
 * `stop-required` (a contract step: the instances stop first); `min-reader` the least schema version an N-1 reader build
 * must expect to coexist while the step is applied — by default the version before an online-safe step and the step's own
 * for a stop-required one. A file with no `safety` line is `stop-required`: fail-closed, never guessed from the SQL. Only
 * the leading comment block is read, so a directive in a statement's text means nothing; one that is none (a typo) fails
 * the load. So the two files released before the annotation existed (the baseline and the steer fence) are `stop-required` as they are: an applied file may not change.
 */

/** What an annotation gives. */
export interface MigrationAnnotation {
  readonly safety: MigrationSafety;
  readonly minReaderVersion: number;
}

const DIRECTIVE = /^--\s*agboss:(\S+)\s*(.*?)\s*$/u;
const SAFETY: Readonly<Record<string, MigrationSafety>> = {
  "online-safe": MigrationSafety.OnlineSafe,
  "stop-required": MigrationSafety.StopRequired,
};

/** The directives of the file's leading comment block, by name. */
function directivesOf(sql: string, name: string): ReadonlyMap<string, string> {
  const found = new Map<string, string>();
  for (const line of sql.replaceAll("\r\n", "\n").split("\n")) {
    const text = line.trim();
    if (text === "") continue;
    if (!text.startsWith("--")) break;
    const directive = DIRECTIVE.exec(text);
    if (directive === null) continue;
    const [, key = "", value = ""] = directive;
    if (key !== "safety" && key !== "min-reader")
      throw new Error(
        `migration ${name}: unknown directive "agboss:${key}" (agboss:safety, agboss:min-reader)`,
      );
    if (found.has(key)) throw new Error(`migration ${name}: "agboss:${key}" is given twice`);
    found.set(key, value);
  }
  return found;
}

/** The safety a file's directives name; none given is `stop-required`. */
function safetyOf(directives: ReadonlyMap<string, string>, name: string): MigrationSafety {
  const given = directives.get("safety");
  if (given === undefined) {
    if (directives.size > 0)
      throw new Error(`migration ${name}: "agboss:min-reader" without "agboss:safety"`);
    return MigrationSafety.StopRequired;
  }
  const safety = SAFETY[given];
  if (safety === undefined)
    throw new Error(
      `migration ${name}: "agboss:safety ${given}" is not online-safe or stop-required`,
    );
  return safety;
}

/** The annotation of a migration file; a malformed one fails with the file's name. */
export function annotationOf(file: {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}): MigrationAnnotation {
  const directives = directivesOf(file.sql, file.name);
  const safety = safetyOf(directives, file.name);
  const reader = directives.get("min-reader");
  const own = safety === MigrationSafety.OnlineSafe ? file.version - 1 : file.version;
  const minReaderVersion =
    reader === undefined ? own : /^\d+$/u.test(reader) ? Number(reader) : Number.NaN;
  if (
    !Number.isInteger(minReaderVersion) ||
    minReaderVersion < 0 ||
    minReaderVersion > file.version
  )
    throw new Error(
      `migration ${file.name}: "agboss:min-reader ${reader ?? ""}" is not a whole schema version from 0 to ${String(file.version)}`,
    );
  return { safety, minReaderVersion };
}
