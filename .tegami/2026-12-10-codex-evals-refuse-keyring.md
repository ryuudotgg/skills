---
packages:
  "@renga/cli": patch
---

### 🐛 Codex evals refuse a keyring sign in up front

`renga eval --host codex` on a machine whose Codex config keeps the sign in in the keyring now refuses before any run directory exists, with one line naming the setting and `codex login`, instead of starting a lead that cannot sign in.
