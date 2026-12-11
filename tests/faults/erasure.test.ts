import {
  ErasureInProgressError,
  ErasureKind,
  ErasureStatus,
  ExecutionError,
  StoreClock,
  StoreTimeSource,
  type ErasureScope,
} from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { seconds } from "@agboss/core/units";
import { emptyCheckpoint } from "@langchain/langgraph-checkpoint";
import { describe, expect, it } from "vitest";
import { PostgresCheckpointSaver, PostgresExecutionLeaseRepository } from "../../src/index.js";
import { TestApplicationContext } from "../support/application-context.js";
import { onSchema, testDatabase } from "../support/database.js";
import { connectionTo } from "../support/stores.js";

/**
 * The fault scenarios of an erasure on PostgreSQL (agbossjs/agboss#1472, #92): the global lock order — the tenant's erasure
 * lock, the tree's fence row, the checkpoint rows — holds under an erasure and the writes of the same trees at once, with no
 * deadlock (40P01) and no write that survives it; and an erasure whose runner died half-way is finished by another, at the
 * lease's end, to the one same state. The crash and recovery cases of the core's contract run on the real world in
 * `store-conformance.test.ts`; these two are the ones that need this database's locks.
 */
const database = testDatabase();
const clock = new VirtualClock();
const TENANT = "fault-tenant";
const OWNER = "ann";

const instance = (instanceId: string) => {
  const connection = connectionTo(database.url(), 12);
  return {
    leases: new PostgresExecutionLeaseRepository(
      connection,
      new StoreClock(StoreTimeSource.Test, clock),
      new TestApplicationContext(instanceId),
    ),
    saver: new PostgresCheckpointSaver(connection),
  };
};

const rootOf = (n: number): string => `fault-root-${String(n)}`;
const configOf = (root: string, id?: string) => ({
  configurable: {
    thread_id: root,
    checkpoint_ns: "",
    tenant_id: TENANT,
    root_execution_id: root,
    ...(id === undefined ? {} : { checkpoint_id: id }),
  },
});

/** A tree of the owner `owner`: its id claimed with the keys, a checkpoint and a pending write written. */
async function planted(one: ReturnType<typeof instance>, n: number, owner = OWNER): Promise<void> {
  const root = rootOf(n);
  await one.leases.claimExecutionId({
    executionId: root,
    tenantId: TENANT,
    ownerId: owner,
    threadId: `thread-${String(n)}`,
  });
  const config = await one.saver.put(
    configOf(root),
    { ...emptyCheckpoint(), id: "c-0" },
    { source: "input", step: 0, parents: {} },
    {},
  );
  await one.saver.putWrites(config, [["a", `kept-${String(n)}`]], "task-0");
}

const scopeOf = (owner: string): ErasureScope => ({
  kind: ErasureKind.Owner,
  tenantId: TENANT,
  ownerId: owner,
});

/** Every tree of the scope the lease store reaches. */
async function treesOf(one: ReturnType<typeof instance>, scope: ErasureScope) {
  const found = [];
  let after: string | undefined;
  do {
    const page = await one.leases.treesOfScope(scope, { after, limit: 50 });
    found.push(...page.items);
    after = page.next;
  } while (after !== undefined);
  return found;
}

/** The erasure of a scope as the engine runs it, phase 2 only: every tree marked, then the saver's rows by the map. */
async function erased(one: ReturnType<typeof instance>, scope: ErasureScope): Promise<void> {
  const trees = await treesOf(one, scope);
  for (const tree of trees) await one.leases.markErased(tree);
  await one.saver.eraseData({
    scope,
    keys: () =>
      Promise.resolve({
        roots: trees.map((tree) => tree.rootExecutionId),
        threads: trees.flatMap((tree) => (tree.threadId === undefined ? [] : [tree.threadId])),
      }),
  });
}

const checkpointRowsOf = async (roots: readonly string[]): Promise<number> => {
  const { rows } = await onSchema(
    database.url(),
    `SELECT (SELECT count(*) FROM agboss_checkpoints WHERE root_execution_id = ANY($1::text[]))
          + (SELECT count(*) FROM agboss_checkpoint_writes WHERE root_execution_id = ANY($1::text[])) AS n`,
    [[...roots]],
  );
  return Number((rows[0] as { n: string }).n);
};

/** Whether a rejection is one an erasure may cause (a refusal), and never a deadlock. */
function isRefusal(reason: unknown): boolean {
  return reason instanceof ExecutionError.Erased || reason instanceof ErasureInProgressError;
}

