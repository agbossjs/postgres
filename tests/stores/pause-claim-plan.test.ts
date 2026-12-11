import { minutes } from "@agboss/core/units";
import { describe, expect, it } from "vitest";
import { onSchema, testDatabase } from "../support/database.js";
import { instanceOn, pauseOf } from "./pause-fixtures.js";

/**
 * The claim and the set-aside of mailboxes on statistics of a nearly empty table (the core's #720 in the child
 * queue): as a subquery joined to the table, a plan made on statistics taken while the table held one row
 * rescanned the `LIMIT … FOR UPDATE SKIP LOCKED` choice once per row of the table — each rescan skipped the rows
 * the statement had already changed and locked the next — so a claim of one mailbox took them all and a
 * set-aside of one set aside them all. The choice is a `MATERIALIZED` CTE, run once.
 */
const database = testDatabase();
const AUDIT = "listener:audit-listener";
const LISTENER_ONLY = { listeners: ["audit-listener"] };
const NOON = new Date("2026-01-05T12:00:00.000Z");
const PAUSES = ["pause-a", "pause-b", "pause-c", "pause-d"];

/** The mailboxes analyzed while the table held one row, then `PAUSES` sent: all due at once. */
async function sentOnStatisticsOfOneRow(): Promise<void> {
  const store = instanceOn(database.url());
  await onSchema(database.url(), "DELETE FROM agboss_pause_notices");
  await onSchema(database.url(), "DELETE FROM agboss_pauses");
  await store.findOrCreateByStepKey(pauseOf("pause-0"));
  await store.markSentByTenantIdAndPauseId("default", "pause-0", LISTENER_ONLY);
  await onSchema(database.url(), "VACUUM ANALYZE agboss_pause_notices");
  await onSchema(database.url(), "DELETE FROM agboss_pause_notices");
  for (const id of PAUSES) {
    await store.findOrCreateByStepKey(pauseOf(id));
    await store.markSentByTenantIdAndPauseId("default", id, LISTENER_ONLY);
  }
}

describe("a claim and a set-aside on statistics of one row", () => {
  it("a claim of one mailbox claims exactly one; another instance claims the rest", async () => {
    await sentOnStatisticsOfOneRow();

    const one = await instanceOn(database.url()).claimNoticesDue(NOON, 1, minutes(5), [AUDIT]);

    const claimed = await onSchema(
      database.url(),
      "SELECT pause_id FROM agboss_pause_notices WHERE claim_token IS NOT NULL",
    );
    expect(one).toHaveLength(1);
    expect(claimed.rows).toEqual([{ pause_id: one[0]?.mailbox.pauseId }]);
    const rest = await instanceOn(database.url()).claimNoticesDue(NOON, 10, minutes(5), [AUDIT]);
    expect(rest.map((claim) => claim.mailbox.pauseId).sort()).toEqual(
      PAUSES.filter((id) => id !== one[0]?.mailbox.pauseId),
    );
  });

  it("a set-aside of one mailbox sets aside exactly one", async () => {
    await sentOnStatisticsOfOneRow();

    const aside = await instanceOn(database.url()).setAsideStaleNoticesBefore(
      NOON,
      NOON,
      "stale",
      1,
    );

    const dead = await onSchema(
      database.url(),
      "SELECT pause_id FROM agboss_pause_notices WHERE is_dead",
    );
    expect(aside).toHaveLength(1);
    expect(dead.rows).toEqual([{ pause_id: aside[0]?.pauseId }]);
  });
});
