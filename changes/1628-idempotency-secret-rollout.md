---
section: Fixed
issue: 1628
---

**One business key is one call and one effect while an application's `idempotencySecret` is replaced** (agbossjs/agboss#1628): two instances that write under different secrets, each knowing the other one (`previousIdempotencySecret`), take a lock on both digests of the key, in one order, and look both up before they write. Until now each looked at both but was kept unique under its own digest only: at the same moment both sent the call, or ran the effect. A call recorded under the previous secret can be completed, failed and tried again too: `markPending`, `markCompleted` and `markFailed` looked under the current digest only and changed nothing. Every instance must run this version before the replacement starts: a 0.1.3 instance takes no lock on both digests of a call. An instance that does not know the other secret at all is still not safe beside one that writes under it.
