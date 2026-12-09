---
packages:
  "@renga/cli": minor
  "@renga/hub": minor
---

### 🚨 Syncing moves the vault to generation 2

The first `renga hub sync` against a hub that speaks protocol 2 moves the vault to generation 2 and prints `vault now at generation 2`, and from then on the hub refuses every release older than this one, so upgrade every machine first or keep the hub on `HUB_PROTOCOL_MAX=1`, which never switches a vault. `renga hub status` prints the vault's generation.
