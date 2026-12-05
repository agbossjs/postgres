---
section: Breaking
issue: 1336
---

**The cancel, stop, external-pause and hold marks move to `agboss_tree_fences`** (agbossjs/agboss#1336, #1458): one row per tree, keyed by its root, with `cancel_requested_at`, `stop_mode`, the operator's pause and its `fenced_through_token`, the framework's hold, and the owner, thread and `erased_at` an erasure reads. A root's renewals and its children's fenced transactions no longer meet on the root's lease row (`agboss_execution_leases` loses those columns). A fenced write reads the fence row once, `FOR SHARE`, after its lease and the effect marks (the lock order: the child's lease, `agboss_fenced_effect_marks`, the fence row, the thread's lock); the root lease's token a child's pause check needs is read by a plain unlocked `SELECT`. A pause or a hold fences the root's token as it is; a `reclaim` or a cluster sync under an `Immediate` pause or a hold inherits the fence in its own transaction, locking the fence row first, so the new token is never left unfenced whichever write comes first. An erased tree refuses every fenced write, an undo's included.
