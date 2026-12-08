---
section: Changed
issue: 865
---

**`compactPayloadsBefore(cutoff, limit?)` on PostgreSQL** (agbossjs/agboss#865): the optional `limit` of the execution history contract bounds one look (at most `limit` records, none at 0 or below, the rest on the next look); without it the store still compacts every candidate, in batches.
