/**
 * A test worker's private temp folder is named `vt-<pid>-…` (tests/support/private-tmpdir.ts). A worker killed before
 * its `exit` handler ran (Stryker's kill of a mutant that ran out its time, a SIGKILL) leaves its folder: a later file
 * sweeps the folders whose worker is no more. Nothing else in the folder is touched.
 */
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const OWN = /^vt-(\d+)-/u;

/** Is there a process with this pid? */
export const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it is there, another user's
    return (error as { code?: string }).code === "EPERM";
  }
};

/** Removes the `vt-<pid>-…` entries of `directory` whose pid is not running: the names removed (the sweeping worker is alive, so its own is kept). */
export function sweepDeadWorkerFolders(directory: string): string[] {
  const removed: string[] = [];
  for (const name of readdirSync(directory)) {
    const pid = Number(OWN.exec(name)?.[1]);
    if (Number.isInteger(pid) && !isAlive(pid)) {
      rmSync(join(directory, name), { recursive: true, force: true });
      removed.push(name);
    }
  }
  return removed;
}
