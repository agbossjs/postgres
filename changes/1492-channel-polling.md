---
section: Added
issue: 1492
---

**`@Channel` polling on `PostgresPausedExecutionRepository`** (agbossjs/agboss#1492, #1458): the six poll columns of `agboss_pauses` (`next_poll_at`, `poll_claimed_until`, `poll_claim_token`, `poll_attempts`, `poll_consecutive_failures`, `last_polled_at`) mirror the record, written by every change of a pause so a close clears them; the partial index `agboss_pauses_pending_by_poll` serves the keyset scan `findDuePolls`; `claimPoll`, `reschedulePoll`, `releasePoll` and `resolveOnPollByTenantIdAndPauseId` are each one row-locked compare-and-set over the core's rules (only the holder of the claim token writes); `markSentByTenantIdAndPauseId` takes `nextPollAt`; `shiftForHoldByTenantIdAndPauseId` moves a held tree's pause deadlines once per hold epoch.
