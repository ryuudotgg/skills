---
packages:
  "@renga/cli": patch
---

### 🐛 Codex eval runs keep your refreshed sign in

When the Codex CLI in a `renga eval --host codex` run refreshes your sign in and replaces the run's `auth.json`, the run copies the new tokens back to your `auth.json` once the lead exits, leaves your file alone with one line when it changed during the run or the run's file is not a refresh of it, and fails naming where the tokens are when it cannot write your file.
