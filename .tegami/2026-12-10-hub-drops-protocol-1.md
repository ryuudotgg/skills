---
packages:
  "@renga/cli": minor
  "@renga/hub": minor
---

### 🚨 The hub and the CLI speak protocol 2 alone

A machine on 2.1.0 or older stops syncing with `hub speaks 2..2, this release speaks 1` until it updates, and an updated machine stops with `hub speaks 1..1, this release speaks 2` against a hub that has not. A join left waiting over protocol 1 starts again: run its `renga hub join` line once the machine is updated.
