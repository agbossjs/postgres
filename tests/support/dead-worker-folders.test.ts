/**
 * The sweep of the folders of killed test workers (tests/support/private-tmpdir.ts): it removes `vt-<pid>-…` of a pid
 * that is no more, and nothing else.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sweepDeadWorkerFolders } from "./dead-worker-folders.js";

const directories: string[] = [];
const newDirectory = (): string => {
  const directory = mkdtempSync(join(tmpdir(), "sweep-"));
  directories.push(directory);
  return directory;
};
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

/** A pid that was alive a moment ago and is not: a finished child of this process. */
const deadPid = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", ""]);
    child.once("error", reject);
    child.once("exit", () => {
      resolve(child.pid ?? 0);
    });
  });

/** A folder with a file inside, as a worker leaves it. */
const folder = (directory: string, name: string): string => {
  mkdirSync(join(directory, name));
  writeFileSync(join(directory, name, "left"), "x");
  return join(directory, name);
};

describe("the sweep of the folders of killed test workers", () => {
  it("removes the folder of a dead pid and keeps the folder of a live one", async () => {
    const directory = newDirectory();
    const deadName = `vt-${String(await deadPid())}-abc123`;
    const dead = folder(directory, deadName);
    const live = spawn(process.execPath, ["-e", "setInterval(() => undefined, 1000)"]);
    try {
      const alive = folder(directory, `vt-${String(live.pid)}-abc123`);

      const removed = sweepDeadWorkerFolders(directory);

      expect(existsSync(dead)).toBe(false);
      expect(existsSync(alive)).toBe(true);
      expect(removed).toEqual([deadName]);
    } finally {
      live.kill();
    }
  });

  it("keeps the folder of the worker that sweeps, and of a pid it may not signal", () => {
    const directory = newDirectory();
    const own = folder(directory, `vt-${String(process.pid)}-abc123`);
    // pid 1 is there and is not ours to signal (EPERM) or is ours as root: alive either way
    const init = folder(directory, "vt-1-abc123");

    const removed = sweepDeadWorkerFolders(directory);

    expect(existsSync(own)).toBe(true);
    expect(existsSync(init)).toBe(true);
    expect(removed).toEqual([]);
  });

  it("never touches a name without the `vt-<pid>-` prefix, even one that carries a dead pid", async () => {
    const directory = newDirectory();
    const pid = String(await deadPid());
    const names = [
      `other-${pid}-abc`,
      `xvt-${pid}-abc`,
      `vt-${pid}`,
      `vt-${pid}abc`,
      `vt--abc`,
      `vt-abc-${pid}`,
      `VT-${pid}-abc`,
      pid,
      "vt-",
      "keep-me",
    ];
    for (const name of names) folder(directory, name);
    writeFileSync(join(directory, `plain-file-${pid}-x`), "x");

    const removed = sweepDeadWorkerFolders(directory);

    expect(removed).toEqual([]);
    for (const name of [...names, `plain-file-${pid}-x`])
      expect(existsSync(join(directory, name))).toBe(true);
  });

  it("removes a dead worker's folder with everything inside it, and a file of that name too", async () => {
    const directory = newDirectory();
    const pid = String(await deadPid());
    const tree = folder(directory, `vt-${pid}-tree`);
    mkdirSync(join(tree, "inner", "deeper"), { recursive: true });
    writeFileSync(join(tree, "inner", "deeper", "file"), "x");
    writeFileSync(join(directory, `vt-${pid}-file`), "x");

    const removed = sweepDeadWorkerFolders(directory);

    expect(removed.sort()).toEqual([`vt-${pid}-file`, `vt-${pid}-tree`]);
    expect(existsSync(tree)).toBe(false);
    expect(existsSync(join(directory, `vt-${pid}-file`))).toBe(false);
  });
});
