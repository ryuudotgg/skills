---
packages:
  "@renga/cli": patch
---

### 🎨 The CLI talks to the hub under the renga names

Every `renga hub` verb and background sync sends `x-renga-` headers and signs its requests under the generation 2 names.
