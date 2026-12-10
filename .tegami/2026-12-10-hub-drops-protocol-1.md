---
packages:
  "@renga/cli": major
  "@renga/hub": major
---

### 🚨 The hub and the CLI speak protocol 2 alone

A machine on a release that speaks only protocol 1 stops syncing with `hub speaks 2..2, this release speaks 1` until it updates, and an updated machine stops the same way against a hub that has not, so update the hub and every machine together. `HUB_PROTOCOL_MAX` no longer holds a hub back, and a join left waiting over protocol 1 has to run its `renga hub join` line again.
