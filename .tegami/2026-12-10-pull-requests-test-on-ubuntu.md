---
packages:
  "@renga/cli": patch
---

### 🧰 Pull requests run the tests on Ubuntu only

A pull request runs `renga test --all` on the Ubuntu runner alone and reports `Test (macOS)` as skipped, so it stops waiting on the macOS run, which took about twice as long as the Ubuntu one. A push to `main` and a merge group still run both runners, so a break that only macOS shows turns up there and not on the pull request.
