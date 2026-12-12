---
packages:
  "@renga/cli": minor
  "@renga/hub": minor
---

### 🚨 Hub vaults require generation 2

Renga refuses a store or hub that still holds generation 1 data. Stay on 2.3.0 until the entire vault history, including older entries and files, uses generation 2.

### 🚨 Move macOS device keys before upgrading

If your device keys still use the `skills-hub` keychain service, run `renga hub status` on 2.3.0 first. It moves the keys to `renga`, the only service the new CLI reads.
