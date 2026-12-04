import {
  Clock,
  Injectable,
  type HoldShift,
  type PauseCancellation,
  type PauseRecord,
} from "@agboss/core";
import type {
  PauseAnswer,
  PauseExpiry,
  PauseNoticeFacts,
  PauseNoticeKind,
  PauseReassignmentChange,
  PauseRecipients,
  PauseScanAfter,
  PauseSeen,
  PauseTimeoutChange,
  PauseUntakenResolution,
  PollSchedule,
} from "@agboss/core/stores";
import { PostgresConnection } from "../connection/postgres-connection.js";
import { holdShiftChange } from "./paused/hold-shift-standin.js";
import { transitioned } from "./paused/pause-transition.js";
import { PauseChanges } from "./paused/pause-changes.js";
import { PausePollChanges } from "./paused/pause-poll-changes.js";
import { reassigned } from "./paused/pause-reassign.js";
import { assertScanLimit, PauseScans } from "./paused/pause-scans.js";
import { PauseTimerChanges } from "./paused/pause-timer-changes.js";
import { PostgresPauseQueryRepository } from "./postgres-pause-queries.repository.js";

/**
 * `PausedExecutionRepository` on PostgreSQL, contract v2 (#265, #267 S35, #482, agbossjs/agboss#936):
 * one row per thread of a tenant — the paused run and the versions it paused under — one row per
 * pause, the record as `jsonb` with its status, resolution time, deadline, reminder and channel as
 * columns, and one row per pause and receiver for its notices. Every transition of a pending pause
 * is one compare-and-set `UPDATE … WHERE status = 'pending' [AND <deadline>] RETURNING` — of two
 * resumes on two instances exactly one records its decision, and none at or after the deadline —
 * in one `READ COMMITTED` transaction with the notices it writes: a notice is never without its
 * change nor a change without its notice. Delivery claims a mailbox with `FOR UPDATE SKIP LOCKED`,
 * so two instances never claim one. With `PostgresCheckpointSaver` a pause made on one instance is
 * resumed on any. On the application's `@DatabaseStorage({ driver: PostgresDriver({ url }) })`.
 */
@Injectable({ deps: [PostgresConnection, Clock] })
export class PostgresPausedExecutionRepository extends PostgresPauseQueryRepository {
  markSentByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    recipients: PauseRecipients,
    externalRef?: string,
    nextPollAt?: Date,
  ): Promise<boolean> {
    return new PauseTimerChanges(this.connection.pool).markSent(
      tenantId,
      pauseId,
      recipients,
      externalRef,
      nextPollAt,
    );
  }

  /**
   * The open pause's deadlines moved later at a framework hold's lift (agbossjs/agboss#1458), once per
   * hold epoch: the core's rule over the pause row-locked and read, written over its status with the
   * epoch it records (`shiftedHoldEpoch`) — a lift retried after a crash finds it recorded and
   * changes nothing. No notice.
   */
  shiftForHoldByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    shift: HoldShift,
  ): Promise<PauseRecord | undefined> {
    return transitioned(this.connection.pool, { tenantId, pauseId }, (pause) =>
      holdShiftChange(pause, shift),
    );
  }

  async findDuePolls(
    at: Date,
    limit: number,
    after?: PauseScanAfter,
  ): Promise<readonly PauseRecord[]> {
    assertScanLimit(limit);
    return new PauseScans(this.connection.pool).duePolls(at, limit, after);
  }

  claimPoll(
    tenantId: string,
    pauseId: string,
    now: Date,
    claimUntil: Date,
    claimToken: string,
  ): Promise<PauseRecord | undefined> {
    return new PausePollChanges(this.connection.pool).claim(
      tenantId,
      pauseId,
      now,
      claimUntil,
      claimToken,
    );
  }

  reschedulePoll(
    tenantId: string,
    pauseId: string,
    claimToken: string,
    schedule: PollSchedule,
  ): Promise<boolean> {
    return new PausePollChanges(this.connection.pool).reschedule(
      tenantId,
      pauseId,
      claimToken,
      schedule,
    );
  }

  releasePoll(tenantId: string, pauseId: string, claimToken: string): Promise<boolean> {
    return new PausePollChanges(this.connection.pool).release(tenantId, pauseId, claimToken);
  }

  resolveOnPollByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    answer: PauseAnswer,
    at: Date,
    recipients: PauseRecipients,
    claimToken: string,
  ): Promise<PauseRecord | undefined> {
    return new PausePollChanges(this.connection.pool).resolve(
      tenantId,
      pauseId,
      answer,
      at,
      recipients,
      claimToken,
    );
  }

  resolveByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    answer: PauseAnswer,
    at: Date,
    recipients: PauseRecipients,
    seen?: PauseSeen,
  ): Promise<PauseRecord | undefined> {
    return new PauseChanges(this.connection.pool).resolve(
      tenantId,
      pauseId,
      answer,
      at,
      recipients,
      seen,
    );
  }

  decideByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    answer: PauseAnswer,
    at: Date,
    seen: PauseSeen,
  ): Promise<boolean> {
    return new PauseChanges(this.connection.pool).decide(tenantId, pauseId, answer, at, seen);
  }

  cancelByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    resolution: PauseCancellation,
    at: Date,
    recipients: PauseRecipients,
  ): Promise<PauseRecord | undefined> {
    return new PauseChanges(this.connection.pool).cancel(
      tenantId,
      pauseId,
      resolution,
      at,
      recipients,
    );
  }

  expireByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    expiry: PauseExpiry,
    at: Date,
    recipients: PauseRecipients,
  ): Promise<PauseRecord | undefined> {
    return new PauseChanges(this.connection.pool).expire(tenantId, pauseId, expiry, at, recipients);
  }

  closeUntakenByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    resolution: PauseUntakenResolution,
    at: Date,
    recipients: PauseRecipients,
  ): Promise<PauseRecord | undefined> {
    return new PauseChanges(this.connection.pool).closeUntaken(
      tenantId,
      pauseId,
      resolution,
      at,
      recipients,
    );
  }

  reassignByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    replacement: PauseReassignmentChange,
    at: Date,
    recipients: PauseRecipients,
  ): Promise<PauseRecord | undefined> {
    return reassigned(this.connection.pool, { tenantId, pauseId }, replacement, at, recipients);
  }

  changeTimeoutByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    change: PauseTimeoutChange,
    at: Date,
    recipients: PauseRecipients,
  ): Promise<PauseRecord | undefined> {
    return new PauseTimerChanges(this.connection.pool).changeTimeout(
      tenantId,
      pauseId,
      change,
      at,
      recipients,
    );
  }

  remindByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    at: Date,
    recipients: PauseRecipients,
  ): Promise<boolean> {
    return new PauseTimerChanges(this.connection.pool).remind(tenantId, pauseId, at, recipients);
  }

  noticeOnceByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    kind: PauseNoticeKind,
    facts: PauseNoticeFacts,
    at: Date,
    recipients: PauseRecipients,
  ): Promise<boolean> {
    return new PauseTimerChanges(this.connection.pool).noticeOnce(
      tenantId,
      pauseId,
      kind,
      facts,
      at,
      recipients,
    );
  }
}
