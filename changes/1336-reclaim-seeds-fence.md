---
section: Fixed
issue: 1336
---

**A reclaim racing a tree's first pause keeps its new token fenced** (agbossjs/agboss#1336, agbossjs/postgres#154): when
the tree had no fence row yet, a `reclaim` (or a cluster sync that is one) committing while an `Immediate` pause or a
framework hold was still seeding the row inherited no fence, and the pause had read the old token — the reclaimed
holder could write through the pause. The reclaim now seeds the row first, waiting for the pause, then reads its mark.
No migration.
