---
section: Added
issue: 1552
---

**A cancel bound to a hold epoch** (agbossjs/agboss#1552, agbossjs/postgres#154): `requestCancel(tree, transition?,
{ expectedHoldEpoch })` answers whether the mark is set; bound, it marks only while — under the fence row's lock — the
tree is held at exactly that epoch with no lift latched, and otherwise writes nothing (no seed row, no mark, no
history row).
