---
packages:
  "@renga/cli": patch
---

### 🎨 The CLI speaks the hub's highest protocol

Against a hub that offers protocol 2, every `renga hub` verb and background sync now sends `x-renga-` headers and signs under the generation 2 names, and against a hub held at protocol 1 it keeps the `x-skills-` ones. A join started before the hub offered protocol 2 finishes under the protocol it began with.
