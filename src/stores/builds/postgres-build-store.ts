import type { BuildStore } from "@agboss/core";
import type pg from "pg";
import { inPoolTransaction } from "../../connection/transaction.js";
import {
  activateBuild,
  ensureSnapshot,
  registerBuild,
  type SnapshotEnsurer,
} from "./build-registration.js";
import { executionsOf } from "./build-executions.js";
import { livenessOf, readsOf } from "./build-reads.js";

/**
 * The build and snapshot store on PostgreSQL (agbossjs/agboss#1465, ADR-0043): registration and rank in
 * `build-registration.ts`, liveness and reads in `build-reads.ts`, the builds of executions, the resting reads and
 * the sweep in `build-executions.ts`. `pool` is read at each call (the connection opens it at start); the instant of
 * a registration is the `Clock`'s.
 */
export function postgresBuildStore(
  pool: () => pg.Pool,
  clock: { now(): Date },
): BuildStore & SnapshotEnsurer {
  return {
    registerBuild: (registration) =>
      inPoolTransaction(pool(), (client) => registerBuild(client, registration, clock.now())),
    ensureSnapshot: (snapshot) =>
      inPoolTransaction(pool(), (client) => ensureSnapshot(client, snapshot, clock.now())),
    activateBuild: (application, buildId) =>
      inPoolTransaction(pool(), (client) => activateBuild(client, application, buildId)),
    ...livenessOf(pool),
    ...readsOf(pool),
    ...executionsOf(pool),
  };
}
