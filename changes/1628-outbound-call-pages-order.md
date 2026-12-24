---
section: Fixed
issue: 1628
---

**The pages of `findAllByTenantIdAndStatus` are in the order of the calls' numeric ids** (agbossjs/agboss#1628): the
statement ordered by the text of the id, so once a tenant's ids crossed a power of ten (99 to 100) a listing of
more than one page — `app.pendingOutboundCallsOf`, the operator's list of outbound calls with no known outcome —
could skip calls. The rows themselves were never wrong. In 0.1.1, 0.1.2 and 0.1.3. No migration.
