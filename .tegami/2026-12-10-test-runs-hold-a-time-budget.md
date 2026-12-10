---
packages:
  "@renga/cli": patch
---

### 🧰 Test runs hold a time budget

`renga test --budget <seconds>` fails a run that took longer than that, the reruns of flaky tests aside, and prints up to ten of its slowest test files, read from bun's junit report in `packages/cli/src/test/report.ts`. The `Test (Ubuntu)` check runs with `--budget 330`, so a pull request that slows the tests past it fails with the files to look at.
