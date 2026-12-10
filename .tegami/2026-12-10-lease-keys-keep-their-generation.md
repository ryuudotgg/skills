---
packages:
  "@renga/cli": patch
---

### 🧰 Plan leases are pinned across the generation switch

A lease key now takes the founding epoch's generation from the membership instead of a fixed generation 1, and tests in `leases.test.ts` and `start-leases.test.ts` plus the leases stage of `scripts/verify-generations.sh` show a lease taken before the switch is the same lease after it.
