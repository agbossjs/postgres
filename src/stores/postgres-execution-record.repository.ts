import {
  ApplicationContext,
  Clock,
  ExecutionRecordRepository,
  ExecutionRecordStatus,
  IdGenerator,
  Injectable,
  type BuildStore,
  type NewSummary,
  type NewThread,
  type NewTurn,
  type PauseAnswerRecord,
  type Summary,
  type ThreadStatusTransition,
  type Turn,
  type TurnOutcome,
  type VersionScore,
  ExecutionError,
} from "@agboss/core";
import {
  idGeneratorNameOf,
  type EndedTree,
  type ExecutionRecordStatusQuery,
  type Page,
  type StatusContext,
} from "@agboss/core/stores";
import { PostgresConnection } from "../connection/postgres-connection.js";
import { postgresBuildStore } from "./builds/postgres-build-store.js";
import { pauseAnswerOfJson } from "./framework-json.js";
import { completeRecord } from "./records/record-complete.js";
import { completeUnlessInterrupted } from "./records/record-interrupt.js";
import * as memories from "./records/record-memory.js";
import * as reads from "./records/record-reads.js";
import * as writes from "./records/record-writes.js";
import { deleteIdleThreads } from "./records/record-idle.js";
import { forgottenStatus, historyOf } from "./status-log.js";

/** The refusal of a removed turn-scoring method. */
const scoringRemoved = (): Error =>
  new Error("turn scoring is removed in 0.1.2: this store has no scores table");

/** How many minted ids a new thread tries before it gives up (agbossjs/agboss#550). */
const MINTED_THREAD_TRIES = 100;

/**
 * `ExecutionRecordRepository` on PostgreSQL (#265 S30, #482): threads with their owners, one
 * record per execution in the order appended (`seq`), scores, memory summaries, config snapshots
 * and the permanent log of resolved pauses — so recovery on any instance finds the roots a dead
 * one left `running`, and `--thread` reads earlier turns. A status write is one transaction with its
 * thread's activity and history row; `completeIfStatus` is a compare-and-set. Times are the `Clock`'s, a new thread's id the `IdGenerator`'s (#313). Listed in
 * `@Application({ providers })` with `postgresUrl`; subclassed through public tokens only:
 * `deps: [PostgresConnection, Clock, ApplicationContext, IdGenerator]`.
 */
@Injectable({ deps: [PostgresConnection, Clock, ApplicationContext, IdGenerator] })
export class PostgresExecutionRecordRepository extends ExecutionRecordRepository {
  constructor(
    private readonly connection: PostgresConnection,
    private readonly clock: Clock,
    applicationContext: ApplicationContext,
    private readonly idGenerator: IdGenerator,
  ) {
    super();
  }
  #builds: BuildStore | undefined;

  ping(): Promise<void> {
    return this.connection.ping();
  }

