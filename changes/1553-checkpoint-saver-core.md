---
section: Changed
issue: 1553
---

**The checkpoint saver extends the core's `BaseCheckpointSaver`** (agbossjs/agboss#1553, agbossjs/postgres#154): every
checkpoint type comes from `@agboss/core/stores`, and `@langchain/core` / `@langchain/langgraph-checkpoint` are no
longer peer dependencies — one `BaseCheckpointSaver` class in an application. `@agboss/core` peer `^0.1.3`.
