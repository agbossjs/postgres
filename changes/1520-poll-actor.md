---
section: Added
issue: 1520
---

**A polled answer names who gave it** (agbossjs/agboss#1520, agbossjs/postgres#154):
`resolveOnPollByTenantIdAndPauseId(…, actor?)` keeps the actor under the actor write guard and in the row's
`actor_ids`; `PauseFilter.pauseId` finds a pause by its id across tenants on the new index
`agboss_pauses_by_pause_id` (migration `0002_0_1_3_steer_fence`).
