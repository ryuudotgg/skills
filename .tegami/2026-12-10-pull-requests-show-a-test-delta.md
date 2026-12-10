---
packages:
  "@renga/cli": patch
---

### 🧰 Pull requests show a test delta

Each pull request gets a check named for what it does to the tests, such as `+7 -0 test cases, +319 -0 test lines, +285 -11 source lines`, counted by `packages/cli/src/test/delta.ts` in the Test Delta workflow. It only reports and never fails a pull request.
