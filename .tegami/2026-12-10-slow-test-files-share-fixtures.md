---
packages:
  "@renga/cli": patch
---

### 🧰 The slowest test files share their fixtures

The release, relocate, reap, device, sweep, install and update tests copy one prebuilt repository instead of building it for every test, and the eval run, reap, device, release, relocate and publish tests link one copy of each stub script through `packages/cli/src/test/shared-script.ts`. The release and relocate tests list no processes unless a case needs the real list, and the eval run tests use a PATH of only the commands their fake agents call.
