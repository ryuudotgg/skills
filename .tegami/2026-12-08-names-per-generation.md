---
packages:
  "@renga/cli": patch
  "@renga/hub": patch
---

### 🧰 Crypto primitives take a name generation

`packages/core/src/crypto/protocol.ts` holds the hub protocol's names as two generations, the `skills-hub` set as generation 1 and the `renga` set as generation 2, and every primitive that derives a key, signs or verifies takes the generation it works under. The CLI writes under the vault's current generation.
