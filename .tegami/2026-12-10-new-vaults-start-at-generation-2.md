---
packages:
  "@renga/cli": patch
---

### 🎨 New vaults start at generation 2

`renga hub init` against a hub that speaks protocol 2 founds the vault at generation 2, so it never needs the switch. A hub kept on `HUB_PROTOCOL_MAX=1` still gets a generation 1 vault.
