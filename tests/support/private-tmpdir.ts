/**
 * No test leaves a temp folder behind: every test file runs with its own private `TMPDIR` (and `TEMP`,
 * `TMP`), a folder under the real one that is removed, with whatever the file, the processes it spawned
 * and the code under test made inside it, once the file is done. `os.tmpdir()` reads the variables at each
 * call and a child process inherits them, so a `mkdtemp(join(tmpdir(), …))` of a test, a fixture, a
 * spawned CLI or a `mktemp -d` of a shell script all land in it. Registered as a vitest setup file (it
 * runs before the test file's own module code). The folder is short-named: a unix socket path under it
 * stays within the 104 bytes macOS allows.
 *
 * Something that must be shared by the workers (a lock file) cannot live in a folder of one file's: it
 * uses `AGBOSS_SHARED_TMPDIR`, the real one, set here for it.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";
import { sweepDeadWorkerFolders } from "./dead-worker-folders.js";

const VARIABLES = ["TMPDIR", "TEMP", "TMP"] as const;
const before = new Map(VARIABLES.map((name) => [name, process.env[name]]));
const hadShared = process.env.AGBOSS_SHARED_TMPDIR !== undefined;
process.env.AGBOSS_SHARED_TMPDIR ??= tmpdir();
sweepDeadWorkerFolders(tmpdir());
const root = mkdtempSync(join(tmpdir(), `vt-${String(process.pid)}-`));
for (const name of VARIABLES) process.env[name] = root;

const remove = (): void => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
};

// a worker that is stopped before its file ends (a timeout, Stryker's kill on a hang) still runs this
process.once("exit", remove);

/** `name` as it was before this file: set again, or removed when it was not set. */
const restore = (name: string, value: string | undefined): void => {
  if (value === undefined) Reflect.deleteProperty(process.env, name);
  else process.env[name] = value;
};

afterAll(() => {
  for (const [name, value] of before) restore(name, value);
  if (!hadShared) restore("AGBOSS_SHARED_TMPDIR", undefined);
  remove();
});
