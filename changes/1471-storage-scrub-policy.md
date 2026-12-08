---
section: Added
issue: 1471
---

**Storage scrubbing policy on PostgreSQL** (agbossjs/agboss#1471, agbossjs/postgres#92): the README says why the PostgreSQL stores have no `scrubStorage()` (the log and the files are the server's), what `completed` does and does not promise, and what the operator owns: vacuum after an erasure, the write-ahead log, replicas and backups.
