---
section: Breaking
issue: 1043
---

**The package declares the core it was built for exactly** (agbossjs/agboss#1043): `"@agboss/core": "0.1.2"` in place of `^0.1.1`, because a release of the 0.1 series may change a store contract and the number does not say so. 0.1.2 starts from a clean `0001_baseline_0_1_2` schema: there is no migration from the 0.1.1 schema, and a database that holds the 0.1.1 baseline fails the start with `PostgresSchemaIncompatibleError` (`postgres.schema-incompatible`) before anything is read or written. Start on an empty database or schema.
