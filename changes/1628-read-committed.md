---
section: Fixed
issue: 1628
---

**The stores run at `READ COMMITTED` whatever the default of the role or the database** (agbossjs/agboss#1628): with `default_transaction_isolation` set to `repeatable read` a transaction that had waited for a lock went on with the rows of before the wait, and a claim beside another one failed with 40001. Every transaction of the package names its level now, and every connection sets it for its single statements. Nothing changes on a server with PostgreSQL's own default.
