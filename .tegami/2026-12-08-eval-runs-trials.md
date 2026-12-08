---
packages:
  "@renga/cli": minor
---

### ✨ Eval runs a case several times with `--trials`

`renga eval <case> --grade --trials <n>` runs the case n times in a row, prints each trial's grade and run directory, and ends with how many passed, exiting 0 only when all of them did.
