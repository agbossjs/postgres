import { RandomIdGenerator } from "@agboss/core";
import { threadPruningContract } from "@agboss/core/testing/contracts";
import { PostgresExecutionRecordRepository } from "../../src/index.js";
import { testDatabase, truncateAll } from "../support/database.js";
import { postgresStore } from "./postgres-store.js";

/**
 * The sliding window of an active thread (agbossjs/agboss#1661, #1689) through the core's `threadPruningContract`: it is no
 * part of `storeConformance`, a store of its own runs it by hand — the ended records beyond `keepLatest`, never a live or
 * unsummarised or pinned one, the pause answers of a pruned run, the status history cut at the oldest record kept.
 */
const database = testDatabase();

threadPruningContract({
  name: "PostgreSQL",
  reset: async () => {
    await truncateAll(database.url());
  },
  ...postgresStore(
    database,
    (connection, seam) =>
      new PostgresExecutionRecordRepository(
        connection,
        seam.clock,
        seam.application,
        new RandomIdGenerator(),
      ),
  ),
});
