---
packages:
  "@renga/cli": patch
---

### 🐛 A stalled upload ends `renga hub sync` partial

When one upload times out after the hub answered other uploads or pulls in the same run, `renga hub sync` now ends Partial with exit 75 and counts that upload in its `left` line, and the next run sends it or finds the hub already holds it. A run in which no upload or pull got an answer still exits 1 with `the hub did not answer in time`.
