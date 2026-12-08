---
packages:
  "@renga/cli": patch
---

### 🚨 Hub keys move to the renga keychain service

On macOS the first time the CLI reads this device's hub keys from the login keychain, it moves them from the `skills-hub` service to `renga`, with no step from you, unless `renga` already holds a different pair, which it then uses while the `skills-hub` items stay. A release older than this one finds no keys after the move, so going back to one needs both items moved back to `skills-hub` by hand in Keychain Access.
