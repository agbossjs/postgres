import type { PauseRecord } from "@agboss/core";

/**
 * The six poll columns of `agboss_pauses` (agbossjs/agboss#1492) as one pause's record gives them:
 * what every write of a pause mirrors beside the record, so a close that cleared the poll in the
 * record (the core's `withoutPoll`) clears the columns in the same statement and the pending-poll
 * index never holds a closed pause. All `null` on a pause that is not polled. Timer metadata only.
 */
export const POLL_COLUMNS = [
  "next_poll_at",
  "poll_claimed_until",
  "poll_claim_token",
  "poll_attempts",
  "poll_consecutive_failures",
  "last_polled_at",
] as const;

/** The values of `POLL_COLUMNS`, in their order (`null` for a field the record does not hold). */
export const pollColumnsOf = (pause: PauseRecord): readonly unknown[] => [
  pause.nextPollAt ?? null,
  pause.pollClaimedUntil ?? null,
  pause.pollClaimToken ?? null,
  pause.pollAttempts ?? null,
  pause.pollConsecutiveFailures ?? null,
  pause.lastPolledAt ?? null,
];
