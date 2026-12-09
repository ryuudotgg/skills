---
packages:
  "@renga/cli": patch
---

### 🧰 The brief size test ignores the checkout path

The brief size test in `packages/cli/src/plans/brief.test.ts` measures each L route brief as if the checkout sat at `/home/user/renga`, so a long checkout path no longer fails it.
