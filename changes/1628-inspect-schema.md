---
section: Added
issue: 1628
---

**`agboss db status | check` read a PostgreSQL schema, and a migration says how it may be rolled out** (agbossjs/agboss#1628, #1617, #1624):
`PostgresDriver` answers `inspectSchema` — the applied and pending steps, the rollout (`current`, `uninitialized`,
`online-safe`, `stop-required`, `too-new`, `incompatible`), the live execution leases and the instances that beat lately —
without creating or changing anything. Each migration file annotates itself in its leading comment lines
(`-- agboss:safety online-safe`, `-- agboss:min-reader <n>`); a file with none, as the two released ones, is `stop-required`.
`migrate` takes `onlineOnly` (a pending step that stops the readers is refused with `PostgresStopRequiredError` before any is
applied) and `dryRun`; an online-safe step no longer waits for a live lease to lapse.
