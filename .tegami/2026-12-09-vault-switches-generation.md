---
packages:
  "@renga/cli": minor
  "@renga/hub": minor
---

### 🚨 Syncing moves the vault to generation 2

An existing vault moves to generation 2 at its first sync after the update, or at the sync after that when the first one reconciles a restored hub, and each machine shows `vault now at generation 2` once it sees the move. `renga hub status` prints the vault's generation.
