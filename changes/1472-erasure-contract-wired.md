---
section: Added
issue: 1472
---

**The erasure and data map contracts on PostgreSQL** (agbossjs/agboss#1470, #1472): `storeConformance` runs the erasure contract over the real world (every store of the package on one connection, the raw rows read with `SELECT *` from every table, a canary in every field, two tenants, two owners, two actors, the crash and recovery cases) and `dataMapContract` checks the stores' maps against the schema 1 to 1; `npm run test:faults` runs the erasure scenarios of the lock order (an erasure and the writes of its trees at once: no 40P01, no write survives) and of a runner that died half-way.
