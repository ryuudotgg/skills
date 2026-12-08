---
packages:
  "@renga/cli": patch
  "@renga/hub": patch
---

### 🧰 Stored hub artifacts name their own generation

An envelope's version byte and a membership entry's layout version now name the generation `packages/core/src/crypto` reads them under, so opening, unwrapping and verifying no longer take a generation from the caller. The CLI and the hub still write generation 1, so their stored bytes stay the same.