  /**
   * A new thread (agbossjs/agboss#550): a caller's own id is kept as it is (the first one keeps it);
   * a minted one the tenant has already — an `IdGenerator` that repeats its ids — is never handed
   * out: the next one is minted, at most `MINTED_THREAD_TRIES` times, then `ExecutionError.ThreadIdsExhausted`
   * (agbossjs/agboss#613).
   */
  async createThread(thread: NewThread): Promise<string> {
    if (thread.threadId !== undefined) {
      await writes.createOwnThread(this.connection.pool, thread, thread.threadId, this.clock.now());
      return thread.threadId;
    }
    for (let tries = 0; tries < MINTED_THREAD_TRIES; tries += 1) {
      const id = this.idGenerator.newThreadId();
      if (await writes.createThread(this.connection.pool, thread, id, this.clock.now())) return id;
    }
    throw new ExecutionError.ThreadIdsExhausted({
      generator: idGeneratorNameOf(this.idGenerator),
      tries: MINTED_THREAD_TRIES,
    });
  }
  async hasThread(workflow: string, tenantId: string, threadId: string): Promise<boolean> {
    return (await this.threadOwner(workflow, tenantId, threadId)) !== undefined;
  }
  threadOwner(
    workflow: string,
    tenantId: string,
    threadId: string,
  ): Promise<{ readonly owner: string | undefined; readonly isSwept?: true } | undefined> {
    return writes.threadOwnerOf(this.connection.pool, workflow, tenantId, threadId);
  }
  append(record: NewTurn, context?: StatusContext): Promise<Turn> {
    return writes.appendRecord(this.connection.pool, record, { now: this.clock.now(), context });
  }
  async complete(id: string, outcome: TurnOutcome, context?: StatusContext): Promise<void> {
    await completeRecord(this.connection.pool, id, outcome, { now: this.clock.now(), context });
  }
  completeIfStatus(
    id: string,
    expected: ExecutionRecordStatus,
    outcome: TurnOutcome,
    context?: StatusContext,
  ): Promise<boolean> {
    return completeRecord(this.connection.pool, id, outcome, {
      now: this.clock.now(),
      expected,
      context,
    });
  }
  completeUnlessInterrupted(
    id: string,
    outcome: TurnOutcome,
    context?: StatusContext,
  ): Promise<boolean> {
    const write = { now: this.clock.now(), context };
    return completeUnlessInterrupted(this.connection.pool, id, outcome, write);
  }
  statusHistory(tenantId: string, threadId: string): Promise<readonly ThreadStatusTransition[]> {
    return historyOf(this.connection.pool, { tenantId, threadId });
  }
  forgetStatusHistory(tenantId: string, threadId: string): Promise<void> {
    return forgottenStatus(this.connection.pool, { tenantId, threadId });
  }
  deleteIdleThreads(cutoffs: ReadonlyMap<string, Date>, isEnded: EndedTree): Promise<number> {
    return deleteIdleThreads(this.connection.pool, cutoffs, isEnded);
  }
  lastTurns(tenantId: string, threadId: string, limit: number): Promise<Turn[]> {
    return reads.lastRecordsOf(this.connection.pool, tenantId, threadId, limit);
  }
  findByTenantIdAndRunId(tenantId: string, runId: string): Promise<Turn | undefined> {
    return reads.recordByRunIdOf(this.connection.pool, tenantId, runId);
  }
  byIds(ids: readonly string[]): Promise<Turn[]> {
    return reads.recordsByIds(this.connection.pool, ids);
  }
  findByStatus(query: ExecutionRecordStatusQuery): Promise<Page<Turn>> {
    return reads.statusPageOf(this.connection.pool, query);
  }
  byVersion(workflow: string, promptVersion: string, limit: number): Promise<Turn[]> {
    return reads.recordsByVersion(this.connection.pool, workflow, promptVersion, limit);
  }
  // TODO(core-863): the turn-scoring methods leave the core's contract (agbossjs/agboss#863, spec answer 3);
  // the clean 0.1.2 schema has no agboss_execution_scores, so until the core removes them these refuse.
  unscored(): Promise<Turn[]> {
    return Promise.reject(scoringRemoved());
  }
  saveScore(): Promise<void> {
    return Promise.reject(scoringRemoved());
  }
  meanScore(): Promise<number | null> {
    return Promise.reject(scoringRemoved());
  }
  summary(): Promise<VersionScore[]> {
    return Promise.reject(scoringRemoved());
  }
  /** The snapshot and build store (agbossjs/agboss#1465): ranks, liveness, each execution's build. */
  get builds(): BuildStore {
    this.#builds ??= postgresBuildStore(this.connection.pool, this.clock);
    return this.#builds;
  }
  recentOriginals(workflow: string, limit: number): Promise<Turn[]> {
    return reads.recentOriginalRecords(this.connection.pool, workflow, limit);
  }
  uncovered(tenantId: string, threadId: string, memory: string): Promise<Turn[]> {
    return memories.uncoveredRecords(this.connection.pool, tenantId, threadId, memory);
  }
  before(tenantId: string, threadId: string, turnId: string, limit: number): Promise<Turn[]> {
    return memories.recordsBefore(this.connection.pool, tenantId, threadId, turnId, limit);
  }
  turnNumber(tenantId: string, threadId: string, turnId: string): Promise<number> {
    return memories.turnNumberOf(this.connection.pool, tenantId, threadId, turnId);
  }
  addSummary(summary: NewSummary): Promise<Summary> {
    return memories.addSummary(this.connection.pool, summary, this.clock.now());
  }
  latestSummaries(
    tenantId: string,
    threadId: string,
    memory: string,
    limit: number,
  ): Promise<Summary[]> {
    return memories.latestSummariesOf(this.connection.pool, tenantId, threadId, memory, limit);
  }
  summaryCount(tenantId: string, threadId: string, memory: string): Promise<number> {
    return memories.summaryCountOf(this.connection.pool, tenantId, threadId, memory);
  }
  savePauseAnswer(
    tenantId: string,
    rootExecutionId: string,
    answer: PauseAnswerRecord,
  ): Promise<void> {
    return writes.savePauseAnswer(this.connection.pool, tenantId, rootExecutionId, answer);
  }
  markPauseAnswerNotTaken(
    tenantId: string,
    rootExecutionId: string,
    answer: PauseAnswerRecord,
  ): Promise<void> {
    return writes.markPauseAnswerNotTaken(this.connection.pool, tenantId, rootExecutionId, answer);
  }
  async findPauseAnswersByTenantIdAndRootExecutionId(
    tenantId: string,
    rootExecutionId: string,
  ): Promise<PauseAnswerRecord[]> {
    const texts = await writes.pauseAnswerTextsOf(this.connection.pool, tenantId, rootExecutionId);
    return texts.map(pauseAnswerOfJson);
  }
}
