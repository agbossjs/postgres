import { ExecutionError, type Clock, type IdGenerator, type NewThread } from "@agboss/core";
import { idGeneratorNameOf } from "@agboss/core/stores";
import type pg from "pg";
import { createOwnThread, createThread } from "./record-writes.js";

/** How many minted ids a new thread tries before it gives up (agbossjs/agboss#550). */
const MINTED_THREAD_TRIES = 100;

/**
 * A new thread (agbossjs/agboss#550): a caller's own id is kept as it is (the first one keeps it);
 * a minted one the tenant has already — an `IdGenerator` that repeats its ids — is never handed
 * out: the next one is minted, at most `MINTED_THREAD_TRIES` times, then `ExecutionError.ThreadIdsExhausted`
 * (agbossjs/agboss#613).
 */
export async function createdThread(
  pool: pg.Pool,
  thread: NewThread,
  clock: Clock,
  idGenerator: IdGenerator,
): Promise<string> {
  if (thread.threadId !== undefined) {
    await createOwnThread(pool, thread, thread.threadId, clock.now());
    return thread.threadId;
  }
  for (let tries = 0; tries < MINTED_THREAD_TRIES; tries += 1) {
    const id = idGenerator.newThreadId();
    if (await createThread(pool, thread, id, clock.now())) return id;
  }
  throw new ExecutionError.ThreadIdsExhausted({
    generator: idGeneratorNameOf(idGenerator),
    tries: MINTED_THREAD_TRIES,
  });
}
