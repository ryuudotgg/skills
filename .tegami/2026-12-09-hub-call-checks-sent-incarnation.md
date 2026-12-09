---
packages:
  "@renga/cli": patch
---

### 🐛 Hub calls racing a hub replacement resend instead of failing

When a replaced hub refuses a call signed for its previous incarnation, the CLI reads the current incarnation and resends once, even when another call has already read it.
