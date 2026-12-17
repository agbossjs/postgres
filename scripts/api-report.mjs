#!/usr/bin/env node
/**
 * The public API report (as agbossjs/agboss scripts/api-report.mjs): one `api-extractor` report of
 * the package's entry, committed in `api/postgres.api.md` — a change of the public surface is a
 * diff of that file in review.
 *   node scripts/api-report.mjs          → check (`npm run check`): fails when the report is stale
 *   node scripts/api-report.mjs --write  → rewrite it after an intended API change
 * Runs on the built declarations: `npm run build` first.
 */
import { Extractor, ExtractorConfig } from "@microsoft/api-extractor";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { normalizePositions } from "./api-positions.mjs";

// `--package <dir>`: another package folder (the test plants a hole in a small one)
const packageAt = process.argv.indexOf("--package");
const ROOT =
  packageAt === -1
    ? fileURLToPath(new URL("..", import.meta.url))
    : resolve(process.argv[packageAt + 1] ?? "");
const REPORTS = join(ROOT, "api");
const write = process.argv.includes("--write");
/** Each entry of the package and its report (agbossjs/postgres#153: `@agboss/postgres/rag` has its own). */
const ENTRIES = [
  { entry: "index.d.ts", name: "postgres" },
  { entry: join("rag", "index.d.ts"), name: "postgres-rag" },
].filter(({ entry }) => packageAt === -1 || existsSync(join(ROOT, "dist", entry)));
for (const { entry } of ENTRIES)
  if (!existsSync(join(ROOT, "dist", entry))) {
    console.error(`${join(ROOT, "dist", entry)} is missing — run npm run build first`);
    process.exit(1);
  }

mkdirSync(REPORTS, { recursive: true });

/** api-extractor's configuration of one entry, its raw report left in `temp`. */
function configOf(entry, name, temp) {
  return ExtractorConfig.prepare({
    configObject: {
      projectFolder: ROOT,
      mainEntryPointFilePath: join(ROOT, "dist", entry),
      compiler: { tsconfigFilePath: join(ROOT, "tsconfig.build.json") },
      apiReport: {
        enabled: true,
        reportFileName: name,
        // api-extractor leaves its raw report in `temp` (same folder: nothing for it to compare or
        // copy); the committed report is that text without source positions (#1040), see below
        reportFolder: temp,
        reportTempFolder: temp,
      },
      docModel: { enabled: false },
      dtsRollup: { enabled: false },
      tsdocMetadata: { enabled: false },
      newlineKind: "lf",
      messages: {
        // findings are notes in the report, not errors; an unexported type of a signature is the
        // exception: `ae-forgotten-export` is collected below and fails the check (#895) — the
        // package has one entry, so a type its entry does not export is one no user can name
        extractorMessageReporting: {
          default: { logLevel: "none", addToApiReportFile: true },
          "ae-forgotten-export": { logLevel: "none", addToApiReportFile: false },
          "ae-missing-release-tag": { logLevel: "none", addToApiReportFile: false },
          "ae-wrong-input-file-type": { logLevel: "none", addToApiReportFile: false },
        },
        tsdocMessageReporting: { default: { logLevel: "none" } },
        compilerMessageReporting: { default: { logLevel: "warning" } },
      },
    },
    configObjectFullPath: undefined,
    packageJsonFullPath: join(ROOT, "package.json"),
  });
}

/** The committed report compared with (or, `--write`, replaced by) the fresh one; whether it changed. */
function compared(name, temp, text) {
  const committed = join(REPORTS, `${name}.api.md`);
  const changed = !existsSync(committed) || readFileSync(committed, "utf8") !== text;
  if (write && changed) writeFileSync(committed, text);
  if (!write && changed) {
    // show what differs, so a CI failure is readable without the temp file
    const fresh = join(temp, "normalized.api.md");
    writeFileSync(fresh, text);
    const diff = spawnSync("diff", ["-u", committed, fresh], { encoding: "utf8" });
    console.error(diff.stdout.split("\n").slice(0, 60).join("\n"));
  }
  return changed;
}

/** One entry's report: written (`--write`) or compared with the committed one; the process fails on a stale one. */
function report({ entry, name }) {
  const temp = mkdtempSync(join(tmpdir(), "agboss-postgres-api-"));
  const config = configOf(entry, name, temp);
  const forgotten = [];
  const result = Extractor.invoke(config, {
    localBuild: true, // never fails on a changed report itself: the comparison is ours, below
    showVerboseMessages: false,
    messageCallback: (message) => {
      if (message.messageId !== "ae-forgotten-export") return;
      forgotten.push(/"([^"]+)"/.exec(message.text)?.[1] ?? message.text);
      message.handled = true;
    },
  });
  const text = normalizePositions(readFileSync(join(temp, `${name}.api.md`), "utf8"));
  const changed = compared(name, temp, text);
  rmSync(temp, { recursive: true, force: true });
  if (forgotten.length > 0) {
    console.error(
      `Types of the public API that the entry does not export (#895): ${[...new Set(forgotten)].join(", ")}.\n` +
        "Export each, or narrow the signature so it is not named.",
    );
    process.exit(1);
  }
  if (!result.succeeded || (!write && changed)) {
    console.error(
      `api/${name}.api.md is stale: the public API changed — review it, then npm run api:update`,
    );
    process.exit(1);
  }
  console.log(write ? `api/${name}.api.md written` : `api/${name}.api.md is current`);
}

for (const one of ENTRIES) report(one);
