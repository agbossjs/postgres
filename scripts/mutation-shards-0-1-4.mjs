/**
 * The mutation shards of the 0.1.4 stores (agbossjs/agboss#1628), beside `scripts/mutation-shards.mjs` (which spreads them into
 * its `SHARDS`, and keeps its own file within the line budget): each the money-path modules it mutates and the tests that
 * must kill them. The `timeoutMS` rule is that file's: 3 x the shard's overhead on CI, 120 s at least.
 */
export const CONFORMANCE = "tests/contracts/store-conformance.test.ts";

export const SHARDS_0_1_4 = {
  // the durable root queue (agbossjs/agboss#1614, ADR-0045): a root claimed once (FOR UPDATE SKIP LOCKED), the business key decided
  // in the one transaction that saves the row, the claim's build and codec filters, the withdrawal that never races a claim, the
  // wake-up of the watch, the tombstone of an erased keyed root
  "root-queue": {
    timeoutMS: 120_000,
    mutate: [
      "src/stores/postgres-root-execution-queue.repository.ts",
      "src/stores/root-queue/*.ts",
    ],
    tests: [CONFORMANCE, "tests/stores/root-queue*.test.ts"],
  },
  // the execution stream store (agbossjs/agboss#1613): a tree's sequences gapless whoever writes them (the head upserted and
  // locked in the one transaction of the append), the ring buffer's trim and its beginning that never moves back, the head and
  // the page read in one statement, the sweep of ended trees' streams, the refusal of an erased tree's stream both ways
  "execution-stream": {
    timeoutMS: 120_000,
    mutate: ["src/stores/postgres-execution-stream.repository.ts", "src/stores/stream/*.ts"],
    tests: [CONFORMANCE, "tests/stores/execution-stream*.test.ts"],
  },
};
