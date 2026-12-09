---
packages:
  "@renga/hub": patch
---

### 🚨 The hub upgrades `hub.db` and older hub images stop on it

On its first start the hub upgrades `hub.db` in place so it can store events, blobs and membership entries written under the `renga` names, which needs free disk space of up to three times the size of `hub.db` and leaves the file about twice as large. Stop the running hub and copy `hub.db` before you start the new image: a hub image from before this release stops at start on the upgraded file, as does any hub on a file a newer hub has upgraded.
