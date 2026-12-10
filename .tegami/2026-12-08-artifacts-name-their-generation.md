---
packages:
  "@renga/cli": patch
  "@renga/hub": patch
---

### 🧰 Stored hub artifacts name their own generation

An envelope's version byte and a membership entry's layout version name the generation `packages/core/src/crypto` reads them under, so opening, unwrapping and verifying take no generation from the caller. History written at generation 1 stays readable after the vault moves to generation 2.
