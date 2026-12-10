---
packages:
  "@renga/hub": patch
---

### 🚨 Update every machine before the hub, or hold the hub first

The hub docs now explain that once the hub is updated, the first sync from an updated machine moves the vault to generation 2 and stops every machine still on an older release with `hub speaks 2..2, this release speaks 1`. Update every machine before the hub, or start the hub with `HUB_PROTOCOL_MAX=1` first and lift it once they are all updated.
