---
packages:
  "@renga/cli": patch
  "@renga/hub": patch
---

### 🧰 Crypto primitives take a name generation

`packages/core/src/crypto/protocol.ts` holds the hub protocol's names as two generations, the current `skills-hub` set and a `renga` set, and every primitive that derives a key, signs or verifies takes the generation it works under. The CLI and the hub pass generation 1, so nothing they write changes.