describe("an erasure and the writes of its trees at once", () => {
  it("no deadlock (40P01) and no write survives: every rejection is a refusal, the erased trees leave no row, another owner's stay", async () => {
    const [first, second] = [instance("instance-1"), instance("instance-2")];
    const doomed = Array.from({ length: 10 }, (_unused, n) => n);
    for (const n of doomed) await planted(first, n);
    await planted(first, 50, "bob");
    const job = await first.leases.openErasure({
      jobId: "fault-job",
      selector: scopeOf(OWNER),
      options: "{}",
    });

    // the erasure on one instance; on the other, every tree written again and new ids claimed, round after round
    const writers = doomed.flatMap((n) =>
      Array.from({ length: 6 }, (_unused, round) => [
        second.saver.put(
          configOf(rootOf(n)),
          { ...emptyCheckpoint(), id: `c-late-${String(round)}` },
          { source: "loop", step: round + 1, parents: {} },
          {},
        ),
        second.saver.putWrites(
          configOf(rootOf(n), "c-0"),
          [["a", `late-${String(round)}`]],
          `task-${String(round)}`,
        ),
        second.leases.claimExecutionId({
          executionId: `late-${String(n)}-${String(round)}`,
          tenantId: TENANT,
          ownerId: OWNER,
          threadId: `thread-${String(n)}`,
        }),
      ]).flat(),
    );
    const outcomes = await Promise.allSettled([erased(first, scopeOf(OWNER)), ...writers]);

    const rejected = outcomes.flatMap((outcome) =>
      outcome.status === "rejected" ? [outcome.reason as unknown] : [],
    );
    expect(rejected.filter((reason) => !isRefusal(reason))).toEqual([]);
    expect(outcomes[0].status).toBe("fulfilled");
    // a writer that came after the fence was refused; one that got in first was erased by the same erasure
    const left = await checkpointRowsOf(doomed.map(rootOf));
    expect(left).toBe(0);
    expect(await checkpointRowsOf([rootOf(50)])).toBe(2);
    const claimed = await first.leases.claimErasure(job.jobId, seconds(30));
    expect(claimed && (await first.leases.finishErasure(claimed, "{}"))).toBe(true);
  });
});

describe("an erasure whose runner died half-way", () => {
  it("another runner takes the job at the lease's end and finishes it: the trees erased, one report, the job completed once", async () => {
    const [dead, alive] = [instance("instance-dead"), instance("instance-alive")];
    const roots = Array.from({ length: 6 }, (_unused, n) => 100 + n);
    for (const n of roots) await planted(dead, n);
    const opened = await dead.leases.openErasure({
      jobId: "crash-job",
      selector: scopeOf(OWNER),
      options: "{}",
    });
    const taken = await dead.leases.claimErasure(opened.jobId, seconds(10));
    expect(taken?.epoch).toBe(1);
    expect(
      taken &&
        (await dead.leases.saveErasureState(
          taken,
          { status: ErasureStatus.Erasing, state: "{}" },
          seconds(10),
        )),
    ).toBe(true);
    // the runner marks half of the trees and dies: its lease is not over, nobody else may take the job
    const trees = await treesOf(dead, scopeOf(OWNER));
    for (const tree of trees.slice(0, 3)) await dead.leases.markErased(tree);
    expect(await alive.leases.claimErasure(opened.jobId, seconds(10))).toBeUndefined();

    await clock.advance("11s");
    const resumed = await alive.leases.claimErasure(opened.jobId, seconds(10));
    expect(resumed?.epoch).toBe(2);
    await erased(alive, scopeOf(OWNER));

    expect(await checkpointRowsOf(roots.map(rootOf))).toBe(0);
    expect(resumed && (await alive.leases.finishErasure(resumed, '{"done":true}'))).toBe(true);
    // the dead runner's late save and finish are refused: one state, one report
    expect(
      taken &&
        (await dead.leases.saveErasureState(
          taken,
          { status: ErasureStatus.Erasing, state: "{}" },
          seconds(10),
        )),
    ).toBe(false);
    expect(taken && (await dead.leases.finishErasure(taken, "{}"))).toBe(false);
    expect((await alive.leases.erasureJobOf(opened.jobId))?.status).toBe(ErasureStatus.Completed);
    expect(await alive.leases.unfinishedErasures(10)).toEqual([]);
  });
});
