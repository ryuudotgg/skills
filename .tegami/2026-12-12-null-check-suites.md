---
packages:
  "@renga/cli": patch
---

### 🐛 Reviewer rounds skip null check suites

When GitHub returns null entries in a commit's check suites, `renga round` and `renga round drive` use the remaining suites to assess reviews and human activity.
